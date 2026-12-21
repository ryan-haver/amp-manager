import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { detectConflictsFromMods } from "../src/conflict-detector.js";
import {
  CorruptJarError, createMockJarBuffer as jar, inspectJarBuffer as inspect,
  inspectJarFile, inspectJarFileSync, MAX_JAR_FILE_BYTES, MAX_NESTED_JARS,
} from "../src/jar-inspector.js";

const quilt = (loader: object, top: object = {}) =>
  JSON.stringify({ quilt_loader: loader, ...top });

describe("Quilt metadata", () => {
  it("keeps the declared ID, side, dependency options, alias versions and mixin config names", () => {
    const metadata = inspect(jar({
      "quilt.mod.json": "\ufeff" + quilt({
        id: " demo ", version: " 1.2 ", metadata: { name: " Demonstration ", contributors: { Alex: "author" } },
        provides: ["alias", "ALIAS", "demo", "", { id: "compat", version: "2.0" }, { id: "extras" }, {}, null],
        depends: ["minecraft", { id: "required", versions: ">=1" }, { id: "optional", optional: true },
          { id: "choice", versions: [">=2", "1.x"] }, {}, null],
        entrypoints: { init: ["example.Init"], client_init: ["example.Ui"] },
      }, {
        minecraft: { environment: "*" },
        mixin: ["a.json", { config: "b.json", environment: "client" },
          { config: "c.json", environment: "dedicated_server" }, { config: "d.json", environment: "server" },
          { config: "e.json" }, {}, null, " "],
      }),
    }));
    expect(metadata).toMatchObject({
      id: "demo", name: "Demonstration", authors: ["Alex"], loader: "quilt", version: "1.2", environment: "both",
      dependencies: [
        { modId: "minecraft", mandatory: true },
        { modId: "required", mandatory: true, versionRange: ">=1" },
        { modId: "optional", mandatory: false },
        { modId: "choice", mandatory: true, versionRange: ">=2 || 1.x" },
      ],
      providedMods: [
        { id: "alias", version: "1.2", source: "provides" }, { id: "compat", version: "2.0", source: "provides" },
        { id: "extras", version: "1.2", source: "provides" },
      ],
      mixins: ["a.json", "b.json", "c.json", "d.json", "e.json"],
    });
  });

  it.each([
    ["server", "server_only"], ["dedicated_server", "server_only"], ["client", "client_only"], ["*", "both"],
  ])("prefers the explicit environment %s to entrypoint heuristics", (environment, expected) => {
    const descriptor = quilt({ id: "test", entrypoints: { client: "Client" } }, { minecraft: { environment } });
    expect(inspect(jar({ "quilt.mod.json": descriptor })).environment).toBe(expected);
  });

  it("applies nested any and all ranges to the installed version without weakening either branch", () => {
    const versions = { all: [">=1.2", { any: ["<1.5", { all: [">=2.0", "<3"] }] }] };
    const main = inspect(jar({ "quilt.mod.json": quilt({ id: "main", depends: [{ id: "library", versions }] }) }), "main.jar");
    expect(main.dependencies[0].versionRange).toBe(">=1.2 <1.5 || >=1.2 >=2.0 <3");
    for (const version of ["1.0", "1.3", "1.9", "2.5", "3.0"]) {
      const lib = inspect(jar({ "quilt.mod.json": quilt({ id: "library", version }) }), "library.jar");
      const result = detectConflictsFromMods([main, lib]);
      expect(result.hasBlockingIssues, version).toBe(!["1.3", "2.5"].includes(version));
    }
  });

  it("bounds version expansion and never applies only part of an unsupported rule", () => {
    let deep: unknown = "1";
    for (let i = 0; i < 16; i++) deep = { any: [deep] };
    const many = Array(100).fill("1.x");
    const inputs = [
      deep, null, {}, { unknown: "1" }, { all: [] }, { any: "1" }, { any: [1] }, " ", ">=1 || 2",
      { all: [many, many] }, { any: [many, many] }, { all: Array(20).fill("x".repeat(1000)) },
      "x".repeat(1025), Array(129).fill("*"),
    ];
    const depends = inputs.map((versions, i) => ({ id: "dependency" + i, versions }));
    const result = inspect(jar({ "quilt.mod.json": quilt({ id: "parent", depends }) }));
    expect(result.dependencies).toHaveLength(inputs.length);
    expect(result.dependencies.every((dep) => dep.versionRange === undefined)).toBe(true);
    expect(inspect(jar({ "quilt.mod.json": quilt({ id: "p", depends: [{ id: "lib", versions: "1.2.3" }] }) }))
      .dependencies[0].versionRange).toBe("^1.2.3");
  });

  it("handles sparse descriptors, optional entrypoints and scalar mixin names", () => {
    expect(inspect(jar({ "quilt.mod.json": "{}" }), "sample-1.0.jar")).toMatchObject({
      id: "sample", name: "sample", version: "1.0.0", environment: "both", loader: "quilt",
    });
    const config = quilt({ id: "ui", entrypoints: { client_init: ["Test"] } }, { mixin: "ui.json" });
    expect(inspect(jar({ "quilt.mod.json": config, "ui.json": '{"client":["Widget"]}' })))
      .toMatchObject({ environment: "client_only", mixins: ["ui.json"] });
    for (const key of ["main", "server_init", "server"]) {
      const desc = quilt({ id: "common", entrypoints: { [key]: "Init", client: "Client" } });
      expect(inspect(jar({ "quilt.mod.json": desc })).environment).toBe("both");
    }
  });
});

describe("loader identities and nested libraries", () => {
  it("resolves nested aliases while ignoring malformed, missing and non-mod libraries", () => {
    const lib = jar({ "fabric.mod.json": '{"id":"library"}' });
    const child = jar({
      "quilt.mod.json": quilt({ id: "child", version: "2.5", provides: ["shared", { id: "legacy", version: "1.0" }],
        jars: ["lib.jar"] }),
      "lib.jar": lib,
    });
    const siblings = {
      "child.jar": child,
      "sibling.jar": jar({ "quilt.mod.json": quilt({ id: "sibling" }) }),
      "data.jar": jar({ "resource.dat": "text" }),
      "bad.jar": jar({ "fabric.mod.json": "{" }),
      "other.jar": jar({ "quilt.mod.json": "[]" }),
      "empty.jar": jar({ "quilt.mod.json": quilt({ id: " " }) }),
    };
    const descriptor = quilt({ id: "parent", jars: [...Object.keys(siblings), "missing.jar"] });
    const result = inspect(jar({ "quilt.mod.json": descriptor, ...siblings }), "");
    expect(result.providedMods).toEqual([
      { id: "child", version: "2.5", source: "nested_jar" },
      { id: "shared", version: "2.5", source: "nested_jar" },
      { id: "legacy", version: "1.0", source: "nested_jar" },
      { id: "library", version: "1.0.0", source: "nested_jar" },
      { id: "sibling", version: "1.0.0", source: "nested_jar" },
    ]);
  });

  it("reads Fabric alternatives, side-specific mixins, author objects and both jar declaration styles", () => {
    const result = inspect(jar({
      "fabric.mod.json": JSON.stringify({
        environment: "server", mixins: [{ config: "server.json", environment: "server" }, { config: "common.json" }, {}, false],
        authors: ["Ann", { name: "Jo" }, {}, 0], jars: ["nested.jar", { file: "optional.jar" }, null, {}],
        depends: { runtime: [">=1.0", "0.8"], other: null },
        recommends: { visual: ["1", "2"], extra: 6 },
      }),
      "nested.jar": jar({ "fabric.mod.json": '{"id":"nested","version":"2.0"}' }),
    }), "custom-2.0.jar");
    expect(result).toMatchObject({
      id: "custom", version: "1.0.0", environment: "server_only", authors: ["Ann", "Jo"],
      dependencies: [
        { modId: "runtime", versionRange: ">=1.0 || 0.8", mandatory: true },
        { modId: "other", versionRange: undefined, mandatory: true },
        { modId: "visual", versionRange: "1 || 2", mandatory: false },
        { modId: "extra", versionRange: undefined, mandatory: false },
      ],
      providedMods: [{ id: "nested", version: "2.0", source: "nested_jar" }],
    });
  });

  it("honors the shared nested archive count limit", () => {
    const inputs: Record<string, Buffer | string> = {};
    const content = jar({ "x.txt": "not a mod" });
    for (let i = 0; i < MAX_NESTED_JARS; i++) inputs[i + ".jar"] = content;
    inputs["past-limit.jar"] = jar({ "fabric.mod.json": '{"id":"skip"}' });
    inputs["quilt.mod.json"] = quilt({ id: "parent", jars: Object.keys(inputs) });
    expect(inspect(jar(inputs)).providedMods).toBeUndefined();
  });

  it.each(["{}", "not-json", '{"jars":[1,{},null]}'])("ignores unusable optional Forge nesting data (%s)", (metadata) => {
    const result = inspect(jar({ "META-INF/mods.toml": "loaderVersion='[1,)'", "META-INF/jarjar/metadata.json": metadata }), "sample.jar");
    expect(result).toMatchObject({ id: "sample", name: "sample", loader: "forge" });
    expect(result.providedMods).toBeUndefined();
  });

  it("uses the manifest, then the file name, for version placeholders and generic archives", () => {
    const forge = jar({ "META-INF/mods.toml": '[[mods]]\nmodId="demo"\nversion="$' + '{file.jarVersion}"' });
    expect(inspect(forge, "demo-1.4.0.jar").version).toBe("1.4.0");
    expect(inspect(forge, "demo.jar").version).toBe("1.0.0");
    for (const [name, version] of [["library.jar", "1.0.0"], ["library-1.0.9.jar", "1.0.9"]]) {
      expect(inspect(jar({ "content.txt": "data" }), name)).toMatchObject({
        id: "library", name: "library", loader: "generic", environment: "unknown", version,
      });
    }
    const manifest = "Implementation-Version: 3.2\r\nSpecification-Title: Example\r\n  Library\r\n";
    expect(inspect(jar({ "META-INF/MANIFEST.MF": manifest }))).toMatchObject({ name: "Example Library", version: "3.2" });
  });

  it.each(["fabric.mod.json", "quilt.mod.json"])("reports malformed %s descriptors by name", (name) => {
    for (const invalid of ["{", "null", "[]"]) {
      const data = jar({ [name]: invalid });
      expect(() => inspect(data)).toThrow(CorruptJarError);
      expect(() => inspect(data)).toThrow(name);
    }
  });

  it("agrees across disk, buffer and sync reads and refuses over-budget input before reading", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "amp-jar-reader-"));
    const file = path.join(root, "plugin.jar");
    const bytes = jar({ "plugin.yml": "name: Example" }, { compress: false });
    try {
      fs.writeFileSync(file, bytes);
      expect(await inspectJarFile(bytes, file)).toEqual(inspectJarFileSync(file));
      expect(await inspectJarFile(bytes)).toMatchObject({ fileName: "mock-mod.jar", id: "Example" });
      const stat = await fs.promises.stat(file);
      stat.size = MAX_JAR_FILE_BYTES + 1;
      const reader = vi.spyOn(fs.promises, "readFile");
      vi.spyOn(fs.promises, "stat").mockResolvedValueOnce(stat);
      await expect(inspectJarFile(file)).rejects.toMatchObject({ reason: "over_budget", filePath: file });
      expect(reader).not.toHaveBeenCalled();
    } finally {
      vi.restoreAllMocks();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
