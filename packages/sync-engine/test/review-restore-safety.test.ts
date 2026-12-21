import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SaveBackupManager, acquireOperationLock, withOperationContext } from "../src/index.js";

describe("review #20: restore path safety", () => {
  let root: string; let world: string; let manager: SaveBackupManager;
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "amp-restore-safety-"));
    world = path.join(root, "world"); fs.mkdirSync(world); fs.writeFileSync(path.join(world, "level.dat"), "LEVEL");
    manager = new SaveBackupManager();
  });
  afterEach(() => { fs.rmSync(root, { recursive: true, force: true }); });
  const dir = (name: string) => { const result = path.join(root, name); fs.mkdirSync(result, { recursive: true }); return result; };

  it("creates a missing target parent even when the caller already holds a lease on an ancestor", async () => {
    const backup = await manager.createBackup({ sourcePath: world, backupDir: dir("backups") });
    const held = dir("held"), target = path.join(held, "missing", "parent", "world");
    await withOperationContext(async () => {
      const release = acquireOperationLock(held);
      try { await manager.restoreBackup({ backupIdOrPath: backup.archivePath, targetPath: target }); } finally { release(); }
    });
    expect(fs.readFileSync(path.join(target, "level.dat"), "utf8")).toBe("LEVEL");
  });

  it.each([false, true])("refuses to restore over a target that contains the backup (discardReplacedTarget=%s)", async discardReplacedTarget => {
    const server = dir("server"); fs.writeFileSync(path.join(server, "keep.txt"), "keep");
    const backup = await manager.createBackup({ sourcePath: world, backupDir: path.join(server, "backups"), backupId: "inner" });
    await expect(manager.restoreBackup({ backupIdOrPath: backup.archivePath, targetPath: server, discardReplacedTarget })).rejects.toThrow(/disjoint/);
    await expect(manager.restoreBackup({ backupIdOrPath: backup.archivePath, targetPath: backup.archivePath, discardReplacedTarget })).rejects.toThrow(/disjoint/);
    expect(fs.readdirSync(root).sort()).toEqual(["server", "world"]);
    expect(fs.readdirSync(server).sort()).toEqual(["backups", "keep.txt"]);
    expect(fs.readdirSync(path.join(server, "backups")).sort()).toEqual(["inner.manifest.json", "inner.tar.gz"]);
    expect((await manager.verifyBackupIntegrity(backup.archivePath)).valid).toBe(true);
    // A sibling of the backup directory is still a valid restore target.
    const sibling = path.join(server, "restored"); await manager.restoreBackup({ backupIdOrPath: backup.archivePath, targetPath: sibling, discardReplacedTarget });
    expect(fs.readFileSync(path.join(sibling, "level.dat"), "utf8")).toBe("LEVEL");
  });

  it("does not verify a manifest reached through a linked directory", async () => {
    const backups = dir("backups"); const backup = await manager.createBackup({ sourcePath: world, backupDir: backups, backupId: "linked" });
    const alias = path.join(root, "alias"); fs.symlinkSync(backups, alias, process.platform === "win32" ? "junction" : "dir");
    const report = await manager.verifyBackupIntegrity(path.join(alias, "linked.tar.gz"));
    expect(report.valid).toBe(false); expect(report.errors.join()).toMatch(/link/i);
    expect((await manager.verifyBackupIntegrity(backup.archivePath)).valid).toBe(true);
  });

  it("does not follow a manifest that is itself a symbolic link", async () => {
    const backups = dir("backups"); const backup = await manager.createBackup({ sourcePath: world, backupDir: backups, backupId: "leaf" });
    const manifest = path.join(backups, "leaf.manifest.json"), outside = path.join(root, "outside.manifest.json");
    fs.renameSync(manifest, outside);
    // Unprivileged Windows accounts cannot create file symlinks; the linked-directory case above still runs there.
    try { fs.symlinkSync(outside, manifest, "file"); } catch { return; }
    const report = await manager.verifyBackupIntegrity(backup.archivePath);
    expect(report.valid).toBe(false); expect(report.errors.join()).toMatch(/link/i);
    const target = path.join(root, "restored");
    await expect(manager.restoreBackup({ backupIdOrPath: backup.archivePath, targetPath: target })).rejects.toThrow(/link/i);
    expect(fs.existsSync(target)).toBe(false);
  });
});
