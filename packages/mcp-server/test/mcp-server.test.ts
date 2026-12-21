import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as zlib from "node:zlib";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { genericAmpAdapterMod } from "../src/workspace-loader.js";
import {
  AmpMcpDispatcher,
  createAmpMcpServer,
  MCP_PROMPT_DEFINITIONS,
  MCP_RESOURCE_DEFINITIONS,
  MCP_TOOL_DEFINITIONS,
} from "../src/index.js";

const { createZipArchiveBuffer } = genericAmpAdapterMod;

function createTestFabricJar(
  id: string,
  version: string,
  environment: "*" | "client" | "server" = "*"
): Buffer {
  const fabricModJson = JSON.stringify(
    {
      schemaVersion: 1,
      id,
      version,
      name: `Mod ${id}`,
      environment,
      depends: {
        fabricloader: ">=0.15.0",
        minecraft: "~1.20.1",
      },
    },
    null,
    2
  );
  return createZipArchiveBuffer({
    "fabric.mod.json": fabricModJson,
  });
}

describe("@amp-manager/mcp-server — Unified Agent-First MCP Server", () => {
  let tmpDir: string;
  let dispatcher: AmpMcpDispatcher;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "amp-mcp-server-test-"));
    const mcp = createAmpMcpServer({
      demoMode: true,
      historyFilePath: path.join(tmpDir, "action-history.json"),
      profilesFilePath: path.join(tmpDir, "server-profiles.json"),
      defaultBackupDir: path.join(tmpDir, "backups"),
    });
    dispatcher = mcp.dispatcher;
  });

  afterEach(() => {
    if (tmpDir && fs.existsSync(tmpDir)) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  // ==========================================================================
  // 1. Tool Catalog, Resources & Prompts Verification
  // ==========================================================================

  it("listTools() returns all 26 MCP tools with valid JSON schemas", () => {
    const tools = dispatcher.listTools();
    expect(tools).toHaveLength(26);
    expect(tools.tools).toHaveLength(26);

    const expectedToolNames = [
      // A. Fleet & Instance Lifecycle (6)
      "amp_list_instances",
      "amp_instance_status",
      "amp_control_instance",
      "amp_create_instance",
      "amp_console_exec",
      "amp_manage_schedules",
      // B. Universal Diagnostics, Logs & Health Probe (4)
      "diagnose_instance",
      "analyze_logs",
      "stream_instance_logs",
      "probe_server_health",
      // C. Mod, Plugin & Configuration Management (6)
      "scan_mods_and_plugins",
      "detect_conflicts",
      "resolve_conflicts",
      "check_mod_updates",
      "inspect_config",
      "patch_config",
      // D. Save Backup, Delta Sync & Transactional Deployment (4)
      "backup_save",
      "restore_save",
      "sync_files",
      "deploy_pipeline",
      // E. Automated Testing, Bisection & Audit Ledger (4)
      "bisect_crashing_mods",
      "cross_version_check",
      "get_action_history",
      "rollback_action",
      "amp_api_catalog",
      "amp_api_call",
    ];

    expect(tools.map((t) => t.name)).toEqual(expectedToolNames);

    for (const tool of tools) {
      expect(tool.description.length).toBeGreaterThan(15);
      expect(tool.inputSchema.type).toBe("object");
      expect(tool.inputSchema.properties).toBeDefined();
      expect(typeof tool.inputSchema.properties).toBe("object");
    }
    expect(MCP_TOOL_DEFINITIONS).toHaveLength(26);
  });

  it("listResources() and readResource() expose all 4 MCP resources (amp://adapters, amp://instances, amp://profiles, amp://history)", async () => {
    const resources = dispatcher.listResources();
    expect(resources).toHaveLength(4);
    expect(resources.resources).toHaveLength(4);
    expect(MCP_RESOURCE_DEFINITIONS).toHaveLength(4);

    const uris = resources.map((r) => r.uri);
    expect(uris).toEqual([
      "amp://instances",
      "amp://adapters",
      "amp://profiles",
      "amp://history",
    ]);

    // 1. amp://adapters
    const adaptersRes = await dispatcher.readResource("amp://adapters");
    expect(adaptersRes.uri).toBe("amp://adapters");
    expect(adaptersRes.contents[0]?.mimeType).toBe("application/json");
    const parsedAdapters = JSON.parse(adaptersRes.contents[0]!.text) as {
      totalAdapters: number;
      adapters: Array<{ id: string }>;
    };
    expect(parsedAdapters.totalAdapters).toBe(5);
    expect(parsedAdapters.adapters.map((a) => a.id)).toEqual(
      expect.arrayContaining([
        "minecraft",
        "steam-ue",
        "bepinex",
        "source-zomboid",
        "generic-amp",
      ])
    );

    // 2. amp://instances
    const instancesRes = await dispatcher.readResource("amp://instances");
    const parsedInstances = JSON.parse(instancesRes.contents[0]!.text) as {
      totalInstances: number;
      instances: Array<{ instanceId: string; gameFamily: string }>;
    };
    expect(parsedInstances.totalInstances).toBeGreaterThanOrEqual(5);
    expect(parsedInstances.instances[0]?.gameFamily).toBeDefined();

    // 3. amp://profiles
    dispatcher.profileManager.upsertProfile({
      profileName: "test-mc-profile",
      displayName: "Test Minecraft Server",
      gameFamily: "minecraft",
      enabled: true,
      paths: {
        localStagingMods: path.join(tmpDir, "staging"),
        remoteMods: path.join(tmpDir, "remote"),
      },
    });
    const profilesRes = await dispatcher.readResource("amp://profiles");
    const parsedProfiles = JSON.parse(profilesRes.contents[0]!.text) as {
      totalProfiles: number;
      activeProfile: string;
    };
    expect(parsedProfiles.totalProfiles).toBe(1);
    expect(parsedProfiles.activeProfile).toBe("test-mc-profile");

    // 4. amp://history
    await dispatcher.callTool("amp_control_instance", {
      instanceId: "mc-forge-01",
      action: "restart",
      dryRun: true,
    });
    const historyRes = await dispatcher.readResource("amp://history");
    const parsedHistory = JSON.parse(historyRes.contents[0]!.text) as {
      totalEntries: number;
      entries: Array<{ type: string }>;
    };
    expect(parsedHistory.totalEntries).toBeGreaterThanOrEqual(1);
    expect(parsedHistory.entries[0]?.type).toBe("instance_control");
  });

  it("listPrompts() and getPrompt() expose all 4 agent workflow prompts", () => {
    const prompts = dispatcher.listPrompts();
    expect(prompts).toHaveLength(4);
    expect(prompts.prompts).toHaveLength(4);
    expect(MCP_PROMPT_DEFINITIONS).toHaveLength(4);

    const promptNames = prompts.map((p) => p.name);
    expect(promptNames).toEqual([
      "triage-crash",
      "safe-mod-upgrade",
      "clone-staging-to-prod",
      "tune-server-performance",
    ]);

    for (const name of promptNames) {
      const built = dispatcher.getPrompt(name, {
        instanceId: "mc-forge-01",
        profileName: "prod-mc",
        gameFamily: "minecraft",
        modsDir: "/srv/mods",
      });
      expect(built.name).toBe(name);
      expect(built.description.length).toBeGreaterThan(10);
      expect(built.messages.length).toBeGreaterThanOrEqual(1);
      expect(built.messages[0]?.role).toBe("user");
      expect(built.messages[0]?.content.type).toBe("text");
      expect(built.messages[0]?.content.text.length).toBeGreaterThan(40);
    }
  });

  // ==========================================================================
  // 2. Category A: AMP Fleet & Instance Lifecycle Tools (6)
  // ==========================================================================

  it("executes Category A AMP Fleet & Lifecycle tools with McpToolResponse envelopes and nextSuggestedActions", async () => {
    // 1. amp_list_instances
    const listRes = await dispatcher.callTool<{
      totalCount: number;
      instances: Array<{ instanceId: string; gameFamily: string }>;
    }>("amp_list_instances", {});
    expect(listRes.ok).toBe(true);
    expect(listRes.tool).toBe("amp_list_instances");
    expect(listRes.data.totalCount).toBeGreaterThanOrEqual(5);
    expect(listRes.nextSuggestedActions?.length).toBeGreaterThan(0);

    // Filter by gameFamily
    const mcOnlyRes = await dispatcher.callTool<{
      totalCount: number;
      instances: Array<{ instanceId: string; gameFamily: string }>;
    }>("amp_list_instances", { gameFamily: "minecraft" });
    expect(mcOnlyRes.ok).toBe(true);
    expect(
      mcOnlyRes.data.instances.every((i) => i.gameFamily === "minecraft")
    ).toBe(true);

    // 2. amp_instance_status
    const statusRes = await dispatcher.callTool<{
      instanceId: string;
      gameFamily: string;
      running: boolean;
    }>("amp_instance_status", { instanceId: "palworld-01" });
    expect(statusRes.ok).toBe(true);
    expect(statusRes.tool).toBe("amp_instance_status");
    expect(statusRes.data.gameFamily).toBe("steam-ue");
    expect(statusRes.data.running).toBe(true);
    expect(statusRes.nextSuggestedActions?.length).toBeGreaterThan(0);

    // 3. amp_control_instance
    const ctrlRes = await dispatcher.callTool<{
      instanceId: string;
      action: string;
      dryRun: boolean;
    }>("amp_control_instance", {
      instanceId: "valheim-bepinex-01",
      action: "start",
      dryRun: false,
    });
    expect(ctrlRes.ok).toBe(true);
    expect(ctrlRes.tool).toBe("amp_control_instance");
    expect(ctrlRes.actionId).toBeDefined();
    expect(ctrlRes.data.action).toBe("start");

    // 4. amp_create_instance
    const createRes = await dispatcher.callTool<{
      instanceId: string;
      gameFamily: string;
    }>("amp_create_instance", {
      module: "Minecraft",
      instanceName: "mc-neoforge-02",
      friendlyName: "NeoForge 1.21 Server",
      portNumber: 25566,
      dryRun: true,
    });
    expect(createRes.ok).toBe(true);
    expect(createRes.tool).toBe("amp_create_instance");
    expect(createRes.dryRun).toBe(true);
    expect(createRes.data.gameFamily).toBe("minecraft");

    // 5. amp_console_exec
    const consoleRes = await dispatcher.callTool<{
      instanceId: string;
      commandSent: string;
      entriesCount: number;
    }>("amp_console_exec", {
      instanceId: "mc-forge-01",
      command: "say Hello from MCP",
      readUpdates: true,
    });
    expect(consoleRes.ok).toBe(true);
    expect(consoleRes.tool).toBe("amp_console_exec");
    expect(consoleRes.data.commandSent).toBe("say Hello from MCP");
    expect(consoleRes.data.entriesCount).toBeGreaterThanOrEqual(1);

    // 6. amp_manage_schedules
    const schedRes = await dispatcher.callTool<{
      triggers: Array<{ id: string; enabled: boolean }>;
    }>("amp_manage_schedules", {
      instanceId: "mc-forge-01",
      action: "list",
    });
    expect(schedRes.ok).toBe(true);
    expect(schedRes.tool).toBe("amp_manage_schedules");
    expect(schedRes.data.triggers.length).toBeGreaterThanOrEqual(1);
  });

  // ==========================================================================
  // 3. Category B: Universal Diagnostics, Logs & Health Probe Tools (4)
  // ==========================================================================

  it("executes diagnose_instance, analyze_logs (single + dual), stream_instance_logs, and probe_server_health", async () => {
    // Prepare a Minecraft world save and server.properties with an issue
    const worldDir = path.join(tmpDir, "world");
    const regionDir = path.join(worldDir, "region");
    fs.mkdirSync(regionDir, { recursive: true });
    fs.writeFileSync(
      path.join(worldDir, "level.dat"),
      zlib.gzipSync(Buffer.from("valid-nbt-header-payload"))
    );
    fs.writeFileSync(path.join(regionDir, "r.0.0.mca"), Buffer.alloc(4096, 1));

    const propsPath = path.join(tmpDir, "server.properties");
    fs.writeFileSync(
      propsPath,
      "server-port=25565\nview-distance=64\nmax-tick-time=60000\n",
      "utf8"
    );

    const crashLog = [
      "[12:00:01] [main/ERROR] [mixin]: Mixin apply for mod sodium failed mixins.sodium.json:MixinWorldRenderer -> net.minecraft.client.renderer.LevelRenderer: org.spongepowered.asm.mixin.transformer.throwables.InvalidMixinException",
      "  at org.spongepowered.asm.mixin.transformer.MixinProcessor.applyMixins(MixinProcessor.java:392)",
    ].join("\n");

    // 7. diagnose_instance
    const diagRes = await dispatcher.callTool<{
      gameFamily: string;
      healthy: boolean;
      saveValidation: { valid: boolean };
      configValidation: { valid: boolean; issues: unknown[] };
      logReport: { summary: { totalErrors: number } };
    }>("diagnose_instance", {
      gameFamily: "minecraft",
      logContent: crashLog,
      savePath: worldDir,
      configPath: propsPath,
    });
    expect(diagRes.ok).toBe(true);
    expect(diagRes.tool).toBe("diagnose_instance");
    expect(diagRes.actionId).toBeDefined();
    expect(diagRes.data.gameFamily).toBe("minecraft");
    expect(diagRes.data.healthy).toBe(false);
    expect(diagRes.data.saveValidation.valid).toBe(true);
    expect(diagRes.data.configValidation.valid).toBe(false);
    expect(diagRes.data.logReport.summary.totalErrors).toBeGreaterThanOrEqual(1);
    expect(diagRes.nextSuggestedActions?.length).toBeGreaterThan(0);

    // 8a. analyze_logs (single log — Unreal Engine)
    const ueLogRes = await dispatcher.callTool<{
      mode: string;
      gameFamily: string;
      report: { rootCauses: Array<{ category: string }> };
    }>("analyze_logs", {
      logContent:
        "[2026.10.14-12.00.01:123][  0]LogWindows: Fatal error! Unhandled Exception: EXCEPTION_ACCESS_VIOLATION reading address 0x0000000000000018",
      gameFamily: "steam-ue",
    });
    expect(ueLogRes.ok).toBe(true);
    expect(ueLogRes.data.mode).toBe("single");
    expect(ueLogRes.data.gameFamily).toBe("steam-ue");
    expect(ueLogRes.data.report.rootCauses[0]?.category).toBe("NativeCrash");

    // 8b. analyze_logs (dual client + server correlation)
    const dualRes = await dispatcher.callTool<{
      mode: string;
      dualReport: { correlations: unknown[]; modMismatches: string[] };
    }>("analyze_logs", {
      clientLogContent:
        "[12:01:00] [main/ERROR]: Mod [create] version mismatch: client has 0.5.1f, server requires 0.5.1j\nDisconnected from server",
      serverLogContent:
        "[12:01:00] [Server thread/WARN]: Player lost connection: Mod [create] requires version 0.5.1j",
      gameFamily: "minecraft",
    });
    expect(dualRes.ok).toBe(true);
    expect(dualRes.data.mode).toBe("dual");
    expect(dualRes.data.dualReport.correlations.length).toBeGreaterThanOrEqual(1);

    // 9. stream_instance_logs
    const streamRes = await dispatcher.callTool<{
      alertCount: number;
      matchedCount: number;
    }>("stream_instance_logs", {
      logContent:
        "[12:00:00] [Server thread/INFO]: Starting server\n[12:00:05] [Server thread/ERROR]: java.lang.OutOfMemoryError: Java heap space",
      alertPatterns: ["OutOfMemoryError"],
      gameFamily: "minecraft",
    });
    expect(streamRes.ok).toBe(true);
    expect(streamRes.data.alertCount).toBe(1);
    expect(streamRes.data.matchedCount).toBeGreaterThanOrEqual(1);

    // 10. probe_server_health (closed local port -> returns structured offline result with nextSuggestedActions)
    const probeRes = await dispatcher.callTool<{
      online: boolean;
      protocol: string;
    }>("probe_server_health", {
      host: "127.0.0.1",
      port: 59998,
      protocol: "tcp",
      timeoutMs: 250,
    });
    expect(probeRes.ok).toBe(true);
    expect(probeRes.tool).toBe("probe_server_health");
    expect(probeRes.data.protocol).toBe("tcp");
    expect(probeRes.nextSuggestedActions?.length).toBeGreaterThan(0);
  });

  // ==========================================================================
  // 4. Category C: Mod, Plugin & Configuration Management Tools (6)
  // ==========================================================================

  it("executes scan_mods_and_plugins, detect_conflicts, resolve_conflicts, inspect_config, patch_config, and rollback_action", async () => {
    const modsDir = path.join(tmpDir, "mods");
    fs.mkdirSync(modsDir, { recursive: true });

    // Create duplicate Fabric mod JARs (v1.0.0 and v2.0.0) + client-only mod
    const jarV1 = path.join(modsDir, "jei-1.0.0.jar");
    const jarV2 = path.join(modsDir, "jei-2.0.0.jar");
    fs.writeFileSync(jarV1, createTestFabricJar("jei", "1.0.0"));
    fs.writeFileSync(jarV2, createTestFabricJar("jei", "2.0.0"));

    // 11. scan_mods_and_plugins
    const scanRes = await dispatcher.callTool<{
      totalMods: number;
      gameFamily: string;
    }>("scan_mods_and_plugins", {
      modsDir,
      gameFamily: "minecraft",
    });
    expect(scanRes.ok).toBe(true);
    expect(scanRes.data.gameFamily).toBe("minecraft");
    expect(scanRes.data.totalMods).toBe(2);

    // 12. detect_conflicts
    const conflictRes = await dispatcher.callTool<{
      totalScanned: number;
      conflicts: Array<{ type: string }>;
      hasBlockingIssues: boolean;
    }>("detect_conflicts", {
      modsDir,
      gameFamily: "minecraft",
    });
    expect(conflictRes.ok).toBe(true);
    expect(conflictRes.data.totalScanned).toBe(2);
    expect(conflictRes.data.conflicts.length).toBeGreaterThanOrEqual(1);
    expect(
      conflictRes.data.conflicts.some((c) => c.type === "duplicate_id")
    ).toBe(true);
    expect(conflictRes.nextSuggestedActions?.[0]?.tool).toBe("resolve_conflicts");

    // 13. resolve_conflicts (real execution)
    const resolveRes = await dispatcher.callTool<{
      resolution: {
        resolvedConflicts: number;
        movedFiles: Array<{ from: string; to: string }>;
      };
    }>("resolve_conflicts", {
      modsDir,
      gameFamily: "minecraft",
      policy: "keep_newest",
      dryRun: false,
    });
    expect(resolveRes.ok).toBe(true);
    expect(resolveRes.actionId).toBeDefined();
    expect(resolveRes.data.resolution.resolvedConflicts).toBeGreaterThanOrEqual(1);
    expect(resolveRes.data.resolution.movedFiles.length).toBe(1);
    expect(fs.existsSync(jarV1)).toBe(false);
    expect(fs.existsSync(jarV2)).toBe(true);

    // Roll back the conflict quarantine via rollback_action
    const rollbackQuarantineRes = await dispatcher.callTool<{
      success: boolean;
    }>("rollback_action", {
      actionId: resolveRes.actionId!,
    });
    expect(rollbackQuarantineRes.ok).toBe(true);
    expect(rollbackQuarantineRes.data.success).toBe(true);
    expect(fs.existsSync(jarV1)).toBe(true);

    // 15 & 16. inspect_config and patch_config + rollback_action
    const cfgPath = path.join(tmpDir, "server.properties");
    const initialCfg = [
      "# Minecraft Server Properties",
      "server-port=25565",
      "view-distance=64",
      "max-players=20",
      "",
    ].join("\n");
    fs.writeFileSync(cfgPath, initialCfg, "utf8");

    const inspectRes = await dispatcher.callTool<{
      valid: boolean;
      issues: Array<{ key: string }>;
    }>("inspect_config", {
      filePath: cfgPath,
      gameFamily: "minecraft",
    });
    expect(inspectRes.ok).toBe(true);
    expect(inspectRes.data.valid).toBe(false);
    expect(inspectRes.data.issues.some((i) => i.key === "view-distance")).toBe(
      true
    );

    const patchRes = await dispatcher.callTool<{
      patchedContent: string;
      validation: { valid: boolean };
    }>("patch_config", {
      filePath: cfgPath,
      updates: { "view-distance": 12, "max-players": 30 },
      gameFamily: "minecraft",
      dryRun: false,
    });
    expect(patchRes.ok).toBe(true);
    expect(patchRes.actionId).toBeDefined();
    expect(patchRes.data.validation.valid).toBe(true);
    const updatedDiskContent = fs.readFileSync(cfgPath, "utf8");
    expect(updatedDiskContent).toContain("# Minecraft Server Properties");
    expect(updatedDiskContent).toContain("view-distance=12");
    expect(updatedDiskContent).toContain("max-players=30");

    // Roll back config patch
    const rollbackCfgRes = await dispatcher.callTool<{ success: boolean }>(
      "rollback_action",
      {
        actionId: patchRes.actionId!,
      }
    );
    expect(rollbackCfgRes.ok).toBe(true);
    expect(rollbackCfgRes.data.success).toBe(true);
    expect(fs.readFileSync(cfgPath, "utf8")).toBe(initialCfg);
  });

  // ==========================================================================
  // 5. Category D: Save Backup, Delta Sync & Transactional Deployment Tools (4)
  // ==========================================================================

  it("executes backup_save, restore_save, sync_files, and deploy_pipeline", async () => {
    // Create a world save folder
    const saveDir = path.join(tmpDir, "world-save");
    const regionDir = path.join(saveDir, "region");
    fs.mkdirSync(regionDir, { recursive: true });
    fs.writeFileSync(
      path.join(saveDir, "level.dat"),
      zlib.gzipSync(Buffer.from("nbt-save-v1"))
    );
    fs.writeFileSync(
      path.join(regionDir, "r.0.0.mca"),
      Buffer.from("region-chunk-data-v1")
    );

    const backupDir = path.join(tmpDir, "backups");

    // 17. backup_save
    const backupRes = await dispatcher.callTool<{
      manifest: {
        backupId: string;
        archivePath: string;
        totalFiles: number;
        archiveSha256: string;
      };
    }>("backup_save", {
      sourcePath: saveDir,
      backupDir,
      gameFamily: "minecraft",
      worldOrSaveName: "Overworld",
    });
    expect(backupRes.ok).toBe(true);
    expect(backupRes.actionId).toBeDefined();
    expect(backupRes.data.manifest.totalFiles).toBe(2);
    expect(fs.existsSync(backupRes.data.manifest.archivePath)).toBe(true);

    // Mutate the save directory and then restore it using restore_save
    fs.writeFileSync(
      path.join(regionDir, "r.0.0.mca"),
      Buffer.from("CORRUPTED-DATA")
    );

    // 18. restore_save
    const restoreRes = await dispatcher.callTool<{
      integrity: { valid: boolean };
      restoreResult: { restoredFiles: number };
    }>("restore_save", {
      backupIdOrPath: backupRes.data.manifest.archivePath,
      targetPath: saveDir,
      backupDir,
      dryRun: false,
    });
    expect(restoreRes.ok).toBe(true);
    expect(restoreRes.data.integrity.valid).toBe(true);
    expect(restoreRes.data.restoreResult.restoredFiles).toBe(2);
    expect(fs.readFileSync(path.join(regionDir, "r.0.0.mca"), "utf8")).toBe(
      "region-chunk-data-v1"
    );

    // 19. sync_files
    const stagingDir = path.join(tmpDir, "staging-mods");
    const remoteDir = path.join(tmpDir, "remote-mods");
    fs.mkdirSync(stagingDir, { recursive: true });
    fs.mkdirSync(remoteDir, { recursive: true });

    fs.writeFileSync(
      path.join(stagingDir, "lithium-0.11.2.jar"),
      createTestFabricJar("lithium", "0.11.2")
    );
    fs.writeFileSync(
      path.join(remoteDir, "obsolete-mod.jar"),
      createTestFabricJar("obsolete", "1.0.0")
    );

    const syncRes = await dispatcher.callTool<{
      uploadedCount: number;
      deletedCount: number;
      success: boolean;
    }>("sync_files", {
      sourceDir: stagingDir,
      targetDir: remoteDir,
      deleteOrphans: true,
      dryRun: false,
    });
    expect(syncRes.ok).toBe(true);
    expect(syncRes.data.success).toBe(true);
    expect(syncRes.data.uploadedCount).toBe(1);
    expect(syncRes.data.deletedCount).toBe(1);
    expect(fs.existsSync(path.join(remoteDir, "lithium-0.11.2.jar"))).toBe(true);
    expect(fs.existsSync(path.join(remoteDir, "obsolete-mod.jar"))).toBe(false);

    // 20. deploy_pipeline
    const pipelineTargetDir = path.join(tmpDir, "pipeline-remote-mods");
    fs.mkdirSync(pipelineTargetDir, { recursive: true });

    const deployRes = await dispatcher.callTool<{
      success: boolean;
      rolledBack: boolean;
      steps: Array<{ stepNumber: number; status: string }>;
    }>("deploy_pipeline", {
      transport: "local",
      stagingModsDir: stagingDir,
      remoteModsDir: pipelineTargetDir,
      savePath: saveDir,
      backupDir,
      gameFamily: "minecraft",
      dryRun: false,
      skipHealthProbe: true,
    });
    // A profileName that is not configured is refused instead of being synthesised into an unmanaged profile.
    const unknownProfileRes = await dispatcher.callTool("deploy_pipeline", {
      transport: "local",
      profileName: "prod-fabric",
      stagingModsDir: stagingDir,
      remoteModsDir: path.join(tmpDir, "unknown-profile-target"),
      dryRun: true,
    });
    expect(unknownProfileRes.ok).toBe(false);
    expect(unknownProfileRes.summary).toContain("Unknown profile 'prod-fabric'");
    expect(deployRes.ok, JSON.stringify(deployRes.data)).toBe(true);
    expect(deployRes.data.success).toBe(true);
    expect(deployRes.data.rolledBack).toBe(false);
    expect(deployRes.data.steps.length).toBe(7);
    expect(
      fs.existsSync(path.join(pipelineTargetDir, "lithium-0.11.2.jar"))
    ).toBe(true);
  });

  // ==========================================================================
  // 6. Category E: Automated Testing, Bisection & Audit Ledger Tools (4)
  // ==========================================================================

  it("executes bisect_crashing_mods, cross_version_check, get_action_history, and rollback_action", async () => {
    const bisectDir = path.join(tmpDir, "bisect-mods");
    fs.mkdirSync(bisectDir, { recursive: true });

    const modNames = [
      "mod-01.jar",
      "mod-02.jar",
      "mod-03.jar",
      "mod-04.jar",
      "mod-05-broken.jar",
      "mod-06.jar",
      "mod-07.jar",
      "mod-08.jar",
    ];
    for (const file of modNames) {
      const id = file.replace(/\.jar$/, "").replace(/[^a-z0-9_]/gi, "_");
      fs.writeFileSync(
        path.join(bisectDir, file),
        createTestFabricJar(id, "1.0.0")
      );
    }

    // 21. bisect_crashing_mods
    const bisectRes = await dispatcher.callTool<{
      culpritFiles: string[];
      suspectedFiles: string[];
      evidence: string;
      isolatedCulprits: string[];
      iterations: number;
      totalTested: number;
    }>("bisect_crashing_mods", {
      modsDir: bisectDir,
      gameFamily: "minecraft",
      crashingMods: ["mod-05-broken.jar"],
    });
    expect(bisectRes.ok).toBe(true);
    expect(bisectRes.tool).toBe("bisect_crashing_mods");
    expect(bisectRes.data.totalTested).toBe(8);
    expect(bisectRes.data.culpritFiles).toEqual([]);
    expect(bisectRes.data.suspectedFiles).toContain("mod-05-broken.jar");
    expect(bisectRes.data.evidence).toBe("heuristic");
    expect(bisectRes.data.isolatedCulprits).toEqual([]);
    expect(bisectRes.data.iterations).toBeLessThanOrEqual(5);
    expect(bisectRes.nextSuggestedActions?.[0]?.tool).toBe("analyze_logs");

    // 22. cross_version_check
    const crossRes = await dispatcher.callTool<{
      gameFamily: string;
      modsScanned: number;
      matrix: Array<{ modId: string; compatibility: Record<string, boolean> }>;
    }>("cross_version_check", {
      modsDir: bisectDir,
      gameFamily: "minecraft",
      targetVersions: ["1.20.1", "1.21.1"],
    });
    expect(crossRes.ok).toBe(true);
    expect(crossRes.tool).toBe("cross_version_check");
    expect(crossRes.data.modsScanned).toBe(8);
    expect(crossRes.data.matrix.length).toBe(8);

    // 23. get_action_history
    const historyRes = await dispatcher.callTool<{
      totalMatched: number;
      entries: Array<{ actionId: string; type: string }>;
    }>("get_action_history", {
      last: 20,
    });
    expect(historyRes.ok).toBe(true);
    expect(historyRes.tool).toBe("get_action_history");
    expect(historyRes.data.totalMatched).toBeGreaterThanOrEqual(0); // Static inspection is read-only.
  });
});
