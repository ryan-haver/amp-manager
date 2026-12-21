import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createAmpMcpServer } from "../src/index.js";
import type { AmpClient } from "@amp-manager/amp-client";
import { buildRawZip, rawEntry } from "../../adapters/minecraft/test/review-helpers.js";

function createMockJarBuffer(entries: Record<string, string | Buffer>): Buffer {
  return buildRawZip(Object.entries(entries).map(([name, content]) => rawEntry(name, content)));
}

describe("Multi-game end-to-end MCP server verification across all 5 adapter families", () => {
  let root: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "amp-multi-game-e2e-"));
    vi.stubEnv("AMP_API_URL", "");
    vi.stubEnv("AMP_STATE_DIR", path.join(root, "state"));
    vi.stubEnv("AMP_CREDENTIALS_SECRET", "e2e-test-credentials-secret-key-0123456789");
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    fs.rmSync(root, { recursive: true, force: true });
  });

  function mkDir(...parts: string[]): string {
    const dir = path.join(root, ...parts);
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  }

  function writeFile(rel: string, content: string | Buffer): string {
    const full = path.join(root, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
    return full;
  }

  function mcpWithInstances(instances: Array<Record<string, unknown>>) {
    const ampClient = {
      getApiUrl: () => "https://amp.example.invalid",
      listInstances: async () => instances,
      getStatus: async () => ({ appState: "Ready" }),
      getConsoleUpdates: async () => ({ entries: [] }),
    } as unknown as AmpClient;
    return createAmpMcpServer({
      ampClient,
      profilesFilePath: path.join(root, "profiles.json"),
    });
  }

  it("resolves all 5 game families accurately through amp_list_instances across official AMP modules and GenericModule titles", async () => {
    const mcp = mcpWithInstances([
      { instanceId: "mc-1", instanceName: "Survival01", friendlyName: "Survival", module: "Minecraft", moduleDisplayName: "Minecraft Java", running: true, appState: "Ready", port: 25565 },
      { instanceId: "ue-1", instanceName: "PalworldServer01", friendlyName: "Palworld", module: "GenericModule", moduleDisplayName: "Palworld", running: true, appState: "Ready", port: 8211 },
      { instanceId: "ue-2", instanceName: "Ark01", friendlyName: "ARK", module: "ARKModule", moduleDisplayName: "ARKModule", running: false, appState: "Stopped", port: 7777 },
      { instanceId: "bep-1", instanceName: "ValheimPlus01", friendlyName: "Valheim", module: "GenericModule", moduleDisplayName: "Valheim", running: true, appState: "Ready", port: 2456 },
      { instanceId: "bep-2", instanceName: "SevenDays01", friendlyName: "7DTD", module: "SevenDaysModule", moduleDisplayName: "SevenDaysModule", running: false, appState: "Stopped", port: 26900 },
      { instanceId: "sz-1", instanceName: "Rust01", friendlyName: "Rust", module: "RustModule", moduleDisplayName: "RustModule", running: true, appState: "Ready", port: 28015 },
      { instanceId: "sz-2", instanceName: "Zomboid01", friendlyName: "Project Zomboid", module: "GenericModule", moduleDisplayName: "Project Zomboid", running: false, appState: "Stopped", port: 16261 },
      { instanceId: "gen-1", instanceName: "Factorio01", friendlyName: "Factorio", module: "GenericModule", moduleDisplayName: "Factorio", running: true, appState: "Ready", port: 34197 },
      { instanceId: "gen-2", instanceName: "BeamMP01", friendlyName: "BeamMP", module: "GenericModule", moduleDisplayName: "BeamMP", running: false, appState: "Stopped", port: 30814 },
    ]);

    const res = await mcp.callTool<{ instances: Array<{ instanceId: string; gameFamily: string }> }>("amp_list_instances", {});
    expect(res.ok).toBe(true);
    const byId = Object.fromEntries(res.data!.instances.map((i) => [i.instanceId, i.gameFamily]));
    expect(byId).toEqual({
      "mc-1": "minecraft",
      "ue-1": "steam-ue",
      "ue-2": "steam-ue",
      "bep-1": "bepinex",
      "bep-2": "bepinex",
      "sz-1": "source-zomboid",
      "sz-2": "source-zomboid",
      "gen-1": "generic-amp",
      "gen-2": "generic-amp",
    });
  });

  it("Steam/UE E2E (Palworld + Unreal paks + Conan/Enshrouded saves): validates Palworld GameUserSettings.ini, avoids false pakchunk conflicts, and backs up saves", async () => {
    const mcp = createAmpMcpServer({ profilesFilePath: path.join(root, "profiles.json") });

    // 1. Palworld GameUserSettings.ini must validate cleanly (no ARK-only [ServerSettings] failure)
    const palGus = writeFile("palworld/Pal/Saved/Config/LinuxServer/GameUserSettings.ini", [
      "[/Script/Pal.PalGameLocalSettings]",
      "AudioSettings=(Master=1.000000)",
      "bUseVSync=False",
    ].join("\n") + "\n");
    const gusInspect = await mcp.callTool<{ valid: boolean }>("inspect_config", { filePath: palGus });
    expect(gusInspect.ok).toBe(true);
    expect(gusInspect.nextSuggestedActions?.[0]?.suggestedArgs?.gameFamily).toBe("steam-ue");
    expect(gusInspect.data?.valid).toBe(true);

    // 2. Distinct pakchunk1/pakchunk2 and base + _P patch must not produce false duplicate conflicts
    const paksDir = mkDir("palworld/Pal/Content/Paks");
    writeFile("palworld/Pal/Content/Paks/pakchunk1-Windows.pak", Buffer.alloc(64, 0x50));
    writeFile("palworld/Pal/Content/Paks/pakchunk2-Windows.pak", Buffer.alloc(64, 0x51));
    writeFile("palworld/Pal/Content/Paks/MyMod.pak", Buffer.alloc(64, 0x52));
    writeFile("palworld/Pal/Content/Paks/MyMod_P.pak", Buffer.alloc(64, 0x53));
    const pakReport = await mcp.callTool<{ gameFamily: string; conflicts: Array<{ type: string }>; hasBlockingIssues: boolean }>(
      "detect_conflicts",
      { modsDir: paksDir }
    );
    expect(pakReport.ok).toBe(true);
    expect(pakReport.data?.gameFamily).toBe("steam-ue");
    expect(pakReport.data?.hasBlockingIssues).toBe(false);

    // 2b. Satisfactory nested Mods/<Plugin>/*.uplugin directory routes to steam-ue automatically
    const satMods = mkDir("satisfactory/FactoryGame/Mods");
    writeFile("satisfactory/FactoryGame/Mods/SmartFoundations/SmartFoundations.uplugin", JSON.stringify({
      FileVersion: 3, FriendlyName: "SmartFoundations", SemVersion: "1.0.0",
    }));
    const satReport = await mcp.callTool<{ gameFamily: string }>("detect_conflicts", { modsDir: satMods });
    expect(satReport.ok).toBe(true);
    expect(satReport.data?.gameFamily).toBe("steam-ue");

    // 3. Conan Exiles game.db save backup detects steam-ue (not bepinex)
    const conanSave = mkDir("conan/Saved");
    writeFile("conan/Saved/game.db", Buffer.concat([Buffer.from("SQLite format 3\0"), Buffer.alloc(128, 1)]));
    const backupRes = await mcp.callTool<{ manifest: { gameFamily: string } }>("backup_save", {
      sourcePath: conanSave,
      backupDir: mkDir("backups/conan"),
    });
    expect(backupRes.ok).toBe(true);
    expect(backupRes.data?.manifest.gameFamily).toBe("steam-ue");
  });

  it("BepInEx E2E (Valheim r2modman + V Rising JSON configs + 7DTD): routes nested mod dirs, validates V Rising JSON & 7DTD XML, and routes saves accurately", async () => {
    const mcp = createAmpMcpServer({ profilesFilePath: path.join(root, "profiles.json") });

    // 1. V Rising ServerHostSettings.json validates cleanly and patches + rolls back through MCP
    const vrisingCfg = writeFile("vrising/Settings/ServerHostSettings.json", JSON.stringify({
      Name: "V Rising Test",
      Port: 9876,
      QueryPort: 9877,
      MaxConnectedUsers: 20,
    }, null, 2) + "\n");
    const vrInspect = await mcp.callTool<{ valid: boolean }>("inspect_config", { filePath: vrisingCfg });
    expect(vrInspect.ok).toBe(true);
    expect(vrInspect.nextSuggestedActions?.[0]?.suggestedArgs?.gameFamily).toBe("bepinex");
    expect(vrInspect.data?.valid).toBe(true);

    const vrPatch = await mcp.callTool("patch_config", {
      filePath: vrisingCfg,
      updates: { MaxConnectedUsers: 32 },
    });
    expect(vrPatch.ok).toBe(true);
    expect(vrPatch.actionId).toBeTruthy();
    expect(JSON.parse(fs.readFileSync(vrisingCfg, "utf8")).MaxConnectedUsers).toBe(32);

    const vrRollback = await mcp.callTool("rollback_action", { actionId: vrPatch.actionId! });
    expect(vrRollback.ok).toBe(true);
    expect(JSON.parse(fs.readFileSync(vrisingCfg, "utf8")).MaxConnectedUsers).toBe(20);

    // 2. Valheim r2modman nested plugins dir (without "bepinex" in path) resolves to bepinex automatically
    const valheimPlugins = mkDir("valheim/r2modman-plugins");
    writeFile("valheim/r2modman-plugins/ValheimModding-Jotunn/manifest.json", JSON.stringify({
      name: "Jotunn",
      version_number: "2.20.0",
      dependencies: ["denikson-BepInExPack_Valheim-5.4.2202"],
    }));
    writeFile("valheim/r2modman-plugins/ValheimModding-Jotunn/Jotunn.dll", Buffer.concat([Buffer.from("MZ"), Buffer.alloc(64, 0)]));
    const valScan = await mcp.callTool<{ gameFamily: string; totalScanned: number }>("detect_conflicts", {
      modsDir: valheimPlugins,
    });
    expect(valScan.ok).toBe(true);
    expect(valScan.data?.gameFamily).toBe("bepinex");
    expect(valScan.data?.totalScanned).toBeGreaterThanOrEqual(1);

    // 3. 7DTD Mods/ + serverconfig.xml + save dir (with Region/ + main.ttw) all route to bepinex (not minecraft)
    const sdtdMods = mkDir("7dtd/Mods");
    writeFile("7dtd/Mods/0-SCore/ModInfo.xml", '<xml><Name value="0-SCore"/><Version value="2.0.0"/></xml>');
    const sdtdScan = await mcp.callTool<{ gameFamily: string }>("detect_conflicts", { modsDir: sdtdMods });
    expect(sdtdScan.ok).toBe(true);
    expect(sdtdScan.data?.gameFamily).toBe("bepinex");

    const sdtdSave = mkDir("7dtd/Saves/Navezgane/MyGame");
    mkDir("7dtd/Saves/Navezgane/MyGame/Region");
    writeFile("7dtd/Saves/Navezgane/MyGame/main.ttw", Buffer.alloc(64, 2));
    const sdtdBackup = await mcp.callTool<{ manifest: { gameFamily: string } }>("backup_save", {
      sourcePath: sdtdSave,
      backupDir: mkDir("backups/7dtd"),
    });
    expect(sdtdBackup.ok).toBe(true);
    expect(sdtdBackup.data?.manifest.gameFamily).toBe("bepinex");

    // 4. V Rising compressed save routes to bepinex
    const vrSave = mkDir("vrising/Saves/v3/world1");
    writeFile("vrising/Saves/v3/world1/AutoSave_100.save.gz", zlib.gzipSync(Buffer.from("vrising-save-payload")));
    const vrBackup = await mcp.callTool<{ manifest: { gameFamily: string } }>("backup_save", {
      sourcePath: vrSave,
      backupDir: mkDir("backups/vrising"),
    });
    expect(vrBackup.ok).toBe(true);
    expect(vrBackup.data?.manifest.gameFamily).toBe("bepinex");
  });

  it("Source/Zomboid E2E (Project Zomboid B42 + Rust + DayZ): preserves B42 mods, allows spaces in Mods=, keeps tiledef safe under keep_newest, and routes Rust saves", async () => {
    const mcp = createAmpMcpServer({ profilesFilePath: path.join(root, "profiles.json") });

    // 1. PZ Build 42 dual mod.info + space-containing Mods= entry
    const pzMods = mkDir("zomboid/mods");
    writeFile("zomboid/mods/AuthenticZ/mod.info", "id=Authentic Z - Current\nname=Authentic Z\nmodversion=1.2.0\n");
    writeFile("zomboid/mods/AuthenticZ/42/mod.info", "id=Authentic Z - Current\nname=Authentic Z\nmodversion=1.2.0\n");
    writeFile("zomboid/mods/MapOne/mod.info", "id=MapOne\nname=Map One\ntiledef=shared 100\n");
    writeFile("zomboid/mods/MapTwo/mod.info", "id=MapTwo\nname=Map Two\ntiledef=shared 100\n");

    const pzScan = await mcp.callTool<{ gameFamily: string; conflicts: Array<{ type: string; modIds: string[] }> }>(
      "detect_conflicts",
      { modsDir: pzMods }
    );
    expect(pzScan.ok).toBe(true);
    expect(pzScan.data?.gameFamily).toBe("source-zomboid");
    // B42 variant must NOT trigger duplicate_id for Authentic Z
    expect(pzScan.data?.conflicts.some((c) => c.type === "duplicate_id" && c.modIds.includes("Authentic Z - Current"))).toBe(false);

    // keep_newest must NOT quarantine tiledef collisions
    const pzResolve = await mcp.callTool<{ resolution: { movedFiles: unknown[] } }>("resolve_conflicts", {
      modsDir: pzMods,
      policy: "keep_newest",
      dryRun: true,
    });
    expect(pzResolve.ok).toBe(true);
    expect(pzResolve.data?.resolution.movedFiles).toEqual([]);

    // PZ servertest.ini with spaces in Mods= validates cleanly
    const pzIni = writeFile("zomboid/servertest.ini", "Mods=Authentic Z - Current;MapOne\nWorkshopItems=2335368829;123456789\nMaxPlayers=16\n");
    const pzIniInspect = await mcp.callTool<{ valid: boolean }>("inspect_config", { filePath: pzIni });
    expect(pzIniInspect.ok).toBe(true);
    expect(pzIniInspect.nextSuggestedActions?.[0]?.suggestedArgs?.gameFamily).toBe("source-zomboid");
    expect(pzIniInspect.data?.valid).toBe(true);

    // 2. Rust save dir with .sav + .map routes to source-zomboid (not steam-ue)
    const rustSave = mkDir("rust/server/my_identity");
    writeFile("rust/server/my_identity/proceduralmap.4500.1.270.sav", Buffer.alloc(64, 3));
    writeFile("rust/server/my_identity/proceduralmap.4500.1.270.map", Buffer.alloc(64, 4));
    const rustBackup = await mcp.callTool<{ manifest: { gameFamily: string } }>("backup_save", {
      sourcePath: rustSave,
      backupDir: mkDir("backups/rust"),
    });
    expect(rustBackup.ok).toBe(true);
    expect(rustBackup.data?.manifest.gameFamily).toBe("source-zomboid");
  });

  it("Generic AMP E2E (Space Engineers .sbc + BeamMP + graceful check_mod_updates): patches XML .sbc, inventories BeamMP plugins, and warns cleanly on check_mod_updates", async () => {
    const mcp = createAmpMcpServer({ profilesFilePath: path.join(root, "profiles.json") });

    // 1. Space Engineers Sandbox.sbc detected as XML for inspect + patch + rollback
    const sbc = writeFile("space-engineers/Saves/World/Sandbox.sbc", [
      '<?xml version="1.0"?>',
      "<MyObjectBuilder_Checkpoint>",
      "  <SessionName>Orbital Outpost</SessionName>",
      "  <MaxPlayers>8</MaxPlayers>",
      "</MyObjectBuilder_Checkpoint>",
    ].join("\n") + "\n");
    const sbcInspect = await mcp.callTool<{ format: string; valid: boolean }>("inspect_config", { filePath: sbc });
    expect(sbcInspect.ok).toBe(true);
    expect(sbcInspect.data?.format).toBe("xml");
    expect(sbcInspect.data?.valid).toBe(true);

    const sbcPatch = await mcp.callTool<{ actionId: string }>("patch_config", {
      filePath: sbc,
      updates: { MaxPlayers: 16 },
    });
    expect(sbcPatch.ok).toBe(true);
    expect(fs.readFileSync(sbc, "utf8")).toContain("<MaxPlayers>16</MaxPlayers>");

    // 2. BeamMP Resources/Server/<Plugin>/main.lua inventoried cleanly and check_mod_updates returns graceful warning (no throw)
    const beamDir = mkDir("beammp/Resources/Server");
    writeFile("beammp/Resources/Server/CobaltEssentials/main.lua", 'function onInit() print("loaded") end\n');
    const beamScan = await mcp.callTool<{ gameFamily: string; totalScanned: number }>("detect_conflicts", { modsDir: beamDir });
    expect(beamScan.ok).toBe(true);
    expect(beamScan.data?.gameFamily).toBe("generic-amp");
    expect(beamScan.data?.totalScanned).toBeGreaterThanOrEqual(1);

    const beamUpdates = await mcp.callTool<{ checkedCount: number }>("check_mod_updates", {
      modsDir: beamDir,
      gameFamily: "generic-amp",
    });
    expect(beamUpdates.ok).toBe(true);
    expect(beamUpdates.warnings?.join(" ")).toContain("no update registry");
  });

  it("Minecraft E2E (NeoForge incompatible + optional dep + server.properties + save backup): full MCP tool chain", async () => {
    const mcp = createAmpMcpServer({ profilesFilePath: path.join(root, "profiles.json") });

    const mcMods = mkDir("minecraft/mods");
    writeFile("minecraft/mods/core-1.0.0.jar", createMockJarBuffer({
      "META-INF/neoforge.mods.toml": [
        '[[mods]]',
        'modId="coremod"',
        'version="1.0.0"',
        '[[dependencies.coremod]]',
        'modId="forbidden"',
        'type="incompatible"',
        'versionRange="[1.0,)"',
        '[[dependencies.coremod]]',
        'modId="optional_helper"',
        'type="optional"',
        'versionRange="[2.0,)"',
      ].join("\n"),
    }));
    writeFile("minecraft/mods/forbidden-1.2.0.jar", createMockJarBuffer({
      "META-INF/neoforge.mods.toml": '[[mods]]\nmodId="forbidden"\nversion="1.2.0"\n',
    }));
    writeFile("minecraft/mods/helper-1.0.0.jar", createMockJarBuffer({
      "META-INF/neoforge.mods.toml": '[[mods]]\nmodId="optional_helper"\nversion="1.0.0"\n',
    }));

    const mcScan = await mcp.callTool<{
      gameFamily: string;
      hasBlockingIssues: boolean;
      conflicts: Array<{ severity: string; description: string; recommendedAction: string }>;
    }>("detect_conflicts", { modsDir: mcMods });
    expect(mcScan.ok).toBe(true);
    expect(mcScan.data?.gameFamily).toBe("minecraft");
    expect(mcScan.data?.hasBlockingIssues).toBe(true);
    expect(mcScan.data?.conflicts.some((c) => c.severity === "High" && c.description.includes("incompatibility"))).toBe(true);
    expect(mcScan.data?.conflicts.some((c) => c.severity === "High" && c.description.includes("optional_helper"))).toBe(true);

    // Minecraft save backup detects minecraft
    const mcSave = mkDir("minecraft/world");
    writeFile("minecraft/world/level.dat", Buffer.alloc(64, 5));
    const mcBackup = await mcp.callTool<{ manifest: { gameFamily: string } }>("backup_save", {
      sourcePath: mcSave,
      backupDir: mkDir("backups/minecraft"),
    });
    expect(mcBackup.ok).toBe(true);
    expect(mcBackup.data?.manifest.gameFamily).toBe("minecraft");
  });
});
