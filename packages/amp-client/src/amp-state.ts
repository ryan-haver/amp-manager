import type { AmpAppState } from "@amp-manager/types";
/** AMP's `ApplicationState` enum, value for value. Do not add aliases: every number here is a real AMP state. */
export const NUMERIC_APP_STATE_MAP: Record<number, AmpAppState> = {
  [-1]: "Undefined",
  0: "Stopped",
  5: "PreStart",
  7: "Configuring",
  10: "Starting",
  20: "Ready",
  30: "Restarting",
  40: "Stopping",
  45: "PreparingForSleep",
  50: "Sleeping",
  60: "Waiting",
  70: "Installing",
  75: "Updating",
  80: "AwaitingUserInput",
  100: "Failed",
  200: "Suspended",
  250: "Maintainence",
  999: "Indeterminate",
};

export const VALID_AMP_APP_STATES: readonly AmpAppState[] = [
  "Undefined",
  "Stopped",
  "PreStart",
  "Configuring",
  "Starting",
  "Ready",
  "Restarting",
  "Stopping",
  "PreparingForSleep",
  "Sleeping",
  "Waiting",
  "Updating",
  "Installing",
  "AwaitingUserInput",
  "Offline",
  "Failed",
  "Suspended",
  "Maintainence",
  "Indeterminate",
];

/**
 * Whether the application is up and usable. Only `Ready` counts: transitional states (starting, restarting,
 * stopping), sleep states (`PreparingForSleep`, `Sleeping`), `Waiting` and `AwaitingUserInput` are not running.
 */
export function isRunningAppState(state: AmpAppState): boolean {
  return state === "Ready";
}

/**
 * Normalizes AMP's numeric or string AppState representation into canonical `AmpAppState`.
 * An unknown number is `Indeterminate`; `-1` (Undefined) defers to `runningFallback` when one is given.
 */
export function normalizeAppState(rawState: unknown, runningFallback?: boolean): AmpAppState {
  if (typeof rawState === "number" && Number.isFinite(rawState)) {
    if (rawState === -1 && typeof runningFallback === "boolean") {
      return runningFallback ? "Ready" : "Stopped";
    }
    return NUMERIC_APP_STATE_MAP[rawState] ?? "Indeterminate";
  }

  if (typeof rawState === "string" && rawState.trim().length > 0) {
    const trimmed = rawState.trim();
    const numeric = Number(trimmed);
    if (!Number.isNaN(numeric) && NUMERIC_APP_STATE_MAP[numeric] !== undefined) {
      return NUMERIC_APP_STATE_MAP[numeric];
    }

    const lower = trimmed.toLowerCase();
    if (lower === "running" || lower === "online") {
      return "Ready";
    }
    if (lower === "maintenance") {
      return "Maintainence";
    }

    const matched = VALID_AMP_APP_STATES.find((s) => s.toLowerCase() === lower);
    if (matched) {
      return matched;
    }
  }

  if (typeof runningFallback === "boolean") {
    return runningFallback ? "Ready" : "Stopped";
  }

  return "Undefined";
}
