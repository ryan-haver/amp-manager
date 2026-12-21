import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { isQuarantineError, restoreQuarantineJournal } from "@amp-manager/sync-engine";
import type { ConflictReport, ModConflict } from "@amp-manager/types";
import { BepInExAdapter } from "../src/bepinex-adapter.js";

/**
 * Review finding #10 for the BepInEx adapter: quarantined plugin folders and DLLs went to
 * `<quarantineDir>/<basename>` with a 16-bit random suffix on collision, were hashed only after
 * the move, and were journaled without any containment check.
 */
describe("November review: BepInEx quarantine goes through the shared journal-first helper", () => {
  let root: string;
  let mods: string;
  const adapter = new BepInExAdapter();

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "amp-bepinex-quarantine-"));
    mods = path.join(root, "server");
    fs.mkdirSync(mods);
  });
  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  function write(relative: string, content: string): string {
    const file = path.join(mods, relative);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
    return file;
  }
  function plugin(folder: string, manifest: Record<string, unknown>): string {
    write(`BepInEx/plugins/${folder}/manifest.json`, JSON.stringify(manifest));
    write(`BepInEx/plugins/${folder}/${String(manifest.name)}.dll`, `MZ-valid-dll-${folder}`);
    return path.join(mods, "BepInEx", "plugins", folder);
  }
  const corrupt = (file: string): ModConflict => ({
    id: `corrupt-${path.relative(mods, file)}`,
    type: "corrupt_archive",
    severity: "Critical",
    modIds: [path.basename(file)],
    files: [file],
    description: `Corrupt ${path.relative(mods, file)}`,
    recommendedAction: "quarantine",
    targetFileToQuarantine: file,
  });
  const reportOf = (conflicts: ModConflict[]): ConflictReport => ({
    directory: mods,
    gameFamily: "bepinex",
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

  it("keeps same-named DLLs from different plugin folders apart and restores both", async () => {
    const first = write("BepInEx/plugins/AuthorA-Tools/Tools.dll", "DLL-OF-AUTHOR-A");
    const second = write("BepInEx/plugins/AuthorB-Tools/Tools.dll", "DLL-OF-AUTHOR-B");

    const result = await adapter.resolveConflicts(reportOf([corrupt(first), corrupt(second)]), "keep_newest");

    expect(result.quarantineDir).toBe(path.join(mods, "CONFLICTS", result.sessionId));
    expect(result.resolvedConflicts).toBe(2);
    expect(result.movedFiles.map((move) => path.relative(result.quarantineDir, move.to))).toEqual([
      path.join("BepInEx", "plugins", "AuthorA-Tools", "Tools.dll"),
      path.join("BepInEx", "plugins", "AuthorB-Tools", "Tools.dll"),
    ]);
    expect(result.movedFiles.map((move) => move.from)).toEqual([first, second]);
    expect(fs.readFileSync(result.movedFiles[0].to, "utf8")).toBe("DLL-OF-AUTHOR-A");
    expect(fs.readFileSync(result.movedFiles[1].to, "utf8")).toBe("DLL-OF-AUTHOR-B");
    expect(result.movedFiles.every((move) => /^[a-f0-9]{64}$/.test(move.sha256 ?? ""))).toBe(true);
    const manifest = JSON.parse(fs.readFileSync(path.join(result.quarantineDir, ".resolution-manifest.json"), "utf8"));
    expect(manifest).toMatchObject({ sessionId: result.sessionId, gameFamily: "bepinex", policy: "keep_newest", status: "complete", completedMoves: 2 });

    expect(await restoreQuarantineJournal(mods, result.quarantineDir, result.movedFiles)).toBe(2);
    expect(fs.readFileSync(first, "utf8")).toBe("DLL-OF-AUTHOR-A");
    expect(fs.readFileSync(second, "utf8")).toBe("DLL-OF-AUTHOR-B");
  });

  it("quarantines the older copy of a duplicated plugin as a whole folder and restores it", async () => {
    // A real scan: two versions of one Thunderstore package.
    const older = plugin("ValheimModding-Jotunn-2.10.0", { name: "Jotunn", author: "ValheimModding", version_number: "2.10.0", description: "lib", dependencies: [] });
    const newer = plugin("ValheimModding-Jotunn-2.21.0", { name: "Jotunn", author: "ValheimModding", version_number: "2.21.0", description: "lib", dependencies: [] });

    const report = await adapter.detectConflicts(mods);
    expect(report.conflicts.map((c) => c.type)).toEqual(["duplicate_id"]);
    const result = await adapter.resolveConflicts(report, "keep_newest");

    expect(result.movedFiles.map((move) => path.relative(result.quarantineDir, move.to))).toEqual([path.join("BepInEx", "plugins", "ValheimModding-Jotunn-2.10.0")]);
    expect(result.movedFiles[0].sha256).toMatch(/^tree:[a-f0-9]{64}$/);
    expect(fs.existsSync(older)).toBe(false);
    expect(fs.existsSync(newer)).toBe(true);

    expect(await restoreQuarantineJournal(mods, result.quarantineDir, result.movedFiles)).toBe(1);
    expect(fs.readFileSync(path.join(older, "Jotunn.dll"), "utf8")).toBe("MZ-valid-dll-ValheimModding-Jotunn-2.10.0");
  });

  it("gives every session its own directory under an explicit quarantineDir", async () => {
    const quarantine = path.join(root, "quarantine");
    const one = await adapter.resolveConflicts(reportOf([corrupt(write("BepInEx/plugins/Broken.dll", "first-run"))]), "keep_newest", { quarantineDir: quarantine });
    const two = await adapter.resolveConflicts(reportOf([corrupt(write("BepInEx/plugins/Broken.dll", "second-run"))]), "keep_newest", { quarantineDir: quarantine });

    expect(one.quarantineDir).toBe(path.join(quarantine, one.sessionId));
    expect(two.quarantineDir).toBe(path.join(quarantine, two.sessionId));
    expect(fs.readFileSync(path.join(one.quarantineDir, "BepInEx", "plugins", "Broken.dll"), "utf8")).toBe("first-run");
    expect(fs.readFileSync(path.join(two.quarantineDir, "BepInEx", "plugins", "Broken.dll"), "utf8")).toBe("second-run");
    expect(listing(quarantine)).toHaveLength(4);
  });

  it("plans a dry run exactly as the live run then executes it", async () => {
    const files = [write("BepInEx/plugins/A/Tools.dll", "a"), write("BepInEx/plugins/B/Tools.dll", "b"), write("BepInEx/plugins/Loose.dll", "c")];
    const report = reportOf(files.map(corrupt));
    const relativePlan = (result: Awaited<ReturnType<BepInExAdapter["resolveConflicts"]>>) =>
      result.movedFiles.map((move) => ({ from: move.from, to: path.relative(result.quarantineDir, move.to), reason: move.reason }));

    const dry = await adapter.resolveConflicts(report, "quarantine_all_conflicting", { dryRun: true });
    expect(listing(mods)).toHaveLength(3);
    const live = await adapter.resolveConflicts(report, "quarantine_all_conflicting");

    expect(relativePlan(dry)).toEqual(relativePlan(live));
    expect(live.movedFiles.map((move) => move.from)).toEqual(files);
    expect(dry.resolvedConflicts).toBe(live.resolvedConflicts);
  });

  it("refuses a source outside the mods directory and moves nothing", async () => {
    const inside = write("BepInEx/plugins/Broken.dll", "inside");
    const outside = path.join(root, "valheim_server.exe");
    fs.writeFileSync(outside, "MZ");

    const error = await adapter
      .resolveConflicts(reportOf([corrupt(inside), corrupt(outside)]), "keep_newest")
      .then(() => undefined, (caught: unknown) => caught);
    expect(isQuarantineError(error)).toBe(true);
    if (!isQuarantineError(error)) return;
    expect(error.phase).toBe("validation");
    expect(error.movedFiles).toEqual([]);
    expect(fs.readFileSync(inside, "utf8")).toBe("inside");
    expect(fs.readFileSync(outside, "utf8")).toBe("MZ");
    expect(fs.existsSync(path.join(mods, "CONFLICTS"))).toBe(false);
  });

  it("leaves a conflict whose file is already gone unresolved and unjournaled", async () => {
    const present = write("BepInEx/plugins/Present.dll", "present");
    const gone = path.join(mods, "BepInEx", "plugins", "Gone.dll");

    for (const dryRun of [true, false]) {
      const result = await adapter.resolveConflicts(reportOf([corrupt(gone), corrupt(present)]), "keep_newest", { dryRun });
      expect(result.movedFiles.map((move) => move.from)).toEqual([present]);
      expect(result.resolvedConflicts).toBe(1);
      expect(result.remainingConflicts.map((c) => c.targetFileToQuarantine)).toEqual([gone]);
    }
  });
});
