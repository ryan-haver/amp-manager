import { describe, expect, it } from "vitest";
import {
  createMockJarBuffer, inspectJarBuffer, JarNotInspectedError, parseModsToml, parsePluginYml,
} from "../src/jar-inspector.js";

describe("Bukkit and Paper descriptors", () => {
  it("reads quoted YAML text, preserves version spelling and handles block and inline lists", () => {
    const meta = parsePluginYml([
      "# a plugin",
      'name: "Demo #1" # plugin label',
      "version: 1.10",
      "author: Jo",
      "authors: ['A, B', \"C #3\"]",
      "main: example.Demo",
      "depend:",
      "  - Required",
      "softdepend: [Optional, More]",
      "provides:",
      "  - Legacy",
      "  - OldDemo",
    ].join("\r\n"));
    expect(meta).toEqual({
      id: "Demo #1", name: "Demo #1", version: "1.10", main: "example.Demo",
      authors: ["Jo", "A, B", "C #3"], provides: ["Legacy", "OldDemo"],
      dependencies: [
        { modId: "Required", mandatory: true },
        { modId: "Optional", mandatory: false },
        { modId: "More", mandatory: false },
      ],
    });
  });

  it("preserves scalar shorthand, aliases and empty sequences", () => {
    expect(parsePluginYml("name: A\nauthors: Person\ndepend: B\nsoftdepend: C\nprovides: D")).toMatchObject({
      authors: ["Person"], provides: ["D"], version: "1.0.0",
      dependencies: [{ modId: "B", mandatory: true }, { modId: "C", mandatory: false }],
    });
    expect(parsePluginYml("name: B\nauthors:\n  - Sam\nprovides: []\ndepend: []")).toMatchObject({
      authors: ["Sam"], provides: [], dependencies: [],
    });
  });

  it("keeps a required dependency when another Paper phase makes it optional", () => {
    const paper = [
      "name: Example",
      "version: 4.0",
      "dependencies:",
      "  bootstrap:",
      "    Shared: {required: true}",
      "    Loader: {required: false, load: AFTER}",
      "  server:",
      "    Shared:",
      "      required: false",
      "      join-classpath: true",
      "    Core:",
      "      load: BEFORE",
      "    Extra: {required: false}",
    ].join("\n");
    const metadata = inspectJarBuffer(createMockJarBuffer({
      "paper-plugin.yml": paper, "plugin.yml": "name: Wrong",
    }), "example.jar");
    expect(metadata).toMatchObject({ id: "Example", loader: "paper", environment: "server_only", version: "4.0" });
    expect(metadata.dependencies).toHaveLength(4);
    expect(metadata.dependencies).toEqual(expect.arrayContaining([
      { modId: "Shared", mandatory: true }, { modId: "Loader", mandatory: false },
      { modId: "Core", mandatory: true }, { modId: "Extra", mandatory: false },
    ]));
  });

  it("coalesces duplicate dependency claims and ignores non-name values", () => {
    const parsed = parsePluginYml([
      "name: Mixed", "authors: [true, '', {other: value}]", "depend: Common", "softdepend: [Common, Maybe]",
      "dependencies:", "  server:", "    Maybe:", "    Other: {}", "    '': {}", "  bootstrap: []",
    ].join("\n"));
    expect(parsed.authors).toEqual(["true"]);
    expect(parsed.dependencies).toEqual([
      { modId: "Common", mandatory: true }, { modId: "Maybe", mandatory: true }, { modId: "Other", mandatory: true },
    ]);
  });

  it.each(["name: [", "name: A\nname: B", "name: ''", "version: 1.0", "- invalid", "name: !unknown A"])(
    "leaves a plugin with an ambiguous or missing identity out of quarantine decisions (%s)",
    (descriptor) => {
      const jar = createMockJarBuffer({ "plugin.yml": descriptor });
      expect(() => inspectJarBuffer(jar, "ambiguous.jar")).toThrow(JarNotInspectedError);
    },
  );
});

describe("Forge and NeoForge descriptors", () => {
  it("keeps quoted hashes, flushes sections and preserves dependency ownership and defaults", () => {
    const parsed = parseModsToml([
      "loaderVersion = '[5,)' # supported range", "clientSideOnly = false", "serverSideOnly = true",
      "[[mods]]", "modId = 'sample'", "displayName = 'Sample #2' # comment", "authors = 'Pat, Lee'",
      'description = """long', "[[mods]]", 'modId = "ignore"', '"""',
      "[links]", 'modId = "also-ignored"', "invalid line", "[[other]]",
      "[[dependencies.'sample']]", "modId = 'common'", 'type = "required"', "side = 'server'",
      "[[dependencies]]", 'modId = "extra"', "mandatory = false",
      "[[mixins]]", 'config = "sample.mixins.json"', "[extras]",
    ].join("\n"));
    expect(parsed).toMatchObject({
      loaderVersion: "[5,)", serverSideOnly: true,
      mods: [{ modId: "sample", displayName: "Sample #2", version: "0.0.0", authors: ["Pat", "Lee"] }],
      dependencies: [
        { ownerModId: "sample", modId: "common", mandatory: true, side: "SERVER" },
        { ownerModId: undefined, modId: "extra", mandatory: false },
      ],
      mixins: ["sample.mixins.json"],
    });
  });

  it.each([
    ["clientSideOnly = true\n[[mods]]\nmodId='demo'", "client_only"],
    ["[[mods]]\nmodId='demo'\nclientSideOnly=true", "client_only"],
    ["serverSideOnly = true\n[[mods]]\nmodId='demo'", "server_only"],
    ["[[mods]]\nmodId='demo'\nserverSideOnly=true", "server_only"],
  ])("respects the declared side on a root or mod table (%s)", (content, side) => {
    const jar = createMockJarBuffer({ "META-INF/mods.toml": content });
    expect(inspectJarBuffer(jar, "demo.jar").environment).toBe(side);
  });
});
