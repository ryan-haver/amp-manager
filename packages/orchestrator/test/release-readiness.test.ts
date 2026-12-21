import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AmpClient } from "@amp-manager/amp-client";
import type { ServerProfile } from "@amp-manager/types";
import { DeploymentPipeline, ActionLedger, AmpRuntimeBisector, RemoteDeployment } from "../src/index.js";

describe("release readiness", () => {
  let root: string; let remote: string; let state: string; let profile: ServerProfile; let ledger: ActionLedger;
  let fake: ReturnType<typeof makeClient>; let client: AmpClient;
  const contents = (dir: string, name: string) => fs.readFileSync(path.join(dir, name), "utf8");
  function makeClient() {
    const resolve = (p: string) => path.join(remote, p);
    return {
      getStatus: vi.fn(async () => ({ appState: state, running: state === "Ready" })),
      stopInstance: vi.fn(async () => { state = "Stopped"; return {}; }),
      startInstance: vi.fn(async () => { state = "Ready"; return {}; }),
      getConsoleUpdates: vi.fn(async () => ({ entries: [] as Array<{ timestamp: string; contents: string; type: string; source: string }> })),
      listDirectory: vi.fn(async (p: string) => fs.readdirSync(resolve(p), { withFileTypes: true }).map(e => ({ Filename: e.name, IsDirectory: e.isDirectory(), SizeBytes: e.isDirectory() ? 0 : fs.statSync(path.join(resolve(p), e.name)).size, Modified: "", VirtualPath: `${p}/${e.name}` }))),
      readFileChunk: vi.fn(async (p: string, offset = 0, length = 262144) => { const data = fs.readFileSync(resolve(p)).subarray(offset, offset + length); return { base64Data: data.toString("base64"), bytesRead: data.length }; }),
      writeFileChunk: vi.fn(async (p: string, data: string, offset = 0) => { const fd = fs.openSync(resolve(p), offset ? "r+" : "w"); try { fs.writeSync(fd, Buffer.from(data, "base64"), 0, Buffer.from(data, "base64").length, offset); } finally { fs.closeSync(fd); } return {}; }),
      createDirectory: vi.fn(async (p: string) => { fs.mkdirSync(resolve(p)); return {}; }),
      renameDirectory: vi.fn(async (from: string, name: string) => { fs.renameSync(resolve(from), path.join(path.dirname(resolve(from)), name)); return {}; }),
      deleteRemotePath: vi.fn(async () => { throw new Error("Remote transactions must never trash original data"); }),
    };
  }
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "amp-release-")); remote = path.join(root, "remote"); state = "Ready";
    for (const dir of ["remote/mods", "remote/world", "staging", "backups"]) fs.mkdirSync(path.join(root, dir), { recursive: true });
    fs.writeFileSync(path.join(remote, "mods", "old.jar"), "original"); fs.writeFileSync(path.join(remote, "world", "save.dat"), "world"); fs.writeFileSync(path.join(root, "staging", "new.jar"), "updated");
    vi.stubEnv("AMP_STATE_DIR", path.join(root, "state"));
    profile = { profileName: "staging", displayName: "Staging", purpose: "staging", transport: "amp", enabled: true, gameFamily: "generic-amp", amp: { apiUrl: "http://fake.invalid", instanceId: "staging" }, paths: { localStagingMods: path.join(root, "staging"), remoteMods: "mods", remoteSavePath: "world", localBackupDir: path.join(root, "backups") } };
    ledger = new ActionLedger(path.join(root, "ledger.json")); fake = makeClient(); client = fake as unknown as AmpClient;
  });
  afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); fs.rmSync(root, { recursive: true, force: true }); });
  const opts = () => ({ profile, readinessTimeoutMs: 30, pollIntervalMs: 1 });
  it("uploads and verifies remote siblings while retaining originals and saves", async () => {
    const result = await new DeploymentPipeline({ ampClient: client, ledger }).run(opts());
    expect(result.success, JSON.stringify(result.steps)).toBe(true);
    expect(contents(path.join(remote, "mods"), "new.jar")).toBe("updated"); expect(contents(path.join(remote, "world"), "save.dat")).toBe("world");
    expect(fs.readdirSync(remote).some(n => n.startsWith("mods.previous-"))).toBe(true);
    expect(fake.deleteRemotePath).not.toHaveBeenCalled(); expect(state).toBe("Ready");
    expect(ledger.getAction(result.deploymentId)?.details?.transport).toBe("amp");
  });
  it("preserves an initially stopped remote instance and dry runs have no remote effects", async () => {
    state = "Stopped";
    expect((await new DeploymentPipeline({ ampClient: client, ledger }).run({ ...opts(), dryRun: true })).success).toBe(true);
    expect(fake.stopInstance).not.toHaveBeenCalled(); expect(fake.createDirectory).not.toHaveBeenCalled();
    expect((await new DeploymentPipeline({ ampClient: client, ledger }).run(opts())).success).toBe(true);
    expect(fake.startInstance).not.toHaveBeenCalled(); expect(state).toBe("Stopped");
  });
  it.each(["mods", "world"])("fails if the acknowledged installation of %s left the live name missing", async target => {
    const rename = fake.renameDirectory.getMockImplementation()!;
    const starts: string[] = [];
    fake.startInstance.mockImplementation(async () => { starts.push(fs.existsSync(path.join(remote, "mods", "old.jar")) ? "original" : "unverified"); state = "Ready"; return {}; });
    fake.renameDirectory.mockImplementation(async (from, name) => from.startsWith(`${target}.staged-`) ? {} : rename(from, name));
    const result = await new DeploymentPipeline({ ampClient: client, ledger }).run(opts());
    expect(result).toMatchObject({ success: false, rolledBack: true });
    expect(result.steps.some(step => step.message.includes("move not confirmed"))).toBe(true);
    expect(starts).toEqual(["original"]);
    expect(contents(path.join(remote, "mods"), "old.jar")).toBe("original");
    expect(contents(path.join(remote, "world"), "save.dat")).toBe("world");
    expect(fake.deleteRemotePath).not.toHaveBeenCalled();
  });

  it("does not attempt to install over an original which AMP never moved", async () => {
    fake.renameDirectory.mockResolvedValue({});
    const result = await new DeploymentPipeline({ ampClient: client, ledger }).run(opts());
    expect(result).toMatchObject({ success: false, rolledBack: true });
    expect(fake.renameDirectory).toHaveBeenCalledTimes(1);
    expect(contents(path.join(remote, "mods"), "old.jar")).toBe("original");
    expect(state).toBe("Ready");
  });

  it.each(["file", "folder", "unexpected"])("checks %s contents after the verified stage was moved", async change => {
    fs.mkdirSync(path.join(root, "staging", "empty"));
    const rename = fake.renameDirectory.getMockImplementation()!;
    fake.renameDirectory.mockImplementation(async (from, name) => {
      const result = await rename(from, name);
      if (from.startsWith("mods.staged-")) {
        if (change === "file") fs.writeFileSync(path.join(remote, "mods", "new.jar"), "corrupt");
        if (change === "folder") fs.rmdirSync(path.join(remote, "mods", "empty"));
        if (change === "unexpected") fs.mkdirSync(path.join(remote, "mods", "CONFLICTS"));
      }
      return result;
    });
    const result = await new DeploymentPipeline({ ampClient: client, ledger }).run(opts());
    expect(result).toMatchObject({ success: false, rolledBack: true });
    expect(result.steps.some(step => step.message.includes("installation verification"))).toBe(true);
    expect(fake.startInstance).toHaveBeenCalledTimes(1);
    expect(fake.renameDirectory.mock.calls.every(([from]) => !from.startsWith("world"))).toBe(true);
    expect(contents(path.join(remote, "mods"), "old.jar")).toBe("original");
  });

  it("requires a real staging root even for an empty mods upload", async () => {
    fs.unlinkSync(path.join(root, "staging", "new.jar"));
    const create = fake.createDirectory.getMockImplementation()!;
    const list = fake.listDirectory.getMockImplementation()!;
    fake.createDirectory.mockImplementation(async name => name.startsWith("mods.staged-") ? {} : create(name));
    fake.listDirectory.mockImplementation(async name => name.startsWith("mods.staged-") ? [] : list(name));
    const result = await new DeploymentPipeline({ ampClient: client, ledger }).run(opts());
    expect(result.success).toBe(false);
    expect(fake.renameDirectory).not.toHaveBeenCalled();
    expect(contents(path.join(remote, "mods"), "old.jar")).toBe("original");
  });

  it("refuses an ambiguous target before stopping the game", async () => {
    const list = fake.listDirectory.getMockImplementation()!;
    fake.listDirectory.mockImplementation(async name => {
      const entries = await list(name);
      return name ? entries : entries.concat(entries.filter(e => e.Filename === "mods"));
    });
    const result = await new DeploymentPipeline({ ampClient: client, ledger }).run(opts());
    expect(result.success).toBe(false);
    expect(fake.stopInstance).not.toHaveBeenCalled();
    expect(fake.renameDirectory).not.toHaveBeenCalled();
  });

  it("keeps recovery evidence and withholds restart if an empty original was never moved back", async () => {
    fs.unlinkSync(path.join(remote, "mods", "old.jar"));
    const rename = fake.renameDirectory.getMockImplementation()!;
    const list = fake.listDirectory.getMockImplementation()!;
    fake.renameDirectory.mockImplementation(async (from, name) => from.startsWith("mods.previous-") ? {} : rename(from, name));
    fake.listDirectory.mockImplementation(async name => name === "mods" && !fs.existsSync(path.join(remote, name)) ? [] : list(name));
    const result = await new DeploymentPipeline({ ampClient: client, ledger }).run({ ...opts(), simulateHealthFailure: true });
    expect(result).toMatchObject({ success: false, rolledBack: false });
    expect(result.steps.at(-1)?.message).toContain("RECOVERY FAILED");
    expect(fake.startInstance).toHaveBeenCalledTimes(1);
    expect(state).toBe("Stopped");
    expect(fs.readdirSync(remote).some(name => name.startsWith("mods.previous-"))).toBe(true);
    expect(fs.readdirSync(path.join(root, "state", "instance-locks"))).toHaveLength(1);
  });

  it("never displaces a working deployment for a changed rollback copy", async () => {
    const result = await new DeploymentPipeline({ ampClient: client, ledger }).run(opts());
    expect(result.success).toBe(true);
    const previous = fs.readdirSync(remote).find(name => name.startsWith("mods.previous-"))!;
    fs.writeFileSync(path.join(remote, previous, "old.jar"), "modified");
    fake.stopInstance.mockClear(); fake.renameDirectory.mockClear();
    await expect(new RemoteDeployment({ ampClient: client, ledger }).recover(result.deploymentId)).rejects.toThrow(/recovery verification/i);
    expect(fake.stopInstance).not.toHaveBeenCalled();
    expect(fake.renameDirectory).not.toHaveBeenCalled();
    expect(contents(path.join(remote, "mods"), "new.jar")).toBe("updated");
  });
  it("failed remote upload cannot replace originals", async () => {
    fake.writeFileChunk.mockRejectedValue(new Error("upload denied"));
    const result = await new DeploymentPipeline({ ampClient: client, ledger }).run(opts());
    expect(result.success).toBe(false); expect(result.rolledBack).toBe(false);
    expect(contents(path.join(remote, "mods"), "old.jar")).toBe("original"); expect(fake.renameDirectory).not.toHaveBeenCalled(); expect(state).toBe("Ready");
  });
  it("reconciles a stop that succeeded before its response was lost", async () => {
    fake.stopInstance.mockImplementation(async () => { state = "Stopped"; throw new Error("response lost"); });
    const result = await new DeploymentPipeline({ ampClient: client, ledger }).run(opts());
    expect(result.success).toBe(false); expect(state).toBe("Ready");
    expect(fake.createDirectory).not.toHaveBeenCalled(); expect(contents(path.join(remote, "mods"), "old.jar")).toBe("original");
  });
  it("does not persist extra profile credentials or raw RCON passwords", async () => {
    const unsafeProfile = { ...profile, credentials: { password: "sensitive-legacy" }, healthProbe: { host: "unused.invalid", port: 12345, protocol: "tcp" as const, rconPassword: "sensitive-rcon" } };
    const result = await new DeploymentPipeline({ ampClient: client, ledger }).run({ ...opts(), profile: unsafeProfile, dryRun: true });
    expect(result.success).toBe(true);
    const history = fs.readFileSync(path.join(root, "ledger.json"), "utf8");
    expect(history).not.toContain("sensitive-legacy"); expect(history).not.toContain("sensitive-rcon");
  });
  it.each([false, true])("recovers interrupted remote renames, including ambiguous responses (applied=%s)", async applied => {
    const rename = fake.renameDirectory.getMockImplementation()!; let first = true;
    fake.renameDirectory.mockImplementation(async (from, name) => {
      if (first && ((applied && from === "mods") || (!applied && from.includes(".staged-")))) { first = false; if (applied) await rename(from, name); throw new Error("connection lost during rename"); }
      return rename(from, name);
    });
    const result = await new DeploymentPipeline({ ampClient: client, ledger }).run(opts());
    expect(result.success).toBe(false); expect(result.rolledBack, JSON.stringify(result.steps)).toBe(true);
    expect(contents(path.join(remote, "mods"), "old.jar")).toBe("original"); expect(state).toBe("Ready");
  });
  it("readiness failure restores remote mods and original world", async () => {
    fake.startInstance.mockImplementation(async () => { state = "Ready"; if (fs.existsSync(path.join(remote, "mods", "new.jar"))) fs.writeFileSync(path.join(remote, "world", "save.dat"), "changed"); return {}; });
    const result = await new DeploymentPipeline({ ampClient: client, ledger }).run({ ...opts(), simulateHealthFailure: true });
    expect(result.rolledBack, JSON.stringify(result.steps)).toBe(true);
    expect(contents(path.join(remote, "world"), "save.dat")).toBe("world"); expect(contents(path.join(remote, "mods"), "old.jar")).toBe("original");
  });
  it("retains recovery evidence and supports explicit recovery with a restarted ledger", async () => {
    const rename = fake.renameDirectory.getMockImplementation()!;
    fake.renameDirectory.mockImplementation(async (from, name) => { if (from.includes(".previous-")) throw new Error("restore denied"); return rename(from, name); });
    const result = await new DeploymentPipeline({ ampClient: client, ledger }).run({ ...opts(), simulateHealthFailure: true });
    expect(result.rolledBack).toBe(false); expect(result.steps.at(-1)?.message).toContain("RECOVERY FAILED");
    const lockDir = path.join(root, "state", "instance-locks"); expect(fs.readdirSync(lockDir).length).toBe(1);
    // Test operator explicitly resolves this fixture's abandoned locks before recovery.
    for (const lock of fs.readdirSync(lockDir)) fs.unlinkSync(path.join(lockDir, lock));
    fs.unlinkSync(`${profile.paths.localStagingMods}.amp-operation.lock`);
    fake.renameDirectory.mockImplementation(rename);
    const recovered = await new RemoteDeployment({ ampClient: client, ledger: new ActionLedger(path.join(root, "ledger.json")) }).recover(result.deploymentId);
    expect(recovered.success).toBe(true); expect(contents(path.join(remote, "mods"), "old.jar")).toBe("original");
  });
  function runtimeProfile() {
    profile.transport = "local"; profile.paths.remoteMods = path.join(remote, "mods"); profile.paths.remoteSavePath = path.join(remote, "world"); profile.healthProbe = { host: "unused.invalid", port: 12345, protocol: "tcp" };
    fs.writeFileSync(path.join(root, "staging", "bad.jar"), "bad");
    const healthProbe = { probe: vi.fn(async () => ({ online: true })) } as unknown as NonNullable<ConstructorParameters<typeof DeploymentPipeline>[0]>["healthProbe"];
    return new AmpRuntimeBisector({ ampClient: client, ledger, healthProbe });
  }
  it("runtime bisection reproduces matching crashes and restores both targets and lifecycle", async () => {
    const tester = runtimeProfile(); let trial = 0;
    fake.startInstance.mockImplementation(async () => { trial++; state = fs.existsSync(path.join(remote, "mods", "bad.jar")) ? "Stopped" : "Ready"; return {}; });
    fake.getConsoleUpdates.mockImplementation(async () => ({ entries: state === "Stopped" && trial > 0 ? [{ timestamp: String(trial), contents: "EXPECTED_CRASH", source: "test", type: "Error" }] : [] }));
    const result = await tester.run({ profile, modsDir: profile.paths.localStagingMods!, crashSignature: "EXPECTED_CRASH", startupTimeoutMs: 50, observationMs: 0, pollIntervalMs: 1 });
    expect(result.culpritFiles).toEqual(["bad.jar"]); expect(result.evidence).toBe("runtime");
    expect(contents(path.join(remote, "mods"), "old.jar")).toBe("original"); expect(contents(path.join(remote, "world"), "save.dat")).toBe("world"); expect(state).toBe("Ready");
    expect(fs.existsSync(path.join(root, "staging", "bad.jar"))).toBe(true);
  });
  it("runtime failures without matching evidence stay inconclusive and recover", async () => {
    const tester = runtimeProfile();
    fake.startInstance.mockImplementation(async () => { state = fs.existsSync(path.join(remote, "mods", "bad.jar")) ? "Stopped" : "Ready"; return {}; });
    await expect(tester.run({ profile, modsDir: profile.paths.localStagingMods!, crashSignature: "EXPECTED_CRASH", startupTimeoutMs: 50, observationMs: 0, pollIntervalMs: 1 })).rejects.toThrow(/inconclusive/);
    expect(contents(path.join(remote, "mods"), "old.jar")).toBe("original"); expect(state).toBe("Ready");
    expect(ledger.getHistory({ type: "test" }).at(-1)?.status).toBe("failure");
  });
  it("runtime mode rejects production profiles before stop", async () => {
    const tester = runtimeProfile(); profile.purpose = "production";
    await expect(tester.run({ profile, modsDir: profile.paths.localStagingMods!, crashSignature: "crash" })).rejects.toThrow(/staging/);
    expect(fake.stopInstance).not.toHaveBeenCalled();
  });
});
