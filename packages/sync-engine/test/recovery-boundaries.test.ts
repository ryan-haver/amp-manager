import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  assertDiskCapacity, pinRecovery, pruneRecoveryArtifacts, recoveryIsPinned, registerRecoveryArtifact,
  releaseRecoveryAction, syncRecoveryPins, unregisterRecoveryArtifact,
} from "../src/recovery-storage.js";
import { acquireOperationLock, canonicalLocalPath } from "../src/safety.js";

let root: string, scope: string, state: string, pins: string, artifacts: string;
const execute = { olderThanDays: 0, execute: true };
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "recovery-check-"));
  scope = path.join(root, "scope");
  state = path.join(root, "state");
  pins = path.join(state, "recovery-pins");
  artifacts = path.join(state, "recovery-artifacts");
  vi.stubEnv("AMP_STATE_DIR", state);
  for (const folder of [scope, pins, artifacts]) fs.mkdirSync(folder, { recursive: true });
});
afterEach(() => {
  vi.restoreAllMocks();
  syncBuiltinESMExports();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  fs.rmSync(root, { recursive: true, force: true });
});

function recordIn(directory: string) {
  const names = fs.readdirSync(directory).filter(name => name.endsWith(".json"));
  expect(names).toHaveLength(1);
  return path.join(directory, names[0]);
}
function artifact() {
  const target = path.join(scope, "test.previous-1");
  fs.writeFileSync(target, "saved");
  registerRecoveryArtifact(target, "previous", "owner");
  return { target, file: recordIn(artifacts) };
}
function preventUnlink(file: string) {
  const unlink = fs.unlinkSync;
  vi.spyOn(fs, "unlinkSync").mockImplementation(target => {
    if (String(target) === file) throw new Error("record busy");
    unlink(target);
  });
}
function duringInventory(fn: () => void) {
  const lstat = fs.promises.lstat;
  vi.spyOn(fs.promises, "lstat").mockImplementationOnce((async (target: fs.PathLike) => {
    const initial = await lstat(target);
    fn();
    return initial;
  }) as never);
}

describe("pin consistency", () => {
  it.each([{ paths: "bad" }, { paths: [null] }, { paths: [], released: "false" }])(
    "keeps artifacts protected with an invalid pin (%#)", async pin => {
      const { target } = artifact();
      fs.writeFileSync(path.join(pins, "broken.json"), JSON.stringify(pin));
      expect(() => recoveryIsPinned(target)).toThrow("Invalid recovery pin");
      const report = await pruneRecoveryArtifacts(scope, execute);
      expect(report.artifacts[0].skipped).toContain("Invalid recovery pin");
      expect(fs.existsSync(target)).toBe(true);
    });

  it("does not release a completed record without a journal identity", () => {
    const file = path.join(pins, "orphan.json");
    fs.writeFileSync(file, JSON.stringify({ paths: [], actionId: "id", status: "success" }));
    expect(() => releaseRecoveryAction("id")).toThrow("names no journal");
    expect(JSON.parse(fs.readFileSync(file, "utf8")).released).toBeUndefined();
  });

  it("bounds traversal, adopts ownerless pins and forgets records removed between scans", () => {
    let values: unknown = "deep";
    for (let i = 0; i < 36; i++) values = { inner: values };
    expect(() => pinRecovery("test", "deep", "pending", values)).toThrow("nesting limit");
    const legacy = path.join(pins, "legacy.json");
    const row = { namespace: "test", actionId: "id", owner: "", status: "pending", paths: [] };
    fs.writeFileSync(legacy, JSON.stringify(row));
    syncRecoveryPins("test", [{ ...row, values: {} }]);
    const file = recordIn(pins);
    expect(file).not.toBe(legacy);
    expect(JSON.parse(fs.readFileSync(file, "utf8")).owner).toBe("");
    fs.unlinkSync(file);
    syncRecoveryPins("test", [{ actionId: "id", status: "pending", values: {} }]);
    expect(JSON.parse(fs.readFileSync(file, "utf8")).owner).toBeTruthy();
    preventUnlink(file);
    expect(() => syncRecoveryPins("test", [], ["id"])).toThrow("record busy");
  });

  it("preserves read errors and checks the requested pin even beyond the inventory bound", () => {
    pinRecovery("test", "id", "pending", {});
    const file = recordIn(pins);
    const read = fs.readFileSync.bind(fs) as (...args: unknown[]) => unknown;
    let failure: unknown = "pin read interrupted";
    vi.spyOn(fs, "readFileSync").mockImplementation(((target: unknown, ...rest: unknown[]) => {
      if (target === file && failure) throw failure;
      return read(target, ...rest);
    }) as never);
    expect(() => pinRecovery("test", "id", "pending", {})).toThrow("pin read interrupted");
    const list = fs.readdirSync.bind(fs) as (...args: unknown[]) => unknown;
    vi.spyOn(fs, "readdirSync").mockImplementation(((target: unknown, ...rest: unknown[]) =>
      target === pins ? Array(100001).fill("stub.json") : list(target, ...rest)) as never);
    failure = new Error("read interrupted beyond inventory");
    expect(() => pinRecovery("test", "id", "pending", {})).toThrow("read interrupted beyond inventory");
    failure = undefined;
    pinRecovery("test", "id", "success", {});
    expect(JSON.parse(fs.readFileSync(file, "utf8")).released).toBe(true);
  });

  it("keeps the original path for a journal on an unavailable volume", () => {
    const unavailable = path.join(scope, "offline", "world");
    const hidden = new Set<string>();
    for (let current = unavailable; !hidden.has(current); current = path.dirname(current)) hidden.add(current);
    const exists = fs.existsSync;
    vi.spyOn(fs, "existsSync").mockImplementation(file => !hidden.has(String(file)) && exists(file));
    syncBuiltinESMExports();
    expect(() => canonicalLocalPath(unavailable)).toThrow("No accessible filesystem ancestor");
    pinRecovery("test", "id", "pending", { backupPath: unavailable });
    const stored = JSON.parse(fs.readFileSync(recordIn(pins), "utf8"));
    expect(stored.paths).toEqual([process.platform === "win32" ? unavailable.toLowerCase() : unavailable]);
  });

  it("retains the journal identity when path resolution is unavailable", () => {
    const pathInJournal = path.join(scope, "Artifact");
    fs.writeFileSync(pathInJournal, "data");
    const real = fs.realpathSync.native;
    vi.spyOn(fs.realpathSync, "native").mockImplementation(((target: fs.PathLike) => {
      if (String(target) === pathInJournal) throw new Error("unavailable");
      return real(target);
    }) as never);
    pinRecovery("test", "id", "pending", { backupPath: pathInJournal });
    const saved = JSON.parse(fs.readFileSync(recordIn(pins), "utf8"));
    expect(saved.paths).toEqual([process.platform === "win32" ? pathInJournal.toLowerCase() : pathInJournal]);
  });
});

describe("cleanup eligibility and rechecks", () => {
  it("rejects invalid storage and retention estimates and respects the default retention window", async () => {
    const { target } = artifact();
    expect(() => assertDiskCapacity(target, -1)).toThrow("Invalid storage");
    expect(() => assertDiskCapacity(target, 1, -1)).toThrow("Invalid storage");
    await expect(pruneRecoveryArtifacts(scope, { olderThanDays: -1 })).rejects.toThrow("nonnegative");
    expect((await pruneRecoveryArtifacts(scope)).artifacts).toEqual([]);
    expect(() => unregisterRecoveryArtifact(path.parse(root).root)).not.toThrow();
    vi.spyOn(fs, "existsSync").mockReturnValue(false);
    expect(() => assertDiskCapacity(target, 1)).toThrow("Storage parent");
  });

  it.each([{ createdAt: "invalid" }, { owner: "" }, { createdAt: null }])(
    "keeps a registration with invalid retention metadata (%#)", async patch => {
      const { target, file } = artifact();
      fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, "utf8")), ...patch }));
      const report = await pruneRecoveryArtifacts(scope, execute);
      expect(report.rejectedRecords).toMatchObject([{ file: expect.any(String), error: expect.stringMatching(/owner or creation date/) }]);
      expect(fs.readFileSync(target, "utf8")).toBe("saved");
    });

  it("leaves registrations for other scopes untouched", async () => {
    const other = path.join(root, "other");
    fs.writeFileSync(other, "retained");
    registerRecoveryArtifact(other, "previous");
    expect(await pruneRecoveryArtifacts(scope, execute)).toMatchObject({ artifacts: [], rejectedRecords: [] });
    expect(fs.readFileSync(other, "utf8")).toBe("retained");
    expect(fs.existsSync(recordIn(artifacts))).toBe(true);
  });

  it("handles missing paths and rechecks the canonical scope after resolution", async () => {
    const { target } = artifact();
    fs.writeFileSync(path.join(artifacts, "bad.json"), "{}");
    const canonical = canonicalLocalPath(target);
    const real = fs.realpathSync.native;
    const outside = path.join(root, "other");
    vi.spyOn(fs.realpathSync, "native").mockImplementation(((value: fs.PathLike) => {
      if (String(value) === canonical) return outside;
      return real(value);
    }) as never);
    const report = await pruneRecoveryArtifacts(scope, execute);
    expect(report.rejectedRecords).toHaveLength(1);
    expect(report.rejectedRecords[0].error).toContain("missing artifact path");
    expect(report.artifacts).toEqual([]);
    expect(fs.existsSync(target)).toBe(true);
  });

  it("reports an inaccessible canonical path and a non-regular file without removing either", async () => {
    const { target } = artifact();
    const canonical = canonicalLocalPath(target);
    const real = fs.realpathSync.native;
    vi.spyOn(fs.realpathSync, "native").mockImplementation(((value: fs.PathLike) => {
      if (String(value) === canonical) throw "path unavailable";
      return real(value);
    }) as never);
    expect((await pruneRecoveryArtifacts(scope, execute)).rejectedRecords[0].error).toBe("path unavailable");
    vi.restoreAllMocks();
    vi.spyOn(fs.promises, "lstat").mockResolvedValueOnce({
      isSymbolicLink: () => false, isFile: () => false, isDirectory: () => false,
    } as never);
    expect((await pruneRecoveryArtifacts(scope, execute)).artifacts[0].skipped).toContain("Unsupported");
    expect(fs.existsSync(target)).toBe(true);
  });

  it.each(["pin", "owner", "file"])("preserves a copy after a %s change during inventory", async change => {
    const { target } = artifact();
    duringInventory(() => {
      if (change === "owner") registerRecoveryArtifact(target, "snapshot", "next");
      if (change === "file") fs.appendFileSync(target, " new content");
      if (change === "pin") pinRecovery("test", "id", "pending", { backupPath: target });
    });
    const report = await pruneRecoveryArtifacts(scope, execute);
    expect(report.artifacts[0].skipped).toMatch(change === "pin" ? /became pinned/ : /changed during/);
    expect(report.plannedBytes).toBe(0);
    expect(fs.existsSync(target)).toBe(true);
  });

  it("reports a competing operation as skipped and preserves its artifact", async () => {
    const { target } = artifact();
    const release = acquireOperationLock(target);
    try {
      const result = await pruneRecoveryArtifacts(scope, execute);
      expect(result.artifacts[0]).toMatchObject({ removed: false, skipped: expect.stringMatching(/locked/) });
      expect(result.plannedBytes).toBe(0);
      expect(fs.readFileSync(target, "utf8")).toBe("saved");
    } finally { release(); }
  });

  it("reports stale records the filesystem could not remove", async () => {
    const { target, file } = artifact();
    preventUnlink(file);
    expect(() => unregisterRecoveryArtifact(target)).toThrow("record busy");
    fs.unlinkSync(target);
    const result = await pruneRecoveryArtifacts(scope, execute);
    expect(result.staleRecords).toBe(1);
    expect(result.rejectedRecords[0].error).toBe("record busy");
  });

  it.each(["registration", "release", "both"])("distinguishes a removed file from a cleanup failure (%s)", async fault => {
    const { target, file } = artifact();
    preventUnlink(fault === "registration" ? file : canonicalLocalPath(target) + ".amp-operation.lock");
    if (fault === "both") vi.spyOn(fs.promises, "rm").mockRejectedValueOnce(new Error("removal blocked"));
    const { artifacts: [item] } = await pruneRecoveryArtifacts(scope, execute);
    expect(item.error).toBe(fault === "both" ? "removal blocked" : "record busy");
    expect(item.removed).toBe(fault !== "both");
    expect(fs.existsSync(target)).toBe(fault === "both");
  });
});
