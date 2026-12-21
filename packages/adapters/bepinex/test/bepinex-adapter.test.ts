import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as zlib from "node:zlib";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  BepInExAdapter,
  compareSemver,
  parseThunderstoreDependency,
  type FetchLike,
} from "../src/index.js";

describe("BepInExAdapter (@amp-manager/adapter-bepinex)", () => {
  let adapter: BepInExAdapter;
  let tempDir: string;

  beforeEach(() => {
    adapter = new BepInExAdapter();
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "amp-bepinex-test-"));
  });

  afterEach(() => {
    if (tempDir && fs.existsSync(tempDir)) {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  describe("Adapter metadata & matchesInstance", () => {
    it("exposes expected adapter id, displayName, and supportedAmpModules", () => {
      expect(adapter.id).toBe("bepinex");
      expect(adapter.displayName).toBe(
        "Unity & BepInEx Servers (Valheim, V Rising, 7DTD, Lethal Company)"
      );
      expect(adapter.supportedAmpModules).toEqual([
        "GenericModule",
        "Valheim",
        "SevenDays",
        "VRising",
      ]);
    });

    it("matches Valheim, V Rising, 7 Days to Die, Risk of Rain 2, Lethal Company, Core Keeper, and Subnautica Nitrox instances", () => {
      expect(
        adapter.matchesInstance({
          module: "Valheim",
          friendlyName: "Viking Dedicated Server",
        })
      ).toBe(true);

      expect(
        adapter.matchesInstance({
          module: "GenericModule",
          applicationName: "ValheimPlus BepInEx Server",
        })
      ).toBe(true);

      expect(
        adapter.matchesInstance({
          module: "VRising",
          friendlyName: "V Rising PvP Castle",
        })
      ).toBe(true);

      expect(
        adapter.matchesInstance({
          module: "SevenDays",
          instanceName: "7DTD-Alpha21",
        })
      ).toBe(true);

      expect(
        adapter.matchesInstance({
          module: "GenericModule",
          templateName: "7 Days to Die Dedicated Server",
        })
      ).toBe(true);

      expect(
        adapter.matchesInstance({
          module: "GenericModule",
          friendlyName: "Lethal Company Modded",
        })
      ).toBe(true);

      expect(
        adapter.matchesInstance({
          module: "GenericModule",
          friendlyName: "Risk of Rain 2 Dedicated",
        })
      ).toBe(true);

      expect(
        adapter.matchesInstance({
          module: "GenericModule",
          friendlyName: "Core Keeper Co-op",
        })
      ).toBe(true);

      expect(
        adapter.matchesInstance({
          module: "GenericModule",
          friendlyName: "Subnautica Nitrox Server",
        })
      ).toBe(true);
    });

    it("does not match unrelated Minecraft or Unreal Engine instances", () => {
      expect(
        adapter.matchesInstance({
          module: "Minecraft",
          friendlyName: "PaperMC 1.21.1",
        })
      ).toBe(false);

      expect(
        adapter.matchesInstance({
          module: "GenericModule",
          friendlyName: "Palworld Dedicated Server",
        })
      ).toBe(false);

      expect(adapter.matchesInstance({})).toBe(false);
    });
  });

  describe("parseLogs", () => {
    it("detects missing BepInEx plugin dependencies in BepInEx/LogOutput.log", () => {
      const logContent = [
        "[Message:   BepInEx] BepInEx 5.4.22.0 - valheim_server (10/14/2026 12:00:00 PM)",
        "[Info   :   BepInEx] Loading [Jotunn 2.20.0]",
        "[Error  :   BepInEx] Could not load [EpicLoot 0.9.5] because it has missing dependencies: ValheimModding-Jotunn (v2.21.0 or newer), RandyKnapp-ExtendedItemDataFramework",
      ].join("\n");

      const report = adapter.parseLogs(logContent, "BepInEx/LogOutput.log");

      expect(report.gameFamily).toBe("bepinex");
      expect(report.summary.totalErrors).toBeGreaterThanOrEqual(1);
      expect(report.summary.criticalIssues).toBeGreaterThanOrEqual(1);
      expect(report.summary.requiresImmediateAction).toBe(true);

      const depCause = report.rootCauses.find(
        (rc) => rc.category === "Dependency"
      );
      expect(depCause).toBeDefined();
      expect(depCause?.severity).toBe("Critical");
      expect(depCause?.affectedModsOrPlugins).toEqual(
        expect.arrayContaining([
          "EpicLoot 0.9.5",
          "ValheimModding-Jotunn",
          "RandyKnapp-ExtendedItemDataFramework",
        ])
      );
    });

    it("detects HarmonyException and prefix/postfix/transpiler patch failures", () => {
      const logContent = [
        "[Info   :   BepInEx] Loading [ValheimPlus 0.9.9.11]",
        "[Error  :  HarmonyX] Failed to patch method ZNet::OnNewConnection: HarmonyLib.HarmonyException: Patching exception in method System.Void ZNet::OnNewConnection(ZNetPeer peer)",
        "  at HarmonyLib.PatchClassProcessor.ReportException (System.Exception exception, System.Reflection.MethodBase original) [0x00045] in <0Harmony.dll>:0",
        "  at ValheimPlus.HarmonyPatches.ZNet_Patch.Prefix (ZNet __instance) [0x00012] in <ValheimPlus.dll>:0",
      ].join("\n");

      const report = adapter.parseLogs(logContent, "BepInEx/LogOutput.log");

      const harmonyCause = report.rootCauses.find(
        (rc) => rc.category === "HarmonyPatch"
      );
      expect(harmonyCause).toBeDefined();
      expect(harmonyCause?.severity).toBe("High");
      expect(harmonyCause?.affectedModsOrPlugins).toContain("ValheimPlus");
    });

    it("detects MissingMethodException, TypeLoadException, and NullReferenceException in Unity Player.log", () => {
      const logContent = [
        "[Error  : Unity Log] MissingMethodException: Method not found: void Player.SetMaxHealth(single,bool)",
        "CreatureLevelAndLootControl.Patches.CharacterPatch.Postfix (Character __instance) (at <1234567890abcdef>:0)",
        "[Error  : Unity Log] NullReferenceException: Object reference not set to an instance of an object",
        "  at LethalExpansion.Patches.Terminal_Patch.Prefix () [0x0001a] in <LethalExpansion.dll>:0",
      ].join("\n");

      const report = adapter.parseLogs(logContent, "Player.log");

      const classLoadingCause = report.rootCauses.find(
        (rc) => rc.category === "ClassLoading"
      );
      expect(classLoadingCause).toBeDefined();
      expect(classLoadingCause?.affectedModsOrPlugins).toContain(
        "CreatureLevelAndLootControl"
      );

      const nullRefCause = report.rootCauses.find(
        (rc) => rc.category === "HarmonyPatch"
      );
      expect(nullRefCause).toBeDefined();
      expect(nullRefCause?.affectedModsOrPlugins).toContain("LethalExpansion");
    });

    it("detects Valheim ZNet incompatible version / peer handshake failures", () => {
      const logContent = [
        "[Info   : Unity Log] 10/14/2026 12:05:10: Got connection SteamID 76561198012345678",
        "[Warning: Unity Log] 10/14/2026 12:05:11: Peer 76561198012345678 has incompatible version, disconnecting (ValheimPlus version mismatch)",
        "[Info   : Unity Log] ZNet: Disconnected: Incompatible version",
      ].join("\n");

      const report = adapter.parseLogs(logContent, "BepInEx/LogOutput.log");

      const networkCause = report.rootCauses.find(
        (rc) => rc.category === "Network"
      );
      expect(networkCause).toBeDefined();
      expect(networkCause?.severity).toBe("High");
      expect(networkCause?.affectedModsOrPlugins).toContain("ValheimPlus");
    });
  });

  describe("detectConflicts & resolveConflicts", () => {
    it("detects duplicates, missing Thunderstore dependencies, version mismatches, client-only packs, and 0-byte .dll files", async () => {
      const pluginsDir = path.join(tempDir, "BepInEx", "plugins");
      fs.mkdirSync(pluginsDir, { recursive: true });

      // 1. Installed dependency Jotunn v2.10.0 (older than required v2.20.0)
      const jotunnOldDir = path.join(pluginsDir, "ValheimModding-Jotunn-2.10.0");
      fs.mkdirSync(jotunnOldDir, { recursive: true });
      fs.writeFileSync(
        path.join(jotunnOldDir, "manifest.json"),
        JSON.stringify({
          name: "Jotunn",
          author: "ValheimModding",
          version_number: "2.10.0",
          description: "Jotunn library",
          dependencies: ["denikson-BepInExPack_Valheim-5.4.2202"],
        })
      );
      fs.writeFileSync(path.join(jotunnOldDir, "Jotunn.dll"), "MZ-valid-dll");

      // 2. Duplicate Jotunn v2.15.0 (still older than 2.20.0, creates duplicate_id with 2.10.0)
      const jotunnNewerDir = path.join(
        pluginsDir,
        "ValheimModding-Jotunn-2.15.0"
      );
      fs.mkdirSync(jotunnNewerDir, { recursive: true });
      fs.writeFileSync(
        path.join(jotunnNewerDir, "manifest.json"),
        JSON.stringify({
          name: "Jotunn",
          author: "ValheimModding",
          version_number: "2.15.0",
          description: "Jotunn library",
          dependencies: [],
        })
      );
      fs.writeFileSync(path.join(jotunnNewerDir, "Jotunn.dll"), "MZ-valid-dll-2");

      // 3. Plugin with missing dependency AND version mismatch on Jotunn
      const epicLootDir = path.join(pluginsDir, "RandyKnapp-EpicLoot");
      fs.mkdirSync(epicLootDir, { recursive: true });
      fs.writeFileSync(
        path.join(epicLootDir, "manifest.json"),
        JSON.stringify({
          name: "EpicLoot",
          author: "RandyKnapp",
          version_number: "0.9.5",
          description: "Adds magic loot drops",
          dependencies: [
            "ValheimModding-Jotunn-2.20.0",
            "RandyKnapp-ExtendedItemDataFramework-1.0.11",
          ],
        })
      );
      fs.writeFileSync(path.join(epicLootDir, "EpicLoot.dll"), "MZ-epicloot");

      // 4. Client-only Audio/UI pack
      const clientPackDir = path.join(pluginsDir, "CustomUI-BetterAudioPack");
      fs.mkdirSync(clientPackDir, { recursive: true });
      fs.writeFileSync(
        path.join(clientPackDir, "manifest.json"),
        JSON.stringify({
          name: "BetterAudioPack",
          author: "CustomUI",
          version_number: "1.2.0",
          description: "Client-only custom audio pack and HUD reskin",
          dependencies: [],
        })
      );
      fs.writeFileSync(
        path.join(clientPackDir, "BetterAudioPack.dll"),
        "MZ-audio"
      );

      // 5. Corrupt / 0-byte standalone .dll file
      const corruptDllPath = path.join(pluginsDir, "BrokenPlugin.dll");
      fs.writeFileSync(corruptDllPath, "");

      const report = await adapter.detectConflicts(tempDir);

      expect(report.gameFamily).toBe("bepinex");
      expect(report.totalScanned).toBe(5);
      expect(report.hasBlockingIssues).toBe(true);

      const types = report.conflicts.map((c) => c.type);
      expect(types).toContain("duplicate_id");
      expect(types).toContain("missing_dependency");
      expect(types).toContain("version_mismatch");
      expect(types).toContain("client_only_on_server");
      expect(types).toContain("corrupt_archive");

      const missingDepConflict = report.conflicts.find(
        (c) => c.type === "missing_dependency"
      );
      expect(missingDepConflict?.missingDependencyId).toBe(
        "RandyKnapp-ExtendedItemDataFramework-1.0.11"
      );

      // Test dryRun conflict resolution
      const dryRunResult = await adapter.resolveConflicts(
        report,
        "keep_newest",
        { dryRun: true }
      );
      expect(dryRunResult.dryRun).toBe(true);
      // keep_newest settles the duplicate and the corrupt DLL. It does not touch the version
      // mismatch (two different plugins) or the client-only guess.
      expect(dryRunResult.resolvedConflicts).toBe(2);
      expect(fs.existsSync(jotunnOldDir)).toBe(true);
      expect(fs.existsSync(corruptDllPath)).toBe(true);

      // Test actual conflict resolution into CONFLICTS/<sessionId>
      const realResult = await adapter.resolveConflicts(report, "keep_newest", {
        dryRun: false,
      });
      expect(realResult.dryRun).toBe(false);
      expect(realResult.quarantineDir).toContain("CONFLICTS");
      expect(fs.existsSync(realResult.quarantineDir)).toBe(true);
      // Old Jotunn (2.10.0) and the corrupt DLL quarantined; newer Jotunn (2.15.0) kept
      expect(fs.existsSync(jotunnOldDir)).toBe(false);
      expect(fs.existsSync(jotunnNewerDir)).toBe(true);
      expect(fs.existsSync(corruptDllPath)).toBe(false);
      // keep_newest is about copies of one plugin: the client-only pack and the plugin with an
      // outdated dependency are reported, not removed.
      expect(fs.existsSync(clientPackDir)).toBe(true);
      expect(fs.existsSync(epicLootDir)).toBe(true);
      expect(realResult.remainingConflicts.map((c) => c.type).sort()).toEqual([
        "client_only_on_server",
        "missing_dependency",
        "version_mismatch",
      ]);
      // Missing dependency remains unresolved until installed
      expect(
        realResult.remainingConflicts.some(
          (c) => c.type === "missing_dependency"
        )
      ).toBe(true);
    });

    it("scans 7 Days to Die Mods/ directory containing ModInfo.xml", async () => {
      const modsDir = path.join(tempDir, "Mods");
      const modA = path.join(modsDir, "AllocFixes");
      fs.mkdirSync(modA, { recursive: true });
      fs.writeFileSync(
        path.join(modA, "ModInfo.xml"),
        `<?xml version="1.0" encoding="UTF-8" ?>
        <xml>
          <Name value="ServerFixes" />
          <Version value="21.2.0" />
          <Author value="Alloc" />
          <Description value="Server fixes for 7 Days to Die" />
        </xml>`
      );

      const report = await adapter.detectConflicts(tempDir);
      expect(report.totalScanned).toBe(1);
      expect(report.mods[0].name).toBe("ServerFixes");
      expect(report.mods[0].version).toBe("21.2.0");
      expect(report.conflicts).toHaveLength(0);
    });
  });

  describe("validateSave", () => {
    it("validates an intact Valheim .db + .fwl world pair", async () => {
      const worldsDir = path.join(tempDir, "worlds_local");
      fs.mkdirSync(worldsDir, { recursive: true });
      fs.writeFileSync(
        path.join(worldsDir, "Dedicated.db"),
        Buffer.from("valheim-world-database-bytes")
      );
      fs.writeFileSync(
        path.join(worldsDir, "Dedicated.fwl"),
        Buffer.from("valheim-world-metadata-bytes")
      );

      const res = await adapter.validateSave(worldsDir);
      expect(res.valid).toBe(true);
      expect(res.detectedSaveFormat).toBe("valheim");
      expect(res.issues).toHaveLength(0);
    });

    it("flags a Valheim world when .db exists without .fwl or when either file is 0 bytes", async () => {
      const worldsDir = path.join(tempDir, "worlds_broken");
      fs.mkdirSync(worldsDir, { recursive: true });
      // Missing .fwl for Midgard, and 0-byte .db for Asgard
      fs.writeFileSync(
        path.join(worldsDir, "Midgard.db"),
        Buffer.from("midgard-db-data")
      );
      fs.writeFileSync(path.join(worldsDir, "Asgard.db"), Buffer.alloc(0));
      fs.writeFileSync(
        path.join(worldsDir, "Asgard.fwl"),
        Buffer.from("asgard-fwl")
      );

      const res = await adapter.validateSave(worldsDir);
      expect(res.valid).toBe(false);
      expect(res.detectedSaveFormat).toBe("valheim");
      expect(res.issues.some((i) => i.includes("Midgard.fwl"))).toBe(true);
      expect(res.issues.some((i) => i.includes("Asgard.db") && i.includes("0 bytes"))).toBe(
        true
      );
    });

    it("validates V Rising AutoSave_*.save.gz archives and 7DTD main.ttw + players.xml", async () => {
      const vrisingDir = path.join(tempDir, "vrising-save");
      fs.mkdirSync(vrisingDir, { recursive: true });
      fs.writeFileSync(
        path.join(vrisingDir, "AutoSave_0.save.gz"),
        zlib.gzipSync(Buffer.from("v-rising-world-state"))
      );

      const vrRes = await adapter.validateSave(vrisingDir);
      expect(vrRes.valid).toBe(true);
      expect(vrRes.detectedSaveFormat).toBe("vrising");

      const sevenDaysDir = path.join(tempDir, "7dtd-save");
      fs.mkdirSync(sevenDaysDir, { recursive: true });
      fs.writeFileSync(path.join(sevenDaysDir, "main.ttw"), "ttw-header");
      fs.writeFileSync(
        path.join(sevenDaysDir, "players.xml"),
        "<persistentplayerdata/>"
      );

      const sdRes = await adapter.validateSave(sevenDaysDir);
      expect(sdRes.valid).toBe(true);
      expect(sdRes.detectedSaveFormat).toBe("7dtd");
    });
  });

  describe("validateConfig", () => {
    it("validates a well-formed BepInEx .cfg file and flags invalid ports or malformed sections", async () => {
      const validCfg = [
        "## Settings file was created by plugin ValheimPlus v0.9.9.11",
        "[Server]",
        "# Setting type: Boolean",
        "enabled = true",
        "# Setting type: Int32",
        "ServerPort = 2456",
      ].join("\n");

      const okReport = await adapter.validateConfig(
        "BepInEx/config/valheim_plus.cfg",
        validCfg
      );
      expect(okReport.valid).toBe(true);
      expect(okReport.format).toBe("ini");
      expect(okReport.parsedData["Server.ServerPort"]).toBe(2456);
      expect(okReport.issues).toHaveLength(0);

      const invalidCfg = [
        "orphanKey = true",
        "[MalformedSection",
        "# Setting type: Boolean",
        "enabled = not_a_bool",
        "ServerPort = 99999",
        "broken_line_without_equals",
      ].join("\n");

      const badReport = await adapter.validateConfig(
        "BepInEx/config/valheim_plus.cfg",
        invalidCfg
      );
      expect(badReport.valid).toBe(false);
      expect(badReport.issues.length).toBeGreaterThanOrEqual(4);
    });

    it("validates 7 Days to Die serverconfig.xml ports, WorldGenSize, and XML structure", async () => {
      const validXml = `<?xml version="1.0"?>
<ServerSettings>
  <property name="ServerName" value="My 7DTD Server"/>
  <property name="ServerPort" value="26900"/>
  <property name="WorldGenSize" value="6144"/>
  <property name="ServerMaxPlayerCount" value="8"/>
</ServerSettings>`;

      const okXmlReport = await adapter.validateConfig(
        "serverconfig.xml",
        validXml
      );
      expect(okXmlReport.valid).toBe(true);
      expect(okXmlReport.format).toBe("xml");
      expect(okXmlReport.parsedData.ServerPort).toBe(26900);
      expect(okXmlReport.parsedData.WorldGenSize).toBe(6144);

      const invalidXml = `<?xml version="1.0"?>
<ServerSettings>
  <property name="ServerPort" value="70000"/>
  <property name="WorldGenSize" value="512"/>
  <property name="ServerMaxPlayerCount" value="0"/>
<!-- missing closing ServerSettings tag -->`;

      const badXmlReport = await adapter.validateConfig(
        "serverconfig.xml",
        invalidXml
      );
      expect(badXmlReport.valid).toBe(false);
      expect(
        badXmlReport.issues.some((i) => i.key === "ServerPort")
      ).toBe(true);
      expect(
        badXmlReport.issues.some((i) => i.key === "WorldGenSize")
      ).toBe(true);
      expect(
        badXmlReport.issues.some((i) => i.key === "ServerSettings")
      ).toBe(true);
    });
  });

  describe("checkModUpdates", () => {
    it("queries Thunderstore API using injected fetchImpl and detects newer versions", async () => {
      const mockFetch = vi.fn<FetchLike>(async (input) => {
        const url = String(input);
        if (url.includes("/ValheimModding/Jotunn/")) {
          return {
            ok: true,
            status: 200,
            async json() {
              return {
                namespace: "ValheimModding",
                name: "Jotunn",
                latest: {
                  version_number: "2.21.0",
                  download_url:
                    "https://thunderstore.io/package/download/ValheimModding/Jotunn/2.21.0/",
                },
              };
            },
          };
        }
        return {
          ok: true,
          status: 200,
          async json() {
            return {
              namespace: "RandyKnapp",
              name: "EpicLoot",
              latest: {
                version_number: "0.9.5",
                download_url:
                  "https://thunderstore.io/package/download/RandyKnapp/EpicLoot/0.9.5/",
              },
            };
          },
        };
      });

      const customAdapter = new BepInExAdapter({ fetchImpl: mockFetch });
      const updates = await customAdapter.checkModUpdates([
        {
          id: "ValheimModding-Jotunn",
          name: "Jotunn",
          version: "2.15.0",
          fileName: "ValheimModding-Jotunn",
          filePath: "/mods/ValheimModding-Jotunn",
          sizeBytes: 1024,
          sha256: "abc",
          loader: "bepinex",
          environment: "both",
          dependencies: [],
        },
        {
          id: "RandyKnapp-EpicLoot",
          name: "EpicLoot",
          version: "0.9.5",
          fileName: "RandyKnapp-EpicLoot",
          filePath: "/mods/RandyKnapp-EpicLoot",
          sizeBytes: 2048,
          sha256: "def",
          loader: "bepinex",
          environment: "both",
          dependencies: [],
        },
      ]);

      expect(mockFetch).toHaveBeenCalledTimes(2);
      expect(mockFetch).toHaveBeenCalledWith(
        "https://thunderstore.io/api/experimental/package/ValheimModding/Jotunn/",
        expect.any(Object)
      );

      expect(updates).toEqual([
        {
          modId: "ValheimModding-Jotunn",
          currentVersion: "2.15.0",
          latestVersion: "2.21.0",
          updateAvailable: true,
          downloadUrl:
            "https://thunderstore.io/package/download/ValheimModding/Jotunn/2.21.0/",
          status: "ok",
        },
        {
          modId: "RandyKnapp-EpicLoot",
          currentVersion: "0.9.5",
          latestVersion: "0.9.5",
          updateAvailable: false,
          downloadUrl:
            "https://thunderstore.io/package/download/RandyKnapp/EpicLoot/0.9.5/",
          status: "ok",
        },
      ]);
    });

    it("never turns a successful response without a usable latest version into a verified result", async () => {
      // Every body arrives with HTTP 200. The key is the package name the request ends with.
      const bodies: Record<string, unknown> = {
        Empty: {},
        NullLatest: { latest: null },
        BlankVersion: { latest: { version_number: "   " } },
        NumericVersion: { latest: { version_number: 2 } },
        FreeText: { latest: { version_number: "latest" }, version_number: "newest" },
        NullBody: null,
        ArrayBody: [],
        // Usable records: the older top-level field, and a current version with a mistyped URL.
        TopLevel: { version_number: "1.4.0", download_url: "https://example.invalid/top" },
        Current: { latest: { version_number: "1.0.0", download_url: 42 } },
      };
      const mockFetch = vi.fn<FetchLike>(async (input) => {
        const name = String(input).split("/").filter(Boolean).pop() as string;
        return { ok: true, status: 200, async json() { return bodies[name]; } };
      });
      const names = Object.keys(bodies);
      const updates = await new BepInExAdapter({ fetchImpl: mockFetch }).checkModUpdates(
        names.map((name) => ({
          id: `Author-${name}`,
          name,
          version: "1.0.0",
          fileName: `Author-${name}`,
          filePath: `/mods/Author-${name}`,
          sizeBytes: 1,
          sha256: "0",
          loader: "bepinex" as const,
          environment: "both" as const,
          dependencies: [],
        }))
      );

      expect(mockFetch).toHaveBeenCalledTimes(names.length);
      const byName = Object.fromEntries(updates.map((u) => [u.modId.replace("Author-", ""), u]));
      for (const name of ["Empty", "NullLatest", "BlankVersion", "NumericVersion", "FreeText"]) {
        expect(byName[name], name).toEqual({
          modId: `Author-${name}`,
          currentVersion: "1.0.0",
          latestVersion: "unknown",
          updateAvailable: false,
          status: "unknown",
          error: `Thunderstore returned no usable latest version for 'Author/${name}'; update status is unknown`,
        });
      }
      for (const name of ["NullBody", "ArrayBody"]) {
        expect(byName[name], name).toEqual({
          modId: `Author-${name}`,
          currentVersion: "1.0.0",
          latestVersion: "unknown",
          updateAvailable: false,
          status: "error",
          error: `Thunderstore returned a malformed package record for 'Author/${name}'`,
        });
      }
      // The installed version never stands in for an answer the registry did not give.
      expect(updates.filter((u) => u.status === "ok").map((u) => u.modId)).toEqual(["Author-TopLevel", "Author-Current"]);
      expect(byName.TopLevel).toEqual({
        modId: "Author-TopLevel",
        currentVersion: "1.0.0",
        latestVersion: "1.4.0",
        updateAvailable: true,
        downloadUrl: "https://example.invalid/top",
        status: "ok",
      });
      expect(byName.Current).toMatchObject({ latestVersion: "1.0.0", updateAvailable: false, status: "ok" });
      expect(byName.Current.downloadUrl).toBeUndefined();
    });

    it("parses Thunderstore dependency strings and compares semver accurately", () => {
      const parsed = parseThunderstoreDependency(
        "ValheimModding-Jotunn-2.20.0"
      );
      expect(parsed).toEqual({
        raw: "ValheimModding-Jotunn-2.20.0",
        namespace: "ValheimModding",
        name: "Jotunn",
        fullId: "ValheimModding-Jotunn",
        version: "2.20.0",
      });

      expect(compareSemver("2.21.0", "2.15.0")).toBe(1);
      expect(compareSemver("1.0.0", "1.0.0")).toBe(0);
      expect(compareSemver("0.9.5", "1.0.0")).toBe(-1);
    });
  });
});
