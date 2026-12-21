import { createHash } from "node:crypto";
import fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ModConflict } from "@amp-manager/types";
import { BepInExAdapter, MAX_PLUGIN_MANIFEST_BYTES } from "../src/bepinex-adapter.js";

const adapter = new BepInExAdapter();
let root: string;
function put(name: string, content: string | Buffer) {
  const file = path.join(root, name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
  return file;
}
function manifest(folder: string, data: unknown) {
  const file = put(folder + "/manifest.json", "\uFEFF" + JSON.stringify(data));
  return path.dirname(file);
}
beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), "bepinex-files-")); });
afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(root, { force: true, recursive: true });
});

describe("Plugin identity and dependencies", () => {
  it("does not treat unrelated authors as duplicate or interchangeable dependency providers", async () => {
    manifest("A-Tools-1.0.0", { name: "Tools" });
    manifest("B-Tools-9.9.9", { name: "B-Tools" });
    manifest("owner", { name: "Publisher-Package", dependencies: ["A-Tools-2.0.0", "C-Tools-1.0.0", "Absent", ""] });
    const report = await adapter.detectConflicts(root);
    expect(report.mods.map(m => m.id).sort()).toEqual(["A-Tools", "B-Tools", "Publisher-Package"]);
    expect(report.conflicts).toMatchObject([
      { type: "version_mismatch", modIds: ["Publisher-Package", "A-Tools"] },
      { type: "missing_dependency", missingDependencyId: "C-Tools-1.0.0" },
      { type: "missing_dependency", missingDependencyId: "Absent" },
    ]);
    expect((await adapter.resolveConflicts(report, "keep_newest")).movedFiles).toEqual([]);
  });

  it("checks a versionless dependency by name but flags an unknown installed revision", async () => {
    put("Loose.dll", "test bytes");
    manifest("consumer", { dependencies: ["Loose", "Pack-Loose-2.0.0"] });
    const report = await adapter.detectConflicts(root);
    expect(report.conflicts).toMatchObject([{ type: "not_inspected", recommendedAction: "none" }]);
    expect((await adapter.resolveConflicts(report, "quarantine_all_conflicting")).movedFiles).toEqual([]);
  });

  it("honors explicit side metadata and keeps meaningful hyphens in package names", async () => {
    manifest("one", { author: "Team", name: "New-Tools", client_only: true });
    manifest("two", { environment: " CLIENT " });
    manifest("three", { side: "client_only" });
    manifest("four", { side: "Server" });
    manifest("five", { environment: "server_only" });
    manifest("six", { description: "dedicated server only" });
    manifest("seven", { environment: "both", description: "Client-only" });
    manifest("eight", { client_only: false, description: "Client-only" });
    const report = await adapter.detectConflicts(root);
    expect(Object.fromEntries(report.mods.map(m => [m.id, m.environment]))).toEqual({
      "Team-New-Tools": "client_only", two: "client_only", three: "client_only",
      four: "server_only", five: "server_only", six: "server_only", seven: "both", eight: "both",
    });
    expect(report.conflicts).toHaveLength(3);
  });

  it("reads a 7DTD display name and skips commented-out definitions", async () => {
    put("Mods/pack/ModInfo.xml", "<xml><!-- <Name value='wrong'/> --><DisplayName value='Chosen'/></xml>");
    put("Mods/fallback/modinfo.xml", "<xml/>");
    const report = await adapter.detectConflicts(root);
    expect(report.mods.map(m => m.id).sort()).toEqual(["Chosen", "fallback"]);
    expect(report.mods.every(m => m.authors === undefined && !m.version)).toBe(true);
  });

  it("reports missing roots and ignores unrelated files and excluded subdirectories", async () => {
    expect(await adapter.detectConflicts(path.join(root, "none"))).toMatchObject({ totalScanned: 0, conflicts: [] });
    put("cache/old.dll", "old");
    put("readme.txt", "unused");
    const folder = manifest("nested", { name: "Test", author: "Team" });
    put("nested/patchers/ignored.dll", "");
    const bytes = Buffer.alloc(1024 * 1024 + 9, 6);
    put("nested/bin/plugin.dll", bytes);
    const link = path.join(folder, "link");
    fs.symlinkSync(path.join(root, "cache"), link, "junction");
    try {
      const report = await adapter.detectConflicts(root);
      expect(report.mods).toMatchObject([{
        id: "Team-Test", sha256: createHash("sha256").update(bytes).digest("hex"),
        sizeBytes: bytes.length + fs.statSync(path.join(folder, "manifest.json")).size,
      }]);
      expect(report.conflicts).toEqual([]);
    } finally {
      fs.unlinkSync(link);
    }
  });
});

describe("Incomplete BepInEx inspections", () => {
  it("rejects malformed and oversized descriptors without quarantining the package", async () => {
    for (const [i, data] of [null, false, [], { name: {} }, { client_only: "yes" }, { dependencies: {} }, { dependencies: [false] }].entries()) {
      manifest(String(i), data);
    }
    put("bad/ModInfo.xml", "<xml>");
    fs.truncateSync(put("large/manifest.json", "{}"), MAX_PLUGIN_MANIFEST_BYTES + 1);
    const report = await adapter.detectConflicts(root);
    expect(report.mods).toEqual([]);
    expect(report.conflicts.map(c => c.type)).toEqual(Array(9).fill("not_inspected"));
    expect((await adapter.resolveConflicts(report, "quarantine_all_conflicting")).movedFiles).toEqual([]);
  });

  it("does not synthesize checksums from file paths after short reads", async () => {
    const file = put("A.dll", "existing");
    vi.spyOn(fs, "readSync").mockReturnValueOnce(0);
    const result = await adapter.detectConflicts(root);
    expect(result.mods).toEqual([]);
    expect(result.conflicts).toMatchObject([{ type: "not_inspected", files: [file] }]);
    fs.unlinkSync(file);
    const folder = manifest("B", {});
    vi.spyOn(fs, "readSync").mockReturnValueOnce(1);
    expect((await adapter.detectConflicts(root)).conflicts).toMatchObject([{ type: "not_inspected", files: [folder] }]);
  });

  it("reports an unreadable scan root", async () => {
    vi.spyOn(fs, "readdirSync").mockImplementationOnce(() => { throw new Error("busy"); });
    expect(await adapter.detectConflicts(root)).toMatchObject({ mods: [], conflicts: [{ type: "not_inspected", files: [root] }] });
  });

  it("excludes a damaged newer copy and only quarantines the affected folder once", async () => {
    const broken = manifest("B-Team-4.0.0", {});
    const good = manifest("B-Team-2.0.0", {});
    put("B-Team-4.0.0/nested/bad.dll", "");
    put("B-Team-4.0.0/nested/bad2.dll", "corrupt header");
    const report = await adapter.detectConflicts(root);
    expect(report.conflicts.map(c => c.type)).toEqual(["corrupt_archive", "corrupt_archive"]);
    const outcome = await adapter.resolveConflicts(report, "keep_newest");
    expect(outcome.movedFiles.map(m => m.from)).toEqual([broken]);
    expect(fs.existsSync(good)).toBe(true);
  });
});

describe("BepInEx cleanup decisions", () => {
  it("keeps unversioned copies and preserves duplicates during client-only cleanup", async () => {
    put("a/A.dll", "existing");
    put("b/A.dll", "other");
    const report = await adapter.detectConflicts(root);
    expect(report.conflicts).toMatchObject([{ type: "duplicate_id", recommendedAction: "none" }]);
    for (const policy of ["remove_client_mods", "keep_newest"] as const) {
      const result = await adapter.resolveConflicts(report, policy);
      expect(result.movedFiles).toEqual([]);
      expect(result.remainingConflicts).toEqual(report.conflicts);
    }
  });

  it("preserves a duplicate group if the move target becomes unavailable", async () => {
    const older = put("One-1.0.dll", "one");
    put("One-2.0.dll", "two");
    const report = await adapter.detectConflicts(root);
    const original = fs.existsSync;
    vi.spyOn(fs, "existsSync").mockImplementation(file => file !== older && original(file));
    const result = await adapter.resolveConflicts(report, "keep_newest", { dryRun: true });
    expect(result.remainingConflicts).toHaveLength(1);
    expect(result.movedFiles).toHaveLength(0);
  });

  it("handles client, conflict and missing file lists from imported reports", async () => {
    const a = put("A.dll", "sample");
    const b = put("B.dll", "sample");
    const c = path.join(root, "missing");
    const conflict = (type: ModConflict["type"], files: string[], targetFileToQuarantine?: string): ModConflict => ({
      type, id: type, description: type, severity: "High", modIds: [], files, targetFileToQuarantine, recommendedAction: "quarantine",
    });
    const report = await adapter.detectConflicts(root);
    report.conflicts = [
      conflict("corrupt_archive", []), conflict("client_only_on_server", []), conflict("client_only_on_server", [c]),
      conflict("client_only_on_server", [a]), conflict("load_order", [a, b], b), conflict("harmony_collision", [a, c]),
      conflict("mixin_collision", [c]),
    ];
    const dryRun = await adapter.resolveConflicts(report, "quarantine_all_conflicting", { dryRun: true });
    expect(dryRun.movedFiles.map(m => m.from)).toEqual([a, b]);
    expect(dryRun.remainingConflicts.map(c => c.type)).toEqual(["corrupt_archive", "client_only_on_server", "client_only_on_server", "mixin_collision"]);
    expect((await adapter.resolveConflicts(report, "keep_newest", { dryRun: true })).movedFiles).toEqual([]);
  });
});
