import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SourceZomboidAdapter } from "../src/index.js";

const adapter = new SourceZomboidAdapter();
describe("Survival save components", () => {
  let root: string;
  beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), "survival-save-")); });
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));
  function put(name: string, data = "world payload") {
    const file = path.join(root, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, data);
    return file;
  }

  it("checks direct paths and reports the format that was actually inspected", async () => {
    expect(await adapter.validateSave(path.join(root, "absent"))).toMatchObject({ valid: false, issues: [expect.stringContaining("does not exist")] });
    expect(await adapter.validateSave(put("one.map", "CORRUPT_HEADER"))).toMatchObject({ valid: false, detectedSaveFormat: "rust" });
    expect(await adapter.validateSave(put("data.bin", ""))).toMatchObject({ valid: false, detectedSaveFormat: "generic-file" });
    expect(await adapter.validateSave(put("players.db"))).toMatchObject({ valid: true, detectedSaveFormat: "generic-file" });
  });

  it("requires a Rust world and checks every map and save", async () => {
    put("x.map", "CORRUPT");
    expect(await adapter.validateSave(root)).toMatchObject({ valid: false, issues: [expect.stringContaining(".sav"), expect.stringContaining("x.map")] });
    put("y.map", "");
    put("z.sav", "CORRUPT_HEADER");
    put("empty.sav", "");
    const result = await adapter.validateSave(root);
    expect(result.detectedSaveFormat).toBe("rust");
    expect(result.issues).toHaveLength(4);
    expect(result.issues.filter(s => s.includes("empty"))).toHaveLength(2);
  });

  it.each(["", "Data/"])("detects DayZ persistence in %s regardless of file case", async (prefix) => {
    put(prefix + "events.bin");
    put(prefix + "readme.txt");
    fs.mkdirSync(path.join(root, prefix, "types.bin"));
    expect(await adapter.validateSave(root)).toMatchObject({
      valid: false, detectedSaveFormat: "dayz", issues: [expect.stringContaining("types.bin")],
    });
    fs.rmdirSync(path.join(root, prefix, "types.bin"));
    put(prefix + "TYPES.BIN");
    expect(await adapter.validateSave(root)).toMatchObject({ valid: true, detectedSaveFormat: "dayz" });
    put(prefix + "vehicles.bin", "CORRUPT_HEADER");
    put(prefix + "players.db", "");
    const result = await adapter.validateSave(root);
    expect(result.valid).toBe(false);
    expect(result.issues).toHaveLength(2);
  });

  it("checks optional Project Zomboid components when present", async () => {
    put("Data/info.txt");
    put("docs.txt");
    put("MAP_META.bin");
    put("players.db");
    expect(await adapter.validateSave(root)).toMatchObject({ valid: true, detectedSaveFormat: "project-zomboid" });
    put("map_t.bin", "");
    put("vehicles.db", "CORRUPT");
    put("players.db", "");
    put("MAP_META.bin", "CORRUPT");
    const result = await adapter.validateSave(root);
    expect(result.valid).toBe(false);
    expect(result.issues).toHaveLength(4);
  });
});

describe("Game configuration diagnostics", () => {
  it("produces a valid replacement for malformed, repeated and mixed-case IDs", async () => {
    const input = "\uFEFFMods=Alpha; ;alpha;Bad Name,/bad;Beta;\nWorkshopItems=;100,abc;;200;100";
    const result = await adapter.validateConfig("server.ini", input);
    expect(result.valid).toBe(false);
    expect(result.issues).toMatchObject([
      // Mod IDs may contain spaces and other characters; only empty entries and duplicates go.
      { key: "Mods", suggestedValue: "Alpha;Bad Name;/bad;Beta" }, { key: "WorkshopItems", suggestedValue: "100;200" },
    ]);
    const fixed = result.issues.map(issue => issue.key + "=" + issue.suggestedValue).join("\n");
    expect((await adapter.validateConfig("server.ini", fixed)).valid).toBe(true);
    expect((await adapter.validateConfig("server.ini", "Mods=\nWorkshopItems=")).valid).toBe(true);
  });

  it("checks later overrides and rejects fractional limits or ports", async () => {
    const result = await adapter.validateConfig("server.ini", [
      "Mods=OK", "mods=Twice;twice", "MaxPlayers=2.5", "DefaultPort=10000.1", "UDPPort=16262.9",
    ].join("\n"));
    expect(result.valid).toBe(false);
    expect(result.issues.map(issue => issue.key).sort()).toEqual(["DefaultPort", "MaxPlayers", "Mods", "UDPPort"]);
  });

  it.each([
    [" ", "$syntax"], ["return { Zombies=2 }", "SandboxVars"], ["SandboxVars = {\n Zombies = ,\n}", "Zombies"],
    ["SandboxVars = { DayLength=1.5 }", "DayLength"], ["SandboxVars = { Zombies=99 }", "Zombies"],
  ])("explains invalid sandbox settings in %s", async (raw, key) => {
    const result = await adapter.validateConfig("SandboxVars.lua", raw);
    expect(result.valid).toBe(false);
    expect(result.issues.map(issue => issue.key)).toContain(key);
  });

  it("allows other Lua tables without requiring SandboxVars", async () => {
    expect((await adapter.validateConfig("extras.lua", "return { Enabled=true }")).valid).toBe(true);
  });

  it("keeps quoted comments and escaped quotes inside Source settings", async () => {
    const result = await adapter.validateConfig("server.cfg", [
      "# comments", "// comment", "", "echo", 'hostname="A \\"B\\" // site" // trailing comment', 'empty ""', "sv_lan 1", "map /start",
    ].join("\r\n"));
    expect(result.valid).toBe(true);
    expect(result.parsedData).toEqual({ hostname: 'A "B" // site', empty: "", sv_lan: 1, map: "/start" });
  });

  it("reports the line number without repeating an unterminated setting", async () => {
    const result = await adapter.validateConfig("server.cfg", 'name "test"\nmessage "incomplete');
    expect(result).toMatchObject({ valid: false, issues: [{ key: "$syntax", message: expect.stringContaining("line 2"), value: null }] });
    expect(JSON.stringify(result.issues)).not.toContain("incomplete");
  });

  it.each(["enabled", "2", "-1", '""'])("rejects sv_lan %s", async value => {
    expect(await adapter.validateConfig("server.cfg", "sv_lan " + value)).toMatchObject({ valid: false, issues: [{ key: "sv_lan" }] });
  });
});
