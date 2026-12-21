import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { UniversalLogAnalyzer } from "@amp-manager/diagnostics";
import type { ModOrPluginMetadata } from "@amp-manager/types";
import { SteamUEAdapter } from "../src/index.js";

const adapter = new SteamUEAdapter();

describe("Unreal save validation", () => {
  let root: string;
  beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), "ue-save-")); });
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  function save(name: string, content = "sample-save-payload") {
    const file = path.join(root, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
    return file;
  }

  it("requires world data in the same directory as each Palworld metadata file", async () => {
    save("A/LevelMeta.sav");
    expect(await adapter.validateSave(root)).toMatchObject({ valid: false, issues: [expect.stringContaining("Level.sav")] });
    save("B/Level.sav");
    expect((await adapter.validateSave(root)).valid).toBe(false);
    save("A/LEVEL.SAV");
    expect(await adapter.validateSave(root)).toMatchObject({ valid: true, detectedSaveFormat: "palworld", issues: [] });
  });

  it("excludes quarantined, hidden, unrelated and missing saves", async () => {
    const missing = await adapter.validateSave(path.join(root, "missing"));
    expect(missing).toMatchObject({ valid: false, issues: [expect.stringContaining("does not exist")] });
    save("CONFLICTS/old.ark");
    save(".staging/level.sav");
    save("readme.txt");
    expect(await adapter.validateSave(root)).toMatchObject({ valid: false, issues: [expect.stringContaining("No recognizable")] });
  });

  it("validates every file in a mixed directory", async () => {
    save("1.ark", "short");
    save("2.sav", "corrupt save header");
    save("3ad85aea", "invalid world");
    save("4.sav", "TRUNCATED file data");
    const result = await adapter.validateSave(root);
    expect(result.valid).toBe(false);
    expect(result.issues.filter(i => i.includes("truncated"))).toHaveLength(1);
    expect(result.issues.filter(i => i.includes("corrupt header"))).toHaveLength(3);
  });
});

describe("Steam server settings", () => {
  it.each([
    [{}, true], [{ port: 1, queryPort: 65535, slotCount: 64 }, true],
    [{ port: 0, queryPort: 65536, slotCount: 0 }, false],
    [{ port: "4", queryPort: 4.5, slotCount: 65 }, false],
    [{ port: null, queryPort: false, slotCount: 4.5 }, false],
    [{ port: [], queryPort: -1, slotCount: "1" }, false],
  ] as const)("checks ports and player limits in %j", async (settings, valid) => {
    const result = await adapter.validateConfig("enshrouded_server.json", JSON.stringify(settings));
    expect(result.valid).toBe(valid);
    expect(result.issues.map(i => i.key)).toEqual(valid ? [] : ["port", "queryPort", "slotCount"]);
  });

  it.each([[" \n ", "$content"], ["{", "$syntax"]])("rejects incomplete server JSON", async (text, key) => {
    const result = await adapter.validateConfig("enshrouded_server.json", text);
    expect(result.valid).toBe(false);
    expect(result.issues.map(issue => issue.key)).toContain(key);
  });

  it.each([
    ["no_tuple", "must start"], ["(name=x))", "unexpected closing"],
    ['(name="text)', "unclosed quotation"], ["(x=y) trailing", "unbalanced"],
  ])("explains broken OptionSettings %s", async (raw, fragment) => {
    const result = await adapter.validateConfig("Engine.ini", "OptionSettings=" + raw);
    expect(result.valid).toBe(false);
    expect(result.issues).toContainEqual(expect.objectContaining({ key: "OptionSettings", message: expect.stringContaining(fragment) }));
  });

  it("ignores quoted delimiters and nested fields but checks each explicit port and rate once", async () => {
    const result = await adapter.validateConfig("GameUserSettings.ini", [
      "[serversettings]", "OptionSettings=()", "ServerPort=0008211", "PublicPort=auto", "QueryPort=1.5",
      'OptionSettings=(Title="World, (A)",Data=(RCONPort=0,A=1),Flag,ExpRate=0,Damage=0,MaxPlayers=0,)',
      "ExpRate=0", "Port=0",
    ].join("\r\n"));
    expect(result.valid).toBe(false);
    expect(result.issues.map(i => i.key)).toEqual(["PublicPort", "QueryPort", "ExpRate", "MaxPlayers", "Port"]);
  });

  it("distinguishes a malformed section from a missing game-specific section", async () => {
    const result = await adapter.validateConfig("PalWorldSettings.ini", "[bad\nbare line\nPort=1000");
    expect(result.valid).toBe(false);
    expect(result.issues.map(i => i.key)).toContain("$syntax");
    expect(result.issues.map(i => i.key)).toContain("[/Script/Pal.PalGameWorldSettings]");
    const wrong = await adapter.validateConfig("PalWorldSettings.ini", "[Unrelated]\nName=world");
    expect(wrong).toMatchObject({ valid: false, issues: [{ severity: "Medium" }] });
  });
});

describe("Workshop revisions and diagnostics", () => {
  const mod = (id: string, version: string): ModOrPluginMetadata => ({
    id, version, name: "Sample", fileName: "mod.info", filePath: "example/mod.info", sizeBytes: 1, sha256: "",
    environment: "both", loader: "steam-workshop", dependencies: [],
  });
  afterEach(() => vi.unstubAllGlobals());

  it("identifies the failed item and pak when using a shared analyzer", () => {
    const shared = new SteamUEAdapter({ logAnalyzer: new UniversalLogAnalyzer() });
    const logs = shared.parseLogs("ERROR Workshop item 1234567 download failed\nERROR Failed to mount pak season.pak");
    expect(logs.logPath).toBe("memory://steam-ue.log");
    expect(logs.rootCauses.flatMap(r => r.affectedModsOrPlugins)).toEqual(expect.arrayContaining(["1234567", "season"]));
  });

  it("returns per-item errors for an unavailable transport without starting an empty batch", async () => {
    vi.stubGlobal("fetch", undefined);
    const instance = new SteamUEAdapter();
    expect(await instance.checkModUpdates([])).toEqual([]);
    const sample = [mod("123456", "2")];
    expect(await instance.checkModUpdates(sample)).toMatchObject([{ status: "error", error: expect.stringContaining("No fetch") }]);
    const offline = vi.fn<typeof fetch>().mockRejectedValue("offline");
    expect(await instance.checkModUpdates(sample, undefined, offline)).toMatchObject([{ status: "error", error: "offline" }]);
  });

  it("compares like revisions and never treats an unrelated clock as a verified update", async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(new Response(
      '{"response":{"publishedfiledetails":[' +
      '{"publishedfileid":"11","result":1,"version":2,"time_updated":1800000000},' +
      '{"publishedfileid":"12","result":1,"version":1e400},' +
      '{"publishedfileid":"13","result":1,"time_updated":1777777777}]}}',
    ));
    const updates = await new SteamUEAdapter({ fetchImpl }).checkModUpdates([
      mod("11", "2"), mod("11", "1"), mod("12", "1"), mod("13", "1.0.0"), mod("11", " "), mod("13", "1888888888"),
      mod("11", "3"), mod("11", "v2.0.0"), mod("13", "3"),
    ]);
    expect(updates.map(u => [u.status, u.updateAvailable])).toEqual([
      ["ok", false], ["ok", true], ["unknown", false], ["unknown", false], ["unknown", false], ["ok", false],
      ["ok", false], ["ok", false], ["unknown", false],
    ]);
    expect(updates[0].latestVersion).toBe("2");
  });
});
