import { SecretRecoveryStore } from "./secret-recovery-store.js";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import type {
  ActionHistoryEntry,
  ActionStatus,
  ActionType,
  GameFamilyId,
  SaveBackupManifest,
} from "@amp-manager/types";
import { publicErrorMessage } from "@amp-manager/amp-client";
import type { SaveBackupManager as SaveBackupManagerType } from "@amp-manager/sync-engine";
import { syncEngineMod } from "./workspace-loader.js";

const { SaveBackupManager, atomicWriteFile, acquireOperationLock, assertSafeTarget } = syncEngineMod;

export type RecordActionInput = Omit<
  ActionHistoryEntry,
  "actionId" | "timestamp"
> & {
  actionId?: string;
  timestamp?: string;
};

export interface ActionHistoryFilter {
  last?: number;
  type?: ActionType | "all";
  status?: ActionStatus | "all";
  instanceId?: string;
  gameFamily?: GameFamilyId;
}

export interface RollbackActionOptions {
  saveManager?: SaveBackupManagerType;
  /** Operator override for a rollback claim left behind by an interrupted rollback, after verifying the target. */
  takeOverClaim?: boolean;
}

export interface RollbackActionResult {
  success: boolean;
  actionId: string;
  message: string;
  restoredPath?: string;
  /** False when the restore completed but the ledger could not record it; the action then stays claimed. */
  ledgerUpdated?: boolean;
}

interface RollbackClaim { owner: string; pid: number; claimedAt: string }

function assertLedgerEntry(entry: ActionHistoryEntry, ids: ReadonlySet<string>): void {
  if (!entry || typeof entry.actionId !== "string" || !entry.actionId || ids.has(entry.actionId)
    || typeof entry.timestamp !== "string" || !Number.isFinite(Date.parse(entry.timestamp))
    || typeof entry.type !== "string" || typeof entry.description !== "string"
    || !["success", "failure", "pending", "rolled_back"].includes(entry.status)) {
    throw new Error("Invalid or duplicate action history entry");
  }
}

/** Parse a private journal without opening a writable ledger, reconciling pins or migrating snapshots.
 * Internal only. Callers must project the fields they need before displaying any journal information. */
export function readActionEntries(historyFilePath: string): ActionHistoryEntry[] {
  const parsed: unknown = JSON.parse(syncEngineMod.stripBom(fs.readFileSync(historyFilePath, "utf8")));
  const rows = Array.isArray(parsed) ? parsed : (parsed as { entries?: unknown } | null)?.entries;
  if (!Array.isArray(rows)) throw new Error("Expected a history array or an object containing entries");
  const ids = new Set<string>();
  for (const entry of rows) {
    assertLedgerEntry(entry, ids);
    ids.add(entry.actionId);
  }
  return rows;
}

/** A saved absolute stem may identify a published sidecar and archive pair. */
function recordedBackupReference(value: string): string {
  if (value.endsWith(".tar.gz") || value.endsWith(".manifest.json")) return path.resolve(value);
  if (fs.existsSync(`${value}.manifest.json`) || fs.existsSync(`${value}.tar.gz`)) return path.resolve(value + ".tar.gz");
  return value;
}

/**
 * Persistent and in-memory transactional ledger for tracking AMP Manager actions,
 * audits, and automated or manual rollbacks across all game families.
 */
export class ActionLedger {
  private readonly historyFilePath?: string;
  private readonly maxEntries: number;
  private entries: ActionHistoryEntry[] = [];
  private readonly secretStore: SecretRecoveryStore;
  /** Entries the running transaction created or changed: the only pins it has to bring in line. */
  private readonly touched = new Set<string>();
  private revision = 0;

  /** Local commit counter for invalidating readers without exposing any recovery data. */
  public get changeRevision(): number { return this.revision; }

  constructor(historyFilePath?: string, maxEntries = 1000) {
    this.historyFilePath = historyFilePath
      ? path.resolve(historyFilePath)
      : undefined;
    this.maxEntries = maxEntries > 0 ? maxEntries : 1000;
    this.secretStore = new SecretRecoveryStore(this.historyFilePath ? `${this.historyFilePath}.recovery` : undefined);
    this.loadFromDisk();
    // Full reconcile, once: repairs missing pins and writes nothing when they are already in line.
    this.syncPins(this.entries);
    if (process.env.AMP_CREDENTIALS_SECRET && this.entries.some(entry => entry.rollbackData?.previousConfigContent !== undefined || entry.details?.updates)) this.transaction(() => {});
  }

  /** A file-backed ledger encrypts snapshots with the external key; without it legacy plaintext rows are left as they are. */
  private canEncryptSnapshots(): boolean {
    return !this.historyFilePath || Boolean(process.env.AMP_CREDENTIALS_SECRET);
  }

  /** Keyless part of securing an entry: safe to run on every row of every transaction. */
  private redactEntry(entry: ActionHistoryEntry): void {
    entry.details ??= {};
    entry.details.operationOwner ??= syncEngineMod.operationToken();
    const rb = entry.rollbackData;
    if (rb?.type === "config_snapshot") {
      if (entry.dryRun) delete entry.rollbackData;
      else if (rb.previousConfigExisted === false) delete rb.previousConfigContent;
    }
    if (entry.details?.updates) {
      entry.details.updatedKeys = Object.keys(entry.details.updates as object);
      delete entry.details.updates;
    }
  }

  /** Moves a plaintext configuration snapshot into the encrypted recovery store. Throws without the recovery key. */
  private encryptSnapshot(entry: ActionHistoryEntry): void {
    const rb = entry.rollbackData;
    if (rb?.type !== "config_snapshot" || rb.previousConfigContent === undefined) return;
    // redactEntry assigns the current owner before any snapshot is stored.
    rb.previousConfigSnapshotId = this.secretStore.put(rb.previousConfigContent, String(entry.details!.operationOwner));
    delete rb.previousConfigContent;
  }

  /** An entry being written must never reach disk with a plaintext snapshot: no key, no write. */
  private secureEntry(entry: ActionHistoryEntry): void {
    this.redactEntry(entry);
    this.encryptSnapshot(entry);
  }

  public publicAction(entry: ActionHistoryEntry): ActionHistoryEntry {
    const safe = structuredClone(entry);
    if (safe.rollbackData) delete safe.rollbackData.previousConfigContent;
    if (safe.details?.updates) { safe.details.updatedKeys = Object.keys(safe.details.updates as object); delete safe.details.updates; }
    return safe;
  }

  private loadFromDisk(): void {
    if (!this.historyFilePath) return;
    if (!fs.existsSync(this.historyFilePath)) {
      if (this.entries.length) throw new Error("Action ledger disappeared. Restore the original journal before continuing.");
      return;
    }
    try {
      this.entries = readActionEntries(this.historyFilePath);
    } catch (err) {
      throw new Error(`Cannot load action ledger ${this.historyFilePath}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /** One pins lock for the whole batch; only pins whose content changes are written. */
  private syncPins(entries: ActionHistoryEntry[], statusOf: (entry: ActionHistoryEntry) => string = entry => entry.status, removed: string[] = []): void {
    if (!this.historyFilePath || (!entries.length && !removed.length)) return;
    syncEngineMod.syncRecoveryPins(this.historyFilePath, entries.map(entry => ({
      actionId: entry.actionId, status: statusOf(entry), owner: String(entry.details?.operationOwner ?? ""),
      values: { rollbackData: entry.rollbackData, recovery: entry.details?.recovery, stagingRecovery: entry.details?.stagingRecovery },
    })), removed);
  }

  /** `committed` is each action's status in the ledger file before this transaction. */
  private persistToDisk(committed: Map<string, string>): void {
    if (!this.historyFilePath) {
      return;
    }
    const changed = this.entries.filter(entry => this.touched.has(entry.actionId));
    // Before the ledger is written a pin may only become stricter: a status this transaction is about to
    // commit is pinned as pending, so a failed write can never have released evidence the ledger still needs.
    this.syncPins(changed, entry => entry.status === committed.get(entry.actionId) || (!committed.has(entry.actionId) && entry.status !== "rolled_back") ? entry.status : "pending");
    atomicWriteFile(this.historyFilePath, JSON.stringify(this.entries, null, 2));
    const kept = new Set(this.entries.map(entry => entry.actionId));
    // An entry recorded and evicted by the same transaction was pinned above too.
    this.syncPins(changed, undefined, [...new Set([...committed.keys(), ...this.touched])].filter(actionId => !kept.has(actionId)));
  }

  private transaction<T>(fn: () => T): T {
    const release = this.historyFilePath ? acquireOperationLock(this.historyFilePath) : () => {};
    const previous = structuredClone(this.entries);
    this.touched.clear();
    try {
      this.loadFromDisk();
      const committed = new Map(this.entries.map(entry => [entry.actionId, entry.status as string]));
      const value = fn();
      // Legacy plaintext snapshots are migrated when the key is available and otherwise left alone, so one
      // unmigrated row cannot stop unrelated writes. New entries are secured by their writer (recordAction).
      const encrypt = this.canEncryptSnapshots();
      for (const entry of this.entries) { this.redactEntry(entry); if (encrypt) this.encryptSnapshot(entry); }
      this.persistToDisk(committed);
      if (this.touched.size > 0) this.revision++;
      return value;
    } catch (err) { this.entries = previous; throw err; }
    finally { this.touched.clear(); release(); }
  }

  private generateActionId(): string {
    return `act-${Date.now()}-${crypto.randomBytes(4).toString("hex")}`;
  }

  /**
   * Records a new `ActionHistoryEntry` in the ledger and persists to disk if configured.
   */
  public recordAction(entry: RecordActionInput): ActionHistoryEntry {
    const input = structuredClone(entry);
    const fullEntry: ActionHistoryEntry = {
      ...input,
      details: { ...input.details, operationOwner: syncEngineMod.operationToken() },
      actionId: entry.actionId ?? this.generateActionId(),
      timestamp: entry.timestamp ?? new Date().toISOString(),
    };

    return this.transaction(() => {
      assertLedgerEntry(fullEntry, new Set(this.entries.map(row => row.actionId)));
      this.secureEntry(fullEntry);
      this.entries.push(fullEntry);
      this.touched.add(fullEntry.actionId);
      // Never evict pending recovery records or actions with rollback data.
      const disposable = this.entries.filter(e => e.status !== "pending" && !e.rollbackData && !e.details?.recovery);
      const remove = new Set(disposable.slice(0, Math.max(0, this.entries.length - this.maxEntries)).map(e => e.actionId));
      this.entries = this.entries.filter(e => !remove.has(e.actionId));
      return structuredClone(fullEntry);
    });
  }

  /**
   * Returns action history entries matching the optional filter criteria.
   */
  public getHistory(filter?: ActionHistoryFilter): ActionHistoryEntry[] {
    this.loadFromDisk();
    let result = this.entries.map(entry => this.publicAction(entry));

    if (filter) {
      if (filter.type && filter.type !== "all") {
        result = result.filter((e) => e.type === filter.type);
      }
      if (filter.status && filter.status !== "all") {
        result = result.filter((e) => e.status === filter.status);
      }
      if (filter.instanceId) {
        result = result.filter((e) => e.instanceId === filter.instanceId);
      }
      if (filter.gameFamily) {
        result = result.filter((e) => e.gameFamily === filter.gameFamily);
      }
      if (filter.last !== undefined && filter.last > 0) {
        result = result.slice(-filter.last);
      }
    }

    return result;
  }

  /**
   * Looks up a single action entry by its `actionId`.
   */
  public getAction(actionId: string): ActionHistoryEntry | null {
    this.loadFromDisk();
    return structuredClone(this.entries.find((e) => e.actionId === actionId) ?? null);
  }

  /**
   * Updates the status and optional details of an existing action in the ledger.
   */
  public updateActionStatus(
    actionId: string,
    status: ActionStatus,
    details?: Record<string, unknown>
  ): ActionHistoryEntry | null {
    return this.transaction(() => {
      const entry = this.entries.find(e => e.actionId === actionId);
      if (!entry) return null;
      if (!["success", "failure", "pending", "rolled_back"].includes(status)) throw new Error("Invalid action status");
      entry.status = status;
      if (details) entry.details = { ...(entry.details ?? {}), ...structuredClone(details) };
      this.touched.add(actionId);
      return structuredClone(entry);
    });
  }

  /** A verified entry restore supersedes only deployments nested in that acceptance operation.
   * Commit them together so an interrupted write cannot leave a deploy available for a second rollback. */
  public completeAcceptance(actionId: string): void {
    this.transaction(() => {
      const index = this.entries.findIndex(entry => entry.actionId === actionId);
      const parent = this.entries[index];
      if (!parent || parent.type !== "test" || parent.status !== "pending" || parent.details?.kind !== "acceptance") {
        throw new Error("Pending acceptance journal changed before cleanup could be recorded");
      }
      const owner = parent.details.operationOwner;
      for (const child of this.entries.slice(index + 1)) {
        if (child.instanceId !== parent.instanceId || !owner || child.details?.operationOwner !== owner) continue;
        if (child.details.kind === "acceptance") break;
        if (child.type !== "deploy" || child.dryRun) continue;
        child.status = "rolled_back";
        child.details.restoredByAcceptance = actionId;
        this.touched.add(child.actionId);
      }
      parent.status = "rolled_back";
      parent.details.cleanupVerified = true;
      this.touched.add(actionId);
    });
  }

  /** Compare a backup with its original ledger entry, for preview and for the installer.
   * Legacy folder backups did not carry a digest and continue through the conversion path. */
  public async verifySaveRollback(action: ActionHistoryEntry, manager: SaveBackupManagerType): Promise<SaveBackupManifest | undefined> {
    const rb = action.rollbackData, details = action.details;
    if (rb?.type !== "save_backup" || details?.archiveSha256 === undefined) return undefined;
    if (!rb.backupPath || !rb.targetPath) throw new Error("Missing recorded save snapshot paths");
    const report = await manager.verifyBackupIntegrity(recordedBackupReference(rb.backupPath));
    const original = report.manifest;
    if (!report.valid || !original) throw new Error("Unusable recorded save snapshot: " + report.errors.join("; "));
    syncEngineMod.assertRestoreTarget(rb.targetPath, report);
    if (original.archiveSha256 !== details.archiveSha256 || original.backupId !== details.backupId
        || original.totalFiles !== details.totalFiles || original.sourcePath !== rb.targetPath
        || (details.sourceKind !== undefined && original.sourceKind !== details.sourceKind)) {
      throw new Error("Backup does not match the recorded save snapshot");
    }
    return original;
  }

  /**
   * Rolls back a previously recorded action (`save_backup`, `conflict_quarantine`, or `config_snapshot`),
   * marks the target action as `rolled_back`, and records a `rollback` entry in the ledger.
   */
  public async rollbackAction(
    actionId: string,
    options?: RollbackActionOptions
  ): Promise<RollbackActionResult> {
    return syncEngineMod.withOperationContext(() => this.rollbackActionInternal(actionId, options));
  }

  private async rollbackActionInternal(
    actionId: string,
    options?: RollbackActionOptions
  ): Promise<RollbackActionResult> {
    const refusal = (entry: ActionHistoryEntry | null | undefined): string | undefined => {
      if (!entry) return `Action '${actionId}' was not found in the ledger.`;
      if (entry.dryRun) return "Dry-run actions have no changes to roll back";
      if (entry.status === "rolled_back") return `Action '${actionId}' has already been rolled back.`;
      if (!entry.rollbackData) return `Action '${actionId}' does not have rollbackData attached.${entry.details?.kind === "local_deployment" || entry.details?.kind === "acceptance" || entry.details?.transport === "amp" ? " It is a deployment record: use its recover() entry point." : ""}`;
      if (entry.rollbackData.type === "config_snapshot" && entry.details?.applied === false) return "This configuration patch was never installed";
      const claim = entry.details?.rollbackClaim as RollbackClaim | undefined;
      if (claim && !options?.takeOverClaim) return `Action '${actionId}' is already being rolled back (claimed ${claim.claimedAt} by process ${claim.pid}). If that rollback was interrupted, verify the target and retry with takeOverClaim.`;
      return undefined;
    };
    const early = refusal(this.getAction(actionId));
    if (early) return { success: false, actionId, message: early };

    // The status check and the claim are one ledger transaction (file lock + reload), so two callers,
    // in this process or another, cannot both pass the check and restore twice.
    let action: ActionHistoryEntry; let previousStatus: ActionStatus;
    try {
      const claimed = this.transaction(() => {
        const entry = this.entries.find(e => e.actionId === actionId);
        if (!entry) return { refused: "Action not found" };
        const refused = refusal(entry);
        if (refused) return { refused };
        const status = entry.status;
        entry.details = { ...(entry.details ?? {}), rollbackClaim: { owner: syncEngineMod.operationToken(), pid: process.pid, claimedAt: new Date().toISOString() } satisfies RollbackClaim };
        this.touched.add(actionId);
        return { entry: structuredClone(entry), status };
      });
      if (!claimed.entry) return { success: false, actionId, message: claimed.refused };
      action = claimed.entry; previousStatus = claimed.status;
    } catch (err) {
      return { success: false, actionId, message: `Rollback of '${actionId}' was not started: the ledger could not record the claim (${err instanceof Error ? err.message : String(err)}). Nothing was restored.` };
    }
    const rb = action.rollbackData!;

    let restoredPath: string | undefined;
    let message = "";
    try {
      if (rb.type === "save_backup") {
        if (!rb.backupPath || !rb.targetPath) {
          throw new Error(
            "save_backup rollback requires both backupPath and targetPath."
          );
        }

        const reference = recordedBackupReference(rb.backupPath);
        const resolvedBackup = path.resolve(reference);
        const resolvedTarget = assertSafeTarget(rb.targetPath);
        const hasManifestOrArchive = reference.endsWith(".tar.gz") || reference.endsWith(".manifest.json");
        // Bare backup IDs are resolved by the selected manager.
        if (path.isAbsolute(reference) || fs.existsSync(resolvedBackup)) assertSafeTarget(resolvedBackup);
        const saveManager =
          options?.saveManager ??
          new SaveBackupManager(path.dirname(resolvedBackup));

        const expectedManifest = await this.verifySaveRollback(action, saveManager);
        if (hasManifestOrArchive) {
          const restoreRes = await saveManager.restoreBackup({
            backupIdOrPath: resolvedBackup,
            expectedManifest,
            targetPath: resolvedTarget,
            backupDir: path.dirname(resolvedBackup),
          });
          restoredPath = restoreRes.targetPath;
          message = `Restored save backup '${restoreRes.backupId}' (${restoreRes.restoredFiles} files) to '${restoredPath}'.`;
        } else if (fs.existsSync(resolvedBackup)) {
          const converted = await saveManager.createBackup({ sourcePath: resolvedBackup, backupDir: path.join(path.dirname(resolvedBackup), ".amp-rollback-archives") });
          const restored = await saveManager.restoreBackup({ backupIdOrPath: converted.archivePath, expectedManifest: converted, targetPath: resolvedTarget });
          restoredPath = restored.targetPath;
          message = `Restored legacy backup through a verified archive to '${restoredPath}'.`;
        } else {
          // Try resolving via SaveBackupManager by backupId in target's backup folder
          const restoreRes = await saveManager.restoreBackup({
            backupIdOrPath: rb.backupPath,
            expectedManifest,
            targetPath: resolvedTarget,
          });
          restoredPath = restoreRes.targetPath;
          message = `Restored save backup '${restoreRes.backupId}' to '${restoredPath}'.`;
        }
      } else if (rb.type === "conflict_quarantine") {
        if (!rb.targetPath || !rb.backupPath || !rb.sessionId || !Array.isArray(action.details?.movedFiles)) {
          throw new Error("Quarantine recovery requires recorded roots, session and move journal; manual recovery required");
        }
        assertSafeTarget(rb.targetPath); assertSafeTarget(rb.backupPath);
        const restoredCount = await syncEngineMod.restoreQuarantineJournal(
          rb.targetPath, rb.backupPath, action.details.movedFiles as import("@amp-manager/sync-engine").QuarantineMove[]
        );
        restoredPath = path.resolve(rb.targetPath);
        message = `Restored ${restoredCount} recorded quarantine entries for session '${rb.sessionId}'; quarantine evidence retained.`;
      } else if (rb.type === "config_snapshot") {
        if (!rb.targetPath) {
          throw new Error(
            "config_snapshot rollback requires targetPath."
          );
        }

        const resolvedTarget = assertSafeTarget(rb.targetPath);
        // Checked before the target lock is taken: the legacy file form is the only one that reads through backupPath.
        const backupFile = rb.previousConfigExisted !== false && !rb.previousConfigSnapshotId && rb.previousConfigContent === undefined && rb.backupPath ? assertSafeTarget(rb.backupPath) : undefined;
        const release = acquireOperationLock(resolvedTarget);
        try {
          if (fs.existsSync(resolvedTarget) && !fs.lstatSync(resolvedTarget).isFile()) {
            throw new Error("A configuration rollback requires a regular file target");
          }
          if (rb.previousConfigExisted === false) {
            if (fs.existsSync(resolvedTarget)) await fs.promises.rename(resolvedTarget, `${resolvedTarget}.previous-${crypto.randomUUID()}`);
          } else if (rb.previousConfigSnapshotId) {
            atomicWriteFile(resolvedTarget, this.secretStore.get(rb.previousConfigSnapshotId));
          } else if (rb.previousConfigContent !== undefined) {
            throw new Error("Legacy plaintext snapshot requires migration with AMP_CREDENTIALS_SECRET before recovery");
          } else if (backupFile && fs.existsSync(backupFile)) {
            atomicWriteFile(resolvedTarget, await fs.promises.readFile(backupFile));
          } else throw new Error(`No config snapshot available for '${actionId}'`);
          restoredPath = resolvedTarget;
          message = `Restored previous configuration state of '${resolvedTarget}'.`;
        } finally { release(); }
      } else if (rb.type === "sync_manifest") {
        if (!rb.backupPath || !rb.targetPath) {
          throw new Error(
            "sync_manifest rollback requires both backupPath and targetPath."
          );
        }
        const resolvedBackup = assertSafeTarget(rb.backupPath);
        const resolvedTarget = assertSafeTarget(rb.targetPath);
        const saveManager = options?.saveManager ?? new SaveBackupManager();
        if (!fs.existsSync(resolvedBackup)) throw new Error(`Sync backup does not exist: ${resolvedBackup}`);
        const converted = await saveManager.createBackup({ sourcePath: resolvedBackup, backupDir: path.join(path.dirname(resolvedBackup), ".amp-rollback-archives") });
        await saveManager.restoreBackup({ backupIdOrPath: converted.archivePath, expectedManifest: converted, targetPath: resolvedTarget });
        restoredPath = resolvedTarget;
        message = `Restored sync snapshot through a verified archive to '${resolvedTarget}'.`;
      } else {
        throw new Error(
          `Unsupported rollbackData type '${String((rb as { type?: unknown }).type)}'.`
        );
      }

    } catch (err) {
      const errorMsg = publicErrorMessage(err);
      // The restore did not complete: give the claim back so the rollback can be retried. Ledger trouble here
      // must not replace the restore error, so both writes are best effort.
      try { this.updateActionStatus(actionId, previousStatus, { rollbackClaim: undefined }); } catch { /* the claim stays; takeOverClaim releases it */ }
      try {
        this.recordAction({
          type: "rollback",
          instanceId: action.instanceId,
          gameFamily: action.gameFamily,
          description: `Failed to roll back action ${actionId}: ${errorMsg}`,
          status: "failure",
          details: {
            rolledBackActionId: actionId,
            error: errorMsg,
          },
        });
      } catch { /* reported to the caller below */ }

      return {
        success: false,
        actionId,
        message: `Rollback failed for action '${actionId}': ${errorMsg}`,
      };
    }

    // The restore is done. From here a ledger failure is reported as such, never as a failed restore, and the
    // claim written above stays in place so the action cannot be rolled back a second time.
    let ledgerProblem: string | undefined;
    try {
      // Mark the original action as rolled_back
      this.updateActionStatus(actionId, "rolled_back", {
        rolledBackAt: new Date().toISOString(),
        restoredPath,
        rollbackClaim: undefined,
      });
    } catch (err) {
      ledgerProblem = `the restore completed but the ledger could not be updated (${err instanceof Error ? err.message : String(err)}); the action stays claimed and will not be rolled back again`;
    }
    if (!ledgerProblem) {
      try {
        // Record a dedicated rollback action entry in the ledger
        this.recordAction({
          type: "rollback",
          instanceId: action.instanceId,
          gameFamily: action.gameFamily,
          description: `Rolled back action ${actionId} (${rb.type}): ${message}`,
          status: "success",
          details: {
            rolledBackActionId: actionId,
            rollbackType: rb.type,
            restoredPath,
          },
        });
      } catch (err) {
        ledgerProblem = `the action is marked rolled back but its rollback entry could not be recorded (${err instanceof Error ? err.message : String(err)})`;
      }
    }

    return {
      success: true,
      actionId,
      message: ledgerProblem ? `${message} WARNING: ${ledgerProblem}.` : message,
      restoredPath,
      ...(ledgerProblem ? { ledgerUpdated: false } : {}),
    };
  }
}
