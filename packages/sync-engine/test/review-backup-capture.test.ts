import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { gzipSync } from "node:zlib";
import * as tar from "tar";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SaveBackupManager } from "../src/index.js";

describe("review #4: a failed capture is never published as a backup", () => {
  let root: string; let world: string; let backups: string; let manager: SaveBackupManager;
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "amp-capture-"));
    world = path.join(root, "world"); backups = path.join(root, "backups");
    fs.mkdirSync(path.join(world, "region"), { recursive: true }); fs.mkdirSync(backups);
    fs.writeFileSync(path.join(world, "level.dat"), "LEVEL"); fs.writeFileSync(path.join(world, "region", "r.0.0.mca"), "AAAAAAAAAAAAAAAA");
    manager = new SaveBackupManager(backups);
  });
  afterEach(() => { vi.restoreAllMocks(); fs.rmSync(root, { recursive: true, force: true }); });
  /** A live server rewrites a region file in place after it was hashed and before it is archived. */
  const mutateDuringCapture = () => {
    const statfs = fs.statfsSync;
    vi.spyOn(fs, "statfsSync").mockImplementationOnce(((...args: Parameters<typeof fs.statfsSync>) => { fs.writeFileSync(path.join(world, "region", "r.0.0.mca"), "BBBBBBBBBBBBBBBB"); return statfs(...args); }) as typeof fs.statfsSync);
  };

  it("leaves no archive or manifest behind, keeps the good backup through retention, and allows a retry", async () => {
    await manager.createBackup({ sourcePath: world, backupDir: backups, backupId: "good", createdAt: new Date(Date.now() - 3600_000).toISOString() });
    mutateDuringCapture();
    await expect(manager.createBackup({ sourcePath: world, backupDir: backups, backupId: "live" })).rejects.toThrow(/changed during capture/);
    expect(fs.readdirSync(backups).sort()).toEqual(["good.manifest.json", "good.tar.gz"]);
    expect((await manager.listBackups()).map(backup => backup.backupId)).toEqual(["good"]);
    const retention = await manager.applyRetentionPolicy(backups, undefined, 1);
    expect(retention.deletedCount).toBe(0); expect(retention.keptBackups.map(backup => backup.backupId)).toEqual(["good"]);
    expect((await manager.verifyBackupIntegrity("good")).valid).toBe(true);
    const retried = await manager.createBackup({ sourcePath: world, backupDir: backups, backupId: "live" });
    expect((await manager.verifyBackupIntegrity(retried.archivePath)).valid).toBe(true);
    expect(fs.readdirSync(backups).sort()).toEqual(["good.manifest.json", "good.tar.gz", "live.manifest.json", "live.tar.gz"]);
  });

  it("withdraws the archive when the manifest cannot be published", async () => {
    const rename = fs.promises.rename;
    vi.spyOn(fs.promises, "rename").mockImplementation(async (from, to) => { if (String(to).endsWith(".manifest.json")) throw new Error("manifest publish failed"); return rename(from, to); });
    await expect(manager.createBackup({ sourcePath: world, backupDir: backups, backupId: "half" })).rejects.toThrow(/manifest publish failed/);
    expect(fs.readdirSync(backups)).toEqual([]);
  });

  it("backs up root entries whose names start with '@' under their own names", async () => {
    fs.writeFileSync(path.join(world, "@notes.txt"), "notes"); fs.mkdirSync(path.join(world, "@data")); fs.writeFileSync(path.join(world, "@data", "inner.bin"), "inner");
    const backup = await manager.createBackup({ sourcePath: world, backupDir: backups });
    const names: string[] = [];
    await tar.list({ file: backup.archivePath, onEntry: entry => { names.push(entry.path); } });
    expect(names.sort()).toEqual(["@data/", "@data/inner.bin", "@notes.txt", "level.dat", "region/", "region/r.0.0.mca"]);
    const restored = path.join(root, "restored"); await manager.restoreBackup({ backupIdOrPath: backup.archivePath, targetPath: restored });
    expect(fs.readFileSync(path.join(restored, "@notes.txt"), "utf8")).toBe("notes"); expect(fs.readFileSync(path.join(restored, "@data", "inner.bin"), "utf8")).toBe("inner");
  });

  it("reads a manifest that an editor saved with a UTF-8 byte-order mark", async () => {
    const backup = await manager.createBackup({ sourcePath: world, backupDir: backups, backupId: "bom" });
    const manifest = path.join(backups, "bom.manifest.json"); fs.writeFileSync(manifest, `﻿${fs.readFileSync(manifest, "utf8")}`);
    expect((await manager.verifyBackupIntegrity("bom")).valid).toBe(true);
    expect((await manager.listBackups()).map(item => item.backupId)).toEqual(["bom"]);
    const restored = path.join(root, "restored"); await manager.restoreBackup({ backupIdOrPath: backup.archivePath, targetPath: restored });
    expect(fs.readFileSync(path.join(restored, "level.dat"), "utf8")).toBe("LEVEL");
  });

  it.each(["legacy", "tar-gzip-v2"])("restores a %s archive with no directory inventory", async format => {
    const file = "region/r.0.0.mca";
    const bytes = fs.readFileSync(path.join(world, file));
    const hash = (data: Buffer) => createHash("sha256").update(data).digest("hex");
    const archive = path.join(backups, "prior.tar.gz");
    if (format === "legacy") {
      fs.writeFileSync(archive, gzipSync(JSON.stringify({
        format: "amp-save-bundle-v1",
        entries: [{ relativePath: file, contentBase64: bytes.toString("base64"), sha256: hash(bytes) }],
      })));
    } else {
      await tar.create({ cwd: world, file: archive, gzip: true }, [file]);
    }
    const compressed = fs.readFileSync(archive);
    fs.writeFileSync(path.join(backups, "prior.manifest.json"), JSON.stringify({
      backupId: "prior", archiveFormat: format === "legacy" ? undefined : format,
      archiveSha256: hash(compressed), compressedBytes: compressed.length, uncompressedBytes: bytes.length,
      totalFiles: 1, fileHashes: { [file]: hash(bytes) },
    }));
    const target = path.join(root, "restored");
    const result = await manager.restoreBackup({ backupIdOrPath: "prior", targetPath: target });
    expect(result.restoredFiles).toBe(1);
    expect(fs.readFileSync(path.join(target, file))).toEqual(bytes);
  });

  it("keeps a highly compressible, zero-filled region readable", async () => {
    const file = path.join("region", "r.1.1.mca");
    fs.writeFileSync(path.join(world, file), Buffer.alloc(8 * 1024 * 1024));
    const backup = await manager.createBackup({ sourcePath: world });
    const targetPath = path.join(root, "restored");
    await manager.restoreBackup({ backupIdOrPath: backup.archivePath, targetPath });
    expect(fs.statSync(path.join(targetPath, file)).size).toBe(8 * 1024 * 1024);
  });

  it("refuses an understated manifest before replacing the current world", async () => {
    const backup = await manager.createBackup({ sourcePath: world, backupId: "small" });
    fs.writeFileSync(path.join(backups, "small.manifest.json"), JSON.stringify({ ...backup, uncompressedBytes: 1 }));
    const targetPath = path.join(root, "restored");
    fs.mkdirSync(targetPath);
    fs.writeFileSync(path.join(targetPath, "keep"), "current");
    await expect(manager.restoreBackup({ backupIdOrPath: "small", targetPath })).rejects.toThrow(/size does not match/);
    expect(fs.readFileSync(path.join(targetPath, "keep"), "utf8")).toBe("current");
  });
});
