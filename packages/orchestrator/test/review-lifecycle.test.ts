import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AmpClient } from "@amp-manager/amp-client";
import type { ServerProfile } from "@amp-manager/types";
import { ActionLedger, AmpRuntimeBisector, DeploymentPipeline } from "../src/index.js";
import { ampEntryState, stopAndWait, waitForAmpState, waitForHealth } from "../src/amp-lifecycle.js";

/**
 * Review finding #8 and the lifecycle decisions that came with it: AMP processes Core/Start asynchronously, so
 * "Stopped" right after a start request is not an exit; Failed is a crashed (not running) server; states that
 * need an operator fail at once instead of burning the timeout.
 */
const statusClient = (states: string[]) => {
  let index = 0;
  return { getStatus: vi.fn(async () => ({ appState: states[Math.min(index++, states.length - 1)] })) } as unknown as AmpClient;
};

describe("lifecycle states (review #8)", () => {
  it("treats Ready as running, Stopped and Failed as not running, and names every other state", () => {
    expect(ampEntryState("Ready")).toBe(true);
    expect(ampEntryState("Stopped")).toBe(false);
    expect(ampEntryState("Failed")).toBe(false);
    for (const state of ["Starting", "Stopping", "Updating", "AwaitingUserInput", "Suspended", "Indeterminate"]) expect(() => ampEntryState(state)).toThrow(new RegExp(`busy: ${state}`));
    expect(() => ampEntryState("Sleeping")).toThrow(/Sleeping.*wake or stop/);
  });

  it.each(["AwaitingUserInput", "Suspended", "Maintainence"])("fails at once on %s instead of waiting out the timeout", async state => {
    const started = Date.now();
    await expect(waitForAmpState(statusClient(["Starting", state]), "i", "Ready", 60000, 1)).rejects.toThrow(new RegExp(`${state}.*operator`));
    await expect(waitForAmpState(statusClient([state]), "i", "Stopped", 60000, 1)).rejects.toThrow(/operator/);
    expect(Date.now() - started).toBeLessThan(5000);
  });

  it("fails fast on Failed while waiting for Ready once the start was seen to begin, but polls through a stale Failed", async () => {
    await expect(waitForAmpState(statusClient(["Stopped", "Starting", "Failed"]), "i", "Ready", 60000, 1)).rejects.toThrow(/Failed while waiting for Ready/);
    // A crashed instance still reports Failed on the first polls after the start request.
    await expect(waitForAmpState(statusClient(["Failed", "Failed", "Starting", "Ready"]), "i", "Ready", 60000, 1)).resolves.toBeUndefined();
    // ...and a Failed that never changes ends after the grace, not after the full timeout.
    await expect(waitForAmpState(statusClient(["Failed"]), "i", "Ready", 40, 1)).rejects.toThrow(/Failed while waiting for Ready/);
  });

  it("accepts Failed as stopped and can require consecutive Stopped polls", async () => {
    await expect(waitForAmpState(statusClient(["Stopping", "Failed"]), "i", "Stopped", 1000, 1)).resolves.toBeUndefined();
    const flapping = statusClient(["Stopped", "Starting", "Stopped", "Stopped"]);
    await waitForAmpState(flapping, "i", "Stopped", 1000, 1, { stablePolls: 2 });
    expect(flapping.getStatus).toHaveBeenCalledTimes(4);
    await expect(waitForAmpState(statusClient(["Starting"]), "i", "Stopped", 20, 1)).rejects.toThrow(/Timed out waiting for AMP Stopped \(last state: Starting\)/);
  });

  it("reconciles a failed stop request with the reported state before treating it as a change (#13.3)", async () => {
    const fixture = (after: string) => {
      let state = "Ready";
      const began = vi.fn();
      const client = { getStatus: vi.fn(async () => ({ appState: state })), stopInstance: vi.fn(async () => { state = after; throw new Error("ECONNRESET"); }) } as unknown as AmpClient;
      return { began, run: stopAndWait(client, "i", 200, 1, began) };
    };
    // Never arrived: nothing changed, so the caller may release its locks.
    const refused = fixture("Ready");
    await expect(refused.run).rejects.toThrow(/ECONNRESET/); expect(refused.began).not.toHaveBeenCalled();
    // The response was lost but the instance did stop: the request is treated as applied.
    const applied = fixture("Stopped");
    await expect(applied.run).resolves.toBeUndefined(); expect(applied.began).toHaveBeenCalledTimes(1);
    // The lifecycle moved without reaching a stop: reported as a change and as the failure it is.
    const uncertain = fixture("Stopping");
    await expect(uncertain.run).rejects.toThrow(/ECONNRESET/); expect(uncertain.began).toHaveBeenCalledTimes(1);
  });

  it("polls game readiness instead of trusting one probe", async () => {
    const profile = { profileName: "p", healthProbe: { host: "h", port: 1, protocol: "tcp" } } as unknown as ServerProfile;
    let calls = 0;
    const health = { probe: vi.fn(async () => ({ online: ++calls >= 3 })) } as never;
    await expect(waitForHealth(health, profile, 1000, 1)).resolves.toMatchObject({ online: true });
    expect(calls).toBe(3);
    await expect(waitForHealth({ probe: async () => ({ online: false }) } as never, profile, 20, 1, "Fixture readiness")).rejects.toThrow(/Fixture readiness timed out/);
  });
});

describe("runtime bisection against asynchronous AMP startup (review #8)", () => {
  let root: string; let remote: string; let state: string; let profile: ServerProfile; let ledger: ActionLedger;
  let client: AmpClient; let starts: number; let lag: number; let crashes: (mods: string[]) => boolean; let signature: boolean; let loop: boolean; let stuck: boolean; let instant: boolean; let failed: boolean;
  const mods = () => fs.readdirSync(path.join(remote, "mods"));
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "amp-review-bisect-")); remote = path.join(root, "remote"); state = "Ready"; starts = 0; lag = 0; signature = true; loop = false; stuck = false; instant = false; failed = false;
    for (const dir of ["remote/mods", "remote/world", "staging", "backups"]) fs.mkdirSync(path.join(root, dir), { recursive: true });
    fs.writeFileSync(path.join(remote, "mods", "old.jar"), "original"); fs.writeFileSync(path.join(remote, "world", "save.dat"), "world");
    fs.writeFileSync(path.join(root, "staging", "good.jar"), "good"); fs.writeFileSync(path.join(root, "staging", "zz-bad.jar"), "bad");
    vi.stubEnv("AMP_STATE_DIR", path.join(root, "state"));
    crashes = names => names.includes("zz-bad.jar");
    profile = { profileName: "staging", displayName: "Staging", purpose: "staging", transport: "local", enabled: true, gameFamily: "generic-amp", amp: { apiUrl: "http://fake.invalid", instanceId: "staging" },
      paths: { localStagingMods: path.join(root, "staging"), remoteMods: path.join(remote, "mods"), remoteSavePath: path.join(remote, "world"), localBackupDir: path.join(root, "backups") }, healthProbe: { host: "unused.invalid", port: 12345, protocol: "tcp" } };
    ledger = new ActionLedger(path.join(root, "ledger.json"));
    // Core/Start returns at once; the state stays Stopped for `lag` polls, then Starting, then Ready or (crash) Stopped.
    let pending: string[] = []; let wait = 0; let crashed = false;
    client = {
      getApiUrl: () => "http://fake.invalid",
      getStatus: vi.fn(async () => { if (pending.length) { if (wait > 0) wait--; else { state = pending.shift()!; if (state === "Stopped" || (loop && state === "Starting")) crashed = true; } } return { appState: state, running: state === "Ready" }; }),
      stopInstance: vi.fn(async () => { pending = []; state = "Stopped"; return {}; }),
      startInstance: vi.fn(async () => { starts++; crashed = false; wait = lag; const bad = crashes(mods()); if (stuck && !mods().includes("old.jar")) return {}; if (instant && bad) { crashed = true; return {}; } if (failed && bad) { state = "Failed"; return {}; } pending = bad ? (loop ? ["Starting", "Restarting", "Starting", "Restarting", "Starting"] : ["Starting", "Stopped"]) : ["Starting", "Ready"]; if (loop && bad) crashed = true; return {}; }),
      getConsoleUpdates: vi.fn(async () => ({ entries: crashed && signature ? [{ timestamp: String(starts), contents: "EXPECTED_CRASH in mod", source: "t", type: "Error" }] : [] })),
    } as unknown as AmpClient;
  });
  afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); fs.rmSync(root, { recursive: true, force: true }); });
  const bisector = () => new AmpRuntimeBisector({ ampClient: client, ledger, healthProbe: { probe: async () => ({ online: true }) } as never });
  const run = (extra: Record<string, unknown> = {}) => bisector().run({ profile, modsDir: profile.paths.localStagingMods!, crashSignature: "EXPECTED_CRASH", startupTimeoutMs: 3000, observationMs: 0, pollIntervalMs: 1, ...extra });

  it.each([1, 3])("isolates the culprit when AMP still reports Stopped for %i poll(s) after the start request", async polls => {
    lag = polls;
    const result = await run();
    expect(result.logSummary[0]).toContain("control PASSED");
    expect(result.culpritFiles).toEqual(["zz-bad.jar"]); expect(result.evidence).toBe("runtime");
    expect(state).toBe("Ready"); expect(mods()).toEqual(["old.jar"]);
    expect(fs.readdirSync(path.join(root, "staging")).sort()).toEqual(["good.jar", "zz-bad.jar"]);
  });

  it("still reports an exit without the signature as inconclusive once the start was seen to begin", async () => {
    lag = 2; signature = false; crashes = names => !names.includes("old.jar");
    await expect(run()).rejects.toThrow(/stopped without the expected crash signature; result is inconclusive/);
    expect(state).toBe("Ready");
  });

  it("gives up on an instance that never leaves Stopped after the start grace, not at the first poll", async () => {
    stuck = true;
    const started = Date.now();
    await expect(run({ startGraceMs: 60 })).rejects.toThrow(/never left Stopped.*inconclusive/);
    expect(Date.now() - started).toBeGreaterThanOrEqual(55);
    expect(vi.mocked(client.getStatus).mock.calls.length).toBeGreaterThan(5);
  });

  it("takes an instant crash as the verdict at once, without waiting out the start grace", async () => {
    // The process dies before AMP ever reports Starting: the state never leaves Stopped but the signature is logged.
    instant = true;
    const started = Date.now();
    const result = await run({ startupTimeoutMs: 60000, startGraceMs: 30000 });
    expect(result.culpritFiles).toEqual(["zz-bad.jar"]); expect(result.evidence).toBe("runtime");
    expect(Date.now() - started).toBeLessThan(20000);
    expect(state).toBe("Ready"); expect(mods()).toEqual(["old.jar"]);
  });

  it("takes a new Failed state as an exit at once", async () => {
    signature = false; failed = true; crashes = names => !names.includes("old.jar");
    const started = Date.now();
    await expect(run({ startupTimeoutMs: 60000, startGraceMs: 30000 })).rejects.toThrow(/stopped without the expected crash signature; result is inconclusive/);
    expect(Date.now() - started).toBeLessThan(20000);
    expect(state).toBe("Ready");
  });

  it("polls the game probe when the original instance is resumed instead of trusting one probe after Ready", async () => {
    // The game port opens a moment after AMP reports Ready: the first probe after every start is offline.
    let sinceStart = 0;
    const start = vi.mocked(client.startInstance).getMockImplementation()!;
    vi.mocked(client.startInstance).mockImplementation(async (...args) => { sinceStart = 0; return start(...args); });
    const probe = vi.fn(async () => ({ online: ++sinceStart >= 2 }));
    const result = await new AmpRuntimeBisector({ ampClient: client, ledger, healthProbe: { probe } as never })
      .run({ profile, modsDir: profile.paths.localStagingMods!, crashSignature: "EXPECTED_CRASH", startupTimeoutMs: 3000, observationMs: 0, pollIntervalMs: 1 });
    expect(result.culpritFiles).toEqual(["zz-bad.jar"]);
    expect(state).toBe("Ready"); expect(mods()).toEqual(["old.jar"]);
    expect(ledger.getHistory({ type: "test" }).at(-1)?.status).toBe("success");
  });

  it("returns the crash verdict for a crash loop that never settles in Stopped", async () => {
    loop = true;
    const result = await run({ startupTimeoutMs: 150 });
    expect(result.culpritFiles).toEqual(["zz-bad.jar"]); expect(result.evidence).toBe("runtime");
  });

  it("locks staging together with the targets, so contention is found before the instance is stopped", async () => {
    const { syncEngineMod } = await import("../src/workspace-loader.js");
    const foreign = syncEngineMod.withOperationContext(() => syncEngineMod.acquireOperationLock(profile.paths.localStagingMods!));
    try { await expect(run()).rejects.toThrow(/Operation locked/); } finally { foreign(); }
    expect(client.stopInstance).not.toHaveBeenCalled();
    expect(fs.readdirSync(path.join(root, "backups"))).toEqual([]);
    expect(fs.existsSync(`${profile.paths.remoteMods}.amp-operation.lock`)).toBe(false);
  });

  it("deploys to and bisects on a crashed (Failed) instance, and names a busy state", async () => {
    state = "Failed";
    const deployed = await new DeploymentPipeline({ ampClient: client, ledger }).run({ profile, readinessTimeoutMs: 200, pollIntervalMs: 1 });
    expect(deployed.success, JSON.stringify(deployed.steps)).toBe(true);
    expect(client.startInstance).not.toHaveBeenCalled();
    state = "Updating";
    const refused = await new DeploymentPipeline({ ampClient: client, ledger }).run({ profile, readinessTimeoutMs: 200, pollIntervalMs: 1 });
    expect(refused.success).toBe(false); expect(refused.steps.at(-1)?.message).toMatch(/busy: Updating/);
    await expect(run()).rejects.toThrow(/busy: Updating/);
  });
});
