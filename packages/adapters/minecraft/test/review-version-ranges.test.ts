import { describe, expect, it } from "vitest";
import {
  compareSemver,
  createMockJarBuffer,
  detectConflictsFromMods,
  evaluateVersionRange,
  inspectJarBuffer,
  parseSemver,
  satisfiesVersionRange,
} from "../src/index.js";
import { fabricModJson } from "./review-helpers.js";

/**
 * November review #28: version ordering as mods actually write versions - four-part Forge
 * versions, letter hot-fix suffixes, `+build` metadata, and "game version - mod version" strings.
 */
describe("November review: version comparison and ranges", () => {
  const sign = (a: string, b: string): number => Math.sign(compareSemver(a, b));

  it("sorts revision suffixes and extra segments above the bare version", () => {
    expect(sign("0.5.1.f", "0.5.1")).toBe(1);
    expect(sign("0.5.1", "0.5.1.f")).toBe(-1);
    expect(sign("0.5.1.f", "0.5.1.e")).toBe(1);
    expect(sign("0.5.1.f", "0.5.1.j")).toBe(-1);
    expect(sign("0.5.1.f", "0.5.2")).toBe(-1);
    expect(sign("15.2.0.27", "15.2.0")).toBe(1);
    expect(sign("15.2.0.27", "15.2.0.23")).toBe(1);
    expect(sign("15.2.0.27", "15.2.1")).toBe(-1);
    expect(sign("1.7.10a", "1.7.10")).toBe(1);
    expect(sign("1.2", "1.2.0")).toBe(0);
    expect(sign("v1.2.3", "1.2.3")).toBe(0);
    expect(sign("1.20.1", "1.20.0")).toBe(1);
  });

  it("ignores +build metadata instead of folding it into the version", () => {
    expect(parseSemver("1.2+1.20.1")).toEqual({ major: 1, minor: 2, patch: 0, prerelease: "" });
    expect(parseSemver("0.92.0+1.20.1")).toEqual({ major: 0, minor: 92, patch: 0, prerelease: "" });
    expect(sign("1.2+1.20.1", "1.2.0")).toBe(0);
    expect(sign("1.2+1.20.1", "1.2.1")).toBe(-1);
    expect(sign("0.92.0+1.20.1", "0.92.0")).toBe(0);
    expect(sign("0.5.8+mc1.20.4", "0.5.8")).toBe(0);
  });

  it("treats only recognisable -x qualifiers as pre-releases", () => {
    expect(sign("1.0.0-rc.1", "1.0.0")).toBe(-1);
    expect(sign("1.0.0-beta.2", "1.0.0-beta.10")).toBe(-1);
    expect(sign("1.0.0-alpha", "1.0.0-beta")).toBe(-1);
    expect(sign("2.0.0-SNAPSHOT", "2.0.0")).toBe(-1);
    expect(sign("1.0.0.beta2", "1.0.0")).toBe(-1);
    // Platform tags are not pre-releases.
    expect(sign("4.9.0-forge", "4.9.0")).toBe(0);
    expect(sign("0.5.1-mc1.20.1", "0.5.1")).toBe(0);
    expect(evaluateVersionRange("4.9.0-forge", "[4.9.0,)")).toBe("satisfied");
    expect(evaluateVersionRange("1.0.0-rc.1", ">=1.0.0")).toBe("unsatisfied");
    expect(evaluateVersionRange("2.0.0-beta.1", ">=1.9")).toBe("satisfied");
  });

  it("answers `unknown`, not `unsatisfied`, for versions it cannot order against the range", () => {
    // "game version - mod version": neither a pre-release of 1.20.1 nor comparable to 11.6.
    expect(evaluateVersionRange("1.20.1-11.6.3", "[11.6,)")).toBe("unknown");
    expect(evaluateVersionRange("1.20.1-84-FORGE", "[1.20.1-84,)")).toBe("unknown");
    expect(evaluateVersionRange("1.20.1-forge-11.6.3", "[11.6,)")).toBe("unknown");
    expect(evaluateVersionRange("${version}", ">=1.0.0")).toBe("unknown");
    expect(evaluateVersionRange("1.0.0", ">=${minVersion}")).toBe("unknown");
    expect(satisfiesVersionRange("1.20.1-11.6.3", "[11.6,)")).toBe(true);
    // A definite failure on one comparator still decides an AND.
    expect(evaluateVersionRange("1.0.0", ">=${minVersion} <0.5.0")).toBe("unsatisfied");
    // Sorting still works: duplicates of the same shape order by the trailing mod version.
    expect(sign("1.20.1-11.6.3", "1.20.1-11.7.0")).toBe(-1);
  });

  it("implements caret and tilde for 0.x and 0.0.x", () => {
    for (const [version, expected] of [
      ["0.0.3", true],
      ["0.0.4", false],
      ["0.0.9", false],
      ["0.1.0", false],
      ["1.0.0", false],
      ["0.0.2", false],
    ] as const) {
      expect(satisfiesVersionRange(version, "^0.0.3"), `${version} ^0.0.3`).toBe(expected);
    }
    expect(satisfiesVersionRange("0.2.9", "^0.2.1")).toBe(true);
    expect(satisfiesVersionRange("0.3.0", "^0.2.1")).toBe(false);
    expect(satisfiesVersionRange("1.5.2", "^1.2.0")).toBe(true);
    expect(satisfiesVersionRange("2.0.0", "^1.2.0")).toBe(false);
    expect(satisfiesVersionRange("1.1.9", "^1.2.0")).toBe(false);
    expect(satisfiesVersionRange("1.2.9", "~1.2.3")).toBe(true);
    expect(satisfiesVersionRange("1.3.0", "~1.2.3")).toBe(false);
    expect(satisfiesVersionRange("1.3.0", "~1.2")).toBe(false);
    expect(satisfiesVersionRange("1.9.0", "~1")).toBe(true);
    expect(satisfiesVersionRange("2.0.0", "~1")).toBe(false);
  });

  it("keeps Maven intervals, comparator lists, unions and x-ranges working", () => {
    expect(satisfiesVersionRange("0.6.10", "[0.6.9,0.7.0)")).toBe(true);
    expect(satisfiesVersionRange("0.7.0", "[0.6.9,0.7.0)")).toBe(false);
    expect(satisfiesVersionRange("15.2.0.27", "[15.2.0,)")).toBe(true);
    expect(satisfiesVersionRange("0.5.1.f", "[0.5.1,0.6)")).toBe(true);
    expect(satisfiesVersionRange("47.2.0", "[47,)")).toBe(true);
    expect(satisfiesVersionRange("1.5", "(,1.0],[1.2,)")).toBe(true);
    expect(satisfiesVersionRange("1.1", "(,1.0],[1.2,)")).toBe(false);
    expect(satisfiesVersionRange("1.0.0", "[1.0]")).toBe(true);
    expect(satisfiesVersionRange("0.92.0+1.20.1", ">=0.92.0")).toBe(true);
    expect(satisfiesVersionRange("0.92.0+1.20.1", "0.92.0")).toBe(true);
    expect(satisfiesVersionRange("1.20.1", ">=1.20 <1.21")).toBe(true);
    expect(satisfiesVersionRange("1.21", ">= 1.20 < 1.21")).toBe(false);
    expect(satisfiesVersionRange("1.20.4", "1.20.x")).toBe(true);
    expect(satisfiesVersionRange("1.21.0", "1.20.x")).toBe(false);
    expect(satisfiesVersionRange("1.19.2", "1.19.2 || >=1.20")).toBe(true);
    expect(satisfiesVersionRange("1.19.4", "1.19.2 || >=1.20")).toBe(false);
    expect(satisfiesVersionRange("1.0.0", ">=1.0.0-")).toBe(true);
    expect(satisfiesVersionRange("3.0.0", "<3.0.0-")).toBe(false);
    // A bare version is exact for Fabric, but only a recommendation in a Maven (Forge) range.
    expect(evaluateVersionRange("2.0.0", "1.0.0")).toBe("unsatisfied");
    expect(evaluateVersionRange("2.0.0", "1.0.0", { bareVersion: "any" })).toBe("satisfied");
  });

  it("does not report real-world version shapes as version_mismatch", () => {
    const forge = (id: string, version: string, deps = ""): ReturnType<typeof inspectJarBuffer> =>
      inspectJarBuffer(
        createMockJarBuffer({ "META-INF/mods.toml": `[[mods]]\nmodId="${id}"\nversion="${version}"\n${deps}` }),
        `/mods/${id}.jar`
      );
    const dep = (owner: string, id: string, range: string): string =>
      `[[dependencies.${owner}]]\nmodId="${id}"\nmandatory=true\nversionRange="${range}"\n`;

    const mods = [
      forge("jei", "15.2.0.27"),
      forge("create", "0.5.1.f"),
      forge("geckolib", "1.20.1-4.4.0"),
      forge("curios", "5.4.7+1.20.1"),
      forge(
        "addon",
        "1.0.0",
        dep("addon", "jei", "[15.2.0,)") +
          dep("addon", "create", "[0.5.1,)") +
          dep("addon", "geckolib", "[4.4,)") +
          dep("addon", "curios", "[5.4.7,)") +
          // Maven soft requirement: any version satisfies a bare version.
          dep("addon", "minecraft", "1.20.1")
      ),
      inspectJarBuffer(
        createMockJarBuffer({
          "fabric.mod.json": fabricModJson({ id: "fabric-api", version: "0.92.0+1.20.1", environment: "*" }),
        }),
        "/mods/fabric-api.jar"
      ),
      inspectJarBuffer(
        createMockJarBuffer({
          "fabric.mod.json": fabricModJson({
            id: "fabricaddon",
            version: "1.0.0",
            environment: "*",
            depends: { "fabric-api": ">=0.92.0" },
          }),
        }),
        "/mods/fabricaddon.jar"
      ),
    ];
    expect(detectConflictsFromMods(mods).conflicts).toEqual([]);

    // A real mismatch is still found.
    const strict = forge("strict", "1.0.0", dep("strict", "jei", "[16.0.0,)"));
    const report = detectConflictsFromMods([...mods, strict]);
    expect(report.conflicts.map((c) => `${c.severity} ${c.type} ${c.modIds.join("+")}`)).toEqual([
      "High version_mismatch strict+jei",
    ]);
  });
});
