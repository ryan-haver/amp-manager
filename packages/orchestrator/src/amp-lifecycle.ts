import type { AmpClient } from "@amp-manager/amp-client";
import type { ServerHealthProbeResult, ServerProfile } from "@amp-manager/types";
import { syncEngineMod } from "./workspace-loader.js";

export function profileProbeOptions(profile: ServerProfile) {
  if (!profile.healthProbe) throw new Error("Health probe is not configured");
  const { rconPasswordEnv, rconPort, ...probe } = profile.healthProbe;
  if (rconPasswordEnv !== undefined) syncEngineMod.assertRconSecretEnvName(rconPasswordEnv);
  const password = rconPasswordEnv ? process.env[rconPasswordEnv] : undefined;
  if (probe.protocol === "rcon" && !password) throw new Error("RCON profile probe requires rconPasswordEnv naming a configured secret");
  // `port` is the game/query port; an RCON probe must dial `rconPort` when the profile declares one.
  // Profiles that put the RCON port in `port` (and omit `rconPort`) keep working unchanged.
  const port = probe.protocol === "rcon" && rconPort !== undefined ? rconPort : probe.port;
  return { ...probe, port, ...(password ? { rconPassword: password } : {}) };
}

/** States no lifecycle request can leave: waiting them out only burns the timeout. */
const OPERATOR_STATES: readonly string[] = ["AwaitingUserInput", "Suspended", "Maintainence"];
/** Failed is a crashed, not-running application: as deployable and recoverable as a stopped one. */
const notRunning = (state: string): boolean => state === "Stopped" || state === "Failed";

/**
 * Entry gate for lifecycle transactions: true when the instance runs (Ready), false when it does not
 * (Stopped, or Failed after a crash). Every other state is in transition or needs an operator and is refused by name.
 */
export function ampEntryState(appState: string): boolean {
  if (appState === "Ready") return true;
  if (notRunning(appState)) return false;
  throw new Error(`Instance busy: ${appState}${appState === "Sleeping" ? " (wake or stop it before retrying)" : ""}`);
}

export interface WaitForAmpStateOptions {
  /** Consecutive matching polls required. A start AMP has queued but not begun still reports Stopped once. */
  stablePolls?: number;
}

/**
 * Polls until the instance reports `expected`. "Stopped" is also satisfied by Failed (nothing is running).
 * States that need an operator fail at once; so does Failed while waiting for Ready, once the start was seen
 * to begin or a short grace has passed (AMP processes Core/Start asynchronously, so the first polls after a
 * start request can still show the previous Stopped/Failed).
 */
export async function waitForAmpState(client: AmpClient, instanceId: string, expected: "Stopped" | "Ready", timeoutMs = 120000, pollMs = 1000, options: WaitForAmpStateOptions = {}): Promise<void> {
  const started = Date.now(), deadline = started + timeoutMs, required = Math.max(1, options.stablePolls ?? 1);
  const failedGrace = Math.min(timeoutMs, Math.max(5 * pollMs, 15000));
  let stable = 0, progressed = false;
  do {
    const state = (await client.getStatus(instanceId)).appState;
    if (state === expected || (expected === "Stopped" && state === "Failed")) { if (++stable >= required) return; }
    else {
      stable = 0;
      if (OPERATOR_STATES.includes(state)) throw new Error(`AMP instance is ${state}; it cannot reach ${expected} without operator action`);
      if (state === "Failed" && (progressed || Date.now() - started >= failedGrace)) throw new Error(`AMP instance Failed while waiting for ${expected}`);
      if (!notRunning(state)) progressed = true;
    }
    if (Date.now() >= deadline) throw new Error(`Timed out waiting for AMP ${expected}${stable ? "" : ` (last state: ${state})`}`);
    await new Promise(resolve => setTimeout(resolve, pollMs));
  } while (true);
}

/**
 * Stop for an explicit recovery. `began` fires once the lifecycle may have changed, so a caller can tell a
 * request that never took effect (nothing to protect: release its locks) from an interrupted transaction.
 * A stop whose response was lost but which did stop the instance is treated as applied.
 */
export async function stopAndWait(client: AmpClient, instanceId: string, timeoutMs = 120000, pollMs = 1000, began?: () => void): Promise<void> {
  const before = (await client.getStatus(instanceId)).appState;
  try { await client.stopInstance(instanceId); }
  catch (error) {
    let after: string;
    try { after = (await client.getStatus(instanceId)).appState; } catch { began?.(); throw error; }
    if (!notRunning(after)) { if (after !== before) began?.(); throw error; }
  }
  began?.();
  await waitForAmpState(client, instanceId, "Stopped", timeoutMs, pollMs);
}

export interface HealthProber { probe(options: ReturnType<typeof profileProbeOptions>): Promise<ServerHealthProbeResult> }

/** AMP reports Ready before the game/RCON port accepts connections, so one probe right after Ready is not a verdict. */
export async function waitForHealth(health: HealthProber, profile: ServerProfile, timeoutMs = 120000, pollMs = 1000, label = "Game readiness"): Promise<ServerHealthProbeResult> {
  const deadline = Date.now() + timeoutMs;
  do {
    const result = await health.probe(profileProbeOptions(profile));
    if (result.online) return result;
    if (Date.now() >= deadline) throw new Error(`${label} timed out`);
    await new Promise(resolve => setTimeout(resolve, pollMs));
  } while (true);
}
