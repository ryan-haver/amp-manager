import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { isQuarantineError, restoreQuarantineJournal } from "@amp-manager/sync-engine";
import type { ConflictReport, ModConflict } from "@amp-manager/types";
import { SourceZomboidAdapter } from "../src/index.js";

/**
 * Review finding #10 for the Source / Zomboid adapter: same-named mod folders from different
 * Workshop items were told apart only by `Date.now()` inside a tight synchronous loop, so the
 * third and later ones overwrote each other, and the journal recorded duplicate destinations
 * that recovery then refused.
 */
describe("November review: Source/Zomboid quarantine goes through the shared journal-first helper", () => {
  let root: string;
  let mods: string;
  const adapter = new SourceZomboidAdapter();

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "amp-sz-quarantine-"));
    mods = path.join(root, "workshop");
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
  /** A Workshop item shipping the mod folder `mods/<modId>` at the given version. */
  function workshopMod(itemId: string, modId: string, version: string): string {
    write(`${itemId}/mods/${modId}/mod.info`, `name=${modId}\nid=${modId}\nmodversion=${version}\n`);
    write(`${itemId}/mods/${modId}/media/lua/shared/${modId}.lua`, `-- ${modId} ${version} from ${itemId}`);
    return path.join(mods, itemId, "mods", modId);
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
    gameFamily: "source-zomboid",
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

  it("preserves every one of four same-named mod folders and restores the three it quarantined", async () => {
    // A real scan: four Workshop items all ship `mods/Brita`. keep_newest keeps 4.0 and
    // quarantines three folders that are all called "Brita".
    const items = ["2200148440", "2200148441", "2200148442", "2200148443"];
    const dirs = items.map((item, index) => workshopMod(item, "Brita", `${index + 1}.0`));

    const report = await adapter.detectConflicts(mods);
    const duplicate = report.conflicts.find((c) => c.type === "duplicate_id");
    expect(duplicate?.files).toHaveLength(4);

    const result = await adapter.resolveConflicts(report, "keep_newest");

    expect(result.quarantineDir).toBe(path.join(mods, "CONFLICTS", result.sessionId));
    expect(result.movedFiles.map((move) => path.relative(result.quarantineDir, move.to)).sort()).toEqual(
      items.slice(0, 3).map((item) => path.join(item, "mods", "Brita"))
    );
    // All three are distinct destinations holding their own content.
    expect(new Set(result.movedFiles.map((move) => move.to)).size).toBe(3);
    for (const [index, item] of items.slice(0, 3).entries()) {
      expect(fs.readFileSync(path.join(result.quarantineDir, item, "mods", "Brita", "media", "lua", "shared", "Brita.lua"), "utf8")).toBe(`-- Brita ${index + 1}.0 from ${item}`);
      expect(fs.existsSync(dirs[index])).toBe(false);
    }
    expect(fs.existsSync(dirs[3])).toBe(true);
    expect(result.movedFiles.every((move) => /^tree:[a-f0-9]{64}$/.test(move.sha256 ?? ""))).toBe(true);
    const manifest = JSON.parse(fs.readFileSync(path.join(result.quarantineDir, ".resolution-manifest.json"), "utf8"));
    expect(manifest).toMatchObject({ sessionId: result.sessionId, gameFamily: "source-zomboid", policy: "keep_newest", status: "complete", completedMoves: 3 });

    // The journal has no duplicate destinations, so recovery accepts it.
    expect(await restoreQuarantineJournal(mods, result.quarantineDir, result.movedFiles)).toBe(3);
    for (const [index, item] of items.slice(0, 3).entries()) {
      expect(fs.readFileSync(path.join(dirs[index], "media", "lua", "shared", "Brita.lua"), "utf8")).toBe(`-- Brita ${index + 1}.0 from ${item}`);
    }
  });

  it("still quarantines only a mod.info file when that is what the conflict names", async () => {
    const infos = ["1", "2", "3"].map((item) => write(`${item}/mods/Tiles/mod.info`, `name=Tiles\nid=Tiles-${item}\n`));
    const lua = write("1/mods/Tiles/media/tiles.lua", "-- stays");

    const result = await adapter.resolveConflicts(reportOf(infos.map(corrupt)), "quarantine_all_conflicting");

    expect(result.resolvedConflicts).toBe(3);
    expect(result.movedFiles.map((move) => path.relative(result.quarantineDir, move.to))).toEqual(
      ["1", "2", "3"].map((item) => path.join(item, "mods", "Tiles", "mod.info"))
    );
    expect(result.movedFiles.map((move) => move.from)).toEqual(infos);
    expect(infos.some((info) => fs.existsSync(info))).toBe(false);
    expect(fs.existsSync(lua)).toBe(true);
    expect(await restoreQuarantineJournal(mods, result.quarantineDir, result.movedFiles)).toBe(3);
    expect(fs.readFileSync(infos[2], "utf8")).toBe("name=Tiles\nid=Tiles-3\n");
  });

  it("gives every session its own directory under an explicit quarantineDir", async () => {
    const quarantine = path.join(root, "quarantine");
    const one = await adapter.resolveConflicts(reportOf([corrupt(write("oxide/plugins/Kits.cs", "first-run"))]), "quarantine_all_conflicting", { quarantineDir: quarantine });
    const two = await adapter.resolveConflicts(reportOf([corrupt(write("oxide/plugins/Kits.cs", "second-run"))]), "quarantine_all_conflicting", { quarantineDir: quarantine });

    expect(one.quarantineDir).toBe(path.join(quarantine, one.sessionId));
    expect(two.quarantineDir).toBe(path.join(quarantine, two.sessionId));
    expect(fs.readFileSync(path.join(one.quarantineDir, "oxide", "plugins", "Kits.cs"), "utf8")).toBe("first-run");
    expect(fs.readFileSync(path.join(two.quarantineDir, "oxide", "plugins", "Kits.cs"), "utf8")).toBe("second-run");
    expect(listing(quarantine)).toHaveLength(4);
  });

  it("plans a dry run exactly as the live run then executes it", async () => {
    const files = [write("1/mods/Brita/mod.info", "a"), write("2/mods/Brita/mod.info", "b"), write("3/mods/Brita/mod.info", "c")];
    const report = reportOf(files.map(corrupt));
    const relativePlan = (result: Awaited<ReturnType<SourceZomboidAdapter["resolveConflicts"]>>) =>
      result.movedFiles.map((move) => ({ from: move.from, to: path.relative(result.quarantineDir, move.to), reason: move.reason }));

    const dry = await adapter.resolveConflicts(report, "quarantine_all_conflicting", { dryRun: true });
    expect(listing(mods)).toHaveLength(3);
    const live = await adapter.resolveConflicts(report, "quarantine_all_conflicting");

    expect(relativePlan(dry)).toEqual(relativePlan(live));
    expect(relativePlan(live).map((move) => move.to)).toEqual(["1", "2", "3"].map((item) => path.join(item, "mods", "Brita", "mod.info")));
    expect(dry.resolvedConflicts).toBe(live.resolvedConflicts);
  });

  it("refuses a source outside the mods directory and moves nothing", async () => {
    const inside = write("1/mods/Brita/mod.info", "inside");
    const outside = path.join(root, "servertest.ini");
    fs.writeFileSync(outside, "Mods=Brita");

    const error = await adapter
      .resolveConflicts(reportOf([corrupt(inside), corrupt(outside)]), "quarantine_all_conflicting")
      .then(() => undefined, (caught: unknown) => caught);
    expect(isQuarantineError(error)).toBe(true);
    if (!isQuarantineError(error)) return;
    expect(error.phase).toBe("validation");
    expect(error.movedFiles).toEqual([]);
    expect(fs.readFileSync(inside, "utf8")).toBe("inside");
    expect(fs.readFileSync(outside, "utf8")).toBe("Mods=Brita");
    expect(fs.existsSync(path.join(mods, "CONFLICTS"))).toBe(false);
  });

  it("leaves a conflict whose file is already gone unresolved and unjournaled", async () => {
    const present = write("1/mods/Brita/mod.info", "present");
    const gone = path.join(mods, "2", "mods", "Brita", "mod.info");

    for (const dryRun of [true, false]) {
      const result = await adapter.resolveConflicts(reportOf([corrupt(gone), corrupt(present)]), "quarantine_all_conflicting", { dryRun });
      expect(result.movedFiles.map((move) => move.from)).toEqual([present]);
      expect(result.resolvedConflicts).toBe(1);
      expect(result.remainingConflicts.map((c) => c.targetFileToQuarantine)).toEqual([gone]);
    }
  });
});
