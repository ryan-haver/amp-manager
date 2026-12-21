import fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ModConflict } from "@amp-manager/types";
import { MAX_PLUGIN_SOURCE_BYTES, SourceZomboidAdapter } from "../src/index.js";

const adapter = new SourceZomboidAdapter();
let root: string;
function put(name: string, text: string) {
  const file = path.join(root, name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
  return file;
}
beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), "source-plugins-")); });
afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(root, { recursive: true, force: true });
});

describe("Source family plugin identification", () => {
  it("leaves hidden backups and linked directories outside the scan", async () => {
    expect((await adapter.detectConflicts(path.join(root, "absent"))).mods).toEqual([]);
    for (const dir of ["CONFLICTS", ".quarantine", "node_modules"]) put(dir + "/plugin.cs", "");
    const link = path.join(root, "other");
    fs.symlinkSync(path.join(root, "CONFLICTS"), link, "junction");
    try {
      expect((await adapter.detectConflicts(root)).totalScanned).toBe(0);
    } finally {
      fs.unlinkSync(link);
    }
  });

  it("keeps a flat mod.info target inside its root and assigns bare tile numbers to the final ID", async () => {
    const file = put("mod.info", [
      "ignored line", "tiledef=3;3;City 4;invalid;-1;Pack 9007199254740992", "id=Village", "name=Homes",
      "description=Cities", "poster=city.png", "require=Other, \\Other, Absent", "unrelated=x",
    ].join("\n"));
    put("Pack/mod.info", "id=Other\ntiledef=Town 3");
    const metadata = adapter.parseZomboidModInfo(file);
    expect(metadata).toMatchObject({
      name: "Homes", description: "Cities", poster: "city.png", requires: ["Other", "Absent"],
      tiledefs: [{ name: "Village", fileNumber: 3 }, { name: "Village", fileNumber: 3 }, { name: "City", fileNumber: 4 }],
    });
    const report = await adapter.detectConflicts(root);
    expect(report.mods.find(m => m.id === "Village")?.filePath).toBe(file);
    expect(report.conflicts).toHaveLength(2);
    expect(report.conflicts[0]).toMatchObject({ files: [file], missingDependencyId: "Absent" });
    expect(report.conflicts[1].files.sort()).toEqual([file, path.join(root, "Pack")].sort());
  });

  it("bounds dependency comments to one line and ignores braces in strings, characters and comments", async () => {
    const file = put("Cities.cs", [
      "// Requires: Core, Missing, Missing", "namespace Carbon.Plugins {",
      '[Info("Cities", "A", "2.4", ResourceId = 312)]',
      "class Cities : CarbonPlugin {", "/* } */", "char c = '{';", 'string s = "\\"}";', "}}",
    ].join("\n"));
    put("Core.cs", '[Info("Core", "", "1.2")] class Core : CovalencePlugin {}');
    expect(adapter.parseOxidePlugin(file)).toMatchObject({
      resourceId: 312, loader: "carbon", requires: ["Core", "Missing"], syntaxIssues: [],
    });
    const report = await adapter.detectConflicts(root);
    expect(report.conflicts).toMatchObject([{ type: "missing_dependency", missingDependencyId: "Missing" }]);
    expect(report.mods.find(m => m.id === "Core")?.authors).toBeUndefined();
  });

  it("does not mistake a helper source file, short read or oversized plugin for proof of damage", async () => {
    const partial = put("A.cs", "namespace Oxide.Plugins { }");
    vi.spyOn(fs, "readSync").mockReturnValueOnce(1);
    const report = await adapter.detectConflicts(root);
    expect(report.conflicts).toMatchObject([{ type: "not_inspected", files: [partial] }]);
    const large = put("large.cs", "class Unfinished : RustPlugin {");
    fs.truncateSync(large, MAX_PLUGIN_SOURCE_BYTES + 1);
    const scan = await adapter.detectConflicts(root);
    expect(scan.mods).toEqual([]);
    expect(scan.conflicts.map(c => c.type)).toEqual(["not_inspected", "not_inspected"]);
    for (const policy of ["keep_newest", "keep_oldest", "quarantine_all_conflicting", "remove_client_mods"] as const) {
      const result = await adapter.resolveConflicts(scan, policy);
      expect(result.movedFiles).toEqual([]);
      expect(result.remainingConflicts).toEqual(scan.conflicts);
    }
    expect(fs.statSync(large).size).toBe(MAX_PLUGIN_SOURCE_BYTES + 1);
    expect(fs.existsSync(partial)).toBe(true);
  });

  it("keeps a damaged newer plugin out of version selection", async () => {
    const good = put("good.cs", '[Info("Game", "A", "1")] class Game : RustPlugin {}');
    const bad = put("broken.cs", '[Info("Game", "A", "2")] class Game : RustPlugin {} }');
    const report = await adapter.detectConflicts(root);
    expect(report.conflicts).toMatchObject([{ type: "corrupt_archive", files: [bad] }]);
    // keep_newest has no duplicate to choose from and leaves the heuristic corrupt finding alone.
    expect((await adapter.resolveConflicts(report, "keep_newest")).movedFiles).toEqual([]);
    const result = await adapter.resolveConflicts(report, "quarantine_all_conflicting");
    expect(result.movedFiles.map(m => m.from)).toEqual([bad]);
    expect(fs.existsSync(good)).toBe(true);
  });

  it("extracts SourceMod metadata and checks damage only at the header", async () => {
    put("readme.txt", "ignored");
    put("sample.sp", 'name = "Pack", author = "Author", version = "2.0"; // CORRUPT message');
    put("Extra.SMX", "sample data");
    const broken = [put("empty.sp", ""), put("bad.smx", "CORRUPT_HEADER")];
    const result = await adapter.detectConflicts(root);
    expect(result.mods.find(m => m.id === "sample")).toMatchObject({ authors: ["Author"], name: "Pack", version: "2.0" });
    expect(result.mods.find(m => m.id === "Extra")).toMatchObject({ name: "Extra", version: "" });
    expect(result.conflicts.flatMap(c => c.files).sort()).toEqual(broken.sort());
  });
});

describe("Source cleanup previews", () => {
  it("handles a missing file, repeated reports, and a target inferred from a file list", async () => {
    const file = put("one.sp", "example");
    const gone = path.join(root, "gone");
    const report = await adapter.detectConflicts(root);
    const client = (target: string): ModConflict => ({
      id: target, type: "client_only_on_server", severity: "High", files: [target], recommendedAction: "remove_client_mod",
      targetFileToQuarantine: target, modIds: [], description: "Client plugin",
    });
    report.conflicts = [
      client(file), client(file), client(gone), { ...client(gone), type: "load_order" },
      { ...client(file), type: "missing_dependency", targetFileToQuarantine: undefined },
    ];
    const clients = await adapter.resolveConflicts(report, "remove_client_mods", { dryRun: true });
    expect(clients.movedFiles.map(m => m.from)).toEqual([file]);
    expect(clients.remainingConflicts).toEqual(report.conflicts.slice(2));
    const all = await adapter.resolveConflicts(report, "quarantine_all_conflicting", { dryRun: true });
    expect(all.movedFiles.map(m => m.from)).toEqual([file]);
    expect(all.resolvedConflicts).toBe(3);
    const keep = await adapter.resolveConflicts(report, "keep_oldest", { dryRun: true });
    expect(keep.remainingConflicts).toEqual(report.conflicts);
  });

  it("leaves a duplicate unresolved if its source vanishes during planning", async () => {
    const older = put("prev/demo.sp", 'version = "1"');
    put("current/demo.sp", 'version = "2"');
    const report = await adapter.detectConflicts(root);
    const original = fs.existsSync;
    // Simulate loss at the adapter's final check, after the shared lookup.
    vi.spyOn(fs, "existsSync").mockImplementation(file => file !== older && original(file));
    const preview = await adapter.resolveConflicts(report, "keep_newest", { dryRun: true });
    expect(preview.movedFiles).toEqual([]);
    expect(preview.remainingConflicts).toEqual(report.conflicts);
  });

  it("keeps both copies on disk without version evidence", async () => {
    put("prev/demo.sp", "source");
    put("current/demo.sp", "source");
    const report = await adapter.detectConflicts(root);
    expect(report.conflicts).toMatchObject([{ type: "duplicate_id", recommendedAction: "none", targetFileToQuarantine: undefined }]);
    const result = await adapter.resolveConflicts(report, "keep_oldest");
    expect(result.movedFiles).toEqual([]);
    expect(result.remainingConflicts).toHaveLength(1);
  });
});
