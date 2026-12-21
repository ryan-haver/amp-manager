import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { quarantineEntries } from "@amp-manager/sync-engine";
import type { ConflictResolutionPolicy } from "@amp-manager/types";
import {
  createMockJarBuffer, detectConflicts, detectConflictsFromMods, inspectJarBuffer, resolveConflicts, rollbackResolution,
} from "../src/index.js";

let root: string;
function write(name: string, id: string, version: string, environment = "*") {
  const file = path.join(root, name);
  fs.writeFileSync(file, createMockJarBuffer({ "fabric.mod.json": JSON.stringify({ id, version, environment }) }));
  return file;
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "amp-minecraft-recovery-"));
});
afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(root, { recursive: true, force: true });
});

describe("Minecraft duplicate selection and recovery", () => {
  it("retains the oldest version, uses a stable tie break and preserves the other findings", async () => {
    const keep = write("a.jar", "sample", "1");
    const old = write("b.jar", "sample", "1.0");
    const newer = write("c.jar", "sample", "2.0");
    write("ui.jar", "interface", "1", "client");
    const report = await detectConflicts(root);
    const result = await resolveConflicts(report, "keep_oldest");
    expect(result.movedFiles.map(move => move.from)).toEqual([old, newer]);
    expect(fs.existsSync(keep)).toBe(true);
    expect(result.remainingConflicts.map(c => c.type)).toEqual(["client_only_on_server"]);
    expect((await rollbackResolution(result.sessionId)).restoredCount).toBe(2);
    expect(await detectConflicts(root)).toMatchObject({ totalScanned: 4 });
  });

  it("deduplicates incidental resolutions and falls back to the files on a client conflict", async () => {
    write("one.jar", "client", "1", "client");
    const report = await detectConflicts(root);
    const first = report.conflicts[0];
    report.conflicts = [
      { ...first, targetFileToQuarantine: undefined },
      { ...first, id: "also-offender", type: "missing_dependency" },
      { ...first, id: "overlap", type: "mixin_collision", targetFileToQuarantine: undefined },
    ];
    const result = await resolveConflicts(report, "remove_client_mods", { dryRun: true });
    expect(result.movedFiles).toHaveLength(1);
    expect(result.resolvedConflicts).toBe(3);
    expect(result.remainingConflicts).toEqual([]);
  });

  it("leaves unrecognized policies and duplicate decisions without versions unresolved", async () => {
    write("b.jar", "sample", "1");
    write("a.jar", "sample", "2");
    const report = await detectConflicts(root);
    report.mods = [];
    for (const policy of ["keep_oldest", "keep_newest", "quarantine_all_conflicting", "invalid"]) {
      const result = await resolveConflicts(report, policy as ConflictResolutionPolicy, { dryRun: true });
      expect(result.movedFiles).toEqual([]);
      expect(result.remainingConflicts).toEqual(report.conflicts);
    }
  });

  it("remembers the journal when the second move fails and rolls the first move back by ID", async () => {
    const first = write("a.jar", "a", "1", "client");
    const second = write("b.jar", "b", "2", "client");
    const contents = fs.readFileSync(first);
    const report = await detectConflicts(root);
    const rename = fs.promises.rename;
    vi.spyOn(fs.promises, "rename").mockImplementation(async (from, to) => {
      if (from === second) throw new Error("fixture busy");
      return rename(from, to);
    });
    const sessionId = "interrupted-cleanup";
    await expect(resolveConflicts(report, "remove_client_mods", { sessionId })).rejects.toMatchObject({
      phase: "move", movedFiles: [{ from: first }], pendingFiles: [{ from: second }],
    });
    expect(fs.existsSync(first)).toBe(false);
    expect(fs.existsSync(second)).toBe(true);
    const restored = await rollbackResolution(sessionId);
    expect(restored.restoredCount).toBe(1);
    expect(fs.readFileSync(first)).toEqual(contents);
    expect(fs.existsSync(second)).toBe(true);
  });

  it("finds an on-disk journal from another process and rejects nested session names", async () => {
    const file = write("plugin.jar", "example", "2");
    const sessionId = "prior-session";
    const moved = await quarantineEntries([{ from: file, reason: "test" }], {
      sessionId, modsDir: root, gameFamily: "minecraft", policy: "remove_client_mods",
    });
    await expect(rollbackResolution("old/session", moved.quarantineDir, root)).rejects.toThrow(/Invalid quarantine session ID/);
    expect((await rollbackResolution(sessionId, moved.quarantineDir, root)).restoredCount).toBe(1);
    expect(fs.existsSync(file)).toBe(true);
  });

  it("reports an absent folder and a scan failure without dropping the remaining files", async () => {
    expect(await detectConflicts(path.join(root, "absent"))).toMatchObject({ totalScanned: 0, hasBlockingIssues: false });
    write("one.jar", "one", "1");
    write("two.jar", "two", "1");
    vi.spyOn(fs.promises, "readFile").mockRejectedValueOnce("read unavailable");
    const report = await detectConflicts(root);
    expect(report.mods.map(mod => mod.id)).toEqual(["two"]);
    expect(report.conflicts).toMatchObject([{
      type: "not_inspected", severity: "Low", recommendedAction: "none", description: expect.stringContaining("read unavailable"),
    }]);
    const preview = await resolveConflicts(report, "quarantine_all_conflicting", { dryRun: true });
    expect(preview.movedFiles).toEqual([]);
    expect(preview.remainingConflicts).toEqual(report.conflicts);
  });

  it("ignores blank and repeated mixin names and handles a mandatory dependency with no range", () => {
    const a = inspectJarBuffer(createMockJarBuffer({ "fabric.mod.json": '{"id":"example"}' }));
    const b = { ...a, id: "another", filePath: "second.jar", mixinTargets: [" ", "T", "T"] };
    const report = detectConflictsFromMods([
      { ...a, mixinTargets: undefined, dependencies: [{ modId: "missing", mandatory: true }] }, b,
    ]);
    expect(report.conflicts).toMatchObject([{ type: "missing_dependency", missingDependencyId: "missing" }]);
  });
});
