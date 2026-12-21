import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ConflictReport, ModConflict } from "@amp-manager/types";
import { SourceZomboidAdapter } from "../src/index.js";

const adapter = new SourceZomboidAdapter();
let root: string;
function put(name: string, data: string | Buffer = "payload") {
  const file = path.join(root, name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, data);
  return file;
}
beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), "source-remediation-")); });
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

describe("AMP module identity", () => {
  it.each(["RustModule", "ProjectZomboidModule", "DayZModule", "CS2Module", "GModModule"])("claims AMP module %s directly", module => {
    expect(adapter.matchesInstance({ module })).toBe(true);
  });

  it.each(["CS2Server01", "DayZ01", "Zomboid01", "ProjectZomboid02", "Rust-Server-02", "GMod Dedicated 3", "DayZServer"])(
    "recognizes the numbered or suffixed instance name %s", instanceName => {
      expect(adapter.matchesInstance({ module: "GenericModule", instanceName })).toBe(true);
    });

  it.each(["Rusty Lake", "Trust Fund", "DayZero", "CS2Bot", "Zomboidish", "Valheim01", "VRisingServer01"])(
    "does not claim the unrelated name %s", instanceName => {
      expect(adapter.matchesInstance({ module: "GenericModule", instanceName })).toBe(false);
    });
});

describe("keep_newest / keep_oldest act only on duplicate copies", () => {
  it("leaves map collisions and heuristic corrupt findings for an explicit quarantine decision", async () => {
    const files = ["mapA", "mapB", "broken.cs", "order.cs", "harmony.cs"].map(name => put(name));
    const conflict = (type: ModConflict["type"], file: string): ModConflict => ({
      id: `${type}-${file}`, type, severity: "High", modIds: [path.basename(file)], files: [file],
      description: type, recommendedAction: "quarantine", targetFileToQuarantine: file,
    });
    const report: ConflictReport = {
      directory: root, gameFamily: "source-zomboid", scannedAt: new Date(0).toISOString(), totalScanned: 0, mods: [],
      hasBlockingIssues: true, conflicts: [
        { ...conflict("mixin_collision", files[1]), files: [files[0], files[1]] },
        conflict("corrupt_archive", files[2]), conflict("load_order", files[3]), conflict("harmony_collision", files[4]),
      ],
    };
    for (const policy of ["keep_newest", "keep_oldest"] as const) {
      const result = await adapter.resolveConflicts(report, policy);
      expect(result).toMatchObject({ resolvedConflicts: 0, movedFiles: [] });
      expect(result.remainingConflicts).toEqual(report.conflicts);
    }
    expect(files.every(file => fs.existsSync(file))).toBe(true);
    const preview = await adapter.resolveConflicts(report, "quarantine_all_conflicting", { dryRun: true });
    expect(preview.movedFiles.map(move => move.from)).toEqual(files.slice(1));
  });
});

describe("Project Zomboid mod.info versions and Build 42 layout", () => {
  it("does not invent a version, so unversioned duplicates are never auto-resolved", async () => {
    put("one/mods/Brita/mod.info", "id=Brita\nname=Brita");
    put("two/mods/Brita/mod.info", "id=Brita\nname=Brita");
    const report = await adapter.detectConflicts(root);
    expect(report.mods.map(mod => mod.version)).toEqual(["", ""]);
    expect(report.conflicts).toMatchObject([{ type: "duplicate_id", recommendedAction: "none", targetFileToQuarantine: undefined }]);
    expect(adapter.parseZomboidModInfo(path.join(root, "one/mods/Brita/mod.info")).version).toBe("");
  });

  it("treats <Mod>/42/mod.info and <Mod>/common/ as variants of one mod, not duplicates", async () => {
    put("mods/Foo/mod.info", "id=Foo\nname=Foo\nmodversion=1.0\nrequire=Lib\ntiledef=FooTiles 300");
    put("mods/Foo/42/mod.info", "id=Foo\nname=Foo B42\nmodversion=1.1\nrequire=\\NewLib\ntiledef=FooTiles42 301");
    put("mods/Foo/42.1/mod.info", "name=Foo point release\nrequire=Lib");
    put("mods/Foo/common/media/readme.txt", "shared");
    put("mods/Lib/mod.info", "id=Lib\nname=Lib\nmodversion=2.0\ntiledef=LibTiles 301");
    const report = await adapter.detectConflicts(root);

    const foo = report.mods.filter(mod => mod.id === "Foo");
    expect(foo).toHaveLength(1);
    expect(foo[0]).toMatchObject({ filePath: path.join(root, "mods", "Foo"), fileName: "Foo" });
    // Whichever variant is read first, the others only add requirements it lacks.
    expect(foo[0].dependencies.map(dep => dep.modId).sort()).toEqual(["Lib", "NewLib"]);
    expect(report.conflicts.some(conflict => conflict.type === "duplicate_id")).toBe(false);
    expect(report.conflicts.filter(conflict => conflict.type === "missing_dependency")).toMatchObject([
      { missingDependencyId: "NewLib", files: [path.join(root, "mods", "Foo")] },
    ]);
    // The variant's tiledef still collides with another mod; Foo's own two tiledefs do not.
    const collisions = report.conflicts.filter(conflict => conflict.type === "mixin_collision");
    expect(collisions).toHaveLength(1);
    expect([...collisions[0].modIds].sort()).toEqual(["Foo", "Lib"]);
    expect([...collisions[0].files].sort()).toEqual([path.join(root, "mods", "Foo"), path.join(root, "mods", "Lib")]);
  });

  it("names a build-folder mod after its parent folder, unless the build folder is the scan root", () => {
    const info = put("mods/Bar/42/mod.info", "name=Bar");
    expect(adapter.parseZomboidModInfo(info, path.join(root, "mods"))).toMatchObject({ id: "Bar", modDir: path.join(root, "mods", "Bar") });
    expect(adapter.parseZomboidModInfo(info)).toMatchObject({ id: "unknown-zomboid-mod", modDir: path.join(root, "mods", "Bar") });
    expect(adapter.parseZomboidModInfo(info, path.dirname(info))).toMatchObject({ modDir: path.dirname(info) });
    const workshopItem = put("108600/2392709985/mod.info", "id=Item");
    expect(adapter.parseZomboidModInfo(workshopItem, root).modDir).toBe(path.dirname(workshopItem));
  });
});

describe("Project Zomboid Mods= lists", () => {
  it("accepts mod IDs with spaces and keeps Build 42 backslash prefixes with only a note", async () => {
    const report = await adapter.validateConfig("servertest.ini", "Mods=Authentic Z - Current;\\ModA;\\ModB\nWorkshopItems=2335368829");
    expect(report.valid).toBe(true);
    expect(report.issues).toEqual([
      expect.objectContaining({ key: "Mods", severity: "Low", value: ["\\ModA", "\\ModB"], message: expect.stringContaining("Build 42") }),
    ]);
  });

  it("keeps the prefixed spelling in the suggested list and detects prefixed duplicates", async () => {
    const report = await adapter.validateConfig("servertest.ini", "Mods=\\ModA;moda;Authentic Z - Current;");
    expect(report.valid).toBe(false);
    expect(report.issues).toMatchObject([
      { key: "Mods", severity: "High", suggestedValue: "\\ModA;Authentic Z - Current", message: expect.stringContaining("duplicate IDs (moda)") },
      { key: "Mods", severity: "Low", value: ["\\ModA"] },
    ]);
    expect(await adapter.validateConfig("servertest.ini", "WorkshopItems=\\123;456")).toMatchObject({
      valid: false, issues: [{ key: "WorkshopItems", suggestedValue: "456" }],
    });
  });
});

describe("Oxide / Carbon plugins", () => {
  const plugin = (body: string) => [
    "namespace Oxide.Plugins",
    "{",
    '    [Info("Paths", "Author", "1.0.0")]',
    body,
    "}",
  ].join("\n");

  it("handles verbatim strings and #if CARBON / #elif / #else branches", () => {
    const file = put("carbon/plugins/Paths.cs", plugin([
      "#if CARBON",
      "    public class Paths : CarbonPlugin",
      "    {",
      "#elif OXIDE",
      "    public class Paths : RustPlugin",
      "    {",
      "#else",
      "    public class Paths : CovalencePlugin",
      "    {",
      "#endif",
      "        #region Config",
      '        private string dir = @"C:\\data\\";',
      '        private string quoted = @"say ""hi"" {";',
      '        private string a = @$"{dir}\\x{";',
      '        private string b = $@"{quoted}\\";',
      "        #if DEBUG",
      "        void Log() { }",
      "        #endif",
      "        #endregion",
      "    }",
      "#endif",
      "#else",
    ].join("\n")));
    expect(adapter.parseOxidePlugin(file)).toMatchObject({ hasBalancedBraces: true, syntaxIssues: [], loader: "carbon" });
  });

  it("still reports unbalanced braces and an unterminated verbatim string", () => {
    const unbalanced = put("oxide/plugins/A.cs", plugin("    class A : RustPlugin {\n#if X\n    {\n#endif\n"));
    expect(adapter.parseOxidePlugin(unbalanced).hasBalancedBraces).toBe(false);
    const open = put("oxide/plugins/B.cs", plugin('    class B : RustPlugin { string s = @"open; }'));
    expect(adapter.parseOxidePlugin(open).hasBalancedBraces).toBe(false);
  });

  it("detects the same plugin installed for both Oxide and Carbon", async () => {
    const source = (version: string) => `[Info("Kits", "A", "${version}")]\nclass Kits : RustPlugin { }`;
    const oxide = put("oxide/plugins/Kits.cs", source("1.0.0"));
    const carbon = put("carbon/plugins/Kits.cs", source("1.1.0"));
    const report = await adapter.detectConflicts(root);
    expect(report.mods.map(mod => mod.loader).sort()).toEqual(["carbon", "oxide"]);
    expect(report.conflicts).toMatchObject([{ type: "duplicate_id", targetFileToQuarantine: oxide }]);
    expect([...report.conflicts[0].files].sort()).toEqual([carbon, oxide]);
    const result = await adapter.resolveConflicts(report, "keep_newest", { dryRun: true });
    expect(result.movedFiles.map(move => move.from)).toEqual([oxide]);
  });
});

describe("DayZ serverDZ.cfg", () => {
  it("parses key = value; statements, arrays, comments and class blocks", async () => {
    const content = [
      'hostname = "My DayZ Server"; // comment',
      'password = "";',
      "maxPlayers = 60;",
      "steamQueryPort = 27016;",
      "/* block",
      "   comment */",
      'motd[] = {"Welcome", "Have fun"};',
      "grid[] = {{1, 2}, {3}};",
      "class Missions",
      "{",
      "    class DayZ: Base",
      "    {",
      '        template = "dayzOffline.chernarusplus";',
      "    };",
      "};",
      "lightingConfig = 1; // last",
    ].join("\r\n");
    const report = await adapter.validateConfig("serverDZ.cfg", content);
    expect(report).toMatchObject({ valid: true, issues: [], format: "ini" });
    expect(report.parsedData).toEqual({
      hostname: "My DayZ Server", password: "", maxPlayers: 60, steamQueryPort: 27016,
      "motd[]": '{"Welcome", "Have fun"}', "grid[]": "{{1, 2}, {3}}", "Missions.DayZ.template": "dayzOffline.chernarusplus",
      lightingConfig: 1,
    });
  });

  it("recognizes a DayZ config by its Missions class under another file name", async () => {
    const report = await adapter.validateConfig("instance.cfg", 'class Missions { class DayZ { template = "x"; }; };');
    expect(report).toMatchObject({ valid: true, parsedData: { "Missions.DayZ.template": "x" } });
  });

  it("checks ports and the player limit", async () => {
    const report = await adapter.validateConfig("serverDZ.cfg", "maxPlayers = 600;\nsteamQueryPort = 0;\nsteamPort = abc;");
    expect(report.valid).toBe(false);
    expect(report.issues.map(issue => [issue.key, issue.severity])).toEqual([
      ["maxPlayers", "Medium"], ["steamQueryPort", "High"], ["steamPort", "High"],
    ]);
  });

  it.each([
    ['hostname = "A"\nmaxPlayers = 60;', "Malformed serverDZ.cfg statement"],
    ["just words;", "Malformed serverDZ.cfg statement"],
    ['class Missions { class DayZ { template = "x" }; };', "Missing ';' after 'template = \"x\"'"],
    ['hostname = "x";\n};', "Unbalanced '}'"],
    ['class Missions {\n hostname = "x";', "Unclosed class block 'Missions'"],
    ['hostname = "abc', "Unclosed quote"],
    ["maxPlayers = 60", "Missing ';' after 'maxPlayers = 60'"],
  ])("reports a syntax problem in %j", async (content, message) => {
    const report = await adapter.validateConfig("serverDZ.cfg", content);
    expect(report.valid).toBe(false);
    expect(report.issues).toEqual([expect.objectContaining({ key: "$syntax", severity: "Critical", message: expect.stringContaining(message) })]);
  });

  it("ignores an unterminated block comment", async () => {
    expect(await adapter.validateConfig("serverDZ.cfg", "maxPlayers = 10; /* trailing")).toMatchObject({ valid: true, parsedData: { maxPlayers: 10 } });
  });
});

describe("DayZ storage_1/players.db", () => {
  const sqlite = Buffer.concat([Buffer.from("SQLite format 3\0", "latin1"), Buffer.alloc(84, 1)]);

  it("keeps distinct mod IDs in sibling build folders isolated during duplicate quarantine", async () => {
    put("Pack/41/mod.info", "id=Alpha\nname=Alpha\nmodversion=1.0.0\n");
    put("Pack/42/mod.info", "id=Beta\nname=Beta\nmodversion=1.0.0\n");
    put("AlphaNew/mod.info", "id=Alpha\nname=Alpha\nmodversion=2.0.0\n");
    const report = await adapter.detectConflicts(root);
    const alphaOld = report.mods.find(m => m.id === "Alpha" && m.version === "1.0.0");
    const beta = report.mods.find(m => m.id === "Beta");
    expect(alphaOld?.filePath).toBe(path.join(root, "Pack", "41"));
    expect(beta?.filePath).toBe(path.join(root, "Pack", "42"));
    const result = await adapter.resolveConflicts(report, "keep_newest");
    expect(result.movedFiles.map(m => m.from)).toEqual([path.join(root, "Pack", "41")]);
    expect(fs.existsSync(path.join(root, "Pack", "42", "mod.info"))).toBe(true);
  });

  it("never quarantines a shared parent directory when root mod.info and a nested build folder hold different IDs", async () => {
    put("Pack/mod.info", "id=Alpha\nname=Alpha\nmodversion=1.0.0\n");
    put("Pack/42/mod.info", "id=Beta\nname=Beta\nmodversion=1.0.0\n");
    put("AlphaNew/mod.info", "id=Alpha\nname=Alpha\nmodversion=2.0.0\n");
    const report = await adapter.detectConflicts(root);
    const alphaOld = report.mods.find(m => m.id === "Alpha" && m.version === "1.0.0");
    const beta = report.mods.find(m => m.id === "Beta");
    expect(alphaOld?.filePath).toBe(path.join(root, "Pack", "mod.info"));
    expect(beta?.filePath).toBe(path.join(root, "Pack", "42"));
    const result = await adapter.resolveConflicts(report, "keep_newest");
    expect(result.movedFiles.map(m => m.from)).toEqual([path.join(root, "Pack", "mod.info")]);
    expect(fs.existsSync(path.join(root, "Pack", "42", "mod.info"))).toBe(true);
  });

  it("checks the SQLite header of players.db beside storage_1/data/", async () => {
    put("storage_1/data/types.bin");
    const db = put("storage_1/players.db", sqlite);
    expect(await adapter.validateSave(path.join(root, "storage_1"))).toEqual({ valid: true, issues: [], detectedSaveFormat: "dayz" });
    fs.writeFileSync(db, "not a database");
    expect(await adapter.validateSave(path.join(root, "storage_1"))).toMatchObject({
      valid: false, detectedSaveFormat: "dayz", issues: [expect.stringContaining("not a SQLite database")],
    });
  });

  it("checks players.db in a flat persistence folder", async () => {
    put("types.bin");
    put("players.db", "SQLite format 2");
    expect(await adapter.validateSave(root)).toMatchObject({ valid: false, issues: [expect.stringContaining("SQLite")] });
    put("players.db", sqlite);
    expect(await adapter.validateSave(root)).toMatchObject({ valid: true });
  });
});
