import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AmpMcpDispatcher, loadDiscoveredAmpInstancesFromDisk } from "../src/index.js";
import { buildWorkflowPromptMessages, MCP_PROMPT_DEFINITIONS } from "../src/schemas.js";
import { orchestratorMod } from "../src/workspace-loader.js";
import { fakeAmp, localProfile, writeProfiles, type FixtureProfile } from "./review-helpers.js";

describe("stored exports and workflow prompts", () => {
  it("preserves target identities across both export layouts and ignores malformed entries", () => {
    const file = path.join(process.env.AMP_STATE_DIR!, "targets.json");
    const read = (data: unknown) => {
      fs.writeFileSync(file, "\uFEFF" + JSON.stringify(data));
      return loadDiscoveredAmpInstancesFromDisk(file, true).map(item => [item.instanceId, item.targetId]);
    };
    const items = [null, "", 1, [], {}, { InstanceID: "one" }, { InstanceId: "two", TargetID: "explicit" }];
    expect(read({ InstanceId: "primary", AvailableInstances: items })).toEqual([["one", "primary"], ["two", "explicit"]]);
    expect(read({ result: [
      null, "other", {}, { InstanceID: "first", AvailableInstances: items },
      { InstanceId: "second", AvailableInstances: [{ id: "three" }] },
      { InstanceId: 42, AvailableInstances: [{ id: "four" }] },
    ] })).toEqual([["one", "first"], ["two", "explicit"], ["three", "second"], ["four", "local"]]);
    expect(read({ result: [] })).toEqual([]);
    expect(read({ unrecognized: true })).toEqual([]);
  });

  it("renders concrete workflow steps without placeholders and reports prompt registration errors", () => {
    const prompt = (name: string, args: Record<string, string>) => buildWorkflowPromptMessages(name, args).messages[0].content.text;
    expect(prompt("triage-crash", { gameFamily: "minecraft" })).toContain("(gameFamily: minecraft)");
    const triage = prompt("triage-crash", { instanceId: "inst", logPath: "latest.log", modsDir: "mods", gameFamily: "minecraft" });
    expect(triage).toContain('instanceId="inst"');
    expect(triage).not.toContain("First establish");
    const upgrade = prompt("safe-mod-upgrade", { profileName: "demo", targetVersion: "1.20.5", modsDir: "staging" });
    expect(upgrade).toContain('targetVersions=["1.20.5"]');
    const clone = prompt("clone-staging-to-prod", { stagingModsDir: "source", remoteModsDir: "target" });
    expect(clone).toContain('sourceDir="source", targetDir="target", dryRun=true');
    expect(prompt("tune-server-performance", { configPath: "server.ini" })).toContain('filePath="server.ini"');
    expect(() => buildWorkflowPromptMessages("unknown")).toThrow(/Available prompts: triage-crash/);
    const unused = { name: "unimplemented", description: "fixture", arguments: [] };
    MCP_PROMPT_DEFINITIONS.push(unused);
    try { expect(() => buildWorkflowPromptMessages(unused.name)).toThrow("Unknown MCP prompt"); }
    finally { MCP_PROMPT_DEFINITIONS.pop(); }
  });
});

describe("dispatcher recovery plans", () => {
  let root: string, file: string, profiles: string, calls: string[], fixture: FixtureProfile;
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "amp-dispatch-history-"));
    vi.stubEnv("AMP_STATE_DIR", root);
    file = path.join(root, "history.json");
    calls = [];
    fixture = localProfile(root, "demo", "unit-1");
    profiles = path.join(root, "profiles.json");
    writeProfiles(profiles, [fixture.profile]);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const dispatcher = (connected = true) => new AmpMcpDispatcher({
    profilesFilePath: profiles, historyFilePath: file, ampClient: connected ? fakeAmp(calls) : undefined,
  });
  const seed = (entries: Record<string, Record<string, unknown>>) => {
    fs.writeFileSync(file, JSON.stringify(Object.entries(entries).map(([actionId, entry]) => ({
      timestamp: new Date().toISOString(), type: "deploy", description: "fixture", status: "success", actionId, ...entry,
    }))));
  };
  const preview = (client: AmpMcpDispatcher, actionId: string) => client.callTool("rollback_action", { actionId, dryRun: true });

  it("selects a configured endpoint without sending a request and handles unknown resource URIs", async () => {
    vi.stubEnv("AMP_API_URL", "https://fixture.invalid/");
    vi.stubEnv("AMP_USERNAME", "fixture");
    expect(dispatcher(false).ampClient?.getApiUrl()).toBe("https://fixture.invalid");
    vi.stubEnv("AMP_SERVICE_LOGIN_TOKEN", "00000000-0000-0000-0000-000000000000");
    expect(dispatcher(false).ampClient?.getApiUrl()).toBe("https://fixture.invalid");
    const selected = new AmpMcpDispatcher({ ampConfig: { baseUrl: "https://explicit.invalid" } });
    expect(selected.ampClient?.getApiUrl()).toBe("https://explicit.invalid");
    await expect(selected.readResource("amp://unknown")).rejects.toThrow("Supported URIs");
  });

  it("reports argument and adapter failures without recording a mutation", async () => {
    const unsafe: Record<string, unknown> = {};
    unsafe.child = unsafe;
    const client = dispatcher();
    expect((await client.callTool("amp_api_call", { operation: "Core/GetStatus", parameters: unsafe })).summary).toContain("Unsafe AMP tool");
    expect((await client.callTool("unknown", unsafe)).summary).toContain("cyclic");
    vi.spyOn(client.ampClient!, "listInstances").mockRejectedValueOnce("fixture unavailable");
    expect((await client.callTool("amp_list_instances")).summary).toContain("fixture unavailable");
    expect((await client.callTool("rollback_action", { actionId: " " })).summary).toContain("actionId is required");
    expect(client.actionLedger.getHistory()).toEqual([]);
  });

  it("preserves a completed deployment's recorded rollback scope and uses every history filter", async () => {
    const pending = (restoreSave: boolean) => ({
      instanceId: "unit-1", status: "pending", gameFamily: "generic-amp",
      details: {
        profile: fixture.profile, kind: "local_deployment", wasRunning: true, rollback: { completed: true, resume: true, restoreSave },
        recovery: [{ role: "mods", mutated: false }, { role: "save", mutated: true }],
      },
    });
    seed({ mods: pending(false), both: pending(true), other: { status: "success" } });
    const client = dispatcher();
    const mods = await preview(client, "  mods  ");
    expect(mods.ok).toBe(true);
    expect(mods.summary).toContain("mods-only restore");
    const both = await preview(client, "both");
    expect(both.ok).toBe(true);
    expect(both.summary).toContain("both mods and the save/world");
    const history = await client.callTool("get_history", { status: "pending", type: "deploy", instanceId: "unit-1", gameFamily: "generic-amp" });
    expect(history.data).toMatchObject({ totalMatched: 2 });
    expect(history.nextSuggestedActions?.[0].suggestedArgs?.actionId).toBe("both");
    expect(calls).toEqual([]);
  });

  it("routes acceptance and AMP retries through the selected profile with no direct ledger restore", async () => {
    const details = { kind: "acceptance", captureComplete: true, touched: true, initial: "Stopped", recovery: [{}, {}, {}], profile: fixture.profile };
    seed({
      acceptance: { type: "test", status: "pending", details },
      incomplete: { type: "test", status: "pending", details: { ...details, recovery: [] } },
      unfinished: { type: "test", status: "failure", details },
      remote: { details: { transport: "amp", recovery: [{ target: "mods", swapIntent: true }] } },
      empty: { details: { transport: "amp" } },
      noSwaps: { status: "pending", details: { transport: "amp", recovery: [{}] } },
    });
    const client = dispatcher(), local = dispatcher(false);
    for (const id of ["acceptance", "remote"]) expect((await preview(local, id)).summary).toContain("AMP client required");
    for (const id of ["incomplete", "unfinished", "empty"]) expect((await preview(client, id)).ok).toBe(false);
    expect((await preview(client, "remote")).summary).toContain("(mods)");
    expect((await preview(client, "noSwaps")).summary).toContain("none recorded");
    const acceptance = vi.spyOn(orchestratorMod.AcceptanceRunner.prototype, "recover").mockResolvedValueOnce(undefined);
    const remote = vi.spyOn(orchestratorMod.RemoteDeployment.prototype, "recover").mockResolvedValueOnce({
      success: true, actionId: "remote", message: "restored", restoredTargets: ["mods"], saveRestored: false,
    });
    expect((await preview(client, "acceptance")).ok).toBe(true);
    expect(acceptance).not.toHaveBeenCalled();
    for (const id of ["acceptance", "remote"]) expect((await client.callTool("rollback_action", { actionId: id })).ok).toBe(true);
    expect(acceptance).toHaveBeenCalledWith("acceptance", expect.objectContaining({ profileName: "demo" }));
    expect(remote).toHaveBeenCalledWith("remote", undefined);
    expect(calls).toEqual([]);
  });

  it("refuses incomplete, missing and legacy snapshots and omits their contents", async () => {
    vi.stubEnv("AMP_CREDENTIALS_SECRET", undefined);
    const targetPath = path.join(root, "outside"), backupPath = path.join(root, "missing");
    const row = (type: string, fields: Record<string, unknown> = {}) => ({ rollbackData: { type, ...fields } });
    seed({
      save: row("save_backup"), quarantine: row("conflict_quarantine"), config: row("config_snapshot"),
      absent: row("config_snapshot", { targetPath }),
      plaintext: row("config_snapshot", { targetPath, previousConfigContent: "private fixture" }),
      sync: row("sync_manifest"), missing: row("sync_manifest", { targetPath, backupPath }),
      future: row("future"), unplanned: { details: { kind: "local_deployment" } },
      local: row("sync_manifest", { targetPath, backupPath: fixture.config }),
      verify: row("save_backup", { targetPath, backupPath }),
    });
    const client = dispatcher();
    const reasons = {
      save: "requires both", quarantine: "move journal", config: "requires targetPath", absent: "No config snapshot",
      plaintext: "requires migration", sync: "requires both", missing: "does not exist", future: "Unsupported rollbackData", unplanned: "no changed target",
    };
    for (const [id, reason] of Object.entries(reasons)) {
      const result = await preview(client, id);
      expect(result.ok, id).toBe(false);
      expect(result.summary, id).toContain(reason);
      expect(JSON.stringify(result)).not.toContain("private fixture");
    }
    expect((await preview(client, "local")).ok).toBe(true);
    vi.spyOn(client.actionLedger, "verifySaveRollback").mockRejectedValueOnce("read error");
    expect((await preview(client, "verify")).summary).toContain("Unable to verify");
    expect(calls).toEqual([]);
  });

  it("closes abandoned requests only when no recovery evidence remains", () => {
    const pending = (details?: Record<string, unknown>) => ({ type: "test", status: "pending", details });
    const identity = { kind: "tool-request", hostname: os.hostname(), pid: 0 };
    seed({ unknown: pending(), closed: pending(identity), live: pending({ ...identity, pid: process.pid }) });
    const client = dispatcher();
    expect(client.listUnresolvedToolRequests()).toEqual([]);
    expect(client.actionLedger.getAction("closed")).toMatchObject({ status: "failure", details: { orphaned: true } });
    expect(client.actionLedger.getAction("live")?.status).toBe("pending");
    const directory = path.join(root, "recovery-artifacts");
    fs.mkdirSync(directory);
    fs.writeFileSync(path.join(directory, "notes.txt"), "ignore");
    fs.writeFileSync(path.join(directory, "pending.json"), "{");
    seed({ record: pending({ ...identity, operationOwner: "other" }), legacy: pending() });
    expect(client.listUnresolvedToolRequests()).toMatchObject([{ tool: "unknown", reason: "owns-recovery-artifacts" }]);
    fs.writeFileSync(path.join(directory, "pending.json"), JSON.stringify({ owner: "other", artifactPath: path.join(root, "missing") }));
    expect(client.listUnresolvedToolRequests()).toEqual([]);
    expect(client.actionLedger.getAction("record")?.status).toBe("failure");
  });
});
