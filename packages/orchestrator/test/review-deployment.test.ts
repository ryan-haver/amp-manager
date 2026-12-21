import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AmpClient } from "@amp-manager/amp-client";
import type { ServerProfile } from "@amp-manager/types";
import { ActionLedger, DeploymentPipeline, RemoteDeployment, isLocalDeploymentAction } from "../src/index.js";
import type { LocalDeploymentJournal } from "../src/deployment-pipeline.js";
import type { RemoteRecoveryJournal } from "../src/remote-deployment.js";
import { RemoteDirectories } from "../src/remote-directories.js";
import { diagnosticsMod, syncEngineMod } from "../src/workspace-loader.js";

/**
 * Review findings #12 (AMP deployments diverged from local ones), #13.3 (recovery kept its locks after failing
 * before any change), #14.3a (local deployments could not be rolled back) and the adjacent finding that rolling a
 * completed AMP deployment back reverted the live world.
 */
describe("deployment parity and rollback (review #12, #13.3, #14.3a)", () => {
  let root: string; let remote: string; let state: string; let ledgerPath: string; let ledger: ActionLedger; let fake: ReturnType<typeof makeClient>; let client: AmpClient;
  const timing = { readinessTimeoutMs: 200, pollIntervalMs: 1 };
  const tree = (dir: string, base = dir): string[] => fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name)).flatMap(entry => {
    const full = path.join(dir, entry.name), rel = path.relative(base, full).split(path.sep).join("/");
    return entry.isDirectory() ? [`${rel}/`, ...tree(full, base)] : [rel];
  });
  const read = (...parts: string[]) => fs.readFileSync(path.join(root, ...parts), "utf8");
  const heldLocks = () => [path.join(root, "state", "instance-locks"), root, remote].flatMap(dir => fs.existsSync(dir) ? fs.readdirSync(dir).filter(name => name.endsWith(".amp-operation.lock")) : []);
  /** What an operator does after inspecting an abandoned transaction: remove exactly its leases. */
  const clearLocks = () => { for (const dir of [path.join(root, "state", "instance-locks"), root, remote]) for (const name of fs.existsSync(dir) ? fs.readdirSync(dir) : []) if (name.endsWith(".amp-operation.lock")) fs.unlinkSync(path.join(dir, name)); };
  function makeClient() {
    const resolve = (p: string) => path.join(remote, p);
    return {
      getApiUrl: () => "http://fake.invalid",
      getStatus: vi.fn(async () => ({ appState: state, running: state === "Ready" })),
      stopInstance: vi.fn(async () => { state = "Stopped"; return {}; }),
      startInstance: vi.fn(async () => { state = "Ready"; return {}; }),
      listDirectory: vi.fn(async (p: string) => fs.readdirSync(resolve(p), { withFileTypes: true }).map(e => ({ Filename: e.name, IsDirectory: e.isDirectory(), SizeBytes: e.isDirectory() ? 0 : fs.statSync(path.join(resolve(p), e.name)).size, Modified: "", VirtualPath: `${p}/${e.name}` }))),
      readFileChunk: vi.fn(async (p: string, offset = 0, length = 262144) => { const data = fs.readFileSync(resolve(p)).subarray(offset, offset + length); return { base64Data: data.toString("base64"), bytesRead: data.length }; }),
      writeFileChunk: vi.fn(async (p: string, data: string, offset = 0) => { const fd = fs.openSync(resolve(p), offset ? "r+" : "w"); try { const bytes = Buffer.from(data, "base64"); fs.writeSync(fd, bytes, 0, bytes.length, offset); } finally { fs.closeSync(fd); } return {}; }),
      createDirectory: vi.fn(async (p: string) => { fs.mkdirSync(resolve(p)); return {}; }),
      renameDirectory: vi.fn(async (from: string, name: string) => { fs.renameSync(resolve(from), path.join(path.dirname(resolve(from)), name)); return {}; }),
      deleteRemotePath: vi.fn(async () => { throw new Error("Remote transactions must never trash original data"); }),
    };
  }
  function profileFor(transport: "local" | "amp"): ServerProfile {
    return { profileName: "staging", displayName: "Staging", purpose: "staging", transport, enabled: true, gameFamily: "generic-amp", amp: { apiUrl: "http://fake.invalid", instanceId: "staging" },
      paths: { localStagingMods: path.join(root, "staging"), remoteMods: transport === "amp" ? "mods" : path.join(remote, "mods"), remoteSavePath: transport === "amp" ? "world" : path.join(remote, "world"), localBackupDir: path.join(root, "backups") } };
  }
  /** Adapter reporting one duplicate-file conflict of the given severity until it is resolved (the duplicate is quarantined in staging). */
  function conflictRegistry(severity: string | undefined, calls: Array<{ policy: string; dryRun?: boolean }>) {
    const staging = path.join(root, "staging"), duplicate = path.join(staging, "dup.jar");
    if (severity) fs.writeFileSync(duplicate, "duplicate");
    const adapter = {
      id: "generic-amp", validateConfig: async () => ({ valid: true }),
      detectConflicts: async (directory: string) => ({ directory, gameFamily: "generic-amp", scannedAt: "", totalScanned: 2, mods: [], hasBlockingIssues: false,
        conflicts: severity && fs.existsSync(duplicate) ? [{ id: "c1", type: "duplicate", severity, modIds: ["dup"], files: ["dup.jar"], description: "fixture", recommendedAction: "quarantine" }] : [] }),
      resolveConflicts: async (_report: unknown, policy: string, options?: { dryRun?: boolean }) => {
        calls.push({ policy, dryRun: options?.dryRun });
        if (!options?.dryRun) { fs.mkdirSync(path.join(staging, "CONFLICTS", "session"), { recursive: true }); fs.renameSync(duplicate, path.join(staging, "CONFLICTS", "session", "dup.jar")); }
        return { resolvedConflicts: 1, movedFiles: [] };
      },
    };
    return { getAdapter: () => adapter } as never;
  }
  const pipeline = (extra: Record<string, unknown> = {}) => new DeploymentPipeline({ ampClient: client, ledger, ...extra });
  const remoteRecovery = () => new RemoteDeployment({ ampClient: client, ledger: new ActionLedger(ledgerPath) });
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "amp-review-deploy-")); remote = path.join(root, "remote"); state = "Ready";
    for (const dir of ["remote/mods", "remote/world", "staging", "backups"]) fs.mkdirSync(path.join(root, dir), { recursive: true });
    fs.writeFileSync(path.join(remote, "mods", "old.jar"), "original"); fs.writeFileSync(path.join(remote, "world", "save.dat"), "world"); fs.writeFileSync(path.join(root, "staging", "new.jar"), "updated");
    vi.stubEnv("AMP_STATE_DIR", path.join(root, "state"));
    ledgerPath = path.join(root, "ledger.json"); ledger = new ActionLedger(ledgerPath); fake = makeClient(); client = fake as unknown as AmpClient;
  });
  afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); fs.rmSync(root, { recursive: true, force: true }); });

  it.each(["local", "amp"] as const)("validates timeouts, clients, configurations and the journal before stopping over %s", async transport => {
    const profile = profileFor(transport);
    const failure = async (extra: Record<string, unknown>, options: Record<string, unknown>, pattern: RegExp) => {
      const result = await pipeline(extra).run({ profile, ...options });
      expect(result.success).toBe(false);
      expect(result.steps.at(-1)?.message).toMatch(pattern);
    };
    await failure({}, { readinessTimeoutMs: 2 ** 31 }, /timeouts/);
    await failure({}, { pollIntervalMs: 0 }, /timeouts/);
    await failure({ ampClient: undefined }, {}, /client/i);
    const config = path.join(root, "invalid.toml");
    fs.writeFileSync(config, "broken");
    profile.paths.configFiles = [config];
    const validateConfig = vi.fn(async () => ({ valid: false }));
    const registry = { getAdapter: () => ({ validateConfig }) };
    await failure({ registry }, {}, /Invalid .*configuration/);
    expect(validateConfig).toHaveBeenCalledWith(config, "broken");
    profile.paths.configFiles = [];
    vi.spyOn(ledger, "updateActionStatus").mockReturnValueOnce(null);
    await failure({}, {}, /journal disappeared/);
    expect(fake.stopInstance).not.toHaveBeenCalled();
    expect(heldLocks()).toEqual([]);
  });

  it.each(["local", "amp"] as const)("retains the %s operation locks when a failed stop leaves the game transitioning", async transport => {
    fake.stopInstance.mockImplementationOnce(async () => { state = "Stopping"; throw "request lost"; });
    const result = await pipeline().run({ profile: profileFor(transport), ...timing });
    const reasons = result.steps.map(step => step.message).join(" ");
    expect(reasons).toContain("request lost");
    expect(reasons).toContain("Uncertain lifecycle");
    expect(result.rolledBack).toBe(false);
    expect(fake.startInstance).not.toHaveBeenCalled();
    expect(heldLocks().length).toBeGreaterThan(0);
    expect(tree(path.join(remote, "mods"))).toEqual(["old.jar"]);
  });

  it.each(["local", "amp"] as const)("rejects an invalid %s conflict snapshot before resolution or stop", async transport => {
    const saveManager = new syncEngineMod.SaveBackupManager();
    vi.spyOn(saveManager, "verifySnapshot").mockResolvedValue({ valid: false, errors: ["damaged"] } as never);
    const calls: Array<{ policy: string }> = [];
    const result = await pipeline({ saveManager, registry: conflictRegistry("High", calls) }).run({ profile: profileFor(transport) });
    expect(result.steps.at(-1)?.message).toMatch(/verification failed: damaged/);
    expect(calls).toEqual([]);
    expect(fake.stopInstance).not.toHaveBeenCalled();
    expect(heldLocks()).toEqual([]);
  });

  it("releases both locks when a refused remote stop leaves the game running", async () => {
    fake.stopInstance.mockRejectedValueOnce(new Error("stop declined"));
    const result = await pipeline().run({ profile: profileFor("amp") });
    expect(result).toMatchObject({ success: false, rolledBack: false });
    expect(result.steps.at(-1)?.message).toBe("stop declined");
    expect(fake.startInstance).not.toHaveBeenCalled();
    expect(fake.renameDirectory).not.toHaveBeenCalled();
    expect(heldLocks()).toEqual([]);
  });

  it("requires remote backup and an existing target before any stop", async () => {
    const profile = profileFor("amp");
    const unmanaged = new RemoteDeployment({ ampClient: client });
    const failed = await unmanaged.run({ profile: profileFor("local") });
    expect(failed.steps.at(-1)?.message).toContain("AMP transport");
    const unsafe = await unmanaged.run({ profile, skipBackup: true });
    expect(unsafe.steps.at(-1)?.message).toContain("cannot be skipped");
    profile.paths.remoteMods = "gone";
    const absent = await unmanaged.run({ profile });
    expect(absent.steps.at(-1)?.message).toContain("already exist");
    expect(fake.stopInstance).not.toHaveBeenCalled();
    expect(heldLocks()).toEqual([]);
  });

  it("restores a stopped manager without starting it and checks the configured profile during recovery", async () => {
    state = "Stopped";
    const profile = profileFor("amp");
    profile.paths.remoteSavePath = undefined;
    const result = await remoteRecovery().run({ profile });
    expect(result.success).toBe(true);
    const id = result.deploymentId;
    await expect(remoteRecovery().recover("absent")).rejects.toThrow("No recoverable AMP");
    await expect(new RemoteDeployment({ ledger }).recover(id)).rejects.toThrow("AMP client required");
    const changed = { ...fake, getApiUrl: () => "https://other.invalid" };
    await expect(new RemoteDeployment({ ledger, ampClient: changed as never }).recover(id)).rejects.toThrow("API URL");
    for (const invalid of [
      { ...profile, amp: undefined },
      { ...profile, amp: { ...profile.amp!, apiUrl: "http://other.invalid" } },
      { ...profile, paths: { ...profile.paths, remoteMods: undefined } },
      { ...profile, paths: { ...profile.paths, remoteMods: "other" } },
      { ...profile, paths: { ...profile.paths, remoteSavePath: "new" } },
    ]) await expect(remoteRecovery().recover(id, invalid)).rejects.toThrow(/Recovery profile|path/i);
    const report = await remoteRecovery().recover(id, profile);
    expect(report.restoredTargets).toEqual(["mods"]);
    expect(fake.startInstance).not.toHaveBeenCalled();
    expect(tree(path.join(remote, "mods"))).toEqual(["old.jar"]);
    expect(heldLocks()).toEqual([]);
  });

  it("uses the selected health settings and reconciles a lost response after restoring the original remote directory", async () => {
    const profile = profileFor("amp");
    const config = path.join(root, "valid.json");
    fs.writeFileSync(config, "{}");
    profile.paths.configFiles = [config];
    const probe = vi.spyOn(diagnosticsMod.UniversalHealthProbe.prototype, "probe").mockResolvedValue({ online: true } as never);
    const result = await pipeline({ registry: conflictRegistry(undefined, []) }).run({ profile, skipHealthProbe: true });
    expect(result.success).toBe(true);
    const rename = fake.renameDirectory.getMockImplementation()!;
    fake.renameDirectory.mockImplementation(async (from, name) => {
      const value = await rename(from, name);
      if (from.startsWith("mods.previous-")) throw new Error("response lost");
      return value;
    });
    const originalStop = fake.stopInstance.getMockImplementation()!;
    fake.stopInstance.mockImplementationOnce(async () => { throw new Error("unavailable"); });
    await expect(remoteRecovery().recover(result.deploymentId)).rejects.toThrow("unavailable");
    expect(heldLocks()).toEqual([]);
    fake.stopInstance.mockImplementation(originalStop);
    await expect(remoteRecovery().recover(result.deploymentId)).rejects.toThrow("response lost");
    expect(tree(path.join(remote, "mods"))).toEqual(["old.jar"]);
    expect(state).toBe("Stopped");
    clearLocks();
    fake.renameDirectory.mockClear();
    profile.healthProbe = { host: "localhost", port: 25566, protocol: "tcp" };
    const retry = await remoteRecovery().recover(result.deploymentId, profile);
    expect(retry.saveRestored).toBe(false);
    expect(fake.renameDirectory).not.toHaveBeenCalled();
    expect(state).toBe("Ready");
    expect(probe).toHaveBeenCalledWith(expect.objectContaining({ port: 25566 }));
  });

  it("refuses an invalid remote rollback plan or a sibling owned by a different deployment", async () => {
    const profile = profileFor("amp");
    const result = await pipeline().run({ profile });
    expect(result.success).toBe(true);
    const id = result.deploymentId;
    const action = ledger.getAction(id)!;
    const journal = action.details as unknown as RemoteRecoveryJournal;
    const [mods, save] = journal.recovery;
    const check = async (patch: Partial<RemoteRecoveryJournal>, message: string) => {
      vi.spyOn(ledger, "getAction").mockReturnValueOnce({ ...action, details: { ...journal, ...patch } });
      await expect(new RemoteDeployment({ ledger, ampClient: client }).recover(id)).rejects.toThrow(message);
    };
    fake.stopInstance.mockClear();
    await check({ profile: { ...profile, amp: undefined } }, "Invalid remote");
    await check({ profile: { ...profile, paths: { ...profile.paths, remoteSavePath: "MODS/subdir" } } }, "overlap");
    await check({ rollback: { scope: "none" } as never }, "Invalid remote");
    await check({ recovery: [] }, "No remote");
    await check({ recovery: [save, mods] }, "Invalid remote");
    await check({ recovery: [{ ...mods, previous: "mods.previous-other" }] }, "Invalid remote");
    await check({ recovery: [{ ...mods, staged: "mods.staged-other" }] }, "Invalid remote");
    await check({ recovery: [{ ...mods, failed: "other" as never }] }, "Invalid remote");
    await check({ recovery: [{ ...mods, swapIntent: false }] }, "No completed mods");
    expect(fake.stopInstance).not.toHaveBeenCalled();
    expect(heldLocks()).toEqual([]);
  });

  it.each(["budget", "previous", "mods", "world"])("aborts a remote replacement before moving anything on %s drift", async issue => {
    const profile = profileFor("amp");
    if (issue === "budget") vi.stubEnv("AMP_REMOTE_WORKING_BYTES", "1");
    if (issue === "previous") {
      const exists = RemoteDirectories.prototype.exists;
      vi.spyOn(RemoteDirectories.prototype, "exists").mockImplementation(async function(this: RemoteDirectories, name) {
        return name.startsWith("mods.previous-") || exists.call(this, name);
      });
    }
    if (issue === "mods" || issue === "world") {
      const transport = syncEngineMod.AmpFileManagerTransport.prototype;
      const upload = transport.uploadInventory;
      vi.spyOn(transport, "uploadInventory").mockImplementation(async function(this: typeof transport, ...args) {
        const inventory = await upload.apply(this, args);
        if (args[1].startsWith(issue + ".staged-")) inventory.files.clear();
        return inventory;
      });
    }
    const result = await pipeline().run({ profile });
    expect(result.success).toBe(false);
    expect(result.steps.at(-1)?.message).toMatch(/working_bytes|sibling already exists|staging changed/i);
    expect(fake.renameDirectory).not.toHaveBeenCalled();
    expect(state).toBe("Ready");
    expect(heldLocks()).toEqual([]);
    expect(tree(path.join(remote, "mods"))).toEqual(["old.jar"]);
    expect(read("remote", "world", "save.dat")).toBe("world");
  });

  it.each(["automatic", "manual"])("restores missing staging after remote conflict resolution with %s recovery", async mode => {
    const profile = profileFor("amp");
    const source = profile.paths.localStagingMods!;
    fake.stopInstance.mockImplementationOnce(async () => {
      state = "Stopped";
      fs.renameSync(source, path.join(root, "resolved"));
      return {};
    });
    vi.stubEnv("AMP_REMOTE_WORKING_BYTES", "1");
    const saveManager = new syncEngineMod.SaveBackupManager();
    if (mode === "manual") vi.spyOn(saveManager, "restoreBackup").mockRejectedValueOnce(new Error("storage unavailable"));
    const result = await pipeline({ saveManager, registry: conflictRegistry("High", []) }).run({ profile });
    expect(result.success).toBe(false);
    if (mode === "manual") {
      expect(heldLocks().length).toBeGreaterThan(0);
      clearLocks();
      const id = result.deploymentId;
      fake.stopInstance.mockClear();
      const mismatch = { ...profile, paths: { ...profile.paths, localStagingMods: path.join(root, "other") } };
      await expect(remoteRecovery().recover(id, mismatch)).rejects.toThrow("Invalid staging recovery");
      vi.spyOn(saveManager, "verifySnapshot").mockResolvedValueOnce({ valid: false, errors: ["stale"] } as never);
      await expect(new RemoteDeployment({ ledger, ampClient: client, saveManager }).recover(id, profile)).rejects.toThrow("snapshot is unusable");
      expect(fake.stopInstance).not.toHaveBeenCalled();
      const retried = await remoteRecovery().recover(id, profile);
      expect(retried.restoredTargets).toEqual([]);
      expect(retried.message).toContain("Verified remote state");
    } else expect(result.rolledBack).toBe(true);
    expect(tree(source)).toEqual(["dup.jar", "new.jar"]);
    expect(fake.renameDirectory).not.toHaveBeenCalled();
    expect(heldLocks()).toEqual([]);
    expect(state).toBe("Ready");
  });

  it("never uploads quarantine evidence to the live mods directory, keeps the world copy complete and reports what changed (#12.1, #12.3)", async () => {
    const quarantine = path.join(root, "staging", "CONFLICTS", "20261112-abc123");
    fs.mkdirSync(quarantine, { recursive: true }); fs.writeFileSync(path.join(quarantine, "dup-old-1.0.jar"), "quarantined"); fs.writeFileSync(path.join(quarantine, ".resolution-manifest.json"), "{}");
    // A world may legitimately contain a directory with that name: only the mods upload is filtered.
    fs.mkdirSync(path.join(remote, "world", "CONFLICTS")); fs.writeFileSync(path.join(remote, "world", "CONFLICTS", "region.dat"), "region");
    const profile = { ...profileFor("amp"), healthProbe: { host: "unused.invalid", port: 12345, protocol: "tcp" as const } };
    const healthProbe = { probe: vi.fn(async () => ({ online: true, protocol: "tcp", host: "unused.invalid", port: 12345, latencyMs: 1 })) } as never;
    const result = await pipeline({ healthProbe }).run({ profile, ...timing });
    expect(result.success, JSON.stringify(result.steps)).toBe(true);
    expect(tree(path.join(remote, "mods"))).toEqual(["new.jar"]);
    expect(tree(path.join(remote, "world"))).toEqual(["CONFLICTS/", "CONFLICTS/region.dat", "save.dat"]);
    expect(fs.existsSync(path.join(quarantine, "dup-old-1.0.jar"))).toBe(true);
    expect(result.conflictReport).toBeDefined(); expect(result.healthProbe?.online).toBe(true);
    expect(result.syncResult?.plan.toUpload.map(file => file.relativePath)).toEqual(["new.jar"]);
    expect(result.syncResult?.plan.toDelete).toEqual(["old.jar"]);
    expect(result.syncResult).toMatchObject({ success: true, uploadedCount: 1, updatedCount: 0, deletedCount: 1 });
    // The scratch download directory is removed and so is its recovery-artifact registration.
    const artifacts = path.join(root, "state", "recovery-artifacts");
    expect(fs.readdirSync(artifacts).map(name => JSON.parse(fs.readFileSync(path.join(artifacts, name), "utf8")).kind)).not.toContain("scratch");
  });

  describe.each(["local", "amp"] as const)("conflict stage, transport=%s (#12.2)", transport => {
    it.each(["Medium", "Low", "Info"])("leaves a non-blocking (%s) conflict alone when auto-resolution is off", async severity => {
      const calls: Array<{ policy: string }> = [];
      const result = await pipeline({ registry: conflictRegistry(severity, calls) }).run({ profile: profileFor(transport), ...timing, autoResolveConflicts: false });
      expect(result.success, JSON.stringify(result.steps)).toBe(true); expect(calls).toEqual([]);
      expect(result.conflictReport?.conflicts).toHaveLength(1);
      expect(tree(path.join(remote, "mods"))).toEqual(["dup.jar", "new.jar"]);
    });
    it.each(["Critical", "High"])("blocks on a %s conflict when auto-resolution is off, before the instance is touched", async severity => {
      const calls: Array<{ policy: string }> = [];
      const result = await pipeline({ registry: conflictRegistry(severity, calls) }).run({ profile: profileFor(transport), ...timing, autoResolveConflicts: false });
      expect(result.success).toBe(false); expect(result.steps.at(-1)?.message).toMatch(/blocking conflicts/i); expect(calls).toEqual([]);
      expect(fake.stopInstance).not.toHaveBeenCalled(); expect(tree(path.join(remote, "mods"))).toEqual(["old.jar"]); expect(heldLocks()).toEqual([]);
    });
    it("resolves conflicts in staging with the requested policy and deploys the result", async () => {
      const calls: Array<{ policy: string; dryRun?: boolean }> = [];
      const result = await pipeline({ registry: conflictRegistry("High", calls) }).run({ profile: profileFor(transport), ...timing, autoResolveConflicts: true, conflictPolicy: "keep_oldest" });
      expect(result.success, JSON.stringify(result.steps)).toBe(true); expect(calls).toEqual([{ policy: "keep_oldest", dryRun: false }]);
      expect(tree(path.join(remote, "mods"))).toEqual(["new.jar"]);
      expect(tree(path.join(root, "staging"))).toEqual(["CONFLICTS/", "CONFLICTS/session/", "CONFLICTS/session/dup.jar", "new.jar"]);
    });
    it("puts staging back as it was when the deployment does not complete after resolution", async () => {
      const result = await pipeline({ registry: conflictRegistry("High", []) }).run({ profile: profileFor(transport), ...timing, simulateHealthFailure: true });
      expect(result.success).toBe(false); expect(result.rolledBack, JSON.stringify(result.steps)).toBe(true);
      expect(tree(path.join(root, "staging"))).toEqual(["dup.jar", "new.jar"]);
      expect(tree(path.join(remote, "mods"))).toEqual(["old.jar"]); expect(state).toBe("Ready"); expect(heldLocks()).toEqual([]);
    });
    it("previews resolution in a dry run without changing staging", async () => {
      const calls: Array<{ policy: string; dryRun?: boolean }> = [];
      const result = await pipeline({ registry: conflictRegistry("High", calls) }).run({ profile: profileFor(transport), ...timing, dryRun: true });
      expect(result.success).toBe(true); expect(calls).toEqual([{ policy: "keep_newest", dryRun: true }]);
      expect(tree(path.join(root, "staging"))).toEqual(["dup.jar", "new.jar"]); expect(fs.readdirSync(path.join(root, "backups"))).toEqual([]);
    });
  });

  it("honours the injected health failure on an instance that was not running (#12.4)", async () => {
    state = "Stopped";
    const result = await pipeline().run({ profile: profileFor("amp"), ...timing, simulateHealthFailure: true });
    expect(result.success).toBe(false); expect(result.rolledBack, JSON.stringify(result.steps)).toBe(true);
    expect(tree(path.join(remote, "mods"))).toEqual(["old.jar"]); expect(state).toBe("Stopped"); expect(fake.startInstance).not.toHaveBeenCalled();
  });

  it("deploys over AMP to a crashed (Failed) instance without starting it, and refuses a busy one by name", async () => {
    state = "Failed";
    const result = await pipeline().run({ profile: profileFor("amp"), ...timing });
    expect(result.success, JSON.stringify(result.steps)).toBe(true);
    expect(tree(path.join(remote, "mods"))).toEqual(["new.jar"]); expect(fake.startInstance).not.toHaveBeenCalled(); expect(heldLocks()).toEqual([]);
    state = "Sleeping";
    const refused = await pipeline().run({ profile: profileFor("amp"), ...timing });
    expect(refused.success).toBe(false); expect(refused.steps.at(-1)?.message).toMatch(/busy: Sleeping \(wake or stop it before retrying\)/);
    expect(heldLocks()).toEqual([]);
  });

  it.each(["local", "amp"] as const)("treats a stop whose response was lost on a server that then crashed (Failed) as stopped, transport=%s", async transport => {
    // The stop request errors and the instance ends up Failed: nothing is running, so the original state is brought back.
    fake.stopInstance.mockImplementationOnce(async () => { state = "Failed"; throw new Error("response lost"); });
    const result = await pipeline().run({ profile: profileFor(transport), ...timing });
    expect(result.success).toBe(false); expect(result.steps.at(-1)?.message).toContain("response lost"); expect(result.steps.at(-1)?.message).not.toMatch(/Uncertain lifecycle|RECOVERY FAILED/);
    expect(state).toBe("Ready"); expect(tree(path.join(remote, "mods"))).toEqual(["old.jar"]); expect(heldLocks()).toEqual([]);
  });

  describe("rollback of a completed AMP deployment (adjacent finding)", () => {
    async function deployed() {
      const result = await pipeline().run({ profile: profileFor("amp"), ...timing });
      expect(result.success, JSON.stringify(result.steps)).toBe(true);
      fs.writeFileSync(path.join(remote, "world", "save.dat"), "world + three days of player progress");
      return result.deploymentId;
    }
    it("restores the mods directory and leaves the live world untouched", async () => {
      const id = await deployed();
      const recovered = await remoteRecovery().recover(id, undefined, timing);
      expect(recovered).toMatchObject({ success: true, restoredTargets: ["mods"], saveRestored: false });
      expect(tree(path.join(remote, "mods"))).toEqual(["old.jar"]);
      expect(read("remote", "world", "save.dat")).toBe("world + three days of player progress");
      expect(state).toBe("Ready"); expect(heldLocks()).toEqual([]);
      expect(new ActionLedger(ledgerPath).getAction(id)?.status).toBe("rolled_back");
    });
    it("rolls the world back only when asked to", async () => {
      const id = await deployed();
      const recovered = await remoteRecovery().recover(id, undefined, { ...timing, restoreSave: true });
      expect(recovered.saveRestored).toBe(true); expect(read("remote", "world", "save.dat")).toBe("world");
      // The progressed world is set aside, never deleted.
      const aside = fs.readdirSync(remote).find(name => name.startsWith("world.failed-"));
      expect(aside && read("remote", aside, "save.dat")).toBe("world + three days of player progress");
    });
    it("refuses before stopping anything when the previous siblings are gone, and keeps no lock", async () => {
      const id = await deployed();
      for (const name of fs.readdirSync(remote)) if (name.includes(".previous-")) fs.renameSync(path.join(remote, name), path.join(root, `trashed-${name}`));
      fake.stopInstance.mockClear();
      await expect(remoteRecovery().recover(id, undefined, timing)).rejects.toThrow(/no longer exists; nothing was changed/);
      expect(fake.stopInstance).not.toHaveBeenCalled(); expect(state).toBe("Ready"); expect(heldLocks()).toEqual([]);
      expect(tree(path.join(remote, "mods"))).toEqual(["new.jar"]);
      expect(new ActionLedger(ledgerPath).getAction(id)?.status).toBe("success");
    });
    it("keeps the plan of an interrupted rollback on retry and never un-resolves staging of a completed deployment", async () => {
      const result = await pipeline({ registry: conflictRegistry("High", []) }).run({ profile: profileFor("amp"), ...timing });
      expect(result.success, JSON.stringify(result.steps)).toBe(true);
      const resolved = ["CONFLICTS/", "CONFLICTS/session/", "CONFLICTS/session/dup.jar", "new.jar"];
      expect(tree(path.join(root, "staging"))).toEqual(resolved);
      fs.writeFileSync(path.join(remote, "world", "save.dat"), "world + progress");
      const rename = fake.renameDirectory.getMockImplementation()!; let deny = true;
      fake.renameDirectory.mockImplementation(async (from, name) => { if (deny && from.includes(".previous-")) throw new Error("restore denied"); return rename(from, name); });
      await expect(remoteRecovery().recover(result.deploymentId, undefined, { ...timing, restoreSave: true })).rejects.toThrow(/restore denied/);
      // The instance was stopped and a directory moved: this is now an interrupted transaction and keeps its locks.
      expect(state).toBe("Stopped"); expect(heldLocks().length).toBeGreaterThan(0);
      expect(new ActionLedger(ledgerPath).getAction(result.deploymentId)).toMatchObject({ status: "pending", details: { rollback: { scope: "all", resume: true, completed: true } } });
      deny = false; clearLocks();
      // The retry needs no options: scope and the state to return to come from the journal.
      const recovered = await remoteRecovery().recover(result.deploymentId, undefined, timing);
      expect(recovered).toMatchObject({ success: true, saveRestored: true });
      expect(tree(path.join(remote, "mods"))).toEqual(["old.jar"]); expect(read("remote", "world", "save.dat")).toBe("world");
      expect(state).toBe("Ready"); expect(heldLocks()).toEqual([]);
      expect(tree(path.join(root, "staging"))).toEqual(resolved);
    });
    it("re-reads the record under its locks, so a rollback that finished meanwhile is not repeated", async () => {
      const id = await deployed();
      const shared = new ActionLedger(ledgerPath), real = shared.getAction.bind(shared); let reads = 0;
      // Another process completes the rollback between this one's first read and its lock acquisition.
      vi.spyOn(shared, "getAction").mockImplementation(actionId => { const action = real(actionId); if (++reads === 2 && action) action.status = "rolled_back"; return action; });
      fake.stopInstance.mockClear();
      await expect(new RemoteDeployment({ ampClient: client, ledger: shared }).recover(id, undefined, timing)).rejects.toThrow(/record changed while its locks were being acquired/);
      expect(fake.stopInstance).not.toHaveBeenCalled(); expect(tree(path.join(remote, "mods"))).toEqual(["new.jar"]); expect(heldLocks()).toEqual([]);
    });
    it("refuses to roll back past a later successful deployment of the same directory", async () => {
      const first = await deployed();
      fs.writeFileSync(path.join(root, "staging", "newer.jar"), "newer");
      const second = await pipeline().run({ profile: profileFor("amp"), ...timing });
      expect(second.success, JSON.stringify(second.steps)).toBe(true);
      await expect(remoteRecovery().recover(first, undefined, timing)).rejects.toThrow(new RegExp(`later successful deployment \\(${second.deploymentId}\\)`));
      expect(tree(path.join(remote, "mods"))).toEqual(["new.jar", "newer.jar"]); expect(heldLocks()).toEqual([]);
    });
  });

  it("keeps full recovery for a failed AMP deployment and releases its lock when the stop request never took effect (#13.3)", async () => {
    const rename = fake.renameDirectory.getMockImplementation()!;
    fake.renameDirectory.mockImplementation(async (from, name) => { if (from.includes(".previous-")) throw new Error("restore denied"); return rename(from, name); });
    fake.startInstance.mockImplementation(async () => { state = "Ready"; if (fs.existsSync(path.join(remote, "mods", "new.jar"))) fs.writeFileSync(path.join(remote, "world", "save.dat"), "changed by the new mods"); return {}; });
    const failed = await pipeline().run({ profile: profileFor("amp"), ...timing, simulateHealthFailure: true });
    expect(failed.rolledBack).toBe(false); expect(heldLocks().length).toBeGreaterThan(0);
    clearLocks(); fake.renameDirectory.mockImplementation(rename);
    const before = tree(remote);
    fake.stopInstance.mockImplementationOnce(async () => { throw new Error("ECONNREFUSED"); });
    state = "Ready";
    await expect(remoteRecovery().recover(failed.deploymentId, undefined, timing)).rejects.toThrow(/ECONNREFUSED/);
    expect(tree(remote)).toEqual(before); expect(heldLocks()).toEqual([]);
    const recovered = await remoteRecovery().recover(failed.deploymentId, undefined, timing);
    expect(recovered).toMatchObject({ success: true, saveRestored: true });
    expect(tree(path.join(remote, "mods"))).toEqual(["old.jar"]); expect(read("remote", "world", "save.dat")).toBe("world");
    expect(state).toBe("Ready"); expect(heldLocks()).toEqual([]);
  });

  it("releases the instance lock when the staging lock of a failed AMP deployment is held elsewhere, then recovers staging too (#13.3)", async () => {
    const rename = fake.renameDirectory.getMockImplementation()!;
    fake.renameDirectory.mockImplementation(async (from, name) => { if (from.includes(".previous-")) throw new Error("restore denied"); return rename(from, name); });
    const failed = await pipeline({ registry: conflictRegistry("High", []) }).run({ profile: profileFor("amp"), ...timing, simulateHealthFailure: true });
    expect(failed.rolledBack).toBe(false); expect(tree(path.join(root, "staging"))).toContain("CONFLICTS/");
    clearLocks(); fake.renameDirectory.mockImplementation(rename); fake.stopInstance.mockClear();
    const foreign = syncEngineMod.withOperationContext(() => syncEngineMod.acquireOperationLock(path.join(root, "staging")));
    try {
      await expect(remoteRecovery().recover(failed.deploymentId, undefined, timing)).rejects.toThrow(/Operation locked/);
      expect(fake.stopInstance).not.toHaveBeenCalled(); expect(heldLocks()).toEqual(["staging.amp-operation.lock"]);
    } finally { foreign(); }
    const recovered = await remoteRecovery().recover(failed.deploymentId, undefined, timing);
    expect(recovered).toMatchObject({ success: true, saveRestored: true });
    // A deployment that did not complete gets its pre-resolution staging back along with both remote directories.
    expect(tree(path.join(root, "staging"))).toEqual(["dup.jar", "new.jar"]);
    expect(tree(path.join(remote, "mods"))).toEqual(["old.jar"]); expect(read("remote", "world", "save.dat")).toBe("world");
    expect(state).toBe("Ready"); expect(heldLocks()).toEqual([]);
  });

  describe("rollback of a local deployment (#14.3a)", () => {
    async function deployed() {
      const result = await pipeline().run({ profile: profileFor("local"), ...timing });
      expect(result.success, JSON.stringify(result.steps)).toBe(true);
      fs.writeFileSync(path.join(remote, "world", "save.dat"), "world + progress");
      return result.deploymentId;
    }
    it("fails invalid dry runs and avoids lifecycle changes for a missing save", async () => {
      const blank = await new DeploymentPipeline().run({ profile: undefined as never, dryRun: true });
      expect(blank).toMatchObject({ success: false, profileName: "unknown", gameFamily: "generic-amp" });
      const profile = profileFor("local");
      profile.paths.remoteSavePath = path.join(root, "absent");
      const result = await pipeline().run({ profile });
      expect(result.steps.at(-1)?.message).toContain("Configured save path does not exist");
      expect(fake.stopInstance).not.toHaveBeenCalled();
      profile.paths.remoteSavePath = path.join(remote, "world");
      fake.stopInstance.mockImplementationOnce(async () => {
        fs.renameSync(path.join(remote, "world"), path.join(remote, "external-copy"));
        state = "Stopped";
        return {};
      });
      const moved = await pipeline().run({ profile });
      expect(moved.steps.at(-1)?.message).toContain("Configured save path does not exist");
      expect(read("remote", "external-copy", "save.dat")).toBe("world");
      expect(state).toBe("Ready");
      expect(tree(path.join(remote, "mods"))).toEqual(["old.jar"]);
      expect(heldLocks()).toEqual([]);
    });

    it("accepts a validated configuration and restores health even if the save snapshot was skipped", async () => {
      const profile = profileFor("local"), config = path.join(root, "valid.json");
      fs.writeFileSync(config, "{}");
      profile.paths.configFiles = [config];
      profile.paths.localBackupDir = undefined;
      profile.healthProbe = { host: "localhost", port: 25565, protocol: "tcp" };
      const probe = vi.fn().mockResolvedValueOnce({ online: false }).mockResolvedValue({ online: true });
      const runner = pipeline({ registry: conflictRegistry(undefined, []), healthProbe: { probe } });
      const result = await runner.run({ profile, ...timing, skipBackup: true });
      expect(result.success).toBe(true);
      expect(result.backupManifest).toBeUndefined();
      expect(fs.existsSync(path.join(remote, ".amp-recovery"))).toBe(true);
      await runner.recover(result.deploymentId);
      expect(probe).toHaveBeenCalledTimes(3);
      expect(tree(path.join(remote, "mods"))).toEqual(["old.jar"]);
    });

    it.each(["exists", "gone", "collision"])("sets a newly created unmanaged target aside during rollback: %s", async mode => {
      const profile = profileFor("local");
      profile.amp = undefined;
      const target = profile.paths.remoteMods = path.join(remote, "fresh");
      const runner = new DeploymentPipeline({ ledger });
      const result = await runner.run({ profile });
      expect(result.success).toBe(true);
      const failed = target + ".failed-" + result.deploymentId;
      if (mode === "gone") fs.renameSync(target, path.join(remote, "moved"));
      if (mode === "collision") {
        fs.mkdirSync(failed);
        await expect(runner.recover(result.deploymentId)).rejects.toThrow("already exists");
        expect(tree(failed)).toEqual([]);
        expect(tree(target)).toEqual(["new.jar"]);
        expect(heldLocks().length).toBeGreaterThan(0);
      } else {
        expect((await runner.recover(result.deploymentId)).success).toBe(true);
        expect(fs.existsSync(target)).toBe(false);
        if (mode === "exists") {
          expect(tree(failed)).toEqual(["new.jar"]);
          expect(ledger.getAction(result.deploymentId)?.details?.recovery).toMatchObject([{ previousPath: failed }, {}]);
        }
        expect(heldLocks()).toEqual([]);
      }
      expect(fake.stopInstance).not.toHaveBeenCalled();
    });

    it("automatically recovers a new directory when a stopped instance fails the drill", async () => {
      const profile = profileFor("local");
      state = "Stopped";
      profile.paths.remoteMods = path.join(remote, "fresh");
      const result = await pipeline().run({ profile, simulateHealthFailure: true });
      expect(result).toMatchObject({ healthFailureInjected: true, rolledBack: true });
      expect(tree(profile.paths.remoteMods + ".failed-" + result.deploymentId)).toEqual(["new.jar"]);
      expect(state).toBe("Stopped");
    });

    it("keeps sync and recovery errors distinct and restores a missing target after inspection", async () => {
      const deltaSync = { syncDirectories: async () => ({ success: false, errors: ["sync failed"] }) };
      const saveManager = new syncEngineMod.SaveBackupManager();
      vi.spyOn(saveManager, "restoreBackup").mockRejectedValueOnce("out of space");
      const result = await pipeline({ deltaSync, saveManager }).run({ profile: profileFor("local") });
      expect(result.steps.at(-1)?.message).toContain("sync failed; RECOVERY FAILED: out of space");
      expect(heldLocks().length).toBeGreaterThan(0);
      clearLocks();
      fs.renameSync(path.join(remote, "mods"), path.join(remote, "rescued"));
      const recovered = await pipeline().recover(result.deploymentId);
      expect(recovered.saveRestored).toBe(false);
      expect(tree(path.join(remote, "mods"))).toEqual(["old.jar"]);
      expect(state).toBe("Ready");
    });

    it("rejects duplicate roles, cross-wired snapshots, changed identities and missing clients before stopping", async () => {
      const id = await deployed();
      const action = ledger.getAction(id)!;
      const journal = action.details as unknown as LocalDeploymentJournal;
      fake.stopInstance.mockClear();
      await expect(new DeploymentPipeline({ ledger }).recover(id)).rejects.toThrow("AMP client");
      const restore = ledger.getAction.bind(ledger);
      const spy = vi.spyOn(ledger, "getAction");
      const bad: Partial<LocalDeploymentJournal>[] = [
        { profile: undefined }, { profile: { ...journal.profile, amp: undefined } },
        { rollback: { completed: true, resume: "yes", restoreSave: false } as never },
        { recovery: [...journal.recovery, journal.recovery[0]] },
        { recovery: [null as never] },
        { recovery: [{ ...journal.recovery[0], backup: journal.recovery[1].backup }] },
        { recovery: [{ ...journal.recovery[0], target: path.join(root, "unrelated") }] },
        { recovery: [{ ...journal.recovery[0], existed: false }] },
      ];
      for (const fields of bad) {
        spy.mockReturnValueOnce({ ...action, details: { ...journal, ...fields } });
        await expect(pipeline().recover(id)).rejects.toThrow("Invalid local deployment journal");
      }
      spy.mockReturnValueOnce({ ...action, details: { ...journal, recovery: [] } });
      await expect(pipeline().recover(id)).rejects.toThrow("no changed target");
      spy.mockReturnValueOnce(restore(id)).mockReturnValueOnce({ ...action, details: { ...journal, wasRunning: false } });
      await expect(pipeline().recover(id)).rejects.toThrow("record changed");
      expect(fake.stopInstance).not.toHaveBeenCalled();
      expect(heldLocks()).toEqual([]);
    });

    it("keeps the initial restart decision and save scope when an interrupted rollback is retried", async () => {
      const id = await deployed();
      const saves = new syncEngineMod.SaveBackupManager();
      vi.spyOn(saves, "restoreBackup").mockRejectedValueOnce(new Error("disk full"));
      await expect(pipeline({ saveManager: saves }).recover(id, { restoreSave: true })).rejects.toThrow("disk full");
      expect(ledger.getAction(id)).toMatchObject({ status: "pending", details: { rollback: { resume: true, completed: true, restoreSave: true } } });
      expect(state).toBe("Stopped");
      expect(heldLocks().length).toBeGreaterThan(0);
      clearLocks();
      const retry = await pipeline().recover(id);
      expect(retry.saveRestored).toBe(true);
      expect(read("remote", "world", "save.dat")).toBe("world");
      expect(state).toBe("Ready");
      expect(heldLocks()).toEqual([]);
    });

    it("records a recoverable journal and restores mods only, under the instance lifecycle", async () => {
      const id = await deployed();
      const action = ledger.getAction(id)!;
      expect(isLocalDeploymentAction(action)).toBe(true); expect(action.rollbackData).toBeUndefined();
      expect((action.details!.recovery as Array<{ role: string }>).map(item => item.role)).toEqual(["mods", "save"]);
      expect(JSON.stringify(action.details!.profile)).not.toContain("password");
      expect((await ledger.rollbackAction(id)).message).toMatch(/recover\(\)/);
      fake.stopInstance.mockClear(); fake.startInstance.mockClear();
      const recovered = await pipeline().recover(id, timing);
      expect(recovered).toMatchObject({ success: true, actionId: id, restoredTargets: [path.join(remote, "mods")], saveRestored: false });
      expect(tree(path.join(remote, "mods"))).toEqual(["old.jar"]); expect(read("remote", "world", "save.dat")).toBe("world + progress");
      expect(fake.stopInstance).toHaveBeenCalledTimes(1); expect(fake.startInstance).toHaveBeenCalledTimes(1); expect(state).toBe("Ready");
      expect(heldLocks()).toEqual([]);
      expect(new ActionLedger(ledgerPath).getAction(id)?.status).toBe("rolled_back");
      await expect(pipeline().recover(id, timing)).rejects.toThrow(/No recoverable local deployment/);
    });
    it("restores the save only on request and leaves a stopped instance stopped", async () => {
      const id = await deployed(); state = "Stopped"; fake.startInstance.mockClear();
      const recovered = await pipeline().recover(id, { ...timing, restoreSave: true });
      expect(recovered.saveRestored).toBe(true); expect(read("remote", "world", "save.dat")).toBe("world");
      expect(fake.startInstance).not.toHaveBeenCalled(); expect(state).toBe("Stopped");
    });
    it("refuses when a later deployment changed the same directory or a snapshot is unusable, without stopping the instance", async () => {
      const first = await deployed();
      fs.writeFileSync(path.join(root, "staging", "newer.jar"), "newer");
      const second = await pipeline().run({ profile: profileFor("local"), ...timing });
      fake.stopInstance.mockClear();
      await expect(pipeline().recover(first, timing)).rejects.toThrow(/later successful deployment/);
      const archive = (ledger.getAction(second.deploymentId)!.details!.recovery as Array<{ role: string; backup: { archivePath: string } }>).find(item => item.role === "mods")!.backup.archivePath;
      fs.writeFileSync(archive, "corrupted");
      await expect(pipeline().recover(second.deploymentId, timing)).rejects.toThrow(/snapshot.*unusable/i);
      expect(fake.stopInstance).not.toHaveBeenCalled(); expect(state).toBe("Ready"); expect(heldLocks()).toEqual([]);
      expect(tree(path.join(remote, "mods"))).toEqual(["new.jar", "newer.jar"]);
    });
    it("restores everything an interrupted deployment had started to change, and re-reads the record under its locks", async () => {
      // The automatic recovery of a failed deployment fails too: the record stays "failure" and the locks stay held.
      const saves = new syncEngineMod.SaveBackupManager();
      fake.startInstance.mockImplementation(async () => { state = "Ready"; if (fs.existsSync(path.join(remote, "mods", "new.jar"))) fs.writeFileSync(path.join(remote, "world", "save.dat"), "changed by the new mods"); return {}; });
      const restore =vi.spyOn(saves, "restoreBackup").mockRejectedValue(new Error("disk full"));
      const failed = await pipeline({ saveManager: saves }).run({ profile: profileFor("local"), ...timing, simulateHealthFailure: true });
      expect(failed.success).toBe(false); expect(failed.rolledBack).toBe(false); expect(heldLocks().length).toBeGreaterThan(0);
      expect(ledger.getAction(failed.deploymentId)?.status).toBe("failure");
      restore.mockRestore(); clearLocks(); state = "Ready";
      const real = ledger.getAction.bind(ledger); let reads = 0;
      const spy = vi.spyOn(ledger, "getAction").mockImplementation(actionId => { const action = real(actionId); if (++reads === 2 && action) action.status = "rolled_back"; return action; });
      fake.stopInstance.mockClear();
      await expect(pipeline().recover(failed.deploymentId, timing)).rejects.toThrow(/record changed while its locks were being acquired/);
      expect(fake.stopInstance).not.toHaveBeenCalled(); expect(heldLocks()).toEqual([]);
      spy.mockRestore();
      // No restoreSave needed: a deployment that did not complete gets every changed target back, the save included.
      const recovered = await pipeline().recover(failed.deploymentId, timing);
      expect(recovered).toMatchObject({ success: true, saveRestored: true });
      expect([...recovered.restoredTargets].sort()).toEqual([path.join(remote, "mods"), path.join(remote, "world")].sort());
      expect(tree(path.join(remote, "mods"))).toEqual(["old.jar"]); expect(read("remote", "world", "save.dat")).toBe("world");
      // The deployment was running when it started, so recovery returns the instance to Ready.
      expect(state).toBe("Ready"); expect(heldLocks()).toEqual([]);
      expect(ledger.getAction(failed.deploymentId)?.status).toBe("rolled_back");
    });
    it("releases its locks when the stop request never took effect, and a second recovery succeeds (#13.3)", async () => {
      const id = await deployed();
      fake.stopInstance.mockImplementationOnce(async () => { throw new Error("ECONNREFUSED"); });
      await expect(pipeline().recover(id, timing)).rejects.toThrow(/ECONNREFUSED/);
      expect(tree(path.join(remote, "mods"))).toEqual(["new.jar"]); expect(state).toBe("Ready"); expect(heldLocks()).toEqual([]);
      expect((await pipeline().recover(id, timing)).success).toBe(true);
      expect(tree(path.join(remote, "mods"))).toEqual(["old.jar"]); expect(heldLocks()).toEqual([]);
    });
    it("records an AMP identity only when the profile has one", async () => {
      const withInstance = await deployed();
      expect(ledger.getAction(withInstance)?.instanceId).toBe("staging");
      const unmanaged = { ...profileFor("local"), amp: undefined };
      const result = await new DeploymentPipeline({ ledger }).run({ profile: unmanaged, ...timing });
      expect(result.success, JSON.stringify(result.steps)).toBe(true);
      expect(ledger.getAction(result.deploymentId)?.instanceId).toBeUndefined();
      expect(isLocalDeploymentAction(ledger.getAction(result.deploymentId))).toBe(true);
    });
  });
});
