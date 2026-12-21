import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DeltaSyncEngine, SaveBackupManager } from "../src/index.js";

describe("November review: destructive filesystem boundaries", () => {
  let root: string;
  beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), "amp-review-regressions-")); });
  afterEach(() => { fs.rmSync(root, { recursive: true, force: true }); });
  function dir(name: string) { const result = path.join(root, name); fs.mkdirSync(result, { recursive: true }); return result; }

  it.each(["same", "ancestor", "descendant"])("rejects %s sync targets before changing source data", async relation => {
    const source = dir("parent/source");
    fs.writeFileSync(path.join(source, "keep.txt"), "precious");
    const target = relation === "same" ? source : relation === "ancestor" ? path.dirname(source) : path.join(source, "new-target");
    const engine = new DeltaSyncEngine();
    await expect(engine.syncDirectories(source, target)).rejects.toThrow(/overlap|disjoint/i);
    await expect(engine.calculatePlan(source, target)).rejects.toThrow(/overlap|disjoint/i);
    expect(fs.readFileSync(path.join(source, "keep.txt"), "utf8")).toBe("precious");
    expect(fs.readdirSync(source)).toEqual(["keep.txt"]);
    expect(fs.existsSync(`${target}.amp-operation.lock`)).toBe(false);
  });

  it("rejects a linked target alias and still permits disjoint sibling sync", async () => {
    const source = dir("source"); fs.writeFileSync(path.join(source, "keep.txt"), "precious");
    const alias = path.join(root, "alias"); fs.symlinkSync(source, alias, process.platform === "win32" ? "junction" : "dir");
    await expect(new DeltaSyncEngine().syncDirectories(source, alias)).rejects.toThrow(/link|overlap/i);
    const target = dir("source-other");
    expect((await new DeltaSyncEngine().syncDirectories(source, target)).success).toBe(true);
    expect(fs.readFileSync(path.join(source, "keep.txt"), "utf8")).toBe("precious");
    expect(fs.readFileSync(path.join(target, "keep.txt"), "utf8")).toBe("precious");
  });

  it.each(["absolute", "traversal", "mismatch", "archive-suffix"])("retention rejects %s metadata without following paths", async kind => {
    const source = dir("source"); fs.writeFileSync(path.join(source, "save.dat"), "precious");
    const backupDir = dir("backups"); const manager = new SaveBackupManager();
    const valid = await manager.createBackup({ sourcePath: source, backupDir, backupId: "valid" });
    const outside = path.join(root, "outside.tar.gz");
    fs.writeFileSync(outside, "outside"); fs.writeFileSync(path.join(root, "outside.manifest.json"), "outside manifest");
    const id = kind === "absolute" ? outside : kind === "traversal" ? "../outside" : kind === "archive-suffix" ? "outside.tar.gz" : "valid";
    fs.writeFileSync(path.join(backupDir, "crafted.manifest.json"), JSON.stringify({ ...valid, backupId: id }));
    const result = await manager.applyRetentionPolicy(backupDir, undefined, 0);
    expect(fs.readFileSync(outside, "utf8")).toBe("outside");
    expect(fs.readFileSync(path.join(root, "outside.manifest.json"), "utf8")).toBe("outside manifest");
    expect(fs.existsSync(path.join(backupDir, "crafted.manifest.json"))).toBe(true);
    expect(result.deletedCount).toBe(1);
    expect(result.rejectedBackups).toHaveLength(1);
    expect(result.rejectedBackups[0].manifestPath).toBe(path.join(backupDir, "crafted.manifest.json"));
  });

  it("retention previews exact in-directory artifacts without deleting them", async () => {
    const source = dir("source"); fs.writeFileSync(path.join(source, "save.dat"), "data");
    const backupDir = dir("backups"); const manager = new SaveBackupManager();
    const backup = await manager.createBackup({ sourcePath: source, backupDir });
    const result = await manager.applyRetentionPolicy(backupDir, undefined, 0, { dryRun: true });
    expect(result.deletedCount).toBe(0);
    expect(result.plannedDeletions.map(item => item.archivePath)).toEqual([backup.archivePath]);
    expect(fs.existsSync(backup.archivePath)).toBe(true);
  });
  it("refuses a backup directory reached through a junction/symlink", async () => {
    const source = dir("source"); fs.writeFileSync(path.join(source, "save.dat"), "data");
    const backupDir = dir("backups"); const manager = new SaveBackupManager();
    const backup = await manager.createBackup({ sourcePath: source, backupDir });
    const alias = path.join(root, "backup-alias"); fs.symlinkSync(backupDir, alias, process.platform === "win32" ? "junction" : "dir");
    await expect(manager.applyRetentionPolicy(alias, undefined, 0)).rejects.toThrow(/link/i);
    expect(fs.existsSync(backup.archivePath)).toBe(true);
  });
});
