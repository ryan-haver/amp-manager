import fs from "node:fs";
import path from "node:path";
import type { ServerProfile, SaveBackupManifest } from "@amp-manager/types";
import { publicErrorMessage } from "@amp-manager/amp-client";
import type { DeploymentPipelineDeps } from "./deployment-pipeline.js";
import { BinarySearchTester, type BisectModsResult } from "./binary-search-tester.js";
import { ActionLedger } from "./action-ledger.js";
import { acquireInstanceLock, assertProfileConnection } from "./remote-deployment.js";
import { ampEntryState, waitForAmpState, waitForHealth, profileProbeOptions } from "./amp-lifecycle.js";
import { syncEngineMod, diagnosticsMod } from "./workspace-loader.js";

export interface RuntimeBisectOptions {
  profile: ServerProfile;
  modsDir: string;
  crashSignature: string;
  candidateFiles?: string[];
  dryRun?: boolean;
  maxIterations?: number;
  startupTimeoutMs?: number;
  observationMs?: number;
  pollIntervalMs?: number;
  /** How long a trial may still report Stopped after the start request before that counts as an exit (default 15 s, never above startupTimeoutMs). */
  startGraceMs?: number;
}

/** Reproducible lifecycle tests against an explicitly disposable, locally mounted AMP instance. */
export class AmpRuntimeBisector {
  constructor(private readonly deps: DeploymentPipelineDeps) {}

  async run(options: RuntimeBisectOptions): Promise<BisectModsResult> {
    return syncEngineMod.withOperationContext(() => this.runInternal(options));
  }

  private async runInternal(options: RuntimeBisectOptions): Promise<BisectModsResult> {
    const { profile, crashSignature } = options;
    const client = this.deps.ampClient; const instance = profile.amp?.instanceId;
    if (!client || !instance || !profile.enabled || profile.purpose !== "staging" || profile.transport !== "local") throw new Error("Runtime bisection requires an enabled local/mounted staging profile and AMP instance");
    assertProfileConnection(profile, client);
    if (!profile.healthProbe || !profile.paths.localBackupDir || !profile.paths.remoteSavePath || !profile.paths.remoteMods || !profile.paths.localStagingMods) throw new Error("Runtime bisection requires a health probe, backup, save, target mods and staging paths");
    profileProbeOptions(profile);
    if (!crashSignature?.trim() || crashSignature.length > 500) throw new Error("Provide a specific expected crashSignature (1-500 characters)");
    const source = syncEngineMod.assertSafeTarget(options.modsDir);
    if (source !== path.resolve(profile.paths.localStagingMods)) throw new Error("modsDir must match the profile staging directory");
    const targets = [profile.paths.remoteMods, profile.paths.remoteSavePath].map(syncEngineMod.assertSafeTarget);
    const backupDir = syncEngineMod.assertSafeTarget(profile.paths.localBackupDir);
    const paths = [source, ...targets, backupDir];
    for (let i = 0; i < paths.length; i++) for (let j = i + 1; j < paths.length; j++) {
      syncEngineMod.assertDisjointLocalPaths(paths[i], paths[j]);
    }
    for (const dir of [source, ...targets]) if (!fs.statSync(dir).isDirectory()) throw new Error(`Expected directory: ${dir}`);
    const tester = new BinarySearchTester();
    const plan = await tester.bisectMods({ modsDir: source, candidateFiles: options.candidateFiles, dryRun: true });
    for (const name of options.candidateFiles ?? []) {
      if (!fs.existsSync(path.join(source, name))) throw new Error(`Missing bisection candidate: ${name}`);
    }
    const timeout = options.startupTimeoutMs ?? 120000;
    const poll = options.pollIntervalMs ?? 1000;
    const observation = options.observationMs ?? 15000;
    const startGrace = options.startGraceMs ?? 15000;
    if (![timeout, poll, observation, startGrace].every(value => Number.isSafeInteger(value) && value <= 2_147_483_647)) {
      throw new Error("Runtime trial timing must use bounded integer milliseconds");
    }
    if (timeout <= observation || poll <= 0 || observation < 0) throw new Error("Startup timeout must exceed the observation period and polling must be positive");
    if (startGrace < 0) throw new Error("Start grace must be nonnegative");
    if (options.maxIterations !== undefined && (!Number.isSafeInteger(options.maxIterations) || options.maxIterations < 1)) {
      throw new Error("Runtime bisection requires a positive iteration limit");
    }
    const grace = Math.min(startGrace, timeout);
    if (options.dryRun) return plan;
    if (!plan.totalTested) return { ...plan, evidence: "inconclusive" };
    syncEngineMod.assertProfilePreflight(profile, { apiUrl: client.getApiUrl?.(), requireAmp: true, requireSave: true, requireProbe: true, stagingOnly: true, existingTargets: true, runtime: true });
    const ledger = this.deps.ledger ?? new ActionLedger();
    const saves = this.deps.saveManager ?? new syncEngineMod.SaveBackupManager();
    const sync = this.deps.deltaSync ?? new syncEngineMod.DeltaSyncEngine();
    const health = this.deps.healthProbe ?? new diagnosticsMod.UniversalHealthProbe();
    const snapshots: Array<{ target: string; backup: SaveBackupManifest }> = [];
    let release: (() => void) | undefined; const pathReleases: Array<() => void> = [];
    let wasRunning = false; let lifecycleTouched = false; let mutated = false; let retain = false; let completed = false;
    const action = ledger.recordAction({ type: "test", instanceId: instance, status: "pending", description: "AMP staging runtime bisection", details: { profileName: profile.profileName, crashSignature } });
    // Two consecutive Stopped polls: a start AMP queued but had not begun must not fire under the next restore.
    const stop = async () => { await client.stopInstance(instance); await waitForAmpState(client, instance, "Stopped", timeout, poll, { stablePolls: 2 }); };
    try {
      release = acquireInstanceLock(profile);
      // Staging is locked with the targets, so contention is found before the instance is stopped.
      for (const target of [source, ...targets].sort()) pathReleases.push(syncEngineMod.acquireOperationLock(target));
      wasRunning = ampEntryState((await client.getStatus(instance)).appState);
      ledger.updateActionStatus(action.actionId, "pending", { wasRunning, recovery: snapshots });
      lifecycleTouched = true; await stop();
      for (const target of targets) {
        const backup = await saves.createBackup({ sourcePath: target, backupDir, gameFamily: profile.gameFamily });
        snapshots.push({ target, backup });
        ledger.updateActionStatus(action.actionId, "pending", { recovery: snapshots });
      }
      const result = await tester.bisectMods({ modsDir: source, candidateFiles: options.candidateFiles, maxIterations: options.maxIterations, testRunner: async () => {
        mutated = true;
        ledger.updateActionStatus(action.actionId, "pending", { mutationStarted: true });
        await saves.restoreBackup({ backupIdOrPath: snapshots[1].backup.archivePath, expectedManifest: snapshots[1].backup, targetPath: targets[1], lockHeld: true, discardReplacedTarget: true });
        const copied = await sync.syncDirectories(source, targets[0], { lockHeld: true, excludePatterns: [/^CONFLICTS(?:\/|$)/i, /^\./] });
        if (!copied.success) throw new Error(copied.errors.join("; "));
        const oldMessages = new Set((await client.getConsoleUpdates(instance)).entries.map(entry => JSON.stringify(entry)));
        const idle = (await client.getStatus(instance)).appState;
        const launched = Date.now(); let matched = false; let healthySince: number | undefined; let leftIdle = false;
        const sawCrash = async () => (await client.getConsoleUpdates(instance)).entries.some(entry => !oldMessages.has(JSON.stringify(entry)) && entry.contents.includes(crashSignature));
        try {
          await client.startInstance(instance);
          do {
            matched ||= await sawCrash();
            const state = await client.getStatus(instance);
            if (["Stopped", "Failed"].includes(state.appState)) {
              // The crash can be logged between this iteration's console read and its status read.
              matched ||= await sawCrash();
              if (matched) return { passed: false, errorSignature: crashSignature };
              // Core/Start is asynchronous: the pre-start state can still be reported before the start begins.
              // It is an exit only once the start was seen to begin or the grace has passed; a new Failed is one at once.
              const exited = leftIdle || state.appState !== idle || Date.now() - launched >= grace;
              if (exited) throw new Error(leftIdle || state.appState !== idle ? "Runtime trial stopped without the expected crash signature; result is inconclusive" : `Runtime trial never left ${state.appState} and produced no crash signature; result is inconclusive`);
            } else leftIdle = true;
            // A matching line alone is insufficient if the game goes on to pass
            // the entire healthy observation window.
            if (state.appState === "Ready" && (await health.probe(profileProbeOptions(profile))).online) {
              healthySince ??= Date.now();
              if (Date.now() - healthySince >= observation) return { passed: true };
            } else healthySince = undefined;
            if (Date.now() - launched >= timeout) {
              // A crash loop (AMP auto-restart) never settles in Stopped; the matched signature is still the verdict.
              if (matched) return { passed: false, errorSignature: crashSignature };
              throw new Error("Runtime trial timed out without a verified matching crash or stable health");
            }
            await new Promise(resolve => setTimeout(resolve, poll));
          } while (true);
        } finally { await stop(); }
      } });
      ledger.updateActionStatus(action.actionId, "pending", { result });
      completed = true;
      return result;
    } finally {
      try {
        if (lifecycleTouched) {
          await stop();
          if (mutated) {
            // A failed world restore must not prevent independent recovery of the mods.
            const failures: string[] = [];
            for (const snapshot of [...snapshots].reverse()) {
              try {
                await saves.restoreBackup({ backupIdOrPath: snapshot.backup.archivePath, expectedManifest: snapshot.backup, targetPath: snapshot.target, lockHeld: true, discardReplacedTarget: true });
              } catch (error) {
                failures.push(`${snapshot.target}: ${publicErrorMessage(error)}`);
              }
            }
            if (failures.length) throw new Error(failures.join("; "));
          }
          if (wasRunning) { await client.startInstance(instance); await waitForAmpState(client, instance, "Ready", timeout, poll); await waitForHealth(health, profile, timeout, poll, "Original instance health"); }
        }
        ledger.updateActionStatus(action.actionId, completed ? "success" : "failure", { originalStateRestored: true });
      } catch (error) {
        retain = true; ledger.updateActionStatus(action.actionId, "failure", { recoveryFailed: true, recovery: snapshots });
        throw new Error(`Runtime bisection recovery failed; retain locks and archives: ${publicErrorMessage(error)}`);
      } finally { if (!retain) { for (const unlock of pathReleases.reverse()) unlock(); release?.(); } }
    }
  }
}
