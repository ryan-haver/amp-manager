import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import type { ActionHistoryEntry, ConflictReport, ConflictResolutionPolicy, DeltaSyncResult, DeploymentPipelineResult, DeploymentPipelineStep, SaveBackupManifest, ServerHealthProbeResult, ServerProfile } from "@amp-manager/types";
import { publicErrorMessage, type AmpClient } from "@amp-manager/amp-client";
import type { DeltaSyncEngine as DeltaSyncEngineType, SaveBackupManager as SaveBackupManagerType } from "@amp-manager/sync-engine";
import type { UniversalHealthProbe as UniversalHealthProbeType } from "@amp-manager/diagnostics";
import { AdapterRegistry } from "./adapter-registry.js";
import { ActionLedger } from "./action-ledger.js";
import { diagnosticsMod, syncEngineMod } from "./workspace-loader.js";
import { ampEntryState, profileProbeOptions, stopAndWait, waitForAmpState, waitForHealth } from "./amp-lifecycle.js";
import { RemoteDeployment, acquireInstanceLock, assertProfileConnection } from "./remote-deployment.js";
import { InjectedHealthFailure, STAGING_EXCLUDES, assertDeploymentTiming, assertDeploymentUnchanged, releaseDeploymentLocks, runConflictStage, sanitiseProfile, writeDeployment } from "./deployment-shared.js";
const { DeltaSyncEngine, SaveBackupManager, acquireOperationLock, assertSafeTarget } = syncEngineMod;
const { UniversalHealthProbe } = diagnosticsMod;

export interface DeploymentPipelineDeps {
  registry?: AdapterRegistry; ledger?: ActionLedger; saveManager?: SaveBackupManagerType;
  deltaSync?: DeltaSyncEngineType; healthProbe?: UniversalHealthProbeType; ampClient?: AmpClient;
}
export interface DeploymentPipelineRunOptions {
  profile: ServerProfile; dryRun?: boolean; autoResolveConflicts?: boolean;
  conflictPolicy?: ConflictResolutionPolicy; skipBackup?: boolean; skipHealthProbe?: boolean;
  /** Test-only fault injection; never exposed as a production tool argument. */
  simulateHealthFailure?: boolean;
  readinessTimeoutMs?: number; pollIntervalMs?: number;
}
export type LocalSnapshotRole = "staging" | "mods" | "save";
export interface LocalRecoverySnapshot { role: LocalSnapshotRole; target: string; existed: boolean; backup?: SaveBackupManifest; mutated: boolean; previousPath?: string; }
type RecoverySnapshot = LocalRecoverySnapshot;
/** `details.kind` of every local deployment record; rollback_action routes these to DeploymentPipeline.recover(). */
export const LOCAL_DEPLOYMENT_KIND = "local_deployment";
export interface LocalDeploymentJournal { kind: typeof LOCAL_DEPLOYMENT_KIND; profile: ServerProfile; wasRunning: boolean; instanceId?: string; recovery: LocalRecoverySnapshot[];
  /** A retry follows the original scope and lifecycle even if the first rollback stopped a running game. */
  rollback?: { restoreSave: boolean; resume: boolean; completed: boolean };
}
export interface LocalDeploymentRecoverOptions {
  /** Also restore the save/world snapshot of a completed deployment. Off by default: it discards everything played since. */
  restoreSave?: boolean;
  readinessTimeoutMs?: number; pollIntervalMs?: number;
}
export interface DeploymentRecoveryResult { success: boolean; actionId: string; message: string; restoredTargets: string[]; saveRestored: boolean; }
export function isLocalDeploymentAction(action: Pick<ActionHistoryEntry, "details"> | null | undefined): boolean {
  return action?.details?.kind === LOCAL_DEPLOYMENT_KIND;
}

/** A stopped server, verified disk snapshots and explicit transport are prerequisites to mutation. */
export class DeploymentPipeline {
  public readonly registry: AdapterRegistry;
  public readonly ledger: ActionLedger;
  public readonly saveManager: SaveBackupManagerType;
  public readonly deltaSync: DeltaSyncEngineType;
  public readonly healthProbe: UniversalHealthProbeType;
  public readonly ampClient?: AmpClient;
  constructor(deps?: DeploymentPipelineDeps) {
    this.registry = deps?.registry ?? new AdapterRegistry();
    this.ledger = deps?.ledger ?? new ActionLedger();
    this.saveManager = deps?.saveManager ?? new SaveBackupManager();
    this.deltaSync = deps?.deltaSync ?? new DeltaSyncEngine();
    this.healthProbe = deps?.healthProbe ?? new UniversalHealthProbe();
    this.ampClient = deps?.ampClient;
  }

  public async run(options: DeploymentPipelineRunOptions): Promise<DeploymentPipelineResult> {
    return syncEngineMod.withOperationContext(() => this.runInternal(options));
  }

  /**
   * Rolls a recorded local deployment back from its own verified snapshots, under the same instance and path
   * locks as a deployment. A completed deployment gets its mods directory back and nothing else unless
   * `restoreSave` is set; an interrupted or failed one gets every target it had started to change.
   */
  public async recover(actionId: string, options: LocalDeploymentRecoverOptions = {}): Promise<DeploymentRecoveryResult> {
    return syncEngineMod.withOperationContext(() => this.recoverInternal(actionId, options));
  }

  private async restoreTarget(item: RecoverySnapshot, id: string, persist: () => void): Promise<void> {
    if (item.backup) {
      const restored = await this.saveManager.restoreBackup({ backupIdOrPath: item.backup.archivePath, expectedManifest: item.backup, targetPath: item.target, lockHeld: true });
      if (restored.previousPath) {
        item.previousPath = restored.previousPath;
        persist();
      }
    } else if (fs.existsSync(item.target)) {
      // No directory existed at entry. Keep the deployment for inspection and never replace a competing copy.
      const failed = assertSafeTarget(`${item.target}.failed-${id}`);
      if (fs.existsSync(failed)) throw new Error("Recovery destination already exists");
      item.previousPath = failed;
      persist();
      syncEngineMod.registerRecoveryArtifact(failed, "previous");
      await fs.promises.rename(item.target, failed);
    }
  }

  private async recoverInternal(actionId: string, options: LocalDeploymentRecoverOptions): Promise<DeploymentRecoveryResult> {
    const action = this.ledger.getAction(actionId);
    if (!action || action.type !== "deploy" || !/^[a-zA-Z0-9_.-]+$/.test(actionId) || action.dryRun || action.status === "rolled_back" || !isLocalDeploymentAction(action)) throw new Error("No recoverable local deployment record");
    const journal = action.details as unknown as LocalDeploymentJournal;
    const profile = journal.profile;
    if (!profile?.paths || profile.transport !== "local" || !Array.isArray(journal.recovery)
        || typeof journal.wasRunning !== "boolean" || profile.amp?.instanceId !== action.instanceId
        || (journal.rollback && (typeof journal.rollback.resume !== "boolean" || typeof journal.rollback.completed !== "boolean" || typeof journal.rollback.restoreSave !== "boolean"))) {
      throw new Error("Invalid local deployment journal");
    }
    const key = syncEngineMod.canonicalLocalPath;
    const recorded: Record<LocalSnapshotRole, string | undefined> = { staging: profile.paths.localStagingMods, mods: profile.paths.remoteMods, save: profile.paths.remoteSavePath };
    const roles = new Set<LocalSnapshotRole>();
    for (const item of journal.recovery) {
      if (!item || !["staging", "mods", "save"].includes(item.role) || roles.has(item.role)
          || typeof item.target !== "string" || !recorded[item.role] || key(item.target) !== key(recorded[item.role]!)
          || typeof item.existed !== "boolean" || typeof item.mutated !== "boolean") throw new Error("Invalid local deployment journal");
      for (const role of roles) syncEngineMod.assertDisjointLocalPaths(item.target, recorded[role]!);
      roles.add(item.role);
      if (item.existed ? typeof item.backup?.archivePath !== "string" || typeof item.backup.sourcePath !== "string"
          || key(item.backup.sourcePath) !== key(item.target) : Boolean(item.backup)) throw new Error("Invalid local deployment journal");
    }
    const completed = journal.rollback?.completed ?? (action.status === "success");
    const restoreSave = options.restoreSave === true || journal.rollback?.restoreSave === true;
    const items = journal.recovery.filter(item => completed ? item.role === "mods" || (item.role === "save" && restoreSave) : item.mutated);
    if (!items.length) throw new Error("The deployment recorded no changed target to restore");
    const instance = profile.amp?.instanceId, client = this.ampClient;
    if (instance && !client) throw new Error("Profile requires an AMP client; refusing unmanaged recovery");
    if (instance) assertProfileConnection(profile, client!);
    if (profile.healthProbe) profileProbeOptions(profile);
    // Everything that can fail without touching the server is checked before it is stopped.
    for (const item of items) {
      if (!item.backup) continue;
      const verified = await this.saveManager.verifySnapshot(item.backup);
      if (!verified.valid) throw new Error(`Recovery snapshot for ${item.target} is unusable: ${verified.errors.join("; ")}`);
    }
    const timeout = options.readinessTimeoutMs ?? 120_000, poll = options.pollIntervalMs ?? 1000;
    assertDeploymentTiming(timeout, poll);
    const releases: Array<() => void> = []; let done = false; let mutated = false;
    try {
      if (instance) releases.push(acquireInstanceLock(profile));
      for (const target of items.map(item => item.target).sort()) releases.push(acquireOperationLock(target));
      assertDeploymentUnchanged(this.ledger, action);
      // A newer deployment may have finished during snapshot verification. Check under the path locks.
      const history = this.ledger.getHistory();
      const targets = new Set(items.map(item => key(item.target)));
      const later = history.slice(history.findIndex(entry => entry.actionId === actionId) + 1).find(entry => entry.type === "deploy" && entry.status === "success" && !entry.dryRun && isLocalDeploymentAction(entry)
        && Array.isArray(entry.details?.recovery) && (entry.details.recovery as LocalRecoverySnapshot[]).some(item => item?.mutated && typeof item.target === "string" && targets.has(key(item.target))));
      if (later) throw new Error(`A later successful deployment (${later.actionId}) changed the same target; roll that one back first`);
      const running = instance ? ampEntryState((await client!.getStatus(instance)).appState) : false;
      const resume = Boolean(instance) && (journal.rollback?.resume ?? (completed ? running : journal.wasRunning));
      journal.rollback = { completed, restoreSave, resume };
      const persist = () => writeDeployment(this.ledger, actionId, "pending", { rollback: journal.rollback, recovery: journal.recovery });
      persist();
      if (running) await stopAndWait(client!, instance!, timeout, poll, () => { mutated = true; });
      mutated = true;
      for (const item of [...items].reverse()) await this.restoreTarget(item, actionId, persist);
      if (resume) {
        await client!.startInstance(instance!); await waitForAmpState(client!, instance!, "Ready", timeout, poll);
        if (profile.healthProbe) await waitForHealth(this.healthProbe, profile, timeout, poll);
      }
      const restoredTargets = items.map(item => item.target), saveRestored = items.some(item => item.role === "save");
      writeDeployment(this.ledger, actionId, "rolled_back", { recoveredAt: new Date().toISOString(), restoredTargets, saveRestored });
      done = true;
      const message = `Restored ${items.map(item => item.role).join(", ")} of deployment ${actionId} from verified snapshots${saveRestored ? "" : "; the save was left untouched"}`;
      try { this.ledger.recordAction({ type: "rollback", instanceId: instance, gameFamily: action.gameFamily, description: `Recovery for ${actionId}`, status: "success", details: { rolledBackActionId: actionId, restoredTargets, saveRestored } }); }
      catch { /* the deployment record above already carries the outcome */ }
      return { success: true, actionId, message, restoredTargets, saveRestored };
    } finally { if (done || !mutated) releaseDeploymentLocks(releases); }
  }

  private async runInternal(options: DeploymentPipelineRunOptions): Promise<DeploymentPipelineResult> {
    if (options.profile?.transport === "amp") return new RemoteDeployment(this).run(options);
    const start = Date.now();
    const profile = options.profile;
    const dryRun = options.dryRun ?? false;
    const deploymentId = `deploy-${Date.now()}-${crypto.randomBytes(4).toString("hex")}`;
    const gameFamily = profile?.gameFamily ?? "generic-amp";
    const steps: DeploymentPipelineStep[] = [];
    const releases: Array<() => void> = [];
    const snapshots: RecoverySnapshot[] = [];
    let conflictReport: ConflictReport | undefined;
    let backupManifest: SaveBackupManifest | undefined;
    let syncResult: DeltaSyncResult | undefined;
    let health: ServerHealthProbeResult | undefined;
    let wasRunning = false;
    let stopped = false;
    let stopAttempted = false;
    let startAttempted = false;
    let stage = 1;
    let rolledBack = false;
    let retainLocks = false;
    const names = ["Pre-flight Validation", "Conflict Detection", "Conflict Resolution", "Graceful Stop", "Verified Recovery Snapshots", "Delta File Sync", "Start and Readiness"];
    const record = (status: DeploymentPipelineStep["status"], message: string, data?: unknown) => {
      steps.push({ stepNumber: stage, name: names[stage - 1], status, durationMs: Math.max(1, Date.now() - start), message, data });
    };
    const result = (success: boolean): DeploymentPipelineResult => ({ deploymentId, profileName: profile?.profileName ?? "unknown", gameFamily, dryRun, success, rolledBack, steps, backupManifest, conflictReport, syncResult, healthProbe: health, totalDurationMs: Math.max(1, Date.now() - start) });
    const instance = profile?.amp?.instanceId;
    const timeout = options.readinessTimeoutMs ?? 120_000, poll = options.pollIntervalMs ?? 1000;

    const stop = async () => {
      stopAttempted = true;
      await this.ampClient!.stopInstance(instance!);
      await waitForAmpState(this.ampClient!, instance!, "Stopped", timeout, poll);
      stopped = true;
    };
    const startServer = async () => {
      startAttempted = true;
      await this.ampClient!.startInstance(instance!);
      await waitForAmpState(this.ampClient!, instance!, "Ready", timeout, poll);
      stopped = false;
    };
    const probe = async () => {
      if (!options.skipHealthProbe && profile.healthProbe) {
        health = await waitForHealth(this.healthProbe, profile, timeout, poll, "Game health probe");
      }
    };
    const journal = () => writeDeployment(this.ledger, deploymentId, "pending", {
      kind: LOCAL_DEPLOYMENT_KIND, profile: sanitiseProfile(profile, "local"), stage, wasRunning, instanceId: instance, recovery: snapshots,
      instruction: "If interrupted, verify instance is stopped before restoring these snapshots. Resolve operation locks only after recovery.",
    });
    const snapshot = async (role: LocalSnapshotRole, target: string, backupDir: string): Promise<RecoverySnapshot> => {
      const item: RecoverySnapshot = { role, target, existed: fs.existsSync(target), mutated: false };
      if (item.existed) {
        item.backup = await this.saveManager.createBackup({ sourcePath: target, backupDir, gameFamily, description: `Recovery for ${deploymentId}` });
        const verified = await this.saveManager.verifySnapshot(item.backup);
        if (!verified.valid) throw new Error(`Snapshot verification failed: ${verified.errors.join("; ")}`);
      }
      snapshots.push(item);
      journal();
      return item;
    };

    // instanceId is an AMP identity (rollback_action locks by it); a profile without an instance records none.
    this.ledger.recordAction({ actionId: deploymentId, type: "deploy", instanceId: instance, gameFamily, description: `${dryRun ? "[DRY-RUN] " : ""}Deployment ${profile?.profileName ?? "unknown"}`, status: "pending", dryRun });
    try {
      assertDeploymentTiming(timeout, poll);
      syncEngineMod.assertProfilePreflight(profile, { apiUrl: this.ampClient?.getApiUrl?.() });
      // Preflight already establishes an enabled profile, an existing staging directory and disjoint trees.
      const source = profile.paths.localStagingMods!;
      const target = profile.paths.remoteMods!;
      const targets = [source, target, profile.paths.remoteSavePath].filter((p): p is string => Boolean(p)).map(assertSafeTarget);
      const backupDir = profile.paths.localBackupDir ?? path.join(path.dirname(path.resolve(target)), ".amp-recovery");
      const checkSave = () => {
        if (profile.paths.remoteSavePath && !options.skipBackup && !fs.existsSync(profile.paths.remoteSavePath)) {
          throw new Error("Configured save path does not exist");
        }
      };
      checkSave();
      if (instance && !this.ampClient) throw new Error("Profile requires an AMP client; refusing unmanaged deployment");
      if (instance && this.ampClient) assertProfileConnection(profile, this.ampClient);
      if (!dryRun) {
        if (instance) releases.push(acquireInstanceLock(profile));
        for (const targetPath of [...targets].sort()) releases.push(acquireOperationLock(targetPath));
        if (instance) {
          wasRunning = ampEntryState((await this.ampClient!.getStatus(instance)).appState);
        }
      }
      const adapter = this.registry.getAdapter(gameFamily);
      for (const file of profile.paths.configFiles ?? []) {
        const validation = await adapter.validateConfig(file, await fs.promises.readFile(file, "utf8"));
        if (!validation.valid) throw new Error(`Invalid configuration: ${file}`);
      }
      record("completed", "Profile, transport, paths and lifecycle state validated");
      stage = 2;
      conflictReport = await adapter.detectConflicts(source);
      record("completed", `${conflictReport.conflicts.length} conflict(s) detected`, conflictReport);
      stage = 3;
      const conflicts = await runConflictStage(adapter, source, { autoResolveConflicts: options.autoResolveConflicts, conflictPolicy: options.conflictPolicy, dryRun,
        beforeResolve: async () => { (await snapshot("staging", source, backupDir)).mutated = true; journal(); } }, conflictReport);
      if (conflicts.outcome === "none") record("skipped", "No conflicts");
      else if (conflicts.outcome === "left") record("skipped", `${conflictReport.conflicts.length} non-blocking conflict(s) left unresolved (autoResolveConflicts=false)`);
      else record("completed", dryRun ? "Conflict resolution previewed" : "Conflicts resolved; staging recovery snapshot retained");
      stage = 4;
      if (!dryRun) journal();
      if (!dryRun && instance) { await stop(); record("completed", "Confirmed instance is stopped"); }
      else record("skipped", dryRun ? "Dry run" : "Local/mounted files; caller must ensure no external writer");
      stage = 5;
      let modsSnapshot: RecoverySnapshot | undefined;
      let saveSnapshot: RecoverySnapshot | undefined;
      if (!dryRun) {
        modsSnapshot = await snapshot("mods", target, backupDir);
        if (profile.paths.remoteSavePath && !options.skipBackup) {
          checkSave(); // An external writer may have moved it while the game was stopping.
          saveSnapshot = await snapshot("save", profile.paths.remoteSavePath, backupDir);
          backupManifest = saveSnapshot.backup;
        }
        record("completed", "Recovery snapshots verified and journal persisted");
      } else record("skipped", "Dry run: no snapshots written");
      stage = 6;
      if (modsSnapshot) { modsSnapshot.mutated = true; journal(); }
      syncResult = await this.deltaSync.syncDirectories(source, target, { dryRun, lockHeld: true, excludePatterns: STAGING_EXCLUDES });
      if (!syncResult.success) throw new Error(syncResult.errors.join("; "));
      record("completed", "Delta synchronization completed", syncResult);
      stage = 7;
      if (!dryRun && wasRunning) {
        if (saveSnapshot) { saveSnapshot.mutated = true; journal(); }
        await startServer();
        if (options.simulateHealthFailure) throw new InjectedHealthFailure();
        await probe();
        record("completed", "Original running state restored and configured readiness checks passed", health);
      } else if (!dryRun && options.simulateHealthFailure) throw new InjectedHealthFailure();
      else record("skipped", dryRun ? "Dry run" : "Original stopped state preserved; no online health claim");
      writeDeployment(this.ledger, deploymentId, "success", { recovery: snapshots, healthOnline: health?.online ?? null });
      return result(true);
    } catch (err) {
      const message = publicErrorMessage(err);
      record("failed", message);
      const recoveryErrors: string[] = [];
      const mutated = snapshots.filter(s => s.mutated);
      if (!dryRun) {
        try {
          if (stopAttempted && !stopped && wasRunning && !startAttempted) {
            const state = (await this.ampClient!.getStatus(instance)).appState;
            if (state === "Stopped" || state === "Failed") stopped = true;
            else if (state !== "Ready") throw new Error(`Uncertain lifecycle after failed stop: ${state}`);
          }
          if (startAttempted) await stop();
          for (const item of [...mutated].reverse()) await this.restoreTarget(item, deploymentId, journal);
          if (stopped && wasRunning) { await startServer(); await probe(); }
          rolledBack = mutated.length > 0;
        } catch (recoveryError) { retainLocks = true; recoveryErrors.push(publicErrorMessage(recoveryError)); rolledBack = false; }
      }
      if (mutated.length) this.ledger.recordAction({ type: "rollback", instanceId: instance, gameFamily, description: `Recovery for ${deploymentId}`, status: rolledBack ? "success" : "failure", details: { recovery: snapshots, errors: recoveryErrors } });
      this.ledger.updateActionStatus(deploymentId, rolledBack ? "rolled_back" : "failure", { failedStage: stage, error: message, recoveryErrors, recovery: snapshots });
      if (recoveryErrors.length) steps[steps.length - 1].message += `; RECOVERY FAILED: ${recoveryErrors.join("; ")}. Retain snapshots for manual recovery.`;
      return err instanceof InjectedHealthFailure ? { ...result(false), healthFailureInjected: true } : result(false);
    } finally { if (!retainLocks) releaseDeploymentLocks(releases); }
  }
}
