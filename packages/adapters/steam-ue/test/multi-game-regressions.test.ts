import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { beforeEach, afterEach, expect, it } from "vitest";
import { SteamUEAdapter, STEAM_UE_LOG_RULES } from "../src/index.js";

const adapter = new SteamUEAdapter();
let root: string;
beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), "ue-regressions-")); });
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));
function put(name: string, data: string | Buffer = Buffer.alloc(64, 1)) {
  const file = path.join(root, name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, data);
  return file;
}

it.each(["arkmodule", "arksurvivalascended", "palworldmodule", "satisfactorymodule", "enshroudedmodule", "conanexilesmodule"])("recognizes official module %s", module => {
  expect(adapter.matchesInstance({ module: ` ${module.toUpperCase()} ` })).toBe(true);
  expect(adapter.supportedAmpModules.map(v => v.toLowerCase())).toContain(module);
});
it.each(["PalworldServer01", "ARKSurvivalAscended", "Satisfactory01", "Enshrouded01", "ConanExiles01", "ShooterGameServer01", "PalServer02", "ARKSurvivalEvolvedServer3", "Soulmask01", "Icarus01"])("recognizes AMP instance %s", instanceName => {
  expect(adapter.matchesInstance({ module: "GenericModule", instanceName })).toBe(true);
});
it.each(["Palworldish", "ARKanoid01", "ConanExilesTools", "SatisfactoryPlanner", "MyPalworldServer01", "Minecraft01"])("does not hijack %s", instanceName => {
  expect(adapter.matchesInstance({ module: "GenericModule", instanceName })).toBe(false);
});

it("keeps chunks, base/patch pairs and unrelated patches under every cleanup policy", async () => {
  for (const name of ["pakchunk1-Windows.pak", "pakchunk2-Windows.pak", "pakchunk1-Windows_P.pak", "Weather.pak", "Weather_P.pak", "Other_P.pak"]) put(name);
  const report = await adapter.detectConflicts(root);
  expect(report.mods.map(m => m.id)).toContain("pakchunk2-Windows");
  expect(report.conflicts).toEqual([]);
  for (const policy of ["keep_newest", "keep_oldest", "quarantine_all_conflicting"] as const) {
    expect((await adapter.resolveConflicts(report, policy)).movedFiles).toEqual([]);
  }
  expect(fs.readdirSync(root)).toHaveLength(6);
});

it.each(["PalGameLocalSettings", "/Script/Pal.PalGameWorldSettings", "ServerSettings"])("accepts game-specific GameUserSettings section %s", async section => {
  expect(await adapter.validateConfig("GameUserSettings.ini", `[${section}]\nExpRate=1`)).toMatchObject({ valid: true, issues: [] });
});
it.each(["oops", '"oops"', "true", "NaN", "Infinity"])("rejects nonnumeric Palworld rates %s", async value => {
  const report = await adapter.validateConfig("PalWorldSettings.ini", `[/Script/Pal.PalGameWorldSettings]\nOptionSettings=(ExpRate=${value})`);
  expect(report).toMatchObject({ valid: false, issues: [expect.objectContaining({ key: "ExpRate", severity: "High" })] });
});
it("accepts stock boolean toggle keys whose names end in Damage", async () => {
  expect(await adapter.validateConfig(
    "PalWorldSettings.ini",
    "[/Script/Pal.PalGameWorldSettings]\nOptionSettings=(bEnablePlayerToPlayerDamage=False,bEnableFriendlyFire=False,ExpRate=1.5)"
  )).toMatchObject({ valid: true, issues: [] });
  expect(await adapter.validateConfig(
    "GameUserSettings.ini",
    "[ServerSettings]\nClampResourceHarvestDamage=True\nHarvestAmountMultiplier=2.0"
  )).toMatchObject({ valid: true, issues: [] });
});

it.each([
  "LogPakFile: Display: FPakPlatformFile mounted Example.pak successfully",
  "LogPakFile: Display: Pak file signature verified successfully",
  "LogNet: Display: UNetConnection::Tick completed in 0.1 ms",
  "LogNet: Display: UNetDriver::TickFlush completed",
])("does not promote informational UE logs: %s", text => {
  expect(STEAM_UE_LOG_RULES.filter(r => ["ue-pak-mount-failure", "ue-netdriver-eos-failure"].includes(r.id ?? "")).some(r => r.pattern.test(text))).toBe(false);
  expect(adapter.parseLogs(text).rootCauses).toEqual([]);
});
it.each([
  ["ue-pak-mount-failure", "FPakPlatformFile failed to mount Broken.pak"],
  ["ue-pak-mount-failure", "LogPakFile: Error: FPakPlatformFile mount failed"],
  ["ue-netdriver-eos-failure", "UNetConnection::Tick: Connection TIMED OUT"],
  ["ue-netdriver-eos-failure", "LogNet: Error: UNetDriver::TickFlush failed"],
])("preserves failure detection for %s", (id, text) => {
  expect(STEAM_UE_LOG_RULES.find(r => r.id === id)!.pattern.test(text)).toBe(true);
});

it.each(["world0", "world1", "3ad85aea_old"])("recognizes Enshrouded save %s", async name => {
  const file = put(name);
  expect(await adapter.validateSave(file)).toMatchObject({ valid: true, detectedSaveFormat: "enshrouded" });
  put(name, "");
  expect(await adapter.validateSave(file)).toMatchObject({ valid: false, issues: [expect.stringContaining("0 bytes")] });
});
it("validates Conan game.db SQLite headers, truncation and empty saves", async () => {
  const file = put("game.db", Buffer.concat([Buffer.from("SQLite format 3\0"), Buffer.alloc(48)]));
  expect(await adapter.validateSave(file)).toMatchObject({ valid: true, detectedSaveFormat: "conan-exiles" });
  put("game.db", Buffer.alloc(64, 1));
  expect(await adapter.validateSave(file)).toMatchObject({ valid: false, issues: [expect.stringContaining("SQLite header")] });
  put("game.db", "SQLite");
  expect(await adapter.validateSave(file)).toMatchObject({ valid: false, issues: [expect.stringContaining("truncated")] });
  put("game.db", "");
  expect(await adapter.validateSave(file)).toMatchObject({ valid: false, issues: [expect.stringContaining("0 bytes")] });
});
