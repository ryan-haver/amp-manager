import { expect, it, vi } from "vitest";
import { javaDefaults } from "./lab-game-fixture.js";

vi.mock("node:timers/promises", async original => ({
  ...await original<typeof import("node:timers/promises")>(), setTimeout: async () => {},
}));
const script = "../../../scripts/lib/amp-lab-game.mjs";
const { checkGamePlan, checkGameConfig, inspectGameLayout, configureGame, checkGameRelease, installGame,
  verifyInstalledGame, rejectedGameAttempt } = await import(script);
const item = { id: "735874b5-a2b8-4ee5-a482-e168c06b63da" };
const fixture = "amp-manager-" + item.id;
const official = "MinecraftModule.Minecraft.ServerType";
const version = "MinecraftModule.Minecraft.SpecificVersion";
const java = "MinecraftModule.Java.JavaVersion";
const whitelist = "MinecraftModule.Game.Whitelist";
const base = () => ({ item, note: vi.fn(), stopped: vi.fn(), result: {} as Record<string, any> });
const dir = (Name: string) => ({ Name, isDirectory: true });
const file = (filename: string, Size: number) => ({ filename, isDirectory: false, Size });
const fresh = [dir(fixture), dir("plugins"), file("__AMPBackupManifest.ampjson", 12), file("server.properties", 0)];
const privateSettings = {
  "Game.Whitelist": true, "Game.EnforceWhitelist": true, "Minecraft.ViewDistance": 4,
  "Minecraft.SimulationDistance": 4, "Limits.MaxPlayers": 1,
};
function rows(overrides: Record<string, unknown> = {}) {
  return Object.entries({ ...javaDefaults, ...overrides }).map(([name, CurrentValue]) => ({
    Node: "MinecraftModule." + name, CurrentValue,
    ...(name === "Minecraft.ServerType" ? { EnumValues: { "10": "Official" } } : {}),
  }));
}

it.each(["tasks", "corrupt", "ok"])("checks idle state and the exact legacy transfer before approving a game plan (%s)", async fault => {
  const opts = base();
  const local = vi.fn(async (op: string, _args: unknown, verify: (data: object) => void) => {
    switch (op) {
      case "Core/GetTasks": return fault === "tasks" ? [{}] : [];
      case "Core/GetUserList": return {};
      case "Core/GetSettingsSpec": return {};
      case "FileManagerPlugin/GetDirectoryListing": return fresh;
      case "FileManagerPlugin/GetFileChunk": return verify({ Result: Buffer.from(fault === "ok" ?
        "amp-manager baseline " + item.id : "wrong").toString("base64") });
      default: throw new Error("unexpected method");
    }
  });
  const run = checkGamePlan({ ...opts, local });
  if (fault !== "ok") await expect(run).rejects.toThrow(fault === "tasks" ? "lab-tasks-need-review" : "lab-file-content-mismatch");
  else {
    await run;
    expect(opts.result.legacyRead).toBe(true);
    expect(opts.result.gamePlan).toMatchObject({ users: 0, jar: false, world: false, eula: false });
  }
});

it.each(["localhost", "192.168.44.6", "tasks", "missing", "disagree"])("summarizes setting types and rejects inconsistent defaults (%s)", async mode => {
  const opts = base();
  const entries = rows({ "Minecraft.ServerIPBinding": mode, "Minecraft.LevelName": "private-name",
    "Minecraft.SpecificVersion": "", "Limits.MaxPlayers": null, "Minecraft.ViewDistance": [1],
    "Minecraft.SimulationDistance": "private-value", "Java.MinHeapSizeMB": { value: 256 } });
  const local = async (op: string) => {
    switch (op) {
      case "Core/GetTasks": return mode === "tasks" ? [{}] : [];
      case "Core/GetSettingsSpec": return { minecraft: mode === "missing" ? entries.slice(1) : entries };
      case "Core/GetConfig": return { Node: official, CurrentValue: mode === "disagree" ? 14 : 10 };
      case "Core/GetConfigs": return entries;
      case "Core/GetSettingValues": return {};
      default: throw new Error("unexpected method");
    }
  };
  const errors: Record<string, string> = { tasks: "lab-tasks-need-review", missing: "game-setting-unavailable", disagree: "game-settings-disagree" };
  const run = checkGameConfig({ ...opts, local });
  if (errors[mode]) await expect(run).rejects.toThrow(errors[mode]);
  else {
    await run;
    expect(opts.result.gameConfig.settings).toMatchObject({
      binding: { value: mode === "localhost" ? "loopback" : "specific" }, world: { value: "other" },
      version: { value: "blank" }, maxPlayers: { value: "null" }, view: { value: "list" },
      minimum: { value: "object" }, simulation: { value: "string" },
    });
    expect(JSON.stringify(opts.result)).not.toMatch(/private-|192\.168/);
  }
});

it.each(["ok", "partial"])("only inspects bounded known metadata and omits private paths (%s)", async fault => {
  const opts = base();
  const local = vi.fn(async (op: string, args: Record<string, string>) => {
    switch (op) {
      case "Core/GetTasks": return [];
      case "Core/GetUserList": return {};
      case "FileManagerPlugin/GetDirectoryListing":
        if (args.Dir) { expect(args.Dir).toBe("plugins"); return [{}]; }
        return [...fresh, { ...dir("private-link"), linkTarget: "private-target" }, dir(".."), dir("."),
          file("ops.json", 2), file("usercache.json", 300), { Name: "private-file", sizeBytes: 4, isDirectory: false }];
      case "FileManagerPlugin/ReadFileChunk":
        expect(args.Filename).toBe("ops.json");
        return { Result: fault === "partial" ? "" : "W10=" };
      default: throw new Error("unexpected method");
    }
  });
  const run = inspectGameLayout({ ...opts, local });
  if (fault === "partial") await expect(run).rejects.toThrow("incomplete-game-file");
  else {
    await run;
    expect(opts.result.layout).toEqual(expect.arrayContaining([
      expect.objectContaining({ category: "fixture" }), expect.objectContaining({ category: "plugins", entries: 1 }),
      expect.objectContaining({ category: "backup-manifest", bytes: 12 }),
      expect.objectContaining({ category: "other", link: true }),
      expect.objectContaining({ category: "ops.json", emptyList: true }),
    ]));
    expect(JSON.stringify(opts.result)).not.toMatch(/private-|amp-manager-/);
    expect(local.mock.calls.filter(([op]) => op.endsWith("ReadFileChunk"))).toHaveLength(1);
  }
});

it.each([
  ["missing", "game-layout-changed"], ["linked", "game-layout-changed"], ["occupied", "game-layout-changed"],
  ["missing-setting", "game-setting-unavailable"], ["locked", "game-setting-locked"],
  ["preconfigured", "unexpected-game-defaults"], ["invalid-type", "unexpected-game-defaults"],
  ["unconfirmed", "game-settings-unconfirmed"], ["limits", "game-settings-unconfirmed"],
  ["busy", "game-not-idle"], ["string", ""],
])("checks the initial configuration before any change (%s)", async (mode, reason) => {
  let privateMode = false;
  const local = vi.fn(async (op: string, args: Record<string, any>, verify: () => Promise<void>) => {
    switch (op) {
      case "Core/GetTasks": return [];
      case "Core/GetUserList": return mode === "busy" ? { online: {} } : {};
      case "FileManagerPlugin/GetDirectoryListing":
        if (args.Dir) return mode === "occupied" ? [{}] : [];
        if (mode === "linked") return [{ ...dir(fixture), isLink: true }];
        return mode === "missing" ? fresh.slice(1) : fresh;
      case "Core/GetConfigs": {
        const list = rows({ ...(privateMode ? privateSettings : {}), "Minecraft.ServerType": mode === "invalid-type" ? "Paper" : "Official",
          ...(privateMode && mode === "limits" ? { "Limits.MaxPlayers": 5 } : {}),
          ...(mode === "preconfigured" ? { "Game.Whitelist": true } : {}) });
        if (mode === "missing-setting") return list.slice(1);
        return list.map(row => row.Node === whitelist ? { ...row, IsReadOnly: mode === "locked" } : row);
      }
      case "Core/SetConfig": return verify();
      case "Core/GetConfig": return { Node: whitelist, CurrentValue: mode === "unconfirmed" ? [true] : "true" };
      case "Core/SetConfigs": privateMode = true; return verify();
      default: throw new Error("unexpected method");
    }
  });
  const opts = base();
  const run = configureGame({ ...opts, source: {}, local });
  if (reason) await expect(run).rejects.toThrow(reason);
  else {
    await run;
    expect(opts.result.configured).toBe(true);
  }
  if (mode === "limits") {
    expect(opts.result.whitelisted).toBe(true);
    expect(opts.result.configured).toBeUndefined();
  }
  if (!["string", "unconfirmed", "limits"].includes(mode)) expect(local.mock.calls.some(([op]) => op.startsWith("Core/Set"))).toBe(false);
});

it("refuses a retry with no matching failed preflight report", () => {
  const read = () => ({ saved: "{}", history: '{"event":"result"}' });
  expect(() => rejectedGameAttempt({}, { recheck: "A" }, "configure", read)).toThrow("existing-lab-journal");
});

const choices = ["1.20 (release)", "1.20.1 (release)", "1.20.0 (release)", "1.20.2-rc (snapshot)", "1.19.99 (release)", "1.19 (release)"];
const menu = Object.fromEntries(choices.map(choice => [choice, choice]));
function installation(mode: string) {
  const opts = base();
  const source: Record<string, any> = { gameProof: { install: "verified" } };
  let installed = false, polls = 0, selected = false, recheck = "";
  const local = vi.fn(async (op: string, args: Record<string, string>, verify: () => Promise<void>) => {
    switch (op) {
      case "Core/GetTasks": return [];
      case "Core/GetUserList": return {};
      case "Core/GetConfigs": return rows(privateSettings);
      case "Core/GetStatus":
        polls++;
        return { appState: mode === "failed" ? "Failed" : mode === "timeout" || polls <= 2 ? "Updating" : "Stopped" };
      case "Core/GetConfig": {
        const Node = mode === "wrong-node" ? "other" : version;
        if (mode === "no-list") return { Node, CurrentValue: "snapshot" };
        if (mode === "alias") return { Node, CurrentValue: "default", EnumValues: { default: "stable" } };
        const CurrentValue = recheck === "version" ? choices[0] : selected ? choices[1] : choices[3];
        return { Node, CurrentValue, EnumValues: selected && mode === "changed" ? {} : menu };
      }
      case "Core/SetConfig":
        expect(args.value).toBe("1.20.1 (release)");
        selected = true;
        return verify();
      case "Core/UpdateApplication": installed = true; return verify();
      case "FileManagerPlugin/GetDirectoryListing":
        if (args.Dir) return [];
        if (!installed || mode === "missing") return fresh;
        if (recheck === "linked") return [{ ...dir("mods"), linkTarget: "other" }];
        return [...fresh, { Name: "minecraft.jar", Size: recheck === "changed" ? 2048001 : 2048000,
          isDirectory: false, isSymbolicLink: mode === "linked" }];
      case "FileManagerPlugin/CalculateFileMD5Sum": return { Result: "a".repeat(32) };
      default: throw new Error("unexpected method");
    }
  });
  return { ...opts, source, local, change: (next: string) => { recheck = next; } };
}

it.each([
  ["wrong-node", "game-release-unconfirmed"], ["no-list", "game-release-unconfirmed"],
  ["changed", "game-version-mismatch"], ["missing", "game-package-missing"], ["linked", "unexpected-game-package"],
  ["failed", "unexpected-install-state"], ["timeout", "game-install-timeout"], ["alias", ""], ["pin", ""],
])("bounds installation and verifies the selected release (%s)", async (mode, error) => {
  const opts = installation(mode);
  const run = installGame(opts);
  if (error) await expect(run).rejects.toThrow(error);
  else {
    await run;
    expect(opts.result).toMatchObject({ release: mode === "pin" ? "specific" : "latest", installed: true, configurationRetained: true });
    expect(opts.result.installStates).toHaveLength(2);
  }
  const updates = opts.local.mock.calls.filter(([op]) => op === "Core/UpdateApplication");
  expect(updates).toHaveLength(["wrong-node", "no-list", "changed"].includes(mode) ? 0 : 1);
});

it("rechecks the package and pinned version before starting the world", async () => {
  const opts = installation("pin");
  await expect(verifyInstalledGame(opts)).rejects.toThrow("invalid-game-evidence");
  await installGame(opts);
  opts.source.package = opts.result.jar;
  opts.source.version = opts.result.gameVersion;
  await verifyInstalledGame(opts);
  expect(opts.result.packageVerified).toBe(true);
  for (const [change, error] of [["linked", "game-layout-changed"], ["changed", "game-package-changed"], ["version", "game-version-mismatch"]]) {
    opts.change(change);
    await expect(verifyInstalledGame(opts)).rejects.toThrow(error);
  }
});

it.each(["version", "java", "empty", "ok"])("reviews named release and Java menus without leaking unknown labels (%s)", async mode => {
  const opts = base();
  const local = async (op: string, args: Record<string, string>) => {
    if (op === "Core/GetTasks") return [];
    if (op === "Core/GetUserList") return {};
    if (op !== "Core/GetConfig") throw new Error("unexpected method");
    if (args.node === version) return { Node: mode === "version" ? java : version, CurrentValue: "Latest",
      ...(mode === "empty" ? {} : { EnumValues: { ...menu, Latest: "credential-123", default: "Official" } }) };
    return { Node: mode === "java" ? version : java,
      ...(mode === "empty" ? {} : { EnumValues: { one: "Temurin 21", two: "GraalVM 21", unknown: "Auto" } }) };
  };
  const run = checkGameRelease({ ...opts, local });
  if (mode === "version" || mode === "java") await expect(run).rejects.toThrow("game-setting-unavailable");
  else {
    await run;
    expect(opts.result.javaOptions).toEqual(mode === "empty" ? [] : ["21"]);
    expect(JSON.stringify(opts.result)).not.toContain("credential-123");
  }
});
