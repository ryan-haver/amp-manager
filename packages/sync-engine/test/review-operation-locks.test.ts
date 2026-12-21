import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { acquireInstanceOperation, operationStateRoot, operationToken } from "../src/operation-coordinator.js";
import { acquireOperationLock, canonicalLocalPath, withOperationContext, withPathOperation } from "../src/index.js";

describe("review #6/#19.2: operation registry gate, leases and nested acquisition", () => {
  let root: string; let previousState: string | undefined; let pump: ReturnType<typeof setInterval>;
  const jobs: Array<() => void> = [];
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "amp-review-locks-"));
    previousState = process.env.AMP_STATE_DIR; process.env.AMP_STATE_DIR = path.join(root, "state");
    // Created outside any operation context, so its callbacks act as a foreign owner.
    pump = setInterval(() => { for (const job of jobs.splice(0)) job(); }, 2);
  });
  afterEach(() => {
    clearInterval(pump); jobs.length = 0; vi.restoreAllMocks();
    if (previousState === undefined) delete process.env.AMP_STATE_DIR; else process.env.AMP_STATE_DIR = previousState;
    fs.rmSync(root, { recursive: true, force: true });
  });
  const dir = (name: string) => { const result = path.join(root, name); fs.mkdirSync(result, { recursive: true }); return result; };
  const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
  const registry = () => path.join(root, "state", "operation-locks");
  const gate = () => path.join(registry(), ".gate");
  const records = () => fs.existsSync(registry()) ? fs.readdirSync(registry()).filter(name => name.endsWith(".json")) : [];
  const lockOf = (target: string) => `${canonicalLocalPath(target)}.amp-operation.lock`;
  const failure = (code: string) => Object.assign(new Error(`${code}: injected`), { code });
  const foreign = (target: string) => new Promise<string>(resolve => jobs.push(() => {
    try { acquireOperationLock(target)(); resolve("acquired"); } catch (error) { resolve((error as Error).message); }
  }));
  /** Fails matching calls of a node:fs function (once unless `always`), delegating everything else to the real one. */
  function failWhen<K extends "writeFileSync" | "unlinkSync" | "openSync">(name: K, matches: (...args: unknown[]) => boolean, code: string, always = false) {
    const real = fs[name] as (...args: unknown[]) => unknown; let armed = true;
    return vi.spyOn(fs, name).mockImplementation(((...args: unknown[]) => {
      if (armed && matches(...args)) { armed = always; throw failure(code); }
      return real(...args);
    }) as never);
  }
  const isGateNote = (file: unknown, data: unknown) => typeof file === "number" && data === String(process.pid);
  const isLeaseBody = (file: unknown, data: unknown) => typeof file === "number" && typeof data === "string" && data.includes("\"lock\":");

  it("removes its own gate when the owner note cannot be written, so later operations are not locked out", () => {
    const target = dir("target");
    failWhen("writeFileSync", isGateNote, "ENOSPC");
    expect(() => acquireOperationLock(target)).toThrow(/ENOSPC/);
    expect(fs.existsSync(gate())).toBe(false);
    const started = Date.now(); acquireOperationLock(target)();
    expect(Date.now() - started).toBeLessThan(1500);
    acquireOperationLock(dir("unrelated"))();
  });
  it("never removes a gate it does not own and has no stale-gate takeover", () => {
    fs.mkdirSync(registry(), { recursive: true }); fs.writeFileSync(gate(), "424242");
    expect(() => acquireOperationLock(dir("target"))).toThrow(/Operation registry locked/);
    expect(fs.readFileSync(gate(), "utf8")).toBe("424242");
  });
  it("leaves no lease, record or gate behind when the lease body cannot be written", () => {
    const target = dir("target");
    failWhen("writeFileSync", isLeaseBody, "ENOSPC");
    expect(() => acquireOperationLock(target)).toThrow(/ENOSPC/);
    expect(fs.existsSync(lockOf(target))).toBe(false); expect(records()).toEqual([]); expect(fs.existsSync(gate())).toBe(false);
    acquireOperationLock(target)();
  });
  it("reports the original failure when lease cleanup fails too, and names an unreadable ancestor lease", () => {
    const target = dir("target");
    failWhen("writeFileSync", isLeaseBody, "ENOSPC");
    failWhen("unlinkSync", file => String(file).endsWith(".amp-operation.lock"), "EBUSY");
    expect(() => acquireOperationLock(target)).toThrow(/ENOSPC/);
    vi.restoreAllMocks();
    expect(fs.readFileSync(lockOf(target), "utf8")).toBe("");
    expect(() => acquireOperationLock(target)).toThrow(/Operation locked/);
    let message = ""; try { acquireOperationLock(path.join(target, "child", "file")); } catch (error) { message = (error as Error).message; }
    expect(message).toContain("Operation locked (unreadable lock): "); expect(message).toContain(lockOf(target));
    fs.unlinkSync(lockOf(target));
    acquireOperationLock(path.join(target, "child", "file"))();
  });
  it("does not let a failing gate removal mask the operation's own error", () => {
    const target = dir("target"), release = acquireOperationLock(target);
    failWhen("unlinkSync", file => String(file).endsWith(".gate"), "EPERM");
    expect(() => acquireOperationLock(target)).toThrow(/Operation locked/);
    vi.restoreAllMocks(); fs.unlinkSync(gate());
    release();
  });
  it("surfaces a stuck gate after a successful acquisition without orphaning the new lease", () => {
    const target = dir("target");
    failWhen("unlinkSync", file => String(file).endsWith(".gate"), "EPERM");
    expect(() => acquireOperationLock(target)).toThrow(/gate could not be removed \(EPERM\)/);
    vi.restoreAllMocks();
    expect(fs.existsSync(lockOf(target))).toBe(false); expect(records()).toEqual([]);
    fs.unlinkSync(gate());
    acquireOperationLock(target)();
  });
  it("fails closed on a corrupt registry record and names it", () => {
    fs.mkdirSync(registry(), { recursive: true });
    const corrupt = path.join(registry(), "deadbeef.json"); fs.writeFileSync(corrupt, "{\"owner\":");
    let message = ""; try { acquireOperationLock(dir("target")); } catch (error) { message = (error as Error).message; }
    expect(message).toContain("Invalid operation registry record"); expect(message).toContain(corrupt); expect(message).toContain("manual recovery required");
    expect(fs.existsSync(gate())).toBe(false);
  });
  it("writes a complete registry record and leaves no temporary files", () => {
    const target = dir("target"), release = acquireOperationLock(target);
    expect(fs.readdirSync(registry())).toHaveLength(1);
    const record = JSON.parse(fs.readFileSync(path.join(registry(), records()[0]), "utf8"));
    expect(record.lock).toBe(lockOf(target)); expect(record.token).toBe(JSON.parse(fs.readFileSync(lockOf(target), "utf8")).token);
    release();
    expect(fs.readdirSync(registry())).toEqual([]);
  });

  it("can determine the default state directory without creating it and rejects incomplete instance keys", () => {
    vi.spyOn(os, "homedir").mockReturnValue(root);
    delete process.env.AMP_STATE_DIR;
    expect(operationStateRoot()).toBe(path.join(root, ".amp-manager"));
    expect(() => acquireInstanceOperation("", "id")).toThrow(/requires/);
    expect(() => acquireInstanceOperation("https://controller.invalid", "")).toThrow(/requires/);
    expect(fs.existsSync(operationStateRoot())).toBe(false);
  });

  it("propagates unexpected gate and lease file errors without leaving a record", () => {
    const target = dir("work");
    vi.spyOn(fs, "openSync").mockImplementationOnce(() => { throw failure("ENOSPC"); });
    expect(() => acquireOperationLock(target)).toThrow("ENOSPC");
    vi.restoreAllMocks();
    failWhen("openSync", name => String(name).endsWith(".amp-operation.lock"), "EROFS");
    expect(() => acquireOperationLock(target)).toThrow("EROFS");
    expect(records()).toEqual([]);
    expect(fs.existsSync(gate())).toBe(false);
  });

  it("honors ancestor leases and registry entries from an earlier coordinator", () => {
    const parent = dir("parent"), child = dir("parent/child");
    const sibling = lockOf(parent);
    fs.writeFileSync(sibling, JSON.stringify({ owner: "other" }));
    expect(() => acquireOperationLock(child)).toThrow("Operation locked");
    withOperationContext(() => {
      const record = { owner: operationToken(), target: canonicalLocalPath(parent), lock: sibling, token: "legacy" };
      fs.writeFileSync(sibling, JSON.stringify(record));
      acquireOperationLock(child)();
      expect(fs.existsSync(sibling)).toBe(true);
      fs.writeFileSync(path.join(registry(), "legacy.json"), JSON.stringify(record));
      acquireOperationLock(child)();
      expect(records()).toEqual(["legacy.json"]);
      expect(fs.existsSync(lockOf(child))).toBe(false);
    });
  });

  it("keeps a child lease while a later parent acquisition in the same context is released", () => {
    const parent = dir("parent"), child = dir("parent/child");
    withOperationContext(() => {
      const release = acquireOperationLock(child);
      const releaseParent = acquireOperationLock(parent);
      expect(records()).toHaveLength(2);
      releaseParent();
      expect(fs.existsSync(lockOf(child))).toBe(true);
      release();
    });
    expect(records()).toEqual([]);
  });

  it("undoes a nested acquisition if registry gate cleanup fails without an errno", () => {
    const parent = dir("work");
    withOperationContext(() => {
      const release = acquireOperationLock(parent);
      vi.spyOn(fs, "unlinkSync").mockImplementationOnce(() => { throw "stuck gate"; });
      expect(() => acquireOperationLock(parent)).toThrow("gate could not be removed (stuck gate)");
      vi.restoreAllMocks();
      fs.unlinkSync(gate());
      release();
      expect(records()).toEqual([]);
      expect(fs.existsSync(lockOf(parent))).toBe(false);
    });
  });

  it("refuses malformed records and mismatched registry filenames", () => {
    const target = dir("one"), other = dir("two");
    const release = acquireOperationLock(target);
    const file = path.join(registry(), records()[0]);
    release();
    fs.writeFileSync(file, "{}");
    expect(() => acquireOperationLock(target)).toThrow("Invalid operation registry record");
    fs.writeFileSync(lockOf(other), "{}");
    fs.writeFileSync(file, JSON.stringify({ owner: "other", target: other, lock: lockOf(other) }));
    expect(() => acquireOperationLock(target)).toThrow("Invalid operation registry record");
    expect(fs.readFileSync(lockOf(other), "utf8")).toBe("{}");
  });

  it("reports an unreadable release and skips a newer owner's record after manual removal", () => {
    const target = dir("target");
    const release = acquireOperationLock(target);
    fs.writeFileSync(lockOf(target), "incomplete");
    expect(() => release()).toThrow();
    fs.unlinkSync(lockOf(target));
    const next = acquireOperationLock(target);
    fs.unlinkSync(lockOf(target));
    const file = path.join(registry(), records()[0]);
    fs.writeFileSync(file, '{"token":"later"}');
    next();
    expect(fs.readFileSync(file, "utf8")).toBe('{"token":"later"}');
  });

  it.each(["ENOENT", "EBUSY"])("distinguishes missing and inaccessible registry records on release (%s)", code => {
    const release = acquireOperationLock(dir("target"));
    const file = path.join(registry(), records()[0]);
    if (code === "ENOENT") {
      fs.unlinkSync(file);
      expect(release).not.toThrow();
    } else {
      failWhen("unlinkSync", target => String(target) === file, code);
      expect(release).toThrow(code);
      expect(fs.existsSync(file)).toBe(true);
    }
  });

  it("keeps the lease while concurrent work in the same context is still running", async () => {
    const mods = dir("mods"); let during = "", lockDuring = false;
    await withOperationContext(async () => {
      const first = withPathOperation(mods, async () => { await sleep(20); });
      const second = withPathOperation(path.join(mods, "sub"), async () => {
        await sleep(120);
        lockDuring = fs.existsSync(lockOf(mods)); during = await foreign(mods);
      });
      await Promise.all([first, second]);
    });
    expect(lockDuring).toBe(true); expect(during).toMatch(/Operation locked/);
    expect(fs.existsSync(lockOf(mods))).toBe(false); expect(await foreign(mods)).toBe("acquired");
  });
  it("releases only when the last holder lets go, in any order, and tolerates repeated release calls", async () => {
    const mods = dir("mods");
    await withOperationContext(async () => {
      const outer = acquireOperationLock(mods), inner = acquireOperationLock(path.join(mods, "config"));
      outer(); outer();
      expect(fs.existsSync(lockOf(mods))).toBe(true); expect(await foreign(mods)).toMatch(/Operation locked/);
      inner(); inner();
      expect(fs.existsSync(lockOf(mods))).toBe(false); expect(records()).toEqual([]);
      const again = acquireOperationLock(mods), nested = acquireOperationLock(mods);
      nested(); nested();
      expect(fs.existsSync(lockOf(mods))).toBe(true);
      again();
      expect(fs.existsSync(lockOf(mods))).toBe(false);
    });
  });
  it("counts nested acquisitions made through a second loaded copy of the coordinator", async () => {
    const otherModule = "../src/operation-coordinator.js?second-copy";
    const copy: typeof import("../src/operation-coordinator.js") = await import(otherModule);
    expect(copy.acquireCoordinatedLock).not.toBe(acquireOperationLock);
    const mods = dir("mods");
    await withOperationContext(async () => {
      const outer = acquireOperationLock(mods), nested = copy.acquireCoordinatedLock(path.join(mods, "config"));
      outer();
      expect(fs.existsSync(lockOf(mods))).toBe(true);
      nested();
      expect(fs.existsSync(lockOf(mods))).toBe(false);
    });
  });

  it("releases quietly after an operator removed the lease and drops only its own registry record", async () => {
    const target = dir("target"), release = acquireOperationLock(target);
    fs.unlinkSync(lockOf(target));
    expect(() => release()).not.toThrow();
    expect(records()).toEqual([]);
    const second = dir("second");
    await expect(withPathOperation(second, async () => { fs.unlinkSync(lockOf(second)); return "body-result"; })).resolves.toBe("body-result");
    const third = dir("third");
    await expect(withPathOperation(third, async () => { fs.unlinkSync(lockOf(third)); throw new Error("original body error"); })).rejects.toThrow("original body error");
  });
  it("still refuses to release a lease another owner took over after an operator release", () => {
    const target = dir("target"), first = acquireOperationLock(target);
    fs.unlinkSync(lockOf(target));
    const second = acquireOperationLock(target);
    expect(() => first()).toThrow(/Lock ownership changed/);
    expect(fs.existsSync(lockOf(target))).toBe(true); expect(records()).toHaveLength(1);
    second();
    expect(fs.existsSync(lockOf(target))).toBe(false); expect(records()).toEqual([]);
  });
});
