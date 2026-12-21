import { createDuplicateLookup, withPathOperation, safeRelativePath, quarantineEntries, rollbackQuarantineSession, isQuarantineError, QUARANTINE_MANIFEST_FILENAME } from "@amp-manager/sync-engine";
import * as fs from "node:fs";
import * as path from "node:path";
import * as crypto from "node:crypto";
import type {
  ConflictReport,
  ConflictResolutionPolicy,
  ConflictResolutionResult,
  ModConflict,
} from "@amp-manager/types";
import { compareSemver } from "./jar-inspector.js";

export interface ResolveConflictsOptions {
  dryRun?: boolean;
  quarantineDir?: string;
  sessionId?: string;
}

export interface RollbackResolutionResult {
  sessionId: string;
  restoredCount: number;
  restoredFiles: Array<{
    from: string;
    to: string;
  }>;
}

/**
 * Session directory of each resolution this process ran, so `rollbackResolution(sessionId)` works
 * without the caller repeating where the session went. The journal itself lives on disk in that
 * directory (written by the shared quarantine helper); this is only a pointer to it.
 */
const SESSION_DIRECTORIES = new Map<string, string>();

/**
 * Applies a conflict resolution policy to a scanned `ConflictReport`.
 */
export async function resolveConflicts(
  report: ConflictReport,
  policy: ConflictResolutionPolicy,
  options?: ResolveConflictsOptions
): Promise<ConflictResolutionResult> {
  return options?.dryRun ? resolveConflictsInternal(report, policy, options) : withPathOperation(report.directory, () => resolveConflictsInternal(report, policy, options));
}

async function resolveConflictsInternal(
  report: ConflictReport,
  policy: ConflictResolutionPolicy,
  options?: ResolveConflictsOptions
): Promise<ConflictResolutionResult> {
  const dryRun = options?.dryRun ?? false;
  const sessionId =
    options?.sessionId ??
    `session-${Date.now()}-${crypto.randomBytes(3).toString("hex")}`;

  const duplicateCopies = createDuplicateLookup(report.mods);

  // Map of original file path -> reason for quarantine
  const filesToQuarantine = new Map<string, string>();
  const resolvedConflictIds = new Set<string>();
  // Plans one file for quarantine on behalf of a conflict. A file that is already gone is not
  // planned: nothing is journaled for it, and a conflict none of whose files could be planned
  // is not counted as resolved by this run.
  const planQuarantine = (conflict: ModConflict, filePath: string, reason: string): void => {
    if (!filesToQuarantine.has(filePath) && !fs.existsSync(filePath)) {
      return;
    }
    filesToQuarantine.set(filePath, reason);
    resolvedConflictIds.add(conflict.id);
  };

  for (const conflict of report.conflicts) {
    if (policy === "remove_client_mods") {
      if (conflict.type === "client_only_on_server") {
        const targets = conflict.targetFileToQuarantine ? [conflict.targetFileToQuarantine] : conflict.files;
        for (const target of targets) {
          planQuarantine(conflict, target, `Client-only mod '${conflict.modIds.join(", ")}' removed from server`);
        }
      }
      continue;
    }

    if (conflict.type === "duplicate_id") {
      if (policy !== "keep_newest" && policy !== "keep_oldest" && policy !== "quarantine_all_conflicting") continue;
      const oldest = policy === "keep_oldest";
      const [keep, ...others] = duplicateCopies(conflict.files).sort((a, b) => {
        const cmp = oldest ? compareSemver(a.version, b.version) : compareSemver(b.version, a.version);
        return cmp || a.filePath.localeCompare(b.filePath);
      });
      for (const other of others) {
        planQuarantine(conflict, other.filePath,
          `Duplicate mod '${conflict.modIds[0]}': keeping ${oldest ? "oldest" : "newest"} (${keep.version}), quarantining ${other.version}`);
      }
    } else if (policy === "quarantine_all_conflicting" && conflict.targetFileToQuarantine) {
      // Only the offending file may move. Dependencies named in a conflict can be shared.
      planQuarantine(conflict, conflict.targetFileToQuarantine,
        `Quarantined conflicting JAR for ${conflict.type}: ${conflict.description}`);
    }
  }

  // Also check if any other conflicts were incidentally resolved by quarantining their offending file(s)
  for (const conflict of report.conflicts) {
    if (resolvedConflictIds.has(conflict.id)) continue;
    if (
      conflict.targetFileToQuarantine &&
      filesToQuarantine.has(conflict.targetFileToQuarantine)
    ) {
      resolvedConflictIds.add(conflict.id);
    } else if (
      conflict.files.length > 0 &&
      conflict.files.every((f) => filesToQuarantine.has(f))
    ) {
      resolvedConflictIds.add(conflict.id);
    }
  }

  // One call for the whole plan: the shared helper mirrors each file's path under the mods
  // directory inside `<quarantineDir>/<sessionId>`, validates containment and links, hashes and
  // journals everything before the first move, and returns the identical plan on a dry run.
  // A QuarantineError propagates unchanged so the caller can journal a partial run.
  const requests = Array.from(filesToQuarantine, ([from, reason]) => ({ from, reason }));
  const quarantineRoot = options?.quarantineDir
    ? path.resolve(options.quarantineDir)
    : path.join(path.resolve(report.directory), "CONFLICTS");
  let quarantineDir = path.join(quarantineRoot, sessionId);
  let movedFiles: ConflictResolutionResult["movedFiles"] = [];
  if (requests.length > 0) {
    try {
      const outcome = await quarantineEntries(requests, {
        modsDir: report.directory,
        sessionId,
        quarantineDir: options?.quarantineDir,
        policy,
        gameFamily: "minecraft",
        dryRun,
      });
      quarantineDir = outcome.quarantineDir;
      movedFiles = outcome.movedFiles;
    } catch (error) {
      // A run that stopped part-way left a journal behind: remember where, so the moves that did
      // happen can be rolled back by session ID alone.
      if (isQuarantineError(error) && error.phase === "move") {
        SESSION_DIRECTORIES.set(sessionId, error.quarantineDir);
      }
      throw error;
    }
    if (!dryRun) {
      SESSION_DIRECTORIES.set(sessionId, quarantineDir);
    }
  }

  const remainingConflicts: ModConflict[] = report.conflicts.filter(
    (c) => !resolvedConflictIds.has(c.id)
  );

  return {
    sessionId,
    policy,
    dryRun,
    quarantineDir,
    resolvedConflicts: resolvedConflictIds.size,
    movedFiles,
    remainingConflicts,
  };
}

/**
 * Rolls back a previous conflict resolution session by moving quarantined JARs back to `modsDir`.
 */
export async function rollbackResolution(
  sessionId: string,
  quarantineDir?: string,
  modsDir?: string
): Promise<RollbackResolutionResult> {
  safeRelativePath(sessionId);
  if (sessionId.includes("/")) throw new Error("Invalid quarantine session ID");
  // The session directory this process recorded wins while its journal is still there;
  // otherwise the journal is looked up where the caller says it is.
  const known = SESSION_DIRECTORIES.get(sessionId);
  const knownHasJournal =
    known !== undefined && fs.existsSync(path.join(known, QUARANTINE_MANIFEST_FILENAME));
  if (!knownHasJournal && !quarantineDir && !modsDir) {
    throw new Error("No matching quarantine move journal; manual recovery required");
  }
  const restored = await rollbackQuarantineSession(
    sessionId,
    knownHasJournal ? { quarantineDir: known, modsDir } : { quarantineDir, modsDir }
  );
  SESSION_DIRECTORIES.delete(sessionId);
  return {
    sessionId: restored.sessionId,
    restoredCount: restored.restoredCount,
    restoredFiles: restored.restoredFiles,
  };
}
