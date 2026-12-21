import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readBoundedText, stripBom } from "../src/bounded-text.js";
import { assertSafeTarget, canonicalLocalPath, replaceDirectory } from "../src/safety.js";

let root: string;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "amp-io-"));
  vi.stubEnv("AMP_STATE_DIR", path.join(root, "state"));
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  fs.rmSync(root, { recursive: true, force: true });
});

describe("bounded file reads", () => {
  it("keeps a complete first line at the byte boundary, dropping only a partial one", async () => {
    const file = path.join(root, "events.log");
    fs.writeFileSync(file, "first\r\ncafé\nlast");
    expect(await readBoundedText(file, true, 10)).toBe("café\nlast");
    expect(await readBoundedText(file, true, 9)).toBe("last");
    expect(await readBoundedText(file, true, 4)).toBe("last");
    expect(await readBoundedText(file, true, 2)).toBe("");
    expect(await readBoundedText(file, true, 0)).toBe("");
    expect(await readBoundedText(file, true)).toBe("first\r\ncafé\nlast");
    await expect(readBoundedText(file, false, 1.5)).rejects.toThrow("Invalid");
    await expect(readBoundedText(file, true, -1)).rejects.toThrow("Invalid");
    await expect(readBoundedText(file, false, 3)).rejects.toThrow("exceeded");
    fs.writeFileSync(file, "");
    expect(await readBoundedText(file)).toBe("");
    expect(stripBom("\ufeffa")).toBe("a");
    expect(stripBom("a\ufeff")).toBe("a\ufeff");
  });

  it.each(["short", "truncated", "directory"])("closes the handle on a %s read", async kind => {
    const bytes = Buffer.from("hello");
    const close = vi.fn();
    const read = vi.fn(async (buffer: Buffer, offset: number, length: number, position: number) => {
      const end = Math.min(position + length, position + 2, bytes.length);
      return { bytesRead: bytes.copy(buffer, offset, position, end) };
    });
    vi.spyOn(fs.promises, "open").mockResolvedValueOnce({
      close, read, stat: async () => ({ size: kind === "truncated" ? 6 : 5, isFile: () => kind !== "directory" }),
    } as unknown as fs.promises.FileHandle);
    const result = readBoundedText(path.join(root, "saved.properties"));
    if (kind === "short") {
      await expect(result).resolves.toBe("hello");
      expect(read).toHaveBeenCalledTimes(3);
    } else await expect(result).rejects.toThrow(kind === "truncated" ? /truncated/ : /regular file/);
    expect(close).toHaveBeenCalledOnce();
  });
});

describe("replacement failures", () => {
  it.each([true, false])("leaves the source and target untouched on the first failure (retain %s)", async retain => {
    const target = path.join(root, "target"), stage = path.join(root, "staged");
    fs.writeFileSync(target, "original");
    fs.writeFileSync(stage, "next");
    vi.spyOn(fs.promises, "rename").mockRejectedValueOnce(new Error("busy"));
    await expect(replaceDirectory(stage, target, retain)).rejects.toThrow("busy");
    expect(fs.readFileSync(target, "utf8")).toBe("original");
    expect(fs.readFileSync(stage, "utf8")).toBe("next");
    if (retain) expect(fs.readdirSync(path.join(root, "state", "recovery-artifacts"))).toEqual([]);
  });

  it.each([true, false])("restores even a disposable target when install fails (retain %s)", async retain => {
    const target = path.join(root, "target"), stage = path.join(root, "absent");
    fs.writeFileSync(target, "original");
    await expect(replaceDirectory(stage, target, retain)).rejects.toThrow();
    expect(fs.readFileSync(target, "utf8")).toBe("original");
    expect(fs.readdirSync(root).some(item => item.includes(".previous-"))).toBe(false);
  });

  it("reports the exact surviving copy when rollback itself fails", async () => {
    const target = path.join(root, "target"), stage = path.join(root, "staged");
    fs.writeFileSync(target, "original");
    fs.writeFileSync(stage, "next");
    const rename = fs.promises.rename;
    const install = new Error("install blocked"), rollback = new Error("rollback blocked");
    vi.spyOn(fs.promises, "rename").mockImplementationOnce(rename)
      .mockRejectedValueOnce(install).mockRejectedValueOnce(rollback);
    const rejected = await replaceDirectory(stage, target, false).catch(error => error);
    expect(rejected).toBeInstanceOf(AggregateError);
    expect(rejected.errors).toEqual([install, rollback]);
    const previous = path.join(root, fs.readdirSync(root).find(name => name.includes(".previous-"))!);
    expect(rejected.message).toContain(previous);
    expect(fs.readFileSync(previous, "utf8")).toBe("original");
    expect(fs.readFileSync(stage, "utf8")).toBe("next");
  });

  it("rejects overlapping replacement paths before moving anything and handles a missing new target", async () => {
    const source = path.join(root, "staged"), target = path.join(source, "inner");
    fs.mkdirSync(source);
    await expect(replaceDirectory(source, target)).rejects.toThrow(/disjoint/);
    expect(fs.existsSync(source)).toBe(true);
    await expect(replaceDirectory(target, path.join(root, "new"))).rejects.toThrow(/ENOENT/);
  });
});

it.each(["linux", "win32"])("normalizes the case of existing ancestors for %s identities", platform => {
  const file = path.join(root, "Missing", "Child");
  const resolved = path.join(fs.realpathSync.native(root), "Missing", "Child");
  // Exercise both identity policies on the host's actual filesystem.
  vi.stubEnv("AMP_TRUSTED_ROOTS", path.parse(root).root);
  vi.stubGlobal("process", Object.create(process, { platform: { value: platform } }));
  expect(assertSafeTarget(file)).toBe(file);
  expect(canonicalLocalPath(file)).toBe(platform === "win32" ? resolved.toLowerCase() : resolved);
});
