import path from "node:path";
import type { AmpClient } from "@amp-manager/amp-client";
import type { AmpDirectoryInventory } from "@amp-manager/sync-engine";
import { isAmpFileLink, type SaveBackupManifest } from "@amp-manager/types";
import { syncEngineMod } from "./workspace-loader.js";

const fold = (name: string) => name.normalize("NFC").toLowerCase();
type Listing = Awaited<ReturnType<AmpClient["listDirectory"]>>;

/** Only an unambiguous directory with the requested spelling can be used in a replacement. */
function present(entries: Listing, directory: string): boolean {
  const name = path.posix.basename(directory);
  const key = fold(name);
  const matches = entries.filter(entry => fold(entry.Filename) === key);
  if (matches.length === 0) return false;
  if (matches.length !== 1 || matches[0].Filename !== name || matches[0].IsDirectory !== true || isAmpFileLink(matches[0])) {
    throw new Error(`Expected a unique remote directory: ${directory}`);
  }
  return true;
}

export function matchesBackup(inventory: AmpDirectoryInventory, backup: SaveBackupManifest): boolean {
  const { directories, files } = inventory;
  const expected = backup.directoryPaths && [...backup.directoryPaths].sort();
  return (!expected || (expected.length === directories.length && expected.every((name, i) => directories[i] === name))) &&
    files.size === backup.totalFiles && files.size === Object.keys(backup.fileHashes).length &&
    [...files].every(([name, file]) => backup.fileHashes[name] === file.sha256);
}

export function matchesInventory(actual: AmpDirectoryInventory, expected: AmpDirectoryInventory): boolean {
  return actual.directories.length === expected.directories.length &&
    actual.directories.every((name, i) => name === expected.directories[i]) &&
    actual.files.size === expected.files.size &&
    [...actual.files].every(([name, file]) => expected.files.get(name)?.sha256 === file.sha256);
}

/** Callers hold the instance lock. Acknowledgements alone cannot establish a directory transition. */
export class RemoteDirectories {
  readonly transport: InstanceType<typeof syncEngineMod.AmpFileManagerTransport>;

  constructor(private readonly client: AmpClient, private readonly instance: string) {
    this.transport = new syncEngineMod.AmpFileManagerTransport({ client, instanceId: instance });
  }

  private siblings(dir: string): Promise<Listing> {
    const parent = path.posix.dirname(dir);
    return this.client.listDirectory(parent === "." ? "" : parent, this.instance);
  }

  async exists(dir: string): Promise<boolean> {
    return present(await this.siblings(dir), dir);
  }

  async create(dir: string): Promise<void> {
    if (await this.exists(dir)) throw new Error(`Remote recovery sibling already exists: ${dir}`);
    await this.client.createDirectory(dir, this.instance);
    if (!await this.exists(dir) || (await this.client.listDirectory(dir, this.instance)).length !== 0) {
      throw new Error(`Remote staging directory creation not confirmed: ${dir}`);
    }
  }

  async move(from: string, to: string, beforeMove?: () => void): Promise<void> {
    if (path.posix.dirname(from) !== path.posix.dirname(to)) throw new Error("Remote replacement paths must be siblings");
    const before = await this.siblings(from);
    if (!present(before, from) || present(before, to)) throw new Error(`Remote move requires a source and a vacant destination: ${from}`);
    beforeMove?.();
    await this.client.renameDirectory(from, path.posix.basename(to), this.instance);
    const after = await this.siblings(from);
    if (present(after, from) || !present(after, to)) throw new Error(`Remote move not confirmed: ${from}`);
  }

  async verifyBackup(dir: string, backup: SaveBackupManifest): Promise<void> {
    if (!await this.exists(dir) || !matchesBackup(await this.transport.listInventory(dir), backup)) {
      throw new Error(`Remote recovery verification failed: ${dir}. Retain archives and sibling directories`);
    }
  }
}
