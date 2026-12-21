import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ServerProfile } from "@amp-manager/types";
import { createAmpMcpServer, runProfileDiscovery } from "../src/index.js";
import { acquireOperationLock } from "@amp-manager/sync-engine";
import { FIXTURE_API_URL, fakeAmp, localProfile, mk, writeProfiles } from "./review-helpers.js";

const live = [
  { instanceId: "aaaaaaaa-0000-4000-8000-000000000001", targetId: "t1", instanceName: "Owned01", friendlyName: "Owned", module: "Minecraft", appState: "Ready", running: true, ip: "0.0.0.0", port: 25565, sftpPort: 2301 },
  { instanceId: "bbbbbbbb-0000-4000-8000-000000000002", targetId: "t1", instanceName: "Fresh01", friendlyName: "Fresh", module: "Minecraft", appState: "Stopped", running: false, ip: "0.0.0.0", port: 25566, sftpPort: 2302 },
];

describe("review #17.1: --discover uses live instances, saves, and fails clearly", () => {
  let root: string, profilesFile: string, calls: string[];
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "amp-mcp-discover-"));
    vi.stubEnv("AMP_STATE_DIR", mk(root, "state")); vi.stubEnv("AMP_API_URL", ""); vi.stubEnv("AMP_USERNAME", "");
    profilesFile = path.join(root, "profiles.json"); calls = [];
    // A stale local snapshot sits where the CLI would find it; it must never be used unless asked for.
    mk(root, "config"); fs.writeFileSync(path.join(root, "config", "AMP_Instances.json"), JSON.stringify({ AvailableInstances: [{ InstanceID: "stale-0001", InstanceName: "Stale01", FriendlyName: "Stale", Module: "Minecraft" }] }));
    vi.spyOn(process, "cwd").mockReturnValue(root);
  });
  afterEach(() => { vi.restoreAllMocks(); syncBuiltinESMExports(); vi.unstubAllEnvs(); fs.rmSync(root, { recursive: true, force: true }); });
  const stored = (): Record<string, ServerProfile> => JSON.parse(fs.readFileSync(profilesFile, "utf8")).profiles;
  const server = (extra: Record<string, unknown> = {}) => createAmpMcpServer({ ampClient: fakeAmp(calls, { appState: "Ready" }, extra), profilesFilePath: profilesFile });
  const cli = (...args: string[]) => promisify(execFile)(process.execPath, [fileURLToPath(new URL("../dist/index.js", import.meta.url)), ...args], {
    cwd: root, timeout: 10000, env: { ...process.env, AMP_PROFILES_PATH: profilesFile, AMP_API_URL: FIXTURE_API_URL },
  });

  it("never seeds a normal or demo server from a local instance snapshot implicitly", async () => {
    const read = vi.spyOn(fs, "readFileSync");
    syncBuiltinESMExports();
    const plain = createAmpMcpServer({ profilesFilePath: profilesFile });
    const demo = createAmpMcpServer({ profilesFilePath: profilesFile, demoMode: true });
    expect((await plain.callTool("amp_list_instances")).ok).toBe(false);
    const result = await demo.callTool("amp_list_instances");
    expect(result.ok).toBe(true);
    expect(JSON.stringify(result)).not.toContain("stale-0001");
    expect(read.mock.calls.some(([file]) => String(file).endsWith("AMP_Instances.json"))).toBe(false);
  });

  it.each([["--dryrun"], ["--dry-run", "--dry-run"], ["--health"], ["--instances-file=second.json"]])("refuses conflicting discovery options %# before saving", async (...flags) => {
    await expect(cli("--discover", "--instances-file", ...flags)).rejects.toMatchObject({ code: 1, stderr: expect.stringContaining("--discover") });
    expect(fs.existsSync(profilesFile)).toBe(false);
  });

  it("refuses an empty explicit file instead of falling back to another snapshot", async () => {
    await expect(cli("--discover", "--instances-file=")).rejects.toMatchObject({ code: 1 });
    await expect(runProfileDiscovery(server().dispatcher, { instancesFile: " " })).rejects.toThrow(/instances-file/);
    expect(fs.existsSync(profilesFile)).toBe(false);
  });

  it("previews the same explicit file that is then applied by the CLI", async () => {
    const explicit = path.join(root, "snapshot file.json");
    fs.writeFileSync(explicit, "\uFEFF" + JSON.stringify({ AvailableInstances: [{ InstanceID: "snap-0001", InstanceName: "Snap01", FriendlyName: "Snap", Module: "Minecraft" }] }));
    const preview = JSON.parse((await cli("--discover", "--dry-run", "--instances-file", explicit)).stdout);
    expect(preview).toMatchObject({ saved: false, planned: { create: ["snap01"], update: [] } });
    expect(fs.existsSync(profilesFile)).toBe(false);
    const saved = JSON.parse((await cli("--discover", "--instances-file=" + explicit)).stdout);
    expect(saved).toMatchObject({ saved: true, createdProfiles: ["snap01"] });
    expect(Object.keys(stored())).toEqual(["snap01"]);
  });

  it("retains the stored profiles and memory state when another writer holds the file", async () => {
    const owned = localProfile(root, "owned", live[0].instanceId);
    writeProfiles(profilesFile, [owned.profile]);
    const mcp = server({ listInstances: async () => live }), original = fs.readFileSync(profilesFile, "utf8");
    const preview = await runProfileDiscovery(mcp.dispatcher, { dryRun: true });
    expect(preview).toMatchObject({ planned: { create: ["fresh01"], update: ["owned"] } });
    const release = acquireOperationLock(profilesFile);
    try { await expect(runProfileDiscovery(mcp.dispatcher)).rejects.toThrow(/locked/); }
    finally { release(); }
    expect(fs.readFileSync(profilesFile, "utf8")).toBe(original);
    expect(mcp.dispatcher.profileManager.listProfiles().map(profile => profile.profileName)).toEqual(["owned"]);
  });

  it("refuses to replace a newer on-disk profile store during discovery", async () => {
    writeProfiles(profilesFile, [localProfile(root, "first").profile]);
    const mcp = server({ listInstances: async () => live });
    writeProfiles(profilesFile, [localProfile(root, "second").profile]);
    await expect(runProfileDiscovery(mcp.dispatcher)).rejects.toThrow(/changed/);
    expect(Object.keys(stored())).toEqual(["second"]);
  });

  it("discovers from the live controller, saves, and merges onto the configured profile", async () => {
    const owned = localProfile(root, "owned", live[0].instanceId);
    owned.profile.purpose = "production"; owned.profile.healthProbe = { host: "play.invalid", port: 25565, protocol: "tcp" };
    writeProfiles(profilesFile, [owned.profile]);
    const report = await runProfileDiscovery(server({ listInstances: async () => { calls.push("listInstances"); return live; } }).dispatcher);
    expect(report).toMatchObject({ ok: true, dryRun: false, source: "live", saved: true, discoveredInstancesCount: 2, createdProfiles: ["fresh01"], updatedProfiles: ["owned"], totalProfilesCount: 2 });
    expect(calls).toContain("listInstances");
    // Written to disk, not just held in memory.
    expect(Object.keys(stored()).sort()).toEqual(["fresh01", "owned"]);
    expect(stored().owned).toMatchObject({ transport: "local", purpose: "production", enabled: true, paths: owned.profile.paths, healthProbe: owned.profile.healthProbe });
    expect(stored().fresh01).toMatchObject({ enabled: false, paths: {}, amp: { apiUrl: FIXTURE_API_URL, instanceId: live[1].instanceId } });
    expect(stored().fresh01.transport).toBeUndefined();
    expect(JSON.stringify(stored())).not.toContain("stale-0001");
  });

  it("reports a failed live listing as an error instead of crashing or falling back to the local file", async () => {
    const broken = server({ listInstances: async () => { throw new Error("401 Unauthorized"); } });
    await expect(runProfileDiscovery(broken.dispatcher)).rejects.toThrow(/Live instance discovery failed: .*401 Unauthorized.*--instances-file/s);
    const unconfigured = createAmpMcpServer({ profilesFilePath: profilesFile });
    const failure = await runProfileDiscovery(unconfigured.dispatcher).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(Error); expect(failure).not.toBeInstanceOf(TypeError);
    expect((failure as Error).message).toMatch(/Live instance discovery failed: .*AMP is not configured/);
    expect(fs.existsSync(profilesFile)).toBe(false);
  });

  it("uses the local instances file only when asked, and still fails closed without an API URL", async () => {
    const mcp = server({ listInstances: async () => { calls.push("listInstances"); return live; } });
    await expect(runProfileDiscovery(mcp.dispatcher, { instancesFile: true })).rejects.toThrow(/no AMP API URL is known/);
    expect(fs.existsSync(profilesFile)).toBe(false);

    vi.stubEnv("AMP_API_URL", "https://controller.invalid");
    const report = await runProfileDiscovery(mcp.dispatcher, { instancesFile: true });
    expect(report).toMatchObject({ source: "instances-file", saved: true, createdProfiles: ["stale01"] });
    expect(stored().stale01).toMatchObject({ enabled: false, amp: { apiUrl: "https://controller.invalid", instanceId: "stale-0001" } });
    expect(calls).not.toContain("listInstances");

    const explicit = path.join(root, "snapshot.json");
    fs.writeFileSync(explicit, JSON.stringify({ AvailableInstances: [{ InstanceID: "snap-0001", InstanceName: "Snap01", FriendlyName: "Snap", Module: "Minecraft" }] }));
    expect((await runProfileDiscovery(mcp.dispatcher, { instancesFile: explicit })).createdProfiles).toEqual(["snap01"]);
    // A named file that is missing or unreadable is an error, never a silent switch to another file.
    await expect(runProfileDiscovery(mcp.dispatcher, { instancesFile: path.join(root, "missing.json") })).rejects.toThrow(/no AMP instances could be read from/);
    fs.writeFileSync(explicit, "{ not json");
    await expect(runProfileDiscovery(mcp.dispatcher, { instancesFile: explicit })).rejects.toThrow(/no AMP instances could be read from/);
  });

  it("changes nothing on a dry run", async () => {
    const report = await runProfileDiscovery(server({ listInstances: async () => live }).dispatcher, { dryRun: true });
    expect(report).toMatchObject({ ok: true, dryRun: true, saved: false, discoveredInstancesCount: 2, createdProfiles: [], totalProfilesCount: 0, planned: { create: ["owned01", "fresh01"], update: [] } });
    expect(fs.existsSync(profilesFile)).toBe(false);
  });
});
