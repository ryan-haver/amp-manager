import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ConflictReport } from "@amp-manager/types";
import {
  CorruptJarError,
  JarNotInspectedError,
  MinecraftAdapter,
  createMockJarBuffer,
  createMockMixinClassBuffer,
  detectConflictsFromMods,
  extractMixinsFromEntries,
  inspectJarBuffer,
  parseMixinTargetsFromClass,
} from "../src/index.js";
import { buildRawZip, fabricModJson, rawEntry } from "./review-helpers.js";

/**
 * November review #23.2: false-positive conflict blocks. Every fixture here is a healthy mod
 * set that the detector used to report as Critical/High (which aborts a deployment) or that a
 * resolution policy used to quarantine.
 */
describe("November review: Minecraft conflict detection false positives", () => {
  let tempDir: string;
  const adapter = new MinecraftAdapter();

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "amp-mc-review-"));
  });
  afterEach(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  async function scan(jars: Record<string, Record<string, string | Buffer> | Buffer>): Promise<ConflictReport> {
    for (const [name, entries] of Object.entries(jars)) {
      fs.writeFileSync(
        path.join(tempDir, name),
        Buffer.isBuffer(entries) ? entries : createMockJarBuffer(entries)
      );
    }
    return adapter.detectConflicts(tempDir);
  }

  const summary = (report: ConflictReport): string[] =>
    report.conflicts.map((c) => `${c.severity} ${c.type} ${c.modIds.join("+")}`);

  describe("dependency resolution", () => {
    it("does not require a client-side (side=CLIENT) dependency on a server", async () => {
      const report = await scan({
        "serverutil-1.0.0.jar": {
          "META-INF/mods.toml": `
[[mods]]
modId="serverutil"
version="1.0.0"

[[dependencies.serverutil]]
modId="forge"
mandatory=true
versionRange="[47,)"
side="BOTH"

[[dependencies.serverutil]]
modId="embeddium"
mandatory=true
versionRange="[0.3,)"
side="CLIENT"

[[dependencies.serverutil]]
modId="serverlib"
mandatory=true
versionRange="[1,)"
side="SERVER"
`,
        },
      });

      expect(report.mods[0].dependencies).toEqual([
        { modId: "forge", versionRange: "[47,)", mandatory: true },
        { modId: "embeddium", versionRange: "[0.3,)", mandatory: true, side: "client" },
        { modId: "serverlib", versionRange: "[1,)", mandatory: true, side: "server" },
      ]);
      // The client-only dependency is ignored; a genuinely missing server-side one still blocks.
      expect(summary(report)).toEqual(["Critical missing_dependency serverutil+serverlib"]);
    });

    it("does not treat a mod whose dependencies are all client-side as client-only", () => {
      const meta = inspectJarBuffer(
        createMockJarBuffer({
          "META-INF/mods.toml": `
[[mods]]
modId="worldgenmod"
version="1.0.0"

[[dependencies.worldgenmod]]
modId="jei"
mandatory=false
versionRange="[15,)"
side="CLIENT"
`,
        }),
        "worldgenmod-1.0.0.jar"
      );
      expect(meta.environment).toBe("both");
    });

    it("resolves Fabric `provides` aliases (fabric-api provides fabric)", async () => {
      const report = await scan({
        "fabric-api-0.92.0.jar": {
          "fabric.mod.json": fabricModJson({
            id: "fabric-api",
            version: "0.92.0+1.20.1",
            environment: "*",
            provides: ["fabric"],
          }),
        },
        "oldmod-1.0.0.jar": {
          "fabric.mod.json": fabricModJson({
            id: "oldmod",
            version: "1.0.0",
            environment: "*",
            depends: { fabric: ">=0.92.0" },
          }),
        },
      });

      expect(report.mods.find((m) => m.id === "fabric-api")?.providedMods).toEqual([
        { id: "fabric", version: "0.92.0+1.20.1", source: "provides" },
      ]);
      expect(report.conflicts).toEqual([]);
      expect(report.hasBlockingIssues).toBe(false);
    });

    it("resolves Fabric Jar-in-Jar modules and their aliases, and never treats them as duplicates", async () => {
      const nestedCloth = createMockJarBuffer({
        "fabric.mod.json": fabricModJson({
          id: "cloth-config",
          version: "11.1.118",
          environment: "*",
          provides: ["cloth-config2"],
        }),
      });
      const nestedNetworking = createMockJarBuffer({
        "fabric.mod.json": fabricModJson({ id: "fabric-networking-api-v1", version: "1.3.11", environment: "*" }),
      });
      const report = await scan({
        "fabric-api-0.92.0.jar": {
          "fabric.mod.json": fabricModJson({
            id: "fabric-api",
            version: "0.92.0",
            environment: "*",
            jars: [{ file: "META-INF/jars/fabric-networking-api-v1-1.3.11.jar" }],
          }),
          "META-INF/jars/fabric-networking-api-v1-1.3.11.jar": nestedNetworking,
        },
        // Two different mods bundle the same library: that is normal, not a duplicate.
        "bundler-2.0.0.jar": {
          "fabric.mod.json": fabricModJson({
            id: "bundler",
            version: "2.0.0",
            environment: "*",
            jars: [{ file: "META-INF/jars/cloth-config-11.1.118.jar" }],
          }),
          "META-INF/jars/cloth-config-11.1.118.jar": nestedCloth,
        },
        "other-bundler-1.0.0.jar": {
          "fabric.mod.json": fabricModJson({
            id: "other_bundler",
            version: "1.0.0",
            environment: "*",
            jars: [{ file: "META-INF/jars/cloth-config-11.1.118.jar" }],
          }),
          "META-INF/jars/cloth-config-11.1.118.jar": nestedCloth,
        },
        "consumer-1.0.0.jar": {
          "fabric.mod.json": fabricModJson({
            id: "consumer",
            version: "1.0.0",
            environment: "*",
            depends: {
              "cloth-config": ">=11",
              "cloth-config2": "*",
              "fabric-networking-api-v1": "^1.3.0",
            },
          }),
        },
      });

      expect(report.mods.find((m) => m.id === "bundler")?.providedMods).toEqual([
        { id: "cloth-config", version: "11.1.118", source: "nested_jar" },
        { id: "cloth-config2", version: "11.1.118", source: "nested_jar" },
      ]);
      expect(report.conflicts).toEqual([]);
      expect(report.hasBlockingIssues).toBe(false);
    });

    it("resolves Forge Jar-in-Jar (META-INF/jarjar/metadata.json) and checks the nested version", async () => {
      const nestedLib = createMockJarBuffer({
        "META-INF/MANIFEST.MF": "Manifest-Version: 1.0\r\nImplementation-Version: 2.4.1\r\n",
        "META-INF/mods.toml": `[[mods]]\nmodId="mixinsquared"\nversion="\${file.jarVersion}"\n`,
      });
      const report = await scan({
        "host-1.0.0.jar": {
          "META-INF/mods.toml": `[[mods]]\nmodId="host"\nversion="1.0.0"\n`,
          "META-INF/jarjar/metadata.json": JSON.stringify({
            jars: [
              {
                identifier: { group: "com.example", artifact: "mixinsquared" },
                version: { range: "[2.4.1,)", artifactVersion: "2.4.1" },
                path: "META-INF/jarjar/mixinsquared-2.4.1.jar",
              },
              { identifier: { group: "x", artifact: "gone" }, path: "META-INF/jarjar/missing.jar" },
            ],
          }),
          "META-INF/jarjar/mixinsquared-2.4.1.jar": nestedLib,
        },
        "needs-old-1.0.0.jar": {
          "META-INF/mods.toml": `[[mods]]\nmodId="needs_old"\nversion="1.0.0"\n[[dependencies.needs_old]]\nmodId="mixinsquared"\nmandatory=true\nversionRange="[2.0,)"\n`,
        },
        "needs-new-1.0.0.jar": {
          "META-INF/mods.toml": `[[mods]]\nmodId="needs_new"\nversion="1.0.0"\n[[dependencies.needs_new]]\nmodId="mixinsquared"\nmandatory=true\nversionRange="[3.0,)"\n`,
        },
      });

      expect(report.mods.find((m) => m.id === "host")?.providedMods).toEqual([
        { id: "mixinsquared", version: "2.4.1", source: "nested_jar" },
      ]);
      // Satisfied for [2.0,), and a real mismatch for [3.0,) that blames the dependent mod.
      expect(summary(report)).toEqual(["High version_mismatch needs_new+host"]);
      expect(report.conflicts[0].targetFileToQuarantine).toBe(path.join(tempDir, "needs-new-1.0.0.jar"));
      expect(report.conflicts[0].description).toContain("provided by 'host'");
    });

    it("stops following Jar-in-Jar at the depth cap and survives unreadable nested JARs", () => {
      const level = (id: string, inner?: Buffer): Buffer =>
        createMockJarBuffer({
          "fabric.mod.json": fabricModJson({
            id,
            version: "1.0.0",
            environment: "*",
            ...(inner ? { jars: [{ file: "META-INF/jars/inner.jar" }] } : {}),
          }),
          ...(inner ? { "META-INF/jars/inner.jar": inner } : {}),
        });
      const top = createMockJarBuffer({
        "fabric.mod.json": fabricModJson({
          id: "top",
          version: "1.0.0",
          environment: "*",
          jars: [
            { file: "META-INF/jars/inner.jar" },
            { file: "META-INF/jars/garbage.jar" },
            { file: "META-INF/jars/library.jar" },
          ],
        }),
        "META-INF/jars/inner.jar": level("depth1", level("depth2", level("depth3", level("depth4")))),
        "META-INF/jars/garbage.jar": "this is not a zip archive at all, just text",
        "META-INF/jars/library.jar": createMockJarBuffer({ "com/lib/Util.class": "CAFEBABE" }),
      });

      expect(inspectJarBuffer(top, "top.jar").providedMods?.map((p) => p.id)).toEqual([
        "depth1",
        "depth2",
        "depth3",
      ]);
    });

    it("registers every [[mods]] entry of a multi-mod JAR and Bukkit `provides` aliases", async () => {
      const multi = inspectJarBuffer(
        createMockJarBuffer({
          "META-INF/mods.toml": `[[mods]]\nmodId="mekanism"\nversion="10.4.0"\n[[mods]]\nmodId="mekanismgenerators"\nversion="10.4.0"\n`,
        }),
        "/m/Mekanism-all.jar"
      );
      const addon = inspectJarBuffer(
        createMockJarBuffer({
          "META-INF/mods.toml": `[[mods]]\nmodId="addon"\nversion="1.0.0"\n[[dependencies.addon]]\nmodId="mekanismgenerators"\nmandatory=true\nversionRange="[10,)"\n`,
        }),
        "/m/addon.jar"
      );
      expect(multi.providedMods).toEqual([
        { id: "mekanismgenerators", version: "10.4.0", source: "bundled_mod" },
      ]);
      expect(detectConflictsFromMods([multi, addon]).conflicts).toEqual([]);

      const fawe = inspectJarBuffer(
        createMockJarBuffer({
          "plugin.yml": "name: FastAsyncWorldEdit\nversion: 2.9.0\nmain: x.Y\nprovides: [WorldEdit]\n",
        }),
        "/p/FAWE.jar"
      );
      const worldGuard = inspectJarBuffer(
        createMockJarBuffer({ "plugin.yml": "name: WorldGuard\nversion: 7.0.9\nmain: x.Z\ndepend: [WorldEdit]\n" }),
        "/p/WorldGuard.jar"
      );
      expect(fawe.providedMods).toEqual([{ id: "WorldEdit", version: "2.9.0", source: "provides" }]);
      expect(detectConflictsFromMods([fawe, worldGuard]).conflicts).toEqual([]);
    });

    it("an alias or a bundled mod is never a duplicate of a standalone mod with that ID", async () => {
      const report = await scan({
        "cloth-config-11.1.118.jar": {
          "fabric.mod.json": fabricModJson({ id: "cloth-config", version: "11.1.118", environment: "*" }),
        },
        "bundler-2.0.0.jar": {
          "fabric.mod.json": fabricModJson({
            id: "bundler",
            version: "2.0.0",
            environment: "*",
            provides: ["bundler-legacy"],
            jars: [{ file: "META-INF/jars/cloth-config-11.0.0.jar" }],
          }),
          "META-INF/jars/cloth-config-11.0.0.jar": createMockJarBuffer({
            "fabric.mod.json": fabricModJson({ id: "cloth-config", version: "11.0.0", environment: "*" }),
          }),
        },
        "strict-1.0.0.jar": {
          "fabric.mod.json": fabricModJson({
            id: "strict",
            version: "1.0.0",
            environment: "*",
            // Only the standalone 11.1.118 satisfies this; one satisfying provider is enough.
            depends: { "cloth-config": ">=11.1.0" },
          }),
        },
      });
      expect(report.conflicts).toEqual([]);
    });
  });

  describe("@Mixin targets", () => {
    const classA = createMockMixinClassBuffer({
      className: "com.a.mixin.ServerLevelMixin",
      targets: ["net.minecraft.server.level.ServerLevel"],
      fieldDescriptors: ["Lnet/minecraft/server/MinecraftServer;", "Lnet/minecraft/world/entity/Entity;"],
    });
    const classB = createMockMixinClassBuffer({
      className: "com.b.mixin.PlayerMixin",
      targets: ["net.minecraft.world.entity.player.Player"],
      fieldDescriptors: ["Lnet/minecraft/server/MinecraftServer;"],
    });

    const mixinMod = (id: string, pkg: string, mixin: string, classBuf?: Buffer): Record<string, string | Buffer> => ({
      "fabric.mod.json": fabricModJson({ id, version: "1.0.0", environment: "*", mixins: [`${id}.mixins.json`] }),
      [`${id}.mixins.json`]: JSON.stringify({ package: pkg, mixins: [mixin] }),
      ...(classBuf ? { [`${pkg.replace(/\./g, "/")}/${mixin}.class`]: classBuf } : {}),
    });

    it("reads targets from the @Mixin annotation, not from every Minecraft type in the constant pool", () => {
      // The fixture really does contain the other descriptors as constant-pool strings.
      expect(classA.toString("latin1")).toContain("Lnet/minecraft/server/MinecraftServer;");
      expect(parseMixinTargetsFromClass(classA)).toEqual(["Lnet/minecraft/server/level/ServerLevel;"]);

      const stringTargets = createMockMixinClassBuffer({
        className: "com.c.mixin.PrivateMixin",
        stringTargets: ["net.minecraft.server.level.ChunkMap$TrackedEntity"],
        fieldDescriptors: ["Lnet/minecraft/world/entity/Entity;"],
      });
      const info = extractMixinsFromEntries(
        new Map<string, Buffer>([
          ["c.mixins.json", Buffer.from(JSON.stringify({ package: "com.c.mixin", mixins: ["PrivateMixin", "Absent"] }))],
          ["com/c/mixin/PrivateMixin.class", stringTargets],
        ])
      );
      expect(info.mixinTargets).toEqual(["net.minecraft.server.level.ChunkMap$TrackedEntity"]);
    });

    it("returns no targets for truncated, malformed or non-class input instead of throwing", () => {
      for (let cut = 0; cut < classA.length; cut += 7) {
        expect(Array.isArray(parseMixinTargetsFromClass(classA.subarray(0, cut)))).toBe(true);
      }
      expect(parseMixinTargetsFromClass(Buffer.from("CAFEBABE...Lnet/minecraft/client/Minecraft;...", "latin1"))).toEqual([]);
      expect(parseMixinTargetsFromClass(Buffer.alloc(0))).toEqual([]);
      const badPool = Buffer.from(classA);
      badPool.writeUInt8(99, 10); // unknown constant-pool tag
      expect(parseMixinTargetsFromClass(badPool)).toEqual([]);
      const hugeCounts = Buffer.from(classA);
      hugeCounts.writeUInt16BE(0xffff, 8); // constant_pool_count far beyond the data
      expect(parseMixinTargetsFromClass(hugeCounts)).toEqual([]);
    });

    it("mods that only share a field type, or a mixin class name, do not collide", async () => {
      const report = await scan({
        "moda-1.0.0.jar": mixinMod("moda", "com.a.mixin", "ServerLevelMixin", classA),
        "modb-1.0.0.jar": mixinMod("modb", "com.b.mixin", "PlayerMixin", classB),
        // Same simple mixin name in two mods, class files not shipped.
        "modc-1.0.0.jar": mixinMod("modc", "com.c.mixin", "MinecraftServerMixin"),
        "modd-1.0.0.jar": mixinMod("modd", "org.d.mixins", "MinecraftServerMixin"),
      });
      expect(report.mods.map((m) => [m.id, m.mixinTargets])).toEqual([
        ["moda", ["net.minecraft.server.level.ServerLevel"]],
        ["modb", ["net.minecraft.world.entity.player.Player"]],
        ["modc", []],
        ["modd", []],
      ]);
      expect(report.conflicts).toEqual([]);
    });

    it("two mods mixing into the same class are informational: not blocking, not quarantined", async () => {
      const sameTarget = (pkg: string): Buffer =>
        createMockMixinClassBuffer({
          className: `${pkg}.LivingEntityMixin`,
          targets: ["net.minecraft.world.entity.LivingEntity"],
        });
      const report = await scan({
        "moda-1.0.0.jar": mixinMod("moda", "com.a.mixin", "LivingEntityMixin", sameTarget("com.a.mixin")),
        "modb-1.0.0.jar": mixinMod("modb", "com.b.mixin", "LivingEntityMixin", sameTarget("com.b.mixin")),
      });

      expect(summary(report)).toEqual(["Info mixin_collision moda+modb"]);
      expect(report.hasBlockingIssues).toBe(false);
      expect(report.conflicts[0].recommendedAction).toBe("none");
      expect(report.conflicts[0].targetFileToQuarantine).toBeUndefined();

      for (const policy of ["keep_newest", "keep_oldest", "remove_client_mods", "quarantine_all_conflicting"] as const) {
        const result = await adapter.resolveConflicts(report, policy, { dryRun: true });
        expect(result.movedFiles).toEqual([]);
        expect(result.remainingConflicts).toHaveLength(1);
      }
    });
  });

  describe("environment classification", () => {
    const env = (entries: Record<string, string | Buffer>, name = "x.jar"): string =>
      inspectJarBuffer(createMockJarBuffer(entries), name).environment;

    it("treats a bare-string mixin config as common and lets a main entrypoint rule out client-only", () => {
      // The standard Fabric layout: common config as a string, client config as an object.
      expect(
        env({
          "fabric.mod.json": fabricModJson({
            id: "bothsides",
            version: "1.0.0",
            entrypoints: { main: ["com.x.Main"], client: ["com.x.Client"] },
            mixins: ["bothsides.mixins.json", { config: "bothsides.client.mixins.json", environment: "client" }],
          }),
          "bothsides.mixins.json": JSON.stringify({ package: "com.x.mixin", mixins: ["ServerThing"] }),
          "bothsides.client.mixins.json": JSON.stringify({ package: "com.x.mixin.client", client: ["HudThing"] }),
        })
      ).toBe("both");

      // Same declaration without the config files or any entrypoint: the string entry is still common.
      expect(
        env({
          "fabric.mod.json": fabricModJson({
            id: "m4",
            version: "1.0.0",
            mixins: ["m4.mixins.json", { config: "m4.client.mixins.json", environment: "client" }],
          }),
        })
      ).toBe("both");

      // A content mod with a main entrypoint whose only mixins are client-side render hooks.
      expect(
        env({
          "fabric.mod.json": fabricModJson({
            id: "contentmod",
            version: "1.0.0",
            entrypoints: { main: ["a.Main"], client: ["a.Client"] },
            mixins: ["contentmod.mixins.json"],
          }),
          "contentmod.mixins.json": JSON.stringify({ package: "a.mixin", client: ["HudMixin"] }),
        })
      ).toBe("both");
    });

    it("still classifies genuinely client-only Fabric mods", () => {
      // Only a client entrypoint and only client-restricted mixins, no declaration.
      expect(
        env({
          "fabric.mod.json": fabricModJson({
            id: "hudtweaks",
            version: "1.0.0",
            entrypoints: { client: ["a.Client"] },
            mixins: [{ config: "hudtweaks.client.mixins.json", environment: "client" }],
          }),
        })
      ).toBe("client_only");
      expect(env({ "fabric.mod.json": fabricModJson({ id: "anything", version: "1", environment: "client" }) })).toBe(
        "client_only"
      );
      // Curated list applies when the mod declares nothing.
      expect(env({ "fabric.mod.json": fabricModJson({ id: "sodium", version: "0.5.8" }) })).toBe("client_only");
    });

    it("lets the mod's own declaration beat the curated client-only list", async () => {
      expect(
        env({ "fabric.mod.json": fabricModJson({ id: "modmenu", version: "9.0.0", environment: "*" }) })
      ).toBe("both");

      const report = await scan({
        "jade-11.8.0.jar": {
          "fabric.mod.json": fabricModJson({
            id: "jade",
            version: "11.8.0",
            environment: "*",
            entrypoints: { main: ["snownee.jade.Jade"] },
          }),
        },
        // Forge build declares nothing; Jade and AppleSkin have real server components.
        "Jade-1.20.1-forge-11.8.0.jar": { "META-INF/mods.toml": `[[mods]]\nmodId="jade_forge_copy"\nversion="11.8.0"\n` },
        "appleskin-forge-2.5.1.jar": { "META-INF/mods.toml": `[[mods]]\nmodId="appleskin"\nversion="2.5.1"\n` },
      });
      expect(report.mods.map((m) => m.environment)).toEqual(["both", "both", "both"]);
      expect(report.conflicts).toEqual([]);
    });

    it("does not call a mod client-only just because its classes sit under a `client` package", () => {
      expect(
        env({
          "META-INF/mods.toml": `[[mods]]\nmodId="httplib"\nversion="1.0.0"\n`,
          "org/apache/http/client/HttpClient.class": Buffer.from("CAFEBABE nothing minecraft", "latin1"),
          "org/apache/http/impl/client/DefaultClient.class": Buffer.from("CAFEBABE still nothing", "latin1"),
        })
      ).toBe("both");
      // A mod whose every class references client-only Minecraft code is still recognised.
      expect(
        env({
          "META-INF/mods.toml": `[[mods]]\nmodId="custom_hud_renderer"\nversion="1.0.0"\n`,
          "com/example/hud/CustomHudRenderer.class": Buffer.from("CAFEBABE...Lnet/minecraft/client/Minecraft;...", "latin1"),
        })
      ).toBe("client_only");
      // ...but one common class is enough to rule it out.
      expect(
        env({
          "META-INF/mods.toml": `[[mods]]\nmodId="mixed"\nversion="1.0.0"\n`,
          "com/example/client/Hud.class": Buffer.from("CAFEBABE...Lnet/minecraft/client/Minecraft;...", "latin1"),
          "com/example/Common.class": Buffer.from("CAFEBABE...Lnet/minecraft/world/level/Level;...", "latin1"),
        })
      ).toBe("both");
    });
  });

  describe("archive formats", () => {
    const metadata = fabricModJson({ id: "z64", version: "1.0.0", environment: "*" });

    it("reads ZIP64 and streaming (data descriptor) JARs", () => {
      for (const options of [{ zip64: "end" as const }, { zip64: "entries" as const }, { streaming: true }]) {
        const jar = buildRawZip([rawEntry("fabric.mod.json", metadata), rawEntry("data.bin", "x", false)], options);
        expect(inspectJarBuffer(jar, "z64.jar").id).toBe("z64");
      }
    });

    it("reports ZIP64 sentinels without ZIP64 records as corrupt, with an accurate message", () => {
      const jar = Buffer.from(buildRawZip([rawEntry("fabric.mod.json", metadata)]));
      jar.writeUInt16LE(0xffff, jar.length - 22 + 10);
      expect(() => inspectJarBuffer(jar, "bad.jar")).toThrow(/ZIP64/);
      expect(() => inspectJarBuffer(jar, "bad.jar")).toThrow(CorruptJarError);
    });

    it("tolerates duplicate entry names unless they make the metadata ambiguous", async () => {
      const shaded = buildRawZip([
        rawEntry("fabric.mod.json", fabricModJson({ id: "shaded", version: "1.0.0", environment: "*" })),
        rawEntry("LICENSE.txt", "MIT"),
        rawEntry("LICENSE.txt", "Apache-2.0"),
        rawEntry("META-INF/MANIFEST.MF", "Manifest-Version: 1.0\r\n"),
        rawEntry("META-INF/MANIFEST.MF", "Manifest-Version: 1.0\r\n"),
      ]);
      const ambiguous = buildRawZip([
        rawEntry("fabric.mod.json", fabricModJson({ id: "one", version: "1.0.0", environment: "*" })),
        rawEntry("fabric.mod.json", fabricModJson({ id: "two", version: "1.0.0", environment: "*" })),
      ]);
      expect(inspectJarBuffer(shaded, "shaded.jar").id).toBe("shaded");
      expect(() => inspectJarBuffer(ambiguous, "ambiguous.jar")).toThrow(JarNotInspectedError);

      const report = await scan({ "shaded-1.0.0.jar": shaded, "ambiguous-1.0.0.jar": ambiguous });
      expect(summary(report)).toEqual(["Low not_inspected ambiguous"]);
      expect(report.hasBlockingIssues).toBe(false);
    });

    it("ignores unsupported codecs on entries it does not need, and reports them distinctly when it does", async () => {
      const zstdAsset = buildRawZip([
        rawEntry("fabric.mod.json", fabricModJson({ id: "zstdasset", version: "1.0.0", environment: "*" })),
        { ...rawEntry("assets/model.bin", "opaque", false), method: 93 },
      ]);
      const zstdMetadata = buildRawZip([{ ...rawEntry("fabric.mod.json", "opaque", false), method: 93 }]);

      const report = await scan({ "zstdasset-1.0.0.jar": zstdAsset, "zstdmeta-1.0.0.jar": zstdMetadata });
      expect(report.mods.map((m) => m.id)).toEqual(["zstdasset"]);
      expect(summary(report)).toEqual(["Low not_inspected zstdmeta"]);
      expect(report.conflicts[0].description).toMatch(/unsupported archive format/);
      expect(report.conflicts[0].targetFileToQuarantine).toBeUndefined();
    });

    it("downgrades a missing dependency that an uninspected archive may provide, and drops its quarantine target", async () => {
      const report = await scan({
        "geckolib-forge-1.20.1-4.4.0.jar": buildRawZip([{ ...rawEntry("META-INF/mods.toml", "opaque", false), method: 93 }]),
        "mysterylib-1.0.0.jar": buildRawZip([{ ...rawEntry("META-INF/mods.toml", "opaque", false), method: 93 }]),
        "ars_nouveau-4.9.0.jar": {
          "META-INF/mods.toml": `[[mods]]\nmodId="ars_nouveau"\nversion="4.9.0"\n[[dependencies.ars_nouveau]]\nmodId="geckolib"\nmandatory=true\nversionRange="[4.4.0,)"\n[[dependencies.ars_nouveau]]\nmodId="curios"\nmandatory=true\nversionRange="[5,)"\n`,
        },
      });
      // geckolib: matched to the uninspected file by name. curios: possibly inside mysterylib.
      expect(summary(report)).toEqual([
        "Low not_inspected geckolib-forge-1.20.1-4.4.0",
        "Low not_inspected mysterylib",
        "Medium missing_dependency ars_nouveau+curios",
      ]);
      expect(report.hasBlockingIssues).toBe(false);
      expect(report.conflicts[2].targetFileToQuarantine).toBeUndefined();
      expect(report.conflicts[2].description).toMatch(/Unverified/);
    });

    it("still reports a genuinely damaged archive as corrupt and quarantinable", async () => {
      const good = createMockJarBuffer({ "fabric.mod.json": metadata });
      const truncated = good.subarray(0, good.length - 30);
      const report = await scan({ "truncated-1.0.0.jar": Buffer.from(truncated) });
      expect(summary(report)).toEqual(["Critical corrupt_archive truncated-1.0.0"]);
      expect(report.conflicts[0].targetFileToQuarantine).toBe(path.join(tempDir, "truncated-1.0.0.jar"));
    });
  });

  describe("quarantine_all_conflicting target selection", () => {
    it("quarantines the mod that cannot use the library, not the library other mods depend on", async () => {
      const report = await scan({
        "fabric-api-0.80.0.jar": {
          "fabric.mod.json": fabricModJson({ id: "fabric-api", version: "0.80.0", environment: "*" }),
        },
        "addon-1.0.0.jar": {
          "fabric.mod.json": fabricModJson({
            id: "addon",
            version: "1.0.0",
            environment: "*",
            depends: { "fabric-api": ">=0.90.0" },
          }),
        },
        "innocent-1.0.0.jar": {
          "fabric.mod.json": fabricModJson({
            id: "innocent",
            version: "1.0.0",
            environment: "*",
            depends: { "fabric-api": "*" },
          }),
        },
      });
      expect(summary(report)).toEqual(["High version_mismatch addon+fabric-api"]);

      const dry = await adapter.resolveConflicts(report, "quarantine_all_conflicting", { dryRun: true });
      expect(dry.movedFiles.map((m) => path.basename(m.from))).toEqual(["addon-1.0.0.jar"]);

      await adapter.resolveConflicts(report, "quarantine_all_conflicting");
      expect(fs.existsSync(path.join(tempDir, "fabric-api-0.80.0.jar"))).toBe(true);
      expect(fs.existsSync(path.join(tempDir, "innocent-1.0.0.jar"))).toBe(true);
      expect(fs.existsSync(path.join(tempDir, "addon-1.0.0.jar"))).toBe(false);
      expect((await adapter.detectConflicts(tempDir)).conflicts).toEqual([]);
    });

    it("keeps the newest copy of a duplicated mod", async () => {
      const jei = (version: string): Record<string, string> => ({
        "META-INF/mods.toml": `[[mods]]\nmodId="jei"\nversion="${version}"\n`,
      });
      const report = await scan({
        "jei-15.2.0.23.jar": jei("15.2.0.23"),
        "jei-15.2.0.27.jar": jei("15.2.0.27"),
        "jei-15.2.0.jar": jei("15.2.0"),
      });
      const dry = await adapter.resolveConflicts(report, "quarantine_all_conflicting", { dryRun: true });
      expect(dry.movedFiles.map((m) => path.basename(m.from)).sort()).toEqual([
        "jei-15.2.0.23.jar",
        "jei-15.2.0.jar",
      ]);
      expect(dry.resolvedConflicts).toBe(1);
    });

    it("enforces NeoForge incompatible/optional ranges, ignores discouraged, keeps Fabric recommends advisory, and preserves root clientSideOnly on multi-mod jars", async () => {
      const report = await scan({
        "host-1.0.0.jar": {
          "META-INF/neoforge.mods.toml": [
            '[[mods]]',
            'modId="host"',
            'version="1.0.0"',
            '[[mods]]',
            'modId="host_client_addon"',
            'version="1.0.0"',
            'clientSideOnly=true',
            '[[dependencies.host]]',
            'modId="badmod"',
            'type="incompatible"',
            'versionRange="[1.0,)"',
            '[[dependencies.host]]',
            'modId="absent_bad"',
            'type="incompatible"',
            'versionRange="[1.0,)"',
            '[[dependencies.host]]',
            'modId="optlib"',
            'type="optional"',
            'versionRange="[2.0,)"',
            '[[dependencies.host]]',
            'modId="discouraged_mod"',
            'type="discouraged"',
            'versionRange="[1.0,2.0)"',
          ].join("\n"),
        },
        "root-client-multi-1.0.0.jar": {
          "META-INF/mods.toml": [
            'clientSideOnly=true',
            '[[mods]]',
            'modId="root_client_a"',
            'version="1.0.0"',
            '[[mods]]',
            'modId="root_client_b"',
            'version="1.0.0"',
          ].join("\n"),
        },
        "badmod-1.5.0.jar": {
          "META-INF/neoforge.mods.toml": '[[mods]]\nmodId="badmod"\nversion="1.5.0"\n',
        },
        "optlib-1.0.0.jar": {
          "META-INF/neoforge.mods.toml": '[[mods]]\nmodId="optlib"\nversion="1.0.0"\n',
        },
        "discouraged-3.0.0.jar": {
          "META-INF/neoforge.mods.toml": '[[mods]]\nmodId="discouraged_mod"\nversion="3.0.0"\n',
        },
      });

      const host = report.mods.find((m) => m.id === "host");
      expect(host?.environment).not.toBe("client_only");
      const rootClient = report.mods.find((m) => m.id === "root_client_a");
      expect(rootClient?.environment).toBe("client_only");
      const incompat = report.conflicts.find((c) => c.description.includes("incompatibility with 'badmod'"));
      expect(incompat).toMatchObject({ severity: "High", recommendedAction: "quarantine" });
      const optional = report.conflicts.find((c) => c.description.includes("requires 'optlib'"));
      expect(optional).toMatchObject({ severity: "High", recommendedAction: "quarantine" });
      expect(report.conflicts.some((c) => c.description.includes("absent_bad"))).toBe(false);
      expect(report.conflicts.some((c) => c.description.includes("discouraged_mod"))).toBe(false);

      // Cover Fabric advisory optional mismatch (Low/non-blocking) + unconditional incompatibility
      const { detectConflictsFromMods } = await import("../src/conflict-detector.js");
      const fabricReport = detectConflictsFromMods([
        {
          id: "fab_host", name: "FabHost", version: "1.0.0", fileName: "fab-host.jar",
          filePath: path.join(tempDir, "fab-host.jar"), loader: "fabric", environment: "both",
          sizeBytes: 128, sha256: "0".repeat(64),
          dependencies: [
            { modId: "fab_clash", mandatory: false, incompatible: true },
            { modId: "fab_opt", mandatory: false, versionRange: ">=2.0.0" },
          ],
        },
        {
          id: "fab_clash", name: "FabClash", version: "1.0.0", fileName: "fab-clash.jar",
          filePath: path.join(tempDir, "fab-clash.jar"), loader: "fabric", environment: "both",
          sizeBytes: 128, sha256: "1".repeat(64),
          dependencies: [],
        },
        {
          id: "fab_opt", name: "FabOpt", version: "1.0.0", fileName: "fab-opt.jar",
          filePath: path.join(tempDir, "fab-opt.jar"), loader: "fabric", environment: "both",
          sizeBytes: 128, sha256: "2".repeat(64),
          dependencies: [],
        },
      ], tempDir);
      expect(fabricReport.conflicts.some((c) => c.description.includes("declares incompatibility with 'fab_clash', which is installed"))).toBe(true);
      const fabAdvisory = fabricReport.conflicts.find((c) => c.description.includes("optionally recommends 'fab_opt'"));
      expect(fabAdvisory).toMatchObject({ severity: "Low", recommendedAction: "none", targetFileToQuarantine: undefined });
    });
  });
});
