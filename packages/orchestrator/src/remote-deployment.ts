import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import type { ConflictReport, DeltaSyncResult, SaveBackupManifest, DeploymentPipelineResult, DeploymentPipelineStep, ServerHealthProbeResult, ServerProfile } from "@amp-manager/types";
import type { DeploymentPipelineDeps, DeploymentPipelineRunOptions } from "./deployment-pipeline.js";
import { ActionLedger } from "./action-ledger.js";
import { AdapterRegistry } from "./adapter-registry.js";
import { syncEngineMod, diagnosticsMod } from "./workspace-loader.js";
import { ampEntryState, stopAndWait, waitForAmpState, waitForHealth, profileProbeOptions } from "./amp-lifecycle.js";
import { InjectedHealthFailure, STAGING_EXCLUDES, assertDeploymentTiming, assertDeploymentUnchanged, releaseDeploymentLocks, runConflictStage, sanitiseProfile, writeDeployment } from "./deployment-shared.js";
import { publicErrorMessage, type AmpClient } from "@amp-manager/amp-client";
import type { AmpDirectoryInventory } from "@amp-manager/sync-engine";
import { RemoteDirectories, matchesBackup, matchesInventory } from "./remote-directories.js";
const { SaveBackupManager, acquireOperationLock, assertSafeTarget, safeRelativePath } = syncEngineMod;

export interface RemoteRecoveryTarget { target: string; previous: string; staged: string; backup: SaveBackupManifest; swapIntent: boolean; failed?: string[]; }
/** Local staging as it was before conflict resolution changed it; restored when the deployment does not complete. */
export interface StagingRecovery { target: string; backup: SaveBackupManifest; previousPath?: string; }
export interface RemoteRecoveryJournal {
  transport: "amp"; profile: ServerProfile; wasRunning: boolean; recovery: RemoteRecoveryTarget[]; stagingRecovery?: StagingRecovery;
  /** Set when an explicit rollback starts, so a retry keeps its scope and the lifecycle state to return to. */
  rollback?: { scope: "mods" | "all"; resume: boolean; completed?: boolean };
}
export interface RemoteRecoverOptions {
  /** Also roll the save/world directory of a completed deployment back. Off by default: it discards everything played since. */
  restoreSave?: boolean;
  readinessTimeoutMs?: number; pollIntervalMs?: number;
}
export interface RemoteRecoveryResult { success: boolean; actionId: string; message: string; restoredTargets: string[]; saveRestored: boolean; }
export function remoteDirectory(value: string): string { return safeRelativePath(value.replace(/^\//, "").replace(/\/$/, "")); }
export function assertProfileConnection(profile: ServerProfile, client: AmpClient): void {
  if (typeof client.getApiUrl === "function" && syncEngineMod.controllerEndpoint(profile.amp?.apiUrl) !== syncEngineMod.controllerEndpoint(client.getApiUrl())) throw new Error("Profile API URL does not match the configured AMP client");
}
const sibling = (dir: string, suffix: string) => `${dir}.${suffix}`;

/** All managers of the same AMP instance must share AMP_STATE_DIR for mutual exclusion. */
export function acquireInstanceLock(profile: ServerProfile): () => void {
  return syncEngineMod.acquireInstanceOperation(profile.amp!.apiUrl, profile.amp!.instanceId);
}

export class RemoteDeployment {
  readonly ledger: ActionLedger;
  readonly saveManager: InstanceType<typeof SaveBackupManager>;
  constructor(private readonly deps: DeploymentPipelineDeps) {
    this.ledger = deps.ledger ?? new ActionLedger();
    this.saveManager = deps.saveManager ?? new SaveBackupManager();
  }

  private async restore(journal: RemoteRecoveryJournal, timeout: number, poll: number, persist: () => void): Promise<void> {
    const client = this.deps.ampClient!; const instance = journal.profile.amp!.instanceId;
    await client.stopInstance(instance); await waitForAmpState(client, instance, "Stopped", timeout, poll);
    await this.restoreTargets(journal.recovery.filter(s => s.swapIntent), instance, persist);
    if (journal.wasRunning) {
      await client.startInstance(instance); await waitForAmpState(client, instance, "Ready", timeout, poll);
      await this.probe(journal.profile, timeout, poll);
    }
  }

  /** Puts each item's retained original back in place and verifies it against the entry snapshot. The instance must be stopped. */
  private async restoreTargets(items: RemoteRecoveryTarget[], instance: string, persist: () => void): Promise<void> {
    const dirs = new RemoteDirectories(this.deps.ampClient!, instance);
    for (const item of [...items].reverse()) {
      if (await dirs.exists(item.previous)) {
        // A bad retained copy must never displace the current target, even on an interrupted rollback.
        await dirs.verifyBackup(item.previous, item.backup);
        if (await dirs.exists(item.target)) {
          const failed = sibling(item.target, `failed-${crypto.randomUUID()}`);
          await dirs.move(item.target, failed, () => { (item.failed ??= []).push(failed); persist(); });
        }
        await dirs.move(item.previous, item.target);
      }
      // This also handles a crash before the first move, and a lost response after the final move.
      await dirs.verifyBackup(item.target, item.backup);
    }
  }

  private async probe(profile: ServerProfile, timeout: number, poll: number): Promise<ServerHealthProbeResult | undefined> {
    if (!profile.healthProbe) return undefined;
    return waitForHealth(this.deps.healthProbe ?? new diagnosticsMod.UniversalHealthProbe(), profile, timeout, poll, "Remote game readiness");
  }

  /**
   * Explicit recovery of a persisted transaction after the operator resolves stale locks, and rollback of a
   * completed deployment. A completed deployment gets its mods directory back and nothing else unless
   * `restoreSave` is set; an interrupted or failed one gets every directory whose swap had started.
   */
  async recover(actionId: string, configuredProfile?: ServerProfile, options: RemoteRecoverOptions = {}): Promise<RemoteRecoveryResult> {
    return syncEngineMod.withOperationContext(() => this.recoverInternal(actionId, configuredProfile, options));
  }

  private async recoverInternal(actionId: string, configuredProfile: ServerProfile | undefined, options: RemoteRecoverOptions): Promise<RemoteRecoveryResult> {
    const action = this.ledger.getAction(actionId);
    if (!action || action.type !== "deploy" || !/^[a-zA-Z0-9_.-]+$/.test(actionId) || action.dryRun || action.status === "rolled_back" || action.details?.transport !== "amp") throw new Error("No recoverable AMP deployment record");
    if (!this.deps.ampClient) throw new Error("AMP client required for recovery");
    const client = this.deps.ampClient;
    const journal = structuredClone(action.details) as unknown as RemoteRecoveryJournal;
    const profile = journal.profile;
    if (profile?.transport !== "amp" || !profile.amp?.instanceId || profile.amp.instanceId !== action.instanceId
        || !profile.paths?.remoteMods || typeof journal.wasRunning !== "boolean"
        || (journal.rollback && (!["all", "mods"].includes(journal.rollback.scope) || typeof journal.rollback.resume !== "boolean"
          || (journal.rollback.completed !== undefined && typeof journal.rollback.completed !== "boolean")))) {
      throw new Error("Invalid remote recovery journal");
    }
    assertProfileConnection(profile, client);
    const mods = remoteDirectory(profile.paths.remoteMods);
    const save = profile.paths.remoteSavePath && remoteDirectory(profile.paths.remoteSavePath);
    if (save && syncEngineMod.remotePathsOverlap(mods, save)) throw new Error("Remote recovery targets overlap");
    if (!Array.isArray(journal.recovery) || !journal.recovery.length) throw new Error("No remote recovery snapshots recorded");
    // A deployment always captures mods first, followed by the optional save. Never use an
    // unrelated sibling, even if its contents happen to match the recorded inventory.
    for (const [index, item] of journal.recovery.entries()) {
      if (!item || !item.target || item.target !== [mods, save][index] || typeof item.swapIntent !== "boolean"
          || item.previous !== sibling(item.target, `previous-${actionId}`)
          || item.staged !== sibling(item.target, `staged-${actionId}`) || !item.backup?.fileHashes
          || (item.failed !== undefined && !Array.isArray(item.failed))) throw new Error("Invalid remote recovery journal");
    }
    if (configuredProfile) {
      if (configuredProfile.transport !== "amp" || configuredProfile.amp?.instanceId !== profile.amp.instanceId
          || syncEngineMod.controllerEndpoint(configuredProfile.amp.apiUrl) !== syncEngineMod.controllerEndpoint(profile.amp.apiUrl)
          || remoteDirectory(configuredProfile.paths.remoteMods ?? "") !== mods
          || (configuredProfile.paths.remoteSavePath && remoteDirectory(configuredProfile.paths.remoteSavePath)) !== save) {
        throw new Error("Recovery profile does not match the recorded instance and paths");
      }
      profile.healthProbe = configuredProfile.healthProbe;
    }
    if (profile.healthProbe) profileProbeOptions(profile);
    const instance = profile.amp.instanceId;
    const timeout = options.readinessTimeoutMs ?? 120000, poll = options.pollIntervalMs ?? 1000;
    assertDeploymentTiming(timeout, poll);
    // A rollback that already started keeps its recorded plan. Only an explicit request widens it to the save.
    const completed = journal.rollback?.completed ?? (action.status === "success" || journal.rollback?.scope === "mods");
    const scope: "mods" | "all" = options.restoreSave ? "all" : journal.rollback?.scope ?? (completed ? "mods" : "all");
    const items = journal.recovery.filter(item => item.swapIntent && (scope === "all" || item.target === mods));
    if (completed && !items.some(item => item.target === mods)) throw new Error("No completed mods swap recorded");
    const staging = completed ? undefined : journal.stagingRecovery;
    if (staging) {
      const key = syncEngineMod.canonicalLocalPath;
      if (!profile.paths.localStagingMods || key(staging.target) !== key(profile.paths.localStagingMods)
          || key(staging.backup.sourcePath) !== key(staging.target)
          || (configuredProfile && key(staging.target) !== key(configuredProfile.paths.localStagingMods!))) {
        throw new Error("Invalid staging recovery target");
      }
    }
    const releases: Array<() => void> = []; let recovered = false; let mutated = false;
    try {
      releases.push(acquireInstanceLock(journal.profile));
      if (staging) releases.push(acquireOperationLock(assertSafeTarget(staging.target)));
      // Everything below up to the stop request reads only: a failure here changes nothing and keeps no lock.
      // The record was read before the locks were held: another recovery may have finished in between.
      assertDeploymentUnchanged(this.ledger, action);
      const history = this.ledger.getHistory({ instanceId: instance });
      const targets = new Set(items.map(item => item.target));
      const later = history.slice(history.findIndex(entry => entry.actionId === actionId) + 1).find(entry => entry.status === "success" && !entry.dryRun && entry.details?.transport === "amp"
        && syncEngineMod.controllerEndpoint((entry.details.profile as ServerProfile | undefined)?.amp?.apiUrl) === syncEngineMod.controllerEndpoint(journal.profile.amp?.apiUrl)
        && Array.isArray(entry.details.recovery) && (entry.details.recovery as RemoteRecoveryTarget[]).some(item => item?.swapIntent && targets.has(item.target)));
      if (later) throw new Error(`A later successful deployment (${later.actionId}) replaced the same directory; roll that one back first`);
      const dirs = new RemoteDirectories(client, instance);
      for (const item of items) {
        const previous = await dirs.exists(item.previous);
        // A completed swap always leaves the original as its previous sibling. Once that was cleaned up there is nothing to roll back to.
        if (!previous && ((completed && !item.failed?.length) || !await dirs.exists(item.target))) throw new Error(`Recovery sibling ${item.previous} no longer exists; nothing was changed and the instance was not stopped`);
        await dirs.verifyBackup(previous ? item.previous : item.target, item.backup);
      }
      if (staging) {
        const verified = await this.saveManager.verifySnapshot(staging.backup);
        if (!verified.valid) throw new Error(`Staging recovery snapshot is unusable: ${verified.errors.join("; ")}`);
      }
      const running = ampEntryState((await client.getStatus(instance)).appState);
      // Record the plan before stopping so a retry can still restore the original running state.
      const resume = journal.rollback?.resume ?? (completed ? running : journal.wasRunning);
      journal.rollback = { scope, resume, completed };
      const persist = () => writeDeployment(this.ledger, actionId, "pending", { ...journal });
      persist();
      await stopAndWait(client, instance, timeout, poll, () => { mutated = true; });
      await this.restoreTargets(items, instance, persist);
      if (staging) {
        const restored = await this.saveManager.restoreBackup({ backupIdOrPath: staging.backup.archivePath, expectedManifest: staging.backup, targetPath: staging.target, lockHeld: true });
        if (restored.previousPath) { staging.previousPath = restored.previousPath; persist(); }
      }
      if (resume) {
        await client.startInstance(instance); await waitForAmpState(client, instance, "Ready", timeout, poll);
        await this.probe(journal.profile, timeout, poll);
      }
      const restoredTargets = items.map(item => item.target), saveRestored = items.some(item => item.target !== mods);
      writeDeployment(this.ledger, actionId, "rolled_back", { recoveredAt: new Date().toISOString(), restoredTargets, saveRestored });
      recovered = true;
      return { success: true, actionId, message: `Verified remote ${restoredTargets.join(", ") || "state"} and restored original lifecycle state${saveRestored || !completed ? "" : "; the save was left untouched"}`, restoredTargets, saveRestored };
    } finally { if (recovered || !mutated) releaseDeploymentLocks(releases); }
  }

  async run(options: DeploymentPipelineRunOptions): Promise<DeploymentPipelineResult> {
    return syncEngineMod.withOperationContext(() => this.runInternal(options));
  }

  private async runInternal(options: DeploymentPipelineRunOptions): Promise<DeploymentPipelineResult> {
    const profile = options.profile; const dryRun = options.dryRun ?? false; const started = Date.now();
    const id = `remote-${Date.now()}-${crypto.randomUUID()}`;
    const steps: DeploymentPipelineStep[] = []; let stage = 1; let wasRunning = false; let stopped = false; let stopAttempted = false;
    const releases: Array<() => void> = []; let retain = false; let work: string | undefined;
    let conflictReport: ConflictReport | undefined; let syncResult: DeltaSyncResult | undefined; let health: ServerHealthProbeResult | undefined;
    const journal: RemoteRecoveryJournal = { transport: "amp", profile: sanitiseProfile(profile, "amp"), wasRunning: false, recovery: [] };
    const timeout = options.readinessTimeoutMs ?? 120000; const poll = options.pollIntervalMs ?? 1000;
    const record = (status: DeploymentPipelineStep["status"], message: string) => steps.push({ stepNumber: stage++, name: "AMP remote deployment", status, message, durationMs: Date.now() - started });
    const persist = () => writeDeployment(this.ledger, id, "pending", { ...journal, stage });
    const result = (success: boolean, rolledBack = false): DeploymentPipelineResult => ({ deploymentId: id, profileName: profile.profileName, gameFamily: profile.gameFamily, dryRun, success, rolledBack, steps, backupManifest: journal.recovery[1]?.backup, conflictReport, syncResult, healthProbe: health, totalDurationMs: Date.now() - started });
    this.ledger.recordAction({ actionId: id, type: "deploy", instanceId: profile.amp?.instanceId, gameFamily: profile.gameFamily, status: "pending", dryRun, description: "Verified AMP directory deployment" });
    try {
      assertDeploymentTiming(timeout, poll);
      if (profile.transport !== "amp") throw new Error("Remote deployment requires an AMP transport profile");
      syncEngineMod.assertProfilePreflight(profile, { apiUrl: this.deps.ampClient?.getApiUrl?.(), requireAmp: true });
      const client = this.deps.ampClient;
      if (!client) throw new Error("AMP deployment requires a client and explicit instance/API profile");
      const instance = profile.amp!.instanceId;
      if (options.skipBackup) throw new Error("Remote recovery snapshots cannot be skipped");
      // Preflight validates the identity, staging directory, backup location and disjoint remote paths.
      const source = assertSafeTarget(profile.paths.localStagingMods!);
      const targets = [profile.paths.remoteMods, profile.paths.remoteSavePath].filter((p): p is string => Boolean(p)).map(remoteDirectory);
      if (!dryRun) { releases.push(acquireInstanceLock(profile)); releases.push(acquireOperationLock(source)); }
      const adapter = (this.deps.registry ?? new AdapterRegistry()).getAdapter(profile.gameFamily);
      for (const config of profile.paths.configFiles ?? []) if (!(await adapter.validateConfig(config, await fs.promises.readFile(config, "utf8"))).valid) throw new Error(`Invalid local configuration: ${config}`);
      conflictReport = await adapter.detectConflicts(source);
      wasRunning = journal.wasRunning = ampEntryState((await client.getStatus(instance)).appState);
      const dirs = new RemoteDirectories(client, instance);
      for (const target of targets) if (!await dirs.exists(target)) throw new Error(`Remote target must already exist: ${target}`);
      const backupDir = assertSafeTarget(profile.paths.localBackupDir!);
      // The same conflict stage as a local deployment: staging is snapshotted before it is changed and put back if the deployment does not complete.
      const conflicts = await runConflictStage(adapter, source, { autoResolveConflicts: options.autoResolveConflicts, conflictPolicy: options.conflictPolicy, dryRun, beforeResolve: async () => {
        await fs.promises.mkdir(backupDir, { recursive: true });
        const backup = await this.saveManager.createBackup({ sourcePath: source, backupDir, gameFamily: profile.gameFamily, description: `Staging before conflict resolution ${id}` });
        const verified = await this.saveManager.verifySnapshot(backup);
        if (!verified.valid) throw new Error(`Staging snapshot verification failed: ${verified.errors.join("; ")}`);
        journal.stagingRecovery = { target: source, backup }; persist();
      } }, conflictReport);
      record("completed", `Validated existing remote directories, instance state and local staging; ${conflicts.outcome === "none" ? "no conflicts" : conflicts.outcome === "left" ? `${conflictReport.conflicts.length} non-blocking conflict(s) left unresolved` : conflicts.outcome === "previewed" ? "conflict resolution previewed" : "conflicts resolved in staging"}`);
      if (dryRun) { writeDeployment(this.ledger, id, "success", { ...journal }); record("skipped", "Preview: no stop, upload or rename performed"); return result(true); }
      persist();
      stopAttempted = true;
      await client.stopInstance(instance); await waitForAmpState(client, instance, "Stopped", timeout, poll); stopped = true;
      record("completed", "Instance confirmed stopped");
      await fs.promises.mkdir(backupDir, { recursive: true });
      work = await fs.promises.mkdtemp(path.join(backupDir, "remote-work-"));
      syncEngineMod.registerRecoveryArtifact(work, "scratch");
      const transport = dirs.transport;
      // Snapshot every target before any original directory is renamed.
      for (const [index, target] of targets.entries()) {
        const local = path.join(work, String(index)); await transport.downloadDirectory(target, local);
        const backup = await this.saveManager.createBackup({ sourcePath: local, backupDir, gameFamily: profile.gameFamily, description: `Recovery ${id}: ${target}` });
        journal.recovery.push({ target, previous: sibling(target, `previous-${id}`), staged: sibling(target, `staged-${id}`), backup, swapIntent: false }); persist();
      }
      // Quarantine evidence stays in staging: it is neither counted nor uploaded.
      const sourceFiles = await new syncEngineMod.DeltaSyncEngine().scanLocalDirectory(source, STAGING_EXCLUDES);
      const sourceBytes = [...sourceFiles.values()].reduce((sum, file) => sum + file.sizeBytes, 0);
      const workingBytes = 2 * (sourceBytes + journal.recovery.reduce((sum, item) => sum + item.backup.uncompressedBytes, 0));
      if (workingBytes > syncEngineMod.remoteWorkingBudget()) throw new Error("Remote replacement exceeds configured AMP_REMOTE_WORKING_BYTES budget; remote free space must be verified by the operator");
      record("completed", `Stopped-server archives verified; remote working estimate ${workingBytes} bytes (free space is not exposed by AMP)`);
      const uploadStarted = Date.now();
      const stagedInventories = new Map<string, AmpDirectoryInventory>();
      for (const [index, item] of journal.recovery.entries()) {
        if (await dirs.exists(item.previous)) throw new Error("Remote recovery sibling already exists");
        await dirs.create(item.staged);
        // Only the mods upload is filtered. The world copy must stay complete.
        const inventory = index === 0
          ? await transport.uploadInventory(source, item.staged, STAGING_EXCLUDES)
          : await transport.uploadInventory(path.join(work, String(index)), item.staged);
        if (index === 0
          ? inventory.files.size !== sourceFiles.size || [...sourceFiles].some(([name, file]) => inventory.files.get(name)?.sha256 !== file.sha256)
          : !matchesBackup(inventory, item.backup)) throw new Error(`Remote staging changed after planning: ${item.target}`);
        stagedInventories.set(item.target, inventory);
      }
      record("completed", "All isolated remote uploads verified before replacement");
      // What the replacement changes in the live mods directory. The whole directory is uploaded, so the transfer size is the full source.
      const previousMods = journal.recovery[0].backup.fileHashes;
      const staged = [...sourceFiles.values()].sort((a, b) => a.relativePath.localeCompare(b.relativePath));
      const toUpload = staged.filter(file => previousMods[file.relativePath] === undefined), toUpdate = staged.filter(file => previousMods[file.relativePath] !== undefined && previousMods[file.relativePath] !== file.sha256);
      const toDelete = Object.keys(previousMods).filter(name => !sourceFiles.has(name)).sort();
      const plannedSync: DeltaSyncResult = { plan: { sourceDir: source, targetDir: journal.recovery[0].target, toUpload, toUpdate, toDelete, unchangedCount: staged.length - toUpload.length - toUpdate.length, totalTransferBytes: sourceBytes },
        dryRun: false, uploadedCount: toUpload.length, updatedCount: toUpdate.length, deletedCount: toDelete.length, durationMs: Math.max(1, Date.now() - uploadStarted), success: true, errors: [] };
      for (const item of journal.recovery) {
        await dirs.move(item.target, item.previous, () => { item.swapIntent = true; persist(); });
        await dirs.verifyBackup(item.previous, item.backup);
        await dirs.move(item.staged, item.target);
        // Check the entire live tree, including any unexpected content excluded from local staging.
        if (!matchesInventory(await transport.listInventory(item.target), stagedInventories.get(item.target)!)) {
          throw new Error(`Remote installation verification failed: ${item.target}`);
        }
      }
      syncResult = plannedSync;
      record("completed", "Installed verified sibling directories; originals retained");
      if (wasRunning) {
        // stopped remains true until readiness completes so failed starts always enter recovery.
        await client.startInstance(instance); await waitForAmpState(client, instance, "Ready", timeout, poll);
        if (options.simulateHealthFailure) throw new InjectedHealthFailure();
        if (!options.skipHealthProbe) health = await this.probe(profile, timeout, poll);
        stopped = false;
      } else if (options.simulateHealthFailure) throw new InjectedHealthFailure();
      record("completed", wasRunning ? "Original running state and configured health restored" : "Original stopped state preserved");
      writeDeployment(this.ledger, id, "success", { ...journal }); return result(true);
    } catch (error) {
      record("failed", publicErrorMessage(error));
      let rolledBack = false;
      const swapped = journal.recovery.some(item => item.swapIntent);
      try {
        if (stopAttempted && !stopped && wasRunning && !swapped) {
          const state = (await this.deps.ampClient!.getStatus(profile.amp!.instanceId)).appState;
          if (state === "Stopped" || state === "Failed") stopped = true;
          else if (state !== "Ready") throw new Error(`Uncertain lifecycle after failed stop: ${state}`);
        }
        if (swapped) { await this.restore({ ...journal, profile }, timeout, poll, persist); rolledBack = true; syncResult = undefined; }
        else if (stopped && wasRunning) { await this.deps.ampClient!.startInstance(profile.amp!.instanceId); await waitForAmpState(this.deps.ampClient!, profile.amp!.instanceId, "Ready", timeout, poll); await this.probe(profile, timeout, poll); }
        const staging = journal.stagingRecovery;
        if (staging) {
          const restored = await this.saveManager.restoreBackup({ backupIdOrPath: staging.backup.archivePath, expectedManifest: staging.backup, targetPath: staging.target, lockHeld: true });
          if (restored.previousPath) staging.previousPath = restored.previousPath;
          rolledBack = true;
        }
      } catch (recoveryError) { retain = true; rolledBack = false; record("failed", `RECOVERY FAILED: ${publicErrorMessage(recoveryError)}; preserve lock, archives and remote siblings`); }
      this.ledger.updateActionStatus(id, rolledBack ? "rolled_back" : "failure", { ...journal, recoveryFailed: retain });
      const failure = result(false, rolledBack);
      return error instanceof InjectedHealthFailure ? { ...failure, healthFailureInjected: true } : failure;
    } finally {
      try {
        if (work) { await fs.promises.rm(work, { recursive: true, force: true }); syncEngineMod.unregisterRecoveryArtifact(work); }
      } finally {
        if (!retain) releaseDeploymentLocks(releases);
      }
    }
  }
}
