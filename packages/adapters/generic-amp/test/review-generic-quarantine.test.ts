import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { isQuarantineError, restoreQuarantineJournal } from "@amp-manager/sync-engine";
import type { ConflictReport, ModConflict } from "@amp-manager/types";
import { GenericAmpAdapter, createZipArchiveBuffer } from "../src/index.js";

/**
 * Review finding #10 for the generic adapter: quarantine went to `<quarantineDir>/<basename>`
 * (same-named entries overwrote each other), a file that no longer existed was still journaled
 * and counted as resolved, and nothing was hashed or journaled before the move.
 */
describe("November review: generic adapter quarantine goes through the shared journal-first helper", () => {
  let root: string;
  let mods: string;
  const adapter = new GenericAmpAdapter();

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "amp-generic-quarantine-"));
    mods = path.join(root, "mods");
    fs.mkdirSync(mods);
  });
  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  function write(relative: string, content: string | Buffer): string {
    const file = path.join(mods, relative);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
    return file;
  }
  const corrupt = (file: string): ModConflict => ({
    id: `corrupt-${path.relative(mods, file)}`,
    type: "corrupt_archive",
    severity: "Critical",
    modIds: [path.basename(file)],
    files: [file],
    description: `Corrupt archive ${path.basename(file)}`,
    recommendedAction: "quarantine",
    targetFileToQuarantine: file,
  });
  const reportOf = (conflicts: ModConflict[]): ConflictReport => ({
    directory: mods,
    gameFamily: "generic-amp",
    scannedAt: new Date().toISOString(),
    totalScanned: conflicts.length,
    mods: [],
    conflicts,
    hasBlockingIssues: conflicts.length > 0,
  });
  function listing(dir: string): string[] {
    if (!fs.existsSync(dir)) return [];
    return (fs.readdirSync(dir, { recursive: true, withFileTypes: true }) as fs.Dirent[])
      .filter((entry) => entry.isFile())
      .map((entry) => path.relative(dir, path.join(entry.parentPath, entry.name)).split(path.sep).join("/"))
      .sort();
  }

  it("keeps same-named archives from different subfolders apart and restores both", async () => {
    const first = write("tshock/plugins/Shared.dll", "PLUGIN-A");
    const second = write("tmodloader/plugins/Shared.dll", "PLUGIN-B");

    const result = await adapter.resolveConflicts(reportOf([corrupt(first), corrupt(second)]), "quarantine_all_conflicting");

    expect(result.quarantineDir).toBe(path.join(mods, "CONFLICTS", result.sessionId));
    expect(result.resolvedConflicts).toBe(2);
    expect(result.movedFiles.map((move) => path.relative(result.quarantineDir, move.to))).toEqual([
      path.join("tshock", "plugins", "Shared.dll"),
      path.join("tmodloader", "plugins", "Shared.dll"),
    ]);
    expect(fs.readFileSync(result.movedFiles[0].to, "utf8")).toBe("PLUGIN-A");
    expect(fs.readFileSync(result.movedFiles[1].to, "utf8")).toBe("PLUGIN-B");
    expect(result.movedFiles.every((move) => /^[a-f0-9]{64}$/.test(move.sha256 ?? ""))).toBe(true);
    const manifest = JSON.parse(fs.readFileSync(path.join(result.quarantineDir, ".resolution-manifest.json"), "utf8"));
    expect(manifest).toMatchObject({ sessionId: result.sessionId, gameFamily: "generic-amp", status: "complete", completedMoves: 2 });

    expect(await restoreQuarantineJournal(mods, result.quarantineDir, result.movedFiles)).toBe(2);
    expect(fs.readFileSync(first, "utf8")).toBe("PLUGIN-A");
    expect(fs.readFileSync(second, "utf8")).toBe("PLUGIN-B");
  });

  it("quarantines an unpacked mod folder whole and restores it", async () => {
    // A real scan: two copies of one Factorio mod, one as a folder and one as a ZIP.
    write("flib_0.12.0/info.json", JSON.stringify({ name: "flib", version: "0.12.0", title: "Factorio Library" }));
    write("flib_0.12.0/control.lua", "-- old");
    write("flib_0.13.0.zip", createZipArchiveBuffer({ "flib_0.13.0/info.json": JSON.stringify({ name: "flib", version: "0.13.0", title: "Factorio Library" }) }));

    const report = await adapter.detectConflicts(mods);
    expect(report.conflicts.map((c) => c.type)).toEqual(["duplicate_id"]);
    const result = await adapter.resolveConflicts(report, "keep_newest");

    expect(result.movedFiles.map((move) => path.relative(result.quarantineDir, move.to))).toEqual(["flib_0.12.0"]);
    expect(result.movedFiles[0].sha256).toMatch(/^tree:[a-f0-9]{64}$/);
    expect(listing(mods).filter((file) => !file.startsWith("CONFLICTS/"))).toEqual(["flib_0.13.0.zip"]);
    expect(listing(result.quarantineDir)).toEqual([".resolution-manifest.json", "flib_0.12.0/control.lua", "flib_0.12.0/info.json"]);

    expect(await restoreQuarantineJournal(mods, result.quarantineDir, result.movedFiles)).toBe(1);
    expect(fs.readFileSync(path.join(mods, "flib_0.12.0", "control.lua"), "utf8")).toBe("-- old");
  });

  it("gives every session its own directory under an explicit quarantineDir", async () => {
    const quarantine = path.join(root, "quarantine");
    const one = await adapter.resolveConflicts(reportOf([corrupt(write("broken.zip", "first-run"))]), "keep_newest", { quarantineDir: quarantine });
    const two = await adapter.resolveConflicts(reportOf([corrupt(write("broken.zip", "second-run"))]), "keep_newest", { quarantineDir: quarantine });

    expect(one.quarantineDir).toBe(path.join(quarantine, one.sessionId));
    expect(two.quarantineDir).toBe(path.join(quarantine, two.sessionId));
    expect(fs.readFileSync(path.join(one.quarantineDir, "broken.zip"), "utf8")).toBe("first-run");
    expect(fs.readFileSync(path.join(two.quarantineDir, "broken.zip"), "utf8")).toBe("second-run");
    expect(listing(quarantine)).toHaveLength(4);
  });

  it("plans a dry run exactly as the live run then executes it", async () => {
    const files = [write("a/Shared.dll", "a"), write("b/Shared.dll", "b"), write("loose.zip", "c")];
    const report = reportOf(files.map(corrupt));
    const relativePlan = (result: Awaited<ReturnType<GenericAmpAdapter["resolveConflicts"]>>) =>
      result.movedFiles.map((move) => ({ from: move.from, to: path.relative(result.quarantineDir, move.to), reason: move.reason }));

    const dry = await adapter.resolveConflicts(report, "keep_newest", { dryRun: true });
    expect(listing(mods)).toEqual(["a/Shared.dll", "b/Shared.dll", "loose.zip"]);
    const live = await adapter.resolveConflicts(report, "keep_newest");

    expect(relativePlan(dry)).toEqual(relativePlan(live));
    expect(relativePlan(live).map((move) => move.to)).toEqual([path.join("a", "Shared.dll"), path.join("b", "Shared.dll"), "loose.zip"]);
    expect(live.movedFiles.map((move) => move.from)).toEqual(files);
    expect(dry.resolvedConflicts).toBe(3);
    expect(live.resolvedConflicts).toBe(3);
  });

  it("refuses a source outside the mods directory and moves nothing", async () => {
    const inside = write("broken.zip", "inside");
    const outside = path.join(root, "config.json");
    fs.writeFileSync(outside, "{}");

    const error = await adapter
      .resolveConflicts(reportOf([corrupt(inside), corrupt(outside)]), "keep_newest")
      .then(() => undefined, (caught: unknown) => caught);
    expect(isQuarantineError(error)).toBe(true);
    if (!isQuarantineError(error)) return;
    expect(error.phase).toBe("validation");
    expect(error.movedFiles).toEqual([]);
    expect(fs.readFileSync(inside, "utf8")).toBe("inside");
    expect(fs.readFileSync(outside, "utf8")).toBe("{}");
    expect(fs.existsSync(path.join(mods, "CONFLICTS"))).toBe(false);
  });

  it("leaves a conflict whose file is already gone unresolved and unjournaled", async () => {
    const present = write("present.zip", "present");
    const gone = path.join(mods, "gone.zip");
    const missingDependency: ModConflict = {
      id: "missing-dep",
      type: "missing_dependency",
      severity: "Critical",
      modIds: ["gone", "lib"],
      files: [gone],
      description: "gone.zip requires lib",
      recommendedAction: "install_dependency",
      missingDependencyId: "lib",
    };
    const duplicate: ModConflict = {
      id: "duplicate",
      type: "duplicate_id",
      severity: "High",
      modIds: ["gone"],
      files: [gone, path.join(mods, "also-gone.zip")],
      description: "Duplicate gone",
      recommendedAction: "keep_newest",
    };

    for (const dryRun of [true, false]) {
      const result = await adapter.resolveConflicts(reportOf([corrupt(gone), missingDependency, duplicate, corrupt(present)]), "quarantine_all_conflicting", { dryRun });
      expect(result.movedFiles.map((move) => move.from)).toEqual([present]);
      expect(result.resolvedConflicts).toBe(1);
      expect(result.remainingConflicts.map((c) => c.id)).toEqual(["corrupt-gone.zip", "missing-dep", "duplicate"]);
    }
  });
});
