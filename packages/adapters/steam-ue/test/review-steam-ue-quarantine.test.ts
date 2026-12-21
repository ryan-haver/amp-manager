import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { isQuarantineError, restoreQuarantineJournal } from "@amp-manager/sync-engine";
import type { ConflictReport, ModConflict } from "@amp-manager/types";
import { SteamUEAdapter } from "../src/index.js";

/**
 * Review finding #10: quarantine moved every file to `<quarantineDir>/<basename>`, so two Workshop
 * items shipping a file of the same name overwrote each other, the journal was written after the
 * moves, and nothing checked that a source belonged to the mods directory.
 */
describe("November review: Steam/UE quarantine goes through the shared journal-first helper", () => {
  let root: string;
  let mods: string;
  const adapter = new SteamUEAdapter();

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "amp-steamue-quarantine-"));
    mods = path.join(root, "Mods");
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
  const corrupt = (file: string): ModConflict => ({
    id: `corrupt-${path.relative(mods, file)}`,
    type: "corrupt_archive",
    severity: "Critical",
    modIds: [path.basename(file)],
    files: [file],
    description: `Corrupt archive ${path.relative(mods, file)}`,
    recommendedAction: "quarantine",
    targetFileToQuarantine: file,
  });
  const reportOf = (conflicts: ModConflict[]): ConflictReport => ({
    directory: mods,
    gameFamily: "steam-ue",
    scannedAt: new Date().toISOString(),
    totalScanned: conflicts.length,
    mods: [],
    conflicts,
    hasBlockingIssues: conflicts.length > 0,
  });
  /** Every regular file under `dir`, as sorted forward-slash relative paths. */
  function listing(dir: string): string[] {
    if (!fs.existsSync(dir)) return [];
    return (fs.readdirSync(dir, { recursive: true, withFileTypes: true }) as fs.Dirent[])
      .filter((entry) => entry.isFile())
      .map((entry) => path.relative(dir, path.join(entry.parentPath, entry.name)).split(path.sep).join("/"))
      .sort();
  }

  it("keeps two Workshop items' same-named paks apart, journals them, and restores both", async () => {
    // A real scan: both paks are damaged, so both are quarantined.
    const first = write("11111/Mod.pak", "CORRUPT-PAK-OF-WORKSHOP-ITEM-11111");
    const second = write("22222/Mod.pak", "CORRUPT-PAK-OF-WORKSHOP-ITEM-22222");
    const healthy = write("33333/Other.pak", "UE4-PAK-HEALTHY-CONTENT-33333");

    const report = await adapter.detectConflicts(mods);
    const corruptFiles = report.conflicts.filter((c) => c.type === "corrupt_archive").map((c) => c.targetFileToQuarantine);
    expect(corruptFiles.sort()).toEqual([first, second]);

    const result = await adapter.resolveConflicts(report, "quarantine_all_conflicting");

    expect(result.quarantineDir).toBe(path.join(mods, "CONFLICTS", result.sessionId));
    expect(result.movedFiles.map((move) => move.to).sort()).toEqual([
      path.join(result.quarantineDir, "11111", "Mod.pak"),
      path.join(result.quarantineDir, "22222", "Mod.pak"),
    ]);
    expect(fs.readFileSync(path.join(result.quarantineDir, "11111", "Mod.pak"), "utf8")).toBe("CORRUPT-PAK-OF-WORKSHOP-ITEM-11111");
    expect(fs.readFileSync(path.join(result.quarantineDir, "22222", "Mod.pak"), "utf8")).toBe("CORRUPT-PAK-OF-WORKSHOP-ITEM-22222");
    expect(fs.existsSync(first)).toBe(false);
    expect(fs.existsSync(second)).toBe(false);
    expect(fs.existsSync(healthy)).toBe(true);
    // Checksums are captured before the move, one per file.
    for (const move of result.movedFiles) {
      expect(move.sha256).toBe(crypto.createHash("sha256").update(fs.readFileSync(move.to)).digest("hex"));
    }

    // The on-disk journal describes the complete run.
    const manifest = JSON.parse(fs.readFileSync(path.join(result.quarantineDir, ".resolution-manifest.json"), "utf8"));
    expect(manifest).toMatchObject({ sessionId: result.sessionId, gameFamily: "steam-ue", policy: "quarantine_all_conflicting", status: "complete", completedMoves: 2 });

    // The result round-trips through the recovery path the action ledger uses.
    expect(await restoreQuarantineJournal(mods, result.quarantineDir, result.movedFiles)).toBe(2);
    expect(fs.readFileSync(first, "utf8")).toBe("CORRUPT-PAK-OF-WORKSHOP-ITEM-11111");
    expect(fs.readFileSync(second, "utf8")).toBe("CORRUPT-PAK-OF-WORKSHOP-ITEM-22222");
  });

  it("gives every session its own directory under an explicit quarantineDir", async () => {
    const quarantine = path.join(root, "quarantine");
    const first = write("11111/Mod.pak", "first-run");
    const one = await adapter.resolveConflicts(reportOf([corrupt(first)]), "quarantine_all_conflicting", { quarantineDir: quarantine });
    // The same file name arrives again in a later run.
    const again = write("11111/Mod.pak", "second-run");
    const two = await adapter.resolveConflicts(reportOf([corrupt(again)]), "quarantine_all_conflicting", { quarantineDir: quarantine });

    expect(one.quarantineDir).toBe(path.join(quarantine, one.sessionId));
    expect(two.quarantineDir).toBe(path.join(quarantine, two.sessionId));
    expect(one.sessionId).not.toBe(two.sessionId);
    expect(fs.readFileSync(one.movedFiles[0].to, "utf8")).toBe("first-run");
    expect(fs.readFileSync(two.movedFiles[0].to, "utf8")).toBe("second-run");
    expect(listing(quarantine)).toEqual([
      `${one.sessionId}/.resolution-manifest.json`,
      `${one.sessionId}/11111/Mod.pak`,
      `${two.sessionId}/.resolution-manifest.json`,
      `${two.sessionId}/11111/Mod.pak`,
    ].sort());
  });

  it("plans a dry run exactly as the live run then executes it", async () => {
    const files = [write("11111/Mod.pak", "a"), write("22222/Mod.pak", "b"), write("Loose.pak", "c")];
    const report = reportOf(files.map(corrupt));
    const relativePlan = (result: Awaited<ReturnType<SteamUEAdapter["resolveConflicts"]>>) =>
      result.movedFiles.map((move) => ({ from: move.from, to: path.relative(result.quarantineDir, move.to), reason: move.reason }));

    const dry = await adapter.resolveConflicts(report, "quarantine_all_conflicting", { dryRun: true });
    expect(dry.movedFiles.every((move) => move.sha256 === undefined)).toBe(true);
    expect(listing(mods)).toEqual(["11111/Mod.pak", "22222/Mod.pak", "Loose.pak"]);

    const live = await adapter.resolveConflicts(report, "quarantine_all_conflicting");
    expect(relativePlan(dry)).toEqual(relativePlan(live));
    expect(relativePlan(live)).toEqual([
      { from: files[0], to: path.join("11111", "Mod.pak"), reason: "Corrupt archive 11111" + path.sep + "Mod.pak" },
      { from: files[1], to: path.join("22222", "Mod.pak"), reason: "Corrupt archive 22222" + path.sep + "Mod.pak" },
      { from: files[2], to: "Loose.pak", reason: "Corrupt archive Loose.pak" },
    ]);
    expect(dry.resolvedConflicts).toBe(live.resolvedConflicts);
  });

  it("refuses a source outside the mods directory and moves nothing", async () => {
    const inside = write("11111/Mod.pak", "inside");
    const outside = path.join(root, "server.ini");
    fs.writeFileSync(outside, "not a mod");

    for (const dryRun of [true, false]) {
      const error = await adapter
        .resolveConflicts(reportOf([corrupt(inside), corrupt(outside)]), "quarantine_all_conflicting", { dryRun })
        .then(() => undefined, (caught: unknown) => caught);
      expect(isQuarantineError(error)).toBe(true);
      if (!isQuarantineError(error)) return;
      expect(error.phase).toBe("validation");
      expect(error.movedFiles).toEqual([]);
      expect(error.message).toMatch(/strictly inside the mods directory.*nothing was moved/);
    }
    expect(fs.readFileSync(inside, "utf8")).toBe("inside");
    expect(fs.readFileSync(outside, "utf8")).toBe("not a mod");
    expect(fs.existsSync(path.join(mods, "CONFLICTS"))).toBe(false);
  });

  it("leaves a conflict whose file is already gone unresolved and unjournaled", async () => {
    const present = write("11111/Mod.pak", "present");
    const gone = path.join(mods, "22222", "Mod.pak");
    const report = reportOf([corrupt(gone), corrupt(present)]);

    for (const dryRun of [true, false]) {
      const result = await adapter.resolveConflicts(report, "quarantine_all_conflicting", { dryRun });
      expect(result.movedFiles.map((move) => move.from)).toEqual([present]);
      expect(result.resolvedConflicts).toBe(1);
      expect(result.remainingConflicts.map((c) => c.targetFileToQuarantine)).toEqual([gone]);
    }

    // Nothing left to move at all: no session directory is created.
    const nothing = await adapter.resolveConflicts(reportOf([corrupt(gone)]), "quarantine_all_conflicting");
    expect(nothing.movedFiles).toEqual([]);
    expect(nothing.resolvedConflicts).toBe(0);
    expect(nothing.remainingConflicts).toHaveLength(1);
    expect(fs.existsSync(nothing.quarantineDir)).toBe(false);
  });

  it("still quarantines only a manifest file when that is what the conflict names", async () => {
    const manifest = write("PalModSettings/manifest.json", "{ not json");
    const pak = write("PalModSettings/Content.pak", "pak-content");
    const result = await adapter.resolveConflicts(reportOf([corrupt(manifest)]), "keep_newest");
    expect(result.movedFiles.map((move) => path.relative(result.quarantineDir, move.to))).toEqual([path.join("PalModSettings", "manifest.json")]);
    expect(fs.existsSync(manifest)).toBe(false);
    expect(fs.existsSync(pak)).toBe(true);
  });
});
