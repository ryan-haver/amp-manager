import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AmpClient } from "@amp-manager/amp-client";
import type { SaveBackupManifest, ServerProfile } from "@amp-manager/types";
import { AcceptanceRunner, ActionLedger, DeploymentPipeline, inspectPendingAcceptance, pruneRemoteRecovery } from "../src/index.js";
import { diagnosticsMod, syncEngineMod } from "../src/workspace-loader.js";
import { assertEntrySnapshots, verifyLocalDirectories, type EntrySnapshot } from "../src/acceptance-snapshots.js";

/**
 * Review finding #13: the acceptance runner judged game readiness from one probe taken the moment AMP reported
 * Ready, could not recover from a staged restore upload that died half-way, and kept its locks when an explicit
 * recovery failed before it had changed anything.
 */
describe("acceptance entry-state recovery (review #13)", () => {
  let root: string; let remote: string; let state: string; let ledgerPath: string; let fake: ReturnType<typeof makeClient>; let client: AmpClient;
  const tree = (dir: string, base = dir): string[] => fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name)).flatMap(entry => {
    const full = path.join(dir, entry.name), rel = path.relative(base, full).split(path.sep).join("/");
    return entry.isDirectory() ? [`${rel}/`, ...tree(full, base)] : [rel];
  });
  const lockDirs = () => [path.join(root, "state", "instance-locks"), root, remote];
  const heldLocks = () => lockDirs().flatMap(dir => fs.existsSync(dir) ? fs.readdirSync(dir).filter(name => name.endsWith(".amp-operation.lock")) : []);
  /** What an operator does after inspecting an abandoned transaction: remove exactly its leases. */
  const clearLocks = () => { for (const dir of lockDirs()) for (const name of fs.existsSync(dir) ? fs.readdirSync(dir) : []) if (name.endsWith(".amp-operation.lock")) fs.unlinkSync(path.join(dir, name)); };
  function makeClient() {
    const resolve = (p: string) => path.join(remote, p);
    return {
      getApiUrl: () => "http://fake.invalid",
      getStatus: vi.fn(async () => ({ appState: state, running: state === "Ready" })),
      stopInstance: vi.fn(async () => { state = "Stopped"; return {}; }),
      // A started server writes to its world, so "the entry state came back" is observable.
      startInstance: vi.fn(async () => { state = "Ready"; fs.appendFileSync(path.join(remote, "world", "save.dat"), "+boot"); return {}; }),
      listDirectory: vi.fn(async (p: string) => fs.readdirSync(resolve(p), { withFileTypes: true }).map(e => ({ Filename: e.name, IsDirectory: e.isDirectory(), SizeBytes: e.isDirectory() ? 0 : fs.statSync(path.join(resolve(p), e.name)).size, Modified: "", VirtualPath: `${p}/${e.name}` }))),
      readFileChunk: vi.fn(async (p: string, offset = 0, length = 262144) => { const data = fs.readFileSync(resolve(p)).subarray(offset, offset + length); return { base64Data: data.toString("base64"), bytesRead: data.length }; }),
      writeFileChunk: vi.fn(async (p: string, data: string, offset = 0) => { const fd = fs.openSync(resolve(p), offset ? "r+" : "w"); try { const bytes = Buffer.from(data, "base64"); fs.writeSync(fd, bytes, 0, bytes.length, offset); } finally { fs.closeSync(fd); } return {}; }),
      createDirectory: vi.fn(async (p: string) => { fs.mkdirSync(resolve(p)); return {}; }),
      renameDirectory: vi.fn(async (from: string, name: string) => { fs.renameSync(resolve(from), path.join(path.dirname(resolve(from)), name)); return {}; }),
      trashDirectory: vi.fn(async (directory: string) => {
        const trash = path.join(root, "simulated-trash");
        fs.mkdirSync(trash, { recursive: true });
        fs.renameSync(resolve(directory), path.join(trash, path.basename(directory)));
        return {};
      }),
      deleteRemotePath: vi.fn(async () => { throw new Error("Remote transactions must never trash original data"); }),
    };
  }
  function profileFor(transport: "local" | "amp"): ServerProfile {
    return { profileName: "staging", displayName: "Staging", purpose: "staging", transport, enabled: true, gameFamily: "generic-amp", amp: { apiUrl: "http://fake.invalid", instanceId: "staging" },
      paths: { localStagingMods: path.join(root, "staging"), remoteMods: transport === "amp" ? "mods" : path.join(remote, "mods"), remoteSavePath: transport === "amp" ? "world" : path.join(remote, "world"), localBackupDir: path.join(root, "backups") },
      healthProbe: { host: "localhost", port: 25565, protocol: "tcp" } };
  }
  const probe = (online: () => boolean) => ({ probe: vi.fn(async () => ({ online: online() })) }) as never;
  const runner = (healthProbe: unknown, options: { readinessTimeoutMs: number; pollIntervalMs: number }, extra: Record<string, unknown> = {}) =>
    new AcceptanceRunner({ ampClient: client, ledger: new ActionLedger(ledgerPath), healthProbe: healthProbe as never, ...extra }, options);
  const offline = { readinessTimeoutMs: 40, pollIntervalMs: 1 }, patient = { readinessTimeoutMs: 5000, pollIntervalMs: 1 };
  const world = () => fs.readFileSync(path.join(remote, "world", "save.dat"), "utf8");
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "amp-review-acceptance-")); remote = path.join(root, "remote"); state = "Stopped";
    for (const dir of ["remote/mods", "remote/world", "staging", "backups"]) fs.mkdirSync(path.join(root, dir), { recursive: true });
    fs.writeFileSync(path.join(remote, "mods", "old.jar"), "original"); fs.writeFileSync(path.join(remote, "world", "save.dat"), "world"); fs.writeFileSync(path.join(root, "staging", "new.jar"), "updated");
    vi.stubEnv("AMP_STATE_DIR", path.join(root, "state"));
    ledgerPath = path.join(root, "ledger.json"); fake = makeClient(); client = fake as unknown as AmpClient;
  });
  afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); fs.rmSync(root, { recursive: true, force: true }); });

  it("requires an AMP client, finite waits and staging selectors before any work", async () => {
    for (const timing of [{ pollIntervalMs: 0 }, { readinessTimeoutMs: Infinity }, { readinessTimeoutMs: 2 ** 31 }]) {
      expect(() => new AcceptanceRunner({}, timing)).toThrow("timeouts");
    }
    const unconnected = new AcceptanceRunner({});
    const profile = profileFor("local");
    await expect(unconnected.run(profile)).rejects.toThrow("client required");
    await expect(unconnected.recover("missing")).rejects.toThrow("client required");
    await expect(inspectPendingAcceptance({ ...profile, transport: undefined })).rejects.toThrow("staging profile");
    expect(fake.stopInstance).not.toHaveBeenCalled();
  });

  it("releases locks before contact if the journal cannot be updated", async () => {
    const ledger = new ActionLedger(ledgerPath);
    vi.spyOn(ledger, "updateActionStatus").mockReturnValueOnce(null);
    const report = await runner(probe(() => false), offline, { ledger }).run(profileFor("local"));
    expect(report.error).toContain("journal disappeared");
    expect(fake.stopInstance).not.toHaveBeenCalled();
    expect(heldLocks()).toEqual([]);
  });

  it("resumes the original lifecycle if a remote target disappears after stop but before capture", async () => {
    const profile = profileFor("amp");
    state = "Ready";
    const list = fake.listDirectory.getMockImplementation()!;
    fake.listDirectory.mockImplementation(async dir => {
      const rows = await list(dir);
      return !dir && state === "Stopped" ? rows.filter(entry => entry.Filename !== "mods") : rows;
    });
    const report = await runner(probe(() => true), patient).run(profile);
    expect(report.error).toContain("disappeared before capture");
    expect(report.recoveryError).toBeUndefined();
    expect(report.checks.at(-1)?.message).toContain("before any file changes");
    expect(state).toBe("Ready");
    expect(heldLocks()).toEqual([]);
  });

  it("does not start an already resumed game after an interrupted capture", async () => {
    state = "Ready";
    const saves = new syncEngineMod.SaveBackupManager();
    vi.spyOn(saves, "createBackup").mockImplementationOnce(async () => { state = "Ready"; throw "capture interrupted"; });
    const report = await runner(probe(() => true), offline, { saveManager: saves }).run(profileFor("local"));
    expect(report.error).toBe("capture interrupted");
    expect(report.recoveryError).toBeUndefined();
    expect(fake.startInstance).not.toHaveBeenCalled();
    expect(heldLocks()).toEqual([]);
  });

  it("reports an injected failure that was not recovered and independently restores the entry archives", async () => {
    vi.spyOn(DeploymentPipeline.prototype, "run")
      .mockResolvedValueOnce({ deploymentId: "one", success: true, steps: [] } as never)
      .mockResolvedValueOnce({ deploymentId: "two", success: false, healthFailureInjected: true, rolledBack: false, steps: [] } as never);
    const health = vi.spyOn(diagnosticsMod.UniversalHealthProbe.prototype, "probe").mockResolvedValue({ online: true } as never);
    const report = await new AcceptanceRunner({ ampClient: client, ledger: new ActionLedger(ledgerPath) }, patient).run(profileFor("local"));
    expect(health).toHaveBeenCalled();
    expect(report.error).toContain("Injected health failure was not recovered");
    expect(world()).toBe("world");
    expect(heldLocks()).toEqual([]);
  });

  it.each(["inventory", "failure"])("keeps evidence when local restore has a problem with %s", async issue => {
    const saves = new syncEngineMod.SaveBackupManager();
    const restore = saves.restoreBackup.bind(saves);
    vi.spyOn(saves, "restoreBackup").mockImplementationOnce(async (...args) => {
      if (issue === "failure") throw "restore failed";
      const result = await restore(...args);
      fs.writeFileSync(path.join(result.targetPath, "save.dat"), "changed");
      return result;
    });
    const report = await runner(probe(() => false), offline, { saveManager: saves }).run(profileFor("local"));
    expect(report.recoveryError).toMatch(/file inventory mismatch|restore failed/);
    expect(heldLocks().length).toBeGreaterThan(0);
  });

  it("does not move a staged directory with an inventory different from the entry snapshot", async () => {
    vi.spyOn(syncEngineMod.AmpFileManagerTransport.prototype, "uploadInventory")
      .mockResolvedValueOnce({ directories: [], files: new Map() });
    const report = await runner(probe(() => false), offline).run(profileFor("amp"));
    expect(report.recoveryError).toContain("staged restore verification failed");
    expect(fake.renameDirectory).not.toHaveBeenCalled();
    expect(world()).toBe("world+boot");
  });

  it.each(["resume", "collision", "journal"])("handles interruption between remote restore moves: %s", async mode => {
    const profile = profileFor("amp");
    const rename = fake.renameDirectory.getMockImplementation()!;
    fake.renameDirectory.mockImplementation(async (from, name) => {
      if (from.startsWith("world.acceptance-staged-")) throw new Error("interrupted after original moved");
      return rename(from, name);
    });
    const report = await runner(probe(() => false), offline).run(profile);
    expect(report.recoveryError).toContain("after original moved");
    expect(fs.existsSync(path.join(remote, "world"))).toBe(false);
    clearLocks();
    fake.renameDirectory.mockImplementation(rename);
    fake.writeFileChunk.mockClear();
    const ledger = new ActionLedger(ledgerPath);
    const captured = ledger.getAction(report.actionId)!.details!.recovery as EntrySnapshot[];
    const staged = captured.find(item => item.target === "world")!;
    staged.abandoned = [staged.staged!];
    expect(() => assertEntrySnapshots(profile, report.actionId, captured, 2)).toThrow("journal sibling");
    const scratch = vi.spyOn(fs.promises, "mkdtemp");
    const retry = runner(probe(() => true), patient, { ledger });
    if (mode === "collision") {
      fs.mkdirSync(path.join(remote, "world"));
      fs.writeFileSync(path.join(remote, "world", "save.dat"), "competing");
      await expect(retry.recover(report.actionId, profile)).rejects.toThrow("collision");
      expect(world()).toBe("competing");
    } else if (mode === "journal") {
      vi.spyOn(ledger, "updateActionStatus").mockReturnValueOnce(null);
      await expect(retry.recover(report.actionId, profile)).rejects.toThrow("journal disappeared");
    } else {
      await retry.recover(report.actionId, profile);
      expect(world()).toBe("world");
      expect(ledger.getAction(report.actionId)?.status).toBe("rolled_back");
    }
    expect(scratch.mock.calls.some(([prefix]) => String(prefix).includes("acceptance-restore-"))).toBe(false);
    expect(fake.writeFileChunk).not.toHaveBeenCalled();
  });

  it("polls the game probe at baseline and at the final check instead of failing on the first probe after Ready (#13.1)", async () => {
    state = "Ready";
    // The game port opens a moment after AMP reports Ready: the first probe after every start is offline.
    let sinceStart = 0;
    const start = fake.startInstance.getMockImplementation()!;
    fake.startInstance.mockImplementation(async () => { sinceStart = 0; return start(); });
    const health = probe(() => ++sinceStart >= 2);
    const report = await runner(health, patient).run(profileFor("local"));
    expect(report.recoveryError).toBeUndefined(); expect(report.success, JSON.stringify(report)).toBe(true);
    const checks = Object.fromEntries(report.checks.map(check => [check.name, check.ok]));
    expect(checks).toMatchObject({ "baseline-health": true, deploy: true, "injected-failure": true, "final-health": true, cleanup: true });
    expect((health as { probe: ReturnType<typeof vi.fn> }).probe.mock.calls.length).toBeGreaterThan(fake.startInstance.mock.calls.length);
    expect(state).toBe("Ready"); expect(tree(path.join(remote, "mods"))).toEqual(["old.jar"]); expect(heldLocks()).toEqual([]);
  });

  it.each(["local", "amp"] as const)("does not count a real %s start failure as the injected health failure", async transport => {
    const start = fake.startInstance.getMockImplementation()!;
    let count = 0;
    fake.startInstance.mockImplementation(async () => {
      // Baseline and first deployment succeed. The next deployment fails *before*
      // it reaches the injection point, even though its rollback succeeds.
      if (++count === 3) throw new Error("Simulated post-deployment health failure");
      return start();
    });
    const bot = vi.fn(async () => {});
    const report = await runner(probe(() => true), patient).run(profileFor(transport), bot);
    expect(count).toBeGreaterThanOrEqual(4);
    expect(report.success).toBe(false);
    expect(report.checks.find(c => c.name === "injected-failure")).toMatchObject({ ok: false });
    expect(report.checks.at(-1)).toMatchObject({ name: "cleanup", ok: true });
    expect(bot).not.toHaveBeenCalled();
    expect(world()).toBe("world");
    expect(state).toBe("Stopped");
    expect(heldLocks()).toEqual([]);
  });

  it.each(["?", "#", "?key=fixture", "#fragment"])("rejects ambiguous controller suffix %s before stopping", async suffix => {
    const profile = profileFor("local");
    profile.amp!.apiUrl += suffix;
    fake.getApiUrl = () => profile.amp!.apiUrl;
    await expect(runner(probe(() => true), patient).run(profile)).rejects.toThrow(/amp-identity/);
    expect(fake.stopInstance).not.toHaveBeenCalled();
    expect(heldLocks()).toEqual([]);
  });

  it("requires an explicit backup directory even for mounted acceptance", async () => {
    const profile = profileFor("local");
    delete profile.paths.localBackupDir;
    await expect(runner(probe(() => true), patient).run(profile)).rejects.toThrow(/local backup directory/);
    expect(fake.stopInstance).not.toHaveBeenCalled();
  });

  it("rejects an invalid remote working budget before making a stop request", async () => {
    vi.stubEnv("AMP_REMOTE_WORKING_BYTES", "invalid");
    await expect(runner(probe(() => true), patient).run(profileFor("amp"))).rejects.toThrow(/AMP_REMOTE_WORKING_BYTES/);
    expect(fake.stopInstance).not.toHaveBeenCalled();
    expect(heldLocks()).toEqual([]);
  });

  it("normalizes AMP virtual paths and equivalent controller URLs during capture, deployment and restoration", async () => {
    const profile = profileFor("amp");
    profile.amp!.apiUrl = "http://FAKE.invalid:80/";
    profile.paths.remoteMods = "/mods/";
    profile.paths.remoteSavePath = "/world/";
    const report = await runner(probe(() => true), patient).run(profile);
    expect(report, JSON.stringify(report)).toMatchObject({ success: true });
    expect(world()).toBe("world");
    expect(state).toBe("Stopped");
    expect(heldLocks()).toEqual([]);
  });

  it("still reports a game that never comes online, after the configured wait and not after 120 s", async () => {
    state = "Ready";
    const started = Date.now();
    const report = await runner(probe(() => false), offline).run(profileFor("local"));
    expect(report.success).toBe(false); expect(report.error).toContain("baseline-health");
    // The entry state was running, so the restored instance is started again and its health is the final check.
    expect(report.recoveryError).toContain("final-health");
    expect(Date.now() - started).toBeLessThan(20000);
  });

  it("recovers the entry state when the explicit recovery's own probe is offline once after Ready (#13.1)", async () => {
    state = "Ready";
    const saves = new syncEngineMod.SaveBackupManager();
    vi.spyOn(saves, "restoreBackup").mockRejectedValueOnce(new Error("injected recovery write failure"));
    const report = await runner(probe(() => false), offline, { saveManager: saves }).run(profileFor("local"));
    expect(report.recoveryError).toContain("injected recovery"); expect(heldLocks().length).toBeGreaterThan(0);
    clearLocks();
    let sinceStart = 0;
    const start = fake.startInstance.getMockImplementation()!;
    fake.startInstance.mockImplementation(async () => { sinceStart = 0; return start(); });
    await runner(probe(() => ++sinceStart >= 2), patient).recover(report.actionId);
    expect(new ActionLedger(ledgerPath).getAction(report.actionId)?.status).toBe("rolled_back");
    expect(state).toBe("Ready"); expect(heldLocks()).toEqual([]);
  });

  it("refuses a missing remote root before stopping or capturing a false empty backup", async () => {
    state = "Ready";
    const list = fake.listDirectory.getMockImplementation()!;
    fake.listDirectory.mockImplementation(async name => {
      if (name === "mods") return [];
      const rows = await list(name);
      return !name ? rows.filter(row => row.Filename !== "mods") : rows;
    });
    const report = await runner(probe(() => false), offline).run(profileFor("amp"));
    expect(report.error).toContain("Remote target must already exist");
    expect(fake.stopInstance).not.toHaveBeenCalled();
    expect(fake.startInstance).not.toHaveBeenCalled();
    expect(heldLocks()).toEqual([]);
  });

  it("keeps a pending journal if a restore copied the stage without moving it", async () => {
    const rename = fake.renameDirectory.getMockImplementation()!;
    fake.renameDirectory.mockImplementation(async (from, name) => {
      if (from.startsWith("world.acceptance-staged-")) {
        fs.cpSync(path.join(remote, from), path.join(remote, name), { recursive: true });
        return {};
      }
      return rename(from, name);
    });
    const profile = profileFor("amp");
    const report = await runner(probe(() => false), offline).run(profile);
    expect(report.recoveryError).toContain("move not confirmed");
    expect(new ActionLedger(ledgerPath).getAction(report.actionId)?.status).toBe("pending");
    expect(state).toBe("Stopped");
    expect(heldLocks().length).toBeGreaterThan(0);
    // On review the original bytes are already back. Recovery can prove that without replaying either move.
    clearLocks(); fake.renameDirectory.mockClear();
    await runner(probe(() => true), patient).recover(report.actionId, profile);
    expect(fake.renameDirectory).not.toHaveBeenCalled();
    expect(world()).toBe("world");
    expect(heldLocks()).toEqual([]);
  });

  it("replaces a half-uploaded staged restore with a fresh sibling and journals the abandoned one for retention (#13.2)", async () => {
    const profile = profileFor("amp");
    fs.writeFileSync(path.join(remote, "world", "level.dat"), "level"); fs.writeFileSync(path.join(remote, "world", "zz-region.dat"), "region");
    const write = fake.writeFileChunk.getMockImplementation()!; let failUploads = true;
    fake.writeFileChunk.mockImplementation(async (p, data, offset) => { if (failUploads && p.includes(".acceptance-staged-") && p.endsWith("save.dat")) throw new Error("connection reset mid-upload"); return write(p, data, offset); });
    // The baseline probe fails, so cleanup has to put the pre-start world back; its upload dies half-way.
    const report = await runner(probe(() => false), offline).run(profile);
    expect(report.error).toContain("baseline-health"); expect(report.recoveryError).toContain("connection reset mid-upload");
    const partial = fs.readdirSync(remote).filter(name => name.startsWith("world.acceptance-staged-"));
    expect(partial).toHaveLength(1); expect(world()).toBe("world+boot");
    expect(tree(path.join(remote, partial[0]))).not.toContain("save.dat");

    failUploads = false; clearLocks(); fake.stopInstance.mockClear();
    const journal = new ActionLedger(ledgerPath);
    for (const fault of ["swapped", "sibling"]) {
      const damaged = journal.getAction(report.actionId)!;
      const entries = damaged.details!.recovery as Array<{ backup: SaveBackupManifest; staged?: string }>;
      if (fault === "swapped") [entries[1].backup, entries[2].backup] = [entries[2].backup, entries[1].backup];
      else entries[2].staged = "unrelated-directory";
      vi.spyOn(journal, "getAction").mockReturnValueOnce(damaged);
      await expect(runner(probe(() => true), patient, { ledger: journal }).recover(report.actionId, profile)).rejects.toThrow(/snapshot|sibling/i);
      expect(fake.stopInstance).not.toHaveBeenCalled();
      expect(heldLocks()).toEqual([]);
    }
    // Repair remains possible even if the budget was misconfigured after the interruption.
    vi.stubEnv("AMP_REMOTE_WORKING_BYTES", "invalid");
    await runner(probe(() => true), patient).recover(report.actionId, profile);
    expect(world()).toBe("world"); expect(tree(path.join(remote, "world"))).toEqual(["level.dat", "save.dat", "zz-region.dat"]);
    expect(tree(path.join(remote, "mods"))).toEqual(["old.jar"]); expect(state).toBe("Stopped"); expect(heldLocks()).toEqual([]);
    // The incomplete upload was neither completed in place nor deleted; the booted world is retained beside it.
    expect(fs.readdirSync(remote).filter(name => name.startsWith("world.acceptance-staged-"))).toEqual(partial);
    expect(tree(path.join(remote, partial[0]))).not.toContain("save.dat");
    const previous = fs.readdirSync(remote).filter(name => name.startsWith("world.acceptance-previous-"));
    expect(previous).toHaveLength(1); expect(fs.readFileSync(path.join(remote, previous[0], "save.dat"), "utf8")).toBe("world+boot");
    const ledger = new ActionLedger(ledgerPath), action = ledger.getAction(report.actionId)!;
    expect(action.status).toBe("rolled_back");
    const item = (action.details!.recovery as Array<{ target: string; staged?: string; abandoned?: string[] }>).find(entry => entry.target === "world")!;
    expect(item.abandoned).toEqual(partial); expect(item.staged).not.toBe(partial[0]);
    await expect(runner(probe(() => true), patient).recover(report.actionId)).rejects.toThrow(/No captured acceptance entry state/);

    // Remote retention finds the abandoned upload through the journal, and still insists on a stopped instance.
    const preview = await pruneRemoteRecovery(ledger, client, profile, { olderThanDays: 0 });
    expect(preview.artifacts.map(artifact => artifact.directory).sort()).toEqual([...partial, ...previous].sort());
    state = "Failed";
    await expect(pruneRemoteRecovery(ledger, client, profile, { olderThanDays: 0, execute: true })).rejects.toThrow(/stopped instance/);
    state = "Stopped";
    const pruned = await pruneRemoteRecovery(ledger, client, profile, { olderThanDays: 0, execute: true });
    expect(pruned.artifacts.every(artifact => artifact.trashed)).toBe(true);
    expect(fake.trashDirectory.mock.calls.map(call => call[0]).sort()).toEqual([...partial, ...previous].sort());
  });

  describe("explicit recovery that fails before changing anything keeps no lock (#13.3)", () => {
    /** A run whose own cleanup failed: the journal is pending and its locks were kept for the operator. */
    async function interrupted() {
      const saves = new syncEngineMod.SaveBackupManager();
      vi.spyOn(saves, "restoreBackup").mockRejectedValueOnce(new Error("injected recovery write failure"));
      const report = await runner(probe(() => false), offline, { saveManager: saves }).run(profileFor("local"));
      expect(report.recoveryError).toContain("injected recovery"); expect(world()).toBe("world+boot");
      expect(heldLocks().length).toBeGreaterThan(0);
      clearLocks(); fake.stopInstance.mockClear();
      return report.actionId;
    }

    it("verifies all local archives and rejects a non-staging record or malformed ID during inspection", async () => {
      ledgerPath = path.join(root, "backups", "acceptance-history.json");
      const id = await interrupted();
      const ledger = new ActionLedger(ledgerPath);
      const selected = profileFor("local");
      expect((await inspectPendingAcceptance(selected)).pending).toMatchObject([{ actionId: id, localEvidence: "verified" }]);
      ledger.updateActionStatus(id, "pending", { profile: { ...selected, purpose: "production" } });
      expect((await inspectPendingAcceptance(selected)).pending[0].localEvidence).toBe("invalid");
      const action = ledger.getAction(id)!;
      fs.writeFileSync(ledgerPath, JSON.stringify([{ ...action, actionId: "wrong-id" }]));
      await expect(inspectPendingAcceptance(selected)).rejects.toThrow("Invalid acceptance journal action ID");
      expect(fake.stopInstance).not.toHaveBeenCalled();
    });

    it("checks the recorded instance and every snapshot source before allowing recovery", async () => {
      const id = await interrupted(), ledger = new ActionLedger(ledgerPath);
      const action = ledger.getAction(id)!;
      const selected = profileFor("local");
      const retry = runner(probe(() => true), patient);
      fs.writeFileSync(ledgerPath, JSON.stringify([{ ...action, instanceId: "other" }]));
      await expect(retry.recover(id, selected)).rejects.toThrow("journal instance");
      const captured = action.details!.recovery as EntrySnapshot[];
      for (const issue of ["missing entry", "abandoned", "source"]) {
        const snapshots = structuredClone(captured);
        if (issue === "missing entry") snapshots[0] = null as never;
        if (issue === "abandoned") snapshots[0].abandoned = "wrong" as never;
        if (issue === "source") snapshots[0].backup.sourcePath = path.join(root, "other");
        expect(() => assertEntrySnapshots(selected, id, snapshots, 2)).toThrow(/entry|abandoned|source/);
      }
      expect(fake.stopInstance).not.toHaveBeenCalled();
    });

    it("keeps a recovered Ready entry pending if the game cannot pass its health check", async () => {
      const id = await interrupted(), ledger = new ActionLedger(ledgerPath);
      ledger.updateActionStatus(id, "pending", { initial: "Ready" });
      await expect(runner(probe(() => false), offline).recover(id)).rejects.toThrow("Recovered instance health check failed");
      expect(ledger.getAction(id)?.status).toBe("pending");
      expect(heldLocks().length).toBeGreaterThan(0);
    });

    it("verifies empty directory inventories and refuses links while accepting a legacy inventory", async () => {
      const id = await interrupted();
      const entry = new ActionLedger(ledgerPath).getAction(id)!;
      const [item] = entry.details!.recovery as EntrySnapshot[];
      item.backup.directoryPaths = undefined;
      await expect(verifyLocalDirectories(item)).resolves.toBeUndefined();
      item.backup.directoryPaths = ["gone"];
      await expect(verifyLocalDirectories(item)).rejects.toThrow("directory inventory mismatch");
      vi.spyOn(fs.promises, "readdir").mockResolvedValueOnce([{ isSymbolicLink: () => true }] as never);
      await expect(verifyLocalDirectories(item)).rejects.toThrow("directory inventory mismatch");
    });

    it("distinguishes missing and unreadable history from an empty queue without publishing parser excerpts", async () => {
      const profile = profileFor("local");
      const history = path.join(root, "backups", "acceptance-history.json");
      expect(await inspectPendingAcceptance(profile)).toEqual({ historyFound: false, pending: [] });
      expect(fs.existsSync(history)).toBe(false);
      fs.writeFileSync(history, "\uFEFF" + JSON.stringify({ entries: [] }));
      expect(await inspectPendingAcceptance(profile)).toEqual({ historyFound: true, pending: [] });
      fs.writeFileSync(history, "private-fixture-value");
      await expect(inspectPendingAcceptance(profile)).rejects.toThrow(/^Cannot read the acceptance journal\. Preserve the original for review\.$/);
      expect(fs.readFileSync(history, "utf8")).toBe("private-fixture-value");
    });
    it("scopes inspection by controller and instance and distinguishes missing capture from completed recovery", async () => {
      ledgerPath = path.join(root, "backups", "acceptance-history.json");
      const id = await interrupted(), ledger = new ActionLedger(ledgerPath);
      const profile = profileFor("local");
      for (const amp of [{ ...profile.amp!, apiUrl: "http://another.invalid" }, { ...profile.amp!, instanceId: "another" }]) {
        expect((await inspectPendingAcceptance({ ...profile, amp })).pending).toEqual([]);
      }
      ledger.updateActionStatus(id, "pending", { captureComplete: false });
      expect((await inspectPendingAcceptance(profile)).pending).toMatchObject([{ actionId: id, localEvidence: "incomplete" }]);
      ledger.updateActionStatus(id, "pending", { captureComplete: true });
      await runner(probe(() => true), patient).recover(id, profile);
      expect(await inspectPendingAcceptance(profile)).toEqual({ historyFound: true, pending: [] });
    });
    it("requires the selected profile to match the recorded directories, even on the same instance", async () => {
      ledgerPath = path.join(root, "backups", "acceptance-history.json");
      const id = await interrupted();
      const selected = profileFor("local");
      selected.paths.remoteSavePath = path.join(remote, "other-world");
      expect((await inspectPendingAcceptance(selected)).pending).toMatchObject([{ actionId: id, localEvidence: "profile_mismatch" }]);
      await expect(runner(probe(() => true), patient).recover(id, selected)).rejects.toThrow(/does not match/);
      expect(fake.stopInstance).not.toHaveBeenCalled();
      expect(world()).toBe("world+boot"); expect(heldLocks()).toEqual([]);
    });
    it("prevents a new drill from superseding a pending entry and still reads the earlier journal format", async () => {
      const id = await interrupted(), ledger = new ActionLedger(ledgerPath);
      const retry = runner(probe(() => true), patient, { ledger });
      const blocked = await retry.run(profileFor("local"));
      expect(blocked.error).toContain(id);
      expect(fake.stopInstance).not.toHaveBeenCalled();
      expect(heldLocks()).toEqual([]);
      ledger.updateActionStatus(id, "pending", { captureVersion: undefined });
      await retry.recover(id, profileFor("local"));
      expect(world()).toBe("world");
      expect(ledger.getAction(id)?.status).toBe("rolled_back");
    });
    it.each(["missing", "duplicate", "wrong-target", "wrong-state", "wrong-kind", "corrupt", "missing-archive"])("refuses %s evidence before stopping or restoring anything", async problem => {
      ledgerPath = path.join(root, "backups", "acceptance-history.json");
      const id = await interrupted(), ledger = new ActionLedger(ledgerPath);
      const recovery = ledger.getAction(id)!.details!.recovery as Array<{ target: string; remote: boolean; backup: SaveBackupManifest }>;
      if (problem === "missing") recovery.pop();
      if (problem === "duplicate") recovery[0] = recovery[1];
      if (problem === "wrong-target") recovery[0].target = path.join(root, "other-target");
      if (problem === "wrong-kind") recovery[0].remote = true;
      if (problem === "corrupt") fs.appendFileSync(recovery[0].backup.archivePath, "damaged");
      if (problem === "missing-archive") fs.unlinkSync(recovery[0].backup.archivePath);
      ledger.updateActionStatus(id, "pending", { recovery, ...(problem === "wrong-state" ? { initial: "Starting" } : {}) });
      expect((await inspectPendingAcceptance(profileFor("local"))).pending).toMatchObject([{ actionId: id, localEvidence: "invalid" }]);
      await expect(runner(probe(() => true), patient).recover(id)).rejects.toThrow(/snapshot|journal|entry state/i);
      expect(fake.stopInstance).not.toHaveBeenCalled();
      expect(world()).toBe("world+boot"); expect(heldLocks()).toEqual([]);
      expect(ledger.getAction(id)?.status).toBe("pending");
    });
    it("rechecks the journal after verifying snapshots under the instance lock", async () => {
      const id = await interrupted(), ledger = new ActionLedger(ledgerPath), saves = new syncEngineMod.SaveBackupManager();
      const verify = saves.verifySnapshot.bind(saves);
      vi.spyOn(saves, "verifySnapshot").mockImplementationOnce(async snapshot => {
        const report = await verify(snapshot);
        ledger.updateActionStatus(id, "pending", { initial: "Ready" });
        return report;
      });
      await expect(runner(probe(() => true), patient, { saveManager: saves }).recover(id)).rejects.toThrow(/changed/);
      expect(fake.stopInstance).not.toHaveBeenCalled();
      expect(world()).toBe("world+boot"); expect(heldLocks()).toEqual([]);
    });
    it("will not restore a stale cached action when the journal disappears", async () => {
      const id = await interrupted(), retry = runner(probe(() => true), patient);
      fs.renameSync(ledgerPath, ledgerPath + ".saved");
      await expect(retry.recover(id)).rejects.toThrow(/ledger|entry state/i);
      expect(fake.stopInstance).not.toHaveBeenCalled();
      expect(fs.existsSync(ledgerPath)).toBe(false);
      expect(world()).toBe("world+boot"); expect(heldLocks()).toEqual([]);
    });
    it("releases the locks it already holds when a later one is taken by another operation", async () => {
      const id = await interrupted();
      const foreign = syncEngineMod.withOperationContext(() => syncEngineMod.acquireOperationLock(path.join(remote, "world")));
      try {
        await expect(runner(probe(() => true), patient).recover(id)).rejects.toThrow(/Operation locked/);
        expect(fake.stopInstance).not.toHaveBeenCalled();
        // Only the other operation's lease is left: the instance, staging and mods leases were given back.
        expect(heldLocks()).toEqual(["world.amp-operation.lock"]);
      } finally { foreign(); }
      await runner(probe(() => true), patient).recover(id);
      expect(world()).toBe("world"); expect(heldLocks()).toEqual([]);
      expect(new ActionLedger(ledgerPath).getAction(id)?.status).toBe("rolled_back");
    });
    it("releases its locks when the stop request never took effect, and a second recovery succeeds", async () => {
      const id = await interrupted();
      state = "Ready";
      fake.stopInstance.mockImplementationOnce(async () => { throw new Error("ECONNREFUSED"); });
      await expect(runner(probe(() => true), patient).recover(id)).rejects.toThrow(/ECONNREFUSED/);
      expect(world()).toBe("world+boot"); expect(state).toBe("Ready"); expect(heldLocks()).toEqual([]);
      await runner(probe(() => true), patient).recover(id);
      expect(world()).toBe("world"); expect(state).toBe("Stopped"); expect(heldLocks()).toEqual([]);
    });
    it("keeps its locks once the restore itself has started and failed", async () => {
      const id = await interrupted();
      const saves = new syncEngineMod.SaveBackupManager();
      vi.spyOn(saves, "restoreBackup").mockRejectedValueOnce(new Error("disk full"));
      await expect(runner(probe(() => true), patient, { saveManager: saves }).recover(id)).rejects.toThrow(/disk full/);
      expect(heldLocks().length).toBeGreaterThan(0);
      expect(new ActionLedger(ledgerPath).getAction(id)?.status).toBe("pending");
    });
  });

  it("keeps the journal open when restoration leaves unexpected empty directories", async () => {
    const saves = new syncEngineMod.SaveBackupManager(), restore = saves.restoreBackup.bind(saves);
    vi.spyOn(saves, "restoreBackup").mockImplementationOnce(async (...args) => {
      const result = await restore(...args);
      fs.mkdirSync(path.join(result.targetPath, "unexpected"));
      return result;
    });
    const report = await runner(probe(() => false), offline, { saveManager: saves }).run(profileFor("local"));
    expect(report.recoveryError).toMatch(/directory inventory/);
    expect(new ActionLedger(ledgerPath).getAction(report.actionId)?.status).toBe("pending");
    expect(heldLocks().length).toBeGreaterThan(0);
  });

  it.each(["local", "amp"] as const)("records a rejected bot and restores the %s entry without exposing provider details", async transport => {
    const bot = vi.fn(async () => { throw new Error("private-bot-canary"); });
    const report = await runner(probe(() => true), patient).run(profileFor(transport), bot);
    expect(bot).toHaveBeenCalledTimes(1);
    expect(report.success).toBe(false);
    expect(report.error).toMatch(/^bot-spawn:/);
    expect(report.recoveryError).toBeUndefined();
    expect(report.checks.slice(-3)).toMatchObject([
      { name: "injected-failure", ok: true }, { name: "bot-spawn", ok: false }, { name: "cleanup", ok: true },
    ]);
    expect(JSON.stringify(report)).not.toContain("private-bot-canary");
    expect(world()).toBe("world");
    expect(tree(path.join(remote, "mods"))).toEqual(["old.jar"]);
    expect(state).toBe("Stopped");
    expect(heldLocks()).toEqual([]);
  });

  it("finishes its nested deploy records after a fresh runner completes interrupted cleanup", async () => {
    const saves = new syncEngineMod.SaveBackupManager(), profile = profileFor("local");
    const report = await runner(probe(() => true), patient, { saveManager: saves }).run(profile, async () => {
      vi.spyOn(saves, "restoreBackup").mockRejectedValueOnce(new Error("interrupted cleanup"));
    });
    expect(report.checks.find(check => check.name === "bot-spawn")).toMatchObject({ ok: true });
    expect(report.recoveryError).toContain("interrupted cleanup");
    expect(report.deploymentIds).toHaveLength(2);
    clearLocks();
    await runner(probe(() => true), patient).recover(report.actionId, profile);
    const ledger = new ActionLedger(ledgerPath);
    for (const id of report.deploymentIds) expect(ledger.getAction(id)).toMatchObject({ status: "rolled_back", details: { restoredByAcceptance: report.actionId } });
    expect(world()).toBe("world"); expect(heldLocks()).toEqual([]);
  });

  it("does not start an already running game if the initial stop request was refused", async () => {
    state = "Ready";
    fake.stopInstance.mockRejectedValueOnce(new Error("stop refused"));
    const report = await runner(probe(() => true), patient).run(profileFor("local"));
    expect(report.error).toContain("stop refused");
    expect(fake.startInstance).not.toHaveBeenCalled();
    expect(world()).toBe("world"); expect(heldLocks()).toEqual([]);
    expect(new ActionLedger(ledgerPath).getAction(report.actionId)?.status).toBe("failure");
  });

  it("accepts a crashed (Failed) instance as a not-running entry state and names a busy one", async () => {
    state = "Failed";
    const report = await runner(probe(() => true), patient).run(profileFor("amp"));
    expect(report.error).toBeUndefined(); expect(report.success, JSON.stringify(report)).toBe(true);
    expect(report.checks.find(check => check.name === "initial-state")).toMatchObject({ ok: true, message: "Failed" });
    expect(state).toBe("Stopped"); expect(world()).toBe("world"); expect(heldLocks()).toEqual([]);
    state = "Updating";
    const refused = await runner(probe(() => true), patient).run(profileFor("amp"));
    expect(refused.success).toBe(false); expect(refused.error).toBe("initial-state: Updating");
    expect(new ActionLedger(ledgerPath).getAction(refused.actionId)?.status).toBe("failure");
    expect(refused.checks.map(check => check.name)).not.toContain("cleanup");
    expect(heldLocks()).toEqual([]);
    const deployment = await new DeploymentPipeline({ ampClient: client, ledger: new ActionLedger(ledgerPath) }).run({ profile: profileFor("amp"), ...patient });
    expect(deployment.success).toBe(false); expect(deployment.steps.at(-1)?.message).toMatch(/busy: Updating/);
  });
});
