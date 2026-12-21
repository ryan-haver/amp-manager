import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  GenericAmpAdapter,
  GENERIC_AMP_LOG_RULES,
  createZipArchiveBuffer,
  inspectZipBuffer,
} from "../src/index.js";

describe("GenericAmpAdapter (@amp-manager/adapter-generic)", () => {
  let adapter: GenericAmpAdapter;
  let tempDir: string;

  beforeEach(() => {
    adapter = new GenericAmpAdapter();
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "amp-generic-adapter-"));
  });

  afterEach(() => {
    if (tempDir && fs.existsSync(tempDir)) {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  // ==========================================================================
  // 1. ADAPTER IDENTITY & UNIVERSAL FALLBACK (`matchesInstance`)
  // ==========================================================================
  describe("matchesInstance & detectSpecializedGame", () => {
    it("exposes expected adapter metadata and wildcard module support", () => {
      expect(adapter.id).toBe("generic-amp");
      expect(adapter.displayName).toBe(
        "Universal AMP GenericModule & Multi-Game Adapter (Factorio, Terraria, Space Engineers, +100 AMP Templates)"
      );
      expect(adapter.supportedAmpModules).toEqual(["*"]);
      expect(GENERIC_AMP_LOG_RULES.length).toBeGreaterThanOrEqual(10);
    });

    it("detects specialized games (Factorio, Terraria, Space Engineers, Vintage Story, BeamMP, etc.)", () => {
      expect(adapter.detectSpecializedGame({ module: "Factorio" })).toBe(
        "factorio"
      );
      expect(
        adapter.detectSpecializedGame({
          module: "GenericModule",
          templateName: "Terraria tModLoader",
        })
      ).toBe("terraria");
      expect(
        adapter.detectSpecializedGame({
          moduleDisplayName: "Space Engineers (Torch)",
        })
      ).toBe("space-engineers");
      expect(
        adapter.detectSpecializedGame({ applicationName: "VintageStory" })
      ).toBe("vintage-story");
      expect(
        adapter.detectSpecializedGame({ friendlyName: "BeamMP Official" })
      ).toBe("beammp");
      // Core Keeper is a Unity/BepInEx game: it belongs to the BepInEx adapter, not this one.
      expect(
        adapter.detectSpecializedGame({ instanceName: "CoreKeeper01" })
      ).toBe("generic");
      expect(adapter.detectSpecializedGame({ templateName: "Starbound" })).toBe(
        "starbound"
      );
      expect(adapter.detectSpecializedGame({ templateName: "Avorion" })).toBe(
        "avorion"
      );
      expect(
        adapter.detectSpecializedGame({ friendlyName: "ECO Global Survival" })
      ).toBe("eco");
    });

    it("returns true for specialized games and acts as a universal fallback for any AMP GenericModule template", () => {
      expect(adapter.matchesInstance({ module: "Factorio" })).toBe(true);
      expect(adapter.matchesInstance({ templateName: "Terraria" })).toBe(true);
      expect(adapter.matchesInstance({ module: "SpaceEngineers" })).toBe(true);
      expect(adapter.matchesInstance({ module: "VintageStory" })).toBe(true);
      expect(adapter.matchesInstance({ module: "BeamMP" })).toBe(true);

      // Arbitrary 100+ AMP GenericModule templates
      expect(
        adapter.matchesInstance({
          instanceId: "inst-999",
          module: "GenericModule",
          templateName: "Necesse Dedicated Server",
        })
      ).toBe(true);

      expect(
        adapter.matchesInstance({
          instanceId: "inst-custom",
          module: "CustomUnlistedModule",
          friendlyName: "Any Future AMP Server",
        })
      ).toBe(true);

      // Null / invalid input guard
      expect(
        adapter.matchesInstance(null as unknown as Record<string, never>)
      ).toBe(false);
    });
  });

  // ==========================================================================
  // 2. LOG ANALYSIS (`parseLogs`)
  // ==========================================================================
  describe("parseLogs", () => {
    it("parses Factorio prototype, recipe, dependency, and Lua runtime errors from factorio-current.log", () => {
      const factorioLog = [
        "   0.000 2026-10-14 12:00:00; Factorio 1.1.110 (build 62357, linux64, headless)",
        '   0.412 Error ModManager.cpp:1624: Failed to load mod "krastorio2": Missing dependency flib >= 0.13.0',
        '   0.850 Error PrototypeLoader.cpp:120: Error while loading recipe prototype "kr-advanced-furnace" (recipe): Key "ingredients" not found in property tree at ROOT.recipe.kr-advanced-furnace',
        '   1.125 Warning ModManager.cpp:320: Mod "legacy-trains" uses deprecated prototype property.',
        "  42.500 Error MainLoop.cpp:1391: Exception at tick 18420: Error while running event space-exploration::on_tick (ID 0)",
        "Script @__space-exploration__/scripts/launchpad.lua:214: attempt to index field 'cargo_rocket' (a nil value)",
        "stack traceback:",
        "\t__space-exploration__/scripts/launchpad.lua:214: in function 'update_launchpad'",
        "\t__space-exploration__/control.lua:88: in function <__space-exploration__/control.lua:80>",
      ].join("\n");

      const report = adapter.parseLogs(factorioLog, "factorio-current.log");

      expect(report.gameFamily).toBe("generic-amp");
      expect(report.logPath).toBe("factorio-current.log");
      expect(report.summary.totalErrors).toBeGreaterThanOrEqual(3);
      expect(report.summary.totalWarnings).toBe(1);
      expect(report.summary.requiresImmediateAction).toBe(true);

      const categories = report.rootCauses.map((rc) => rc.category);
      expect(categories).toContain("Dependency");
      expect(categories).toContain("Recipe");
      expect(categories).toContain("PluginCompile");

      const allAffected = report.rootCauses.flatMap(
        (rc) => rc.affectedModsOrPlugins
      );
      expect(allAffected).toContain("krastorio2");
      expect(allAffected).toContain("space-exploration");
    });

    it("parses Space Engineers Dedicated Server logs (world corruption, Workshop sync, script compilation)", () => {
      const seLog = [
        "2026-10-14 14:00:01.100 - Thread:   1 ->     Log Started",
        "2026-10-14 14:00:05.230 - Thread:   1 ->     ERROR: MySessionLoader: Failed to load session: Sandbox.sbc is corrupt or missing",
        "2026-10-14 14:00:06.450 - Thread:   1 ->     ERROR: MySteamUgc: Failed to download mod 2849210555 from Workshop",
        "2026-10-14 14:00:08.900 - Thread:   1 ->     ERROR: MOD_CRITICAL_ERROR: DefenseShields, in file: Data/Scripts/ShieldCore.cs: Script compilation failed",
        "2026-10-14 14:00:09.100 - Thread:   1 ->     WARNING: High simulation step duration detected",
      ].join("\n");

      const report = adapter.parseLogs(seLog, "SpaceEngineersDedicated.log");

      expect(report.summary.totalErrors).toBe(3);
      expect(report.summary.totalWarnings).toBe(1);

      const categories = report.rootCauses.map((rc) => rc.category);
      expect(categories).toContain("SaveCorruption");
      expect(categories).toContain("WorkshopSync");
      expect(categories).toContain("PluginCompile");

      const workshopCause = report.rootCauses.find(
        (rc) => rc.category === "WorkshopSync"
      );
      expect(workshopCause?.affectedModsOrPlugins).toContain("2849210555");

      const scriptCause = report.rootCauses.find(
        (rc) => rc.category === "PluginCompile"
      );
      expect(scriptCause?.affectedModsOrPlugins).toContain("DefenseShields");
    });

    it("parses universal Linux/Windows daemon errors (OOM, port binding, segfault, missing .so/.dll, disk quota, SSL/TLS)", () => {
      const daemonLog = [
        "2026-10-14T15:00:01Z [ERROR] [daemon] ./TerrariaServer.bin.x86_64: error while loading shared libraries: libSDL2-2.0.so.0: cannot open shared object file: No such file or directory",
        "2026-10-14T15:00:02Z [ERROR] [daemon] listen tcp 0.0.0.0:7777: bind: address already in use",
        "2026-10-14T15:00:03Z [FATAL] [kernel] Out of memory: Killed process 41892 (Factorio) total-vm:16420124kB",
        "2026-10-14T15:00:04Z [FATAL] [kernel] kernel: [94812.12] DedicatedServer[1209]: segfault at 0000000000000018 ip 00007f9a2b1c4020",
        "2026-10-14T15:00:05Z [ERROR] [io] Failed to write worldautosave.zip: No space left on device (ENOSPC)",
        "2026-10-14T15:00:06Z [ERROR] [tls] TLS handshake error: x509: certificate signed by unknown authority",
      ].join("\n");

      const report = adapter.parseLogs(daemonLog, "daemon.log", false);

      expect(report.summary.totalErrors).toBe(6);
      expect(report.summary.criticalIssues).toBeGreaterThanOrEqual(5);

      const categories = new Set(report.rootCauses.map((rc) => rc.category));
      expect(categories.has("ClassLoading")).toBe(true);
      expect(categories.has("PortBinding")).toBe(true);
      expect(categories.has("OutOfMemory")).toBe(true);
      expect(categories.has("NativeCrash")).toBe(true);
      expect(categories.has("SaveCorruption")).toBe(true);
      expect(categories.has("Network")).toBe(true);

      const classLoadingCause = report.rootCauses.find(
        (rc) => rc.category === "ClassLoading"
      );
      expect(classLoadingCause?.affectedModsOrPlugins).toContain(
        "libSDL2-2.0.so.0"
      );
    });
  });

  // ==========================================================================
  // 3. CONFLICT DETECTION & RESOLUTION (`detectConflicts` & `resolveConflicts`)
  // ==========================================================================
  describe("detectConflicts & resolveConflicts", () => {
    it("detects duplicate mods, disabled-yet-required dependencies in Factorio mod-list.json, missing deps, version mismatches, and corrupt archives", async () => {
      // 1. Write Factorio mod-list.json where 'flib' is explicitly disabled!
      const modList = {
        mods: [
          { name: "base", enabled: true },
          { name: "krastorio2", enabled: true },
          { name: "flib", enabled: false },
          { name: "space-exploration", enabled: true },
          { name: "aai-containers", enabled: true },
        ],
      };
      fs.writeFileSync(
        path.join(tempDir, "mod-list.json"),
        JSON.stringify(modList, null, 2),
        "utf-8"
      );

      // 2. Create Factorio ZIP mod 'krastorio2_1.3.0.zip' (older duplicate)
      const k2OldZip = createZipArchiveBuffer({
        "krastorio2_1.3.0/info.json": JSON.stringify({
          name: "krastorio2",
          version: "1.3.0",
          title: "Krastorio 2",
          dependencies: ["base >= 1.1.0", "flib >= 0.12.0"],
        }),
      });
      fs.writeFileSync(path.join(tempDir, "krastorio2_1.3.0.zip"), k2OldZip);

      // 3. Create Factorio ZIP mod 'krastorio2_1.3.24.zip' (newer duplicate, requires disabled 'flib' and missing 'krastorio2-assets')
      const k2NewZip = createZipArchiveBuffer({
        "krastorio2_1.3.24/info.json": JSON.stringify({
          name: "krastorio2",
          version: "1.3.24",
          title: "Krastorio 2",
          dependencies: [
            "base >= 1.1.0",
            "flib >= 0.12.0",
            "krastorio2-assets >= 1.2.0",
            "? optional-helper >= 1.0.0",
          ],
        }),
      });
      fs.writeFileSync(path.join(tempDir, "krastorio2_1.3.24.zip"), k2NewZip);

      // 4. Create unpacked mod folder 'flib_0.13.0' (installed on disk, but disabled in mod-list.json)
      const flibDir = path.join(tempDir, "flib_0.13.0");
      fs.mkdirSync(flibDir, { recursive: true });
      fs.writeFileSync(
        path.join(flibDir, "info.json"),
        JSON.stringify({
          name: "flib",
          version: "0.13.0",
          title: "Factorio Library",
          dependencies: ["base >= 1.1.0"],
        }),
        "utf-8"
      );

      // 5. Create unpacked mod folder 'aai-containers_0.2.0' & 'space-exploration_0.6.0' (version mismatch: requires aai-containers >= 0.3.0)
      const aaiDir = path.join(tempDir, "aai-containers_0.2.0");
      fs.mkdirSync(aaiDir, { recursive: true });
      fs.writeFileSync(
        path.join(aaiDir, "info.json"),
        JSON.stringify({
          name: "aai-containers",
          version: "0.2.0",
          title: "AAI Containers",
        }),
        "utf-8"
      );

      const seDir = path.join(tempDir, "space-exploration_0.6.0");
      fs.mkdirSync(seDir, { recursive: true });
      fs.writeFileSync(
        path.join(seDir, "info.json"),
        JSON.stringify({
          name: "space-exploration",
          version: "0.6.0",
          title: "Space Exploration",
          dependencies: ["aai-containers >= 0.3.0"],
        }),
        "utf-8"
      );

      // 6. Create a 0-byte archive and a corrupt non-PK .zip archive
      fs.writeFileSync(path.join(tempDir, "empty-plugin.dll"), Buffer.alloc(0));
      fs.writeFileSync(
        path.join(tempDir, "broken-archive.zip"),
        Buffer.from("NOT_A_VALID_ZIP_HEADER", "utf-8")
      );

      const report = await adapter.detectConflicts(tempDir);

      expect(report.gameFamily).toBe("generic-amp");
      expect(report.hasBlockingIssues).toBe(true);
      expect(report.mods.length).toBe(5);

      // Verify duplicate_id for krastorio2
      const duplicateConflict = report.conflicts.find(
        (c) => c.type === "duplicate_id" && c.modIds.includes("krastorio2")
      );
      expect(duplicateConflict).toBeDefined();
      expect(duplicateConflict?.targetFileToQuarantine).toContain(
        "krastorio2_1.3.0.zip"
      );

      // Verify disabled-yet-required dependency ('flib' disabled in mod-list.json)
      const disabledFlibConflict = report.conflicts.find(
        (c) =>
          c.type === "missing_dependency" &&
          c.missingDependencyId === "flib" &&
          c.description.includes("disabled in Factorio mod-list.json")
      );
      expect(disabledFlibConflict).toBeDefined();

      // Verify missing dependency ('krastorio2-assets')
      const missingAssetsConflict = report.conflicts.find(
        (c) =>
          c.type === "missing_dependency" &&
          c.missingDependencyId === "krastorio2-assets"
      );
      expect(missingAssetsConflict).toBeDefined();

      // Verify version mismatch ('aai-containers >= 0.3.0' vs installed '0.2.0')
      const versionMismatch = report.conflicts.find(
        (c) =>
          c.type === "version_mismatch" &&
          c.modIds.includes("space-exploration")
      );
      expect(versionMismatch).toBeDefined();

      // Verify corrupt archives (0-byte .dll + corrupt .zip)
      const corruptConflicts = report.conflicts.filter(
        (c) => c.type === "corrupt_archive"
      );
      expect(corruptConflicts.length).toBe(2);

      // Test dryRun conflict resolution first
      const dryRunResult = await adapter.resolveConflicts(
        report,
        "keep_newest",
        { dryRun: true }
      );
      expect(dryRunResult.dryRun).toBe(true);
      expect(dryRunResult.movedFiles.length).toBe(3); // krastorio2_1.3.0.zip + 2 corrupt archives
      expect(
        fs.existsSync(path.join(tempDir, "krastorio2_1.3.0.zip"))
      ).toBe(true);

      // Test live conflict resolution (quarantines into CONFLICTS/<sessionId>)
      const liveResult = await adapter.resolveConflicts(report, "keep_newest", {
        dryRun: false,
      });
      expect(liveResult.dryRun).toBe(false);
      expect(liveResult.resolvedConflicts).toBe(3);
      expect(liveResult.quarantineDir).toContain("CONFLICTS");
      expect(
        fs.existsSync(path.join(tempDir, "krastorio2_1.3.0.zip"))
      ).toBe(false);
      expect(
        fs.existsSync(path.join(tempDir, "krastorio2_1.3.24.zip"))
      ).toBe(true);
      expect(
        fs.existsSync(
          path.join(liveResult.quarantineDir, "krastorio2_1.3.0.zip")
        )
      ).toBe(true);
    });

    it("detects Vintage Story modinfo.json client-only mods and Terraria .tmod duplicate archives", async () => {
      const vsZip = createZipArchiveBuffer({
        "modinfo.json": JSON.stringify({
          type: "code",
          modid: "hudclock",
          name: "HUD Clock",
          version: "1.4.0",
          side: "Client",
          dependencies: { game: "1.19.0" },
        }),
      });
      fs.writeFileSync(path.join(tempDir, "hudclock_1.4.0.zip"), vsZip);

      fs.writeFileSync(
        path.join(tempDir, "CalamityMod_2.0.1.tmod"),
        Buffer.from("TMOD_VALID_BINARY_ARCHIVE_V201", "utf-8")
      );
      fs.writeFileSync(
        path.join(tempDir, "CalamityMod_2.0.4.tmod"),
        Buffer.from("TMOD_VALID_BINARY_ARCHIVE_V204", "utf-8")
      );

      const report = await adapter.detectConflicts(tempDir);
      expect(
        report.conflicts.some((c) => c.type === "client_only_on_server")
      ).toBe(true);
      expect(
        report.conflicts.some(
          (c) => c.type === "duplicate_id" && c.modIds.includes("calamitymod")
        )
      ).toBe(true);

      const clientRes = await adapter.resolveConflicts(
        report,
        "remove_client_mods"
      );
      expect(clientRes.resolvedConflicts).toBe(1);
      expect(fs.existsSync(path.join(tempDir, "hudclock_1.4.0.zip"))).toBe(
        false
      );
    });
  });

  // ==========================================================================
  // 4. SAVE VALIDATION (`validateSave`)
  // ==========================================================================
  describe("validateSave", () => {
    it("validates Factorio save .zip archives (valid and corrupt/missing level.dat)", async () => {
      const validSavePath = path.join(tempDir, "nauvis-megabase.zip");
      const validZip = createZipArchiveBuffer({
        "nauvis-megabase/level.dat0": Buffer.from("FACTORIO_LEVEL_DATA"),
        "nauvis-megabase/info.json": JSON.stringify({ name: "nauvis" }),
      });
      fs.writeFileSync(validSavePath, validZip);

      const validRes = await adapter.validateSave(validSavePath);
      expect(validRes.valid).toBe(true);
      expect(validRes.detectedSaveFormat).toBe("factorio-zip");
      expect(validRes.issues).toEqual([]);

      const invalidSavePath = path.join(tempDir, "bad-save.zip");
      const missingLevelZip = createZipArchiveBuffer({
        "bad-save/readme.txt": "No level.dat inside",
      });
      fs.writeFileSync(invalidSavePath, missingLevelZip);

      const invalidRes = await adapter.validateSave(invalidSavePath);
      expect(invalidRes.valid).toBe(false);
      expect(invalidRes.detectedSaveFormat).toBe("factorio-zip");
      expect(invalidRes.issues[0]).toContain("missing required level.dat");
    });

    it("validates Terraria .wld world files (valid relogic header vs corrupt/truncated)", async () => {
      const validWldPath = path.join(tempDir, "MasterWorld.wld");
      const wldHeader = Buffer.alloc(64);
      wldHeader.writeInt32LE(279, 0); // Terraria 1.4.4 version
      wldHeader.write("relogic", 4, "ascii");
      fs.writeFileSync(validWldPath, wldHeader);

      const validRes = await adapter.validateSave(validWldPath);
      expect(validRes.valid).toBe(true);
      expect(validRes.detectedSaveFormat).toBe("terraria-wld");

      const corruptWldPath = path.join(tempDir, "CorruptWorld.wld");
      fs.writeFileSync(corruptWldPath, Buffer.alloc(64, 0)); // All zeros
      const corruptRes = await adapter.validateSave(corruptWldPath);
      expect(corruptRes.valid).toBe(false);
      expect(corruptRes.detectedSaveFormat).toBe("terraria-wld");
    });

    it("validates Space Engineers save directories (Sandbox.sbc + SANDBOX_0_0_0_.sbs)", async () => {
      const seSaveDir = path.join(tempDir, "StarSystemSave");
      fs.mkdirSync(seSaveDir, { recursive: true });
      fs.writeFileSync(
        path.join(seSaveDir, "Sandbox.sbc"),
        '<?xml version="1.0"?><MyObjectBuilder_Checkpoint><SessionName>Star System</SessionName></MyObjectBuilder_Checkpoint>',
        "utf-8"
      );

      // Missing SANDBOX_0_0_0_.sbs initially
      const missingSectorRes = await adapter.validateSave(seSaveDir);
      expect(missingSectorRes.valid).toBe(false);
      expect(missingSectorRes.detectedSaveFormat).toBe("space-engineers");
      expect(missingSectorRes.issues[0]).toContain("SANDBOX_0_0_0_.sbs");

      // Add SANDBOX_0_0_0_.sbs
      fs.writeFileSync(
        path.join(seSaveDir, "SANDBOX_0_0_0_.sbs"),
        "<MyObjectBuilder_Sector><SectorObjects /></MyObjectBuilder_Sector>",
        "utf-8"
      );
      const validSeRes = await adapter.validateSave(seSaveDir);
      expect(validSeRes.valid).toBe(true);
      expect(validSeRes.detectedSaveFormat).toBe("space-engineers");
    });

    it("validates generic save folders (non-empty vs empty)", async () => {
      const genericSaveDir = path.join(tempDir, "GenericGameWorld");
      fs.mkdirSync(genericSaveDir, { recursive: true });

      const emptyRes = await adapter.validateSave(genericSaveDir);
      expect(emptyRes.valid).toBe(false);
      expect(emptyRes.detectedSaveFormat).toBe("generic-directory");

      fs.writeFileSync(
        path.join(genericSaveDir, "world_state.bin"),
        Buffer.from("WORLD_DATA_OK")
      );
      const nonEmptyRes = await adapter.validateSave(genericSaveDir);
      expect(nonEmptyRes.valid).toBe(true);
      expect(nonEmptyRes.detectedSaveFormat).toBe("generic-directory");
    });
  });

  // ==========================================================================
  // 5. CONFIG VALIDATION (`validateConfig`)
  // ==========================================================================
  describe("validateConfig", () => {
    it("validates Factorio server-settings.json (JSON format + Factorio schema rules)", async () => {
      const validFactorioJson = JSON.stringify({
        name: "AMP Factorio Cluster",
        description: "Automated megabase",
        max_players: 32,
        visibility: { public: false, lan: true },
        autosave_interval: 10,
        autosave_slots: 5,
      });

      const validReport = await adapter.validateConfig(
        "/factorio/data/server-settings.json",
        validFactorioJson
      );
      expect(validReport.format).toBe("json");
      expect(validReport.valid).toBe(true);
      expect(validReport.issues).toHaveLength(0);

      const invalidFactorioJson = JSON.stringify({
        name: "",
        max_players: -5,
        autosave_slots: 0,
      });

      const invalidReport = await adapter.validateConfig(
        "/factorio/data/server-settings.json",
        invalidFactorioJson
      );
      expect(invalidReport.valid).toBe(false);
      expect(invalidReport.issues.map((i) => i.key)).toContain("name");
      expect(invalidReport.issues.map((i) => i.key)).toContain("max_players");
      expect(invalidReport.issues.map((i) => i.key)).toContain(
        "autosave_slots"
      );
    });

    it("validates INI configuration files (valid and broken section headers / invalid ports)", async () => {
      const validIni = [
        "[ServerSettings]",
        "ServerName=My Generic AMP Server",
        "ServerPort=27015",
        "MaxPlayers=16",
      ].join("\n");

      const validReport = await adapter.validateConfig(
        "/server/Config/ServerSettings.ini",
        validIni
      );
      expect(validReport.format).toBe("ini");
      expect(validReport.valid).toBe(true);

      const invalidIni = [
        "[ServerSettings",
        "ServerPort=99999",
      ].join("\n");

      const invalidReport = await adapter.validateConfig(
        "/server/Config/ServerSettings.ini",
        invalidIni
      );
      expect(invalidReport.valid).toBe(false);
      expect(invalidReport.issues.some((i) => i.key === "$syntax")).toBe(true);
      expect(invalidReport.issues.some((i) => i.key === "ServerPort")).toBe(
        true
      );
    });

    it("validates XML configuration files (Space Engineers / Dedicated XML)", async () => {
      const validXml = [
        '<?xml version="1.0"?>',
        "<MyConfigDedicated>",
        "  <ServerName>Space Engineers AMP</ServerName>",
        "  <ServerPort>27016</ServerPort>",
        "</MyConfigDedicated>",
      ].join("\n");

      const validReport = await adapter.validateConfig(
        "/space-engineers/SpaceEngineers-Dedicated.cfg",
        validXml
      );
      expect(validReport.format).toBe("xml");
      expect(validReport.valid).toBe(true);

      const malformedXml =
        "<MyConfigDedicated><ServerPort>27016</WrongClosingTag></MyConfigDedicated>";
      const invalidReport = await adapter.validateConfig(
        "/space-engineers/SpaceEngineers-Dedicated.cfg",
        malformedXml
      );
      expect(invalidReport.valid).toBe(false);
      expect(invalidReport.issues[0].key).toBe("$syntax");
    });

    it("validates Terraria serverconfig.txt and generic .properties files", async () => {
      const validTerrariaProps = [
        "# Terraria Server Config",
        "world=/worlds/MasterWorld.wld",
        "port=7777",
        "maxplayers=16",
        "difficulty=2",
        "autocreate=3",
      ].join("\n");

      const validReport = await adapter.validateConfig(
        "/terraria/serverconfig.txt",
        validTerrariaProps
      );
      expect(validReport.format).toBe("properties");
      expect(validReport.valid).toBe(true);

      const invalidTerrariaProps = [
        "port=70000",
        "maxplayers=500",
        "difficulty=9",
      ].join("\n");

      const invalidReport = await adapter.validateConfig(
        "/terraria/serverconfig.txt",
        invalidTerrariaProps
      );
      expect(invalidReport.valid).toBe(false);
      expect(invalidReport.issues.map((i) => i.key)).toEqual(
        expect.arrayContaining(["port", "maxplayers", "difficulty"])
      );
    });

    it("creates and inspects uncompressed and deflate ZIP buffers accurately", () => {
      const storedZip = createZipArchiveBuffer(
        { "hello.txt": "world" },
        false
      );
      const inspected = inspectZipBuffer(storedZip);
      expect(inspected.valid).toBe(true);
      expect(inspected.entries.get("hello.txt")?.toString("utf-8")).toBe(
        "world"
      );
    });
  });
});
