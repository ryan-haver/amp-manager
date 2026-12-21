import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { isQuarantineError, restoreQuarantineJournal } from "@amp-manager/sync-engine";
import type { ConflictReport, ModConflict } from "@amp-manager/types";
import { createMockJarBuffer, detectConflicts, resolveConflicts, rollbackResolution } from "../src/index.js";

/**
 * Review finding #10 for the Minecraft resolver, which now delegates to the helper it was the
 * model for: destinations mirror the path under the mods directory instead of the bare file
 * name, each session gets its own directory even under an explicit `quarantineDir`, and a file
 * that is already gone is neither journaled nor counted as resolved.
 */
describe("November review: Minecraft quarantine goes through the shared journal-first helper", () => {
  let root: string;
  let mods: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "amp-mc-quarantine-"));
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
  const forgeJar = (modId: string, version: string): Buffer =>
    createMockJarBuffer({ "META-INF/mods.toml": `[[mods]]\nmodId="${modId}"\nversion="${version}"\ndisplayName="${modId}"` });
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
    gameFamily: "minecraft",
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

  it("keeps same-named JARs from different subfolders apart and restores both", async () => {
    const first = write("1.20.1/shared-lib.jar", "JAR-A");
    const second = write("optional/shared-lib.jar", "JAR-B");

    const result = await resolveConflicts(reportOf([corrupt(first), corrupt(second)]), "quarantine_all_conflicting");

    expect(result.quarantineDir).toBe(path.join(mods, "CONFLICTS", result.sessionId));
    expect(result.resolvedConflicts).toBe(2);
    expect(result.movedFiles.map((move) => path.relative(result.quarantineDir, move.to))).toEqual([
      path.join("1.20.1", "shared-lib.jar"),
      path.join("optional", "shared-lib.jar"),
    ]);
    expect(result.movedFiles.map((move) => move.from)).toEqual([first, second]);
    expect(fs.readFileSync(result.movedFiles[0].to, "utf8")).toBe("JAR-A");
    expect(fs.readFileSync(result.movedFiles[1].to, "utf8")).toBe("JAR-B");
    const manifest = JSON.parse(fs.readFileSync(path.join(result.quarantineDir, ".resolution-manifest.json"), "utf8"));
    expect(manifest).toMatchObject({ sessionId: result.sessionId, gameFamily: "minecraft", policy: "quarantine_all_conflicting", status: "complete", completedMoves: 2 });

    // The result round-trips through the recovery path the action ledger uses.
    expect(await restoreQuarantineJournal(mods, result.quarantineDir, result.movedFiles)).toBe(2);
    expect(fs.readFileSync(first, "utf8")).toBe("JAR-A");
    expect(fs.readFileSync(second, "utf8")).toBe("JAR-B");
  });

  it("rolls a session back by its ID alone, by the session directory, and by the parent directory", async () => {
    const quarantine = path.join(root, "quarantine");
    const run = async (sessionId: string) => {
      write("create-0.5.0.jar", forgeJar("create", "0.5.0"));
      write("create-0.5.1.jar", forgeJar("create", "0.5.1"));
      const result = await resolveConflicts(await detectConflicts(mods), "keep_newest", { quarantineDir: quarantine, sessionId });
      expect(result.sessionId).toBe(sessionId);
      // An explicit quarantineDir is the parent: the session still gets its own directory.
      expect(result.quarantineDir).toBe(path.join(quarantine, sessionId));
      expect(result.movedFiles.map((move) => move.to)).toEqual([path.join(quarantine, sessionId, "create-0.5.0.jar")]);
      expect(fs.existsSync(path.join(mods, "create-0.5.0.jar"))).toBe(false);
      return result;
    };
    const restored = (rollback: Awaited<ReturnType<typeof rollbackResolution>>, sessionId: string) => {
      expect(rollback).toEqual({
        sessionId,
        restoredCount: 1,
        restoredFiles: [{ from: path.join(quarantine, sessionId, "create-0.5.0.jar"), to: path.join(mods, "create-0.5.0.jar") }],
      });
      expect(fs.existsSync(path.join(mods, "create-0.5.0.jar"))).toBe(true);
    };

    await run("session-by-id");
    restored(await rollbackResolution("session-by-id"), "session-by-id");

    const second = await run("session-by-dir");
    restored(await rollbackResolution("session-by-dir", second.quarantineDir, mods), "session-by-dir");

    await run("session-by-parent");
    restored(await rollbackResolution("session-by-parent", quarantine), "session-by-parent");

    // Three sessions shared the explicit directory without touching each other's evidence.
    expect(listing(quarantine)).toEqual(
      ["session-by-dir", "session-by-id", "session-by-parent"].flatMap((id) => [`${id}/.resolution-manifest.json`, `${id}/create-0.5.0.jar`])
    );
    await expect(rollbackResolution("never-ran")).rejects.toThrow(/No matching quarantine move journal/);
    await expect(rollbackResolution("../escape", quarantine)).rejects.toThrow();
  });

  it("plans a dry run exactly as the live run then executes it", async () => {
    const files = [write("a/shared.jar", "a"), write("b/shared.jar", "b"), write("loose.jar", "c")];
    const report = reportOf(files.map(corrupt));

    const dry = await resolveConflicts(report, "quarantine_all_conflicting", { dryRun: true, sessionId: "same-plan" });
    expect(dry.movedFiles.every((move) => move.sha256 === undefined)).toBe(true);
    expect(listing(mods)).toEqual(["a/shared.jar", "b/shared.jar", "loose.jar"]);
    const live = await resolveConflicts(report, "quarantine_all_conflicting", { sessionId: "same-plan" });

    expect(live.quarantineDir).toBe(dry.quarantineDir);
    expect(live.movedFiles.map(({ from, to, reason }) => ({ from, to, reason }))).toEqual(dry.movedFiles);
    expect(live.movedFiles.map((move) => move.from)).toEqual(files);
    expect(live.movedFiles.every((move) => /^[a-f0-9]{64}$/.test(move.sha256 ?? ""))).toBe(true);
    expect(dry.resolvedConflicts).toBe(live.resolvedConflicts);
  });

  it("refuses a source outside the mods directory and moves nothing", async () => {
    const inside = write("broken.jar", "inside");
    const outside = path.join(root, "server.properties");
    fs.writeFileSync(outside, "motd=hi");

    const error = await resolveConflicts(reportOf([corrupt(inside), corrupt(outside)]), "quarantine_all_conflicting")
      .then(() => undefined, (caught: unknown) => caught);
    expect(isQuarantineError(error)).toBe(true);
    if (!isQuarantineError(error)) return;
    expect(error.phase).toBe("validation");
    expect(error.movedFiles).toEqual([]);
    expect(fs.readFileSync(inside, "utf8")).toBe("inside");
    expect(fs.readFileSync(outside, "utf8")).toBe("motd=hi");
    expect(fs.existsSync(path.join(mods, "CONFLICTS"))).toBe(false);
  });

  it("leaves a conflict whose file is already gone unresolved and unjournaled", async () => {
    const present = write("present.jar", "present");
    const gone = path.join(mods, "gone.jar");

    for (const dryRun of [true, false]) {
      const result = await resolveConflicts(reportOf([corrupt(gone), corrupt(present)]), "quarantine_all_conflicting", { dryRun });
      expect(result.movedFiles.map((move) => move.from)).toEqual([present]);
      expect(result.resolvedConflicts).toBe(1);
      expect(result.remainingConflicts.map((c) => c.targetFileToQuarantine)).toEqual([gone]);
    }

    // A duplicate whose older copy vanished between the scan and the resolution.
    write("create-0.5.0.jar", forgeJar("create", "0.5.0"));
    write("create-0.5.1.jar", forgeJar("create", "0.5.1"));
    const report = await detectConflicts(mods);
    fs.rmSync(path.join(mods, "create-0.5.0.jar"));
    const result = await resolveConflicts(report, "keep_newest");
    expect(result.movedFiles).toEqual([]);
    expect(result.resolvedConflicts).toBe(0);
    expect(result.remainingConflicts.map((c) => c.type)).toEqual(["duplicate_id"]);
    expect(fs.existsSync(result.quarantineDir)).toBe(false);
  });
});
