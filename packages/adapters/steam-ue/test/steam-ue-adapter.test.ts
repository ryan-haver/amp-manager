import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  SteamUEAdapter,
  STEAM_WORKSHOP_API_URL,
} from "../src/index.js";
import type { ModOrPluginMetadata } from "@amp-manager/types";

describe("SteamUEAdapter (@amp-manager/adapter-steam-ue)", () => {
  let tempDir: string;
  let adapter: SteamUEAdapter;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "steam-ue-adapter-test-"));
    adapter = new SteamUEAdapter();
  });

  afterEach(() => {
    if (tempDir && fs.existsSync(tempDir)) {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  describe("Adapter Identity & matchesInstance", () => {
    it("exposes expected adapter metadata", () => {
      expect(adapter.id).toBe("steam-ue");
      expect(adapter.displayName).toBe(
        "SteamCMD & Unreal Engine Servers (Palworld, ARK, Satisfactory, Enshrouded)"
      );
      expect(adapter.supportedAmpModules).toEqual([
        "GenericModule",
        "Palworld",
        "ARK",
        "Satisfactory",
        "Enshrouded",
      ]);
    });

    it("matches Palworld, ARK, Satisfactory, Enshrouded, Conan Exiles, Soulmask, and Icarus instances", () => {
      expect(
        adapter.matchesInstance({
          module: "Palworld",
          friendlyName: "Palworld Dedicated Server",
        })
      ).toBe(true);

      expect(
        adapter.matchesInstance({
          module: "ARK",
          applicationName: "ShooterGameServer",
        })
      ).toBe(true);

      expect(
        adapter.matchesInstance({
          module: "GenericModule",
          friendlyName: "ARK: Survival Ascended Cluster 1",
        })
      ).toBe(true);

      expect(
        adapter.matchesInstance({
          module: "Satisfactory",
          instanceName: "FactoryGame-01",
        })
      ).toBe(true);

      expect(
        adapter.matchesInstance({
          module: "GenericModule",
          templateName: "Enshrouded Dedicated Server",
        })
      ).toBe(true);

      expect(
        adapter.matchesInstance({
          module: "GenericModule",
          friendlyName: "Conan Exiles PvP",
        })
      ).toBe(true);

      expect(
        adapter.matchesInstance({
          module: "GenericModule",
          friendlyName: "Soulmask Dedicated",
        })
      ).toBe(true);

      expect(
        adapter.matchesInstance({
          module: "GenericModule",
          templateName: "Icarus Dedicated Server (UE4)",
        })
      ).toBe(true);
    });

    it("does not match non-Unreal/Steam-UE instances", () => {
      expect(
        adapter.matchesInstance({
          module: "Minecraft",
          friendlyName: "PaperMC 1.21",
        })
      ).toBe(false);

      expect(
        adapter.matchesInstance({
          module: "GenericModule",
          friendlyName: "Valheim BepInEx Server",
        })
      ).toBe(false);
    });
  });

  describe("parseLogs", () => {
    it("detects Unreal Engine EXCEPTION_ACCESS_VIOLATION and LowLevelFatalError crashes", () => {
      const logContent = [
        "[2026.10.14-12.00.01:123][  0]LogInit: Display: Starting PalServer",
        "[2026.10.14-12.05.22:456][142]LogWindows: Error: === Critical error: ===",
        "[2026.10.14-12.05.22:457][142]LogWindows: Fatal error! Unhandled Exception: EXCEPTION_ACCESS_VIOLATION reading address 0x0000000000000018",
        "0x00007ff6a1b2c3d4 PalServer-Win64-Shipping.exe!UnknownFunction []",
      ].join("\n");

      const report = adapter.parseLogs(logContent, "PalServer.log");

      expect(report.gameFamily).toBe("steam-ue");
      expect(report.summary.criticalIssues).toBeGreaterThanOrEqual(1);
      expect(report.summary.requiresImmediateAction).toBe(true);
      expect(
        report.rootCauses.some((rc) => rc.category === "NativeCrash")
      ).toBe(true);
    });

    it("detects corrupt Level.sav and FMemoryWriter save overflow errors", () => {
      const logContent = [
        "[2026.10.14-13.10.00:100][ 12]LogPal: Error: Failed to read Level.sav: Invalid save header GVAS",
        "[2026.10.14-13.10.01:200][ 12]LogSerialization: Error: FMemoryWriter does not support data larger than 2GB. Archive name: Level.sav.",
      ].join("\n");

      const report = adapter.parseLogs(logContent, "SaveError.log");

      expect(report.gameFamily).toBe("steam-ue");
      const saveCause = report.rootCauses.find(
        (rc) => rc.category === "SaveCorruption"
      );
      expect(saveCause).toBeDefined();
      expect(saveCause?.severity).toBe("Critical");
      expect(saveCause?.errorCount).toBe(2);
    });

    it("detects Pak file signature and mount failures (FPakPlatformFile / Corrupt pak index)", () => {
      const logContent = [
        "[2026.10.14-14.00.01:001][  0]LogPakFile: Error: FPakPlatformFile: Corrupt pak index in BetterPalbox_P.pak",
        "[2026.10.14-14.00.01:005][  0]LogPakFile: Error: Failed to mount pak file ../../../Pal/Content/Paks/~mods/BetterPalbox_P.pak",
      ].join("\n");

      const report = adapter.parseLogs(logContent, "PakError.log");

      const pakCause = report.rootCauses.find(
        (rc) => rc.category === "ClassLoading"
      );
      expect(pakCause).toBeDefined();
      expect(pakCause?.severity).toBe("Critical");
      expect(pakCause?.affectedModsOrPlugins).toContain("BetterPalbox_P");
    });

    it("detects SteamCMD 0x202 disk full, 0x6 connection errors, and UNetConnection/EOS timeouts", () => {
      const logContent = [
        "Error! App '2394010' state is 0x202 after update job.",
        "[2026.10.14-15.00.00:000][ 55]LogNet: Warning: UNetConnection::Tick: Connection TIMED OUT.",
        "[2026.10.14-15.00.02:000][ 56]LogEOSAuth: Error: EOS authentication failed due to token timeout",
      ].join("\n");

      const report = adapter.parseLogs(logContent, "SteamCmdAndNet.log");

      const steamCmdCause = report.rootCauses.find(
        (rc) => rc.category === "SteamCMD"
      );
      expect(steamCmdCause).toBeDefined();
      expect(steamCmdCause?.severity).toBe("Critical");

      const netCause = report.rootCauses.find(
        (rc) => rc.category === "Network"
      );
      expect(netCause).toBeDefined();
      expect(netCause?.errorCount).toBeGreaterThanOrEqual(2);
    });
  });

  describe("detectConflicts & resolveConflicts", () => {
    it("detects duplicate .pak mod IDs, 0-byte corrupt .pak files, _P.pak load-order overrides, and missing .uplugin dependencies", async () => {
      const modsDir = path.join(tempDir, "Paks", "~mods");
      fs.mkdirSync(modsDir, { recursive: true });

      // 1. Duplicate .pak mod IDs (v1.0.0 and v2.0.0)
      const dupV1 = path.join(modsDir, "PalAnalyzer_1.0.0.pak");
      const dupV2 = path.join(modsDir, "PalAnalyzer_2.0.0.pak");
      fs.writeFileSync(dupV1, Buffer.alloc(128, 0x41));
      fs.writeFileSync(dupV2, Buffer.alloc(128, 0x42));

      // 2. Corrupt 0-byte .pak file
      const corruptPak = path.join(modsDir, "BrokenCarryWeight.pak");
      fs.writeFileSync(corruptPak, Buffer.alloc(0));

      // 3. Base .pak + _P.pak load-order patch override
      const basePak = path.join(modsDir, "StaminaTweaks.pak");
      const patchPak = path.join(modsDir, "StaminaTweaks_P.pak");
      fs.writeFileSync(basePak, Buffer.alloc(96, 0x50));
      fs.writeFileSync(patchPak, Buffer.alloc(96, 0x51));

      // 4. Standalone .uplugin with a missing mandatory base plugin dependency
      const pluginDir = path.join(modsDir, "DinoStorageV2");
      fs.mkdirSync(pluginDir, { recursive: true });
      const upluginPath = path.join(pluginDir, "DinoStorageV2.uplugin");
      fs.writeFileSync(
        upluginPath,
        JSON.stringify(
          {
            FileVersion: 3,
            Version: 1,
            VersionName: "2.4.1",
            FriendlyName: "Dino Storage v2",
            CreatedBy: "Lethal",
            Plugins: [
              {
                Name: "ArkCoreFramework",
                Enabled: true,
              },
            ],
          },
          null,
          2
        ),
        "utf-8"
      );

      const report = await adapter.detectConflicts(modsDir);

      expect(report.gameFamily).toBe("steam-ue");
      expect(report.totalScanned).toBe(6);
      expect(report.hasBlockingIssues).toBe(true);

      const corruptConflict = report.conflicts.find(
        (c) => c.type === "corrupt_archive"
      );
      expect(corruptConflict).toBeDefined();
      expect(corruptConflict?.files).toContain(corruptPak);

      const dupConflict = report.conflicts.find(
        (c) => c.type === "duplicate_id"
      );
      expect(dupConflict).toBeDefined();
      expect(dupConflict?.targetFileToQuarantine).toBe(dupV1);

      const loadOrderConflict = report.conflicts.find(
        (c) => c.type === "load_order"
      );
      expect(loadOrderConflict).toBeDefined();
      expect(loadOrderConflict?.files).toEqual(
        expect.arrayContaining([basePak, patchPak])
      );

      const missingDepConflict = report.conflicts.find(
        (c) => c.type === "missing_dependency"
      );
      expect(missingDepConflict).toBeDefined();
      expect(missingDepConflict?.missingDependencyId).toBe("ArkCoreFramework");

      // Test dryRun conflict resolution
      const dryRunResult = await adapter.resolveConflicts(
        report,
        "keep_newest",
        { dryRun: true }
      );
      expect(dryRunResult.dryRun).toBe(true);
      expect(dryRunResult.quarantineDir).toContain("CONFLICTS");
      expect(dryRunResult.movedFiles.length).toBeGreaterThanOrEqual(2);
      // Files should still exist after dryRun
      expect(fs.existsSync(corruptPak)).toBe(true);
      expect(fs.existsSync(dupV1)).toBe(true);

      // Test actual conflict resolution
      const resolveResult = await adapter.resolveConflicts(
        report,
        "keep_newest",
        { dryRun: false }
      );
      expect(resolveResult.dryRun).toBe(false);
      expect(resolveResult.resolvedConflicts).toBeGreaterThanOrEqual(2);
      expect(fs.existsSync(corruptPak)).toBe(false);
      expect(fs.existsSync(dupV1)).toBe(false);
      expect(fs.existsSync(dupV2)).toBe(true);
      expect(
        fs.existsSync(
          path.join(resolveResult.quarantineDir, path.basename(corruptPak))
        )
      ).toBe(true);
      expect(
        fs.existsSync(
          path.join(resolveResult.quarantineDir, path.basename(dupV1))
        )
      ).toBe(true);
    });
  });

  describe("validateSave", () => {
    it("validates intact Palworld Level.sav and LevelMeta.sav vs 0-byte corrupt save", async () => {
      const validPalDir = path.join(tempDir, "PalSaveValid");
      fs.mkdirSync(validPalDir, { recursive: true });
      fs.writeFileSync(
        path.join(validPalDir, "Level.sav"),
        Buffer.from("PlZ_GVAS_PALWORLD_SAVE_HEADER_DATA_1234567890")
      );
      fs.writeFileSync(
        path.join(validPalDir, "LevelMeta.sav"),
        Buffer.from("PlZ_GVAS_PALWORLD_META_HEADER_DATA_1234567890")
      );

      const validResult = await adapter.validateSave(validPalDir);
      expect(validResult.valid).toBe(true);
      expect(validResult.detectedSaveFormat).toBe("palworld");
      expect(validResult.issues).toHaveLength(0);

      // Corrupt 0-byte Level.sav
      const corruptPalDir = path.join(tempDir, "PalSaveCorrupt");
      fs.mkdirSync(corruptPalDir, { recursive: true });
      fs.writeFileSync(path.join(corruptPalDir, "Level.sav"), Buffer.alloc(0));

      const corruptResult = await adapter.validateSave(corruptPalDir);
      expect(corruptResult.valid).toBe(false);
      expect(corruptResult.detectedSaveFormat).toBe("palworld");
      expect(corruptResult.issues.some((i) => i.includes("0 bytes"))).toBe(true);
    });

    it("validates ARK .ark map saves (valid vs 0-byte corrupt)", async () => {
      const validArkFile = path.join(tempDir, "TheIsland_WP.ark");
      fs.writeFileSync(
        validArkFile,
        Buffer.from("ARK_SAVE_ARCHIVE_HEADER_VERSION_9_VALID_DATA")
      );

      const validResult = await adapter.validateSave(validArkFile);
      expect(validResult.valid).toBe(true);
      expect(validResult.detectedSaveFormat).toBe("ark");
      expect(validResult.issues).toHaveLength(0);

      const corruptArkFile = path.join(tempDir, "ScorchedEarth_WP.ark");
      fs.writeFileSync(corruptArkFile, Buffer.alloc(0));

      const corruptResult = await adapter.validateSave(corruptArkFile);
      expect(corruptResult.valid).toBe(false);
      expect(corruptResult.detectedSaveFormat).toBe("ark");
      expect(corruptResult.issues.some((i) => i.includes("0 bytes"))).toBe(true);
    });

    it("validates Enshrouded 3ad85aea and Satisfactory .sav save files", async () => {
      const enshroudedFile = path.join(tempDir, "3ad85aea");
      fs.writeFileSync(enshroudedFile, Buffer.from("ENSHROUDED_WORLD_SAVE_DATA"));

      const enshroudedResult = await adapter.validateSave(enshroudedFile);
      expect(enshroudedResult.valid).toBe(true);
      expect(enshroudedResult.detectedSaveFormat).toBe("enshrouded");

      const satisfactoryFile = path.join(tempDir, "MegaFactory.sav");
      fs.writeFileSync(
        satisfactoryFile,
        Buffer.from("SATISFACTORY_SAVE_HEADER_VALID_BYTES")
      );

      const satResult = await adapter.validateSave(satisfactoryFile);
      expect(satResult.valid).toBe(true);
      expect(satResult.detectedSaveFormat).toBe("satisfactory");
    });
  });

  describe("validateConfig", () => {
    it("validates a well-formed PalWorldSettings.ini", async () => {
      const content = [
        "[/Script/Pal.PalGameWorldSettings]",
        'OptionSettings=(Difficulty=None,DayTimeSpeedRate=1.000000,NightTimeSpeedRate=1.000000,ExpRate=1.500000,PalCaptureRate=1.000000,PalSpawnNumRate=1.000000,ServerPlayerMaxNum=32,PublicPort=8211,ServerName="AMP Palworld Server")',
      ].join("\n");

      const report = await adapter.validateConfig(
        "PalWorldSettings.ini",
        content
      );

      expect(report.format).toBe("ini");
      expect(report.valid).toBe(true);
      expect(report.issues).toHaveLength(0);
    });

    it("flags unbalanced OptionSettings=(...) parentheses in PalWorldSettings.ini", async () => {
      const malformedContent = [
        "[/Script/Pal.PalGameWorldSettings]",
        'OptionSettings=(Difficulty=None,ExpRate=1.000000,PublicPort=8211,ServerName="Broken Tuple"',
      ].join("\n");

      const report = await adapter.validateConfig(
        "PalWorldSettings.ini",
        malformedContent
      );

      expect(report.valid).toBe(false);
      expect(
        report.issues.some(
          (i) =>
            i.key === "OptionSettings" &&
            i.severity === "Critical" &&
            i.message.includes("unbalanced parentheses")
        )
      ).toBe(true);
    });

    it("flags negative rates and invalid ports in PalWorldSettings.ini and missing [ServerSettings] in GameUserSettings.ini", async () => {
      const badRatesContent = [
        "[/Script/Pal.PalGameWorldSettings]",
        "OptionSettings=(Difficulty=None,ExpRate=-2.0,PalCaptureRate=-0.5,PublicPort=99999)",
      ].join("\n");

      const report = await adapter.validateConfig(
        "PalWorldSettings.ini",
        badRatesContent
      );

      expect(report.valid).toBe(false);
      expect(report.issues.some((i) => i.key === "ExpRate")).toBe(true);
      expect(report.issues.some((i) => i.key === "PalCaptureRate")).toBe(true);
      expect(report.issues.some((i) => i.key === "PublicPort")).toBe(true);

      const gameUserSettings = "XPMultiplier=2.0\nTamingSpeedMultiplier=3.0\n";
      const gusReport = await adapter.validateConfig(
        "GameUserSettings.ini",
        gameUserSettings
      );
      expect(gusReport.valid).toBe(false);
      expect(
        gusReport.issues.some((i) => i.key === "[ServerSettings]")
      ).toBe(true);
    });
  });

  describe("checkModUpdates", () => {
    it("queries Steam Workshop GetPublishedFileDetails API and detects newer time_updated revisions", async () => {
      const mockFetch = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
        expect(String(url)).toBe(STEAM_WORKSHOP_API_URL);
        expect(init?.method).toBe("POST");
        expect(String(init?.body)).toContain("publishedfileids%5B0%5D=290111222");
        expect(String(init?.body)).toContain("publishedfileids%5B1%5D=290333444");

        return {
          ok: true,
          status: 200,
          json: async () => ({
            response: {
              result: 1,
              resultcount: 2,
              publishedfiledetails: [
                {
                  publishedfileid: "290111222",
                  result: 1,
                  title: "Ultra Stack Mod",
                  time_updated: 1729000000,
                  file_url: "https://steamusercontent.com/mods/290111222.pak",
                },
                {
                  publishedfileid: "290333444",
                  result: 1,
                  title: "UpToDate Mod",
                  time_updated: 1700000000,
                },
              ],
            },
          }),
        } as unknown as Response;
      });

      const customAdapter = new SteamUEAdapter({
        fetchImpl: mockFetch as unknown as typeof fetch,
      });

      const mods: ModOrPluginMetadata[] = [
        {
          id: "290111222",
          name: "Ultra Stack Mod",
          version: "1700000000",
          fileName: "UltraStack.pak",
          filePath: "/mods/290111222/UltraStack.pak",
          sizeBytes: 1024,
          sha256: "abc",
          loader: "steam-workshop",
          environment: "both",
          dependencies: [],
        },
        {
          id: "290333444",
          name: "UpToDate Mod",
          version: "1700000000",
          fileName: "UpToDate.pak",
          filePath: "/mods/290333444/UpToDate.pak",
          sizeBytes: 2048,
          sha256: "def",
          loader: "steam-workshop",
          environment: "both",
          dependencies: [],
        },
      ];

      const updates = await customAdapter.checkModUpdates(mods);

      expect(mockFetch).toHaveBeenCalledTimes(1);
      expect(updates).toHaveLength(2);
      expect(updates[0]).toEqual({
        modId: "290111222",
        currentVersion: "1700000000",
        latestVersion: "1729000000",
        updateAvailable: true,
        downloadUrl: "https://steamusercontent.com/mods/290111222.pak",
        status: "ok",
      });
      expect(updates[1]).toEqual({
        modId: "290333444",
        currentVersion: "1700000000",
        latestVersion: "1700000000",
        updateAvailable: false,
        downloadUrl:
          "https://steamcommunity.com/sharedfiles/filedetails/?id=290333444",
        status: "ok",
      });
    });
  });
});
