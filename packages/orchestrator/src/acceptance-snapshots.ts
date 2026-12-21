import fs from "node:fs";
import path from "node:path";
import type { SaveBackupManifest, ServerProfile } from "@amp-manager/types";
import { remoteDirectory } from "./remote-deployment.js";
import { syncEngineMod } from "./workspace-loader.js";

export interface EntrySnapshot {
  target: string;
  remote: boolean;
  backup: SaveBackupManifest;
  staged?: string;
  previous?: string;
  /** Incomplete uploads kept for operator review and remote retention. */
  abandoned?: string[];
}

interface EntryTarget {
  role: "staging" | "mods" | "save";
  target: string;
  remote: boolean;
}

/** Call only after checking the profile. Keep the three roles distinct even for a mounted server. */
export function entryTargets(profile: ServerProfile): EntryTarget[] {
  const remote = profile.transport === "amp";
  const serverPath = remote ? remoteDirectory : syncEngineMod.assertSafeTarget;
  return [
    { role: "staging", target: syncEngineMod.assertSafeTarget(profile.paths.localStagingMods!), remote: false },
    { role: "mods", target: serverPath(profile.paths.remoteMods!), remote },
    { role: "save", target: serverPath(profile.paths.remoteSavePath!), remote },
  ];
}

const localKey = syncEngineMod.canonicalLocalPath;
const targetKey = (item: { remote: boolean; target: string }) => item.remote ? "amp:" + remoteDirectory(item.target) : "local:" + localKey(item.target);

export function assertSameEntryProfile(recorded: ServerProfile, selected: ServerProfile): void {
  const targets = entryTargets(selected);
  if (recorded.amp!.instanceId !== selected.amp!.instanceId
      || syncEngineMod.controllerEndpoint(recorded.amp!.apiUrl) !== syncEngineMod.controllerEndpoint(selected.amp!.apiUrl)
      || recorded.transport !== selected.transport || recorded.gameFamily !== selected.gameFamily
      || localKey(recorded.paths.localBackupDir!) !== localKey(selected.paths.localBackupDir!)
      || entryTargets(recorded).some((target, index) => targetKey(target) !== targetKey(targets[index]))) {
    throw new Error("Recovery action does not match the selected staging instance and paths");
  }
}

function checkSiblings(item: EntrySnapshot, target: string): void {
  const seen = new Set<string>();
  const check = (name: string, kind: "staged" | "previous") => {
    const prefix = target + ".acceptance-" + kind + "-";
    if (!item.remote || typeof name !== "string" || !name.startsWith(prefix) || seen.has(name)
        || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(name.slice(prefix.length))) {
      throw new Error("Invalid acceptance recovery journal sibling");
    }
    seen.add(name);
  };
  if (item.staged !== undefined) check(item.staged, "staged");
  if (item.previous !== undefined) check(item.previous, "previous");
  if (item.abandoned !== undefined && !Array.isArray(item.abandoned)) throw new Error("Invalid abandoned snapshot list");
  for (const name of item.abandoned ?? []) check(name, "staged");
}

/** Validate the full set before taking a single path from the journal as a restore destination. */
export function assertEntrySnapshots(profile: ServerProfile, actionId: string, snapshots: EntrySnapshot[], version: unknown): void {
  const targets = entryTargets(profile);
  if ((version !== undefined && version !== 2) || !Array.isArray(snapshots) || snapshots.length !== targets.length
      || snapshots.filter(item => item?.remote).length !== targets.filter(item => item.remote).length) {
    throw new Error("Incomplete or unsupported acceptance snapshot journal");
  }
  const remaining = new Map(targets.map(item => [targetKey(item), item]));
  const backupDir = localKey(profile.paths.localBackupDir!);
  const archives = new Set<string>();
  for (const item of snapshots) {
    if (!item || typeof item.remote !== "boolean" || typeof item.target !== "string" || !item.backup) throw new Error("Invalid acceptance journal entry");
    const key = targetKey(item), expected = remaining.get(key);
    if (!expected || !remaining.delete(key)) throw new Error("Unknown or duplicate acceptance snapshot target");
    checkSiblings(item, expected.target);
    const backup = item.backup;
    // Older journals predate role-specific IDs. Their local source (or AMP capture directory)
    // and the original archive and sidecar still have to agree with the recorded inventory.
    if (typeof backup.backupId !== "string" || !/^[a-zA-Z0-9_.-]+$/.test(backup.backupId)
        || (version === 2 && backup.backupId !== actionId + "-" + expected.role)
        || backup.sourceKind !== "directory" || backup.gameFamily !== profile.gameFamily
        || typeof backup.sourcePath !== "string" || typeof backup.archivePath !== "string"
        || localKey(path.dirname(backup.archivePath)) !== backupDir || path.basename(backup.archivePath) !== backup.backupId + ".tar.gz"
        || archives.has(localKey(backup.archivePath))) throw new Error("Invalid acceptance backup snapshot");
    archives.add(localKey(backup.archivePath));
    if (item.remote
      ? localKey(path.dirname(backup.sourcePath)) !== backupDir || !path.basename(backup.sourcePath).startsWith("acceptance-capture-")
      : localKey(backup.sourcePath) !== localKey(expected.target)) throw new Error("Acceptance snapshot source does not match its target");
  }
}

export async function verifyEntryArchives(snapshots: EntrySnapshot[], saves: InstanceType<typeof syncEngineMod.SaveBackupManager>): Promise<void> {
  for (const item of snapshots) {
    const verified = await saves.verifySnapshot(item.backup);
    if (!verified.valid) throw new Error("Unusable acceptance snapshot: " + verified.errors.join("; "));
  }
}

export async function verifyLocalDirectories(item: EntrySnapshot): Promise<void> {
  if (!item.backup.directoryPaths) return; // legacy backups recorded files only
  const missing = new Set(item.backup.directoryPaths);
  const mismatch = "Acceptance restored local directory inventory mismatch";
  async function visit(relative: string): Promise<void> {
    for (const entry of await fs.promises.readdir(path.join(item.target, relative), { withFileTypes: true })) {
      if (entry.isSymbolicLink()) throw new Error(mismatch);
      if (!entry.isDirectory()) continue;
      const child = path.posix.join(relative, entry.name);
      if (!missing.delete(child)) throw new Error(mismatch);
      await visit(child);
    }
  }
  await visit("");
  if (missing.size) throw new Error(mismatch);
}
