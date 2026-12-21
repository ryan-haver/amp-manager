import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { publicErrorMessage } from "@amp-manager/amp-client";
import type { ServerProfile } from "@amp-manager/types";
import { assertEntrySnapshots, assertSameEntryProfile, entryTargets, verifyEntryArchives, verifyLocalDirectories, type EntrySnapshot } from "./acceptance-snapshots.js";
import { pendingForProfile } from "./acceptance-inspection.js";
import { DeploymentPipeline, type DeploymentPipelineDeps } from "./deployment-pipeline.js";
import { ActionLedger } from "./action-ledger.js";
import { acquireInstanceLock, remoteDirectory } from "./remote-deployment.js";
import { RemoteDirectories, matchesBackup } from "./remote-directories.js";
import { sanitiseProfile } from "./deployment-shared.js";
import { ampEntryState, stopAndWait, waitForAmpState, waitForHealth } from "./amp-lifecycle.js";
import { syncEngineMod, diagnosticsMod } from "./workspace-loader.js";

const acceptanceChecks = { requireAmp: true, requireSave: true, requireProbe: true, requireBackupDir: true, stagingOnly: true };
export interface AcceptanceRunnerOptions {
  /** Upper bound for each lifecycle wait and for each game-readiness wait (default 120 s). */
  readinessTimeoutMs?: number;
  pollIntervalMs?: number;
}
export interface AcceptanceReport { success: boolean; actionId: string; checks: Array<{ name: string; ok: boolean; message: string }>; deploymentIds: string[]; error?: string; recoveryError?: string }
export class AcceptanceRunner {
  private readonly ledger: ActionLedger;
  private readonly saves: InstanceType<typeof syncEngineMod.SaveBackupManager>;
  private readonly timeout: number;
  private readonly poll: number;
  constructor(private readonly deps: DeploymentPipelineDeps, options: AcceptanceRunnerOptions = {}) {
    this.ledger = deps.ledger ?? new ActionLedger(); this.saves = deps.saveManager ?? new syncEngineMod.SaveBackupManager();
    this.timeout = options.readinessTimeoutMs ?? 120000; this.poll = options.pollIntervalMs ?? 1000;
    if (![this.timeout, this.poll].every(ms => Number.isSafeInteger(ms) && ms > 0 && ms <= 2_147_483_647)) {
      throw new Error("Acceptance timeouts must be positive bounded integer milliseconds");
    }
  }
  /** AMP reports Ready before the game port answers: readiness is polled, never judged from one probe. */
  private async healthy(profile: ServerProfile): Promise<boolean> {
    try { await waitForHealth(this.deps.healthProbe ?? new diagnosticsMod.UniversalHealthProbe(), profile, this.timeout, this.poll); return true; }
    catch { return false; }
  }
  async run(profile: ServerProfile, bot?: () => Promise<void>): Promise<AcceptanceReport> {
    return syncEngineMod.withOperationContext(() => this.execute(profile, bot));
  }
  private async restore(profile: ServerProfile, snapshots: EntrySnapshot[], persist: () => void, began?: () => void): Promise<void> {
    const client = this.deps.ampClient!, instance = profile.amp!.instanceId;
    await stopAndWait(client, instance, this.timeout, this.poll, began);
    const dirs = new RemoteDirectories(client, instance);
    for (const item of [...snapshots].reverse()) {
      if (!item.remote) {
        await this.saves.restoreBackup({ backupIdOrPath: item.backup.archivePath, expectedManifest: item.backup, targetPath: item.target });
        const verified = await new syncEngineMod.DeltaSyncEngine().scanLocalDirectory(item.target);
        if (verified.size !== item.backup.totalFiles || [...verified].some(([name, data]) => item.backup.fileHashes[name] !== data.sha256)) throw new Error("Acceptance restored local file inventory mismatch");
        await verifyLocalDirectories(item);
      } else {
        const target = remoteDirectory(item.target);
        const matches = async (directory: string) => matchesBackup(await dirs.transport.listInventory(directory), item.backup);
        if (await dirs.exists(target) && await matches(target)) continue;
        // A staged sibling from an interrupted attempt is reused only when it is complete. An incomplete one is
        // never uploaded into or deleted: it is journaled as abandoned and a fresh sibling takes its place.
        let reuse = false;
        if (item.staged && await dirs.exists(item.staged)) {
          reuse = await matches(item.staged);
          if (!reuse) { (item.abandoned ??= []).push(item.staged); item.staged = undefined; }
        }
        item.staged ??= `${target}.acceptance-staged-${crypto.randomUUID()}`;
        item.previous ??= `${target}.acceptance-previous-${crypto.randomUUID()}`;
        persist();
        if (!reuse) {
          const local = await fs.promises.mkdtemp(path.join(profile.paths.localBackupDir!, "acceptance-restore-"));
          try {
            const content = path.join(local, "content");
            await this.saves.restoreBackup({ backupIdOrPath: item.backup.archivePath, expectedManifest: item.backup, targetPath: content });
            await dirs.create(item.staged);
            const staged = await dirs.transport.uploadInventory(content, item.staged);
            if (!matchesBackup(staged, item.backup)) throw new Error("Acceptance staged restore verification failed");
          } finally { await fs.promises.rm(local, { recursive: true, force: true }); }
        }
        if (await dirs.exists(target)) {
          if (await dirs.exists(item.previous)) throw new Error("Acceptance restore collision. Retained originals require review");
          await dirs.move(target, item.previous);
        }
        await dirs.move(item.staged, target);
        await dirs.verifyBackup(target, item.backup);
      }
    }
  }
  private async execute(profile: ServerProfile, bot?: () => Promise<void>): Promise<AcceptanceReport> {
    const client = this.deps.ampClient;
    if (!client) throw new Error("AMP client required");
    syncEngineMod.assertProfilePreflight(profile, { ...acceptanceChecks, apiUrl: client.getApiUrl(), existingTargets: true });
    profile = sanitiseProfile(profile, profile.transport!);
    const instance = profile.amp!.instanceId, snapshots: EntrySnapshot[] = [];
    const actionId = `acceptance-${crypto.randomUUID()}`;
    const report: AcceptanceReport = { success: false, actionId, checks: [], deploymentIds: [] };
    const releases: Array<() => void> = []; let initial: string | undefined; let running: boolean | undefined; let touched = false; let captureComplete = false; let recovered = false;
    let recorded = false;
    const persist = () => {
      const saved = this.ledger.updateActionStatus(actionId, "pending", { kind: "acceptance", profile, initial, recovery: snapshots, touched, captureComplete, captureVersion: 2 });
      if (!saved) throw new Error("Acceptance journal disappeared");
    };
    const check = (name: string, ok: boolean, message: string) => { report.checks.push({ name, ok, message }); if (!ok) throw new Error(`${name}: ${message}`); };
    try {
      releases.push(acquireInstanceLock(profile));
      const targets = entryTargets(profile);
      const dirs = new RemoteDirectories(client, instance);
      for (const target of targets.filter(item => !item.remote).map(item => item.target).sort()) releases.push(syncEngineMod.acquireOperationLock(target));
      const pending = this.ledger.getHistory({ instanceId: instance, type: "test", status: "pending" }).find(entry => pendingForProfile(entry, profile));
      if (pending) throw new Error(`Inspect the pending acceptance journal ${pending.actionId} before starting another drill`);
      this.ledger.recordAction({ actionId, type: "test", status: "pending", instanceId: instance, description: "Staging acceptance entry-state recovery", details: { kind: "acceptance", profile, recovery: snapshots } });
      recorded = true;
      for (const { target, remote } of targets) {
        if (remote && !await dirs.exists(remoteDirectory(target))) throw new Error(`Remote target must already exist: ${target}`);
      }
      initial = (await client.getStatus(instance)).appState;
      // Ready, Stopped or Failed (crashed, not running); every other state is refused by name.
      try { running = ampEntryState(initial); } catch { /* reported by the check below */ }
      check("initial-state", running !== undefined, initial);
      persist();
      await stopAndWait(client, instance, this.timeout, this.poll, () => { touched = true; });
      persist();
      for (const { role, target, remote } of targets) {
        const sourcePath = remote ? await fs.promises.mkdtemp(path.join(profile.paths.localBackupDir!, "acceptance-capture-")) : target;
        try {
          if (remote) {
            const directory = remoteDirectory(target);
            if (!await dirs.exists(directory)) throw new Error(`Remote target disappeared before capture: ${directory}`);
            await dirs.transport.downloadDirectory(directory, sourcePath);
          }
          const backup = await this.saves.createBackup({ sourcePath, backupDir: profile.paths.localBackupDir, gameFamily: profile.gameFamily, backupId: actionId + "-" + role });
          snapshots.push({ target, remote, backup });
          persist();
        } finally {
          if (remote) await fs.promises.rm(sourcePath, { recursive: true, force: true });
        }
      }
      captureComplete = true; persist();
      await client.startInstance(instance); await waitForAmpState(client, instance, "Ready", this.timeout, this.poll);
      check("baseline-health", await this.healthy(profile), "Game probe after entry snapshot");
      const pipeline = new DeploymentPipeline({ ...this.deps, ledger: this.ledger, saveManager: this.saves });
      const timing = { readinessTimeoutMs: this.timeout, pollIntervalMs: this.poll };
      const first = await pipeline.run({ profile, ...timing }); report.deploymentIds.push(first.deploymentId);
      check("deploy", first.success, first.steps.map(step => step.message).join("; "));
      const failed = await pipeline.run({ profile, ...timing, simulateHealthFailure: true }); report.deploymentIds.push(failed.deploymentId);
      const injected = failed.healthFailureInjected === true && !failed.success;
      check("injected-failure", injected && failed.rolledBack, !injected
        ? "Deployment did not reach the planned health failure"
        : failed.rolledBack ? "Injected health failure recovered" : "Injected health failure was not recovered");
      if (bot) {
        let spawned = false;
        try { await bot(); spawned = true; }
        catch { /* Keep private provider errors out of the acceptance report. */ }
        check("bot-spawn", spawned, spawned ? "Bot reached spawn with a server position" : "Bot did not verify player spawn and position");
      }
      report.success = true;
    } catch (error) { report.error = publicErrorMessage(error); }
    finally {
      try {
        if (touched) {
          if (captureComplete) await this.restore(profile, snapshots, persist);
          if (running) {
            if (!ampEntryState((await client.getStatus(instance)).appState)) await client.startInstance(instance);
            await waitForAmpState(client, instance, "Ready", this.timeout, this.poll);
            check("final-health", await this.healthy(profile), "Game health after resuming original lifecycle");
          } else await waitForAmpState(client, instance, "Stopped", this.timeout, this.poll);
          this.ledger.completeAcceptance(actionId);
          check("cleanup", true, captureComplete ? "Entry files restored before resuming original lifecycle" : "Original lifecycle restored before any file changes");
        } else if (recorded) {
          this.ledger.updateActionStatus(actionId, "failure", { touched: false, initial, recovery: undefined });
        }
        recovered = true;
      } catch (error) { report.success = false; report.recoveryError = publicErrorMessage(error); }
      if (recovered || !touched) for (const release of releases.reverse()) release();
    }
    return report;
  }
  async recover(actionId: string, selectedProfile?: ServerProfile): Promise<void> {
    return syncEngineMod.withOperationContext(async () => {
      const client = this.deps.ampClient;
      if (!client) throw new Error("AMP client required");
      const action = this.ledger.getAction(actionId);
      if (!action || action.type !== "test" || action.dryRun || action.status !== "pending"
          || action.details?.kind !== "acceptance" || action.details.captureComplete !== true || action.details.touched !== true) {
        throw new Error("No captured acceptance entry state available");
      }
      const { initial, captureVersion } = action.details;
      if (initial !== "Ready" && initial !== "Stopped" && initial !== "Failed") throw new Error("Invalid acceptance entry state");
      const recorded = action.details.profile as ServerProfile;
      const recovery = action.details.recovery as EntrySnapshot[];
      const options = { ...acceptanceChecks, apiUrl: client.getApiUrl(), recovering: true };
      syncEngineMod.assertProfilePreflight(recorded, options);
      if (action.instanceId !== recorded.amp!.instanceId) throw new Error("Invalid acceptance journal instance");
      if (selectedProfile) {
        syncEngineMod.assertProfilePreflight(selectedProfile, options);
        assertSameEntryProfile(recorded, selectedProfile);
      }
      const profile = selectedProfile ?? recorded;
      assertEntrySnapshots(profile, actionId, recovery, captureVersion);
      const releases: Array<() => void> = [];
      let restored = false, mutated = false;
      try {
        releases.push(acquireInstanceLock(profile));
        for (const target of entryTargets(profile).filter(item => !item.remote).map(item => item.target).sort()) {
          releases.push(syncEngineMod.acquireOperationLock(target));
        }
        // Complete the read-only checks before the first stop request. The installer also
        // checks each private archive copy in case a sidecar changes after this point.
        await verifyEntryArchives(recovery, this.saves);
        if (!isDeepStrictEqual(this.ledger.getAction(actionId), action)) throw new Error("Acceptance journal changed during snapshot verification");
        const persist = () => {
          if (!this.ledger.updateActionStatus(actionId, "pending", { recovery })) throw new Error("Acceptance journal disappeared");
        };
        await this.restore(profile, recovery, persist, () => { mutated = true; });
        if (initial === "Ready") {
          await client.startInstance(profile.amp!.instanceId);
          await waitForAmpState(client, profile.amp!.instanceId, "Ready", this.timeout, this.poll);
          if (!await this.healthy(profile)) throw new Error("Recovered instance health check failed");
        }
        this.ledger.completeAcceptance(actionId);
        restored = true;
      } finally {
        if (restored || !mutated) for (const release of releases.reverse()) release();
      }
    });
  }
}
