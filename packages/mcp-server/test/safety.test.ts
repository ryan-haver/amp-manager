import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createAmpMcpServer } from "../src/index.js";
import { AmpApiError, AmpClient } from "@amp-manager/amp-client";

describe("MCP production failure boundaries", () => {
  let root: string;
  beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), "amp-mcp-safety-")); vi.stubEnv("AMP_API_URL", ""); vi.stubEnv("AMP_STATE_DIR", root); });
  afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); fs.rmSync(root, { recursive: true, force: true }); });
  function server(client?: Partial<AmpClient>) {
    return createAmpMcpServer({ ampClient: client as AmpClient | undefined, profilesFilePath: path.join(root, "profiles.json") });
  }
  it("requires explicit demo mode and never invents fleet state after failure", async () => {
    expect((await server().callTool("amp_list_instances", {})).ok).toBe(false);
    const broken = server({ listInstances: async () => { throw new Error("offline"); } });
    expect((await broken.callTool("amp_list_instances", {})).ok).toBe(false);
    const demo = createAmpMcpServer({ demoMode: true, profilesFilePath: path.join(root, "profiles.json") });
    expect((await demo.callTool("amp_list_instances", {})).warnings?.join(" ")).toContain("DEMO MODE");
  });
  it.each([
    ["amp_control_instance", { instanceId: "fake", action: "stop" }, "stopInstance"],
    ["amp_create_instance", { instanceName: "fake", friendlyName: "Fake", module: "Minecraft", portNumber: 25565 }, "createInstance"],
    ["amp_console_exec", { instanceId: "fake", command: "save-all" }, "sendConsoleMessage"],
    ["amp_manage_schedules", { instanceId: "fake", action: "enable", triggerId: "backup" }, "setTriggerEnabled"],
    ["stream_instance_logs", { instanceId: "fake" }, "getConsoleUpdates"],
  ])("propagates %s API errors", async (tool, args, method) => {
    const client = { [method as string]: async () => { throw new Error("API refused"); } };
    const result = await server(client).callTool(tool as string, args as Record<string, unknown>);
    expect(result.ok).toBe(false); expect(result.summary).toContain("API refused");
  });
  it("validates arguments before dispatch and does not leak password inputs", async () => {
    const stopInstance = vi.fn(); const mcp = server({ stopInstance });
    for (const args of [{ instanceId: "x", action: "typo" }, { instanceId: "x", action: "stop", dryRun: "false" }, { action: "stop" }]) {
      expect((await mcp.callTool("amp_control_instance", args)).ok).toBe(false);
    }
    expect(stopInstance).not.toHaveBeenCalled();
    const result = await mcp.callTool("amp_create_instance", { adminPassword: "do-not-echo" });
    expect(JSON.stringify(result)).not.toContain("do-not-echo");
  });
  it("does not fall back to local files when AMP transport is unavailable", async () => {
    const source = path.join(root, "source"); const target = path.join(root, "target"); fs.mkdirSync(source); fs.mkdirSync(target);
    fs.writeFileSync(path.join(source, "new"), "new"); fs.writeFileSync(path.join(target, "keep"), "keep");
    const result = await server().callTool("sync_files", { sourceDir: source, targetDir: target, instanceId: "fake", useAmpFileManager: true });
    expect(result.ok).toBe(false); expect(fs.readdirSync(target)).toEqual(["keep"]);
  });
  it("validates runtime bisection mode and requires a configured staging profile", async () => {
    const stopInstance = vi.fn(); const mcp = server({ stopInstance });
    const result = await mcp.callTool("bisect_crashing_mods", { modsDir: root, mode: "runtime", profileName: "missing", crashSignature: "Crash" });
    expect(result.ok).toBe(false); expect(result.summary).toContain("staging profileName");
    expect((await mcp.callTool("bisect_crashing_mods", { modsDir: root, mode: "typo" })).ok).toBe(false);
    expect(stopInstance).not.toHaveBeenCalled();
  });
  it("persists config rollback across default server restarts", async () => {
    const file = path.join(root, "server.properties"); fs.writeFileSync(file, "server-port=25565\n");
    const patched = await server().callTool("patch_config", { filePath: file, updates: { "server-port": 25566 } });
    expect(patched.ok).toBe(true);
    expect((await server().callTool("rollback_action", { actionId: patched.actionId })).ok).toBe(true);
    expect(fs.readFileSync(file, "utf8")).toBe("server-port=25565\n");
  });
  it("rejects invalid configuration without changing the file", async () => {
    const file = path.join(root, "server.properties"); const original = "server-port=25565\n"; fs.writeFileSync(file, original);
    const result = await server().callTool("patch_config", { filePath: file, updates: { "server-port": -1 } });
    expect(result.ok).toBe(false); expect(fs.readFileSync(file, "utf8")).toBe(original);
  });
  it("rejects overlapping sync through the public tool without deleting source files", async () => {
    const parent = path.join(root, "sync"); const source = path.join(parent, "source");
    fs.mkdirSync(source, { recursive: true }); fs.writeFileSync(path.join(source, "keep.txt"), "precious");
    const result = await server().callTool("sync_files", { sourceDir: source, targetDir: parent });
    expect(result.ok).toBe(false); expect(result.summary).toMatch(/overlap|disjoint/i);
    expect(fs.readFileSync(path.join(source, "keep.txt"), "utf8")).toBe("precious");
  });
  it.each([
    ["properties", "online-mode=true\nmotd=Old\n", { motd: "Hello\nonline-mode=false" }],
    ["yaml", "server: [unterminated\n", { port: 1 }],
    ["toml", "value = [unterminated\n", { port: 1 }],
  ])("refuses unsafe %s patches through the public tool before writing", async (format, original, updates) => {
    const file = path.join(root, `server.${format}`); fs.writeFileSync(file, original as string);
    const result = await server().callTool("patch_config", { filePath: file, format, updates, gameFamily: "generic-amp" });
    expect(result.ok).toBe(false); expect(fs.readFileSync(file, "utf8")).toBe(original);
  });
  it("bisection dry run leaves prior disabled files intact", async () => {
    const mods = path.join(root, "mods"); fs.mkdirSync(mods); fs.mkdirSync(path.join(mods, ".bisect-disabled"));
    fs.writeFileSync(path.join(mods, "a.jar"), "healthy"); fs.writeFileSync(path.join(mods, ".bisect-disabled", "prior.jar"), "keep");
    const result = await server().callTool("bisect_crashing_mods", { modsDir: mods, dryRun: true });
    expect(result.ok).toBe(true); expect(fs.readFileSync(path.join(mods, ".bisect-disabled", "prior.jar"), "utf8")).toBe("keep");
  });
  it("withholds raw AMP provider diagnostics from legacy MCP tool failures and sync errors", async () => {
    const canary = "secret-provider-diagnostic-canary";
    const ampClient = new AmpClient({
      baseUrl: "http://127.0.0.1:8080",
      sessionId: "fixture-session",
      fetchImpl: (async () => ({
        ok: true,
        status: 200,
        statusText: "OK",
        text: async () => JSON.stringify({ Status: false, Reason: `Reflected secret ${canary}` }),
      })) as unknown as typeof fetch,
    });
    const mcp = createAmpMcpServer({ ampClient, profilesFilePath: path.join(root, "profiles.json") });
    for (const [tool, args] of [
      ["amp_list_instances", {}],
      ["amp_control_instance", { instanceId: "inst-1", action: "stop" }],
    ] as const) {
      const res = await mcp.callTool(tool, args as Record<string, unknown>);
      expect(res.ok).toBe(false);
      expect(JSON.stringify(res)).not.toContain(canary);
      expect(res.summary).toContain("AMP request failed");
    }
    // Verify DeltaSyncEngine / sync_files also withholds AmpApiError provider text
    const source = path.join(root, "src-sync");
    fs.mkdirSync(source);
    fs.writeFileSync(path.join(source, "mod.jar"), "bytes");
    const syncClient = {
      listDirectory: async () => [],
      writeFileChunk: async () => { throw new AmpApiError(`AMP operation failed on FileManagerPlugin/WriteFileChunk: ${canary}`, "FileManagerPlugin/WriteFileChunk", 200); },
    };
    const syncRes = await server(syncClient).callTool("sync_files", {
      sourceDir: source, targetDir: "mods", instanceId: "inst-1", useAmpFileManager: true,
    });
    expect(syncRes.ok).toBe(false);
    expect(JSON.stringify(syncRes)).not.toContain(canary);
    expect(JSON.stringify(syncRes)).toContain("AMP request failed (HTTP 200) on FileManagerPlugin/WriteFileChunk");
  });

  it("preserves safe local amp_create_instance GUID guidance and creationFailure codes while withholding raw provider text", async () => {
    const canary = "PROVIDER_CREATE_CANARY_8821";
    const t1 = "11111111-1111-4111-8111-111111111111";
    const t2 = "22222222-2222-4222-8222-222222222222";
    const multiTargetClient = new AmpClient({
      baseUrl: "http://amp.local:8080",
      sessionId: "pre",
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        text: async () => JSON.stringify([
          { InstanceID: t1, AvailableInstances: [] },
          { InstanceID: t2, AvailableInstances: [] },
        ]),
      }) as unknown as Response,
    });
    const guidance = await server(multiTargetClient).callTool("amp_create_instance", {
      instanceName: "mc-test", friendlyName: "MC Test", module: "Minecraft", portNumber: 25565,
    });
    expect(guidance.ok).toBe(false);
    expect(guidance.summary).toContain("Pass targetAdsInstance as the target ADS instance GUID");
    expect(guidance.summary).toContain(t1);
    expect(guidance.summary).toContain(t2);

    const refusedClient = new AmpClient({
      baseUrl: "http://amp.local:8080",
      sessionId: "pre",
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ Status: false, Reason: `Port number already in use (${canary})` }),
      }) as unknown as Response,
    });
    const refused = await server(refusedClient).callTool("amp_create_instance", {
      instanceName: "mc-test", friendlyName: "MC Test", module: "Minecraft", portNumber: 25565, targetAdsInstance: t1,
    });
    expect(refused.ok).toBe(false);
    expect(JSON.stringify(refused)).not.toContain(canary);
    expect(refused.summary).toContain("(creation-port)");
  });

  it("withholds AMP provider diagnostics when bisect_crashing_mods runtime recovery fails", async () => {
    const canary = "BISECT_RECOVERY_CANARY_4409";
    const mods = path.join(root, "mods");
    const save = path.join(root, "world");
    const staging = path.join(root, "staging");
    const backups = path.join(root, "backups");
    for (const dir of [mods, save, staging, backups]) fs.mkdirSync(dir);
    fs.writeFileSync(path.join(mods, "orig.jar"), "orig");
    fs.writeFileSync(path.join(save, "level.dat"), "save");
    fs.writeFileSync(path.join(staging, "cand.jar"), "cand");
    const profilesPath = path.join(root, "profiles.json");
    fs.writeFileSync(profilesPath, JSON.stringify({
      version: "4.0.0",
      profiles: {
        stage: {
          profileName: "stage",
          displayName: "Stage",
          enabled: true,
          transport: "local",
          purpose: "staging",
          amp: { apiUrl: "http://amp.local:8080", instanceId: "inst-1" },
          gameFamily: "generic-amp",
          paths: { localStagingMods: staging, remoteMods: mods, remoteSavePath: save, localBackupDir: backups },
          healthProbe: { host: "127.0.0.1", port: 25565 },
        },
      },
    }));
    let state = "Ready";
    let startCalls = 0;
    const bisectClient = {
      getApiUrl: () => "http://amp.local:8080",
      getStatus: async () => ({ appState: state }),
      stopInstance: async () => { state = "Stopped"; return { Status: true }; },
      startInstance: async () => {
        startCalls++;
        if (startCalls === 1) { state = "Ready"; return { Status: true }; }
        throw new AmpApiError(`AMP operation failed on Core/Start: ${canary}`, "Core/Start", 500);
      },
      getConsoleUpdates: async () => ({ entries: [{ contents: "CRASH_SIG" }] }),
    } as unknown as AmpClient;
    const mcp = createAmpMcpServer({ ampClient: bisectClient, profilesFilePath: profilesPath });
    const res = await mcp.callTool("bisect_crashing_mods", {
      mode: "runtime",
      profileName: "stage",
      modsDir: staging,
      crashSignature: "CRASH_SIG",
      maxIterations: 1,
      startupTimeoutMs: 2000,
      observationMs: 1000,
    });
    expect(res.ok).toBe(false);
    expect(JSON.stringify(res)).not.toContain(canary);
    expect(JSON.stringify(res)).toContain("AMP request failed (HTTP 500) on Core/Start");
  });
});
