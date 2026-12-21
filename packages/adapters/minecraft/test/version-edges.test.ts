import { describe, expect, it } from "vitest";
import { compareSemver, compareUpdateVersions, evaluateVersionRange, parseSemver } from "../src/jar-inspector.js";

describe("ordering installed mod versions", () => {
  it.each([
    ["1.0-beta", "1.0-beta.1"], ["1.0-alpha.3", "1.0-alpha.11"],
    ["1.0-beta.2", "1.0-beta.test"], ["1.0-beta", "1.0"],
    ["releaseCandidate", "1.0"], ["buildA", "buildB"],
    ["9007199254740992", "9007199254740993"], ["99", "9007199254740993"],
    ["1.0-rc.9007199254740992", "1.0-rc.9007199254740993"],
  ])("orders %s before %s in either comparison direction", (earlier, later) => {
    expect(compareSemver(earlier, later)).toBe(-1);
    expect(compareSemver(later, earlier)).toBe(1);
  });

  it.each([
    [" 2.5", "2.5 "], ["v9007199254740993.0+build", "9007199254740993"], ["1.0.rev", "1.0.REV"], ["1-rc.01", "1-rc.1"], ["release01", "release1"],
  ])("keeps equivalent labels tied (%s and %s)", (a, b) => {
    expect(compareSemver(a, b)).toBe(0);
  });

  it("keeps visible parse defaults separate from unknown update ordering", () => {
    expect(parseSemver("experimental")).toMatchObject({ major: 0, minor: 0, patch: 0 });
    expect(parseSemver("v2-rc.3")).toEqual({ major: 2, minor: 0, patch: 0, prerelease: "rc.3" });
    expect(compareUpdateVersions("releaseCandidate", "1.0")).toBeNull();
  });
});

describe("declared version constraints", () => {
  it.each([
    ["1", undefined, "satisfied"], ["1", " * x X ", "satisfied"],
    ["0", "^0.0.0", "satisfied"], ["1", "~1.0", "satisfied"], ["1", "1.0.x", "satisfied"],
    ["0.9", "(0.9,2]", "unsatisfied"], ["2", "(0.9,2]", "satisfied"],
    ["1.4", ">1 <= 1.4", "satisfied"], ["1.4", ">1.4", "unsatisfied"],
    ["1.2", "=1.2.0", "satisfied"], ["1.2", "=1.2.1", "unsatisfied"],
    ["1", "[1,2,3)", "unknown"], ["snapshot", "^1.2", "unknown"],
    ["1.0", "~next", "unknown"], ["dev", "1.*", "unknown"],
    ["1", "9007199254740992.x", "unknown"],
    ["9007199254740992", "=9007199254740993", "unknown"],
  ])("evaluates %s against %s as %s", (version, expression, expected) => {
    expect(evaluateVersionRange(version, expression)).toBe(expected);
  });
});
