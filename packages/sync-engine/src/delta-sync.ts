import { assertDiskCapacity } from "./recovery-storage.js";
import { withOperationContext, acquireInstanceOperation } from "./operation-coordinator.js";
import { AsyncLocalStorage } from "node:async_hooks";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { safeRelativePath, assertSafeTarget, assertDisjointLocalPaths, acquireOperationLock } from "./safety.js";
import { publicErrorMessage } from "@amp-manager/amp-client";
import { isAmpFileLink, type AmpFileLinkFields, type DeltaSyncPlan, type DeltaSyncResult } from "@amp-manager/types";

export interface SyncFileMetadata {
  relativePath: string;
  sizeBytes: number;
  sha256: string;
}

/**
 * Pluggable transport interface allowing `DeltaSyncEngine` to synchronize files against
 * local/mounted directories, remote SFTP endpoints, or AMP FileManager APIs.
 */
export interface RemoteSyncTransport {
  acquireOperation?(): () => void;
  /**
   * Recursively lists all files in `targetDir` with their size and SHA256 hash.
   */
  listFiles(targetDir: string, excludePatterns?: RegExp[]): Promise<Map<string, SyncFileMetadata>>;

  /**
   * Copies/uploads `localSourcePath` to `relativePath` inside `targetDir`.
   */
  putFile(localSourcePath: string, targetDir: string, relativePath: string, expected?: SyncFileMetadata): Promise<void>;

  /** Optional check for incompatible names during planning, including previews. */
  validateSyncPaths?(source: Iterable<string>, target: Iterable<string>): void;

  /** Optional readback before an incremental sync removes any prior files or settles case-only renames. */
  verifyTransfers?(targetDir: string, expected: readonly SyncFileMetadata[], excludePatterns?: RegExp[]): Promise<void>;

  /**
   * Deletes `relativePath` inside `targetDir`. Incremental sync supplies the original file metadata.
   */
  deleteFile(targetDir: string, relativePath: string, expected?: SyncFileMetadata): Promise<void>;

  /**
   * Optional: names of the entries directly inside `relativeDir` of `targetDir` (no hashing, no recursion).
   * Lets the engine prove whether a case-only rename left two distinct entries or a single one.
   */
  listNames?(targetDir: string, relativeDir: string): Promise<string[]>;

  /**
   * Optional: renames one entry inside `relativeDir` to a spelling that differs only by letter case.
   */
  renameEntry?(targetDir: string, relativeDir: string, fromName: string, toName: string): Promise<void>;
}

/** A target path whose only difference from a newly added source path is letter case (or Unicode normalisation). */
export interface CaseRename { from: string; to: string }
export type CaseAwareSyncPlan = DeltaSyncPlan & { caseRenames?: CaseRename[] };
export type CaseAwareSyncResult = DeltaSyncResult & { plan: CaseAwareSyncPlan; warnings: string[] };

const foldCase = (value: string): string => value.normalize("NFC").toLowerCase();
/** Both names must be single, safe child names that differ and are equal once case is folded. */
function assertCaseOnlyChildRename(fromName: string, toName: string): void {
  const child = (name: string): boolean => { try { return typeof name === "string" && !name.includes("/") && safeRelativePath(name) === name; } catch { return false; } };
  if (!child(fromName) || !child(toName) || fromName === toName || foldCase(fromName) !== foldCase(toName)) throw new Error("Only case-only renames of a single entry are supported");
}
const LOCAL_FILESYSTEM_KIND = "local-filesystem";
const isLocalFilesystem = (transport: RemoteSyncTransport): boolean => (transport as { kind?: unknown }).kind === LOCAL_FILESYSTEM_KIND;

export interface DeltaSyncOptions {
  /** Internal: caller owns the target operation lock. */
  lockHeld?: boolean;
  dryRun?: boolean;
  deleteOrphans?: boolean;
  excludePatterns?: RegExp[];
  transport?: RemoteSyncTransport;
}

/**
 * Computes the hex-encoded SHA256 digest of a file on disk.
 */
export async function computeFileSha256(filePath: string): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const hash = crypto.createHash("sha256");
    const stream = fs.createReadStream(filePath);
    stream.on("error", reject);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("end", () => resolve(hash.digest("hex")));
  });
}

/**
 * Normalizes a relative path to use POSIX forward slashes (`/`).
 */
export function normalizeRelativePath(relPath: string): string {
  return relPath.split(path.sep).join("/").replace(/^\/+/, "");
}

/**
 * Checks whether a relative path or basename matches any exclude pattern.
 */
export function isExcludedPath(relativePath: string, excludePatterns?: RegExp[]): boolean {
  if (!excludePatterns || excludePatterns.length === 0) {
    return false;
  }
  const normalized = normalizeRelativePath(relativePath);
  const baseName = path.posix.basename(normalized);
  // Global/sticky regexes carry `lastIndex` between calls; reset it so every path is tested from the start.
  const matches = (regex: RegExp, value: string): boolean => { regex.lastIndex = 0; return regex.test(value); };
  return excludePatterns.some((regex) => matches(regex, normalized) || matches(regex, baseName));
}

/**
 * Default local/mounted filesystem transport for `DeltaSyncEngine`.
 */
export class LocalFilesystemTransport implements RemoteSyncTransport {
  /** Brand read by `isLocalFilesystem`, so recognition survives the package being loaded twice. */
  public readonly kind = LOCAL_FILESYSTEM_KIND;

  public async listFiles(
    targetDir: string,
    excludePatterns?: RegExp[]
  ): Promise<Map<string, SyncFileMetadata>> {
    const map = new Map<string, SyncFileMetadata>();
    assertSafeTarget(targetDir);
    if (!fs.existsSync(targetDir)) {
      return map;
    }

    const walk = async (currentDir: string): Promise<void> => {
      const entries = await fs.promises.readdir(currentDir, { withFileTypes: true });
      for (const entry of entries) {
        const fullPath = path.join(currentDir, entry.name);
        const relPath = normalizeRelativePath(path.relative(targetDir, fullPath));

        if (isExcludedPath(relPath, excludePatterns)) {
          continue;
        }

        if (entry.isSymbolicLink()) throw new Error(`Symbolic link in synchronization source: ${fullPath}`);
        if (entry.isDirectory()) {
          await walk(fullPath);
        } else if (entry.isFile()) {
          const stat = await fs.promises.stat(fullPath);
          const sha256 = await computeFileSha256(fullPath);
          map.set(relPath, {
            relativePath: relPath,
            sizeBytes: stat.size,
            sha256,
          });
        } else {
          throw new Error(`Unsupported entry in synchronization source: ${fullPath}`);
        }
      }
    };

    await walk(targetDir);
    return map;
  }

  public async putFile(
    localSourcePath: string,
    targetDir: string,
    relativePath: string,
    expected?: SyncFileMetadata
  ): Promise<void> {
    const source = assertSafeTarget(localSourcePath);
    const destinationPath = assertSafeTarget(path.join(targetDir, safeRelativePath(relativePath)));
    const parent = path.dirname(destinationPath);
    await fs.promises.mkdir(parent, { recursive: true });
    // Never truncate a good mounted copy when a transfer fails halfway through.
    const scratch = await fs.promises.mkdtemp(path.join(parent, ".amp-sync-"));
    try {
      const staged = path.join(scratch, "content");
      await fs.promises.copyFile(source, staged, fs.constants.COPYFILE_EXCL);
      if (expected && (await computeFileSha256(staged)) !== expected.sha256) {
        throw new Error(`Source changed during transfer: ${relativePath}`);
      }
      assertSafeTarget(destinationPath);
      await fs.promises.rename(staged, destinationPath);
    } finally {
      await fs.promises.rm(scratch, { recursive: true, force: true });
    }
  }

  public async deleteFile(targetDir: string, relativePath: string, expected?: SyncFileMetadata): Promise<void> {
    const destinationPath = assertSafeTarget(path.join(targetDir, safeRelativePath(relativePath)));
    if (expected) {
      const current = await fs.promises.lstat(destinationPath);
      if (!current.isFile() || current.size !== expected.sizeBytes || await computeFileSha256(destinationPath) !== expected.sha256) {
        throw new Error(`Mounted file changed since planning: ${relativePath}`);
      }
    } else if (!fs.existsSync(destinationPath)) return;
    await fs.promises.unlink(destinationPath);
  }

  public async listNames(targetDir: string, relativeDir: string): Promise<string[]> {
    return fs.promises.readdir(assertSafeTarget(relativeDir ? path.join(targetDir, safeRelativePath(relativeDir)) : targetDir));
  }

  /** Case-only rename of a single entry; refuses to replace a distinct entry that already has the new spelling. */
  public async renameEntry(targetDir: string, relativeDir: string, fromName: string, toName: string): Promise<void> {
    assertCaseOnlyChildRename(fromName, toName);
    const names = await this.listNames(targetDir, relativeDir);
    if (!names.includes(fromName) || names.includes(toName)) throw new Error(`Case rename source missing or new spelling already exists: ${toName}`);
    const directory = assertSafeTarget(relativeDir ? path.join(targetDir, safeRelativePath(relativeDir)) : targetDir);
    await fs.promises.rename(assertSafeTarget(path.join(directory, fromName)), assertSafeTarget(path.join(directory, toName)));
  }
}

/**
 * Minimal interface satisfied by `AmpClient` from `@amp-manager/amp-client` for
 * remote file operations over AMP's `FileManagerPlugin` HTTPS API.
 */
export interface AmpFileManagerDirectoryEntryLike extends AmpFileLinkFields {
  Filename?: string;
  filename?: string;
  IsDirectory?: boolean;
  isDirectory?: boolean;
  SizeBytes?: number;
  sizeBytes?: number;
  Modified?: string;
  modified?: string;
  VirtualPath?: string;
  virtualPath?: string;
}

export interface AmpFileManagerClientLike {
  getApiUrl?(): string;
  listDirectory(
    dir: string,
    instanceId?: string
  ): Promise<AmpFileManagerDirectoryEntryLike[]>;
  readFileChunk(
    filePath: string,
    offset?: number,
    length?: number,
    instanceId?: string
  ): Promise<{ base64Data: string; bytesRead: number; totalBytes?: number }>;
  writeFileChunk(
    filePath: string,
    base64Data: string,
    offset?: number,
    instanceId?: string,
    finalChunk?: boolean
  ): Promise<unknown>;
  deleteRemotePath(filePath: string, instanceId?: string): Promise<unknown>;
  createDirectory?(newPath: string, instanceId?: string): Promise<unknown>;
  /** Optional: renames a file in place; `newFilename` is a sibling basename, not a path. */
  renameFile?(filePath: string, newFilename: string, instanceId?: string): Promise<unknown>;
  /** Optional: renames a directory in place; `newDirectoryName` is a sibling basename, not a path. */
  renameDirectory?(oldDirectory: string, newDirectoryName: string, instanceId?: string): Promise<unknown>;
}

export interface AmpDirectoryInventory {
  directories: string[];
  files: Map<string, SyncFileMetadata>;
}

// Scope only link hints to the active batch. Inventory verification and
// post-write checks always fetch fresh listings, including on failure.
const uploadBatch = new AsyncLocalStorage<{ owner: RemoteSyncTransport; links: Map<string, Set<string>> }>();

export interface AmpFileManagerTransportOptions {
  client?: AmpFileManagerClientLike;
  instanceId?: string;
  chunkSizeBytes?: number;
}

/**
 * Remote file synchronization transport powered by CubeCoders AMP's `FileManagerPlugin`
 * HTTPS API. Enables zero-SFTP delta synchronization to any AMP instance.
 */
export class AmpFileManagerTransport implements RemoteSyncTransport {
  private readonly client: AmpFileManagerClientLike;
  private readonly instanceId?: string;
  private readonly chunkSizeBytes: number;

  constructor(
    clientOrOptions:
      | AmpFileManagerClientLike
      | (AmpFileManagerTransportOptions & { client: AmpFileManagerClientLike }),
    options?: AmpFileManagerTransportOptions | string
  ) {
    if ("client" in clientOrOptions && clientOrOptions.client) {
      this.client = clientOrOptions.client;
      this.instanceId = clientOrOptions.instanceId;
      this.chunkSizeBytes = clientOrOptions.chunkSizeBytes ?? 256 * 1024;
    } else {
      this.client = clientOrOptions as AmpFileManagerClientLike;
      if (typeof options === "string") {
        this.instanceId = options;
        this.chunkSizeBytes = 256 * 1024;
      } else {
        this.instanceId = options?.instanceId;
        this.chunkSizeBytes = options?.chunkSizeBytes ?? 256 * 1024;
      }
    }
    if (!Number.isInteger(this.chunkSizeBytes) || this.chunkSizeBytes < 1 || this.chunkSizeBytes > 16 * 1024 * 1024) throw new Error("Chunk size must be 1 byte to 16 MiB");
  }

  /** Standalone clients (no instance ID) are still serialized, per API URL, under a fixed sentinel ID. */
  public acquireOperation(): () => void { const apiUrl = this.client.getApiUrl?.(); return apiUrl ? acquireInstanceOperation(apiUrl, this.instanceId || "standalone") : () => {}; }

  private async mutate<T>(fn: () => Promise<T>): Promise<T> {
    return withOperationContext(async () => {
      const release = this.acquireOperation();
      try { return await fn(); } finally { release(); }
    });
  }

  private joinRemotePath(baseDir: string, relPath: string): string {
    const normalizedBase = baseDir.replace(/\\/g, "/").replace(/\/+$/, "");
    const cleanRel = normalizeRelativePath(relPath);
    if (!normalizedBase || normalizedBase === ".") {
      return cleanRel;
    }
    return cleanRel ? `${normalizedBase}/${cleanRel}` : normalizedBase;
  }

  private async *readRemoteChunks(remotePath: string, size: number): AsyncGenerator<Buffer> {
    if (!Number.isSafeInteger(size) || size < 0 || size > 100 * 1024 ** 3) throw new Error("Invalid remote file size or resource limit exceeded");
    let offset = 0;
    while (offset < size) {
      const length = Math.min(this.chunkSizeBytes, size - offset);
      const result = await this.client.readFileChunk(remotePath, offset, length, this.instanceId);
      if (typeof result.base64Data !== "string" || result.base64Data.length > 4 * Math.ceil(length / 3) ||
          (result.totalBytes !== undefined && result.totalBytes !== size)) throw new Error(`Truncated or invalid remote chunk: ${remotePath}`);
      const data = Buffer.from(result.base64Data, "base64");
      if (data.length === 0 || data.length > length || result.bytesRead !== data.length || data.toString("base64") !== result.base64Data) {
        throw new Error(`Truncated or invalid remote chunk: ${remotePath}`);
      }
      offset += data.length;
      yield data;
    }
  }

  /** Metadata is collected before content reads so duplicate entries never shadow one another. */
  private async readLayout(targetDir: string, excludePatterns?: RegExp[]) {
    const directories: string[] = [];
    const sizes = new Map<string, number>();
    let totalBytes = 0;
    const walk = async (relative: string): Promise<void> => {
      if (relative.split("/").length > 128) throw new Error("Remote directory depth limit exceeded");
      const names = new Set<string>();
      const children: string[] = [];
      const parent = this.joinRemotePath(targetDir, relative);
      const entries = await this.client.listDirectory(parent, this.instanceId);
      this.indexLinks(parent, entries);
      for (const entry of entries) {
        const name = entry.Filename ?? entry.filename ?? "";
        if (name.includes("/") || safeRelativePath(name) !== name || names.has(name)) throw new Error("Invalid or duplicate remote child");
        names.add(name);
        const child = relative ? `${relative}/${name}` : name;
        if (isExcludedPath(child, excludePatterns)) continue;
        if (isAmpFileLink(entry)) throw new Error("Linked entry in remote inventory");
        const directory = entry.IsDirectory ?? entry.isDirectory;
        if (typeof directory !== "boolean") throw new Error(`Unknown remote entry type: ${child}`);
        if (directory) {
          if (directories.length + 1 >= 100000) throw new Error("Remote directory count limit exceeded");
          directories.push(child);
          children.push(child);
        } else {
          const size = entry.SizeBytes ?? entry.sizeBytes;
          if (size === undefined || !Number.isSafeInteger(size) || size < 0) throw new Error(`Invalid remote file size: ${child}`);
          totalBytes += size;
          if (sizes.size >= 100000 || totalBytes > 100 * 1024 ** 3) throw new Error("Remote file count or data limit exceeded");
          sizes.set(child, size);
        }
      }
      // Check the entire listing, including its resource limits, before descending.
      for (const child of children) await walk(child);
    };
    await walk("");
    return { directories: directories.sort(), sizes };
  }

  public async listDirectories(remoteDir: string): Promise<string[]> {
    return (await this.readLayout(remoteDir)).directories;
  }

  private async remoteHash(targetDir: string, name: string, size: number): Promise<string> {
    const hash = crypto.createHash("sha256");
    for await (const chunk of this.readRemoteChunks(this.joinRemotePath(targetDir, name), size)) hash.update(chunk);
    return hash.digest("hex");
  }

  /** Hash the same listing that supplied the directory names, including empty directories. */
  public async listInventory(targetDir: string, excludePatterns?: RegExp[]): Promise<AmpDirectoryInventory> {
    const { directories, sizes } = await this.readLayout(targetDir, excludePatterns);
    const files = new Map<string, SyncFileMetadata>();
    for (const [name, sizeBytes] of sizes) {
      files.set(name, { relativePath: name, sizeBytes, sha256: await this.remoteHash(targetDir, name, sizeBytes) });
    }
    return { directories, files };
  }

  public async listFiles(targetDir: string, excludePatterns?: RegExp[]): Promise<Map<string, SyncFileMetadata>> {
    return (await this.listInventory(targetDir, excludePatterns)).files;
  }

  public async downloadDirectory(remoteDir: string, localDir: string): Promise<void> {
    const { files, directories } = await this.listInventory(remoteDir);
    const bytes = [...files.values()].reduce((total, file) => total + file.sizeBytes, 0);
    assertDiskCapacity(localDir, bytes * 2 + (files.size + directories.length) * 2048);
    assertSafeTarget(localDir);
    if (fs.existsSync(localDir) && (await fs.promises.readdir(localDir)).length) throw new Error("Download target must be empty");
    await fs.promises.mkdir(localDir, { recursive: true });
    // Parents sort before their children. Exclusive creation also detects names that collapse on the local filesystem.
    for (const directory of directories) await fs.promises.mkdir(assertSafeTarget(path.join(localDir, directory)));
    for (const [name, metadata] of files) {
      const destination = assertSafeTarget(path.join(localDir, name));
      const handle = await fs.promises.open(destination, "wx", 0o600);
      try {
        for await (const chunk of this.readRemoteChunks(this.joinRemotePath(remoteDir, name), metadata.sizeBytes)) await handle.writeFile(chunk);
        await handle.sync();
      } finally { await handle.close(); }
      if (await computeFileSha256(destination) !== metadata.sha256) throw new Error(`Remote file changed during download: ${name}`);
    }
    const after = await this.readLayout(remoteDir);
    if (directories.length !== after.directories.length || directories.some((name, i) => name !== after.directories[i]) ||
        files.size !== after.sizes.size || [...files].some(([name, file]) => after.sizes.get(name) !== file.sizeBytes)) {
      throw new Error("Remote inventory changed during download");
    }
  }

  /**
   * Uploads `localDir` (files and directories, including empty ones) and verifies the result.
   * `excludePatterns` follow `isExcludedPath`: matching files and directories are neither uploaded nor
   * verified, and a directory left empty only because of exclusions is not created.
   */
  public async uploadDirectory(localDir: string, remoteDir: string, excludePatterns?: RegExp[]): Promise<void> {
    await this.uploadInventory(localDir, remoteDir, excludePatterns);
  }

  /** Return the verified staging inventory so installation can check it again after the move. */
  public async uploadInventory(localDir: string, remoteDir: string, excludePatterns?: RegExp[]): Promise<AmpDirectoryInventory> {
    return this.mutate(() => uploadBatch.run({ owner: this, links: new Map() },
      () => this.uploadDirectoryInternal(localDir, remoteDir, excludePatterns)));
  }

  private async uploadDirectoryInternal(localDir: string, remoteDir: string, excludePatterns?: RegExp[]): Promise<AmpDirectoryInventory> {
    if (!this.client.createDirectory) throw new Error("Remote directory creation unavailable");
    const local = await new LocalFilesystemTransport().listFiles(localDir, excludePatterns);
    const made = new Set<string>();
    // True when exclusions removed something below `relative` and nothing else remains there.
    const emptiedByExclusion = async (relative: string): Promise<boolean> => {
      let excluded = false;
      for (const entry of await fs.promises.readdir(path.join(localDir, relative), { withFileTypes: true })) {
        const child = `${relative}/${entry.name}`;
        if (!isExcludedPath(child, excludePatterns) && !(entry.isDirectory() && await emptiedByExclusion(child))) return false;
        excluded = true;
      }
      return excluded;
    };
    const copyDirectories = async (relative: string): Promise<void> => {
      for (const entry of await fs.promises.readdir(path.join(localDir, relative), { withFileTypes: true })) {
        if (isExcludedPath(relative ? `${relative}/${entry.name}` : entry.name, excludePatterns)) continue;
        if (entry.isSymbolicLink()) throw new Error("Symbolic link in upload source");
        if (entry.isDirectory()) {
          const child = safeRelativePath(relative ? `${relative}/${entry.name}` : entry.name);
          if (excludePatterns?.length && await emptiedByExclusion(child)) continue;
          await this.checkUploadLink(this.joinRemotePath(remoteDir, relative), entry.name);
          await this.client.createDirectory!(this.joinRemotePath(remoteDir, child), this.instanceId);
          made.add(child);
          await copyDirectories(child);
        }
      }
    };
    await copyDirectories("");
    for (const [name] of local) {
      const parts = safeRelativePath(name).split("/"); parts.pop();
      let relative = "";
      for (const part of parts) {
        relative = relative ? `${relative}/${part}` : part;
        if (!made.has(relative)) throw new Error(`Upload source directory changed since planning: ${relative}`);
      }
      await this.putFile(path.join(localDir, name), remoteDir, name);
    }
    const uploaded = await this.listInventory(remoteDir, excludePatterns);
    if (made.size !== uploaded.directories.length || uploaded.directories.some(name => !made.has(name)) ||
        local.size !== uploaded.files.size || [...local].some(([name, metadata]) => uploaded.files.get(name)?.sha256 !== metadata.sha256)) {
      throw new Error("Remote upload verification failed");
    }
    return uploaded;
  }

  public async putFile(
    localSourcePath: string,
    targetDir: string,
    relativePath: string
  ): Promise<void> {
    return this.mutate(() => this.putFileInternal(localSourcePath, targetDir, relativePath));
  }

  private indexLinks(parent: string, entries: AmpFileManagerDirectoryEntryLike[]): Set<string> {
    const links = new Set(entries.filter(isAmpFileLink).map(entry => foldCase(entry.Filename ?? entry.filename ?? "")));
    const batch = uploadBatch.getStore();
    if (batch?.owner === this) batch.links.set(parent, links);
    return links;
  }

  private async checkUploadLink(parent: string, child: string): Promise<void> {
    const batch = uploadBatch.getStore();
    const seen = batch?.owner === this ? batch.links.get(parent) : undefined;
    const links = seen ?? this.indexLinks(parent, await this.client.listDirectory(parent, this.instanceId));
    if (links.has("") || links.has(foldCase(child))) throw new Error("Linked remote upload target");
  }

  private async putFileInternal(
    localSourcePath: string,
    targetDir: string,
    relativePath: string
  ): Promise<void> {
    const remoteFilePath = this.joinRemotePath(targetDir, relativePath);
    if (safeRelativePath(relativePath) !== relativePath) throw new Error("Expected a relative remote file path");
    const parents = relativePath.split("/").slice(0, -1);
    let parent = this.joinRemotePath(targetDir, "");
    for (const child of parents) {
      const listing = await this.client.listDirectory(parent, this.instanceId);
      const links = this.indexLinks(parent, listing);
      if (links.has("") || links.has(foldCase(child))) throw new Error("Linked remote upload target");
      const matches = listing.filter(entry => (entry.Filename ?? entry.filename) === child);
      if (matches.length > 1) throw new Error("Ambiguous remote parent directory");
      const existing = matches[0];
      if (existing && (existing.IsDirectory ?? existing.isDirectory) !== true) throw new Error("Remote parent is not a directory");
      parent = this.joinRemotePath(parent, child);
      if (!existing) { if (!this.client.createDirectory) throw new Error("AMP createDirectory capability required for nested uploads"); await this.client.createDirectory(parent, this.instanceId); }
    }
    await this.checkUploadLink(parent, path.posix.basename(relativePath));
    const handle = await fs.promises.open(assertSafeTarget(localSourcePath), "r");
    try {
      const size = (await handle.stat()).size;
      if (size === 0) { await this.client.writeFileChunk(remoteFilePath, "", 0, this.instanceId, true); return; }
      const buffer = Buffer.alloc(this.chunkSizeBytes);
      let offset = 0;
      while (offset < size) {
        const { bytesRead } = await handle.read(buffer, 0, Math.min(buffer.length, size - offset), offset);
        if (!bytesRead) throw new Error("Source changed during upload");
        await this.client.writeFileChunk(remoteFilePath, buffer.subarray(0, bytesRead).toString("base64"), offset, this.instanceId, offset + bytesRead === size);
        offset += bytesRead;
      }
      if ((await handle.stat()).size !== size) throw new Error("Source changed during upload");
    } finally { await handle.close(); }
  }

  /**
   * Some managers preserve the first spelling but treat a second one as the same path.
   * Permit such siblings only when the inventory shows the manager distinguishes both.
   */
  public validateSyncPaths(source: Iterable<string>, target: Iterable<string>): void {
    const spellings = new Map<string, string>();
    const ambiguous = new Set<string>();
    for (const name of source) {
      let parent = "";
      for (const child of name.split("/")) {
        const key = parent + foldCase(child);
        const other = spellings.get(key);
        if (other === undefined) spellings.set(key, child);
        else if (other !== child) {
          ambiguous.add(parent + other);
          ambiguous.add(parent + child);
        }
        parent += child + "/";
      }
    }
    if (!ambiguous.size) return;
    for (const name of target) {
      ambiguous.delete(name);
      for (let i = name.indexOf("/"); i >= 0; i = name.indexOf("/", i + 1)) ambiguous.delete(name.slice(0, i));
    }
    if (ambiguous.size) throw new Error("Ambiguous source names differ only by case or Unicode normalization. Use distinct names before syncing to AMP.");
  }

  /** Use a single fresh listing and hash only files written by this sync. */
  public async verifyTransfers(targetDir: string, expected: readonly SyncFileMetadata[], excludePatterns?: RegExp[]): Promise<void> {
    const { sizes } = await this.readLayout(targetDir, excludePatterns);
    // A case-preserving host can still list the previous spelling until settleCaseRename runs.
    const aliases = new Map<string, string | undefined>();
    for (const name of sizes.keys()) {
      const key = foldCase(name);
      aliases.set(key, aliases.has(key) ? undefined : name);
    }
    const matched = new Set<string>();
    for (const file of expected) {
      const name = sizes.has(file.relativePath) ? file.relativePath : aliases.get(foldCase(file.relativePath));
      if (!name || matched.has(name) || sizes.get(name) !== file.sizeBytes ||
          await this.remoteHash(targetDir, name, file.sizeBytes) !== file.sha256) {
        throw new Error(`Missing, ambiguous or changed remote file: ${file.relativePath}`);
      }
      matched.add(name);
    }
  }

  public async deleteFile(targetDir: string, relativePath: string, expected?: SyncFileMetadata): Promise<void> {
    return this.mutate(() => this.deleteFileInternal(targetDir, relativePath, expected));
  }

  private async deleteFileInternal(targetDir: string, relativePath: string, expected?: SyncFileMetadata): Promise<void> {
    if (safeRelativePath(relativePath) !== relativePath) throw new Error("Expected a relative remote file path");
    const dir = path.posix.dirname(relativePath);
    const parent = this.joinRemotePath(targetDir, dir === "." ? "" : dir);
    const name = path.posix.basename(relativePath);
    const entries = async () => (await this.client.listDirectory(parent, this.instanceId))
      .filter(entry => (entry.Filename ?? entry.filename) === name);
    const before = await entries();
    if (before.length !== 1 || isAmpFileLink(before[0]) || (before[0].IsDirectory ?? before[0].isDirectory) !== false) {
      throw new Error(`Expected a unique remote file before deletion: ${relativePath}`);
    }
    if (expected && ((before[0].SizeBytes ?? before[0].sizeBytes) !== expected.sizeBytes ||
        await this.remoteHash(targetDir, relativePath, expected.sizeBytes) !== expected.sha256)) {
      throw new Error(`Remote file changed since planning: ${relativePath}`);
    }
    await this.client.deleteRemotePath(this.joinRemotePath(targetDir, relativePath), this.instanceId);
    if ((await entries()).length) throw new Error(`Remote file deletion not confirmed: ${relativePath}`);
  }

  /** Names only, exactly as the instance lists them. */
  public async listNames(targetDir: string, relativeDir: string): Promise<string[]> {
    const entries = await this.client.listDirectory(this.joinRemotePath(targetDir, relativeDir ? safeRelativePath(relativeDir) : ""), this.instanceId);
    return entries.map((entry) => entry.Filename ?? entry.filename ?? "");
  }

  /**
   * Case-only rename of one entry, proven by listing the directory before and after. It throws, and changes
   * nothing further, when the client has no rename method, the source is missing or listed twice, another
   * entry already holds the new spelling, the listing does not say whether the entry is a file or a directory,
   * or the listing afterwards does not show exactly the new spelling. It never deletes and never renames
   * through a temporary name. How a live AMP controller handles a case-only rename is unverified, which is
   * why the result is read back instead of trusted.
   */
  public async renameEntry(targetDir: string, relativeDir: string, fromName: string, toName: string): Promise<void> {
    return this.mutate(() => this.renameEntryInternal(targetDir, relativeDir, fromName, toName));
  }

  private async renameEntryInternal(targetDir: string, relativeDir: string, fromName: string, toName: string): Promise<void> {
    assertCaseOnlyChildRename(fromName, toName);
    const parent = relativeDir ? safeRelativePath(relativeDir) : "";
    const directory = this.joinRemotePath(targetDir, parent);
    const nameOf = (entry: AmpFileManagerDirectoryEntryLike): string => entry.Filename ?? entry.filename ?? "";
    const typeOf = (entry: AmpFileManagerDirectoryEntryLike): unknown =>
      isAmpFileLink(entry) ? undefined : entry.IsDirectory ?? entry.isDirectory;
    const folded = foldCase(toName);
    const before = (await this.client.listDirectory(directory, this.instanceId)).filter((entry) => foldCase(nameOf(entry)) === folded);
    if (before.length !== 1 || nameOf(before[0]) !== fromName) throw new Error(`cannot rename ${fromName}: the listing does not show exactly one entry with that spelling`);
    const isDirectory = typeOf(before[0]);
    if (typeof isDirectory !== "boolean") throw new Error(`cannot rename ${fromName}: the listing does not say whether it is a file or a directory`);
    const source = this.joinRemotePath(targetDir, parent ? `${parent}/${fromName}` : fromName);
    if (isDirectory) {
      if (!this.client.renameDirectory) throw new Error("AMP client cannot rename directories");
      await this.client.renameDirectory(source, toName, this.instanceId);
    } else {
      if (!this.client.renameFile) throw new Error("AMP client cannot rename files");
      await this.client.renameFile(source, toName, this.instanceId);
    }
    const after = (await this.client.listDirectory(directory, this.instanceId)).filter((entry) => foldCase(nameOf(entry)) === folded);
    if (after.length !== 1 || nameOf(after[0]) !== toName || typeOf(after[0]) !== isDirectory) throw new Error(`rename to ${toName} was not confirmed by the listing`);
  }
}

/**
 * SHA256-based differential file synchronization engine.
 */
export class DeltaSyncEngine {
  private readonly defaultTransport: RemoteSyncTransport;

  constructor(transport?: RemoteSyncTransport) {
    this.defaultTransport = transport ?? new LocalFilesystemTransport();
  }

  /**
   * Computes SHA256 hash of a single file.
   */
  public async hashFile(filePath: string): Promise<string> {
    return computeFileSha256(filePath);
  }

  /**
   * Recursively scans a local directory and returns a map of relativePath -> file metadata.
   */
  public async scanLocalDirectory(
    dirPath: string,
    excludePatterns?: RegExp[]
  ): Promise<Map<string, SyncFileMetadata>> {
    const localTransport = new LocalFilesystemTransport();
    return localTransport.listFiles(dirPath, excludePatterns);
  }

  /**
   * Computes a `DeltaSyncPlan` comparing `sourceDir` against `targetDir`.
   */
  public async calculatePlan(
    sourceDir: string,
    targetDir: string,
    options?: DeltaSyncOptions
  ): Promise<CaseAwareSyncPlan> {
    return (await this.prepareSync(sourceDir, targetDir, options)).plan;
  }

  /** Keep the target hashes private to this run, separate from the public plan and action log. */
  private async prepareSync(sourceDir: string, targetDir: string, options?: DeltaSyncOptions) {
    if (!fs.existsSync(sourceDir)) {
      throw new Error(`Source directory does not exist: ${sourceDir}`);
    }

    const transport = options?.transport ?? this.defaultTransport;
    if (isLocalFilesystem(transport)) assertDisjointLocalPaths(sourceDir, targetDir);
    const excludePatterns = options?.excludePatterns;

    const [sourceFiles, targetFiles] = await Promise.all([
      this.scanLocalDirectory(sourceDir, excludePatterns),
      transport.listFiles(targetDir, excludePatterns),
    ]);

    transport.validateSyncPaths?.(sourceFiles.keys(), targetFiles.keys());
    const toUpload: Array<{ relativePath: string; sizeBytes: number; sha256: string }> = [];
    const toUpdate: Array<{ relativePath: string; sizeBytes: number; sha256: string }> = [];
    const toDelete: string[] = [];
    let unchangedCount = 0;
    let totalTransferBytes = 0;

    const sortedSourceKeys = Array.from(sourceFiles.keys()).sort();
    for (const relPath of sortedSourceKeys) {
      const srcMeta = sourceFiles.get(relPath)!;
      const dstMeta = targetFiles.get(relPath);

      if (!dstMeta) {
        toUpload.push({
          relativePath: srcMeta.relativePath,
          sizeBytes: srcMeta.sizeBytes,
          sha256: srcMeta.sha256,
        });
        totalTransferBytes += srcMeta.sizeBytes;
      } else if (dstMeta.sha256 !== srcMeta.sha256) {
        toUpdate.push({
          relativePath: srcMeta.relativePath,
          sizeBytes: srcMeta.sizeBytes,
          sha256: srcMeta.sha256,
        });
        totalTransferBytes += srcMeta.sizeBytes;
      } else {
        unchangedCount += 1;
      }
    }

    // A target-only path that differs from a new source path by letter case alone is a rename, not an
    // independent orphan: on a case-insensitive target both spellings name the same file, so deleting
    // the old one after uploading the new one would delete the upload. These pairs are settled separately.
    const sortedTargetKeys = Array.from(targetFiles.keys()).sort();
    const uploadsByFold = new Map<string, string>();
    for (const item of toUpload) {
      const folded = foldCase(item.relativePath);
      if (!uploadsByFold.has(folded)) uploadsByFold.set(folded, item.relativePath);
    }
    const caseRenames: CaseRename[] = [];
    for (const relPath of sortedTargetKeys) {
      const to = sourceFiles.has(relPath) ? undefined : uploadsByFold.get(foldCase(relPath));
      if (to !== undefined) caseRenames.push({ from: relPath, to });
    }
    const renamedFrom = new Set(caseRenames.map((pair) => pair.from));

    if (options?.deleteOrphans !== false) {
      for (const relPath of sortedTargetKeys) {
        if (!sourceFiles.has(relPath) && !renamedFrom.has(relPath)) {
          toDelete.push(relPath);
        }
      }
    }

    const plan: CaseAwareSyncPlan = {
      sourceDir,
      targetDir,
      toUpload,
      toUpdate,
      toDelete,
      unchangedCount,
      totalTransferBytes,
      ...(caseRenames.length ? { caseRenames } : {}),
    };
    return { plan, targetFiles };
  }

  /**
   * Runs after the new spelling of a case-only rename was uploaded and decides what the old spelling is.
   * Two distinct entries prove a case-sensitive target, so the old path is a real orphan. A single entry
   * is the file that was just refreshed: it is only renamed in place, never deleted.
   */
  private async settleCaseRename(
    transport: RemoteSyncTransport,
    targetDir: string,
    pair: CaseRename
  ): Promise<{ orphan?: string; kept?: string }> {
    if (!transport.listNames) return { kept: "transport cannot list entry names" };
    const from = pair.from.split("/");
    const to = pair.to.split("/");
    for (let index = 0; index < to.length; index++) {
      if (from[index] === to[index]) continue;
      const parent = to.slice(0, index).join("/");
      const names = await transport.listNames(targetDir, parent);
      const hasOld = names.includes(from[index]);
      if (names.includes(to[index])) {
        if (hasOld) return { orphan: [...to.slice(0, index), ...from.slice(index)].join("/") };
        continue;
      }
      if (!hasOld) return { kept: "neither spelling is listed" };
      if (!transport.renameEntry) return { kept: "transport cannot rename entries" };
      await transport.renameEntry(targetDir, parent, from[index], to[index]);
      // A rename that reports success is not proof: the listing must show the new spelling and not the old one.
      const renamed = await transport.listNames(targetDir, parent);
      if (!renamed.includes(to[index]) || renamed.includes(from[index])) return { kept: "the rename did not change the listing" };
    }
    return {};
  }

  /**
   * Alias for `calculatePlan`.
   */
  public async createPlan(
    sourceDir: string,
    targetDir: string,
    options?: DeltaSyncOptions
  ): Promise<CaseAwareSyncPlan> {
    return this.calculatePlan(sourceDir, targetDir, options);
  }

  /**
   * Alias for `calculatePlan`.
   */
  public async computePlan(
    sourceDir: string,
    targetDir: string,
    options?: DeltaSyncOptions
  ): Promise<CaseAwareSyncPlan> {
    return this.calculatePlan(sourceDir, targetDir, options);
  }

  /**
   * Synchronizes `sourceDir` to `targetDir` using SHA256 delta comparison.
   */
  public async syncDirectories(
    sourceDir: string,
    targetDir: string,
    options?: DeltaSyncOptions
  ): Promise<CaseAwareSyncResult> {
    const owner = options?.transport ?? this.defaultTransport;
    return withOperationContext(() => uploadBatch.run({ owner, links: new Map() },
      () => this.syncInternal(sourceDir, targetDir, options)));
  }

  private async syncInternal(
    sourceDir: string,
    targetDir: string,
    options?: DeltaSyncOptions
  ): Promise<CaseAwareSyncResult> {
    const transportForLock = options?.transport ?? this.defaultTransport;
    if (isLocalFilesystem(transportForLock)) assertDisjointLocalPaths(sourceDir, targetDir);
    const release = options?.dryRun ? () => {} : isLocalFilesystem(transportForLock) ? acquireOperationLock(targetDir) : transportForLock.acquireOperation?.() ?? (() => {});
    let releaseSource: (() => void) | undefined;
    try { if (!options?.dryRun) releaseSource = acquireOperationLock(sourceDir); return await this.executeSync(sourceDir, targetDir, options); }
    finally { try { releaseSource?.(); } finally { release(); } }
  }

  private async executeSync(sourceDir: string, targetDir: string, options?: DeltaSyncOptions): Promise<CaseAwareSyncResult> {
    const startTime = Date.now();
    const dryRun = options?.dryRun ?? false;
    const deleteOrphans = options?.deleteOrphans ?? true;
    const transport = options?.transport ?? this.defaultTransport;

    const { plan, targetFiles } = await this.prepareSync(sourceDir, targetDir, {
      ...options,
      deleteOrphans,
    });

    const errors: string[] = [];
    const warnings: string[] = [];
    let uploadedCount = 0;
    let updatedCount = 0;
    let deletedCount = 0;

    if (!dryRun) {
      const written: SyncFileMetadata[] = [];
      for (const item of plan.toUpload) {
        const localFile = path.join(sourceDir, ...item.relativePath.split("/"));
        try {
          await transport.putFile(localFile, targetDir, item.relativePath, item);
          written.push(item);
          uploadedCount += 1;
        } catch (err) {
          errors.push(`Failed to upload ${item.relativePath}: ${publicErrorMessage(err)}`);
        }
      }

      for (const item of plan.toUpdate) {
        const localFile = path.join(sourceDir, ...item.relativePath.split("/"));
        try {
          await transport.putFile(localFile, targetDir, item.relativePath, item);
          written.push(item);
          updatedCount += 1;
        } catch (err) {
          errors.push(`Failed to update ${item.relativePath}: ${publicErrorMessage(err)}`);
        }
      }

      if (written.length && transport.verifyTransfers) {
        try {
          await transport.verifyTransfers(targetDir, written, options?.excludePatterns);
        } catch (err) {
          // An unconfirmed batch can have partial writes. Report no verified transfers and leave all old paths alone.
          uploadedCount = updatedCount = 0;
          errors.push(`Transfer verification failed: ${publicErrorMessage(err)}`);
        }
      }

      const transferred = errors.length === 0;
      if (deleteOrphans && transferred) {
        for (const relPath of plan.toDelete) {
          try {
            await transport.deleteFile(targetDir, relPath, targetFiles.get(relPath));
            deletedCount += 1;
          } catch (err) {
            errors.push(`Failed to delete orphan ${relPath}: ${publicErrorMessage(err)}`);
          }
        }
      }

      // Old spellings of case-only renames are touched only after every transfer succeeded.
      if (transferred) {
        for (const pair of plan.caseRenames ?? []) {
          let settled: { orphan?: string; kept?: string };
          try {
            settled = await this.settleCaseRename(transport, targetDir, pair);
          } catch (err) {
            settled = { kept: publicErrorMessage(err) };
          }
          if (settled.kept) {
            warnings.push(`Case-only rename ${pair.from} -> ${pair.to}: content is current, old spelling left in place (${settled.kept})`);
          } else if (settled.orphan !== undefined && deleteOrphans) {
            try {
              await transport.deleteFile(targetDir, settled.orphan, targetFiles.get(pair.from));
              deletedCount += 1;
            } catch (err) {
              errors.push(`Failed to delete orphan ${settled.orphan}: ${publicErrorMessage(err)}`);
            }
          }
        }
      }
    }

    const durationMs = Math.max(1, Date.now() - startTime);

    return {
      plan,
      dryRun,
      uploadedCount,
      updatedCount,
      deletedCount,
      durationMs,
      success: errors.length === 0,
      errors,
      warnings,
    };
  }
}
