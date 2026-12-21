import { expect, it } from "vitest";
import { isAmpFileLink } from "../src/index.js";

it("treats any positive AMP link field as a link without modifying the listing", () => {
  const row = Object.freeze({ IsLink: false, IsSymlink: false, isSymbolicLink: true, linkTarget: "" });
  expect(isAmpFileLink(row)).toBe(true);
  expect(isAmpFileLink({ ...row, isSymbolicLink: false, LinkTarget: "target" })).toBe(true);
  expect(isAmpFileLink({ IsSymlink: true, IsSymbolicLink: false })).toBe(true);
});

it("ignores absent, false and empty AMP link hints", () => {
  expect(isAmpFileLink({})).toBe(false);
  expect(isAmpFileLink({ IsLink: false, IsSymlink: false, LinkTarget: null, linkTarget: "" })).toBe(false);
});
