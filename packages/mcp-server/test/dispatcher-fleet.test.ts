import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AmpMcpDispatcher } from "../src/index.js";
import { fakeAmp, localProfile, writeProfiles } from "./review-helpers.js";

describe("AMP fleet requests", () => {
  let root: string, profiles: string;
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "amp-fleet-"));
    profiles = path.join(root, "profiles.json");
    vi.stubEnv("AMP_STATE_DIR", root);
    vi.stubEnv("AMP_PROFILES_PATH", profiles);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("selects a manager by ID before name and passes the actual ID to the status endpoint", async () => {
    const metrics = { activeUsers: { rawValue: 3 } };
    const listInstances = async () => [
      { instanceId: "id-1", instanceName: "id-2", module: "Minecraft", targetId: "east", running: false },
      { instanceId: "id-2", instanceName: "two", module: "Minecraft", targetId: "east", running: true, metrics, ip: "0.0.0.0", port: 25565 },
      { instanceId: "id-3", instanceName: "three", module: "Minecraft", targetId: "west", running: true },
    ];
    const getStatus = vi.fn(async (id: string) => id === "id-2" ? { appState: "Ready", running: true } :
      { appState: "Ready", running: true, metrics: { activeUsers: { rawValue: 1 } } });
    const dispatcher = new AmpMcpDispatcher({ ampClient: fakeAmp([], undefined, { listInstances, getStatus }) });
    const fleet = await dispatcher.callTool("amp_list_instances", { targetId: "east", runningOnly: true });
    expect(fleet.data).toMatchObject({ totalCount: 1, instances: [{ instanceId: "id-2" }] });
    for (const instanceId of ["id-2", " two "]) {
      const status = await dispatcher.callTool("amp_instance_status", { instanceId });
      expect(getStatus).toHaveBeenLastCalledWith("id-2");
      expect(status.data).toMatchObject({ instanceId: "id-2", metrics });
      expect(status.nextSuggestedActions?.[0].suggestedArgs).toEqual({ host: "127.0.0.1", port: 25565 });
    }
    const unknown = await dispatcher.callTool("amp_instance_status", { instanceId: "standalone" });
    expect(unknown.data).toMatchObject({ instance: null, metrics: { activeUsers: { rawValue: 1 } } });
    expect(unknown.nextSuggestedActions?.map(action => action.tool)).toEqual(["amp_console_exec"]);
  });

  it("passes every lifecycle verb to one client method under the same normalized instance ID", async () => {
    const calls: string[] = [];
    const methods = { start: "startInstance", stop: "stopInstance", restart: "restartInstance", update: "updateApplication", kill: "killInstance" };
    const extra = Object.fromEntries(Object.values(methods).map(name => [name, async (id: string) => { calls.push(name + "/" + id); return {}; }]));
    const dispatcher = new AmpMcpDispatcher({ ampClient: fakeAmp(calls, undefined, extra) });
    for (const [action, method] of Object.entries(methods)) {
      const args = { instanceId: "  fixture  ", action, gameFamily: "minecraft" };
      const result = await dispatcher.callTool("amp_control_instance", args);
      expect(result.ok, result.summary).toBe(true);
      expect(result.data).toMatchObject({ instanceId: "fixture", gameFamily: "minecraft", action });
      expect(args.instanceId).toBe("  fixture  ");
      expect(calls.splice(0)).toEqual([method + "/fixture"]);
    }
    expect(dispatcher.actionLedger.getHistory({ type: "instance_control", instanceId: "fixture" })).toHaveLength(5);
  });

  it("uses the matching profile for an embedded client without an API URL accessor", async () => {
    const bound = localProfile(root, "bound", "fixture");
    writeProfiles(profiles, [localProfile(root, "other").profile, bound.profile]);
    const calls: string[] = [];
    const dispatcher = new AmpMcpDispatcher({ ampClient: fakeAmp(calls, undefined, { getApiUrl: undefined }) });
    const result = await dispatcher.callTool("amp_control_instance", { instanceId: "fixture", action: "stop" });
    expect(result.ok, result.summary).toBe(true);
    expect(calls).toEqual(["stopInstance(fixture)"]);
  });

  it("keeps demo provisioning and state changes observable and rejects an unknown manager", async () => {
    const dispatcher = new AmpMcpDispatcher({ demoMode: true, mockInstances: [] });
    const control = (instanceId: string, action: string) => dispatcher.callTool("amp_control_instance", { instanceId, action });
    const status = (instanceId: string) => dispatcher.callTool("amp_instance_status", { instanceId });
    expect((await control("missing", "stop")).ok).toBe(false);
    expect((await status("missing")).ok).toBe(false);
    const first = { instanceName: "alpha", module: "Minecraft", friendlyName: "Alpha", portNumber: 25566 };
    expect((await dispatcher.callTool("amp_create_instance", first)).ok).toBe(true);
    expect((await status("alpha")).data).toMatchObject({ running: false, appState: "Stopped" });
    const second = { ...first, instanceName: "beta", targetAdsInstance: "other", startOnBoot: true, ipBinding: "192.0.2.10" };
    expect((await dispatcher.callTool("amp_create_instance", second)).ok).toBe(true);
    expect((await status("beta")).data).toMatchObject({ running: true, instance: { targetId: "other", ip: "192.0.2.10" } });
    for (const [verb, appState] of [["start", "Ready"], ["update", "Updating"], ["restart", "Ready"], ["kill", "Stopped"]]) {
      expect((await control("alpha", verb)).ok).toBe(true);
      expect((await status("alpha")).data).toMatchObject({ appState, running: appState === "Ready" });
    }
  });

  it("limits demo output and reports only changes to a known schedule", async () => {
    const dispatcher = new AmpMcpDispatcher({ demoMode: true });
    const instanceId = "mc-forge-01";
    const triggerId = "sched-backup-" + instanceId;
    const run = (args: Record<string, unknown>) => dispatcher.callTool("amp_console_exec", { instanceId, ...args });
    expect((await run({ instanceId: "none" })).data).toMatchObject({ entries: [] });
    expect((await run({ command: "list", readUpdates: false })).data).toMatchObject({ entries: [] });
    expect((await run({ limit: 1 })).data).toMatchObject({ entries: [{ contents: "> list" }] });
    const schedule = (args: Record<string, unknown>) => dispatcher.callTool("amp_manage_schedules", { instanceId, ...args });
    expect((await schedule({ instanceId: "none" })).data).toMatchObject({ triggers: [] });
    expect((await schedule({ action: "enable" })).summary).toContain("triggerId is required");
    expect((await schedule({ action: "enable", triggerId: "missing" })).ok).toBe(false);
    expect((await schedule({ action: "disable", triggerId })).data).toMatchObject({ triggers: [{ id: triggerId, enabled: false }] });
    expect((await schedule({ action: "enable", triggerId })).data).toMatchObject({ triggers: [{ id: triggerId, enabled: true }] });
  });

  it("checks the managed path after normalization and refuses whitespace before creating operation records", async () => {
    const local = localProfile(root, "local", "owned");
    writeProfiles(profiles, [local.profile]);
    const dispatcher = new AmpMcpDispatcher({ ampClient: fakeAmp([]) });
    const response = await dispatcher.callTool("patch_config", { filePath: " " + local.config + " ", updates: { motd: "changed" }, instanceId: "other" });
    expect(response.summary).toContain("contradicts profile");
    expect((await dispatcher.callTool("backup_save", { sourcePath: local.save, instanceId: " " })).ok).toBe(false);
    expect((await dispatcher.callTool("sync_files", { sourceDir: local.staging, targetDir: " " })).ok).toBe(false);
    expect((await dispatcher.callTool("amp_control_instance", { instanceId: " ", action: "restart" })).ok).toBe(false);
    expect(dispatcher.actionLedger.getHistory()).toEqual([]);
    expect(fs.readFileSync(local.config, "utf8")).toContain("Original");
  });
});
