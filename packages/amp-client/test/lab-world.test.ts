import { createHash } from "node:crypto";
import { gzipSync } from "node:zlib";
import { expect, it, vi } from "vitest";

const { probe } = vi.hoisted(() => ({ probe: vi.fn() }));
vi.mock("@amp-manager/diagnostics", () => ({ probeMinecraftSLP: probe }));
vi.mock("../../../scripts/lib/amp-lab-game.mjs", () => ({ verifyInstalledGame: async () => [] }));
vi.mock("node:timers/promises", async original => ({
  ...await original<typeof import("node:timers/promises")>(), setTimeout: async () => {},
}));
const script = "../../../scripts/lib/amp-lab-world.mjs";
const { awaitReady, checkScore, inspectStartup, readLaunchFiles, runWorld, stopGame, verifyStoppedWorld } = await import(script);
const item = { id: "735874b5-a2b8-4ee5-a482-e168c06b63da" };
const destination = { host: "127.0.0.1", port: 25571 };
const source = { sourceSHA256: "a".repeat(64), version: "1.21.4", gameProof: { reload: "verified" } };
const digest = createHash("sha256").update(item.id + source.sourceSHA256).digest("hex");
const objective = "mm" + digest.slice(0, 10), score = 100000 + parseInt(digest.slice(10, 15), 16);
const properties = "online-mode=true\nwhite-list=true\nenforce-whitelist=true\nenable-status=true\nserver-port=25571";

function fixture(mode = "") {
  const files = new Map([
    ["server.properties", Buffer.from(properties + (mode === "duplicate" ? "\rwhite-list : false" : ""))],
    ["eula.txt", Buffer.from(mode === "no-agreement" ? "eula=false" : "eula=true")],
    ["whitelist.json", Buffer.from("[]")],
    ["ops.json", Buffer.from(mode === "ops" ? "[{}]" : "")],
    ["world/level.dat", gzipSync(Buffer.alloc(64, mode === "level" ? 0 : 10))],
  ]);
  if (mode === "empty") files.clear();
  const listing = (name: string) => ({ Name: name.split("/").pop(), isDirectory: false,
    Size: mode === "oversized" ? 999999 : files.get(name)!.length, isLink: mode === "linked" });
  const result: Record<string, any> = {};
  const events: string[] = [];
  const note = (event: string) => {
    events.push(event);
    if (mode === event) throw new Error("journal full");
  };
  let status = "Ready", pending = "", polls = 0, endpoints = 0;
  const gameEndpoint = vi.fn(async () => {
    const changed = ++endpoints > 1;
    if (mode === "drift" && changed) return { ...destination, host: "127.0.0.2" };
    if (mode === "port" && changed) return { ...destination, port: 25572 };
    if (mode === "offline" && changed) return;
    if (mode === "unmatched") return { ...destination, port: 25572 };
    return destination;
  });
  const local = vi.fn(async (op: string, args: Record<string, any> = {}, verify?: (reply?: unknown) => Promise<void>) => {
    switch (op) {
      case "FileManagerPlugin/GetDirectoryListing":
        if (args.Dir === "world") return [listing("world/level.dat")];
        return files.size ? [...[...files.keys()].filter(name => !name.includes("/")).map(listing), { Name: "world", isDirectory: true }] : [];
      case "FileManagerPlugin/ReadFileChunk": return { Result: mode === "partial" ? "" : files.get(args.Filename)!.toString("base64") };
      case "MinecraftModule/GetFailureReason": return "Java runtime";
      case "Core/GetConfig": return mode === "empty" ? {} : { EnumValues: { current: "Temurin JDK 21" }, CurrentValue: "current" };
      case "Core/GetUserList": return mode === "players" ? { one: {} } : {};
      case "Core/GetStatus": return { appState: mode === "not-ready" ? "Stopped" : status };
      case "Core/GetTasks": return [];
      case "Core/GetUpdates": {
        if (!pending) return {};
        if (mode === "lost-ready") status = "Stopped";
        if (mode === "echo" || mode === "lost-ready" || ++polls < 3) return { entries: [{ contents: pending }] };
        return { entries: [{}, { contents: "§6AmpProbe has " + score + " [" + objective + "]" }] };
      }
      case "Core/SendConsoleMessage":
        pending = args.message;
        await verify!();
        if (mode === "settings-drift") files.set("server.properties", Buffer.from(properties.replace("25571", "25573")));
        return;
      case "MinecraftModule/AcceptEULA": return verify!(true);
      case "Core/Start": return verify!();
      case "Core/Stop":
        status = "Stopped";
        if (mode !== "unconfirmed") await verify!();
        return;
      default: throw new Error("unexpected " + op);
    }
  });
  return { result, local, gameEndpoint, note, source, item, events, stopped: vi.fn(), exercise: "protocol", acceptEula: false };
}

it.each([
  ["linked", "unexpected-game-file"], ["oversized", "invalid-game-file-size"], ["partial", "incomplete-game-file"],
  ["ops", "unexpected-game-users"], ["duplicate", "game-isolation-unconfirmed"], ["no-agreement", "game-agreement-unconfirmed"],
])("requires exact launch properties and complete regular files (%s)", async (mode, reason) => {
  await expect(readLaunchFiles(fixture(mode).local, {})).rejects.toThrow(reason);
});

it("inspects empty or populated startup files without exposing logs or raw versions", async () => {
  expect(await inspectStartup(fixture("empty").local)).toMatchObject({ hasAgreementFile: false, properties: false, world: false });
  const state = await inspectStartup(fixture().local);
  expect(state).toMatchObject({ hasAgreementFile: true, world: true, properties: true, javaIssue: true, java: 21 });
  expect(JSON.stringify(state)).not.toContain("Temurin");
  await expect(verifyStoppedWorld({ source: {} })).rejects.toThrow("invalid-game-evidence");
  await expect(verifyStoppedWorld(fixture("level"))).rejects.toThrow("invalid-saved-world");
});

it.each(["AwaitingUserInput", "Stopped", "Starting", "invalid"])("bounds launch polling while %s", async state => {
  const result: Record<string, any> = {};
  const local = vi.fn(async (op: string) => op === "Core/GetStatus" ? { state } :
    { entries: state === "invalid" ? {} : [{ contents: "UnsupportedClassVersionError while preparing level" }] });
  await expect(awaitReady({ local, result }, false)).rejects.toThrow(state === "invalid" ? "invalid-game-updates" :
    state === "AwaitingUserInput" ? "unexpected-game-prompt" : state === "Stopped" ? "game-start-failed" : "game-start-timeout");
  if (state !== "invalid") expect(result).toMatchObject({ javaCompatibility: true, worldPrepared: true });
  expect(result.startStates).toHaveLength(1);
});

it.each(["players", "not-ready", "echo", "lost-ready"])("requires a fresh, independently printed score (%s)", async mode => {
  const trial = fixture(mode);
  await expect(checkScore(trial)).rejects.toThrow(mode === "players" ? "unexpected-game-users" :
    mode === "echo" ? "game-command-unconfirmed" : "game-no-longer-ready");
  const commands = trial.local.mock.calls.filter(([op]) => op === "Core/SendConsoleMessage");
  expect(commands).toHaveLength(mode === "players" || mode === "not-ready" ? 0 : 1);
});

it("observes an existing stop, waits for tasks and never requests a second one", async () => {
  let reads = 0;
  const local = vi.fn(async (op: string) => {
    if (op === "Core/GetStatus") return { AppState: ++reads < 3 ? "Stopping" : "Stopped" };
    if (op === "Core/GetTasks") return reads === 3 ? [{}] : [];
    if (op === "Core/GetUserList") return {};
    throw new Error("unexpected mutation");
  });
  const result = {};
  await stopGame({ local, result, item, note: vi.fn() });
  expect(reads).toBe(4);
  expect(result).toEqual({ gameStopped: true });
  await expect(stopGame({ local: async (op: string) => op === "Core/GetStatus" ? { state: "Stopping" } : {},
    result: {}, item, note: vi.fn() })).rejects.toThrow("game-stop-unconfirmed");
});

it("still confirms the stop after a journal failure", async () => {
  const trial = fixture("game-stop-requested");
  await expect(stopGame(trial)).rejects.toThrow("journal full");
  expect(trial.events).toEqual(["game-stop-requested", "game-stopped"]);
  expect(trial.result.gameStopped).toBe(true);
});

it("prevents boot, repeat agreement and recovery without the expected proof", async () => {
  const boot = { ...fixture(), exercise: "boot", acceptEula: true };
  await expect(runWorld({ ...boot, exercise: "other" })).rejects.toThrow("invalid-game-exercise");
  await expect(runWorld({ ...boot, exercise: "playback" })).rejects.toThrow("unconfirmed-restored-world");
  await expect(runWorld({ ...boot, exercise: "forceexit" })).rejects.toThrow("unverified-restored-copy");
  await expect(runWorld({ ...boot, acceptEula: false })).rejects.toThrow("explicit-minecraft-agreement-required");
  await expect(runWorld(boot)).rejects.toThrow("unexpected-game-agreement");
  const virgin = { ...fixture("no-agreement"), exercise: "boot", acceptEula: true };
  await expect(runWorld({ ...virgin, source: { ...source, previousAgreement: "prior" } })).rejects.toThrow("game-agreement-changed");
  await expect(runWorld(virgin)).rejects.toThrow("game-agreement-unconfirmed");
  expect(virgin.local.mock.calls.filter(([op]) => op === "MinecraftModule/AcceptEULA")).toHaveLength(1);
  expect(virgin.local.mock.calls.some(([op]) => op === "Core/Start")).toBe(false);
});

it.each([
  ["unmatched", "game-endpoint-unconfirmed"], ["drift", "game-endpoint-changed"], ["offline", "game-endpoint-changed"],
  ["port", "game-endpoint-changed"], ["settings-drift", "game-endpoint-changed"],
  ["timeout", "game-status-timeout"], ["down", "game-status-unavailable"], ["version", "game-status-mismatch"],
  ["unconfirmed", "game-stop-unconfirmed"], ["ok", ""],
])("checks the selected Java endpoint against a simulated status reply (%s)", async (mode, reason) => {
  const trial = fixture(mode);
  probe.mockReset().mockResolvedValue(mode === "down" || mode === "timeout"
    ? { online: false, error: mode === "down" ? "offline" : "timed out" }
    : { ...destination, online: true, protocol: "mineflayer", playersOnline: 0, maxPlayers: 1,
      details: { protocol: 769 }, version: mode === "version" ? "different" : source.version });
  const run = runWorld(trial);
  if (reason) await expect(run).rejects.toThrow(reason);
  else {
    await run;
    expect(trial.result.javaStatus).toEqual({ playersOnline: 0, maxPlayers: 1, protocol: 769, versionVerified: true });
    expect(trial.events).toContain("status-verified");
    expect(JSON.stringify(trial.result)).not.toContain(destination.host);
  }
  if (reason.startsWith("game-endpoint")) expect(probe).not.toHaveBeenCalled();
  else expect(probe).toHaveBeenCalledWith(destination.host, destination.port, 3000);
  const stops = trial.local.mock.calls.filter(([op]) => op === "Core/Stop");
  expect(stops).toHaveLength(mode === "unmatched" ? 0 : 1);
  if (!["unmatched", "unconfirmed"].includes(mode)) expect(trial.result.gameStopped).toBe(true);
});
