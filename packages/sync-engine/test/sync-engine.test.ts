import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { AmpInstance } from "@amp-manager/types";
import {
  AmpFileManagerTransport,
  ConfigEngine,
  CredentialVault,
  DeltaSyncEngine,
  ProfileManager,
  SaveBackupManager,
  type RemoteSyncTransport,
  type ServerProfile,
  type SyncFileMetadata,
} from "../src/index.js";

describe("@amp-manager/sync-engine", () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "amp-sync-engine-test-"));
  });

  afterEach(() => {
    if (tempDir && fs.existsSync(tempDir)) {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  // ==========================================================================
  // 1. CredentialVault
  // ==========================================================================
  describe("CredentialVault", () => {
    it("performs AES-256-GCM encryption round-trip and stores unreadable ciphertext on disk", () => {
      const vault = new CredentialVault({
        storageDir: path.join(tempDir, "creds"),
        secretKey: "test-suite-master-secret-key",
      });

      const filePath = vault.saveCredentials(
        "amp.example.com",
        "admin",
        "SuperSecret!Password#2026",
        { port: 8080, metadata: { env: "prod" } }
      );

      expect(fs.existsSync(filePath)).toBe(true);
      const rawJson = fs.readFileSync(filePath, "utf8");
      expect(rawJson).not.toContain("SuperSecret!Password#2026");

      const retrieved = vault.getCredentials("amp.example.com");
      expect(retrieved).not.toBeNull();
      expect(retrieved?.hostname).toBe("amp.example.com");
      expect(retrieved?.username).toBe("admin");
      expect(retrieved?.password).toBe("SuperSecret!Password#2026");
      expect(retrieved?.port).toBe(8080);
      expect(retrieved?.metadata).toEqual({ env: "prod" });
    });

    it("sanitizes hostnames with ports, protocols, or traversal characters", () => {
      const vault = new CredentialVault({ storageDir: path.join(tempDir, "creds"), secretKey: "test-key" });
      const cachePath = vault.getCacheFilePath("https://192.168.1.50:8080/../server");

      expect(path.basename(cachePath)).toMatch(/^https_192\.168\.1\.50_8080_server-[0-9a-f]{16}\.cred\.json$/);
      expect(path.dirname(cachePath)).toBe(path.join(tempDir, "creds"));
    });

    it("lists saved servers and deletes credentials cleanly", () => {
      const vault = new CredentialVault({ storageDir: path.join(tempDir, "creds"), secretKey: "test-key" });
      vault.saveCredentials("mc-node-01.local", "ampadmin", "pass1", { port: 2223 });
      vault.saveCredentials("palworld-node-02.local", "paladmin", "pass2", { port: 2224 });

      const list = vault.listSavedServers();
      expect(list).toHaveLength(2);
      expect(list.map((s) => s.hostname)).toEqual([
        "mc-node-01.local",
        "palworld-node-02.local",
      ]);

      const removed = vault.removeCredentials("mc-node-01.local");
      expect(removed).toBe(true);
      expect(vault.getCredentials("mc-node-01.local")).toBeNull();
      expect(vault.removeCredentials("mc-node-01.local")).toBe(false);
      expect(vault.listSavedServers()).toHaveLength(1);
    });
  });

  // ==========================================================================
  // 2. ProfileManager
  // ==========================================================================
  describe("ProfileManager", () => {
    it("persists profiles, switches active profile, and reloads from JSON", () => {
      const configFilePath = path.join(tempDir, "server-profiles.json");
      const manager = new ProfileManager({
        configFilePath,
        scriptRoot: "/opt/amp-scripts",
        env: {
          USERPROFILE: "C:/Users/TestAdmin",
          AMP_DATA_ROOT: "/var/amp/data",
        },
      });

      const mcProfile: ServerProfile = {
        profileName: "mc-neoforge",
        displayName: "ATM10 NeoForge Server",
        gameFamily: "minecraft",
        enabled: true,
        amp: {
          apiUrl: "http://127.0.0.1:8080",
          instanceId: "inst-mc-01",
          username: "admin",
        },
        paths: {
          localStagingMods: "$SCRIPTROOT/staging/mods",
          remoteMods: "$env:AMP_DATA_ROOT/Minecraft/mods",
          localBackupDir: "%USERPROFILE%/Backups/mc",
          configFiles: ["%SCRIPTROOT%/configs/server.properties"],
        },
      };

      const palProfile: ServerProfile = {
        profileName: "palworld-main",
        displayName: "Palworld Dedicated",
        gameFamily: "steam-ue",
        enabled: true,
        paths: {
          remoteSavePath: "$env:AMP_DATA_ROOT/Pal/Saved",
        },
      };

      manager.upsertProfile(mcProfile);
      manager.upsertProfile(palProfile);

      expect(manager.listProfiles()).toHaveLength(2);
      expect(manager.getActiveProfile(false)?.profileName).toBe("mc-neoforge");

      // Switch active profile
      const switched = manager.setActiveProfile("palworld-main");
      expect(switched.profileName).toBe("palworld-main");
      expect(switched.paths.remoteSavePath).toBe("/var/amp/data/Pal/Saved");

      // Re-instantiate ProfileManager from disk and verify persistence
      const reloadedManager = new ProfileManager({
        configFilePath,
        scriptRoot: "/opt/amp-scripts",
        env: {
          USERPROFILE: "C:/Users/TestAdmin",
          AMP_DATA_ROOT: "/var/amp/data",
        },
      });

      expect(reloadedManager.getActiveProfile()?.profileName).toBe("palworld-main");

      const expandedMc = reloadedManager.getProfile("mc-neoforge", true);
      expect(expandedMc).not.toBeNull();
      expect(expandedMc?.paths.localStagingMods).toBe("/opt/amp-scripts/staging/mods");
      expect(expandedMc?.paths.remoteMods).toBe("/var/amp/data/Minecraft/mods");
      expect(expandedMc?.paths.localBackupDir).toBe("C:/Users/TestAdmin/Backups/mc");
      expect(expandedMc?.paths.configFiles).toEqual(["/opt/amp-scripts/configs/server.properties"]);
    });

    it("seamlessly upgrades legacy v3 server_profiles.json and discovers AMP fleet profiles", () => {
      const legacyConfigPath = path.join(tempDir, "legacy_server_profiles.json");
      fs.writeFileSync(
        legacyConfigPath,
        JSON.stringify({
          activeProfile: "survival-prod",
          profiles: {
            "survival-prod": {
              displayName: "Survival (Production)",
              enabled: true,
              sftp: {
                hostname: "sftp.example.invalid",
                port: 2222,
                username: "operator@example.invalid",
              },
              amp: {
                apiUrl: "https://amp.example.invalid",
                instanceName: "Survival01",
                instanceId: "11111111-aaaa-4bbb-8ccc-000000000001",
                username: "operator@example.invalid",
              },
              paths: {
                localClientMods: "$SCRIPTROOT/client_mods",
                remoteMods: "/Minecraft/mods",
                remoteWorld: "/Minecraft/world",
              },
            },
          },
        }),
        "utf8"
      );

      const manager = new ProfileManager({
        configFilePath: legacyConfigPath,
        scriptRoot: "/srv/amp-manager",
      });

      const migrated = manager.getProfile("survival-prod", true);
      expect(migrated).not.toBeNull();
      expect(migrated?.gameFamily).toBe("minecraft");
      expect(migrated?.paths.localStagingMods).toBe("/srv/amp-manager/client_mods");
      expect(migrated?.paths.remoteSavePath).toBe("/Minecraft/world");

      const instance: AmpInstance = {
        instanceId: "11111111-aaaa-4bbb-8ccc-000000000002",
        targetId: "00000000",
        instanceName: "Creative-Bedrock01",
        friendlyName: "Creative-Bedrock",
        module: "GenericModule",
        moduleDisplayName: "Minecraft Bedrock",
        appState: "Ready",
        running: true,
        ip: "0.0.0.0",
        port: 8081,
        sftpPort: 2223,
      };
      const discovered = manager.discoverProfilesFromAmpInstances(
        [instance],
        {
          apiUrl: "https://amp.example.invalid",
          username: "operator@example.invalid",
          sftpHostname: "sftp.example.invalid",
        }
      );

      expect(discovered).toHaveLength(1);
      expect(discovered[0]?.profileName).toBe("creative-bedrock01");
      expect(discovered[0]?.sftp?.port).toBe(2223);
    });
  });

  // ==========================================================================
  // 3. DeltaSyncEngine
  // ==========================================================================
  describe("DeltaSyncEngine", () => {
    it("calculates SHA256 delta plan, supports dry-run, incremental updates, and orphan pruning", async () => {
      const sourceDir = path.join(tempDir, "staging-mods");
      const targetDir = path.join(tempDir, "remote-mods");
      fs.mkdirSync(path.join(sourceDir, "nested"), { recursive: true });
      fs.mkdirSync(targetDir, { recursive: true });

      // Populate initial source and target
      fs.writeFileSync(path.join(sourceDir, "jei-1.0.jar"), "jei-v1-binary-data");
      fs.writeFileSync(path.join(sourceDir, "create-0.5.jar"), "create-v0.5-unchanged");
      fs.writeFileSync(path.join(sourceDir, "nested", "kubejs-script.js"), "console.log('v1');");

      fs.writeFileSync(path.join(targetDir, "jei-1.0.jar"), "jei-v0-old-binary-data");
      fs.writeFileSync(path.join(targetDir, "create-0.5.jar"), "create-v0.5-unchanged");
      fs.writeFileSync(path.join(targetDir, "obsolete-mod.jar"), "orphan-to-remove");

      const engine = new DeltaSyncEngine();

      // 1. Calculate plan
      const plan = await engine.calculatePlan(sourceDir, targetDir);
      expect(plan.toUpload.map((f) => f.relativePath)).toEqual(["nested/kubejs-script.js"]);
      expect(plan.toUpdate.map((f) => f.relativePath)).toEqual(["jei-1.0.jar"]);
      expect(plan.toDelete).toEqual(["obsolete-mod.jar"]);
      expect(plan.unchangedCount).toBe(1);
      expect(plan.totalTransferBytes).toBe(
        Buffer.byteLength("nested/kubejs-script.js") > 0
          ? Buffer.byteLength("console.log('v1');") + Buffer.byteLength("jei-v1-binary-data")
          : 0
      );

      // 2. Dry-run should not mutate targetDir
      const dryRunResult = await engine.syncDirectories(sourceDir, targetDir, {
        dryRun: true,
        deleteOrphans: true,
      });
      expect(dryRunResult.dryRun).toBe(true);
      expect(dryRunResult.uploadedCount).toBe(0);
      expect(dryRunResult.updatedCount).toBe(0);
      expect(dryRunResult.deletedCount).toBe(0);
      expect(fs.existsSync(path.join(targetDir, "obsolete-mod.jar"))).toBe(true);
      expect(fs.existsSync(path.join(targetDir, "nested", "kubejs-script.js"))).toBe(false);

      // 3. Execute live sync with deleteOrphans = false first (incremental update only)
      const incrementalResult = await engine.syncDirectories(sourceDir, targetDir, {
        dryRun: false,
        deleteOrphans: false,
      });
      expect(incrementalResult.success).toBe(true);
      expect(incrementalResult.uploadedCount).toBe(1);
      expect(incrementalResult.updatedCount).toBe(1);
      expect(incrementalResult.deletedCount).toBe(0);
      expect(fs.readFileSync(path.join(targetDir, "jei-1.0.jar"), "utf8")).toBe(
        "jei-v1-binary-data"
      );
      expect(fs.existsSync(path.join(targetDir, "obsolete-mod.jar"))).toBe(true);

      // 4. Execute live sync with deleteOrphans = true (orphan pruning)
      const pruneResult = await engine.syncDirectories(sourceDir, targetDir, {
        dryRun: false,
        deleteOrphans: true,
      });
      expect(pruneResult.success).toBe(true);
      expect(pruneResult.uploadedCount).toBe(0);
      expect(pruneResult.updatedCount).toBe(0);
      expect(pruneResult.deletedCount).toBe(1);
      expect(pruneResult.plan.unchangedCount).toBe(3);
      expect(fs.existsSync(path.join(targetDir, "obsolete-mod.jar"))).toBe(false);
    });

    it("supports pluggable RemoteSyncTransport adapters and AmpFileManagerTransport over HTTPS", async () => {
      const sourceDir = path.join(tempDir, "local-src");
      fs.mkdirSync(sourceDir, { recursive: true });
      fs.writeFileSync(path.join(sourceDir, "plugin.dll"), "bepinex-harmony-plugin");

      const virtualRemote = new Map<string, SyncFileMetadata>();
      const uploadedFiles: string[] = [];

      const mockTransport: RemoteSyncTransport = {
        async listFiles() {
          return virtualRemote;
        },
        async putFile(_localSource, _targetDir, relativePath) {
          uploadedFiles.push(relativePath);
        },
        async deleteFile(_targetDir, relativePath) {
          virtualRemote.delete(relativePath);
        },
      };

      const engine = new DeltaSyncEngine(mockTransport);
      const result = await engine.syncDirectories(sourceDir, "/remote/bepinex/plugins");

      expect(result.success).toBe(true);
      expect(result.uploadedCount).toBe(1);
      expect(uploadedFiles).toEqual(["plugin.dll"]);

      // Test AmpFileManagerTransport chunked upload/list/delete
      const remoteFiles = new Map<string, Buffer>([
        ["/Minecraft/mods/stale.jar", Buffer.from("old-stale-jar")],
      ]);
      const ampTransport = new AmpFileManagerTransport({
        instanceId: "inst-01",
        chunkSizeBytes: 8,
        client: {
          async listDirectory(dir) {
            const entries = [];
            for (const [fPath, buf] of remoteFiles.entries()) {
              if (fPath.startsWith(dir + "/")) {
                const name = fPath.slice(dir.length + 1);
                if (!name.includes("/")) {
                  entries.push({
                    filename: name,
                    isDirectory: false,
                    sizeBytes: buf.length,
                  });
                }
              }
            }
            return entries;
          },
          async readFileChunk(filePath, offset = 0, length = 65536) {
            const buf = remoteFiles.get(filePath) ?? Buffer.alloc(0);
            const slice = buf.subarray(offset, offset + length);
            return {
              base64Data: slice.toString("base64"),
              bytesRead: slice.length,
            };
          },
          async writeFileChunk(filePath, base64Data, offset = 0) {
            const chunk = Buffer.from(base64Data, "base64");
            const existing = offset === 0 ? Buffer.alloc(0) : (remoteFiles.get(filePath) ?? Buffer.alloc(0));
            const next = Buffer.alloc(Math.max(existing.length, offset + chunk.length));
            existing.copy(next, 0);
            chunk.copy(next, offset);
            remoteFiles.set(filePath, next);
            return { success: true };
          },
          async deleteRemotePath(filePath) {
            remoteFiles.delete(filePath);
            return { success: true };
          },
        },
      });

      const ampSyncEngine = new DeltaSyncEngine(ampTransport);
      const ampSyncRes = await ampSyncEngine.syncDirectories(sourceDir, "/Minecraft/mods", {
        deleteOrphans: true,
      });

      expect(ampSyncRes.success).toBe(true);
      expect(ampSyncRes.uploadedCount).toBe(1);
      expect(ampSyncRes.deletedCount).toBe(1);
      expect(remoteFiles.get("/Minecraft/mods/plugin.dll")?.toString("utf8")).toBe(
        "bepinex-harmony-plugin"
      );
      expect(remoteFiles.has("/Minecraft/mods/stale.jar")).toBe(false);
    });
  });

  // ==========================================================================
  // 4. SaveBackupManager
  // ==========================================================================
  describe("SaveBackupManager", () => {
    it("creates backups, verifies SHA256 integrity, detects corruption, restores saves, and applies retention", async () => {
      const worldDir = path.join(tempDir, "world");
      const backupDir = path.join(tempDir, "backups");
      const restoreDir = path.join(tempDir, "restored-world");

      fs.mkdirSync(path.join(worldDir, "region"), { recursive: true });
      fs.writeFileSync(path.join(worldDir, "level.dat"), "NBT-LEVEL-DAT-HEADER-V1");
      fs.writeFileSync(path.join(worldDir, "region", "r.0.0.mca"), "ANVIL-CHUNK-DATA-0-0");

      const manager = new SaveBackupManager(backupDir);

      // 1. Create backup
      const manifest = await manager.createBackup({
        sourcePath: worldDir,
        backupDir,
        worldOrSaveName: "Overworld",
        description: "Pre-update world backup",
      });

      expect(manifest.gameFamily).toBe("minecraft");
      expect(manifest.totalFiles).toBe(2);
      expect(manifest.fileHashes["level.dat"]).toBeDefined();
      expect(manifest.fileHashes["region/r.0.0.mca"]).toBeDefined();
      expect(fs.existsSync(manifest.archivePath)).toBe(true);

      // 2. Verify backup integrity
      const verification = await manager.verifyBackupIntegrity(manifest.backupId, backupDir);
      expect(verification.valid).toBe(true);
      expect(verification.verifiedFiles).toBe(2);
      expect(verification.errors).toHaveLength(0);

      // 3. Restore backup to a clean directory
      const restoreResult = await manager.restoreBackup({
        backupIdOrPath: manifest.backupId,
        backupDir,
        targetPath: restoreDir,
      });

      expect(restoreResult.success).toBe(true);
      expect(restoreResult.restoredFiles).toBe(2);
      expect(fs.readFileSync(path.join(restoreDir, "level.dat"), "utf8")).toBe(
        "NBT-LEVEL-DAT-HEADER-V1"
      );
      expect(fs.readFileSync(path.join(restoreDir, "region", "r.0.0.mca"), "utf8")).toBe(
        "ANVIL-CHUNK-DATA-0-0"
      );

      // 4. Corruption detection: tamper with the archive file
      const corruptedBackup = await manager.createBackup({
        sourcePath: worldDir,
        backupDir,
        backupId: "corrupted-test-backup",
      });
      const archiveBytes = fs.readFileSync(corruptedBackup.archivePath);
      archiveBytes[archiveBytes.length - 1] ^= 0xff;
      fs.writeFileSync(corruptedBackup.archivePath, archiveBytes);

      const badIntegrity = await manager.verifyBackupIntegrity("corrupted-test-backup", backupDir);
      expect(badIntegrity.valid).toBe(false);
      expect(badIntegrity.errors.length).toBeGreaterThan(0);

      await expect(
        manager.restoreBackup({
          backupIdOrPath: "corrupted-test-backup",
          backupDir,
          targetPath: path.join(tempDir, "should-not-restore"),
        })
      ).rejects.toThrow(/Backup integrity verification failed/);

      // 5. Retention policy pruning (age + maxCount)
      const oldDate = new Date(Date.now() - 10 * 24 * 60 * 60 * 1000).toISOString();
      await manager.createBackup({
        sourcePath: worldDir,
        backupDir,
        backupId: "expired-backup-10d",
        createdAt: oldDate,
      });

      const allBeforePrune = await manager.listBackups(backupDir);
      expect(allBeforePrune.length).toBe(3);

      const retention = await manager.applyRetentionPolicy(backupDir, 5, 1);
      expect(retention.deletedCount).toBe(2);
      expect(retention.keptCount).toBe(1);
      expect(retention.freedBytes).toBeGreaterThan(0);

      const remaining = await manager.listBackups(backupDir);
      expect(remaining).toHaveLength(1);
    });
  });

  // ==========================================================================
  // 5. ConfigEngine (7 formats: properties, ini, toml, yaml, json, xml, lua)
  // ==========================================================================
  describe("ConfigEngine", () => {
    const engine = new ConfigEngine();

    it("parses, validates, and losslessly patches Minecraft server.properties", () => {
      const raw = [
        "# Minecraft server properties",
        "motd=A Minecraft Server",
        "max-players=20",
        "online-mode=true",
        "view-distance=10",
        "",
      ].join("\n");

      expect(engine.detectFormat("server.properties")).toBe("properties");
      const parsed = engine.parse(raw, "properties");
      expect(parsed["motd"]).toBe("A Minecraft Server");
      expect(parsed["max-players"]).toBe(20);
      expect(parsed["online-mode"]).toBe(true);

      const patched = engine.patch(raw, "properties", {
        "max-players": 50,
        "view-distance": 12,
        "allow-flight": true,
      });

      expect(patched).toContain("# Minecraft server properties");
      const reparsed = engine.parse(patched, "properties");
      expect(reparsed["max-players"]).toBe(50);
      expect(reparsed["view-distance"]).toBe(12);
      expect(reparsed["allow-flight"]).toBe(true);

      const report = engine.validate("server.properties", patched, [
        { key: "max-players", required: true, type: "number", min: 1, max: 100 },
        { key: "view-distance", required: true, type: "number", min: 2, max: 32 },
      ]);
      expect(report.valid).toBe(true);
      expect(report.issues).toHaveLength(0);
    });

    it("parses and patches INI configs with [Sections], duplicate keys as arrays, and PalWorld tuples", () => {
      const rawIni = [
        "; GameUserSettings INI",
        "[ServerSettings]",
        "ServerName=AMP Survival",
        "MaxPlayers=16",
        "ActiveMods=1001",
        "ActiveMods=1002",
        "",
        "[/Script/Pal.PalGameWorldSettings]",
        'OptionSettings=(Difficulty=None,DayTimeSpeedRate=1.000000,ServerName="Default Palworld Server",bEnablePlayerToPlayerDamage=False)',
        "",
      ].join("\n");

      expect(engine.detectFormat("PalWorldSettings.ini")).toBe("ini");
      const parsed = engine.parse(rawIni, "ini");
      const serverSettings = parsed["ServerSettings"] as Record<string, unknown>;
      expect(serverSettings["ServerName"]).toBe("AMP Survival");
      expect(serverSettings["MaxPlayers"]).toBe(16);
      expect(serverSettings["ActiveMods"]).toEqual([1001, 1002]);

      const palSection = parsed["/Script/Pal.PalGameWorldSettings"] as Record<string, unknown>;
      const optionSettings = palSection["OptionSettings"] as Record<string, unknown>;
      expect(optionSettings["DayTimeSpeedRate"]).toBe(1.0);
      expect(optionSettings["ServerName"]).toBe("Default Palworld Server");

      const patched = engine.patch(rawIni, "ini", {
        "ServerSettings.MaxPlayers": 32,
        "ServerSettings.ActiveMods": [1001, 1002, 1003],
        DayTimeSpeedRate: 2.5,
      });

      expect(patched).toContain("; GameUserSettings INI");
      const reparsed = engine.parse(patched, "ini");
      const updatedServerSettings = reparsed["ServerSettings"] as Record<string, unknown>;
      expect(updatedServerSettings["MaxPlayers"]).toBe(32);
      expect(updatedServerSettings["ActiveMods"]).toEqual([1001, 1002, 1003]);

      const updatedPal = reparsed["/Script/Pal.PalGameWorldSettings"] as Record<string, unknown>;
      const updatedTuple = updatedPal["OptionSettings"] as Record<string, unknown>;
      expect(updatedTuple["DayTimeSpeedRate"]).toBe(2.5);
    });

    it("parses and patches TOML configs (neoforge.mods.toml / config.toml)", () => {
      const rawToml = [
        "# NeoForge mods.toml",
        'modLoader = "javafml"',
        'loaderVersion = "[4,)"',
        'license = "MIT"',
        "",
        "[general]",
        "debug = false",
        "maxThreads = 4",
        "",
        "[[mods]]",
        'modId = "examplemod"',
        'version = "1.0.0"',
        "",
      ].join("\n");

      expect(engine.detectFormat("neoforge.mods.toml")).toBe("toml");
      const parsed = engine.parse(rawToml, "toml");
      expect(parsed["modLoader"]).toBe("javafml");
      expect((parsed["general"] as Record<string, unknown>)["maxThreads"]).toBe(4);
      expect((parsed["mods"] as Array<Record<string, unknown>>)[0]["modId"]).toBe("examplemod");

      const patched = engine.patch(rawToml, "toml", {
        license: "Apache-2.0",
        "general.debug": true,
        "general.maxThreads": 8,
        "mods.0.version": "1.1.0",
      });

      expect(patched).toContain("# NeoForge mods.toml");
      const reparsed = engine.parse(patched, "toml");
      expect(reparsed["license"]).toBe("Apache-2.0");
      expect((reparsed["general"] as Record<string, unknown>)["debug"]).toBe(true);
      expect((reparsed["general"] as Record<string, unknown>)["maxThreads"]).toBe(8);
      expect((reparsed["mods"] as Array<Record<string, unknown>>)[0]["version"]).toBe("1.1.0");
    });

    it("parses and patches YAML configs (paper-global.yml / spigot.yml)", () => {
      const rawYaml = [
        "# Paper global configuration",
        "_version: 29",
        "proxies:",
        "  velocity:",
        "    enabled: false",
        "    online-mode: true",
        "    secret: ''",
        "chunk-loading-basic:",
        "  player-max-chunk-send-rate: 75.0",
        "",
      ].join("\n");

      expect(engine.detectFormat("paper-global.yml")).toBe("yaml");
      const parsed = engine.parse(rawYaml, "yaml");
      expect(parsed["_version"]).toBe(29);
      const proxies = parsed["proxies"] as Record<string, Record<string, unknown>>;
      expect(proxies["velocity"]["enabled"]).toBe(false);

      const patched = engine.patch(rawYaml, "yaml", {
        "proxies.velocity.enabled": true,
        "proxies.velocity.secret": "my-velocity-secret",
        "chunk-loading-basic.player-max-chunk-send-rate": 100.0,
      });

      expect(patched).toContain("# Paper global configuration");
      const reparsed = engine.parse(patched, "yaml");
      const updatedProxies = reparsed["proxies"] as Record<string, Record<string, unknown>>;
      expect(updatedProxies["velocity"]["enabled"]).toBe(true);
      expect(updatedProxies["velocity"]["secret"]).toBe("my-velocity-secret");
      expect(
        (reparsed["chunk-loading-basic"] as Record<string, unknown>)[
          "player-max-chunk-send-rate"
        ]
      ).toBe(100);
    });

    it("parses and patches JSON configs (enshrouded_server.json)", () => {
      const rawJson = JSON.stringify(
        {
          name: "Enshrouded Dedicated",
          port: 15637,
          slotCount: 16,
          gameSettings: {
            playerHealthFactor: 1.0,
            enableGliderTurbulences: true,
          },
        },
        null,
        2
      );

      expect(engine.detectFormat("enshrouded_server.json")).toBe("json");
      const parsed = engine.parse(rawJson, "json");
      expect(parsed["slotCount"]).toBe(16);

      const patched = engine.patch(rawJson, "json", {
        slotCount: 32,
        "gameSettings.playerHealthFactor": 1.5,
      });

      const reparsed = engine.parse(patched, "json");
      expect(reparsed["slotCount"]).toBe(32);
      expect((reparsed["gameSettings"] as Record<string, unknown>)["playerHealthFactor"]).toBe(1.5);
    });

    it("parses and patches XML configs (7 Days to Die serverconfig.xml & Space Engineers)", () => {
      const rawXml = [
        '<?xml version="1.0"?>',
        "<ServerSettings>",
        "  <!-- General Server Settings -->",
        '  <property name="ServerName" value="My 7D2D Host"/>',
        '  <property name="ServerPort" value="26900"/>',
        '  <property name="ServerMaxPlayerCount" value="8"/>',
        '  <property name="EACEnabled" value="true"/>',
        "</ServerSettings>",
      ].join("\n");

      expect(engine.detectFormat("serverconfig.xml")).toBe("xml");
      const parsed = engine.parse(rawXml, "xml");
      expect(parsed["ServerName"]).toBe("My 7D2D Host");
      expect(parsed["ServerPort"]).toBe(26900);
      expect(parsed["EACEnabled"]).toBe(true);

      const patched = engine.patch(rawXml, "xml", {
        ServerPort: 26910,
        ServerMaxPlayerCount: 16,
        BloodMoonFrequency: 7,
      });

      expect(patched).toContain("<!-- General Server Settings -->");
      const reparsed = engine.parse(patched, "xml");
      expect(reparsed["ServerPort"]).toBe(26910);
      expect(reparsed["ServerMaxPlayerCount"]).toBe(16);
      expect(reparsed["BloodMoonFrequency"]).toBe(7);
    });

    it("parses and patches Lua configs (Project Zomboid SandboxVars.lua)", () => {
      const rawLua = [
        "SandboxVars = {",
        "    VERSION = 5,",
        "    Zombies = 4, -- 1=Insane, 4=Normal",
        "    WaterShutModifier = 14,",
        '    Loot = "Normal",',
        "    ZombieLore = {",
        "        Speed = 2,",
        "        Strength = 2,",
        "        Transmission = 1,",
        "    },",
        "}",
      ].join("\n");

      expect(engine.detectFormat("SandboxVars.lua")).toBe("lua");
      const parsed = engine.parse(rawLua, "lua");
      expect(parsed["VERSION"]).toBe(5);
      expect(parsed["Zombies"]).toBe(4);
      expect(parsed["Loot"]).toBe("Normal");
      expect((parsed["ZombieLore"] as Record<string, unknown>)["Speed"]).toBe(2);

      const patched = engine.patch(rawLua, "lua", {
        Zombies: 2,
        Loot: "Abundant",
        "ZombieLore.Speed": 1,
      });

      expect(patched).toContain("-- 1=Insane, 4=Normal");
      const reparsed = engine.parse(patched, "lua");
      expect(reparsed["Zombies"]).toBe(2);
      expect(reparsed["Loot"]).toBe("Abundant");
      expect((reparsed["ZombieLore"] as Record<string, unknown>)["Speed"]).toBe(1);
    });

    it("detects Space Engineers .sbc/.sbs as XML and accurately routes multi-game save directories", () => {
      expect(engine.detectFormat("Sandbox.sbc")).toBe("xml");
      expect(engine.detectFormat("SANDBOX_0_0_0_.sbs")).toBe("xml");

      const saveMgr = new SaveBackupManager(path.join(tempDir, "save-backups"));
      const mk = (name: string, files: string[]) => {
        const dir = path.join(tempDir, name);
        fs.mkdirSync(dir, { recursive: true });
        for (const f of files) {
          const full = path.join(dir, f);
          if (f.endsWith("/")) fs.mkdirSync(full, { recursive: true });
          else fs.writeFileSync(full, "fixture");
        }
        return dir;
      };
      expect(saveMgr.detectGameFamilyFromSave(mk("7dtd-save", ["main.ttw", "Region/"]))).toBe("bepinex");
      expect(saveMgr.detectGameFamilyFromSave(mk("vrising-save", ["AutoSave_1.save.gz"]))).toBe("bepinex");
      expect(saveMgr.detectGameFamilyFromSave(mk("rust-save", ["proceduralmap.4500.sav", "proceduralmap.4500.map"]))).toBe("source-zomboid");
      expect(saveMgr.detectGameFamilyFromSave(mk("conan-save", ["game.db"]))).toBe("steam-ue");
      expect(saveMgr.detectGameFamilyFromSave(mk("valheim-save", ["world.db", "world.fwl"]))).toBe("bepinex");
    });
  });
});
