import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { acquireOperationLock, withOperationContext, SaveBackupManager, profilePreflight, pinRecovery, pruneRecoveryArtifacts, registerRecoveryArtifact, releaseRecoveryAction, assertDiskCapacity, readBoundedText, AmpFileManagerTransport, DeltaSyncEngine } from "../src/index.js";

describe("remaining review: coordination, backup structure, preflight and retention", () => {
  let root: string;
  beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), "amp-remaining-")); });
  afterEach(() => { vi.restoreAllMocks(); fs.rmSync(root, { recursive: true, force: true }); });
  const dir = (name: string) => { const result = path.join(root, name); fs.mkdirSync(result, { recursive: true }); return result; };

  it("rejects overlapping leases across processes and allows owned nested operations", async () => {
    const mods = dir("mods"); const file = path.join(mods, "config"); fs.writeFileSync(file, "original");
    const release = acquireOperationLock(mods);
    try {
      expect(() => acquireOperationLock(file)).toThrow(/locked/i);
      const child = spawnSync(process.execPath, ["--input-type=module", "-e", `import { acquireOperationLock } from './packages/sync-engine/dist/index.js'; try { acquireOperationLock(process.argv[1]); process.exit(2); } catch (e) { if (!e.message.includes('locked')) throw e; }`, file], { encoding: "utf8", env: process.env });
      expect(child.status, child.stderr).toBe(0);
      const sibling = acquireOperationLock(dir("unrelated")); sibling();
    } finally { release(); }
    await withOperationContext(async () => {
      const outer = acquireOperationLock(mods);
      try { const nested = acquireOperationLock(file); nested(); expect(fs.existsSync(`${mods}.amp-operation.lock`)).toBe(true); }
      finally { outer(); }
    });
  });
  it("holds the AMP instance lease during the entire sync plan and mutation", async () => {
    const source = dir("remote-source");
    const client = { getApiUrl: () => "http://sync-lock.invalid", listDirectory: async () => [], readFileChunk: async () => ({ base64Data: "", bytesRead: 0 }), writeFileChunk: async () => {}, deleteRemotePath: async () => {} };
    const transport = new AmpFileManagerTransport({ client, instanceId: "fixture" });
    vi.spyOn(transport, "listFiles").mockImplementation(async () => {
      const child = spawnSync(process.execPath, ["--input-type=module", "-e", `import { acquireInstanceOperation } from './packages/sync-engine/dist/index.js'; try { acquireInstanceOperation('http://sync-lock.invalid','fixture'); process.exit(2); } catch (e) { if (!e.message.includes('locked')) throw e; }`], { encoding: "utf8", env: process.env });
      expect(child.status, child.stderr).toBe(0);
      return new Map();
    });
    expect((await new DeltaSyncEngine().syncDirectories(source, "mods", { transport })).success).toBe(true);
  });
  it("cannot bypass an existing lease using the legacy lockHeld boolean", async () => {
    const source = dir("source"); fs.writeFileSync(path.join(source, "save"), "original");
    const manager = new SaveBackupManager(), backup = await manager.createBackup({ sourcePath: source, backupDir: dir("backups") });
    const target = dir("target"), release = acquireOperationLock(target);
    try { await expect(manager.restoreBackup({ backupIdOrPath: backup.archivePath, targetPath: target, lockHeld: true })).rejects.toThrow(/locked/); }
    finally { release(); }
  });
  it("refuses a valid but substituted backup before replacing a journaled target", async () => {
    const source = dir("source"), backupDir = dir("backups"), target = dir("target");
    fs.writeFileSync(path.join(target, "save"), "keep this");
    const manager = new SaveBackupManager();
    fs.writeFileSync(path.join(source, "save"), "entry state");
    const original = await manager.createBackup({ sourcePath: source, backupDir });
    fs.writeFileSync(path.join(source, "save"), "different data");
    const substitute = await manager.createBackup({ sourcePath: source, backupDir });
    fs.copyFileSync(substitute.archivePath, original.archivePath);
    const sidecar = original.archivePath.replace(/\.tar\.gz$/, ".manifest.json");
    fs.writeFileSync(sidecar, JSON.stringify({ ...substitute, archivePath: original.archivePath, backupId: original.backupId }));
    expect((await manager.verifyBackupIntegrity(original.archivePath)).valid).toBe(true);
    await expect(manager.restoreBackup({ backupIdOrPath: original.archivePath, expectedManifest: original, targetPath: target })).rejects.toThrow(/does not match.*snapshot/i);
    expect(fs.readFileSync(path.join(target, "save"), "utf8")).toBe("keep this");
    expect((await manager.verifySnapshot(original)).valid).toBe(false);
  });
  it("preserves nested empty directories and rejects a tampered structural manifest", async () => {
    const source = dir("source/empty/nested"); const base = path.join(root, "source"); fs.writeFileSync(path.join(base, "save"), "world");
    const manager = new SaveBackupManager(), backup = await manager.createBackup({ sourcePath: base, backupDir: dir("backups") });
    expect(backup.archiveFormat).toBe("tar-gzip-v3"); expect(backup.directoryPaths).toEqual(["empty", "empty/nested"]);
    const target = path.join(root, "restored"); await manager.restoreBackup({ backupIdOrPath: backup.archivePath, targetPath: target });
    expect(fs.statSync(path.join(target, "empty/nested")).isDirectory()).toBe(true);
    expect(fs.readFileSync(path.join(target, "save"), "utf8")).toBe("world");
    const manifest = backup.archivePath.replace(/\.tar\.gz$/, ".manifest.json");
    fs.writeFileSync(manifest, JSON.stringify({ ...backup, directoryPaths: [] }));
    expect((await manager.verifyBackupIntegrity(backup.archivePath)).valid).toBe(false);
    expect(fs.existsSync(source)).toBe(true);
  });
  it("pins unresolved backups and exposes exact dry-run cleanup for completed artifacts", async () => {
    const source = dir("source"); fs.writeFileSync(path.join(source, "save"), "world");
    const backups = dir("backups"), manager = new SaveBackupManager();
    const backup = await manager.createBackup({ sourcePath: source, backupDir: backups });
    pinRecovery("test", "pending", "pending", { backup: { archivePath: backup.archivePath } }, "owner");
    expect((await manager.applyRetentionPolicy(backups, undefined, 0)).deletedCount).toBe(0);
    expect(() => releaseRecoveryAction("pending")).toThrow(/completed/);
    pinRecovery("test", "pending", "rolled_back", { backup: { archivePath: backup.archivePath } }, "owner");
    expect((await manager.applyRetentionPolicy(backups, undefined, 0)).deletedCount).toBe(1);
    const artifact = dir("old.previous-fixture"); fs.writeFileSync(path.join(artifact, "data"), "12345"); registerRecoveryArtifact(artifact, "previous");
    const preview = await pruneRecoveryArtifacts(root, { olderThanDays: 0 });
    expect(preview.plannedBytes).toBe(5); expect(fs.existsSync(artifact)).toBe(true);
    expect((await pruneRecoveryArtifacts(root, { olderThanDays: 0, execute: true })).artifacts[0].removed).toBe(true);
    expect(fs.existsSync(artifact)).toBe(false); expect(fs.existsSync(source)).toBe(true);
  });
  it("fails disk-capacity preflight before writing an archive", async () => {
    const source = dir("source"); fs.writeFileSync(path.join(source, "save"), "world");
    const backups = dir("backups"); vi.spyOn(fs, "statfsSync").mockReturnValue({ bavail: 0, bsize: 4096 } as ReturnType<typeof fs.statfsSync>);
    expect(() => assertDiskCapacity(backups, 1)).toThrow(/space/);
    await expect(new SaveBackupManager().createBackup({ sourcePath: source, backupDir: backups })).rejects.toThrow(/space/);
    expect(fs.readdirSync(backups)).toEqual([]); expect(fs.readFileSync(path.join(source, "save"), "utf8")).toBe("world");
  });
  it("validates shared profile path/probe requirements without lifecycle calls", () => {
    const source = dir("source"), mods = dir("mods"), save = dir("save"), backups = dir("backups");
    const profile = { profileName: "test", displayName: "Test", gameFamily: "generic-amp" as const, enabled: true, purpose: "staging" as const, transport: "local" as const, amp: { apiUrl: "http://fixture.invalid", instanceId: "test" }, paths: { localStagingMods: source, remoteMods: mods, remoteSavePath: save, localBackupDir: backups }, healthProbe: { host: "localhost", port: 25565, protocol: "tcp" as const } };
    expect(profilePreflight(profile, { requireSave: true, requireProbe: true }).every(check => check.ok)).toBe(true);
    expect(profilePreflight({ ...profile, paths: { ...profile.paths, localBackupDir: path.join(save, "backups") } }).some(check => !check.ok)).toBe(true);
    expect(profilePreflight({ ...profile, healthProbe: { ...profile.healthProbe, port: 0 } }).some(check => !check.ok)).toBe(true);
    expect(profilePreflight(profile, { apiUrl: "https://wrong.invalid" }).some(check => !check.ok)).toBe(true);
  });
  it("reads a bounded log tail and rejects oversized full-file reads", async () => {
    const file = path.join(root, "log"); fs.writeFileSync(file, "older line\nrecent line\n");
    expect(await readBoundedText(file, true, 14)).toBe("recent line\n");
    await expect(readBoundedText(file, false, 10)).rejects.toThrow(/limit/);
  });
});
