import { describe, expect, it } from "vitest";
import { compareModVersions, usableModVersion } from "../src/mod-version.js";

describe("shared mod version precedence", () => {
  it.each([
    ["1.0", "1.1"], ["1.2", "1.10"], ["2", "2.0.1"], ["v2.3-beta.2", "2.3-beta.10"],
    ["2.3-beta1", "2.3-beta2"], ["1.0-alpha", "1.0-alpha.1"], ["1.0-9", "1.0-alpha"],
    ["1.0-rc.1", "1.0.0"], ["9007199254740992", "9007199254740993"],
    ["1.0-9007199254740992", "1.0-9007199254740993"], ["unknown", "1.0"], ["pack2", "pack10"],
  ])("orders %s below %s in either direction", (older, newer) => {
    expect(compareModVersions(older, newer)).toBe(-1);
    expect(compareModVersions(newer, older)).toBe(1);
  });

  it.each([["v1.0+build.9", "1"], ["1.02", "1.2.0"], ["1.0-RC.01", "1-rc.1"], ["Pack", "pack"]])(
    "treats %s and %s as equivalent", (a, b) => expect(compareModVersions(a, b)).toBe(0),
  );

  it("validates registry text independently of the local fallback order", () => {
    for (const input of [false, null, {}, 4, "", "version", "v1-", "1-rc..4", "1+build+"]) {
      expect(usableModVersion(input)).toBeUndefined();
    }
    expect(usableModVersion(" v01.2.3-beta.4+build5 ")).toBe("v01.2.3-beta.4+build5");
  });
});
