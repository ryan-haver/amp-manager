import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { GenericAmpAdapter, createZipArchiveBuffer, MAX_GENERIC_ZIP_METADATA_BYTES } from "../src/index.js";

const adapter = new GenericAmpAdapter();
let root: string;
function put(file: string, content: Buffer | string | object) {
  const dest = path.join(root, file);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.writeFileSync(dest, Buffer.isBuffer(content) || typeof content === "string" ? content : JSON.stringify(content));
  return dest;
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "amp-generic-data-"));
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

describe("loose and packaged mod metadata", () => {
  it("ignores missing folders, unrelated files, auxiliary data and previously reserved paths", async () => {
    expect(await adapter.detectConflicts(path.join(root, "missing"))).toMatchObject({
      totalScanned: 0, mods: [], conflicts: [], hasBlockingIssues: false,
    });
    for (const file of ["notes.txt", "plain/data.lua", "CONFLICTS/info.json", "mod-settings.dat", ".old.lua"]) {
      put(file, "not a mod");
    }
    put("mod-list.json", {});
    put("textures.zip", createZipArchiveBuffer({ "assets/": "", "assets/image": "data" }));
    const report = await adapter.detectConflicts(root);
    expect(report).toMatchObject({ totalScanned: 1, mods: [{ id: "textures", version: "" }], conflicts: [] });
  });

  it("finds invalid loose and zipped metadata alongside usable Vintage Story mods", async () => {
    put("bad/info.json", { name: " " });
    put("badVS/modinfo.json", {});
    put("badFactorio.zip", createZipArchiveBuffer({ "info.json": "null" }));
    put("badVintage.zip", createZipArchiveBuffer({ "modinfo.json": "{" }));
    put("server/modinfo.json", { modid: "host", side: "Server", dependencies: { game: "", survival: "1.0" } });
    put("shared/modinfo.json", { name: "shared" });
    put("mod-list.json", "{");
    const result = await adapter.detectConflicts(root);
    expect(result.totalScanned).toBe(6);
    expect(result.mods).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: "host", environment: "server_only", name: "host", version: "" }),
      expect.objectContaining({ id: "shared", environment: "both" }),
    ]));
    expect(result.conflicts).toHaveLength(5);
    expect(result.conflicts.every((c) => c.type === "corrupt_archive")).toBe(true);
    expect(result.conflicts.flatMap((c) => c.modIds).sort()).toEqual(
      ["bad", "badVS", "badFactorio.zip", "badVintage.zip", "mod-list.json"].sort(),
    );
  });

  it("ignores linked directories and leaves non-file metadata uninspected", async () => {
    const target = path.join(root, "empty");
    const link = path.join(root, "linked");
    fs.mkdirSync(target);
    fs.symlinkSync(target, link, process.platform === "win32" ? "junction" : "dir");
    try {
      expect((await adapter.validateSave(root)).valid).toBe(false);
      fs.mkdirSync(path.join(target, "info.json"));
      const report = await adapter.detectConflicts(root);
      expect(report.totalScanned).toBe(1);
      expect(report.conflicts).toMatchObject([{ type: "not_inspected", description: expect.stringContaining("not a regular file") }]);
    } finally {
      fs.unlinkSync(link);
    }
  });

  it("does not label large, valid unpacked metadata as corrupt or plan to move it", async () => {
    const longDescription = "x".repeat(MAX_GENERIC_ZIP_METADATA_BYTES);
    put("large/info.json", { name: "large", description: longDescription });
    put("vintage/modinfo.json", { modid: "vintage", description: longDescription });
    put("mod-list.json", { mods: [], description: longDescription });
    const report = await adapter.detectConflicts(root);
    expect(report.hasBlockingIssues).toBe(false);
    expect(report.conflicts).toHaveLength(3);
    expect(report.conflicts.every((c) => c.type === "not_inspected" && c.recommendedAction === "none")).toBe(true);
    const preview = await adapter.resolveConflicts(report, "quarantine_all_conflicting", { dryRun: true });
    expect(preview.movedFiles).toEqual([]);
    expect(preview.remainingConflicts).toHaveLength(3);
  });

  it("distinguishes broken metadata CRC and incomplete Terraria plugins from healthy packages", async () => {
    const zip = createZipArchiveBuffer({ "info.json": '{"name":"demo"}' }, false);
    zip[zip.indexOf("demo")] ^= 1;
    put("badCRC.zip", zip);
    put("tiny.tmod", "123");
    put("zero.tmod", Buffer.alloc(18));
    put("marker.TMOD", "corrupt archive");
    put("working.tmod", "data");
    const report = await adapter.detectConflicts(root);
    expect(report.mods.map((mod) => mod.id)).toEqual(["working"]);
    expect(report.conflicts).toHaveLength(4);
    expect(report.conflicts.every((c) => c.type === "corrupt_archive")).toBe(true);
    expect(report.conflicts.map((c) => c.modIds[0]).sort()).toEqual(["badCRC", "marker", "tiny", "zero"]);
  });
});

describe("Factorio dependency selection", () => {
  it("normalizes mod-list IDs, skips disabled sources and flags disabled built-in and external dependencies", async () => {
    put("mod-list.json", { mods: [
      { name: "base", enabled: false }, { name: "MISSING", enabled: false },
      { name: "Disabled", enabled: "false" }, { name: "active", enabled: "TRUE" }, {}, null,
    ] });
    put("active/info.json", { name: "Active", dependencies: ["Base", "missing", "unavailable", "! Disabled"] });
    put("disabled/info.json", { name: "disabled", dependencies: ["absent", "! active"] });
    const result = await adapter.detectConflicts(root);
    expect(result.conflicts.map((c) => c.missingDependencyId).sort()).toEqual(["Base", "missing", "unavailable"]);
    expect(result.conflicts.filter((c) => c.description.includes("disabled in Factorio"))).toHaveLength(2);
    expect(result.conflicts.every((c) => c.files.length === 1)).toBe(true);
  });

  it("chooses the newest installed dependency and handles each comparator, prefix and author form", async () => {
    put("util1/info.json", { name: "util", version: "v1.0" });
    put("util2/info.json", { name: "util", version: "2.0.0" });
    put("main/info.json", { name: "main", author: ["Sam"], dependencies: [
      "(?) hidden", "? optional", "~ util >= 2", "util <= 2.1", "util = 2", "util < 3", "util < 2.0.0.1",
      "util > 1.1", { modId: "util", versionRange: "==2.0" }, { modId: "util", versionRange: "*" },
      { modId: "optional", mandatory: false }, "", "!", null, {}, "!!!", "! absent",
    ] });
    const report = await adapter.detectConflicts(root);
    expect(report.conflicts.map((c) => c.type)).toEqual(["duplicate_id"]);
    const main = report.mods.find((m) => m.id === "main")!;
    expect(main.authors).toEqual(["Sam"]);
    expect(main.dependencies.filter((dep) => !dep.mandatory).map((dep) => dep.modId)).toEqual(["hidden", "optional", "optional"]);
    expect(main.dependencies.filter((dep) => dep.mandatory)).toHaveLength(8);
  });

  it("treats incompatibilities as unconditional even with version constraints", async () => {
    put("util/info.json", { name: "util", version: "1.2" });
    put("main/info.json", { name: "main", dependencies: ["! util < 1.2"] });
    expect((await adapter.detectConflicts(root)).conflicts).toMatchObject([
      { type: "version_mismatch", severity: "Critical", modIds: ["main", "util"] },
    ]);
    put("main/info.json", { name: "main", dependencies: ["! util <= 1.2"] });
    expect((await adapter.detectConflicts(root)).conflicts).toMatchObject([
      { type: "version_mismatch", severity: "Critical", modIds: ["main", "util"] },
    ]);
  });

  it("ignores malformed dependency objects without breaking the directory scan", async () => {
    put("main/info.json", { name: "main", dependencies: [
      { modId: 8 }, { modId: " " }, { modId: "base", versionRange: 1 }, { modId: "missing" },
    ] });
    const result = await adapter.detectConflicts(root);
    expect(result.conflicts.map((c) => c.missingDependencyId)).toEqual(["missing"]);
    expect(result.mods[0].dependencies.map((dep) => dep.modId)).toEqual(["missing"]);
  });
});

describe("conflict previews", () => {
  it("keeps incomplete historical conflicts unresolved and uses the first file as a fallback", async () => {
    const bad = put("bad.tmod", "bad");
    const report = await adapter.detectConflicts(root);
    const original = { ...report.conflicts[0], targetFileToQuarantine: undefined };
    report.conflicts = [
      original,
      { ...original, type: "version_mismatch", files: [bad] },
      { ...original, type: "version_mismatch", files: [] },
      { ...original, type: "client_only_on_server", files: [""] },
    ];
    const result = await adapter.resolveConflicts(report, "quarantine_all_conflicting", { dryRun: true });
    expect(result.movedFiles.map((m) => m.from)).toEqual([bad]);
    expect(result.resolvedConflicts).toBe(2);
    expect(result.remainingConflicts).toEqual(report.conflicts.slice(2));
  });

  it("retains duplicates when a caller passes an unrecognized policy", async () => {
    put("a/info.json", { name: "duplicate", version: "1.0.0-alpha.1" });
    put("b/info.json", { name: "duplicate", version: "1.0.0-alpha.2" });
    const report = await adapter.detectConflicts(root);
    const policy = "invalid" as Parameters<typeof adapter.resolveConflicts>[1];
    const result = await adapter.resolveConflicts(report, policy, { dryRun: true });
    expect(result.remainingConflicts).toEqual(report.conflicts);
    expect(result.remainingConflicts).toHaveLength(1);
    expect(result.movedFiles).toEqual([]);
  });

  it("deduplicates move targets while preserving the distinct reasons for the policy", async () => {
    put("legacy/info.json", { name: "legacy", version: "1.0-alpha" });
    put("next/info.json", { name: "legacy", version: "1.0-beta" });
    put("client/modinfo.json", { modid: "client", side: "client" });
    put("bad.tmod", "bad");
    put("main/info.json", { name: "main", dependencies: ["! client", "missing", "legacy >= 2"] });
    const report = await adapter.detectConflicts(root);
    expect(report.conflicts).toHaveLength(6);
    const preview = async (policy: Parameters<typeof adapter.resolveConflicts>[1]) => {
      const result = await adapter.resolveConflicts(report, policy, { dryRun: true });
      expect(result.resolvedConflicts + result.remainingConflicts.length).toBe(report.conflicts.length);
      return result.movedFiles.map((m) => path.basename(m.from)).sort();
    };
    expect(await preview("keep_oldest")).toEqual(["bad.tmod", "next"]);
    expect(await preview("keep_newest")).toEqual(["bad.tmod", "legacy"]);
    expect(await preview("remove_client_mods")).toEqual(["client"]);
    expect(await preview("quarantine_all_conflicting")).toEqual(["bad.tmod", "client", "legacy", "main"]);
    expect(fs.existsSync(path.join(root, "CONFLICTS"))).toBe(false);
  });
});
