import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DeltaSyncEngine } from "@amp-manager/sync-engine";
import { buildWorkflowPromptMessages, createAmpMcpServer, MCP_TOOL_DEFINITIONS } from "../src/index.js";
import { genericAmpAdapterMod } from "../src/workspace-loader.js";
import { fakeAmp, incompleteSuggestions, ledgerRows, mk } from "./review-helpers.js";

const { createZipArchiveBuffer } = genericAmpAdapterMod;
const fabricJar = (id: string) => createZipArchiveBuffer({ "fabric.mod.json": JSON.stringify({ schemaVersion: 1, id, version: "1.0.0", name: id, environment: "*", depends: { minecraft: "~1.20.1" } }) });
const schemaOf = (tool: string) => MCP_TOOL_DEFINITIONS.find((candidate) => candidate.name === tool)!.inputSchema;

describe("review #27 and adjacent: schemas, previews and suggestions", () => {
  let root: string, state: string, profilesFile: string, calls: string[];
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "amp-mcp-schema-"));
    state = mk(root, "state"); vi.stubEnv("AMP_STATE_DIR", state); vi.stubEnv("AMP_API_URL", "");
    profilesFile = path.join(root, "profiles.json"); calls = [];
  });
  afterEach(() => { vi.unstubAllEnvs(); fs.rmSync(root, { recursive: true, force: true }); });
  const server = (extra: Record<string, unknown> = {}, options: Record<string, unknown> = {}) => createAmpMcpServer({ ampClient: fakeAmp(calls, { appState: "Stopped" }, extra), profilesFilePath: profilesFile, ...options });

  it("publishes the limits the handlers enforce and no longer advertises the unused 'pipeline' action type", () => {
    for (const [tool, property] of [["sync_files", "excludePatterns"], ["stream_instance_logs", "alertPatterns"]] as const) {
      const schema = schemaOf(tool).properties[property] as { maxItems: number; items: { maxLength: number } };
      expect(schema.maxItems, tool).toBe(32); expect(schema.items.maxLength, tool).toBe(256);
    }
    // The blanket default still applies to arrays that declare no limit of their own.
    expect((schemaOf("bisect_crashing_mods").properties.suspectMods as { maxItems: number }).maxItems).toBe(10000);
    expect((schemaOf("get_action_history").properties.type as { enum: string[] }).enum).not.toContain("pipeline");
    expect(schemaOf("amp_create_instance").properties.licenceKey.description).toMatch(/^Ignored/);
    expect(schemaOf("amp_create_instance").properties.autoConfigure).toMatchObject({ type: "boolean" });
    expect(schemaOf("amp_create_instance").properties.targetAdsInstance.description).not.toMatch(/defaults to Local/i);
  });

  it("rejects exclude patterns that could stall the event loop, before touching any file", async () => {
    const source = mk(root, "source"), target = mk(root, "target");
    fs.writeFileSync(path.join(source, `${"a".repeat(40)}!`), "x"); fs.writeFileSync(path.join(source, "keep.txt"), "keep"); fs.writeFileSync(path.join(source, "old.bak"), "bak");
    const mcp = server();
    const started = Date.now();
    for (const excludePatterns of [["(a+)+$"], ["(a|aa)+$"], ["a*b"], ["x{1,9999}"], ["a|b"], ["\\d+"], Array.from({ length: 33 }, (_, index) => `f${index}`), ["a".repeat(257)]]) {
      const result = await mcp.callTool("sync_files", { sourceDir: source, targetDir: target, excludePatterns });
      expect(result.ok, JSON.stringify(excludePatterns).slice(0, 40)).toBe(false);
    }
    expect(Date.now() - started).toBeLessThan(5000);
    expect(fs.readdirSync(target)).toEqual([]);
    // The bounded subset still works, and the preview's "apply" suggestion repeats everything that shaped the plan.
    const preview = await mcp.callTool<{ plan: { toUpload: Array<{ relativePath: string }> } }>("sync_files", { sourceDir: source, targetDir: target, excludePatterns: ["\\.bak$"], deleteOrphans: false, instanceId: "inst-7", dryRun: true });
    expect(preview.ok, preview.summary).toBe(true);
    expect(preview.data.plan.toUpload.map((item) => item.relativePath).sort()).not.toContain("old.bak");
    expect(preview.nextSuggestedActions?.[0]).toEqual({ tool: "sync_files", reason: expect.any(String), suggestedArgs: { sourceDir: source, targetDir: target, deleteOrphans: false, excludePatterns: ["\\.bak$"], instanceId: "inst-7", dryRun: false } });
    const applied = await mcp.callTool("sync_files", preview.nextSuggestedActions![0].suggestedArgs!);
    expect(applied.ok, applied.summary).toBe(true);
    expect(fs.readdirSync(target).sort()).toEqual([`${"a".repeat(40)}!`, "keep.txt"].sort());
  });

  it("carries the AMP file transport through the preview's apply suggestion and surfaces DeltaSync warnings", async () => {
    const source = mk(root, "source"), target = mk(root, "target");
    const result = { success: true, dryRun: true, plan: { sourceDir: source, targetDir: target, toUpload: [], toUpdate: [], toDelete: [], unchangedCount: 0, totalBytesToTransfer: 0 }, uploadedCount: 0, updatedCount: 0, deletedCount: 0, errors: [], warnings: ["Case-only rename left in place: Mod.jar -> mod.jar"] };
    const stub = { syncDirectories: async () => result } as unknown as DeltaSyncEngine;
    const warned = await server({}, { deltaSyncEngine: stub }).callTool("sync_files", { sourceDir: source, targetDir: target, dryRun: true });
    expect(warned.warnings).toEqual(["Case-only rename left in place: Mod.jar -> mod.jar"]);
    expect(warned.summary).toContain("1 warning(s)");

    fs.writeFileSync(path.join(source, "new.txt"), "new");
    const viaAmp = await server({ listDirectory: async () => [] }).callTool("sync_files", { sourceDir: source, targetDir: "mods", instanceId: "inst-7", useAmpFileManager: true, dryRun: true });
    expect(viaAmp.ok, viaAmp.summary).toBe(true);
    expect(viaAmp.nextSuggestedActions?.[0]?.suggestedArgs).toEqual({ sourceDir: source, targetDir: "mods", deleteOrphans: true, instanceId: "inst-7", useAmpFileManager: true, dryRun: false });
  });

  it("answers a rollback preview with the real call's eligibility", async () => {
    const mcp = server();
    const file = path.join(root, "server.properties"); fs.writeFileSync(file, "motd=Original\n");
    const patched = await mcp.callTool("patch_config", { filePath: file, updates: { motd: "Changed" } });
    const eligible = await mcp.callTool("rollback_action", { actionId: patched.actionId, dryRun: true });
    expect(eligible.ok, eligible.summary).toBe(true);
    expect(eligible.nextSuggestedActions?.[0]).toMatchObject({ tool: "rollback_action", suggestedArgs: { actionId: patched.actionId, dryRun: false } });
    expect(fs.readFileSync(file, "utf8")).toBe("motd=Changed\n");
    expect((await mcp.callTool("rollback_action", { actionId: patched.actionId })).ok).toBe(true);

    const previewOnly = await mcp.callTool("patch_config", { filePath: file, updates: { motd: "Preview" }, dryRun: true });
    const mods = mk(root, "mods");
    const scanned = await mcp.callTool("detect_conflicts", { modsDir: mods, gameFamily: "generic-amp" });
    for (const [actionId, reason] of [[patched.actionId, /already been rolled back/], [previewOnly.actionId, /Dry-run actions/], [scanned.actionId, /does not have rollbackData/]] as const) {
      const preview = await mcp.callTool<{ success: boolean }>("rollback_action", { actionId, dryRun: true });
      expect(preview.ok, String(reason)).toBe(false); expect(preview.data.success).toBe(false); expect(preview.summary).toMatch(reason);
      expect(preview.nextSuggestedActions?.some((action) => action.tool === "rollback_action")).toBe(false);
      // The real call refuses the same actions.
      expect((await mcp.callTool("rollback_action", { actionId })).ok).toBe(false);
    }
    expect((await mcp.callTool("rollback_action", { actionId: "act-missing", dryRun: true })).ok).toBe(false);
  });

  it("follows the createInstance contract and never returns or records provisioning secrets", async () => {
    const SECRET = "CANARY-provision-41";
    let sent: Record<string, unknown> | undefined;
    const createInstance = async (options: Record<string, unknown>) => { sent = options; calls.push("createInstance"); return { instanceId: "9c1e6f0a-1111-4222-8333-444455556666", targetAdsInstance: "ads-target-guid", autoConfigure: options.autoConfigure === true, result: { Status: true } }; };
    const mcp = server({ createInstance });
    const args = { module: "Minecraft", instanceName: "Survival01", friendlyName: "Survival", portNumber: 25570, licenceKey: `lic-${SECRET}`, adminUsername: "admin", adminPassword: `pw-${SECRET}`, provisionSettings: { "rcon.password": SECRET, "server.motd": `motd ${SECRET}` } };

    const preview = await mcp.callTool<{ instanceId: string | null }>("amp_create_instance", { ...args, dryRun: true });
    expect(preview.ok, preview.summary).toBe(true);
    expect(calls).not.toContain("createInstance");
    expect(preview.data.instanceId).toBeNull(); // nothing exists yet, so no identifier is invented
    expect(incompleteSuggestions(preview, mcp.listTools())).toEqual([]);

    const created = await mcp.callTool<{ instanceId: string; targetAdsInstance: string; options: Record<string, unknown> }>("amp_create_instance", args);
    expect(created.ok, created.summary).toBe(true);
    // No default "Local" target, no licence key, autoConfigure off unless asked for.
    expect(sent).toMatchObject({ module: "Minecraft", instanceName: "Survival01", autoConfigure: false });
    expect(sent!.targetAdsInstance).toBeUndefined(); expect("licenceKey" in sent!).toBe(false);
    expect(created.data.instanceId).toBe("9c1e6f0a-1111-4222-8333-444455556666"); expect(created.data.targetAdsInstance).toBe("ads-target-guid");
    expect(created.data.options.provisionSettingNames).toEqual(["rcon.password", "server.motd"]);
    for (const leaked of ["licenceKey", "adminPassword", "provisionSettings"]) expect(created.data.options, leaked).not.toHaveProperty(leaked);
    expect(created.warnings?.join(" ")).toContain("licenceKey was ignored");
    expect(created.nextSuggestedActions?.map((action) => action.suggestedArgs?.instanceId)).toEqual(["9c1e6f0a-1111-4222-8333-444455556666", "9c1e6f0a-1111-4222-8333-444455556666"]);
    const row = ledgerRows(state).find((entry) => entry.actionId === created.actionId)!;
    expect(row.instanceId).toBe("9c1e6f0a-1111-4222-8333-444455556666");
    expect(row.details?.targetAdsInstance).toBe("ads-target-guid");
    for (const text of [JSON.stringify(preview), JSON.stringify(created), fs.readFileSync(path.join(state, "action-history.json"), "utf8"), JSON.stringify(await mcp.callTool("get_action_history", {}))]) expect(text).not.toContain(SECRET);

    // With autoConfigure AMP picks the name and ports: the requested ones are reported as hints, not as facts.
    const auto = await mcp.callTool("amp_create_instance", { ...args, targetAdsInstance: "explicit-target", autoConfigure: true });
    expect(sent).toMatchObject({ autoConfigure: true, targetAdsInstance: "explicit-target" });
    expect(auto.summary).toContain("hints only"); expect(auto.summary).not.toMatch(/instance 'Survival' \(Minecraft\) on port 25570/);
    expect(auto.warnings?.join(" ")).toContain("autoConfigure is on");
  });

  it("suggests only calls that carry their tool's required arguments, and no made-up identifiers", async () => {
    const tools = server().listTools();
    const check = (label: string, response: { nextSuggestedActions?: Array<{ tool: string; suggestedArgs?: Record<string, unknown> }> }) => {
      expect(incompleteSuggestions(response, tools), label).toEqual([]);
      expect(JSON.stringify(response.nextSuggestedActions ?? []), label).not.toMatch(/mc-forge-01|target-instance|<[a-z-]+>/);
    };
    const empty = server(); // a controller with no instances
    const fleet = await empty.callTool("amp_list_instances", {});
    expect(fleet.ok).toBe(true); expect(fleet.nextSuggestedActions ?? []).toEqual([]);
    check("stream_instance_logs", await empty.callTool("stream_instance_logs", { logContent: "[ERROR] boom\n" }));
    check("probe failure path / unknown tool", await empty.callTool("no_such_tool", {}));

    const crashLog = "[12:00:00] [main/ERROR]: Mixin apply failed for mod lithium\njava.lang.NoClassDefFoundError: net/fabricmc/api/ModInitializer\nCaused by: java.lang.ClassNotFoundException: net.fabricmc.api.ModInitializer\n";
    const analysed = await empty.callTool("analyze_logs", { logContent: crashLog, gameFamily: "minecraft" });
    check("analyze_logs", analysed);
    // Without a modsDir there is nothing bisect_crashing_mods or detect_conflicts could be called with.
    expect(analysed.nextSuggestedActions?.map((action) => action.tool)).not.toContain("bisect_crashing_mods");
    expect(analysed.nextSuggestedActions?.map((action) => action.tool)).not.toContain("detect_conflicts");

    const mods = mk(root, "mods"); fs.writeFileSync(path.join(mods, "lithium-0.11.2.jar"), fabricJar("lithium"));
    const save = mk(root, "world"); fs.writeFileSync(path.join(save, "level.dat"), "not-a-real-save");
    const config = path.join(root, "server.properties"); fs.writeFileSync(config, "server-port=99999999\n");
    check("diagnose_instance", await empty.callTool("diagnose_instance", { modsDir: mods, savePath: save, configPath: config, logContent: crashLog, gameFamily: "minecraft" }));
    check("scan_mods_and_plugins", await empty.callTool("scan_mods_and_plugins", { modsDir: mods, gameFamily: "minecraft" }));
    check("check_mod_updates without a directory", await empty.callTool("check_mod_updates", { mods: [], gameFamily: "generic-amp" }));
    check("cross_version_check", await empty.callTool("cross_version_check", { modsDir: mods, gameFamily: "minecraft", targetVersions: ["1.20.1"] }));
    check("bisect_crashing_mods", await empty.callTool("bisect_crashing_mods", { modsDir: mods, gameFamily: "minecraft" }));
    check("inspect_config", await empty.callTool("inspect_config", { filePath: config, gameFamily: "minecraft" }));
    check("patch_config preview", await empty.callTool("patch_config", { filePath: config, updates: { "server-port": 25565 }, dryRun: true }));
    const backup = await empty.callTool<{ manifest: { archivePath: string } }>("backup_save", { sourcePath: save, backupDir: mk(root, "backups") });
    check("backup_save", backup);
    const restorePreview = await empty.callTool("restore_save", { backupIdOrPath: backup.data.manifest.archivePath, targetPath: save, dryRun: true });
    check("restore_save preview", restorePreview);
    // No instance is known for this save, so no instance is named.
    expect(restorePreview.nextSuggestedActions?.map((action) => action.tool)).not.toContain("amp_control_instance");
    check("get_action_history", await empty.callTool("get_action_history", {}));
    check("rollback_action not found", await empty.callTool("rollback_action", { actionId: "act-missing" }));
  });

  it("resolves log-derived suspect mod IDs to files and treats unknown ones as hints", async () => {
    const mods = mk(root, "mods");
    for (const id of ["lithium", "sodium", "iris"]) fs.writeFileSync(path.join(mods, `${id}-fabric-1.0.0.jar`), fabricJar(id));
    const mcp = server();
    const resolved = await mcp.callTool<{ totalCandidates: number; unresolvedSuspects: string[] }>("bisect_crashing_mods", { modsDir: mods, gameFamily: "minecraft", suspectMods: ["lithium", "iris-fabric-1.0.0.jar", "not-installed"] });
    expect(resolved.ok, resolved.summary).toBe(true);
    expect(resolved.data.totalCandidates).toBe(2); // lithium by scanned mod ID, iris by file name
    expect(resolved.data.unresolvedSuspects).toEqual(["not-installed"]);
    expect(resolved.warnings?.join(" ")).toContain("not-installed");
    // Nothing resolves: every file is still inspected instead of a list of names that do not exist.
    const hinted = await mcp.callTool<{ totalCandidates: number; unresolvedSuspects: string[] }>("bisect_crashing_mods", { modsDir: mods, gameFamily: "minecraft", suspectMods: ["sodium-extra", "ghost"] });
    expect(hinted.data.totalCandidates).toBe(3); expect(hinted.data.unresolvedSuspects).toEqual(["sodium-extra", "ghost"]);
    expect(hinted.warnings?.join(" ")).toContain("All candidates were inspected");
  });

  it("omits unset arguments from the workflow prompts instead of emitting placeholders", () => {
    const text = (name: string, args: Record<string, string> = {}) => buildWorkflowPromptMessages(name, args).messages.map((message) => message.content.text).join("\n");
    for (const name of ["triage-crash", "safe-mod-upgrade", "clone-staging-to-prod", "tune-server-performance"]) {
      expect(text(name), name).not.toMatch(/auto-detect|target-instance|<[a-z-]+>|"undefined"|'undefined'/);
    }
    const triage = text("triage-crash", { instanceId: "inst-7", modsDir: "D:/srv/mods", logPath: " " });
    expect(triage).toContain('instanceId="inst-7"'); expect(triage).toContain('modsDir="D:/srv/mods"');
    expect(triage).not.toContain("gameFamily="); expect(triage).not.toContain('logPath="');
    expect(triage).toContain("First establish the real logPath");
  });
});
