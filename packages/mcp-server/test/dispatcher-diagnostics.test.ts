import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { GameFamilyId } from "@amp-manager/types";
import { AmpMcpDispatcher } from "../src/index.js";
import { fakeAmp, localProfile, mk, writeProfiles } from "./review-helpers.js";

describe("diagnostics and inventory reporting", () => {
  let root: string, dispatcher: AmpMcpDispatcher;
  const sample = "[12:00:02] [main/ERROR] [mixin]: Mixin failed to apply mixins.create.json:ContraptionMixin -> Target method not found";
  const call = (name: string, args: Record<string, unknown> = {}) => dispatcher.callTool(name, args);
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "amp-diagnostic-"));
    vi.stubEnv("AMP_STATE_DIR", root);
    vi.stubEnv("AMP_PROFILES_PATH", path.join(root, "profiles.json"));
    dispatcher = new AmpMcpDispatcher();
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("does not treat AMP virtual directories as local files during diagnosis", async () => {
    const { profile, save, mods } = localProfile(root, "fixture", "id");
    const log = path.join(root, "server.log");
    fs.writeFileSync(log, sample);
    profile.transport = "amp";
    profile.paths = { remoteLogsPath: log, remoteMods: mods, remoteSavePath: save };
    writeProfiles(process.env.AMP_PROFILES_PATH!, [profile]);
    dispatcher = new AmpMcpDispatcher();
    const empty = await call("diagnose_instance", { profileName: "fixture" });
    expect(empty.ok, empty.summary).toBe(true);
    expect(empty.data).toMatchObject({ logReport: null, conflictReport: null, saveValidation: null, healthy: null });
    const explicit = await call("diagnose_instance", { profileName: "fixture", logPath: log, modsDir: mods, savePath: save });
    expect(explicit.data).toMatchObject({ logReport: expect.any(Object), conflictReport: expect.any(Object), saveValidation: expect.any(Object) });
  });

  it.each([
    ["game.pak", "steam-ue"], ["addon.uplugin", "steam-ue"], ["PalWorldSettings.ini", "steam-ue"],
    ["plugin.dll", "bepinex"], ["bepinex/config.cfg", "bepinex"],
    ["mod.info", "source-zomboid"], ["plugin.smx", "source-zomboid"], ["module.sp", "source-zomboid"],
    ["script.cs", "source-zomboid"], ["mod-list.json", "generic-amp"], ["example.tmod", "generic-amp"],
    ["modinfo.json", "generic-amp"], ["addon.zip", "generic-amp"],
  ] as const)("uses directory evidence from %s", async (filename, family) => {
    const file = path.join(root, filename);
    const modsDir = mk(path.dirname(file));
    fs.writeFileSync(file, "sample");
    const inspect = vi.spyOn(dispatcher.adapterRegistry.getAdapter(family), "detectConflicts")
      .mockResolvedValue({ conflicts: [], mods: [] } as never);
    const result = await call("scan_mods_and_plugins", { modsDir });
    expect(result.data).toMatchObject({ gameFamily: family });
    expect(inspect).toHaveBeenCalledWith(modsDir);
  });

  it("uses save, log and instance evidence even when there is no usable mods directory", async () => {
    const missing = path.join(root, "missing");
    const world = mk(root, "world");
    fs.writeFileSync(path.join(world, "level.dat"), "sample");
    const save = await call("diagnose_instance", { savePath: world, modsDir: missing });
    expect(save.data).toMatchObject({ gameFamily: "minecraft" });
    const log = await call("diagnose_instance", { savePath: missing, logContent: "[Info : BepInEx] BepInEx 5.4.0" });
    expect(log.data).toMatchObject({ gameFamily: "bepinex" });
    const generic = await call("diagnose_instance", { logContent: "ordinary notice" });
    expect(generic.data).toMatchObject({ gameFamily: "generic-amp" });
    const listInstances = async () => [{ instanceId: "plain", instanceName: "plain", module: "GenericModule" }];
    dispatcher = new AmpMcpDispatcher({ ampClient: fakeAmp([], undefined, { listInstances }) });
    expect((await call("diagnose_instance", { instanceId: "plain" })).data).toMatchObject({ healthy: null });
    const file = path.join(root, "plugin.dll");
    fs.writeFileSync(file, "sample");
    vi.spyOn(dispatcher.adapterRegistry.getAdapter("bepinex"), "detectConflicts").mockResolvedValue({ conflicts: [], mods: [] } as never);
    expect((await call("scan_mods_and_plugins", { modsDir: file })).data).toMatchObject({ gameFamily: "bepinex" });
  });

  it.each([
    ["valheim.cfg", "cooldown=0", "bepinex"],
    ["settings.ini", "OptionSettings=(ServerName=Demo)", "steam-ue"],
    ["settings.lua", "SandboxVars = { Zombies = 1 }", "source-zomboid"],
  ])("uses configuration evidence for %s", async (filePath, content, family) => {
    const validate = vi.spyOn(dispatcher.adapterRegistry.getAdapter(family as GameFamilyId), "validateConfig");
    const result = await call("inspect_config", { filePath, content });
    expect(result.ok, result.summary).toBe(true);
    expect(validate).toHaveBeenCalledWith(filePath, content);
  });

  it("analyzes both log files, returns affected mod suggestions and counts a trailing line break correctly", async () => {
    const serverLogPath = path.join(root, "server.log"), clientLogPath = path.join(root, "client.log");
    fs.writeFileSync(serverLogPath, "older\r\n" + sample + "\r\n");
    fs.writeFileSync(clientLogPath, "client startup");
    const dual = await call("analyze_dual_logs", { serverLogPath, clientLogPath, gameFamily: "minecraft" });
    expect(dual.data).toMatchObject({ mode: "dual" });
    expect(dual.nextSuggestedActions?.[0].suggestedArgs).toMatchObject({ logPath: serverLogPath });
    const single = await call("analyze_logs", { logPath: serverLogPath, gameFamily: "minecraft" });
    expect(single.nextSuggestedActions?.[0].reason).toContain("log suspects: create");
    const tail = await call("stream_instance_logs", { logPath: serverLogPath, tailLines: 1 });
    expect(tail.data).toMatchObject({ inspectedLines: 1, matchedCount: 1 });
    expect(JSON.stringify(tail.data)).not.toContain("older");
    expect((await call("stream_instance_logs")).data).toMatchObject({ inspectedLines: 0 });
    expect((await call("analyze_logs", { serverLogPath: path.join(root, "gone") })).data).toMatchObject({ mode: "single" });
  });

  it("applies the inline UTF-8 byte limit consistently to each log input", async () => {
    const content = "é".repeat(4 * 1024 * 1024 + 1);
    for (const [tool, key] of [["analyze_logs", "clientLogContent"], ["analyze_logs", "serverLogContent"], ["analyze_logs", "logContent"], ["stream_instance_logs", "logContent"], ["diagnose_instance", "logContent"]]) {
      const result = await call(tool, { [key]: content });
      expect(result.ok).toBe(false);
      expect(result.summary).toContain("Log content byte limit exceeded");
    }
  });


  it("redacts class-backed console output and caps nested adapter data", async () => {
    class LogLine {
      readonly timestamp = new Date("2026-01-01T00:00:00Z");
      readonly contents = "password=hidden-value";
      readonly metadata = Array.from({ length: 70 }).reduce<object>(child => ({ child }), { value: "hidden-value" });
    }
    const raw = new LogLine();
    dispatcher = new AmpMcpDispatcher({ ampClient: fakeAmp([], undefined, { getConsoleUpdates: async () => ({ entries: [raw] }) }) });
    const result = await call("amp_console_exec", { instanceId: "test" });
    expect(result.ok, result.summary).toBe(true);
    expect(JSON.stringify(result)).not.toContain("hidden-value");
    expect(JSON.stringify(result.data)).toContain("2026-01-01");
    expect(raw.contents).toBe("password=hidden-value");
  });

  it("merges independent findings and redacts labelled values, numeric secrets and deeply nested settings", async () => {
    const filePath = path.join(root, "settings.json");
    fs.writeFileSync(filePath, "{}");
    const deep = Array.from({ length: 70 }).reduce<object>(child => ({ child }), { value: "hidden-value" });
    const parsedData = { deep, Password: ["", true, null, "hidden-value"],
      named: { Name: "ServerPassword", Value: "hidden-value" }, other: { name: "public", value: "public" } };
    const problems = [
      { key: "$syntax", message: "empty", severity: "High" },
      { key: "auth", message: "hidden-value", severity: "High", value: 123456, suggestedValue: 321 },
      { key: "cookie", message: "blank", severity: "High", value: false },
    ];
    const adapter = dispatcher.adapterRegistry.getAdapter("generic-amp");
    const validate = vi.spyOn(adapter, "validateConfig").mockResolvedValue({
      valid: false, format: undefined, parsedData, issues: problems,
    } as never);
    vi.spyOn(dispatcher.configEngine, "validate").mockReturnValue({
      valid: false, format: "json", parsedData: {}, issues: [problems[0], { key: "port", message: "bad port", severity: "High" }],
    } as never);
    const report = await call("inspect_config", { filePath, gameFamily: "generic-amp" });
    expect(report.data).toMatchObject({ valid: false, format: "json", parsedData: {
      Password: ["", true, null, "[REDACTED]"], named: { Value: "[REDACTED]" }, other: { value: "public" },
    }, issues: [
      { message: "The configuration is empty." }, { value: "[REDACTED]" }, { value: false }, { key: "port" },
    ] });
    expect(JSON.stringify(report)).not.toMatch(/hidden-value|123456/);
    validate.mockResolvedValueOnce({ valid: true, issues: [], format: "json" } as never);
    const legacy = await call("diagnose_instance", { configPath: filePath, gameFamily: "generic-amp" });
    expect(legacy.data).toMatchObject({ configValidation: { parsedData: {} } });
  });

  it("reads known and empty demo logs and proposes only available diagnostics", async () => {
    dispatcher = new AmpMcpDispatcher({ demoMode: true });
    const populated = await call("stream_instance_logs", { instanceId: "mc-forge-01" });
    expect(populated.data).toMatchObject({ inspectedLines: 1 });
    expect(populated.nextSuggestedActions?.[0].tool).toBe("amp_instance_status");
    expect((await call("stream_instance_logs", { instanceId: "absent" })).data).toMatchObject({ inspectedLines: 0 });
  });

  it("uses the advertised health defaults and reports online and unknown outcomes", async () => {
    const probe = vi.spyOn(dispatcher.healthProbe, "probe")
      .mockResolvedValueOnce({ online: true, latencyMs: 7 } as never)
      .mockResolvedValueOnce({ online: false } as never);
    const ok = await call("probe_server_health", { port: 25565 });
    expect(probe).toHaveBeenCalledWith(expect.objectContaining({ host: "127.0.0.1", protocol: "tcp", timeoutMs: 3000 }));
    expect(ok.summary).toContain("ONLINE (7ms");
    expect(ok.nextSuggestedActions?.[0].tool).toBe("amp_list_instances");
    const offline = await call("probe_server_health", { port: 25575, protocol: "rcon", command: "list", rconPassword: "fixture-only" });
    expect(offline.summary).toContain("OFFLINE (unreachable)");
    expect(JSON.stringify(offline)).not.toContain("fixture-only");
  });

  it("matches repeated IDs by file, content and version without losing surplus copies", async () => {
    const adapter = dispatcher.adapterRegistry.getAdapter("generic-amp");
    const mod = (fileName: string, id = "same", version = "1", sha256 = "same") => ({ fileName, id, version, sha256 });
    const scan = vi.spyOn(adapter, "detectConflicts");
    const compare = async (local: ReturnType<typeof mod>[], remote: typeof local) => {
      scan.mockResolvedValueOnce({ mods: local, conflicts: [] } as never).mockResolvedValueOnce({ mods: remote, conflicts: [] } as never);
      return call("scan_mods_and_plugins", { gameFamily: "generic-amp", modsDir: "local", remoteModsDir: "remote" });
    };
    const a = mod("A"), b = mod("B"), extra = mod("extra");
    const mismatch = await compare([a, b, mod("local", "Local"), mod("old", "Alpha"), mod("hash", "Beta")],
      [b, a, extra, mod("remote", "remote"), mod("new", "alpha", "2"), mod("hash", "Beta", "1", "changed")]);
    expect(mismatch.data).toMatchObject({ parity: {
      onlyInLocal: ["local"], onlyInRemote: ["extra", "remote"], inSyncCount: 2, inSync: false,
      versionMismatches: [{ id: "Alpha", localVersion: "1", remoteVersion: "2" }, { id: "Beta" }],
    } });
    expect(mismatch.nextSuggestedActions?.[0]).toMatchObject({ tool: "sync_files", suggestedArgs: { dryRun: true } });
    expect((await compare([a], [a, extra])).data).toMatchObject({ parity: { onlyInRemote: ["extra"], inSync: false } });
    expect((await compare([a, b], [mod("renamed"), mod("renamed")])).data).toMatchObject({ parity: { inSyncCount: 2, inSync: true } });
    expect((await compare([a, b, extra], [b, a])).data).toMatchObject({ parity: { onlyInLocal: ["extra"], inSync: false } });
  });
});
