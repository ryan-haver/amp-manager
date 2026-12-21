import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ActionLedger,
  AdapterRegistry,
  BinarySearchTester,
  DeploymentPipeline,
} from "../src/index.js";
import {
  genericAmpAdapterMod,
  syncEngineMod,
} from "../src/workspace-loader.js";
import type { AmpClient } from "@amp-manager/amp-client";
import type { ServerProfile } from "@amp-manager/types";

const { SaveBackupManager } = syncEngineMod;
const { createZipArchiveBuffer } = genericAmpAdapterMod;

/**
 * Helper to create a valid Minecraft Fabric mod `.jar` (ZIP archive with `fabric.mod.json`)
 * using only Node.js built-ins.
 */
function createFabricJarBuffer(params: {
  id: string;
  name?: string;
  version: string;
  environment?: "*" | "client" | "server";
  depends?: Record<string, string>;
}): Buffer {
  const fabricModJson = {
    schemaVersion: 1,
    id: params.id,
    version: params.version,
    name: params.name ?? params.id,
    environment: params.environment ?? "*",
    depends: params.depends ?? {
      fabricloader: ">=0.15.0",
      minecraft: "1.20.1",
    },
  };

  return createZipArchiveBuffer({
    "fabric.mod.json": JSON.stringify(fabricModJson, null, 2),
  });
}

describe("@amp-manager/orchestrator", () => {
  let tempRoot: string;

  beforeEach(async () => {
    tempRoot = await fs.promises.mkdtemp(
      path.join(os.tmpdir(), "amp-orchestrator-test-")
    );
  });

  afterEach(async () => {
    if (tempRoot && fs.existsSync(tempRoot)) {
      await fs.promises.rm(tempRoot, { recursive: true, force: true });
    }
  });

  // ==========================================================================
  // 1. AdapterRegistry Tests
  // ==========================================================================
  describe("AdapterRegistry", () => {
    it("registers all 5 built-in game family adapters on construction", () => {
      const registry = new AdapterRegistry();
      const adapters = registry.listAdapters();
      const ids = adapters.map((a) => a.id);

      expect(adapters).toHaveLength(5);
      expect(ids).toEqual([
        "minecraft",
        "steam-ue",
        "bepinex",
        "source-zomboid",
        "generic-amp",
      ]);

      for (const id of ids) {
        const adapter = registry.getAdapter(id);
        expect(adapter.id).toBe(id);
        expect(adapter.displayName.length).toBeGreaterThan(0);
      }
    });

    it("resolves explicit gameFamily hints first", () => {
      const registry = new AdapterRegistry();

      expect(registry.resolveAdapter({ gameFamily: "minecraft" }).id).toBe(
        "minecraft"
      );
      expect(registry.resolveAdapter({ gameFamily: "steam-ue" }).id).toBe(
        "steam-ue"
      );
      expect(registry.resolveAdapter({ gameFamily: "bepinex" }).id).toBe(
        "bepinex"
      );
      expect(registry.resolveAdapter({ gameFamily: "source-zomboid" }).id).toBe(
        "source-zomboid"
      );
      expect(registry.resolveAdapter({ gameFamily: "generic-amp" }).id).toBe(
        "generic-amp"
      );
    });

    it("auto-resolves AMP instances across all 5 game families and guarantees universal fallback", () => {
      const registry = new AdapterRegistry();

      // 1. Minecraft
      expect(
        registry.resolveAdapter({
          module: "Minecraft",
          friendlyName: "ATM9 NeoForge Server",
        }).id
      ).toBe("minecraft");
      expect(
        registry.resolveAdapter({
          module: "GenericModule",
          templateName: "PaperMC 1.21",
        }).id
      ).toBe("minecraft");

      // 2. SteamCMD / Unreal Engine
      expect(
        registry.resolveAdapter({
          module: "GenericModule",
          applicationName: "Palworld Dedicated Server",
        }).id
      ).toBe("steam-ue");
      expect(
        registry.resolveAdapter({
          module: "GenericModule",
          friendlyName: "ARK: Survival Ascended Cluster",
        }).id
      ).toBe("steam-ue");
      expect(
        registry.resolveAdapter({
          module: "GenericModule",
          templateName: "Enshrouded",
        }).id
      ).toBe("steam-ue");

      // 3. Unity / BepInEx
      expect(
        registry.resolveAdapter({
          module: "GenericModule",
          friendlyName: "Valheim Plus Dedicated",
        }).id
      ).toBe("bepinex");
      expect(
        registry.resolveAdapter({
          module: "GenericModule",
          templateName: "V Rising Server",
        }).id
      ).toBe("bepinex");

      // 4. Source / Project Zomboid / Rust
      expect(
        registry.resolveAdapter({
          module: "GenericModule",
          friendlyName: "Project Zomboid Build 41",
        }).id
      ).toBe("source-zomboid");
      expect(
        registry.resolveAdapter({
          module: "srcdsModule",
          applicationName: "Counter-Strike 2",
        }).id
      ).toBe("source-zomboid");
      expect(
        registry.resolveAdapter({
          module: "GenericModule",
          friendlyName: "Rust Oxide Wipe Server",
        }).id
      ).toBe("source-zomboid");

      // 5. Generic AMP (Factorio, Terraria, Space Engineers, and arbitrary unknown templates)
      expect(
        registry.resolveAdapter({
          module: "GenericModule",
          friendlyName: "Factorio Space Age",
        }).id
      ).toBe("generic-amp");
      expect(
        registry.resolveAdapter({
          module: "GenericModule",
          templateName: "CustomUnlistedIndieGameServer",
          instanceId: "inst-999",
        }).id
      ).toBe("generic-amp");
      expect(registry.resolveAdapter({}).id).toBe("generic-amp");
    });
  });

  // ==========================================================================
  // 2. ActionLedger Tests
  // ==========================================================================
  describe("ActionLedger", () => {
    it("records actions, persists to disk, and filters history", () => {
      const ledgerFile = path.join(tempRoot, "ledger", "history.json");
      const ledger = new ActionLedger(ledgerFile, 50);

      const entry1 = ledger.recordAction({
        type: "diagnose",
        instanceId: "mc-01",
        gameFamily: "minecraft",
        description: "Diagnosed Mixin conflict in latest.log",
        status: "success",
      });

      const entry2 = ledger.recordAction({
        type: "deploy",
        instanceId: "pal-01",
        gameFamily: "steam-ue",
        description: "Deployed Palworld pak mods",
        status: "failure",
      });

      const entry3 = ledger.recordAction({
        type: "backup",
        instanceId: "mc-01",
        gameFamily: "minecraft",
        description: "Backed up Overworld save",
        status: "success",
      });

      expect(entry1.actionId).toBeTruthy();
      expect(ledger.getAction(entry1.actionId)?.description).toBe(
        "Diagnosed Mixin conflict in latest.log"
      );

      // Filter by gameFamily
      expect(ledger.getHistory({ gameFamily: "minecraft" })).toHaveLength(2);
      // Filter by status
      expect(ledger.getHistory({ status: "failure" })).toHaveLength(1);
      // Filter by type
      expect(ledger.getHistory({ type: "backup" })).toHaveLength(1);
      // Filter by last N
      const lastOne = ledger.getHistory({ last: 1 });
      expect(lastOne).toHaveLength(1);
      expect(lastOne[0].actionId).toBe(entry3.actionId);

      // Reload from disk in a fresh ActionLedger instance
      const reloaded = new ActionLedger(ledgerFile);
      expect(reloaded.getHistory()).toHaveLength(3);
      expect(reloaded.getAction(entry2.actionId)?.status).toBe("failure");
    });

    it("rolls back save_backup, conflict_quarantine, and config_snapshot actions and records rollback entries", async () => {
      const ledgerFile = path.join(tempRoot, "rollback-ledger.json");
      const ledger = new ActionLedger(ledgerFile);
      const saveManager = new SaveBackupManager(
        path.join(tempRoot, "backups")
      );

      // --- A. Test save_backup rollback ---
      const worldDir = path.join(tempRoot, "world");
      await fs.promises.mkdir(path.join(worldDir, "region"), {
        recursive: true,
      });
      await fs.promises.writeFile(
        path.join(worldDir, "level.dat"),
        "INTACT_LEVEL_DAT_V1",
        "utf8"
      );
      await fs.promises.writeFile(
        path.join(worldDir, "region", "r.0.0.mca"),
        "INTACT_REGION_DATA",
        "utf8"
      );

      const manifest = await saveManager.createBackup({
        sourcePath: worldDir,
        gameFamily: "minecraft",
        description: "Before risky mod update",
      });

      const backupAction = ledger.recordAction({
        type: "backup",
        instanceId: "mc-prod",
        gameFamily: "minecraft",
        description: "Pre-update save backup",
        status: "success",
        rollbackData: {
          type: "save_backup",
          backupPath: manifest.archivePath,
          targetPath: worldDir,
        },
      });

      // Corrupt the world directory
      await fs.promises.writeFile(
        path.join(worldDir, "level.dat"),
        "CORRUPTED_DATA",
        "utf8"
      );
      await fs.promises.unlink(path.join(worldDir, "region", "r.0.0.mca"));

      const saveRb = await ledger.rollbackAction(backupAction.actionId, {
        saveManager,
      });
      expect(saveRb.success).toBe(true);
      expect(
        await fs.promises.readFile(path.join(worldDir, "level.dat"), "utf8")
      ).toBe("INTACT_LEVEL_DAT_V1");
      expect(
        await fs.promises.readFile(
          path.join(worldDir, "region", "r.0.0.mca"),
          "utf8"
        )
      ).toBe("INTACT_REGION_DATA");
      expect(ledger.getAction(backupAction.actionId)?.status).toBe(
        "rolled_back"
      );

      // --- B. Test conflict_quarantine rollback ---
      const modsDir = path.join(tempRoot, "mods");
      const quarantineSessionDir = path.join(
        modsDir,
        "CONFLICTS",
        "session-test-01"
      );
      await fs.promises.mkdir(quarantineSessionDir, { recursive: true });
      const quarantinedJarPath = path.join(
        quarantineSessionDir,
        "jei-1.20.1-old.jar"
      );
      const originalJarPath = path.join(modsDir, "jei-1.20.1-old.jar");
      await fs.promises.writeFile(
        quarantinedJarPath,
        "QUARANTINED_JAR_BYTES",
        "utf8"
      );

      const quarantineAction = ledger.recordAction({
        type: "remediate",
        instanceId: "mc-prod",
        gameFamily: "minecraft",
        description: "Quarantined duplicate JEI jar",
        status: "success",
        rollbackData: {
          type: "conflict_quarantine",
          backupPath: quarantineSessionDir,
          targetPath: modsDir,
          sessionId: "session-test-01",
        },
        details: {
          movedFiles: [
            {
              from: originalJarPath,
              to: quarantinedJarPath,
              reason: "Duplicate mod ID",
              sha256: crypto.createHash("sha256").update("QUARANTINED_JAR_BYTES").digest("hex"),
            },
          ],
        },
      });

      const quarantineRb = await ledger.rollbackAction(
        quarantineAction.actionId
      );
      expect(quarantineRb.success).toBe(true);
      expect(fs.existsSync(originalJarPath)).toBe(true);
      expect(await fs.promises.readFile(originalJarPath, "utf8")).toBe(
        "QUARANTINED_JAR_BYTES"
      );
      expect(ledger.getAction(quarantineAction.actionId)?.status).toBe(
        "rolled_back"
      );

      // --- C. Test config_snapshot rollback ---
      const configPath = path.join(tempRoot, "server.properties");
      const originalConfig = "server-port=25565\nmax-tick-time=60000\n";
      const brokenConfig = "server-port=25565\nmax-tick-time=10\n";
      await fs.promises.writeFile(configPath, brokenConfig, "utf8");

      const configAction = ledger.recordAction({
        type: "config_patch",
        instanceId: "mc-prod",
        gameFamily: "minecraft",
        description: "Patched server.properties",
        status: "success",
        rollbackData: {
          type: "config_snapshot",
          targetPath: configPath,
          previousConfigContent: originalConfig,
        },
      });

      const configRb = await ledger.rollbackAction(configAction.actionId);
      expect(configRb.success).toBe(true);
      expect(await fs.promises.readFile(configPath, "utf8")).toBe(
        originalConfig
      );
      expect(ledger.getAction(configAction.actionId)?.status).toBe(
        "rolled_back"
      );

      // Verify all 3 rollback actions were recorded in the ledger
      const rollbackEntries = ledger.getHistory({ type: "rollback" });
      expect(rollbackEntries).toHaveLength(3);
      expect(rollbackEntries.every((e) => e.status === "success")).toBe(true);
    });
  });

  // ==========================================================================
  // 3. DeploymentPipeline Tests
  // ==========================================================================
  describe("DeploymentPipeline", () => {
    it("executes all 7 stages in dryRun mode without mutating remoteMods or creating backups", async () => {
      const stagingModsDir = path.join(tempRoot, "staging-mods");
      const remoteModsDir = path.join(tempRoot, "remote-mods");
      const remoteSaveDir = path.join(tempRoot, "remote-world");
      const backupDir = path.join(tempRoot, "backups");

      await fs.promises.mkdir(stagingModsDir, { recursive: true });
      await fs.promises.mkdir(remoteModsDir, { recursive: true });
      await fs.promises.mkdir(path.join(remoteSaveDir, "region"), {
        recursive: true,
      });

      // Create duplicate mods in staging to trigger Stage 2 & Stage 3
      await fs.promises.writeFile(
        path.join(stagingModsDir, "sodium-1.0.0.jar"),
        createFabricJarBuffer({ id: "sodium", version: "1.0.0" })
      );
      await fs.promises.writeFile(
        path.join(stagingModsDir, "sodium-1.2.0.jar"),
        createFabricJarBuffer({ id: "sodium", version: "1.2.0" })
      );
      await fs.promises.writeFile(
        path.join(remoteSaveDir, "level.dat"),
        "WORLD_SAVE_DATA",
        "utf8"
      );

      const profile: ServerProfile = {
        transport: "local",
        profileName: "mc-fabric-dryrun",
        displayName: "Minecraft Fabric Dry-Run Server",
        gameFamily: "minecraft",
        enabled: true,
        paths: {
          localStagingMods: stagingModsDir,
          remoteMods: remoteModsDir,
          remoteSavePath: remoteSaveDir,
          localBackupDir: backupDir,
        },
      };

      const ledger = new ActionLedger();
      const pipeline = new DeploymentPipeline({ ledger });

      const result = await pipeline.run({
        profile,
        dryRun: true,
        autoResolveConflicts: true,
        conflictPolicy: "keep_newest",
      });

      expect(result.success).toBe(true);
      expect(result.dryRun).toBe(true);
      expect(result.rolledBack).toBe(false);
      expect(result.steps).toHaveLength(7);
      expect(result.conflictReport?.conflicts.length).toBeGreaterThan(0);
      expect(result.syncResult?.plan.toUpload.length).toBe(2);

      // Verify remoteMods was not mutated during dryRun
      expect(await fs.promises.readdir(remoteModsDir)).toHaveLength(0);
      // Verify both staging jars still exist (dryRun conflict resolution didn't move files)
      expect(
        fs.existsSync(path.join(stagingModsDir, "sodium-1.0.0.jar"))
      ).toBe(true);
      expect(
        fs.existsSync(path.join(stagingModsDir, "sodium-1.2.0.jar"))
      ).toBe(true);
    });

    it("executes all 7 stages in live mode and automatically rolls back to Stage 4 backup when Stage 7 health probe fails", async () => {
      const stagingModsDir = path.join(tempRoot, "live-staging");
      const remoteModsDir = path.join(tempRoot, "live-remote-mods");
      const remoteSaveDir = path.join(tempRoot, "live-world");
      const backupDir = path.join(tempRoot, "live-backups");

      await fs.promises.mkdir(stagingModsDir, { recursive: true });
      await fs.promises.mkdir(remoteModsDir, { recursive: true });
      await fs.promises.mkdir(path.join(remoteSaveDir, "region"), {
        recursive: true,
      });

      // Populate initial world save
      await fs.promises.writeFile(
        path.join(remoteSaveDir, "level.dat"),
        "CLEAN_WORLD_HEADER_V1",
        "utf8"
      );
      await fs.promises.writeFile(
        path.join(remoteSaveDir, "region", "r.0.0.mca"),
        "CLEAN_CHUNK_DATA_V1",
        "utf8"
      );

      // Populate staging mods with duplicate versions (1.0.0 and 2.0.0) + another mod
      await fs.promises.writeFile(
        path.join(stagingModsDir, "lithium-1.0.0.jar"),
        createFabricJarBuffer({ id: "lithium", version: "1.0.0" })
      );
      await fs.promises.writeFile(
        path.join(stagingModsDir, "lithium-2.0.0.jar"),
        createFabricJarBuffer({ id: "lithium", version: "2.0.0" })
      );
      await fs.promises.writeFile(
        path.join(stagingModsDir, "ferritecore-6.0.1.jar"),
        createFabricJarBuffer({ id: "ferritecore", version: "6.0.1" })
      );

      let state = "Ready";
      const mockAmpClient = {
        getStatus: vi.fn(async () => ({ appState: state, running: state === "Ready" })),
        stopInstance: vi.fn(async () => { state = "Stopped"; return { Status: true }; }),
        startInstance: vi.fn(async () => { state = "Ready"; return { Status: true }; }),
      } as unknown as AmpClient;

      const profile: ServerProfile = {
        transport: "local",
        profileName: "mc-fabric-prod",
        displayName: "Minecraft Fabric Production",
        gameFamily: "minecraft",
        enabled: true,
        amp: {
          apiUrl: "http://127.0.0.1:8080",
          instanceId: "inst-mc-01",
        },
        paths: {
          localStagingMods: stagingModsDir,
          remoteMods: remoteModsDir,
          remoteSavePath: remoteSaveDir,
          localBackupDir: backupDir,
        },
      };

      const ledger = new ActionLedger();
      const saveManager = new SaveBackupManager(backupDir);
      const pipeline = new DeploymentPipeline({
        ledger,
        saveManager,
        ampClient: mockAmpClient,
      });

      // 1. Live execution (healthy)
      const liveResult = await pipeline.run({
        profile,
        dryRun: false,
        autoResolveConflicts: true,
        conflictPolicy: "keep_newest",
      });

      expect(liveResult.success, JSON.stringify(liveResult.steps)).toBe(true);
      expect(liveResult.rolledBack).toBe(false);
      expect(liveResult.steps).toHaveLength(7);
      expect(liveResult.backupManifest).toBeDefined();
      expect(mockAmpClient.stopInstance).toHaveBeenCalledWith("inst-mc-01");
      expect(mockAmpClient.startInstance).toHaveBeenCalledWith("inst-mc-01");

      // Older duplicate lithium-1.0.0.jar was quarantined in Stage 3, so only 2 mods synced to remoteModsDir
      const deployedFiles = await fs.promises.readdir(remoteModsDir);
      expect(deployedFiles.sort()).toEqual([
        "ferritecore-6.0.1.jar",
        "lithium-2.0.0.jar",
      ]);

      // 2. Now test a deployment where Stage 7 fails (simulateHealthFailure: true)
      // Add a new broken mod in staging and mutate the world save during start to verify Stage 4 backup restoration
      await fs.promises.writeFile(
        path.join(stagingModsDir, "broken-mod-1.0.0.jar"),
        createFabricJarBuffer({ id: "broken_mod", version: "1.0.0" })
      );

      let failedStarts = 0;
      const mockFailingAmpClient = {
        getStatus: vi.fn(async () => ({ appState: state, running: state === "Ready" })),
        stopInstance: vi.fn(async () => { state = "Stopped"; return { Status: true }; }),
        startInstance: vi.fn().mockImplementation(async () => {
          state = "Ready";
          if (failedStarts++ > 0) return { Status: true };
          // Simulate server startup corrupting level.dat before failing health probe
          await fs.promises.writeFile(
            path.join(remoteSaveDir, "level.dat"),
            "CORRUPTED_DURING_FAILED_BOOT",
            "utf8"
          );
          return { Status: true };
        }),
      } as unknown as AmpClient;

      const failingPipeline = new DeploymentPipeline({
        ledger,
        saveManager,
        ampClient: mockFailingAmpClient,
      });

      const failedResult = await failingPipeline.run({
        profile,
        dryRun: false,
        simulateHealthFailure: true,
      });

      expect(failedResult.success).toBe(false);
      expect(failedResult.rolledBack).toBe(true);
      expect(failedResult.steps).toHaveLength(7);
      expect(failedResult.steps[6].status).toBe("failed");

      // Verify Stage 4 world save backup was automatically restored!
      const restoredLevelDat = await fs.promises.readFile(
        path.join(remoteSaveDir, "level.dat"),
        "utf8"
      );
      expect(restoredLevelDat).toBe("CLEAN_WORLD_HEADER_V1");

      // Verify remoteMods was also rolled back to exclude broken-mod-1.0.0.jar
      const rolledBackMods = await fs.promises.readdir(remoteModsDir);
      expect(rolledBackMods.sort()).toEqual([
        "ferritecore-6.0.1.jar",
        "lithium-2.0.0.jar",
      ]);

      // Verify rollback was recorded in ActionLedger
      const rollbackHistory = ledger.getHistory({ type: "rollback" });
      expect(rollbackHistory.length).toBeGreaterThanOrEqual(1);
    });
  });

  // ==========================================================================
  // 4. BinarySearchTester Tests
  // ==========================================================================
  describe("BinarySearchTester", () => {
    it("isolates a single crashing mod among 16 mods including baseline verification using O(log N) binary search", async () => {
      const modsDir = path.join(tempRoot, "bisect-mods");
      await fs.promises.mkdir(modsDir, { recursive: true });

      const candidateFiles: string[] = [];
      for (let i = 1; i <= 16; i++) {
        const fileName = `mod-${String(i).padStart(2, "0")}.jar`;
        candidateFiles.push(fileName);
        await fs.promises.writeFile(
          path.join(modsDir, fileName),
          createFabricJarBuffer({
            id: `mod_${i}`,
            version: `1.${i}.0+mc1.20.1`,
          })
        );
      }

      const tester = new BinarySearchTester();

      // Test isolating culprit at index 10 ("mod-11.jar")
      const crashingMod = "mod-11.jar";
      const result = await tester.bisectMods({
        modsDir,
        candidateFiles,
        testRunner: async (activeFiles) => {
          const hasCulprit = activeFiles.includes(crashingMod);
          return {
            passed: !hasCulprit,
            errorSignature: hasCulprit
              ? "MixinApplyError: mod-11 failed mixin injection"
              : undefined,
          };
        },
      });

      expect(result.totalTested).toBe(16);
      expect(result.iterations).toBeLessThanOrEqual(7);
      expect(result.culpritFiles).toEqual([crashingMod]);
      expect(result.logSummary.length).toBe(result.iterations);

      // Test isolating culprit at the upper boundary ("mod-16.jar") including baseline verification
      const boundaryResult = await tester.bisectMods({
        modsDir,
        candidateFiles,
        testRunner: async (activeFiles) => ({
          passed: !activeFiles.includes("mod-16.jar"),
          errorSignature: "Crash in mod-16",
        }),
      });
      expect(boundaryResult.totalTested).toBe(16);
      expect(boundaryResult.iterations).toBeLessThanOrEqual(7);
      expect(boundaryResult.culpritFiles).toEqual(["mod-16.jar"]);

      // Test default runner with crashingModHint and auto-discovered candidateFiles
      const hintResult = await tester.bisectMods({
        modsDir,
        crashingModHint: "mod-14",
      });
      expect(hintResult.totalTested).toBe(16);
      expect(hintResult.iterations).toBeLessThanOrEqual(6);
      expect(hintResult.culpritFiles).toEqual([]);
      expect(hintResult.suspectedFiles).toEqual(["mod-14.jar"]);
      expect(hintResult.evidence).toBe("heuristic");

      // Verify all 16 files remain intact on disk after physical staging restore
      const remainingOnDisk = await fs.promises.readdir(modsDir);
      expect(remainingOnDisk.sort()).toEqual([...candidateFiles].sort());
    });

    it("generates a cross-version compatibility matrix for scanned mods", async () => {
      const modsDir = path.join(tempRoot, "cross-version-mods");
      await fs.promises.mkdir(modsDir, { recursive: true });

      // Mod 1: Compatible with 1.20.x
      await fs.promises.writeFile(
        path.join(modsDir, "jei-1.20.1-15.2.0.jar"),
        createFabricJarBuffer({
          id: "jei",
          version: "15.2.0+mc1.20.1",
          depends: { minecraft: ">=1.20.1 <1.21.0" },
        })
      );

      // Mod 2: Universal / version-agnostic library
      await fs.promises.writeFile(
        path.join(modsDir, "cloth-config-11.1.106.jar"),
        createFabricJarBuffer({
          id: "cloth-config",
          version: "11.1.106",
          depends: { minecraft: "*" },
        })
      );

      const tester = new BinarySearchTester();
      const checkResult = await tester.crossVersionCheck({
        modsDir,
        gameFamily: "minecraft",
        targetVersions: ["1.20.1", "1.20.4", "1.21.1"],
      });

      expect(checkResult.gameFamily).toBe("minecraft");
      expect(checkResult.modsScanned).toBe(2);
      expect(checkResult.matrix).toHaveLength(2);

      const jeiRow = checkResult.matrix.find((m) => m.modId === "jei");
      expect(jeiRow).toBeDefined();
      expect(jeiRow?.compatibility["1.20.1"]).toBe(true);
      expect(jeiRow?.compatibility["1.20.4"]).toBe(true);
      expect(jeiRow?.compatibility["1.21.1"]).toBe(false);

      const clothRow = checkResult.matrix.find(
        (m) => m.modId === "cloth-config"
      );
      expect(clothRow).toBeDefined();
      expect(clothRow?.compatibility["1.20.1"]).toBeNull();
      expect(clothRow?.compatibility["1.21.1"]).toBeNull();
    });
  });
});
