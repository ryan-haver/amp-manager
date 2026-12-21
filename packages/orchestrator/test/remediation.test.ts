import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DeploymentPipeline, ActionLedger, BinarySearchTester } from "../src/index.js";
import { syncEngineMod } from "../src/workspace-loader.js";
import type { AmpClient } from "@amp-manager/amp-client";
import type { ServerProfile } from "@amp-manager/types";

describe("deployment and recovery regressions", () => {
  let root: string; let profile: ServerProfile; let ledger: ActionLedger;
  let state: string; let client: AmpClient; let events: string[];
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "amp-deploy-safety-"));
    vi.stubEnv("AMP_STATE_DIR", path.join(root, "state"));
    for (const name of ["staging", "mods", "world"]) fs.mkdirSync(path.join(root, name));
    fs.writeFileSync(path.join(root, "staging", "data.txt"), "new");
    fs.writeFileSync(path.join(root, "mods", "data.txt"), "old");
    fs.writeFileSync(path.join(root, "world", "save.dat"), "save");
    profile = { profileName: "audit", displayName: "Audit", gameFamily: "generic-amp", enabled: true, transport: "local", amp: { instanceId: "fake", apiUrl: "http://unused.invalid" }, paths: { localStagingMods: path.join(root, "staging"), remoteMods: path.join(root, "mods"), remoteSavePath: path.join(root, "world"), localBackupDir: path.join(root, "backups") } };
    ledger = new ActionLedger(path.join(root, "history.json")); state = "Ready"; events = [];
    client = { getStatus: vi.fn(async () => ({ appState: state, running: state === "Ready" })), stopInstance: vi.fn(async () => { events.push("stop"); state = "Stopped"; return {}; }), startInstance: vi.fn(async () => { events.push("start"); state = "Ready"; return {}; }) } as unknown as AmpClient;
  });
  afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); fs.rmSync(root, { recursive: true, force: true }); });
  const read = (file: string) => fs.readFileSync(file, "utf8");
  it("never syncs after failed stop", async () => {
    vi.mocked(client.stopInstance).mockRejectedValue(new Error("stop refused"));
    const result = await new DeploymentPipeline({ ampClient: client, ledger }).run({ profile });
    expect(result.success).toBe(false); expect(read(path.join(root, "mods", "data.txt"))).toBe("old");
    expect(client.startInstance).not.toHaveBeenCalled();
  });
  it("recovers a confirmed stop after its API response fails", async () => {
    vi.mocked(client.stopInstance).mockImplementation(async () => { state = "Stopped"; throw new Error("lost response"); });
    const result = await new DeploymentPipeline({ ampClient: client, ledger }).run({ profile });
    expect(result.success).toBe(false); expect(state).toBe("Ready"); expect(read(path.join(root, "mods", "data.txt"))).toBe("old");
  });
  it("snapshot failure preserves target and restores initial running state", async () => {
    const saveManager = new syncEngineMod.SaveBackupManager(); vi.spyOn(saveManager, "createBackup").mockRejectedValue(new Error("snapshot read failed"));
    const result = await new DeploymentPipeline({ ampClient: client, ledger, saveManager }).run({ profile });
    expect(result.success).toBe(false); expect(result.rolledBack).toBe(false);
    expect(read(path.join(root, "mods", "data.txt"))).toBe("old"); expect(events).toEqual(["stop", "start"]);
  });
  it("stops before backup, waits for readiness and stops again before rollback", async () => {
    const saveManager = new syncEngineMod.SaveBackupManager(); const create = saveManager.createBackup.bind(saveManager);
    vi.spyOn(saveManager, "createBackup").mockImplementation(async opts => { expect(state).toBe("Stopped"); events.push("snapshot"); return create(opts); });
    const restore = saveManager.restoreBackup.bind(saveManager);
    vi.spyOn(saveManager, "restoreBackup").mockImplementation(async opts => { expect(state).toBe("Stopped"); events.push("restore"); return restore(opts); });
    const result = await new DeploymentPipeline({ ampClient: client, ledger, saveManager }).run({ profile, simulateHealthFailure: true });
    expect(result.success).toBe(false); expect(result.rolledBack).toBe(true);
    expect(read(path.join(root, "mods", "data.txt"))).toBe("old");
    expect(events).toEqual(["stop", "snapshot", "snapshot", "start", "stop", "restore", "restore", "start"]);
    const reloaded = new ActionLedger(path.join(root, "history.json"));
    expect(reloaded.getAction(result.deploymentId)?.details?.recovery).toBeDefined();
  });
  it("does not claim recovery success after a restore error", async () => {
    const saveManager = new syncEngineMod.SaveBackupManager(); vi.spyOn(saveManager, "restoreBackup").mockRejectedValue(new Error("restore refused"));
    const result = await new DeploymentPipeline({ ampClient: client, ledger, saveManager }).run({ profile, simulateHealthFailure: true });
    expect(result.rolledBack).toBe(false); expect(result.steps.at(-1)?.message).toContain("RECOVERY FAILED");
    expect(ledger.getAction(result.deploymentId)?.status).toBe("failure");
  });
  it("polls transitional states and preserves an originally stopped instance", async () => {
    let reads = 0;
    vi.mocked(client.getStatus).mockImplementation(async () => ({ appState: ++reads === 2 ? "Stopping" : state, running: state === "Ready", raw: {} }) as Awaited<ReturnType<AmpClient["getStatus"]>>);
    expect((await new DeploymentPipeline({ ampClient: client, ledger }).run({ profile, readinessTimeoutMs: 100, pollIntervalMs: 1 })).success).toBe(true);
    expect(reads).toBeGreaterThanOrEqual(4);
    state = "Stopped"; vi.mocked(client.startInstance).mockClear();
    const result = await new DeploymentPipeline({ ampClient: client, ledger }).run({ profile });
    expect(result.success).toBe(true); expect(client.startInstance).not.toHaveBeenCalled(); expect(result.healthProbe).toBeUndefined();
  });
  it("rejects missing transport, disabled profiles and overlapping paths", async () => {
    for (const bad of [{ ...profile, transport: undefined }, { ...profile, enabled: false }, { ...profile, paths: { ...profile.paths, remoteMods: profile.paths.localStagingMods } }]) {
      expect((await new DeploymentPipeline({ ampClient: client, ledger }).run({ profile: bad })).success).toBe(false);
    }
    expect(client.stopInstance).not.toHaveBeenCalled();
  });
  it("rejects concurrent deployments on the same files", async () => {
    const release = syncEngineMod.acquireOperationLock(profile.paths.remoteMods!);
    try { expect((await new DeploymentPipeline({ ampClient: client, ledger }).run({ profile })).success).toBe(false); }
    finally { release(); }
    expect(client.stopInstance).not.toHaveBeenCalled();
  });
  it("surfaces corrupt ledger and write failures without erasing prior history", () => {
    ledger.recordAction({ type: "test", status: "success", description: "keep" });
    const write = vi.spyOn(ledger as unknown as { persistToDisk(): void }, "persistToDisk").mockImplementation(() => { throw new Error("disk failure"); });
    expect(() => ledger.recordAction({ type: "test", status: "pending", description: "reject" })).toThrow("disk failure");
    write.mockRestore(); expect(new ActionLedger(path.join(root, "history.json")).getHistory()).toHaveLength(1);
    fs.writeFileSync(path.join(root, "history.json"), "broken"); expect(() => new ActionLedger(path.join(root, "history.json"))).toThrow(/Cannot load/);
  });
  it("dry-run and heuristic bisection do not move or delete existing staging files", async () => {
    const mods = profile.paths.remoteMods!; fs.mkdirSync(path.join(mods, ".bisect-disabled")); fs.writeFileSync(path.join(mods, ".bisect-disabled", "prior.jar"), "keep");
    fs.writeFileSync(path.join(mods, "broken.jar"), "bad");
    const rename = vi.spyOn(fs.promises, "rename"); const tester = new BinarySearchTester();
    expect((await tester.bisectMods({ modsDir: mods, dryRun: true })).evidence).toBe("preview");
    const hint = await tester.bisectMods({ modsDir: mods, crashingModHint: "broken" });
    expect(hint.culpritFiles).toEqual([]); expect(hint.suspectedFiles).toContain("broken.jar"); expect(rename).not.toHaveBeenCalled();
    expect(read(path.join(mods, ".bisect-disabled", "prior.jar"))).toBe("keep");
    expect((await tester.bisectMods({ modsDir: mods, maxIterations: 0, testRunner: async () => ({ passed: true }) })).culpritFiles).toEqual([]);
  });
  it.each([{}, [null], [{ actionId: "invalid" }]])("rejects malformed history structure %j", value => {
    fs.writeFileSync(path.join(root, "history.json"), JSON.stringify(value));
    expect(() => new ActionLedger(path.join(root, "history.json"))).toThrow(/Cannot load/);
  });
  it("restores bisection candidates after runner failure and rejects unrelated failures", async () => {
    const modsDir = profile.paths.remoteMods!;
    fs.writeFileSync(path.join(modsDir, "a.jar"), "a"); fs.writeFileSync(path.join(modsDir, "b.jar"), "b");
    const tester = new BinarySearchTester(); const candidateFiles = ["a.jar", "b.jar"];
    await expect(tester.bisectMods({ modsDir, candidateFiles, testRunner: async active => {
      if (active.length === 0) return { passed: true };
      if (active.length === 1) throw new Error("runner failed");
      return { passed: false, errorSignature: "original" };
    } })).rejects.toThrow("runner failed");
    expect(fs.existsSync(path.join(modsDir, "b.jar"))).toBe(true);
    expect(fs.existsSync(`${modsDir}.amp-operation.lock`)).toBe(false);
    const result = await tester.bisectMods({ modsDir, candidateFiles, testRunner: async active => ({ passed: active.length === 0, errorSignature: active.length === 2 ? "original" : "missing dependency" }) });
    expect(result.evidence).toBe("inconclusive"); expect(result.culpritFiles).toEqual([]);
    expect(fs.existsSync(path.join(modsDir, "b.jar"))).toBe(true);
    const alwaysFails = await tester.bisectMods({ modsDir, candidateFiles, testRunner: async () => ({ passed: false, errorSignature: "same unrelated crash" }) });
    expect(alwaysFails.culpritFiles).toEqual([]); expect(alwaysFails.evidence).toBe("inconclusive");
  });
  it("rolls back a newly created configuration to its original absence", async () => {
    const targetPath = path.join(root, "created.json"); fs.writeFileSync(targetPath, "{}");
    const action = ledger.recordAction({ type: "test", status: "success", description: "new config", rollbackData: { type: "config_snapshot", targetPath, previousConfigExisted: false } });
    expect((await ledger.rollbackAction(action.actionId)).success).toBe(true);
    expect(fs.existsSync(targetPath)).toBe(false);
    expect(fs.readdirSync(root).some(name => name.startsWith("created.json.previous-"))).toBe(true);
  });
});
