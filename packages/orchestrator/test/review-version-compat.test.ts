import { describe, expect, it } from "vitest";
import type { ModOrPluginMetadata } from "@amp-manager/types";
import { BinarySearchTester } from "../src/index.js";

/**
 * Review finding #27 (semver): two-segment game versions ("1.21") and Maven/Forge interval ranges
 * ("[1.20.1,1.21)") were both reported as "unknown" because neither is valid semver.
 */
describe("declared game-version compatibility (review #27)", () => {
  const tester = new BinarySearchTester() as unknown as { isModCompatibleWithVersion(mod: ModOrPluginMetadata, target: string): boolean | null };
  const mod = (range: string | undefined, extra: Partial<ModOrPluginMetadata> = {}): ModOrPluginMetadata => ({
    id: "m", name: "m", version: "1.0.0", fileName: "m.jar", filePath: "m.jar", sizeBytes: 10, sha256: "", loader: "forge", environment: "both",
    dependencies: [{ modId: "minecraft", versionRange: range, mandatory: true }], ...extra } as ModOrPluginMetadata);
  const verdict = (target: string, range: string | undefined) => tester.isModCompatibleWithVersion(mod(range), target);

  it.each([
    ["1.21", ">=1.21", true],
    ["1.21", ">=1.20.1 <1.21.0", false],
    ["1.20", "1.20.x", true],
    ["1.20", ">=1.20.1", false],
    ["1.21.0", ">=1.21", true],
    ["1.20.1", ">=1.20.1 <1.21.0", true],
    [" 1.21 ", ">=1.21", true],
  ])("pads a two-segment target: %s against %s -> %s", (target, range, expected) => {
    expect(verdict(target, range)).toBe(expected);
  });

  it.each([
    ["1.20.1", "[1.20.1,1.21)", true],
    ["1.20.6", "[1.20.1,1.21)", true],
    ["1.21", "[1.20.1,1.21)", false],
    ["1.21.1", "[1.20.1,1.21)", false],
    ["1.20", "[1.20.1,1.21)", false],
    ["1.20.4", "[1.20,)", true],
    ["1.21", "[1.20,)", true],
    ["1.19.4", "[1.20,)", false],
    ["1.20.1", "[1.20.1]", true],
    ["1.20.2", "[1.20.1]", false],
    ["1.20.1", "(1.20.1,1.21]", false],
    ["1.21", "(1.20.1,1.21]", true],
    ["1.19.2", "(,1.20)", true],
    ["1.18.2", "[1.18,1.19),[1.20,)", true],
    ["1.19.4", "[1.18,1.19),[1.20,)", false],
    ["1.20.1", " [1.20.1, 1.21) ", true],
  ])("evaluates a Maven range: %s against %s -> %s", (target, range, expected) => {
    expect(verdict(target, range)).toBe(expected);
  });

  it.each([
    ["24w14a", ">=1.20"],
    ["1.21-pre1", ">=1.20"],
    ["latest", "[1.20,)"],
    ["", ">=1.20"],
    ["1.20.1", "[1.20.1,1.21"],
    ["1.20.1", "[1.20.1;1.21)"],
    ["1.20.1", "(1.20.1)"],
    ["1.20.1", "[,]"],
    ["1.20.1", "[abc,)"],
    ["1.20.1", "not a range"],
    ["1.20.1", "*"],
    ["1.20.1", undefined],
  ])("stays unknown for input it cannot parse: %s against %s", (target, range) => {
    expect(verdict(target, range)).toBeNull();
  });

  it("does not coerce a snapshot or pre-release into an unrelated release", () => {
    // semver.coerce would turn these into 24.0.0 and 1.21.0 and answer with confidence.
    expect(verdict("24w14a", "[1.20,)")).toBeNull();
    expect(verdict("1.21-pre1", "[1.21,)")).toBeNull();
    expect(verdict("1.21.0-pre1", ">=1.21.0")).toBe(false);
  });

  it("requires every declared game range to hold and treats one unparseable range as unknown", () => {
    const both = (ranges: string[]) => tester.isModCompatibleWithVersion(mod(undefined, { dependencies: [
      ...ranges.map((versionRange, index) => ({ modId: index ? "Minecraft" : "minecraft", versionRange, mandatory: true })),
      { modId: "fabric-api", versionRange: ">=99", mandatory: true }] }), "1.20.4");
    expect(both(["[1.20,1.21)", ">=1.20.2"])).toBe(true);
    expect(both(["[1.20,1.21)", ">=1.20.5"])).toBe(false);
    expect(both(["[1.20,1.21)", "whatever"])).toBeNull();
    expect(tester.isModCompatibleWithVersion(mod("[1.20,)", { dependencies: [] }), "1.20.4")).toBeNull();
    expect(tester.isModCompatibleWithVersion(mod("[1.20,)", { sizeBytes: 0 }), "1.20.4")).toBe(false);
  });
});
