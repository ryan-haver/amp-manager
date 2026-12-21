import { isDeepStrictEqual } from "node:util";
import type { ActionLedger } from "./action-ledger.js";
import type { ActionHistoryEntry, ActionStatus, ConflictReport, ConflictResolutionPolicy, IGameAdapter, ModConflict, ServerProfile } from "@amp-manager/types";

/** Both transports use Node timers. Larger values would get truncated to a one millisecond wait. */
export function assertDeploymentTiming(timeout: number, poll: number): void {
  if (![timeout, poll].every(ms => Number.isSafeInteger(ms) && ms > 0 && ms <= 2_147_483_647)) {
    throw new Error("Deployment timeouts must be positive bounded integer milliseconds");
  }
}

/** The first read identifies what to lock. Verify that same plan once all the locks are held. */
export function assertDeploymentUnchanged(ledger: ActionLedger, action: ActionHistoryEntry): void {
  if (!isDeepStrictEqual(ledger.getAction(action.actionId), action)) {
    throw new Error("The deployment record changed while its locks were being acquired; nothing was restored");
  }
}

export function writeDeployment(ledger: ActionLedger, actionId: string, status: ActionStatus, details: Record<string, unknown>): void {
  if (!ledger.updateActionStatus(actionId, status, details)) throw new Error("Deployment journal disappeared");
}

/** A single stale lease must not leak the other directory or instance leases. */
export function releaseDeploymentLocks(releases: Array<() => void>): void {
  const errors: unknown[] = [];
  for (const release of releases.reverse()) {
    try { release(); } catch (error) { errors.push(error); }
  }
  if (errors.length) throw new AggregateError(errors, "Could not release all deployment locks");
}

/** A failed start or probe is not evidence that a deliberate recovery drill ran. */
export class InjectedHealthFailure extends Error {
  constructor() { super("Simulated post-deployment health failure"); }
}

/** Quarantine evidence lives in staging and must never reach a live mods directory, local or remote. */
export const STAGING_EXCLUDES: RegExp[] = [/^CONFLICTS(?:\/|$)/i, /\.resolution-manifest\.json$/i];

export const isBlockingConflict = (conflict: ModConflict): boolean => conflict.severity === "Critical" || conflict.severity === "High";

/** Profile copy that is safe to journal: no credentials, no raw secrets, only the secret's environment variable name. */
export function sanitiseProfile(profile: ServerProfile, transport: "local" | "amp"): ServerProfile {
  return {
    profileName: profile.profileName, displayName: profile.displayName, gameFamily: profile.gameFamily, purpose: profile.purpose, transport, enabled: profile.enabled,
    amp: profile.amp ? { apiUrl: profile.amp.apiUrl, instanceId: profile.amp.instanceId } : undefined,
    paths: { ...profile.paths },
    healthProbe: profile.healthProbe ? { host: profile.healthProbe.host, port: profile.healthProbe.port, protocol: profile.healthProbe.protocol, rconPort: profile.healthProbe.rconPort, rconPasswordEnv: profile.healthProbe.rconPasswordEnv } : undefined,
  };
}

export interface ConflictStageOptions {
  autoResolveConflicts?: boolean;
  conflictPolicy?: ConflictResolutionPolicy;
  dryRun: boolean;
  /** Called once, before staging is changed, so the caller can snapshot it for restore-on-failure. */
  beforeResolve: () => Promise<void>;
}
export interface ConflictStageResult { report: ConflictReport; outcome: "none" | "left" | "previewed" | "resolved" }

/**
 * The one conflict stage of local and AMP deployments. With autoResolveConflicts === false only Critical/High
 * conflicts block and lower severities are left as reported; otherwise conflicts are resolved in staging and a
 * remaining Critical/High conflict blocks.
 */
export async function runConflictStage(adapter: IGameAdapter, source: string, options: ConflictStageOptions, detected?: ConflictReport): Promise<ConflictStageResult> {
  const report = await (detected ?? adapter.detectConflicts(source));
  if (!report.conflicts.length) return { report, outcome: "none" };
  if (options.autoResolveConflicts === false) {
    if (report.conflicts.some(isBlockingConflict)) throw new Error("Unresolved blocking conflicts (Critical/High) block deployment; resolve them in staging or enable autoResolveConflicts");
    return { report, outcome: "left" };
  }
  if (!options.dryRun) await options.beforeResolve();
  await adapter.resolveConflicts(report, options.conflictPolicy ?? "keep_newest", { dryRun: options.dryRun });
  if (options.dryRun) return { report, outcome: "previewed" };
  if ((await adapter.detectConflicts(source)).conflicts.some(isBlockingConflict)) throw new Error("Blocking conflicts remain after resolution");
  return { report, outcome: "resolved" };
}
