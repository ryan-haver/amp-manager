import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { acquireOperationLock, assertSafeTarget, atomicWriteFile, canonicalLocalPath, operationStateDir } from "../src/index.js";

describe("review #19.3: assertSafeTarget trusted anchors", () => {
  let root: string; let real: string; let alias: string;
  const saved: Record<string, string | undefined> = {};
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "amp-review-anchor-"));
    for (const name of ["AMP_STATE_DIR", "AMP_TRUSTED_ROOTS"]) saved[name] = process.env[name];
    process.env.AMP_STATE_DIR = path.join(root, "state"); delete process.env.AMP_TRUSTED_ROOTS;
    // `alias` stands in for a host-level link such as macOS /var or a relocated data volume.
    real = path.join(root, "volume"); fs.mkdirSync(path.join(real, "data", "world"), { recursive: true });
    alias = path.join(root, "mnt"); fs.symlinkSync(real, alias, process.platform === "win32" ? "junction" : "dir");
  });
  afterEach(() => {
    vi.restoreAllMocks();
    for (const [name, value] of Object.entries(saved)) { if (value === undefined) delete process.env[name]; else process.env[name] = value; }
    fs.rmSync(root, { recursive: true, force: true });
  });
  const message = (fn: () => unknown) => { try { fn(); return ""; } catch (error) { return (error as Error).message; } };

  it("rejects a link below the default roots and tells the operator about AMP_TRUSTED_ROOTS", () => {
    const text = message(() => assertSafeTarget(path.join(alias, "data", "world")));
    expect(text).toContain(`Symbolic link in target path: ${alias}`); expect(text).toContain("AMP_TRUSTED_ROOTS");
    expect(() => acquireOperationLock(path.join(alias, "data", "world"))).toThrow(/Symbolic link/);
  });
  it("accepts a link at or above a trusted root and keeps returning the lexical path", () => {
    process.env.AMP_TRUSTED_ROOTS = [path.join(root, "unrelated"), "relative-entry-is-ignored", path.join(alias, "data")].join(path.delimiter);
    const target = path.join(alias, "data", "world");
    expect(assertSafeTarget(target)).toBe(path.resolve(target));
    expect(assertSafeTarget(path.join(alias, "data"))).toBe(path.resolve(alias, "data"));
    expect(canonicalLocalPath(target)).toBe(canonicalLocalPath(path.join(real, "data", "world")));
    atomicWriteFile(path.join(target, "level.dat"), "saved");
    expect(fs.readFileSync(path.join(real, "data", "world", "level.dat"), "utf8")).toBe("saved");
    const release = acquireOperationLock(target);
    try { expect(fs.existsSync(`${canonicalLocalPath(path.join(real, "data", "world"))}.amp-operation.lock`)).toBe(true); } finally { release(); }
    // A sibling of the trusted root is not covered by it.
    expect(() => assertSafeTarget(path.join(alias, "other"))).toThrow(/Symbolic link/);
  });
  it("treats a trusted root that is itself a link as part of the host layout", () => {
    process.env.AMP_TRUSTED_ROOTS = alias;
    expect(assertSafeTarget(path.join(alias, "data", "world"))).toBe(path.resolve(alias, "data", "world"));
  });
  it("stays strict below a trusted root: a link under it, or the target itself, is rejected", () => {
    process.env.AMP_TRUSTED_ROOTS = path.join(alias, "data");
    const inner = path.join(alias, "data", "inner-link"); fs.symlinkSync(path.join(real, "data", "world"), inner, process.platform === "win32" ? "junction" : "dir");
    expect(message(() => assertSafeTarget(inner))).toContain(`Symbolic link in target path: ${inner}`);
    expect(message(() => assertSafeTarget(path.join(inner, "level.dat")))).toContain(`Symbolic link in target path: ${inner}`);
    expect(() => atomicWriteFile(path.join(inner, "level.dat"), "x")).toThrow(/Symbolic link/);
    expect(fs.readdirSync(path.join(real, "data", "world"))).toEqual([]);
  });
  it("accepts a state directory reached through a link, so locks keep working there", () => {
    process.env.AMP_STATE_DIR = path.join(alias, "state");
    expect(operationStateDir()).toBe(path.resolve(alias, "state"));
    const target = path.join(root, "plain"); fs.mkdirSync(target);
    acquireOperationLock(target)();
    expect(fs.existsSync(path.join(real, "state", "operation-locks"))).toBe(true);
  });
  it("anchors on the temp and home directories by default and keeps the previous behaviour outside every root", () => {
    const target = path.join(alias, "data", "world"), tmp = vi.spyOn(os, "tmpdir"), home = vi.spyOn(os, "homedir");
    tmp.mockReturnValue(path.join(alias, "data")); home.mockReturnValue(path.join(root, "not-home"));
    expect(assertSafeTarget(target)).toBe(path.resolve(target));
    tmp.mockReturnValue(path.join(root, "not-tmp")); home.mockReturnValue(path.join(alias, "data"));
    expect(assertSafeTarget(target)).toBe(path.resolve(target));
    home.mockReturnValue(path.join(root, "not-home"));
    const plain = path.join(root, "plain", "world");
    expect(assertSafeTarget(plain)).toBe(path.resolve(plain));
    expect(() => assertSafeTarget(path.join(alias, "data", "world"))).toThrow(/Symbolic link in target path/);
    expect(() => assertSafeTarget(path.parse(root).root)).toThrow(/Filesystem roots/);
  });
  it.runIf(process.platform === "win32")("compares trusted roots without regard to case on Windows", () => {
    process.env.AMP_TRUSTED_ROOTS = path.join(alias, "data").toUpperCase();
    expect(assertSafeTarget(path.join(alias, "data", "world").toLowerCase())).toBe(path.resolve(path.join(alias, "data", "world").toLowerCase()));
  });
  it.runIf(process.platform !== "win32")("compares trusted roots case-sensitively elsewhere", () => {
    process.env.AMP_TRUSTED_ROOTS = path.join(alias, "DATA");
    expect(() => assertSafeTarget(path.join(alias, "data", "world"))).toThrow(/Symbolic link/);
  });
});
