import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as zlib from "node:zlib";
import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  MinecraftAdapter,
  ModrinthClient,
  MineflayerBridge,
  CorruptJarError,
  createMockJarBuffer,
  createMockMixinClassBuffer,
  inspectJarFile,
  inspectJarBuffer,
  detectConflicts,
  resolveConflicts,
  rollbackResolution,
  satisfiesVersionRange,
  compareSemver,
} from "../src/index.js";

describe("@amp-manager/adapter-minecraft", () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await fs.promises.mkdtemp(
      path.join(os.tmpdir(), "amp-mc-adapter-test-")
    );
  });

  afterEach(async () => {
    if (tempDir && fs.existsSync(tempDir)) {
      await fs.promises.rm(tempDir, { recursive: true, force: true });
    }
  });

  describe("createMockJarBuffer & inspectJarFile", () => {
    it("parses Forge META-INF/mods.toml, MANIFEST.MF version substitution, dependencies, and Mixin configs", async () => {
      const modsToml = `
modLoader="javafml"
loaderVersion="[47,)"
license="MIT"

[[mods]]
modId="create"
version="\${file.jarVersion}"
displayName="Create"
authors="simibubi, PepperCode1"
description='''
Aesthetic Technology that empowers the Player
'''

[[dependencies.create]]
modId="forge"
mandatory=true
versionRange="[47.1.0,)"
ordering="NONE"
side="BOTH"

[[dependencies.create]]
modId="flywheel"
mandatory=true
versionRange="[0.6.9,0.7.0)"
ordering="AFTER"
side="BOTH"
`;
      const manifestMf = [
        "Manifest-Version: 1.0",
        "Implementation-Title: Create",
        "Implementation-Version: 0.5.1.f",
        "MixinConfigs: create.mixins.json",
        "",
      ].join("\r\n");

      const mixinsJson = JSON.stringify({
        required: true,
        package: "com.simibubi.create.foundation.mixin",
        mixins: ["ContraptionMixin", "ServerLevelMixin"],
      });

      const jarBuf = createMockJarBuffer({
        "META-INF/MANIFEST.MF": manifestMf,
        "META-INF/mods.toml": modsToml,
        "create.mixins.json": mixinsJson,
        // A real class file: @Mixin(ServerLevel.class) plus a @Shadow field of another type.
        "com/simibubi/create/foundation/mixin/ServerLevelMixin.class":
          createMockMixinClassBuffer({
            className: "com.simibubi.create.foundation.mixin.ServerLevelMixin",
            targets: ["net.minecraft.server.level.ServerLevel"],
            fieldDescriptors: ["Lnet/minecraft/server/MinecraftServer;"],
          }),
      });

      const jarPath = path.join(tempDir, "create-1.20.1-0.5.1.f.jar");
      await fs.promises.writeFile(jarPath, jarBuf);

      const meta = await inspectJarFile(jarPath);
      expect(meta.id).toBe("create");
      expect(meta.name).toBe("Create");
      expect(meta.version).toBe("0.5.1.f");
      expect(meta.loader).toBe("forge");
      expect(meta.environment).toBe("both");
      expect(meta.authors).toEqual(["simibubi", "PepperCode1"]);
      expect(meta.sha256).toMatch(/^[a-f0-9]{64}$/);
      expect(meta.sha512).toMatch(/^[a-f0-9]{128}$/);
      expect(meta.dependencies).toEqual([
        { modId: "forge", versionRange: "[47.1.0,)", mandatory: true },
        { modId: "flywheel", versionRange: "[0.6.9,0.7.0)", mandatory: true },
      ]);
      expect(meta.mixins).toContain("create.mixins.json");
      // Only the @Mixin annotation's target counts: not the field type the class mentions, and
      // not the name of a mixin (ContraptionMixin) whose class file is not in the JAR.
      expect(meta.mixinTargets).toEqual(["net.minecraft.server.level.ServerLevel"]);
    });

    it("parses NeoForge META-INF/neoforge.mods.toml with type='required'", async () => {
      const neoforgeToml = `
modLoader="javafml"
loaderVersion="[2,)"
license="MIT"

[[mods]]
modId="mekanism"
version="10.4.6"
displayName="Mekanism"

[[dependencies.mekanism]]
modId="curios"
type="required"
versionRange="[5.9.0,)"

[[mixins]]
config="mekanism.mixins.json"
`;
      const jarBuf = createMockJarBuffer({
        "META-INF/neoforge.mods.toml": neoforgeToml,
        "mekanism.mixins.json": JSON.stringify({
          package: "mekanism.mixin",
          mixins: ["ItemStackMixin"],
        }),
      });

      const meta = inspectJarBuffer(jarBuf, path.join(tempDir, "mekanism-10.4.6.jar"));
      expect(meta.id).toBe("mekanism");
      expect(meta.loader).toBe("neoforge");
      expect(meta.version).toBe("10.4.6");
      expect(meta.dependencies).toEqual([
        { modId: "curios", versionRange: "[5.9.0,)", mandatory: true },
      ]);
      expect(meta.mixins).toContain("mekanism.mixins.json");
      // A mixin's own class name is not a target.
      expect(meta.mixinTargets).toEqual([]);
    });

    it("parses Fabric fabric.mod.json and detects client environment & dependencies", async () => {
      const fabricModJson = JSON.stringify({
        schemaVersion: 1,
        id: "sodium",
        version: "0.5.8+mc1.20.4",
        name: "Sodium",
        environment: "client",
        authors: ["JellySquid", { name: "IMS" }],
        depends: {
          fabricloader: ">=0.15.0",
          "fabric-api": ">=0.91.0",
        },
        recommends: {
          modmenu: "*",
        },
        mixins: ["sodium.mixins.json"],
      });

      const jarBuf = createMockJarBuffer({
        "fabric.mod.json": fabricModJson,
        "sodium.mixins.json": JSON.stringify({
          package: "me.jellysquid.mods.sodium.mixin",
          client: ["WorldRendererMixin"],
        }),
      });

      const jarPath = path.join(tempDir, "sodium-fabric-0.5.8.jar");
      await fs.promises.writeFile(jarPath, jarBuf);

      const meta = await inspectJarFile(jarPath);
      expect(meta.id).toBe("sodium");
      expect(meta.name).toBe("Sodium");
      expect(meta.version).toBe("0.5.8+mc1.20.4");
      expect(meta.loader).toBe("fabric");
      expect(meta.environment).toBe("client_only");
      expect(meta.authors).toEqual(["JellySquid", "IMS"]);
      expect(meta.dependencies).toEqual([
        { modId: "fabricloader", versionRange: ">=0.15.0", mandatory: true },
        { modId: "fabric-api", versionRange: ">=0.91.0", mandatory: true },
        { modId: "modmenu", versionRange: "*", mandatory: false },
      ]);
      expect(meta.mixins).toContain("sodium.mixins.json");
      expect(meta.mixinTargets).toEqual([]);
    });

    it("parses Paper/Spigot plugin.yml with depend and softdepend", async () => {
      const pluginYml = `
name: WorldGuard
version: 7.0.9
main: com.sk89q.worldguard.bukkit.WorldGuardPlugin
authors: [sk89q, wizjany]
depend: [WorldEdit]
softdepend:
  - Vault
  - PlaceholderAPI
`;
      const jarBuf = createMockJarBuffer({
        "plugin.yml": pluginYml,
      });

      const jarPath = path.join(tempDir, "worldguard-bukkit-7.0.9.jar");
      await fs.promises.writeFile(jarPath, jarBuf);

      const meta = await inspectJarFile(jarPath);
      expect(meta.id).toBe("WorldGuard");
      expect(meta.name).toBe("WorldGuard");
      expect(meta.version).toBe("7.0.9");
      expect(meta.loader).toBe("paper");
      expect(meta.environment).toBe("server_only");
      expect(meta.authors).toEqual(["sk89q", "wizjany"]);
      expect(meta.dependencies).toEqual([
        { modId: "WorldEdit", mandatory: true },
        { modId: "Vault", mandatory: false },
        { modId: "PlaceholderAPI", mandatory: false },
      ]);
    });

    it("classifies client_only mods via known mod IDs (oculus) and net/minecraft/client/ class heuristics", async () => {
      const oculusJar = createMockJarBuffer({
        "META-INF/mods.toml": `
modLoader="javafml"
loaderVersion="[47,)"
[[mods]]
modId="oculus"
version="1.7.0"
displayName="Oculus"
`,
      });
      const oculusMeta = inspectJarBuffer(oculusJar, "oculus-1.7.0.jar");
      expect(oculusMeta.environment).toBe("client_only");

      const customClientJar = createMockJarBuffer({
        "META-INF/mods.toml": `
modLoader="javafml"
loaderVersion="[47,)"
[[mods]]
modId="custom_hud_renderer"
version="1.0.0"
displayName="Custom HUD"
`,
        "com/example/client/CustomHudRenderer.class": Buffer.from(
          "CAFEBABE...Lnet/minecraft/client/Minecraft;...",
          "latin1"
        ),
      });
      const customMeta = inspectJarBuffer(customClientJar, "custom_hud-1.0.0.jar");
      expect(customMeta.environment).toBe("client_only");
    });

    it("throws CorruptJarError on truncated or non-ZIP files", async () => {
      const badPath = path.join(tempDir, "corrupt.jar");
      await fs.promises.writeFile(badPath, Buffer.from("NOT_A_VALID_JAR_ARCHIVE"));
      await expect(inspectJarFile(badPath)).rejects.toThrow(CorruptJarError);
    });
  });

  describe("detectConflicts & resolveConflicts", () => {
    it("detects duplicate_id, missing_dependency, version_mismatch, mixin_collision, client_only_on_server, and corrupt_archive", async () => {
      // 1. Duplicate mod ID: jei 15.2.0 and jei 15.3.0
      await fs.promises.writeFile(
        path.join(tempDir, "jei-15.2.0.jar"),
        createMockJarBuffer({
          "META-INF/mods.toml": `
[[mods]]
modId="jei"
version="15.2.0"
displayName="Just Enough Items"
`,
        })
      );
      await fs.promises.writeFile(
        path.join(tempDir, "jei-15.3.0.jar"),
        createMockJarBuffer({
          "META-INF/mods.toml": `
[[mods]]
modId="jei"
version="15.3.0"
displayName="Just Enough Items"
`,
        })
      );

      // 2. Mod with missing dependency ('geckolib') and version mismatch on 'jei' (requires [16.0.0,))
      await fs.promises.writeFile(
        path.join(tempDir, "ars_nouveau-4.9.0.jar"),
        createMockJarBuffer({
          "META-INF/mods.toml": `
[[mods]]
modId="ars_nouveau"
version="4.9.0"
displayName="Ars Nouveau"

[[dependencies.ars_nouveau]]
modId="geckolib"
mandatory=true
versionRange="[4.4.0,)"

[[dependencies.ars_nouveau]]
modId="jei"
mandatory=true
versionRange="[16.0.0,)"
`,
        })
      );

      // 3. Mixin overlap: modA and modB both @Mixin net.minecraft.world.entity.LivingEntity (informational)
      await fs.promises.writeFile(
        path.join(tempDir, "combat_overhaul_a-1.0.0.jar"),
        createMockJarBuffer({
          "fabric.mod.json": JSON.stringify({
            id: "combat_a",
            version: "1.0.0",
            environment: "*",
            mixins: ["combat_a.mixins.json"],
          }),
          "combat_a.mixins.json": JSON.stringify({
            package: "com.a.mixin",
            mixins: ["LivingEntityCombatMixin"],
          }),
          "com/a/mixin/LivingEntityCombatMixin.class": createMockMixinClassBuffer({
            className: "com.a.mixin.LivingEntityCombatMixin",
            targets: ["net.minecraft.world.entity.LivingEntity"],
          }),
        })
      );
      await fs.promises.writeFile(
        path.join(tempDir, "combat_overhaul_b-1.0.0.jar"),
        createMockJarBuffer({
          "fabric.mod.json": JSON.stringify({
            id: "combat_b",
            version: "1.0.0",
            environment: "*",
            mixins: ["combat_b.mixins.json"],
          }),
          "combat_b.mixins.json": JSON.stringify({
            package: "com.b.mixin",
            mixins: ["LivingEntityCombatMixin"],
          }),
          "com/b/mixin/LivingEntityCombatMixin.class": createMockMixinClassBuffer({
            className: "com.b.mixin.LivingEntityCombatMixin",
            targets: ["net.minecraft.world.entity.LivingEntity"],
          }),
        })
      );

      // 4. Client-only mod on server (oculus)
      await fs.promises.writeFile(
        path.join(tempDir, "oculus-1.7.0.jar"),
        createMockJarBuffer({
          "META-INF/mods.toml": `
[[mods]]
modId="oculus"
version="1.7.0"
displayName="Oculus"
`,
        })
      );

      // 5. Corrupt JAR archive
      await fs.promises.writeFile(
        path.join(tempDir, "broken_download.jar"),
        Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x00, 0xff])
      );

      const report = await detectConflicts(tempDir);
      expect(report.gameFamily).toBe("minecraft");
      expect(report.totalScanned).toBe(7);
      expect(report.hasBlockingIssues).toBe(true);

      const types = new Set(report.conflicts.map((c) => c.type));
      expect(types.has("duplicate_id")).toBe(true);
      expect(types.has("missing_dependency")).toBe(true);
      expect(types.has("version_mismatch")).toBe(true);
      expect(types.has("mixin_collision")).toBe(true);
      expect(types.has("client_only_on_server")).toBe(true);
      expect(types.has("corrupt_archive")).toBe(true);

      const missingDep = report.conflicts.find(
        (c) => c.type === "missing_dependency"
      );
      expect(missingDep?.missingDependencyId).toBe("geckolib");

      // Overlapping mixin targets are reported for triage only: not blocking, no file blamed.
      const mixinOverlap = report.conflicts.find((c) => c.type === "mixin_collision");
      expect(mixinOverlap?.severity).toBe("Info");
      expect(mixinOverlap?.targetFileToQuarantine).toBeUndefined();
      expect(mixinOverlap?.modIds).toEqual(["combat_a", "combat_b"]);
    });

    it("resolves duplicate_id conflicts with keep_newest (dryRun vs real quarantine) and supports rollbackResolution", async () => {
      const oldJar = path.join(tempDir, "create-0.5.0.jar");
      const newJar = path.join(tempDir, "create-0.5.1.jar");

      await fs.promises.writeFile(
        oldJar,
        createMockJarBuffer({
          "META-INF/mods.toml": `[[mods]]\nmodId="create"\nversion="0.5.0"\ndisplayName="Create"`,
        })
      );
      await fs.promises.writeFile(
        newJar,
        createMockJarBuffer({
          "META-INF/mods.toml": `[[mods]]\nmodId="create"\nversion="0.5.1"\ndisplayName="Create"`,
        })
      );

      const report = await detectConflicts(tempDir);
      expect(report.conflicts).toHaveLength(1);
      expect(report.conflicts[0].type).toBe("duplicate_id");

      // 1. Dry-run resolution should not move files on disk
      const dryResult = await resolveConflicts(report, "keep_newest", {
        dryRun: true,
      });
      expect(dryResult.dryRun).toBe(true);
      expect(dryResult.resolvedConflicts).toBe(1);
      expect(dryResult.movedFiles).toHaveLength(1);
      expect(dryResult.movedFiles[0].from).toBe(oldJar);
      expect(fs.existsSync(oldJar)).toBe(true);
      expect(fs.existsSync(newJar)).toBe(true);

      // 2. Real resolution should quarantine the older JAR
      const liveResult = await resolveConflicts(report, "keep_newest", {
        dryRun: false,
      });
      expect(liveResult.dryRun).toBe(false);
      expect(liveResult.resolvedConflicts).toBe(1);
      expect(liveResult.remainingConflicts).toHaveLength(0);
      expect(fs.existsSync(oldJar)).toBe(false);
      expect(fs.existsSync(newJar)).toBe(true);
      expect(fs.existsSync(liveResult.movedFiles[0].to)).toBe(true);

      // 3. Rollback resolution should restore the quarantined JAR back to modsDir
      const rollback = await rollbackResolution(
        liveResult.sessionId,
        liveResult.quarantineDir,
        tempDir
      );
      expect(rollback.restoredCount).toBe(1);
      expect(fs.existsSync(oldJar)).toBe(true);
    });

    it("resolves client_only_on_server conflicts with remove_client_mods policy", async () => {
      const serverMod = path.join(tempDir, "ferritecore-6.0.1.jar");
      const clientMod = path.join(tempDir, "iris-1.7.0.jar");

      await fs.promises.writeFile(
        serverMod,
        createMockJarBuffer({
          "fabric.mod.json": JSON.stringify({
            id: "ferritecore",
            version: "6.0.1",
            environment: "*",
          }),
        })
      );
      await fs.promises.writeFile(
        clientMod,
        createMockJarBuffer({
          "fabric.mod.json": JSON.stringify({
            id: "iris",
            version: "1.7.0",
            environment: "client",
          }),
        })
      );

      const report = await detectConflicts(tempDir);
      expect(report.conflicts).toHaveLength(1);
      expect(report.conflicts[0].type).toBe("client_only_on_server");

      const res = await resolveConflicts(report, "remove_client_mods", {
        dryRun: false,
      });
      expect(res.resolvedConflicts).toBe(1);
      expect(fs.existsSync(clientMod)).toBe(false);
      expect(fs.existsSync(serverMod)).toBe(true);
    });
  });

  describe("validateSave & validateConfig", () => {
    it("validates intact Minecraft world directory with compressed level.dat and region/", async () => {
      const adapter = new MinecraftAdapter();
      const worldDir = path.join(tempDir, "world");
      const regionDir = path.join(worldDir, "region");
      await fs.promises.mkdir(regionDir, { recursive: true });

      // Valid GZIP-compressed NBT payload
      const compressedNbt = zlib.gzipSync(Buffer.from([0x0a, 0x00, 0x00, 0x00]));
      await fs.promises.writeFile(path.join(worldDir, "level.dat"), compressedNbt);
      await fs.promises.writeFile(
        path.join(regionDir, "r.0.0.mca"),
        Buffer.alloc(4096, 1)
      );

      const validCheck = await adapter.validateSave(worldDir);
      expect(validCheck.valid).toBe(true);
      expect(validCheck.issues).toHaveLength(0);
      expect(validCheck.detectedSaveFormat).toBe("anvil");

      // Missing region/ and corrupt level.dat
      const brokenWorld = path.join(tempDir, "broken_world");
      await fs.promises.mkdir(brokenWorld, { recursive: true });
      await fs.promises.writeFile(path.join(brokenWorld, "level.dat"), Buffer.alloc(0));

      const invalidCheck = await adapter.validateSave(brokenWorld);
      expect(invalidCheck.valid).toBe(false);
      expect(invalidCheck.issues.length).toBeGreaterThanOrEqual(2);
    });

    it("validates server.properties port, max-tick-time, and view-distance", async () => {
      const adapter = new MinecraftAdapter();

      const validProps = `
# Minecraft server properties
server-port=25565
max-tick-time=60000
view-distance=10
simulation-distance=8
max-players=20
online-mode=true
`;
      const validReport = await adapter.validateConfig(
        "server.properties",
        validProps
      );
      expect(validReport.valid).toBe(true);
      expect(validReport.format).toBe("properties");
      expect(validReport.issues).toHaveLength(0);
      expect(validReport.parsedData["server-port"]).toBe(25565);

      const invalidProps = `
server-port=70000
max-tick-time=250
view-distance=64
`;
      const invalidReport = await adapter.validateConfig(
        "server.properties",
        invalidProps
      );
      expect(invalidReport.valid).toBe(false);
      const issueKeys = invalidReport.issues.map((i) => i.key);
      expect(issueKeys).toContain("server-port");
      expect(issueKeys).toContain("max-tick-time");
      expect(issueKeys).toContain("view-distance");
    });
  });

  describe("checkModUpdates with mocked Modrinth API fetchImpl", () => {
    it("queries version_file/{sha512}/update first and falls back to project/{id}/version", async () => {
      const requestedUrls: string[] = [];

      const mockFetch: typeof fetch = vi.fn(async (input: string | URL | Request) => {
        const url = typeof input === "string" ? input : input.toString();
        requestedUrls.push(url);

        if (url.includes("/version_file/sha512-hash-create/update")) {
          return new Response(
            JSON.stringify({
              version_number: "0.5.1.j",
              files: [
                {
                  url: "https://cdn.modrinth.com/data/create/versions/0.5.1.j/create-0.5.1.j.jar",
                  primary: true,
                },
              ],
            }),
            { status: 200, headers: { "Content-Type": "application/json" } }
          );
        }

        if (url.includes("/version_file/sha512-unknown/update")) {
          return new Response("Not Found", { status: 404 });
        }

        if (url.includes("/project/lithium/version")) {
          return new Response(
            JSON.stringify([
              {
                version_number: "0.12.1",
                files: [
                  {
                    url: "https://cdn.modrinth.com/data/lithium/versions/0.12.1/lithium-0.12.1.jar",
                    primary: true,
                  },
                ],
              },
            ]),
            { status: 200, headers: { "Content-Type": "application/json" } }
          );
        }

        return new Response("Not Found", { status: 404 });
      });

      const adapter = new MinecraftAdapter({ fetchImpl: mockFetch });
      const updates = await adapter.checkModUpdates(
        [
          {
            id: "create",
            name: "Create",
            version: "0.5.1.f",
            fileName: "create-0.5.1.f.jar",
            filePath: "/mods/create-0.5.1.f.jar",
            sizeBytes: 1024,
            sha256: "sha256-create",
            sha512: "sha512-hash-create",
            loader: "forge",
            environment: "both",
            dependencies: [],
          },
          {
            id: "lithium",
            name: "Lithium",
            version: "0.12.1",
            fileName: "lithium-0.12.1.jar",
            filePath: "/mods/lithium-0.12.1.jar",
            sizeBytes: 512,
            sha256: "sha256-lithium",
            sha512: "sha512-unknown",
            loader: "fabric",
            environment: "both",
            dependencies: [],
          },
        ],
        "1.20.1"
      );

      expect(updates).toHaveLength(2);
      expect(updates[0]).toEqual({
        modId: "create",
        currentVersion: "0.5.1.f",
        latestVersion: "0.5.1.j",
        updateAvailable: true,
        downloadUrl:
          "https://cdn.modrinth.com/data/create/versions/0.5.1.j/create-0.5.1.j.jar",
        status: "ok",
      });
      expect(updates[1]).toEqual({
        modId: "lithium",
        currentVersion: "0.12.1",
        latestVersion: "0.12.1",
        updateAvailable: false,
        downloadUrl:
          "https://cdn.modrinth.com/data/lithium/versions/0.12.1/lithium-0.12.1.jar",
        status: "ok",
      });
      expect(
        requestedUrls.some((u) =>
          u.includes("/version_file/sha512-hash-create/update")
        )
      ).toBe(true);
      expect(
        requestedUrls.some((u) => u.includes("/project/lithium/version"))
      ).toBe(true);
    });
  });

  describe("MineflayerBridge, matchesInstance, parseLogs & SemVer utilities", () => {
    it("matches Minecraft AMP instances and parses Forge Mixin crash logs", () => {
      const adapter = new MinecraftAdapter();
      expect(adapter.matchesInstance({ module: "Minecraft" })).toBe(true);
      expect(adapter.matchesInstance({ module: "Bedrock" })).toBe(true);
      expect(adapter.matchesInstance({ friendlyName: "AllTheMods9 Forge Server" })).toBe(true);
      expect(adapter.matchesInstance({ module: "GenericModule", friendlyName: "Palworld" })).toBe(false);

      const sampleLog = [
        "[14:22:01] [main/INFO] [cpw.mods.modlauncher.Launcher/MODLAUNCHER]: ModLauncher running",
        "[14:22:05] [main/ERROR] [mixin/]: Mixin failed to apply create.mixins.json:ContraptionMixin -> net.minecraft.world.level.Level",
        "org.spongepowered.asm.mixin.transformer.throwables.MixinTransformerError: An unexpected critical error was encountered",
      ].join("\n");

      const logReport = adapter.parseLogs(sampleLog);
      expect(logReport.gameFamily).toBe("minecraft");
      expect(logReport.summary.totalErrors).toBeGreaterThanOrEqual(1);
      expect(logReport.rootCauses.some((rc) => rc.category === "Mixin")).toBe(true);
    });

    it("invokes MineflayerBridge with mocked child_process.spawn", async () => {
      const mockSpawn = vi.fn(() => {
        const proc = new EventEmitter() as EventEmitter & {
          stdout: EventEmitter;
          stderr: EventEmitter;
          kill: () => void;
        };
        proc.stdout = new EventEmitter();
        proc.stderr = new EventEmitter();
        proc.kill = vi.fn();

        setTimeout(() => {
          proc.stdout.emit(
            "data",
            Buffer.from(
              JSON.stringify({
                botName: "TestBot",
                server: "localhost:25565",
                tests: [{ name: "Spawn Event", passed: true, message: "OK" }],
              })
            )
          );
          proc.emit("close", 0);
        }, 5);

        return proc;
      });

      const bridge = new MineflayerBridge({
        spawnImpl: mockSpawn as unknown as typeof import("node:child_process").spawn,
      });

      const res = await bridge.runConnectTest({ host: "localhost", port: 25565 });
      expect(res.success).toBe(true);
      expect(res.exitCode).toBe(0);
      expect(res.output?.botName).toBe("TestBot");
    });

    it("evaluates Maven and SemVer version ranges accurately", () => {
      expect(compareSemver("1.20.1", "1.20.0")).toBeGreaterThan(0);
      expect(satisfiesVersionRange("0.6.10", "[0.6.9,0.7.0)")).toBe(true);
      expect(satisfiesVersionRange("0.7.0", "[0.6.9,0.7.0)")).toBe(false);
      expect(satisfiesVersionRange("0.92.0", ">=0.91.0")).toBe(true);
      expect(satisfiesVersionRange("1.5.2", "^1.2.0")).toBe(true);
      expect(satisfiesVersionRange("2.0.0", "^1.2.0")).toBe(false);
    });
  });
});
