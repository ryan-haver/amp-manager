import fs from "node:fs";
import { createHash } from "node:crypto";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import { gzipSync } from "node:zlib";
import * as tar from "tar";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SaveBackupManifest } from "@amp-manager/types";
import { SaveBackupManager, archivePlatform } from "../src/save-manager.js";
import { acquireOperationLock, canonicalLocalPath } from "../src/safety.js";

let root: string, world: string, backups: string, target: string, sidecar: string;
let manager: SaveBackupManager;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "amp-backup-check-"));
  vi.stubEnv("AMP_STATE_DIR", path.join(root, "state"));
  world = path.join(root, "world");
  backups = path.join(root, "backups");
  target = path.join(root, "restore");
  sidecar = path.join(backups, "test.manifest.json");
  fs.mkdirSync(world);
  manager = new SaveBackupManager({ defaultBackupDir: backups });
});

afterEach(() => {
  vi.restoreAllMocks();
  syncBuiltinESMExports();
  vi.unstubAllEnvs();
  fs.rmSync(root, { recursive: true, force: true });
});

const hash = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const write = (data: unknown) => fs.writeFileSync(sidecar, JSON.stringify(data));
async function capture() {
  fs.writeFileSync(path.join(world, "level.dat"), "world");
  fs.mkdirSync(path.join(world, "empty"));
  return manager.createBackup({ sourcePath: world, backupId: "test" });
}
function createLegacy(payload: unknown) {
  fs.mkdirSync(backups, { recursive: true });
  const archivePath = path.join(backups, "test.tar.gz");
  const compressed = gzipSync(JSON.stringify(payload));
  fs.writeFileSync(archivePath, compressed);
  const data: SaveBackupManifest = {
    gameFamily: "minecraft", worldOrSaveName: "world", sourcePath: world,
    createdAt: "2026-01-01T00:00:00Z", description: "legacy",
    backupId: "test", archivePath, archiveSha256: hash(compressed), compressedBytes: compressed.length,
    totalFiles: 1, uncompressedBytes: 5, fileHashes: { "level.dat": hash(Buffer.from("world")) },
  };
  write(data);
  return data;
}
const legacy = () => createLegacy({
  format: "amp-save-bundle-v1", entries: [{ relativePath: "level.dat", contentBase64: Buffer.from("world").toString("base64") }],
});

describe("capture inputs", () => {
  it.each([
    ["players.db", "source-zomboid"], ["Level.sav", "steam-ue"], ["TheIsland.ark", "steam-ue"],
    ["name.fwl", "bepinex"], ["name.db", "bepinex"], ["notes", "generic-amp"],
  ])("recognizes the save marker %s", (name, family) => {
    expect(manager.detectGameFamilyFromSave(target)).toBe("generic-amp");
    fs.writeFileSync(path.join(world, name), "");
    expect(manager.detectGameFamilyFromSave(world)).toBe(family);
  });

  it("picks a safe default directory and name and excludes only the requested paths", async () => {
    fs.writeFileSync(path.join(world, "level.dat"), "world");
    fs.writeFileSync(path.join(world, "skip"), "cache");
    const backup = await new SaveBackupManager().createBackup({
      sourcePath: world, worldOrSaveName: "!!", excludePatterns: [/^skip$/],
    });
    expect(backup.backupId).toMatch(/^minecraft-save-/);
    expect(path.dirname(backup.archivePath)).toBe(backups);
    expect(Object.keys(backup.fileHashes)).toEqual(["level.dat"]);
  });

  it("validates source placement, resource limits, IDs, and name collisions", async () => {
    expect(() => new SaveBackupManager({ maxBytes: NaN })).toThrow("limits");
    await expect(manager.createBackup({ sourcePath: world, backupDir: path.join(world, "inner") })).rejects.toThrow("outside");
    await expect(manager.createBackup({ sourcePath: world, backupId: ".." })).rejects.toThrow("Invalid backup ID");
    const item = await capture();
    await expect(manager.createBackup({ sourcePath: world, backupId: "test" })).rejects.toThrow("already exists");
    expect((await manager.verifySnapshot(item)).valid).toBe(true);
    await expect(new SaveBackupManager({ maxBytes: 3 }).createBackup({ sourcePath: world })).rejects.toThrow("resource limit");
    fs.unlinkSync(path.join(world, "level.dat"));
    await expect(new SaveBackupManager({ maxFiles: 0 }).createBackup({ sourcePath: world })).rejects.toThrow("entry limit");
  });

  it.each(["link", "unsupported"])("rejects a %s found while walking a source", async kind => {
    fs.writeFileSync(path.join(world, "child"), "a");
    const lstat = fs.promises.lstat;
    vi.spyOn(fs.promises, "lstat").mockImplementation((async (file: string) => path.basename(file) === "child"
      ? { isSymbolicLink: () => kind === "link", isDirectory: () => false, isFile: () => false }
      : lstat(file)) as never);
    await expect(manager.createBackup({ sourcePath: world })).rejects.toThrow(/symbolic link|Unsupported backup source/);
  });

  it("uses tar path conventions for each host", () => {
    expect(archivePlatform("win32")).toBe("win32");
    expect(archivePlatform("linux")).toBe("posix");
    expect(archivePlatform("darwin")).toBe("posix");
  });
});

describe("archive and journal agreement", () => {
  it("resolves file, archive, sidecar and ID consistently", async () => {
    const backup = await capture();
    const bare = path.join(backups, "test");
    fs.writeFileSync(bare, "unrelated");
    for (const identifier of [bare, backup.archivePath, sidecar, "test"]) {
      expect(await manager.verifyBackupIntegrity(identifier)).toMatchObject({
        valid: true, archivePath: backup.archivePath, manifestPath: sidecar, verifiedFiles: 1,
      });
    }
    await expect(new SaveBackupManager().verifyBackupIntegrity("unresolved-id")).rejects.toThrow("without a backupDir");
    await expect(manager.verifyBackupIntegrity("../absent")).rejects.toThrow("Invalid backup ID");
    expect(await new SaveBackupManager().listBackups()).toEqual([]);
  });

  it("compares every piece of snapshot identity before installing a replacement", async () => {
    const backup = await capture();
    expect(await manager.verifySnapshot(backup)).toMatchObject({ valid: true, verifiedFiles: 1 });
    for (const changed of [
      { archiveSha256: "a".repeat(64) }, { directoryPaths: "empty" }, { directoryPaths: [] },
      { directoryPaths: ["other"] }, { fileHashes: null }, { fileHashes: [] }, { fileHashes: {} },
      { fileHashes: { other: backup.fileHashes["level.dat"] } }, { fileHashes: { "level.dat": "b".repeat(64) } },
    ]) {
      const expected = { ...backup, ...changed } as SaveBackupManifest;
      expect(await manager.verifySnapshot(expected)).toMatchObject({
        valid: false, errors: ["Backup does not match the recorded snapshot"],
      });
    }
    await expect(manager.restoreBackup({
      backupIdOrPath: "test", targetPath: target, expectedManifest: { ...backup, directoryPaths: ["elsewhere"] },
    })).rejects.toThrow("recorded snapshot");
    expect(fs.existsSync(target)).toBe(false);
    fs.appendFileSync(backup.archivePath, "damaged");
    expect((await manager.verifySnapshot(backup)).errors).toContain("Archive SHA256 mismatch");
  });

  it("supports legacy snapshots without directory inventories", async () => {
    const backup = legacy();
    expect((await manager.verifySnapshot(backup)).valid).toBe(true);
    expect(await manager.restoreBackup("test", target)).toMatchObject({ success: true, restoredFiles: 1 });
    expect(fs.readFileSync(path.join(target, "level.dat"), "utf8")).toBe("world");
  });

  it("rejects malformed metadata and inventories before returning a verified backup", async () => {
    const backup = await capture();
    const checksum = backup.fileHashes["level.dat"];
    const failures: [Record<string, unknown>, string][] = [
      [{ fileHashes: [] }, "Invalid backup manifest"],
      [{ archiveFormat: "other" }, "Unsupported backup format"],
      [{ sourceKind: "other" }, "Invalid backup source kind"],
      [{ sourceKind: "file", fileHashes: {} }, "exactly one file"],
      [{ totalFiles: 2 }, "size/count"],
      [{ uncompressedBytes: -1 }, "size/count"],
      [{ directoryPaths: undefined }, "directory inventory"],
      [{ directoryPaths: ["LEVEL.DAT"] }, "Duplicate manifest path"],
      [{ sourceKind: "file" }, "cannot contain directories"],
      [{ fileHashes: { "level.dat": [checksum] } }, "Invalid file checksum"],
      [{ fileHashes: { "level.dat": "wrong" } }, "Invalid file checksum"],
      [{ fileHashes: { "level.dat": "a".repeat(64) } }, "File hash mismatch"],
      [{ fileHashes: { other: checksum } }, "Unexpected archive file"],
      [{ fileHashes: { ...backup.fileHashes, other: checksum }, totalFiles: 2 }, "Missing files"],
      [{ directoryPaths: [] }, "Unexpected or duplicate archive directory"],
      [{ directoryPaths: ["empty", "missing"] }, "Missing directories"],
      [{ uncompressedBytes: 6 }, "Archive size does not match manifest"],
      [{ compressedBytes: backup.compressedBytes + 1 }, "Compressed archive size"],
    ];
    for (const [change, error] of failures) {
      write({ ...backup, ...change });
      const result = await manager.verifyBackupIntegrity("test");
      expect(result.valid, error).toBe(false);
      expect(result.errors.join(" ")).toContain(error);
    }
  });

  it("applies bounds before allocation and while consuming the actual archive", async () => {
    await capture();
    const limited = (maxFiles: number, maxBytes = 10) =>
      new SaveBackupManager({ defaultBackupDir: backups, maxFiles, maxBytes }).verifyBackupIntegrity("test");
    expect((await limited(1)).errors).toContain("Backup entry limit exceeded");
    expect((await limited(0, 0)).errors).toContain("Archive resource limit exceeded");
    vi.spyOn(fs.promises, "stat").mockResolvedValueOnce({ size: 129 * 1024 ** 2 } as never);
    expect((await limited(2)).errors).toContain("Manifest resource limit exceeded");
    vi.spyOn(fs.promises, "stat").mockRejectedValueOnce("storage unavailable");
    expect((await limited(2)).errors).toContain("storage unavailable");
    const data = legacy();
    write({ ...data, uncompressedBytes: 4 });
    expect((await limited(1, 4)).errors).toContain("Backup resource limit exceeded");
  });

  it("limits legacy imports and rejects unsupported bundles", async () => {
    createLegacy({ format: "other", entries: [] });
    expect((await manager.verifyBackupIntegrity("test")).errors).toContain("Invalid legacy backup format");
    const original = fs.promises.stat;
    const data = legacy();
    vi.spyOn(fs.promises, "stat").mockImplementation((async (file: string) =>
      file === data.archivePath ? { size: 65 * 1024 ** 2 } : original(file)) as never);
    expect((await manager.verifyBackupIntegrity("test")).errors.join("")).toContain("64 MiB");
  });

  it("counts root markers against the tar entry budget", async () => {
    const data = await manager.createBackup({ sourcePath: world, backupId: "test" });
    const header = new tar.Header({ path: "./", type: "Directory", mode: 0o700, size: 0 });
    header.encode();
    const blob = gzipSync(Buffer.concat([header.block!, header.block!, header.block!, Buffer.alloc(1024)]));
    fs.writeFileSync(data.archivePath, blob);
    write({ ...data, compressedBytes: blob.length, archiveSha256: hash(blob) });
    const limited = new SaveBackupManager({ maxFiles: 1 });
    expect((await limited.verifyBackupIntegrity(sidecar)).errors.join(" ")).toContain("Archive entry limit exceeded");
  });
});

describe("restore failure boundaries", () => {
  it("requires a destination and a verified, clean installation", async () => {
    await expect(manager.restoreBackup("test")).rejects.toThrow("targetPath is required");
    await expect(manager.restoreBackup("test", target, { verifyFirst: false })).rejects.toThrow("cannot be disabled");
    await expect(manager.restoreBackup("test", target, { cleanTarget: false })).rejects.toThrow("Merge restore");
  });

  it("releases the destination if scratch space is unavailable", async () => {
    await capture();
    vi.spyOn(fs.promises, "mkdtemp").mockRejectedValueOnce(new Error("full"));
    await expect(manager.restoreBackup("test", target)).rejects.toThrow("full");
    acquireOperationLock(target)();
    expect(fs.existsSync(target)).toBe(false);
  });

  it("checks the extracted bytes before moving the original tree", async () => {
    await capture();
    fs.mkdirSync(target);
    fs.writeFileSync(path.join(target, "keep"), "old");
    const read = fs.createReadStream;
    vi.spyOn(fs, "createReadStream").mockImplementation((file, options) => {
      if (String(file).endsWith(path.join("content", "level.dat"))) fs.writeFileSync(file, "corrupt");
      return read(file, options);
    });
    syncBuiltinESMExports();
    await expect(manager.restoreBackup("test", target)).rejects.toThrow("Extracted file checksum mismatch");
    expect(fs.readdirSync(target)).toEqual(["keep"]);
  });

  it("retains a cleanup record and releases both leases if scratch deletion fails", async () => {
    const backup = await capture();
    const rm = fs.promises.rm;
    vi.spyOn(fs.promises, "rm").mockImplementation(async (file, opts) => {
      if (path.basename(String(file)).startsWith(".amp-restore-")) throw new Error("busy");
      return rm(file, opts);
    });
    await expect(manager.restoreBackup("test", target)).rejects.toThrow("busy");
    expect(fs.readFileSync(path.join(target, "level.dat"), "utf8")).toBe("world");
    expect(fs.readdirSync(path.join(root, "state", "recovery-artifacts"))).toHaveLength(1);
    acquireOperationLock(target)();
    acquireOperationLock(backup.archivePath)();
  });
});

describe("retention rechecks", () => {
  const removeAll = () => manager.applyRetentionPolicy("", undefined, 0);

  it("requires a selected backup directory and ignores an absent inventory", async () => {
    await expect(new SaveBackupManager().applyRetentionPolicy("", undefined, 0)).rejects.toThrow("directory is required");
    expect(await removeAll()).toMatchObject({ keptCount: 0, deletedCount: 0, rejectedBackups: [] });
  });

  it("does not count malformed entries against healthy backups", async () => {
    const data = await capture();
    for (const change of [
      { backupId: "unrelated" }, { createdAt: 1 }, { createdAt: "never" },
      { compressedBytes: 0 }, { archiveSha256: [data.archiveSha256] }, { archiveSha256: "x" },
    ]) {
      write({ ...data, ...change });
      const result = await removeAll();
      expect(result.rejectedBackups).toHaveLength(1);
      expect(result.deletedCount).toBe(0);
      expect(fs.existsSync(data.archivePath)).toBe(true);
    }
    fs.renameSync(sidecar, path.join(backups, "wrong name.manifest.json"));
    fs.mkdirSync(sidecar);
    expect((await removeAll()).rejectedBackups.map(item => item.reason).sort()).toEqual([
      "Invalid backup ID", "Invalid backup file or manifest size",
    ]);
  });

  it.each(["manifest", "archive", "pin", "first read", "second read"])("preserves a backup on a change to %s", async change => {
    const data = await capture();
    let count = 0;
    const read = fs.promises.readFile;
    vi.spyOn(fs.promises, "readFile").mockImplementation((async (file: string, options: "utf8") => {
      if (file === sidecar) {
        ++count;
        if (change === "first read" || (count === 2 && change === "second read")) throw "read failure";
        if (count === 1 && change === "archive") fs.utimesSync(data.archivePath, 1, 1);
        if (count === 2 && change === "manifest") write({ ...data, description: "changed" });
        if (count === 2 && change === "pin") {
          fs.writeFileSync(path.join(root, "state", "recovery-pins", "fixture.json"), JSON.stringify({
            namespace: "test", owner: "test", actionId: "test", status: "pending", paths: [canonicalLocalPath(data.archivePath)],
          }));
        }
      }
      return read(file, options);
    }) as never);
    const result = await removeAll();
    expect(result.deletedCount).toBe(0);
    expect(result.keptCount).toBe(change === "first read" ? 0 : 1);
    expect(result.rejectedBackups[0].reason).toMatch(/changed|pinned|read failure/);
    expect(fs.existsSync(data.archivePath)).toBe(true);
  });

  it("reports the actual bytes removed if a sidecar cannot be deleted", async () => {
    const data = await capture();
    const unlink = fs.promises.unlink;
    vi.spyOn(fs.promises, "unlink").mockImplementation(async file => {
      if (file === sidecar) throw new Error("busy");
      return unlink(file);
    });
    expect(await removeAll()).toMatchObject({
      deletedCount: 1, keptCount: 0, freedBytes: data.compressedBytes,
      rejectedBackups: [{ manifestPath: sidecar, reason: "busy" }],
    });
    expect(fs.existsSync(data.archivePath)).toBe(false);
    expect(fs.existsSync(sidecar)).toBe(true);
    acquireOperationLock(data.archivePath)();
  });
});
