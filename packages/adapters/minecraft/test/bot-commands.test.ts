import { execFile } from "node:child_process";
import { createRequire } from "node:module";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { privateBot, runBot } from "./bot-command-fixture.js";

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

it("reports the version, dimension and rounded position of a spawned player", () => {
  const sample = runBot("connect-test", privateBot);
  expect(sample.forge).toHaveBeenCalledWith(sample.bot._client);
  sample.bot.emit("spawn");
  expect(sample.logs).toEqual([]);
  sample.bot.emit("forcedMove");
  expect(sample.exits).toEqual([0]);
  expect(sample.report()).toMatchObject({ position: { x: 1, y: 71, z: -3 }, server: "127.0.0.1:25568",
    summary: { passed: 6, failed: 0 } });
  expect(sample.bot.quit).toHaveBeenCalledOnce();
});

it("requires both player position and spawn in one world", async () => {
  const sample = runBot("acceptance", { MC_SERVER_HOST: "localhost", MC_BOT_USERNAME: "Player", MC_AUTH: "offline" });
  sample.bot.emit("forcedMove");
  sample.bot.emit("respawn");
  sample.bot.emit("spawn");
  expect(sample.logs).toEqual([]);
  sample.bot.emit("forcedMove");
  sample.bot.emit("end");
  await vi.advanceTimersByTimeAsync(250);
  expect(sample.exits).toEqual([0]);
  expect(sample.report()).toMatchObject({ success: true, version: "1.20.1" });
});

it.each(["missing-game", "missing-entity", "null-position", "nonfinite", "version"])(
  "declines incomplete connection data (%s)", mode => {
    const sample = runBot("connect-test", {}, { args: ["localhost", "25562"], forgeFails: true });
    const bot = sample.bot;
    if (mode === "missing-game") Reflect.deleteProperty(bot, "game");
    if (mode === "missing-entity") Reflect.deleteProperty(bot, "entity");
    if (mode === "null-position") Object.assign(bot.entity, { position: null });
    if (mode === "nonfinite") bot.entity.position.z = NaN;
    if (mode === "version") bot.version = "1.19.2";
    bot.emit("forcedMove");
    bot.emit("spawn");
    bot.emit("end");
    expect(sample.exits).toEqual([1]);
    expect(sample.report()).toMatchObject({ forgeHandshakePlugin: false, server: "localhost:25562" });
    expect(sample.report().summary.failed).toBeGreaterThan(0);
    if (["nonfinite", "null-position"].includes(mode)) expect(sample.report().position).toBeUndefined();
  });

it.each([["Forge Realms: banned", "true", 1], ["Missing mods", "false", 1], ["FML handshake", "true", 0]] as const)(
  "reports Forge enforcement only with a matching kick and opt-in %#", (reason, enabled, code) => {
    const sample = runBot("connect-test", { MC_FORGE_HANDSHAKE: "false", MC_ALLOW_FORGE_KICK: enabled });
    sample.bot.emit("kicked", { text: reason });
    expect(sample.exits).toEqual([code]);
    expect(sample.forge).not.toHaveBeenCalled();
    expect(sample.report()).toMatchObject({ kicked: true, kickReason: JSON.stringify({ text: reason }) });
    if (code === 0) expect(sample.report().summary).toMatchObject({ passed: 2, failed: 0 });
  });

it("retains the first result when quitting a timed-out bot emits a disconnect", async () => {
  const sample = runBot("connect-test");
  sample.bot.quit.mockImplementation(() => sample.bot.emit("end"));
  await vi.advanceTimersByTimeAsync(30000);
  expect(sample.exits).toEqual([2]);
  expect(sample.report()).toMatchObject({ error: "Connection timeout" });
  expect(sample.logs).toHaveLength(1);
});

it("fails if the client cannot quit or the report pipe could not drain", () => {
  const sample = runBot("connect-test");
  sample.bot.quit.mockImplementation(() => { throw new Error("private"); });
  sample.bot.emit("spawn");
  sample.bot.emit("forcedMove");
  expect(sample.exits).toEqual([1]);
  expect(sample.report()).toMatchObject({ error: "Bot disconnect failed" });
  expect(sample.logs.join("")).not.toContain("private");
  const pipe = runBot("connect-test", {}, { pipeError: true });
  pipe.bot.emit("spawn");
  pipe.bot.emit("forcedMove");
  expect(pipe.exits).toEqual([1]);
});

it("drains a large JSON report through a real pipe before exit", async () => {
  const child = `
    const { createReporter } = require("./mineflayer-bot/lib/report");
    const send = createReporter(process, {}, { payload: "x".repeat(524288), last: true });
    send(0);
    send(1);
  `;
  const { stdout, stderr } = await promisify(execFile)(process.execPath, ["-e", child], { windowsHide: true, timeout: 5000 });
  expect(stderr).toBe("");
  const report = JSON.parse(stdout);
  expect(report.last).toBe(true);
  expect(report.payload).toHaveLength(524288);
});

it.each(["death", "kicked", "error", "end", "timeout", "invalid"])("rejects incomplete game acceptance (%s)", async event => {
  const sample = runBot("acceptance", { ...privateBot, MC_LOADER: "forge-legacy", MC_VERSION: "1.12.2" },
    { modules: { "minecraft-data": versionData() } });
  expect(sample.forge).toHaveBeenCalledWith(sample.bot._client);
  if (event === "timeout") await vi.advanceTimersByTimeAsync(120000);
  else if (event === "invalid") {
    sample.bot.entity.position.y = Infinity;
    sample.bot.emit("spawn");
    sample.bot.emit("forcedMove");
  } else sample.bot.emit(event, new Error("private"));
  sample.bot.emit("spawn");
  sample.bot.emit("forcedMove");
  await vi.advanceTimersByTimeAsync(250);
  expect(sample.exits).toEqual([1]);
  expect(sample.logs).toHaveLength(1);
  expect(sample.logs.join("")).not.toContain("private");
  expect(sample.report()).toMatchObject({ success: false, loader: "forge-legacy" });
});

function versionData() {
  return Object.assign((version: string) => version === "unknown" ? undefined :
    { version: { type: "pc", version: 765, "<": () => false, ">": () => false } },
  { versionsByMinecraftVersion: { pc: { "1.21.2": { version: 768 } } } });
}

it("validates version arguments and data without creating a client", () => {
  const options = { args: ["--check-version"], modules: { "minecraft-data": versionData() } };
  expect(() => runBot("acceptance", {}, { args: ["--extra"] })).toThrow("Expected no arguments");
  expect(() => runBot("acceptance", {}, options)).toThrow("Set MC_VERSION");
  for (const version of ["1.20.1", "unknown"]) {
    const sample = runBot("acceptance", { MC_VERSION: version }, options);
    expect(sample.createBot).not.toHaveBeenCalled();
    expect(sample.report().success).toBe(version === "1.20.1");
    if (version === "unknown") expect(sample.process.exitCode).toBe(2);
  }
});

const diagnostics = ["connect-test", "mod-validator", "inventory-test", "jei-client-test", "create-mechanics-test", "pathfinding-test"] as const;
for (const command of diagnostics) {
  it.each(["error", "end", "kicked", "timeout"])("reports " + command + " %s only once", async event => {
    const sample = runBot(command);
    if (event === "timeout") await vi.advanceTimersByTimeAsync(90000);
    else if (event === "error") sample.bot.emit("error", new Error("offline"));
    else sample.bot.emit(event, "not ready");
    const code = command === "connect-test" && event !== "timeout" ? 1 : 2;
    expect(sample.exits).toEqual([code]);
    expect(sample.report().tests.at(-1).passed).toBe(false);
    expect(sample.report().error).toBeTruthy();
    sample.bot.emit("end");
    expect(sample.logs).toHaveLength(1);
  });
}

it.each(["verified", "mismatch", "unconfigured"])("checks multiline mod output and limits retained chat (%s)", async mode => {
  const env = { ...privateBot, MC_EXPECTED_MODS: mode === "unconfigured" ? "" : "jei,create,config",
    MC_MOD_VERSIONS: "15.0,,1.2", MC_FORGE_HANDSHAKE: mode === "unconfigured" ? "false" : "true" };
  const sample = runBot("mod-validator", env, { forgeFails: mode === "mismatch" });
  sample.bot.emit("messagestr", "Mods: jei,create,config@1.2", "system");
  sample.bot.emit("spawn");
  await vi.advanceTimersByTimeAsync(2000);
  expect(sample.bot.chat).toHaveBeenCalledWith("/mods");
  sample.bot.emit("messagestr", "3 mods loaded", "system");
  sample.bot.emit("messagestr", "Mods: create, jei", "system");
  sample.bot.emit("messagestr", "[JEI] v15.0", "system");
  for (let i = 0; i < 500; i++) sample.bot.emit("messagestr", "chat", "system");
  sample.bot.emit("messagestr", "config (" + (mode === "mismatch" ? "1.4" : "1.2") + ")", "system");
  await vi.advanceTimersByTimeAsync(5000);
  sample.bot.emit("end");
  expect(sample.exits).toEqual([mode === "mismatch" ? 1 : 0]);
  const report = sample.report();
  expect(report.chatLog).toHaveLength(500);
  expect(report.modCount).toBe(3);
  expect(report.foundMods).toHaveLength(4);
  if (mode !== "unconfigured") {
    expect(report.forgeHandshakePlugin).toBe(mode === "verified");
    expect(report.summary).toMatchObject({ modsValidated: 3, modsFound: 3, failed: mode === "mismatch" ? 1 : 0 });
  } else expect(report.summary.message).toMatch("No validation");
});

const fromBot = createRequire(path.resolve("mineflayer-bot/acceptance.cjs"));
it("prevents incompatible loaders and forwards an explicit client cache", () => {
  const { acceptanceOptions } = fromBot("./lib/acceptance-options");
  expect(() => acceptanceOptions({ ...privateBot, MC_LOADER: "neoforge" })).toThrow("matching modded client");
  expect(() => acceptanceOptions({ ...privateBot, MC_LOADER: "forge-legacy", MC_VERSION: "" })).toThrow("Legacy Forge");
  expect(acceptanceOptions({ ...privateBot, MC_AUTH_CACHE: "local-cache" }).options.profilesFolder).toBe("local-cache");
});

it("handles irregular chat components and partially populated recipe tables", () => {
  const { kickReasonText } = fromBot("./lib/kick-reasons");
  const { ingredientCount, recipesForItem, countRecipes } = fromBot("./lib/recipes");
  const reason: { reason?: unknown } = {};
  reason.reason = reason;
  expect(kickReasonText(reason)).toBe("[object Object]");
  expect(ingredientCount(undefined)).toBe(0);
  expect(ingredientCount({})).toBe(0);
  expect(recipesForItem(undefined, 5)).toEqual([]);
  expect(countRecipes({ 3: {}, 4: [{}] })).toBe(1);
});

it("ignores empty mod entries and retains the first version reported", () => {
  const { parseModListMessage, evaluateExpectedMods } = fromBot("./lib/mod-list");
  expect(parseModListMessage(null)).toEqual({ mods: [] });
  expect(parseModListMessage("Mods: ,Multi Word Name,,Other@1.0")).toEqual({
    mods: [{ name: "multi word name" }, { name: "other", version: "1.0" }],
  });
  const result = evaluateExpectedMods([null, "", "x", { name: "X", version: "1" }, { name: "x", version: "2" }],
    [null, "", "x"], ["", "", "1"]);
  expect(result.foundModNames).toEqual(["x"]);
  expect(result.tests).toHaveLength(1);
  expect(result.allPassed).toBe(true);
});
