import fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { gzipSync } from "node:zlib";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BepInExAdapter, type FetchLike } from "../src/bepinex-adapter.js";

const adapter = new BepInExAdapter();
let root: string;
function put(name: string, body: string | Buffer = "payload") {
  const file = path.join(root, name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, body);
  return file;
}
beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), "unity-remediation-")); });
afterEach(() => fs.rmSync(root, { force: true, recursive: true }));

describe("JSON and YAML configuration (V Rising, mod configs)", () => {
  it("validates V Rising ServerHostSettings.json without treating JSON lines as CFG entries", async () => {
    const content = JSON.stringify({
      Name: "Castle", Port: 9876, QueryPort: 9877, MaxConnectedUsers: 40, MaxConnectedAdmins: 4,
      Rcon: { Enabled: false, Port: 25575 }, Tags: ["pvp", { Port: 1 }], ListOnSteam: true,
    }, null, 2);
    const report = await adapter.validateConfig("save-data/Settings/ServerHostSettings.json", content);
    expect(report).toMatchObject({ format: "json", valid: true, issues: [] });
    expect(report.parsedData).toMatchObject({ Port: 9876, Rcon: { Port: 25575 } });
  });

  it("accepts JSONC comments and trailing commas in BepInEx JSON mod configs", async () => {
    const report = await adapter.validateConfig("BepInEx/config/mod.jsonc", '{\n  // comment\n  "Enabled": true,\n}');
    expect(report).toMatchObject({ format: "json", valid: true, parsedData: { Enabled: true } });
  });

  it("reports out-of-range V Rising ports and player limits with their key paths", async () => {
    const content = JSON.stringify({
      Port: 70000, QueryPort: null, Rcon: { Port: "25575" }, MaxConnectedUsers: 0, MaxConnectedAdmins: -1, MaxPlayers: 500,
    });
    const report = await adapter.validateConfig("ServerHostSettings.json", content);
    expect(report.valid).toBe(false);
    expect(report.issues.map(issue => [issue.key, issue.severity])).toEqual([
      ["Port", "High"], ["QueryPort", "High"], ["Rcon.Port", "High"],
      ["MaxConnectedUsers", "Medium"], ["MaxConnectedAdmins", "Medium"], ["MaxPlayers", "Medium"],
    ]);
    expect(report.issues.find(issue => issue.key === "MaxConnectedAdmins")).toMatchObject({ suggestedValue: 4 });
    expect(report.issues.find(issue => issue.key === "MaxConnectedUsers")).toMatchObject({ suggestedValue: 40 });
    expect((await adapter.validateConfig("a.json", '{"MaxConnectedAdmins": 0}')).valid).toBe(true);
  });

  it.each([
    ["ServerGameSettings.json", "", "file", "High"],
    ["ServerGameSettings.json", '{ "Port": }', "$syntax", "Critical"],
    ["ServerGameSettings.json", "[1, 2]", "$syntax", "Critical"],
    ["config.yaml", "just a string", "$syntax", "Critical"],
    ["config.yaml", "false", "$syntax", "Critical"],
    ["config.yml", "- a\n- b", "$syntax", "Critical"],
    ["config.yml", "a: [", "$syntax", "Critical"],
  ])("rejects %s content %j", async (file, content, key, severity) => {
    const report = await adapter.validateConfig(file, content);
    expect(report).toMatchObject({ valid: false, issues: [{ key, severity }] });
    expect(Object.keys(report.parsedData)).toEqual([]);
  });

  it("validates YAML mod configs, including comment-only documents", async () => {
    expect(await adapter.validateConfig("BepInEx/config/mod.yml", "server:\n  port: 2456\n  maxPlayers: 10\n"))
      .toMatchObject({ format: "yaml", valid: true, parsedData: { server: { port: 2456, maxPlayers: 10 } } });
    expect(await adapter.validateConfig("mod.YAML", "# nothing configured yet\n")).toMatchObject({ format: "yaml", valid: true });
    expect(await adapter.validateConfig("mod.yaml", "server:\n  port: 0\n"))
      .toMatchObject({ valid: false, issues: [{ key: "server.port", severity: "High" }] });
  });

  it("still validates BepInEx .cfg files and XML by their own rules", async () => {
    expect((await adapter.validateConfig("BepInEx/config/a.cfg", "[General]\nPort = 2456")).format).toBe("ini");
    expect((await adapter.validateConfig("serverconfig.xml", "<ServerSettings/>")).format).toBe("xml");
  });
});

describe("AMP module identity", () => {
  it.each(["SevenDaysModule", "sevendaystodie", "ValheimModule", "VRisingModule", "LethalCompanyModule"])(
    "claims AMP module %s directly", module => {
      expect(adapter.matchesInstance({ module })).toBe(true);
    });

  it.each([
    "ValheimPlus01", "VRisingServer01", "LethalCompany01", "7DaysToDie01", "SevenDaysToDieModule",
    "Valheim Plus Server 02", "V_Rising-Dedicated", "SevenDays03",
  ])("recognizes the numbered or suffixed instance name %s", instanceName => {
    expect(adapter.matchesInstance({ module: "GenericModule", instanceName })).toBe(true);
  });

  it.each(["Valheimer", "VRisingStar", "LethalCompanyFan", "Rust01", "DayZ01", "Minecraft01"])(
    "does not claim the unrelated name %s", instanceName => {
      expect(adapter.matchesInstance({ module: "GenericModule", instanceName })).toBe(false);
    });
});

describe("7 Days to Die modlets", () => {
  it("marks ModInfo.xml modlets as non-Thunderstore and never queries Thunderstore for them", async () => {
    put("Mods/0-SCore/ModInfo.xml", '<xml><Name value="0-SCore"/><Version value="1.0.5"/></xml>');
    put("BepInEx/plugins/Team-Tool/manifest.json", JSON.stringify({ name: "Tool", author: "Team", version_number: "1.0.0" }));
    put("BepInEx/plugins/Team-Tool/Tool.dll", "MZ");
    const report = await adapter.detectConflicts(root);
    expect(Object.fromEntries(report.mods.map(mod => [mod.id, mod.loader]))).toEqual({ "0-SCore": "generic", "Team-Tool": "bepinex" });

    const fetchImpl = vi.fn<FetchLike>(async () => ({ ok: true, status: 200, json: async () => ({ latest: { version_number: "1.0.0" } }) }));
    const updates = await adapter.checkModUpdates(report.mods, undefined, fetchImpl);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(String(fetchImpl.mock.calls[0][0])).toContain("/Team/Tool/");
    expect(updates.find(update => update.modId === "0-SCore")).toMatchObject({
      status: "unknown", latestVersion: "unknown", updateAvailable: false, error: expect.stringContaining("modlet"),
    });
    expect(updates.find(update => update.modId === "Team-Tool")).toMatchObject({ status: "ok", updateAvailable: false });
  });
});

describe("Game engine namespaces in Unity stack traces", () => {
  it("attributes an exception to the mod, not Valheim, V Rising or 7DTD game classes", () => {
    const frames = [
      "Player.UpdateStats", "Character.Damage", "Humanoid.CustomFixedUpdate", "ZNetScene.Update", "ObjectDB.Awake",
      "ZoneSystem.Start", "Inventory.AddItem", "ProjectM.ServerBootstrapSystem.OnUpdate", "Stunlock.Core.Entity.Get",
      "Il2CppInterop.Runtime.IL2CPP.Invoke", "Il2CppSystem.Object.ToString", "GameManager.Update", "World.Tick",
      "EntityAlive.OnUpdateLive", "XmlPatcher.PatchXml", "MyMod.Patches.PlayerPatch.Postfix",
    ];
    const report = adapter.parseLogs([
      "[Error  : Unity Log] NullReferenceException: Object reference not set to an instance of an object",
      ...frames.map(frame => `  at ${frame} () [0x00000] in <00000000000000000000000000000000>:0`),
    ].join("\n"));
    const affected = report.rootCauses.flatMap(cause => cause.affectedModsOrPlugins);
    expect(affected).toContain("MyMod");
    for (const engine of ["Player", "Character", "Humanoid", "ZNetScene", "ObjectDB", "ZoneSystem", "Inventory", "ProjectM",
      "Stunlock", "Il2CppInterop", "Il2CppSystem", "GameManager", "World", "EntityAlive", "XmlPatcher"]) {
      expect(affected).not.toContain(engine);
    }
  });
});

describe("V Rising and 7 Days to Die saves", () => {
  it("accepts uncompressed V Rising .save files under save-data/Saves/v3/<world>/", async () => {
    put("save-data/Saves/v3/world1/AutoSave_10.save", "world bytes");
    put("save-data/Saves/v3/world1/AutoSave_11.save.gz", gzipSync("world"));
    expect(await adapter.validateSave(path.join(root, "save-data"))).toEqual({ valid: true, detectedSaveFormat: "vrising", issues: [] });
    const single = put("save-data/Saves/v3/world2/AutoSave_1.save", "world bytes");
    expect(await adapter.validateSave(single)).toEqual({ valid: true, detectedSaveFormat: "vrising", issues: [] });
  });

  it("flags an empty uncompressed V Rising save", async () => {
    put("Saves/v3/world1/AutoSave_2.save", "");
    expect(await adapter.validateSave(path.join(root, "Saves"))).toMatchObject({
      valid: false, detectedSaveFormat: "vrising", issues: [expect.stringContaining("save file 'AutoSave_2.save' is 0 bytes")],
    });
  });

  it("accepts a brand-new 7DTD world that has main.ttw but no players.xml yet", async () => {
    put("Saves/Navezgane/MyGame/main.ttw", "ttw");
    expect(await adapter.validateSave(path.join(root, "Saves"))).toEqual({ valid: true, detectedSaveFormat: "7dtd", issues: [] });
  });

  it("rejects object or array values for port and player-limit keys in JSON/YAML configs", async () => {
    const report = await adapter.validateConfig(
      "ServerHostSettings.json",
      JSON.stringify({ Port: {}, MaxConnectedUsers: [], Rcon: { Port: [25575] } })
    );
    expect(report.valid).toBe(false);
    expect(report.issues.map(i => [i.key, i.severity])).toEqual([
      ["Port", "High"],
      ["MaxConnectedUsers", "Medium"],
      ["Rcon.Port", "High"],
    ]);
  });
});
