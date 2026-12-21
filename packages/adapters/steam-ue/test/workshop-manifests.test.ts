import { createHash } from "node:crypto";
import fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ModConflict } from "@amp-manager/types";
import { MAX_MOD_MANIFEST_BYTES, SteamUEAdapter } from "../src/index.js";

let root: string;
const adapter = new SteamUEAdapter();
function put(name: string, content: string | Buffer = "healthy-pak") {
  const file = path.join(root, name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
  return file;
}
beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), "amp-ue-paks-")); });
afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(root, { force: true, recursive: true });
});

describe("Steam/Unreal manifest discovery", () => {
  it("ignores absent directories, links and quarantined files", async () => {
    expect(await adapter.detectConflicts(path.join(root, "absent"))).toMatchObject({ totalScanned: 0, conflicts: [] });
    put("CONFLICTS/old.pak");
    const link = path.join(root, "other");
    fs.symlinkSync(path.join(root, "CONFLICTS"), link, "junction");
    try {
      expect((await adapter.detectConflicts(root)).mods).toEqual([]);
    } finally {
      fs.unlinkSync(link);
    }
  });

  it("keeps every distinct standalone manifest even when several share a folder", async () => {
    const payload = "\uFEFF" + JSON.stringify({
      ModId: "present", VersionName: "3.0", FriendlyName: "Parent", CreatedBy: " Ana ",
      Plugins: [null, {}, { Name: "disabled", Enabled: false }, { name: "optional", Optional: true },
        { Name: "absent", Version: "1.5" }],
    });
    const file = put("Parent.uplugin", payload);
    put("Extra.uplugin", "{}");
    put("manifest.json", JSON.stringify({
      name: "Addon", author: "Joe", version_number: "1.2",
      dependencies: [" present ", {}, null, "", { id: "Parent" }, { modId: "extra" }, { name: "optional", mandatory: false }],
    }));
    const report = await adapter.detectConflicts(root);
    expect(report.mods).toHaveLength(3);
    expect(report.mods.find(m => m.filePath === file)).toMatchObject({
      id: "present", version: "3.0", loader: "ue-pak", authors: ["Ana"], sizeBytes: Buffer.byteLength(payload),
      sha256: createHash("sha256").update(payload).digest("hex"),
      dependencies: [{ modId: "optional", mandatory: false }, { modId: "absent", mandatory: true, versionRange: "1.5" }],
    });
    expect(report.mods.find(m => m.id === "Addon")).toMatchObject({ authors: ["Joe"], version: "1.2" });
    expect(report.conflicts).toMatchObject([{ type: "missing_dependency", missingDependencyId: "absent", description: expect.stringContaining("1.5") }]);
  });

  it("pairs one pak with its manifest, respects an explicit 1.0.0, and hashes all chunks", async () => {
    const payload = Buffer.alloc(1024 * 1024 + 1, 97);
    const file = put("item/custom_9.0.pak", payload);
    put("item/manifest.json", JSON.stringify({ id: 710001, name: "Custom", version: "1.0.0", dependencies: [{ id: "lib", versionRange: ">=2" }] }));
    put("other/manifest.json", "{}");
    put("other/foo-3.2.pak");
    const report = await adapter.detectConflicts(root);
    expect(report.totalScanned).toBe(2);
    expect(report.mods.find(m => m.filePath === file)).toMatchObject({
      id: "710001", name: "Custom", version: "1.0.0", sizeBytes: payload.length,
      sha256: createHash("sha256").update(payload).digest("hex"),
    });
    expect(report.mods.find(m => m.id === "other")?.version).toBe("3.2");
    expect(report.conflicts).toMatchObject([{ files: [file], missingDependencyId: "lib" }]);
  });

  it("does not assign one manifest ID to distinct pak shards or guess between companions", async () => {
    put("A/manifest.json", '{"id":"scenery"}');
    put("A/trees.pak");
    put("A/water.pak");
    put("B/sky.pak");
    put("B/a.uplugin", '{"id":"a"}');
    put("B/b.uplugin", '{"id":"b"}');
    const report = await adapter.detectConflicts(root);
    expect(report.mods.map(m => m.id).sort()).toEqual(["sky", "trees", "water"]);
    expect(report.conflicts.map(c => c.type)).toEqual(Array(3).fill("not_inspected"));
    expect((await adapter.resolveConflicts(report, "quarantine_all_conflicting")).movedFiles).toEqual([]);
  });

  it("reads JSON and key/value mod.info, trims lists and respects optional dependencies", async () => {
    put("11111/mod.info", "comment\r\nTitle=Title=x\nRequiredMods=abc, missing;| def\nversion=2");
    put("22222/mod.info", "Id=abc\nDependencies=def\nName=Core");
    put("33333/mod.info", "ModID=def");
    put("44444/mod.info", '{"Name":"From Group","Version":10,"dependencies":["abc",{"modId":"optional","mandatory":false}]}');
    put("55555/mod.info", '{"modId":"X","name":"Y","dependencies":[{"name":"abc"}]}');
    put("66666/manifest.json", '{"Name":"Mixed"}');
    const report = await adapter.detectConflicts(root);
    expect(report.mods.map(m => m.id).sort()).toEqual(["11111", "44444", "Mixed", "X", "abc", "def"]);
    expect(report.mods.find(m => m.id === "11111")).toMatchObject({ name: "Title=x", version: "2" });
    expect(report.mods.find(m => m.id === "44444")).toMatchObject({ name: "From Group", version: "10" });
    expect(report.conflicts).toMatchObject([{ type: "missing_dependency", missingDependencyId: "missing" }]);
  });

  it("leaves malformed, empty and oversized manifests out of automatic cleanup", async () => {
    put("empty.uplugin", "");
    put("broken.uplugin", "{");
    put("manifest.json", "[]");
    put("invalid/manifest.json", '{"id":{}}');
    put("blank/manifest.json", '{"id":" "}');
    put("overflow/manifest.json", '{"id":1e400}');
    put("mod.info", "no proper fields");
    fs.truncateSync(put("large.uplugin"), MAX_MOD_MANIFEST_BYTES + 1);
    const report = await adapter.detectConflicts(root);
    expect(report.mods).toHaveLength(0);
    expect(report.conflicts).toHaveLength(8);
    expect(report.conflicts.every(c => c.type === "not_inspected" && c.recommendedAction === "none")).toBe(true);
    expect(report.hasBlockingIssues).toBe(false);
  });

  it("reports a short manifest read and closes the file", async () => {
    const file = put("mod.info", "id=valid");
    vi.spyOn(fs, "readSync").mockReturnValueOnce(2);
    const result = await adapter.detectConflicts(root);
    expect(result.conflicts).toMatchObject([{ type: "not_inspected", files: [file] }]);
    expect(result.mods).toEqual([]);
    expect(fs.readFileSync(file, "utf8")).toBe("id=valid");
  });
});

describe("Unreal cleanup choices", () => {
  it("preserves the only healthy version even when a newer one is damaged", async () => {
    const healthy = put("Pal_1.0.pak");
    const damaged = put("Pal_2.0.pak", "TRUNCATED payload");
    const report = await adapter.detectConflicts(root);
    const result = await adapter.resolveConflicts(report, "keep_newest");
    expect(result.movedFiles.map(f => f.from)).toEqual([damaged]);
    expect(fs.readFileSync(healthy, "utf8")).toBe("healthy-pak");
  });

  it("assesses duplicate bases and patches independently and rechecks order at resolution", async () => {
    const older = [put("A_2.0.pak"), put("A_2.0_P.pak")];
    const newer = [put("A_10.0.pak"), put("A_10.0_P.pak")];
    const report = await adapter.detectConflicts(root);
    const groups = report.conflicts.filter(c => c.type === "duplicate_id");
    expect(groups).toHaveLength(2);
    for (const group of groups) {
      group.files.reverse();
      group.targetFileToQuarantine = group.files[0];
    }
    for (const [policy, expected] of [["keep_newest", older], ["keep_oldest", newer], ["remove_client_mods", []]] as const) {
      const preview = await adapter.resolveConflicts(report, policy, { dryRun: true });
      expect(preview.movedFiles.map(f => f.from)).toEqual(expected);
    }
  });

  it("flags unprefixed patches and preserves unversioned copies for review", async () => {
    put("A/X_P.pak");
    put("B/X_P.pak");
    put("001_.pak");
    const report = await adapter.detectConflicts(root);
    expect(report.conflicts).toMatchObject([
      { type: "duplicate_id", recommendedAction: "none" }, { type: "load_order", id: "load-order-unprefixed-patch-paks" },
    ]);
    expect((await adapter.resolveConflicts(report, "keep_newest")).movedFiles).toEqual([]);
  });

  it("handles explicit, inferred, overlapping and absent targets in imported reports", async () => {
    const first = put("A.pak");
    const second = put("B.pak");
    const report = await adapter.detectConflicts(root);
    const issue = (type: ModConflict["type"], files: string[]): ModConflict => ({
      id: type, type, files, severity: "High", modIds: [], description: type, recommendedAction: "none",
    });
    report.conflicts = [
      issue("client_only_on_server", [first]), issue("client_only_on_server", []),
      issue("missing_dependency", [second]), issue("load_order", []),
      issue("corrupt_archive", []), issue("corrupt_archive", [second]),
    ];
    const all = await adapter.resolveConflicts(report, "quarantine_all_conflicting", { dryRun: true });
    expect(all.movedFiles.map(f => f.from)).toEqual([first, second]);
    expect(all.resolvedConflicts).toBe(3);
    expect(all.remainingConflicts.map(c => c.type)).toEqual(["client_only_on_server", "load_order", "corrupt_archive"]);
    for (const policy of ["keep_newest", "keep_oldest", "remove_client_mods"] as const) {
      const result = await adapter.resolveConflicts(report, policy, { dryRun: true });
      expect(result.movedFiles.map(f => f.from)).toEqual(policy === "keep_oldest" ? [second] : [first, second]);
    }
  });
});
