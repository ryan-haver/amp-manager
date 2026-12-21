import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ServerProfile } from "@amp-manager/types";
import { AmpApiError, type AmpClient } from "@amp-manager/amp-client";
import { ActionLedger } from "../src/action-ledger.js";
import { AmpRuntimeBisector, type RuntimeBisectOptions } from "../src/runtime-bisector.js";
import { stopAndWait, waitForAmpState } from "../src/amp-lifecycle.js";
import { syncEngineMod } from "../src/workspace-loader.js";
import type { DeploymentPipelineDeps } from "../src/deployment-pipeline.js";

let root: string, mods: string, save: string, staging: string, profile: ServerProfile;
let client: AmpClient, ledger: ActionLedger, state: string;
const crashSignature = "fixture-failed";
const host = "https://panel.invalid";
const fileText = (folder: string, name: string) => fs.readFileSync(path.join(folder, name), "utf8");

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "amp-runtime-evidence-"));
  vi.stubEnv("AMP_STATE_DIR", path.join(root, "state"));
  [mods, save, staging] = ["mods", "world", "staging"].map(dir => path.join(root, dir));
  for (const dir of [mods, save, staging]) fs.mkdirSync(dir);
  fs.writeFileSync(path.join(mods, "original"), "prod");
  fs.writeFileSync(path.join(save, "save"), "world");
  fs.writeFileSync(path.join(staging, "test"), "inert");
  profile = {
    profileName: "fixture", displayName: "Fixture", enabled: true, transport: "local", purpose: "staging",
    amp: { apiUrl: host, instanceId: "fixture" }, gameFamily: "generic-amp",
    paths: { localStagingMods: staging, remoteMods: mods, remoteSavePath: save, localBackupDir: path.join(root, "backups") },
    healthProbe: { host: "fixture.invalid", port: 1234 },
  };
  state = "Stopped";
  ledger = new ActionLedger(path.join(root, "ledger.json"));
  client = {
    getApiUrl: () => host,
    getStatus: vi.fn(async () => ({ appState: state })),
    stopInstance: vi.fn(async () => { state = "Stopped"; }),
    startInstance: vi.fn(async () => { state = "Ready"; }),
    getConsoleUpdates: vi.fn(async () => ({ entries: [] })),
  } as unknown as AmpClient;
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  fs.rmSync(root, { recursive: true, force: true });
});

const request = (): RuntimeBisectOptions => ({ profile, modsDir: staging, crashSignature });
const run = (options: Partial<RuntimeBisectOptions> = {}, deps: DeploymentPipelineDeps = {}) =>
  new AmpRuntimeBisector({ ampClient: client, ledger, healthProbe: { probe: async () => ({ online: true }) } as never, ...deps })
    .run({ ...request(), startupTimeoutMs: 800, pollIntervalMs: 1, observationMs: 0, ...options });

describe("runtime input validation", () => {
  it("previews without starting a trial and rejects missing prerequisites before stopping", async () => {
    expect(await run({ dryRun: true })).toMatchObject({ evidence: "preview", totalTested: 1 });
    await expect(run({ profile: { ...profile, healthProbe: undefined } })).rejects.toThrow("probe");
    await expect(run({ crashSignature: " " })).rejects.toThrow("specific");
    await expect(run({ modsDir: save })).rejects.toThrow("must match");
    await expect(run({ candidateFiles: ["missing"] })).rejects.toThrow("Missing bisection candidate");
    await expect(run({ profile: { ...profile, paths: { ...profile.paths, remoteMods: save } } })).rejects.toThrow("disjoint");
    await expect(run({ profile: { ...profile, paths: { ...profile.paths, remoteMods: path.join(mods, "original") } } })).rejects.toThrow("Expected directory");
    fs.unlinkSync(path.join(staging, "test"));
    expect(await run()).toMatchObject({ evidence: "inconclusive", totalTested: 0 });
    expect(client.stopInstance).not.toHaveBeenCalled();
    expect(ledger.getHistory()).toEqual([]);
  });

  it("bounds timeouts and the number of trials", async () => {
    for (const options of [
      { startupTimeoutMs: NaN }, { pollIntervalMs: Infinity }, { observationMs: 800 }, { startGraceMs: -1 },
      { maxIterations: 0 }, { observationMs: -1 }, { pollIntervalMs: 0 }, { pollIntervalMs: 2 ** 31 },
    ]) await expect(run(options)).rejects.toThrow(/timing|timeout|grace|iteration/i);
    expect(client.stopInstance).not.toHaveBeenCalled();
  });

  it("applies the default dependencies before rejecting a busy instance", async () => {
    state = "Suspended";
    await expect(new AmpRuntimeBisector({ ampClient: client }).run(request())).rejects.toThrow("busy");
    expect(client.stopInstance).not.toHaveBeenCalled();
    syncEngineMod.acquireOperationLock(staging)();
  });

  it("reports an incomplete two-poll stop and uncertain lifecycle changes", async () => {
    await expect(waitForAmpState(client, "fixture", "Stopped", 0, 1, { stablePolls: 2 })).rejects.toThrow(/waiting for AMP Stopped$/);
    const began = vi.fn();
    vi.mocked(client.stopInstance).mockRejectedValueOnce(new Error("stop lost"));
    vi.mocked(client.getStatus).mockResolvedValueOnce({ appState: "Ready" } as never).mockRejectedValueOnce(new Error("disconnected"));
    await expect(stopAndWait(client, "fixture", 300, 1, began)).rejects.toThrow("stop lost");
    expect(began).toHaveBeenCalledOnce();
  });
});

describe("trial recovery", () => {
  it("restarts the original instance without replacing files if snapshot creation fails", async () => {
    state = "Ready";
    const saveManager = new syncEngineMod.SaveBackupManager();
    vi.spyOn(saveManager, "createBackup").mockRejectedValueOnce(new Error("storage full"));
    const restore = vi.spyOn(saveManager, "restoreBackup");
    await expect(run({ candidateFiles: ["test"] }, { saveManager })).rejects.toThrow("storage full");
    expect(restore).not.toHaveBeenCalled();
    expect(client.startInstance).toHaveBeenCalledOnce();
    expect(state).toBe("Ready");
    expect(ledger.getHistory()[0]).toMatchObject({ status: "failure", details: { originalStateRestored: true } });
  });

  it("rejects a failed transfer and restores both original directories", async () => {
    const deltaSync = new syncEngineMod.DeltaSyncEngine();
    vi.spyOn(deltaSync, "syncDirectories").mockImplementationOnce(async () => {
      fs.writeFileSync(path.join(mods, "original"), "edited");
      fs.writeFileSync(path.join(save, "save"), "edited");
      return { success: false, errors: ["transfer refused"] } as never;
    });
    await expect(run({}, { deltaSync })).rejects.toThrow("transfer refused");
    expect(fileText(mods, "original")).toBe("prod");
    expect(fileText(save, "save")).toBe("world");
    expect(client.startInstance).not.toHaveBeenCalled();
    expect(ledger.getHistory()[0]).toMatchObject({ status: "failure", details: { originalStateRestored: true } });
  });

  it("distinguishes an offline timeout from a fresh crash even if Ready briefly returns", async () => {
    const healthProbe = { probe: async () => ({ online: false }) } as never;
    await expect(run({ startupTimeoutMs: 180 }, { healthProbe })).rejects.toThrow("timed out");
    let reports = 0;
    vi.mocked(client.getStatus).mockImplementation(async () => {
      if (state === "Ready" && fs.existsSync(path.join(mods, "test")) && ++reports > 1) state = "Restarting";
      return { appState: state } as never;
    });
    vi.mocked(client.getConsoleUpdates).mockImplementation(async () => {
      if (state === "Ready" && fs.existsSync(path.join(mods, "test"))) {
        return { entries: [{ contents: crashSignature }] } as never;
      }
      return { entries: [] } as never;
    });
    const result = await run({ startupTimeoutMs: 180, observationMs: 2 });
    expect(result).toMatchObject({ evidence: "runtime", culpritFiles: ["test"] });
    expect(state).toBe("Stopped");
    expect(fileText(mods, "original")).toBe("prod");
  });

  it("attempts the other restore on failure, keeps both snapshots and leaves a stopped manager", async () => {
    state = "Ready";
    const saveManager = new syncEngineMod.SaveBackupManager();
    const restore = saveManager.restoreBackup.bind(saveManager);
    let worlds = 0;
    vi.spyOn(saveManager, "restoreBackup").mockImplementation(async (options, target, extra) => {
      if (typeof options === "object" && options.targetPath === save && ++worlds === 2) throw new Error("world unavailable");
      return restore(options, target, extra);
    });
    await expect(run({ maxIterations: 1 }, { saveManager })).rejects.toThrow("world unavailable");
    const action = ledger.getHistory()[0];
    expect(action).toMatchObject({ status: "failure", details: { recoveryFailed: true } });
    expect(action.details?.recovery).toHaveLength(2);
    expect(fileText(mods, "original")).toBe("prod");
    expect(state).toBe("Stopped");
    expect(client.startInstance).toHaveBeenCalledOnce();
    expect(fs.existsSync(staging + ".amp-operation.lock")).toBe(true);
    expect(fs.readdirSync(path.join(root, "backups")).filter(name => name.endsWith(".tar.gz"))).toHaveLength(2);
  });

  it("sanitizes AmpApiError during runtime recovery while retaining locks and snapshots", async () => {
    const canary = "RECOVERY_AMP_SECRET_7712";
    state = "Ready";
    let starts = 0;
    vi.mocked(client.startInstance).mockImplementation(async () => {
      if (++starts === 1) { state = "Ready"; return { Status: true } as never; }
      throw new AmpApiError(`AMP operation failed on Core/Start: ${canary}`, "Core/Start", 500);
    });
    const err = await run({ maxIterations: 1 }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toContain("Runtime bisection recovery failed; retain locks and archives:");
    expect((err as Error).message).toContain("AMP request failed (HTTP 500) on Core/Start");
    expect((err as Error).message).not.toContain(canary);
    expect(fs.existsSync(staging + ".amp-operation.lock")).toBe(true);
  });
});
