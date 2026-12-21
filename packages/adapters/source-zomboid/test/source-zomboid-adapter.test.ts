import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  SourceZomboidAdapter,
  SOURCE_ZOMBOID_LOG_RULES,
} from "../src/index.js";

describe("SourceZomboidAdapter (@amp-manager/adapter-source-zomboid)", () => {
  let adapter: SourceZomboidAdapter;
  let tempDir: string;

  beforeEach(() => {
    adapter = new SourceZomboidAdapter();
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "amp-source-zomboid-test-"));
  });

  afterEach(() => {
    if (tempDir && fs.existsSync(tempDir)) {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  // ==========================================================================
  // 1. Metadata & matchesInstance
  // ==========================================================================
  describe("metadata & matchesInstance", () => {
    it("exposes expected adapter id, displayName, and supportedAmpModules", () => {
      expect(adapter.id).toBe("source-zomboid");
      expect(adapter.displayName).toBe(
        "Source, Project Zomboid & Rust (Oxide/uMod/Workshop) Servers"
      );
      expect(adapter.supportedAmpModules).toEqual([
        "srcdsModule",
        "GenericModule",
        "Rust",
        "ProjectZomboid",
      ]);
      expect(SOURCE_ZOMBOID_LOG_RULES.length).toBeGreaterThanOrEqual(8);
    });

    it("matches Project Zomboid, Rust, CS2, Garry's Mod, DayZ, Arma 3, TF2, and srcds instances", () => {
      expect(
        adapter.matchesInstance({
          module: "ProjectZomboid",
          friendlyName: "PZ Knox County Co-op",
        })
      ).toBe(true);

      expect(
        adapter.matchesInstance({
          module: "GenericModule",
          applicationName: "Project Zomboid Dedicated Server",
        })
      ).toBe(true);

      expect(
        adapter.matchesInstance({
          module: "Rust",
          friendlyName: "Rust 2x Vanilla + Oxide",
        })
      ).toBe(true);

      expect(
        adapter.matchesInstance({
          module: "GenericModule",
          templateName: "Counter-Strike 2 Dedicated",
          friendlyName: "CS2 Retakes",
        })
      ).toBe(true);

      expect(
        adapter.matchesInstance({
          module: "srcdsModule",
          friendlyName: "Garry's Mod DarkRP Server",
        })
      ).toBe(true);

      expect(
        adapter.matchesInstance({
          module: "GenericModule",
          friendlyName: "DayZ Chernarus Survival",
        })
      ).toBe(true);

      expect(
        adapter.matchesInstance({
          module: "GenericModule",
          friendlyName: "Arma 3 Milsim Operations",
        })
      ).toBe(true);

      expect(
        adapter.matchesInstance({
          module: "srcdsModule",
          applicationName: "Team Fortress 2",
        })
      ).toBe(true);
    });

    it("does not match unrelated Minecraft or Unreal Engine instances", () => {
      expect(
        adapter.matchesInstance({
          module: "MinecraftModule",
          friendlyName: "All The Mods 9",
        })
      ).toBe(false);

      expect(
        adapter.matchesInstance({
          module: "GenericModule",
          friendlyName: "Palworld Dedicated Server",
        })
      ).toBe(false);
    });
  });

  // ==========================================================================
  // 2. parseLogs (Project Zomboid, Rust Oxide, Source Engine / SourceMod)
  // ==========================================================================
  describe("parseLogs", () => {
    it("parses Project Zomboid Workshop mismatch, missing require= mod, Lua KahluaThread stack traces, and lots_ chunk conflicts", () => {
      const pzLog = [
        "LOG  : General     , 1728900001000> 1728900001000> znet: Server WorkshopItem version!=Client (2800112233)",
        "ERROR: General     , 1728900002000> Mod \"BritaWeaponPack\" requires \"Arsenal(26)GunFighter\" (require=Arsenal(26)GunFighter not found)",
        "ERROR: General     , 1728900003000> ExceptionLogger.logException> Exception thrown java.lang.RuntimeException: attempted index: getPlayer of non-table: null at KahluaThread.tableget line:1689.",
        "LOG  : Lua         , 1728900003001> -----------------------------------------",
        "LOG  : Lua         , 1728900003002> STACK TRACE",
        "LOG  : Lua         , 1728900003003> -----------------------------------------",
        "LOG  : Lua         , 1728900003004> function: onZombieDead -- file: BritaWeaponServer.lua line # 148 | MOD: BritaWeaponPack",
        "ERROR: General     , 1728900004000> IsoChunk: overlapping lots in lots_Muldraugh_KY_30_25.bin - map_meta.bin corrupt",
      ].join("\n");

      const report = adapter.parseLogs(pzLog, "DebugLog-server.txt");

      expect(report.gameFamily).toBe("source-zomboid");
      expect(report.summary.totalErrors).toBeGreaterThanOrEqual(4);
      expect(report.summary.requiresImmediateAction).toBe(true);

      const categories = report.rootCauses.map((rc) => rc.category);
      expect(categories).toContain("WorkshopSync");
      expect(categories).toContain("Dependency");
      expect(categories).toContain("ClassLoading");
      expect(categories).toContain("SaveCorruption");

      const workshopRc = report.rootCauses.find(
        (rc) => rc.category === "WorkshopSync"
      );
      expect(workshopRc?.affectedModsOrPlugins).toContain("2800112233");

      const luaEntry = report.entries.find((e) =>
        e.message.includes("KahluaThread")
      );
      expect(luaEntry).toBeDefined();
      expect(luaEntry?.stackTrace).toContain("BritaWeaponServer.lua");

      const luaRc = report.rootCauses.find(
        (rc) => rc.category === "ClassLoading"
      );
      expect(luaRc?.affectedModsOrPlugins).toContain("BritaWeaponPack");
    });

    it("parses Rust Oxide/uMod/Carbon C# compilation errors, hook time warnings, and SteamAuth/EAC failures", () => {
      const rustLog = [
        "(14:22:10) | [Oxide] 14:22 [Error] Error while compiling: GatherManager.cs(88,24): error CS0246: The type or namespace name 'Dispenser' could not be found",
        "(14:22:15) | [Oxide] 14:22 [Warning] Calling hook 'OnEntityTakeDamage' on plugin 'TruePVE v2.1.0' took 485ms",
        "(14:22:20) | [Carbon] 14:22 [Error] SteamAuth Failed: AuthTicketCanceled for client 76561198000000001",
      ].join("\n");

      const report = adapter.parseLogs(rustLog, "oxide_2026-10-14.txt", true);

      expect(report.gameFamily).toBe("source-zomboid");
      expect(report.summary.totalErrors).toBe(2);
      expect(report.summary.totalWarnings).toBe(1);

      const compileRc = report.rootCauses.find(
        (rc) => rc.category === "PluginCompile"
      );
      expect(compileRc).toBeDefined();
      expect(compileRc?.affectedModsOrPlugins).toContain("GatherManager");
      expect(compileRc?.affectedModsOrPlugins).toContain("TruePVE");

      const networkRc = report.rootCauses.find(
        (rc) => rc.category === "Network"
      );
      expect(networkRc).toBeDefined();

      // Verify includeWarnings=false filters out the Hook time warning entry
      const errorsOnlyReport = adapter.parseLogs(
        rustLog,
        "oxide_2026-10-14.txt",
        false
      );
      expect(errorsOnlyReport.entries.every((e) => e.level !== "WARN")).toBe(
        true
      );
    });

    it("parses Source Engine (srcds) SourceMod extension failures, missing VPK/map errors, and Garry's Mod Lua errors", () => {
      const sourceLog = [
        'L 10/14/2026 - 12:00:01: [SM] Unable to load extension "bintools.ext": Failed to locate symbol',
        "L 10/14/2026 - 12:00:02: [SM] Unable to load plugin \"adminmenu.smx\": Native \"BfWriteByte\" was not found",
        "L 10/14/2026 - 12:00:03: CModelLoader::Map_IsValid: No such map 'maps/de_custom_cache.bsp'",
        "L 10/14/2026 - 12:00:04: [ERROR] addons/darkrpmodification/lua/darkrp_modules/hud/cl_hud.lua:52: attempt to index local 'ply' (a nil value)",
      ].join("\n");

      const report = adapter.parseLogs(sourceLog, "console.log");

      expect(report.gameFamily).toBe("source-zomboid");
      expect(report.summary.totalErrors).toBe(4);

      const classLoadingRc = report.rootCauses.find(
        (rc) => rc.category === "ClassLoading"
      );
      expect(classLoadingRc).toBeDefined();
      expect(classLoadingRc?.affectedModsOrPlugins).toContain("bintools");
      expect(classLoadingRc?.affectedModsOrPlugins).toContain("adminmenu");
      expect(classLoadingRc?.affectedModsOrPlugins).toContain(
        "darkrpmodification"
      );

      const configRc = report.rootCauses.find(
        (rc) => rc.category === "Config"
      );
      expect(configRc).toBeDefined();
      expect(configRc?.affectedModsOrPlugins).toContain("de_custom_cache");
    });
  });

  // ==========================================================================
  // 3. detectConflicts & resolveConflicts (Project Zomboid mod.info & Rust Oxide .cs)
  // ==========================================================================
  describe("detectConflicts & resolveConflicts", () => {
    it("detects missing require= dependencies, overlapping tiledef= ID numbers, and duplicate mod IDs in Project Zomboid mod.info files", async () => {
      const modADir = path.join(tempDir, "ModA_Tiles_v1");
      const modBDir = path.join(tempDir, "ModB_Tiles_v1");
      const modADupDir = path.join(tempDir, "ModA_Tiles_v2");

      fs.mkdirSync(modADir, { recursive: true });
      fs.mkdirSync(modBDir, { recursive: true });
      fs.mkdirSync(modADupDir, { recursive: true });

      fs.writeFileSync(
        path.join(modADir, "mod.info"),
        [
          "name=Knox Custom Tiles A",
          "id=KnoxTilesA",
          "modversion=1.0.0",
          "require=Tsarslib,MissingFrameworkMod",
          "pack=KnoxPackA",
          "tiledef=KnoxTiles 1542",
        ].join("\n"),
        "utf-8"
      );

      fs.writeFileSync(
        path.join(modBDir, "mod.info"),
        [
          "name=Louisville Overhaul Tiles",
          "id=LouisvilleTiles",
          "modversion=1.2.0",
          "tiledef=LouisvilleCustom 1542",
        ].join("\n"),
        "utf-8"
      );

      // Install Tsarslib so only MissingFrameworkMod is missing, plus create a newer duplicate of KnoxTilesA
      const tsarsDir = path.join(tempDir, "Tsarslib");
      fs.mkdirSync(tsarsDir, { recursive: true });
      fs.writeFileSync(
        path.join(tsarsDir, "mod.info"),
        ["name=Tsar's Common Library", "id=Tsarslib", "modversion=2.0.0"].join(
          "\n"
        ),
        "utf-8"
      );

      fs.writeFileSync(
        path.join(modADupDir, "mod.info"),
        [
          "name=Knox Custom Tiles A",
          "id=KnoxTilesA",
          "modversion=2.0.0",
          "require=Tsarslib",
        ].join("\n"),
        "utf-8"
      );

      const report = await adapter.detectConflicts(tempDir);

      expect(report.gameFamily).toBe("source-zomboid");
      expect(report.totalScanned).toBe(4);
      expect(report.hasBlockingIssues).toBe(true);

      // 1. Missing dependency (MissingFrameworkMod)
      const missingDep = report.conflicts.find(
        (c) =>
          c.type === "missing_dependency" &&
          c.missingDependencyId === "MissingFrameworkMod"
      );
      expect(missingDep).toBeDefined();
      expect(missingDep?.modIds).toContain("KnoxTilesA");

      // 2. Overlapping tiledef=1542 collision
      const tiledefConflict = report.conflicts.find((c) =>
        c.description.includes("tiledef=1542")
      );
      expect(tiledefConflict).toBeDefined();
      expect(tiledefConflict?.modIds).toEqual(
        expect.arrayContaining(["KnoxTilesA", "LouisvilleTiles"])
      );

      // 3. Duplicate ID (KnoxTilesA v1.0.0 vs v2.0.0)
      const dupConflict = report.conflicts.find(
        (c) => c.type === "duplicate_id" && c.modIds.includes("KnoxTilesA")
      );
      expect(dupConflict).toBeDefined();

      // Test dryRun resolution first
      const dryRunResult = await adapter.resolveConflicts(
        report,
        "keep_newest",
        { dryRun: true }
      );
      expect(dryRunResult.dryRun).toBe(true);
      // keep_newest only chooses between copies of KnoxTilesA; the tiledef collision is two maps.
      expect(dryRunResult.resolvedConflicts).toBe(1);
      expect(fs.existsSync(modADir)).toBe(true);
      expect(fs.existsSync(modBDir)).toBe(true);

      // Test live resolution into CONFLICTS/<sessionId>
      const liveResult = await adapter.resolveConflicts(report, "keep_newest");
      expect(liveResult.dryRun).toBe(false);
      expect(liveResult.quarantineDir).toContain("CONFLICTS");
      // Older KnoxTilesA v1.0.0 should be quarantined, v2.0.0 kept
      expect(fs.existsSync(modADir)).toBe(false);
      expect(fs.existsSync(modADupDir)).toBe(true);
      // The colliding tiledef map is never deleted by a keep_* policy
      expect(fs.existsSync(modBDir)).toBe(true);
      expect(liveResult.remainingConflicts.some((c) => c.type === "mixin_collision")).toBe(true);
      // Missing dependency remains in remainingConflicts since keep_newest cannot install dependencies
      expect(
        liveResult.remainingConflicts.some(
          (c) => c.type === "missing_dependency"
        )
      ).toBe(true);
    });

    it("detects duplicate Rust Oxide .cs [Info(...)] plugins and C# syntax/header issues, and quarantines them", async () => {
      const pluginsDir = path.join(tempDir, "oxide", "plugins");
      fs.mkdirSync(pluginsDir, { recursive: true });

      const gatherOld = path.join(pluginsDir, "GatherManager_old.cs");
      const gatherNew = path.join(pluginsDir, "GatherManager.cs");
      const brokenPlugin = path.join(pluginsDir, "BrokenPlugin.cs");

      fs.writeFileSync(
        gatherOld,
        `
using Oxide.Core.Plugins;
namespace Oxide.Plugins
{
    [Info("Gather Manager", "Mughisi", "2.2.70")]
    class GatherManager : RustPlugin
    {
        void Init() {}
    }
}
`,
        "utf-8"
      );

      fs.writeFileSync(
        gatherNew,
        `
using Oxide.Core.Plugins;
namespace Oxide.Plugins
{
    [Info("Gather Manager", "Mughisi", "2.2.78")]
    class GatherManager : RustPlugin
    {
        void Init() {}
    }
}
`,
        "utf-8"
      );

      // Broken plugin: missing [Info(...)] attribute and unbalanced braces
      fs.writeFileSync(
        brokenPlugin,
        `
namespace Oxide.Plugins
{
    class BrokenPlugin : RustPlugin
    {
        void OnServerInitialized() {
`,
        "utf-8"
      );

      const report = await adapter.detectConflicts(tempDir);

      expect(report.totalScanned).toBe(3);
      expect(report.hasBlockingIssues).toBe(true);

      const dupConflict = report.conflicts.find(
        (c) => c.type === "duplicate_id" && c.modIds.includes("GatherManager")
      );
      expect(dupConflict).toBeDefined();

      const syntaxConflict = report.conflicts.find(
        (c) =>
          c.type === "corrupt_archive" && c.modIds.includes("BrokenPlugin")
      );
      expect(syntaxConflict).toBeDefined();
      expect(syntaxConflict?.description).toContain("[Info");

      // keep_newest acts on the duplicate only: the syntax check is a heuristic.
      const resolution = await adapter.resolveConflicts(report, "keep_newest");
      expect(resolution.resolvedConflicts).toBe(1);
      expect(fs.existsSync(gatherOld)).toBe(false);
      expect(fs.existsSync(brokenPlugin)).toBe(true);
      expect(fs.existsSync(gatherNew)).toBe(true);
      expect(resolution.movedFiles.length).toBe(1);
      expect(resolution.remainingConflicts.map((c) => c.type)).toEqual(["corrupt_archive"]);

      const explicit = await adapter.resolveConflicts(report, "quarantine_all_conflicting");
      expect(fs.existsSync(brokenPlugin)).toBe(false);
      expect(fs.existsSync(gatherNew)).toBe(true);
      expect(explicit.movedFiles.map((m) => m.from)).toEqual([brokenPlugin]);
    });
  });

  // ==========================================================================
  // 4. validateSave (Project Zomboid, Rust, DayZ)
  // ==========================================================================
  describe("validateSave", () => {
    it("validates Project Zomboid multiplayer saves (map_meta.bin + players.db + map_t.bin)", async () => {
      const pzSaveDir = path.join(tempDir, "Saves", "Multiplayer", "servertest");
      fs.mkdirSync(pzSaveDir, { recursive: true });

      // Missing map_meta.bin and players.db initially
      const invalidResult = await adapter.validateSave(pzSaveDir);
      expect(invalidResult.valid).toBe(false);
      expect(invalidResult.detectedSaveFormat).toBe("project-zomboid");
      expect(invalidResult.issues.length).toBeGreaterThanOrEqual(2);

      // Write valid map_meta.bin, map_t.bin, and players.db
      fs.writeFileSync(
        path.join(pzSaveDir, "map_meta.bin"),
        Buffer.from("PZ_MAP_META_VALID_HEADER_12345678")
      );
      fs.writeFileSync(
        path.join(pzSaveDir, "map_t.bin"),
        Buffer.from("PZ_MAP_TIME_VALID_HEADER_12345678")
      );
      fs.writeFileSync(
        path.join(pzSaveDir, "players.db"),
        Buffer.from("SQLite format 3\0player_data_records")
      );

      const validResult = await adapter.validateSave(pzSaveDir);
      expect(validResult.valid).toBe(true);
      expect(validResult.issues).toHaveLength(0);
      expect(validResult.detectedSaveFormat).toBe("project-zomboid");
    });

    it("validates Rust procedural map saves (.sav and directory with .sav + .map)", async () => {
      const rustSaveDir = path.join(tempDir, "server", "my_server_identity");
      fs.mkdirSync(rustSaveDir, { recursive: true });

      const savFile = path.join(
        rustSaveDir,
        "proceduralmap.4000.123456.256.sav"
      );
      const mapFile = path.join(rustSaveDir, "proceduralmap.4000.123456.map");

      fs.writeFileSync(savFile, Buffer.from("SAV_BINARY_DATA_PAYLOAD"));
      fs.writeFileSync(mapFile, Buffer.from("MAP_TERRAIN_PAYLOAD"));

      const dirValidation = await adapter.validateSave(rustSaveDir);
      expect(dirValidation.valid).toBe(true);
      expect(dirValidation.detectedSaveFormat).toBe("rust");

      const fileValidation = await adapter.validateSave(savFile);
      expect(fileValidation.valid).toBe(true);
      expect(fileValidation.detectedSaveFormat).toBe("rust");

      // Empty .sav file should fail validation
      const emptySav = path.join(tempDir, "corrupt.sav");
      fs.writeFileSync(emptySav, Buffer.alloc(0));
      const emptyResult = await adapter.validateSave(emptySav);
      expect(emptyResult.valid).toBe(false);
      expect(emptyResult.issues[0]).toContain("empty");
    });
  });

  // ==========================================================================
  // 5. validateConfig (Project Zomboid servertest.ini, SandboxVars.lua, Source server.cfg)
  // ==========================================================================
  describe("validateConfig", () => {
    it("validates Project Zomboid servertest.ini Mods= and WorkshopItems= semicolon lists", async () => {
      const validIni = [
        "PVP=false",
        "PauseEmpty=true",
        "MaxPlayers=32",
        "DefaultPort=16261",
        "UDPPort=16262",
        "Mods=Tsarslib;Brita;ModOptions",
        "WorkshopItems=2800000001;2800000002;2800000003",
      ].join("\n");

      const validReport = await adapter.validateConfig(
        "servertest.ini",
        validIni
      );
      expect(validReport.valid).toBe(true);
      expect(validReport.issues).toHaveLength(0);

      // Malformed Mods= (trailing semicolon + duplicate ID) and malformed WorkshopItems= (non-numeric ID + trailing semicolon + duplicate)
      const malformedIni = [
        "MaxPlayers=32",
        "DefaultPort=16261",
        "Mods=Tsarslib;Brita;Tsarslib;",
        "WorkshopItems=2800000001;invalid_id;2800000001;",
      ].join("\n");

      const invalidReport = await adapter.validateConfig(
        "servertest.ini",
        malformedIni
      );
      expect(invalidReport.valid).toBe(false);

      const modsIssue = invalidReport.issues.find((i) => i.key === "Mods");
      expect(modsIssue).toBeDefined();
      expect(modsIssue?.suggestedValue).toBe("Tsarslib;Brita");

      const wsIssue = invalidReport.issues.find(
        (i) => i.key === "WorkshopItems"
      );
      expect(wsIssue).toBeDefined();
      expect(wsIssue?.suggestedValue).toBe("2800000001");
    });

    it("validates Project Zomboid SandboxVars.lua syntax and schema constraints", async () => {
      const validLua = `
SandboxVars = {
    VERSION = 5,
    Zombies = 4,
    Distribution = 1,
    DayLength = 3,
    StartYear = 1,
    StartMonth = 7,
    StartDay = 9,
    StartTime = 2,
    ZombieLore = {
        Speed = 2,
        Strength = 2,
    }
}
`;
      const validReport = await adapter.validateConfig(
        "servertest_SandboxVars.lua",
        validLua
      );
      expect(validReport.valid).toBe(true);
      expect(validReport.format).toBe("lua");
      expect(validReport.issues).toHaveLength(0);

      const invalidLua = `
SandboxVars = {
    VERSION = 5,
    Zombies = 99,
    StartMonth = 15,
`;
      const invalidReport = await adapter.validateConfig(
        "servertest_SandboxVars.lua",
        invalidLua
      );
      expect(invalidReport.valid).toBe(false);
      expect(invalidReport.issues.length).toBeGreaterThan(0);
    });

    it("validates Source Engine server.cfg files", async () => {
      const validCfg = [
        'hostname "CS2 Competitive Server"',
        "sv_cheats 0",
        "sv_lan 0",
        'rcon_password "supersecret"',
      ].join("\n");

      const report = await adapter.validateConfig("server.cfg", validCfg);
      expect(report.valid).toBe(true);
      expect(report.parsedData.hostname).toBe("CS2 Competitive Server");
      expect(report.parsedData.sv_cheats).toBe(0);
    });
  });

  // ==========================================================================
  // 6. checkModUpdates (uMod & Steam Workshop API)
  // ==========================================================================
  describe("checkModUpdates", () => {
    it("queries uMod JSON endpoint for Oxide plugins and Steam Workshop API for Zomboid mods", async () => {
      const mockFetch = vi.fn(async (url: string | URL | Request) => {
        const urlStr = String(url);
        if (urlStr.includes("umod.org/plugins/gather-manager.json")) {
          return {
            ok: true,
            json: async () => ({
              latest_release_version: "2.2.80",
              download_url: "https://umod.org/plugins/GatherManager.cs",
            }),
          } as Response;
        }
        return {
          ok: true,
          json: async () => ({
            response: {
              // What Steam really returns: a result code and an update time, no version.
              publishedfiledetails: [
                {
                  publishedfileid: "2800000001",
                  result: 1,
                  time_updated: 1731000000,
                  file_url: "https://steamworkshop.example/2800000001.zip",
                },
              ],
            },
          }),
        } as Response;
      });

      const customAdapter = new SourceZomboidAdapter({
        fetchImpl: mockFetch as unknown as typeof fetch,
      });

      // Installed copy written before the Workshop item was last updated.
      const britaDir = path.join(tempDir, "mods", "Brita");
      fs.mkdirSync(britaDir, { recursive: true });
      const britaInfo = path.join(britaDir, "mod.info");
      fs.writeFileSync(britaInfo, "name=Brita's Weapon Pack\nid=Brita\n");
      fs.utimesSync(britaInfo, 1700000000, 1700000000);

      const updates = await customAdapter.checkModUpdates([
        {
          id: "GatherManager",
          name: "Gather Manager",
          version: "2.2.75",
          fileName: "GatherManager.cs",
          filePath: "/oxide/plugins/GatherManager.cs",
          sizeBytes: 1024,
          sha256: "abc",
          loader: "oxide",
          environment: "server_only",
          dependencies: [],
        },
        {
          id: "2800000001",
          name: "Brita's Weapon Pack",
          version: "2.1.0",
          fileName: "Brita",
          filePath: britaDir,
          sizeBytes: 4096,
          sha256: "def",
          loader: "zomboid",
          environment: "both",
          dependencies: [],
        },
      ]);

      expect(updates).toHaveLength(2);
      expect(updates[0]).toEqual({
        modId: "GatherManager",
        currentVersion: "2.2.75",
        latestVersion: "2.2.80",
        updateAvailable: true,
        downloadUrl: "https://umod.org/plugins/GatherManager.cs",
        status: "ok",
      });
      // Workshop items have no version: the item's update time is compared with the install time.
      expect(updates[1]).toEqual({
        modId: "2800000001",
        currentVersion: "2.1.0",
        latestVersion: "1731000000",
        updateAvailable: true,
        downloadUrl: "https://steamworkshop.example/2800000001.zip",
        status: "ok",
      });
    });
  });
});
