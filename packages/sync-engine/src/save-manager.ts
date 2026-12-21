import { assertDiskCapacity, recoveryIsPinned, acquireRecoveryPinsLock, registerRecoveryArtifact, unregisterRecoveryArtifact } from "./recovery-storage.js";
import { withOperationContext } from "./operation-coordinator.js";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import * as zlib from "node:zlib";
import * as tar from "tar";
import { pipeline } from "node:stream/promises";
import { computeFileSha256 } from "./delta-sync.js";
import { safeRelativePath, assertSafeTarget, assertDisjointLocalPaths, atomicWriteFile, acquireOperationLock, replaceDirectory } from "./safety.js";
import { stripBom } from "./bounded-text.js";
import type { GameFamilyId, SaveBackupManifest } from "@amp-manager/types";
import { isExcludedPath, normalizeRelativePath } from "./delta-sync.js";

// Large zero-filled region files can exceed tar's default 1000:1 gzip ratio.
// Verification and extraction must agree. The absolute entry/byte limits still apply.
const TAR_READ_OPTIONS = { strict: true, maxDecompressionRatio: 1100 } as const;

/** Direct tar.Pack instances need the path convention even for absolute working directories. */
export function archivePlatform(host: NodeJS.Platform): "win32" | "posix" {
  return host === "win32" ? "win32" : "posix";
}

export interface CreateBackupOptions {
  sourcePath: string;
  backupDir?: string;
  gameFamily?: GameFamilyId;
  worldOrSaveName?: string;
  description?: string;
  backupId?: string;
  createdAt?: string;
  excludePatterns?: RegExp[];
}

export interface RestoreBackupOptions {
  backupIdOrPath: string;
  targetPath: string;
  /** Check the verified private copy against the entry captured in a recovery journal before installing it. */
  expectedManifest?: SaveBackupManifest;
  backupDir?: string;
  verifyFirst?: boolean;
  cleanTarget?: boolean;
  /** Internal: caller owns the target operation lock. */
  lockHeld?: boolean;
  /** Only for disposable trials already protected by a verified entry snapshot. */
  discardReplacedTarget?: boolean;
}

/** A valid archive and matching sidecar are insufficient when a journal names a specific snapshot. */
function matchesSnapshot(actual: SaveBackupManifest, expected: SaveBackupManifest): boolean {
  const fields = ["backupId", "archivePath", "archiveSha256", "archiveFormat", "gameFamily", "sourceKind",
    "sourcePath", "createdAt", "totalFiles", "compressedBytes", "uncompressedBytes"] as const;
  if (fields.some(key => actual[key] !== expected[key])) return false;
  const directories = actual.directoryPaths ?? [], recorded = expected.directoryPaths ?? [];
  if (!Array.isArray(recorded) || directories.length !== recorded.length || directories.some((name, i) => recorded[i] !== name)) return false;
  return !!expected.fileHashes && !Array.isArray(expected.fileHashes) && Object.keys(expected.fileHashes).length === actual.totalFiles
    && Object.entries(actual.fileHashes).every(([name, hash]) => Object.hasOwn(expected.fileHashes, name) && expected.fileHashes[name] === hash);
}

export interface RestoreBackupResult {
  success: boolean;
  backupId: string;
  targetPath: string;
  restoredFiles: number;
  manifest: SaveBackupManifest;
  /** Retained copy of the data the restore replaced. Journal it under `previousPath` to pin it against cleanup. */
  previousPath?: string;
}

export interface BackupIntegrityReport {
  valid: boolean;
  backupId: string;
  archivePath: string;
  manifestPath: string;
  manifest?: SaveBackupManifest;
  verifiedFiles: number;
  errors: string[];
}

/** A target containing the backup would move the archive during replacement.
 * Check the same paths before offering a preview and again at install time. */
export function assertRestoreTarget(targetPath: string, source: Pick<BackupIntegrityReport, "archivePath" | "manifestPath">): string {
  const target = assertSafeTarget(targetPath);
  assertDisjointLocalPaths(target, source.archivePath);
  assertDisjointLocalPaths(target, source.manifestPath);
  return target;
}

export interface RetentionPolicyResult {
  deletedBackups: SaveBackupManifest[];
  keptBackups: SaveBackupManifest[];
  deletedCount: number;
  keptCount: number;
  freedBytes: number;
  rejectedBackups: Array<{ manifestPath: string; reason: string }>;
  plannedDeletions: Array<{ manifestPath: string; archivePath: string; bytes: number }>;
}

interface ArchiveBundleEntry {
  relativePath: string;
  sizeBytes: number;
  sha256: string;
  mode: number;
  mtimeMs: number;
  contentBase64: string;
}

interface ArchiveBundlePayload {
  format: "amp-save-bundle-v1";
  backupId: string;
  gameFamily: GameFamilyId;
  worldOrSaveName: string;
  createdAt: string;
  entries: ArchiveBundleEntry[];
}

/**
 * Universal game save/world backup and restore engine for all AMP game families.
 */
export class SaveBackupManager {
  private readonly defaultBackupDir?: string;
  private readonly maxFiles: number;
  private readonly maxBytes: number;
  private readonly legacyLimit = 64 * 1024 * 1024;

  constructor(options?: string | { defaultBackupDir?: string; maxFiles?: number; maxBytes?: number }) {
    this.maxFiles = typeof options === "object" ? options.maxFiles ?? 1_000_000 : 1_000_000;
    this.maxBytes = typeof options === "object" ? options.maxBytes ?? 100 * 1024 ** 3 : 100 * 1024 ** 3;
    if (![this.maxFiles, this.maxBytes].every(limit => Number.isSafeInteger(limit) && limit >= 0)) {
      throw new Error("Backup limits must be nonnegative safe integers");
    }
    if (typeof options === "string") {
      this.defaultBackupDir = options;
    } else if (options?.defaultBackupDir) {
      this.defaultBackupDir = options.defaultBackupDir;
    }
  }

  /**
   * Auto-detects the `GameFamilyId` from a save/world directory structure.
   */
  public detectGameFamilyFromSave(sourcePath: string): GameFamilyId {
    if (!fs.existsSync(sourcePath)) {
      return "generic-amp";
    }

    try {
      const stat = fs.statSync(sourcePath);
      if (!stat.isDirectory()) {
        return "generic-amp";
      }

      const entries = fs.readdirSync(sourcePath);
      const lowerSet = new Set(entries.map((e) => e.toLowerCase()));

      // 7 Days to Die worlds contain a `Region` directory alongside `main.ttw`; detect it before Minecraft.
      if (
        lowerSet.has("main.ttw") ||
        lowerSet.has("bepinex") ||
        entries.some((e) => e.toLowerCase().endsWith(".save.gz"))
      ) {
        return "bepinex";
      }
      if (lowerSet.has("level.dat") || lowerSet.has("region") || lowerSet.has("session.lock")) {
        return "minecraft";
      }
      // Rust server identity directories contain both `.sav` and `.map`; detect before Steam/UE `.sav`.
      if (
        lowerSet.has("map_t.bin") ||
        lowerSet.has("map_ver.bin") ||
        lowerSet.has("players.db") ||
        (entries.some((e) => e.toLowerCase().endsWith(".sav")) && entries.some((e) => e.toLowerCase().endsWith(".map")))
      ) {
        return "source-zomboid";
      }
      if (
        lowerSet.has("level.sav") ||
        lowerSet.has("levelmeta.sav") ||
        lowerSet.has("game.db") ||
        entries.some(name => /\.(?:sav|arks?)$/i.test(name))
      ) {
        return "steam-ue";
      }
      if (
        entries.some((e) => e.toLowerCase().endsWith(".fwl")) ||
        entries.some((e) => e.toLowerCase().endsWith(".db"))
      ) {
        return "bepinex";
      }
    } catch {
      // Fallback to generic-amp
    }

    return "generic-amp";
  }

  private generateBackupId(gameFamily: GameFamilyId, worldOrSaveName: string): string {
    const safeName =
      worldOrSaveName
        .replace(/[^a-zA-Z0-9_-]/g, "-")
        .replace(/-+/g, "-")
        .replace(/^-|-$/g, "")
        .toLowerCase() || "save";
    const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
    const randomSuffix = crypto.randomBytes(3).toString("hex");
    return `${gameFamily}-${safeName}-${timestamp}-${randomSuffix}`;
  }

  /**
   * Creates a compressed `.tar.gz` save archive and `.manifest.json` sidecar with per-file SHA256 hashes.
   */
  public async createBackup(opts: CreateBackupOptions): Promise<SaveBackupManifest> {
    return withOperationContext(async () => { const release = acquireOperationLock(opts.sourcePath); try { return await this.captureBackup(opts); } finally { release(); } });
  }
  private async captureBackup(opts: CreateBackupOptions): Promise<SaveBackupManifest> {
    const sourcePath = assertSafeTarget(opts.sourcePath);
    const sourceStat = await fs.promises.lstat(sourcePath);
    const backupDir = assertSafeTarget(opts.backupDir ?? this.defaultBackupDir ?? path.join(path.dirname(sourcePath), "backups"));
    const relativeBackup = path.relative(sourcePath, backupDir);
    if (!relativeBackup || (!relativeBackup.startsWith(".." + path.sep) && relativeBackup !== ".." && !path.isAbsolute(relativeBackup))) {
      throw new Error("Backup directory must be outside the save directory");
    }
    await fs.promises.mkdir(backupDir, { recursive: true });
    const gameFamily = opts.gameFamily ?? this.detectGameFamilyFromSave(sourcePath);
    const worldOrSaveName = opts.worldOrSaveName ?? path.basename(sourcePath);
    const backupId = opts.backupId ?? this.generateBackupId(gameFamily, worldOrSaveName);
    if (!/^[a-zA-Z0-9_.-]+$/.test(backupId) || backupId === "." || backupId === "..") throw new Error("Invalid backup ID");
    const cwd = sourceStat.isFile() ? path.dirname(sourcePath) : sourcePath;
    const fileHashes: Record<string, string> = Object.create(null);
    let uncompressedBytes = 0;
    let fileCount = 0;
    const directoryPaths: string[] = [];
    const scan = async (file: string): Promise<void> => {
      const stat = await fs.promises.lstat(file);
      if (stat.isSymbolicLink()) throw new Error(`Backup source contains a symbolic link: ${file}`);
      const relative = path.relative(cwd, file).split(path.sep).join("/");
      if (relative && isExcludedPath(relative, opts.excludePatterns)) return;
      if (stat.isDirectory()) {
        if (relative) { directoryPaths.push(safeRelativePath(relative)); if (directoryPaths.length + fileCount > this.maxFiles) throw new Error("Backup entry limit exceeded"); }
        for (const name of await fs.promises.readdir(file)) await scan(path.join(file, name));
      } else if (stat.isFile()) {
        safeRelativePath(relative);
        uncompressedBytes += stat.size;
        if (++fileCount + directoryPaths.length > this.maxFiles || uncompressedBytes > this.maxBytes) throw new Error("Backup resource limit exceeded");
        fileHashes[relative] = await computeFileSha256(file);
      } else throw new Error(`Unsupported backup source type: ${file}`);
    };
    await scan(sourcePath);
    assertDiskCapacity(backupDir, uncompressedBytes + (fileCount + directoryPaths.length) * 2048);
    const archivePath = path.join(backupDir, `${backupId}.tar.gz`);
    const manifestPath = path.join(backupDir, `${backupId}.manifest.json`);
    const release = acquireOperationLock(archivePath);
    // Capture is staged in a private subdirectory and only published once verified, so a failed
    // capture never leaves an archive/manifest that retention or a restore could mistake for a backup.
    const staging = path.join(backupDir, `.amp-capture-${crypto.randomUUID()}`);
    const stagedArchive = path.join(staging, `${backupId}.tar.gz`);
    const stagedManifest = path.join(staging, `${backupId}.manifest.json`);
    try {
      if (fs.existsSync(archivePath) || fs.existsSync(manifestPath)) throw new Error(`Backup already exists: ${backupId}`);
      await fs.promises.mkdir(staging);
      const files = [...directoryPaths.sort(), ...Object.keys(fileHashes)];
      // Pack directly: tar.c() would read a root entry named "@x" as an archive to splice in.
      const pack = new tar.Pack({
        cwd, fs: fs.promises, platform: archivePlatform(process.platform),
        codecs: tar.zlibCodecs(), gzip: true, portable: true, noDirRecurse: true, strict: true,
      });
      for (const file of files.length ? files : ["."]) pack.add(file);
      pack.end();
      await pipeline(pack, fs.createWriteStream(stagedArchive, { flags: "wx", mode: 0o600 }));
      const handle = await fs.promises.open(stagedArchive, "r+");
      try { await handle.sync(); } finally { await handle.close(); }
      const manifest: SaveBackupManifest = {
        backupId, gameFamily, worldOrSaveName, sourcePath, archivePath,
        archiveFormat: "tar-gzip-v3", directoryPaths, sourceKind: sourceStat.isFile() ? "file" : "directory",
        createdAt: opts.createdAt ?? new Date().toISOString(),
        description: opts.description ?? `Backup of ${worldOrSaveName}`,
        totalFiles: Object.keys(fileHashes).length, uncompressedBytes,
        compressedBytes: (await fs.promises.stat(stagedArchive)).size,
        fileHashes, archiveSha256: await computeFileSha256(stagedArchive),
      };
      atomicWriteFile(stagedManifest, JSON.stringify(manifest, null, 2));
      const verified = await this.verifyBackupIntegrity(stagedArchive);
      if (!verified.valid) throw new Error(`Backup changed during capture: ${verified.errors.join("; ")}`);
      // Manifest last: listing and retention key on the manifest, so a half-published backup is never visible.
      await fs.promises.rename(stagedArchive, archivePath);
      try { await fs.promises.rename(stagedManifest, manifestPath); }
      catch (error) { await fs.promises.rm(archivePath, { force: true }); throw error; }
      return manifest;
    } finally {
      try { await fs.promises.rm(staging, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }); } finally { release(); }
    }
  }

  private resolveManifestAndArchivePaths(
    backupIdOrPath: string,
    backupDir?: string
  ): { manifestPath: string; archivePath: string; backupId: string } {
    const resolvedDir = backupDir ?? this.defaultBackupDir;

    if (backupIdOrPath.endsWith(".manifest.json")) {
      const manifestPath = path.resolve(backupIdOrPath);
      const base = path.basename(manifestPath, ".manifest.json");
      const archivePath = path.join(path.dirname(manifestPath), `${base}.tar.gz`);
      return { manifestPath, archivePath, backupId: base };
    }

    if (backupIdOrPath.endsWith(".tar.gz")) {
      const archivePath = path.resolve(backupIdOrPath);
      const base = path.basename(archivePath, ".tar.gz");
      const manifestPath = path.join(path.dirname(archivePath), `${base}.manifest.json`);
      return { manifestPath, archivePath, backupId: base };
    }

    if (fs.existsSync(backupIdOrPath) && fs.statSync(backupIdOrPath).isFile()) {
      const full = path.resolve(backupIdOrPath);
      const dir = path.dirname(full);
      const base = path.basename(full).replace(/\.(tar\.gz|manifest\.json)$/, "");
      return {
        manifestPath: path.join(dir, `${base}.manifest.json`),
        archivePath: path.join(dir, `${base}.tar.gz`),
        backupId: base,
      };
    }

    if (!resolvedDir) {
      throw new Error(
        `Cannot resolve backup ID "${backupIdOrPath}" without a backupDir or full file path`
      );
    }

    if (!/^[a-zA-Z0-9_.-]+$/.test(backupIdOrPath) || backupIdOrPath === "." || backupIdOrPath === "..") throw new Error("Invalid backup ID");
    const dir = path.resolve(resolvedDir);
    return {
      manifestPath: path.join(dir, `${backupIdOrPath}.manifest.json`),
      archivePath: path.join(dir, `${backupIdOrPath}.tar.gz`),
      backupId: backupIdOrPath,
    };
  }

  /**
   * Verifies the cryptographic SHA256 integrity of both the archive container and every embedded save file.
   */
  private validateManifest(manifest: SaveBackupManifest): void {
    if (!manifest || typeof manifest.backupId !== "string" || !manifest.fileHashes || typeof manifest.fileHashes !== "object" || Array.isArray(manifest.fileHashes)) throw new Error("Invalid backup manifest");
    if (manifest.archiveFormat !== undefined && manifest.archiveFormat !== "tar-gzip-v2" && manifest.archiveFormat !== "tar-gzip-v3") throw new Error("Unsupported backup format");
    if (manifest.sourceKind !== undefined && manifest.sourceKind !== "file" && manifest.sourceKind !== "directory") throw new Error("Invalid backup source kind");
    const files = Object.entries(manifest.fileHashes);
    if (manifest.sourceKind === "file" && files.length !== 1) throw new Error("Single-file backup must contain exactly one file");
    if (manifest.totalFiles !== files.length || !Number.isSafeInteger(manifest.uncompressedBytes) || manifest.uncompressedBytes < 0) throw new Error("Invalid backup size/count metadata");
    if (files.length > this.maxFiles || manifest.uncompressedBytes > this.maxBytes) throw new Error("Backup resource limit exceeded");
    if ((manifest.archiveFormat === "tar-gzip-v3" || manifest.directoryPaths !== undefined) && !Array.isArray(manifest.directoryPaths)) throw new Error("Missing or invalid directory inventory");
    const directories = manifest.directoryPaths ?? [];
    if (directories.length + files.length > this.maxFiles) throw new Error("Backup entry limit exceeded");
    const names = new Set<string>();
    for (const name of [...directories, ...files.map(([name]) => name)]) {
      const canonical = safeRelativePath(name).normalize("NFC").toLowerCase();
      if (names.has(canonical)) throw new Error("Duplicate manifest path");
      names.add(canonical);
    }
    if (manifest.sourceKind === "file" && directories.length) throw new Error("File backup cannot contain directories");
    for (const [name, hash] of files) {
      safeRelativePath(name);
      if (typeof hash !== "string" || !/^[a-f0-9]{64}$/.test(hash)) throw new Error(`Invalid file checksum: ${name}`);
    }
  }

  private async readManifest(manifestPath: string, archivePath: string): Promise<SaveBackupManifest> {
    assertSafeTarget(manifestPath);
    assertSafeTarget(archivePath);
    if ((await fs.promises.stat(manifestPath)).size > 128 * 1024 * 1024) throw new Error("Manifest resource limit exceeded");
    if ((await fs.promises.stat(archivePath)).size > this.maxBytes + this.maxFiles * 1024) throw new Error("Archive resource limit exceeded");
    const manifest = JSON.parse(stripBom(await fs.promises.readFile(manifestPath, "utf8"))) as SaveBackupManifest;
    this.validateManifest(manifest);
    return manifest;
  }

  private async readLegacy(archive: string): Promise<ArchiveBundlePayload> {
    if ((await fs.promises.stat(archive)).size > this.legacyLimit) throw new Error("Legacy backup exceeds 64 MiB import limit; migrate offline");
    const raw = zlib.gunzipSync(await fs.promises.readFile(archive), { maxOutputLength: this.legacyLimit });
    const payload = JSON.parse(raw.toString("utf8")) as ArchiveBundlePayload;
    if (payload?.format !== "amp-save-bundle-v1" || !Array.isArray(payload.entries)) throw new Error("Invalid legacy backup format");
    return payload;
  }

  public async verifyBackupIntegrity(backupIdOrPath: string, backupDir?: string): Promise<BackupIntegrityReport> {
    const { manifestPath, archivePath, backupId } = this.resolveManifestAndArchivePaths(backupIdOrPath, backupDir);
    const report: BackupIntegrityReport = { valid: false, backupId, archivePath, manifestPath, verifiedFiles: 0, errors: [] };
    try {
      const manifest = await this.readManifest(manifestPath, archivePath);
      report.manifest = manifest;
      if (await computeFileSha256(archivePath) !== manifest.archiveSha256) throw new Error("Archive SHA256 mismatch");
      const seen = new Set<string>();
      const seenDirectories = new Set<string>();
      let bytes = 0;
      const accept = (name: string, size: number): string => {
        const normalized = safeRelativePath(name);
        const canonical = normalized.normalize("NFC").toLowerCase();
        if (seen.has(canonical)) throw new Error(`Duplicate archive path: ${name}`);
        seen.add(canonical);
        bytes += size;
        if (!Number.isSafeInteger(size) || size < 0 || seen.size > this.maxFiles || bytes > this.maxBytes) throw new Error("Backup resource limit exceeded");
        if (bytes > manifest.uncompressedBytes) throw new Error("Archive size does not match manifest");
        if (!Object.hasOwn(manifest.fileHashes, normalized)) throw new Error(`Unexpected archive file: ${name}`);
        return normalized;
      };
      const check = (name: string, hash: string) => {
        if (manifest.fileHashes[name] !== hash) report.errors.push(`File hash mismatch: ${name}`);
        else report.verifiedFiles++;
      };
      if (manifest.archiveFormat === "tar-gzip-v2" || manifest.archiveFormat === "tar-gzip-v3") {
        let entryCount = 0;
        const directories = new Set(manifest.directoryPaths);
        // tar v8 awaits the visitor before advancing. Stream each body directly
        // into its digest so verification stays bounded even for large regions.
        await tar.list({
          file: archivePath,
          ...TAR_READ_OPTIONS,
          onEntry: async entry => {
            if (++entryCount > this.maxFiles + 1) throw new Error("Archive entry limit exceeded");
            if (entry.type === "Directory" && (entry.path === "." || entry.path === "./") && entry.size === 0) return;
            if (entry.type === "Directory" && manifest.archiveFormat === "tar-gzip-v3") {
              const name = safeRelativePath(entry.path);
              if (!directories.has(name) || seenDirectories.has(name) || entry.size !== 0) throw new Error("Unexpected or duplicate archive directory");
              seenDirectories.add(name);
              return;
            }
            if (entry.type !== "File" && entry.type !== "OldFile") throw new Error(`Unsupported archive entry type: ${entry.type}`);
            const name = accept(entry.path, entry.size);
            const hash = crypto.createHash("sha256");
            for await (const chunk of entry.body) hash.update(chunk);
            check(name, hash.digest("hex"));
          },
        });
      } else {
        const payload = await this.readLegacy(archivePath);
        for (const entry of payload.entries) {
          const data = Buffer.from(entry.contentBase64, "base64");
          const name = accept(entry.relativePath, data.length);
          check(name, crypto.createHash("sha256").update(data).digest("hex"));
        }
      }
      if (bytes !== manifest.uncompressedBytes) report.errors.push("Archive size does not match manifest");
      if ((await fs.promises.stat(archivePath)).size !== manifest.compressedBytes) report.errors.push("Compressed archive size does not match manifest");
      if (seen.size !== Object.keys(manifest.fileHashes).length) report.errors.push("Missing files in archive");
      if (seenDirectories.size !== (manifest.directoryPaths?.length ?? 0)) report.errors.push("Missing directories in archive");
      report.valid = report.errors.length === 0;
    } catch (err) { report.errors.push(err instanceof Error ? err.message : String(err)); }
    return report;
  }

  public async verifySnapshot(expected: SaveBackupManifest): Promise<BackupIntegrityReport> {
    const result = await this.verifyBackupIntegrity(expected.archivePath);
    if (result.valid && (!result.manifest || !matchesSnapshot(result.manifest, expected))) {
      result.valid = false;
      result.errors.push("Backup does not match the recorded snapshot");
    }
    return result;
  }

  public async restoreBackup(optsOrBackupId: RestoreBackupOptions | string, targetPathArg?: string,
    extraOpts?: { backupDir?: string; verifyFirst?: boolean; cleanTarget?: boolean }): Promise<RestoreBackupResult> {
    return withOperationContext(() => this.restoreBackupInternal(optsOrBackupId, targetPathArg, extraOpts));
  }

  private async restoreBackupInternal(optsOrBackupId: RestoreBackupOptions | string, targetPathArg?: string,
    extraOpts?: { backupDir?: string; verifyFirst?: boolean; cleanTarget?: boolean }): Promise<RestoreBackupResult> {
    const opts = typeof optsOrBackupId === "string" ? { backupIdOrPath: optsOrBackupId, targetPath: targetPathArg!, ...extraOpts } : optsOrBackupId;
    if (!opts.targetPath) throw new Error("targetPath is required for restoreBackup");
    if (opts.verifyFirst === false) throw new Error("Backup verification cannot be disabled");
    if (opts.cleanTarget === false) throw new Error("Merge restore is unsupported; restore to a separate directory instead");
    const source = this.resolveManifestAndArchivePaths(opts.backupIdOrPath, opts.backupDir);
    const target = assertRestoreTarget(opts.targetPath, source);
    const release = acquireOperationLock(target);
    let scratch: string | undefined;
    let releaseArchive: (() => void) | undefined;
    try {
      // The lock normally creates the parent, but not when the caller already holds a lease on an ancestor.
      await fs.promises.mkdir(path.dirname(target), { recursive: true });
      scratch = await fs.promises.mkdtemp(path.join(path.dirname(target), ".amp-restore-"));
      registerRecoveryArtifact(scratch, "scratch");
      releaseArchive = acquireOperationLock(source.archivePath);
      const sourceManifest = await this.readManifest(source.manifestPath, source.archivePath);
      assertDiskCapacity(target, sourceManifest.uncompressedBytes + (await fs.promises.stat(source.archivePath)).size + (sourceManifest.totalFiles + (sourceManifest.directoryPaths?.length ?? 0)) * 2048);
      const archive = path.join(scratch, "backup.tar.gz");
      await fs.promises.copyFile(source.archivePath, archive);
      await fs.promises.copyFile(source.manifestPath, path.join(scratch, "backup.manifest.json"));
      const integrity = await this.verifyBackupIntegrity(archive);
      if (!integrity.valid || !integrity.manifest) throw new Error(`Backup integrity verification failed: ${integrity.errors.join("; ")}`);
      const manifest = integrity.manifest;
      if (opts.expectedManifest && !matchesSnapshot(manifest, opts.expectedManifest)) throw new Error("Backup does not match the recorded snapshot");
      const staged = path.join(scratch, "content");
      await fs.promises.mkdir(staged);
      if (manifest.archiveFormat === "tar-gzip-v2" || manifest.archiveFormat === "tar-gzip-v3") {
        await tar.extract({ file: archive, cwd: staged, ...TAR_READ_OPTIONS, preservePaths: false,
          filter: (name, entry) => { if (name === "." || name === "./") return false; safeRelativePath(name); return "type" in entry && (entry.type === "File" || entry.type === "OldFile" || (manifest.archiveFormat === "tar-gzip-v3" && entry.type === "Directory")); } });
      } else {
        const payload = await this.readLegacy(archive);
        for (const entry of payload.entries) {
          const destination = path.join(staged, safeRelativePath(entry.relativePath));
          await fs.promises.mkdir(path.dirname(destination), { recursive: true });
          await fs.promises.writeFile(destination, Buffer.from(entry.contentBase64, "base64"), { flag: "wx", mode: 0o600 });
        }
      }
      for (const [name, hash] of Object.entries(manifest.fileHashes)) {
        if (await computeFileSha256(path.join(staged, name)) !== hash) throw new Error(`Extracted file checksum mismatch: ${name}`);
      }
      const installPath = manifest.sourceKind === "file" ? path.join(staged, Object.keys(manifest.fileHashes)[0]) : staged;
      const previousPath = await replaceDirectory(installPath, target, !((opts as RestoreBackupOptions).discardReplacedTarget));
      return { success: true, backupId: manifest.backupId, targetPath: target, restoredFiles: integrity.verifiedFiles, manifest, ...(previousPath ? { previousPath } : {}) };
    } finally {
      // A failed scratch cleanup leaves its registration for later review.
      // Neither cleanup nor a failed archive release may strand the target lease.
      try {
        if (scratch) {
          await fs.promises.rm(scratch, { recursive: true, force: true });
          unregisterRecoveryArtifact(scratch);
        }
      } finally {
        try { releaseArchive?.(); } finally { release(); }
      }
    }
  }

  /**
   * Lists all backups in `backupDir` sorted newest first.
   */
  public async listBackups(backupDir?: string): Promise<SaveBackupManifest[]> {
    const resolvedDir = backupDir ?? this.defaultBackupDir;
    if (!resolvedDir || !fs.existsSync(resolvedDir)) return [];
    return (await this.backupInventory(resolvedDir)).backups.map(item => item.manifest);
  }

  /** Retention derives paths exclusively from directory entries, never manifest paths. */
  private async readRetentionEntry(directory: string, filename: string) {
    const resolvedDir = assertSafeTarget(directory);
    // Each candidate comes from this directory listing. Derive both children
    // from the same validated basename, ignoring paths stored in its manifest.
    const match = /^([a-zA-Z0-9_.-]+)\.manifest\.json$/.exec(safeRelativePath(filename));
    if (!match || match[1] === "." || match[1] === "..") throw new Error("Invalid backup ID");
    const backupId = match[1];
    const manifestPath = assertSafeTarget(path.join(resolvedDir, filename));
    const archivePath = assertSafeTarget(path.join(resolvedDir, `${backupId}.tar.gz`));
    const manifestStat = await fs.promises.lstat(manifestPath);
    const archiveStat = await fs.promises.lstat(archivePath);
    if (!manifestStat.isFile() || !archiveStat.isFile() || manifestStat.size > 128 * 1024 * 1024) throw new Error("Invalid backup file or manifest size");
    const manifest = JSON.parse(stripBom(await fs.promises.readFile(manifestPath, "utf8"))) as SaveBackupManifest;
    this.validateManifest(manifest);
    if (manifest.backupId !== backupId || typeof manifest.createdAt !== "string" || !Number.isFinite(Date.parse(manifest.createdAt))) {
      throw new Error("Manifest ID/filename mismatch or invalid creation date");
    }
    if (manifest.compressedBytes !== archiveStat.size || typeof manifest.archiveSha256 !== "string" || !/^[a-f0-9]{64}$/.test(manifest.archiveSha256)) {
      throw new Error("Invalid archive metadata");
    }
    const stamp = [archiveStat.dev, archiveStat.ino, archiveStat.mtimeMs, archiveStat.ctimeMs].join(":");
    return { manifest, manifestPath, archivePath, bytes: archiveStat.size, stamp };
  }

  private async backupInventory(directory: string) {
    const resolvedDir = assertSafeTarget(directory);
    const backups: Array<Awaited<ReturnType<SaveBackupManager["readRetentionEntry"]>>> = [];
    const rejectedBackups: RetentionPolicyResult["rejectedBackups"] = [];
    if (!fs.existsSync(resolvedDir)) return { backups, rejectedBackups };
    for (const filename of await fs.promises.readdir(resolvedDir)) {
      if (!filename.endsWith(".manifest.json")) continue;
      try { backups.push(await this.readRetentionEntry(resolvedDir, filename)); }
      catch (error) { rejectedBackups.push({ manifestPath: path.join(resolvedDir, filename), reason: error instanceof Error ? error.message : String(error) }); }
    }
    backups.sort((a, b) => Date.parse(b.manifest.createdAt) - Date.parse(a.manifest.createdAt));
    return { backups, rejectedBackups };
  }

  /**
   * Prunes backups in `backupDir` exceeding `maxAgeDays` or `maxCount`.
   *
   * Two limits to know before calling it:
   * - `maxCount` ranks every backup in the directory by date, whatever `sourcePath` its manifest records.
   *   Worlds that share a backup directory share one quota, so the world backed up more often pushes the
   *   other's backups out. Use a separate backup directory for each world.
   * - A backup takes a slot on the strength of its manifest and the presence of its archive file; the
   *   archive is not hashed here. A corrupt newest archive keeps its slot while an older good one is pruned.
   *   Check the archives you mean to rely on with `verifyBackupIntegrity` first.
   */
  public async applyRetentionPolicy(
    backupDir: string,
    maxAgeDays?: number,
    maxCount?: number,
    options?: { dryRun?: boolean }
  ): Promise<RetentionPolicyResult> {
    const selected = backupDir || this.defaultBackupDir;
    if (!selected) throw new Error("A backup directory is required for retention");
    const resolvedDir = assertSafeTarget(selected);
    const { backups: allBackups, rejectedBackups } = await this.backupInventory(resolvedDir);

    const nowMs = Date.now();
    const maxAgeMs =
      maxAgeDays !== undefined && maxAgeDays >= 0 ? maxAgeDays * 24 * 60 * 60 * 1000 : undefined;

    const deletedBackups: SaveBackupManifest[] = [];
    const keptBackups: SaveBackupManifest[] = [];
    const plannedDeletions: RetentionPolicyResult["plannedDeletions"] = [];
    let freedBytes = 0;

    for (let index = 0; index < allBackups.length; index++) {
      const item = allBackups[index];
      const backup = item.manifest;
      const createdMs = new Date(backup.createdAt).getTime();
      const ageMs = Math.max(0, nowMs - createdMs);

      const exceedsCount = maxCount !== undefined && maxCount >= 0 && index >= maxCount;
      const exceedsAge = maxAgeMs !== undefined && ageMs > maxAgeMs;

      if (recoveryIsPinned(item.archivePath)) { keptBackups.push(backup); continue; }
      if (exceedsCount || exceedsAge) {
        const { manifestPath, archivePath, bytes } = item;
        plannedDeletions.push({ manifestPath, archivePath, bytes });
        if (options?.dryRun) { keptBackups.push(backup); continue; }
        let release: (() => void) | undefined;
        let releasePins: (() => void) | undefined;
        let archiveRemoved = false;
        try {
          releasePins = acquireRecoveryPinsLock();
          release = acquireOperationLock(archivePath);
          const checked = await this.readRetentionEntry(resolvedDir, path.basename(manifestPath));
          if (JSON.stringify(checked.manifest) !== JSON.stringify(backup)) throw new Error("Backup manifest changed during retention");
          if (checked.stamp !== item.stamp) throw new Error("Backup archive changed during retention");
          if (recoveryIsPinned(archivePath)) throw new Error("Backup is pinned by a recovery journal");
          assertSafeTarget(archivePath); assertSafeTarget(manifestPath);
          await fs.promises.unlink(archivePath);
          archiveRemoved = true;
          freedBytes += checked.bytes;
          deletedBackups.push(backup);
          await fs.promises.unlink(manifestPath);
        } catch (error) {
          if (!archiveRemoved) keptBackups.push(backup);
          rejectedBackups.push({ manifestPath, reason: error instanceof Error ? error.message : String(error) });
        } finally {
          try { release?.(); } finally { releasePins?.(); }
        }
      } else {
        keptBackups.push(backup);
      }
    }

    return {
      deletedBackups,
      keptBackups,
      deletedCount: deletedBackups.length,
      keptCount: keptBackups.length,
      freedBytes,
      rejectedBackups,
      plannedDeletions,
    };
  }
}
