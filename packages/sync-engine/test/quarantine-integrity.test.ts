import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { syncBuiltinESMExports } from "node:module";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ModOrPluginMetadata } from "@amp-manager/types";
import {
  createDuplicateLookup, quarantineEntries, rollbackQuarantineSession,
  QUARANTINE_MANIFEST_FILENAME, type QuarantineOptions,
} from "../src/quarantine.js";
import { hashQuarantineEntry, restoreQuarantineJournal, type QuarantineMove } from "../src/quarantine-recovery.js";
import { acquireOperationLock } from "../src/safety.js";

let root: string, mods: string, base: string, session: string, journal: string, first: string, second: string;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "amp-copy-check-"));
  vi.stubEnv("AMP_STATE_DIR", path.join(root, "state"));
  mods = path.join(root, "mods");
  fs.mkdirSync(mods);
  base = path.join(root, "held");
  session = path.join(base, "check");
  journal = path.join(session, QUARANTINE_MANIFEST_FILENAME);
  first = path.join(mods, "one");
  second = path.join(mods, "two");
  fs.writeFileSync(first, "original");
  fs.writeFileSync(second, "second");
});
afterEach(() => {
  vi.restoreAllMocks();
  syncBuiltinESMExports();
  vi.unstubAllEnvs();
  fs.rmSync(root, { recursive: true, force: true });
});

function opts(changes: Partial<QuarantineOptions> = {}): QuarantineOptions {
  return {
    sessionId: "check", modsDir: mods, quarantineDir: base,
    gameFamily: "steam-ue", policy: "quarantine_all_conflicting", ...changes,
  };
}
const request = (from: string) => ({ from, reason: "conflict" });
const moveFirst = () => quarantineEntries([request(first)], opts());
const rollback = () => rollbackQuarantineSession("check", { modsDir: mods, quarantineDir: base });
const metadata = (filePath: string, version = "1"): ModOrPluginMetadata => ({
  id: "example", name: "example", fileName: path.basename(filePath), filePath, version, sizeBytes: 1,
  loader: "generic", environment: "both", dependencies: [], sha256: "a".repeat(64),
});

describe("fresh quarantine plans", () => {
  it("requires complete, distinct versioned copies still on disk", () => {
    const pair = [first, second];
    const mods = pair.map(file => metadata(file));
    const lookup = createDuplicateLookup(mods);
    expect(lookup(pair)).toEqual(mods);
    expect(lookup([first])).toEqual([]);
    expect(lookup([first, first])).toEqual([]);
    expect(createDuplicateLookup([mods[0]])(pair)).toEqual([]);
    expect(createDuplicateLookup([mods[0], metadata(second, "  ")])(pair)).toEqual([]);
    fs.unlinkSync(second);
    expect(lookup(pair)).toEqual([]);
  });

  it("rejects invalid session inputs before writes", async () => {
    for (const options of [
      { modsDir: " " }, { quarantineDir: "" }, { sessionId: "key/child" }, { sessionId: 12 as never },
      { modsDir: session }, { sessionId: "mods", quarantineDir: root },
    ]) {
      await expect(quarantineEntries([request(first)], opts(options))).rejects.toThrow();
    }
    await expect(quarantineEntries(null as never, opts())).rejects.toThrow("list of entries");
    expect(fs.existsSync(base)).toBe(false);
  });

  it("protects the manifest name including descendants", async () => {
    const reserved = path.join(mods, QUARANTINE_MANIFEST_FILENAME);
    fs.mkdirSync(reserved);
    const file = path.join(reserved, "item");
    fs.writeFileSync(file, "x");
    for (const from of [reserved, file]) {
      await expect(quarantineEntries([request(from)], opts())).rejects.toThrow("reserved");
    }
    expect(fs.existsSync(journal)).toBe(false);
  });

  it("refuses special files and unbounded directory walks", async () => {
    const lstat = fs.lstatSync;
    vi.spyOn(fs, "lstatSync").mockImplementation(((file: string, options?: fs.StatSyncOptions) => file === first
      ? { isFile: () => false, isDirectory: () => false, isSymbolicLink: () => false } : lstat(file, options)) as never);
    syncBuiltinESMExports();
    await expect(moveFirst()).rejects.toThrow("neither a file nor a directory");
    vi.spyOn(fs.promises, "lstat").mockResolvedValueOnce({
      isFile: () => false, isSymbolicLink: () => false, isDirectory: () => false,
    } as never);
    await expect(hashQuarantineEntry(first)).rejects.toThrow("Unsupported quarantine entry type");
    vi.spyOn(fs.promises, "lstat").mockResolvedValue({
      isFile: () => false, isSymbolicLink: () => false, isDirectory: () => true,
    } as never);
    vi.spyOn(fs.promises, "readdir").mockResolvedValue(["sub"] as never);
    await expect(hashQuarantineEntry(mods)).rejects.toThrow("entry limit");
  });

  it.each(["outside", "duplicate"])("rejects changed real paths that point %s", async scenario => {
    const native = fs.realpathSync.native;
    let calls = 0;
    vi.spyOn(fs.realpathSync, "native").mockImplementation(((target: string) => {
      if (target === second && ++calls === 2) return native(scenario === "outside" ? root : first);
      return native(target);
    }) as never);
    await expect(quarantineEntries([first, second].map(request), opts())).rejects.toThrow(
      scenario === "outside" ? "strictly inside" : "same destination",
    );
    expect(fs.existsSync(session)).toBe(false);
  });
});

describe("failed quarantine moves", () => {
  it("preserves the source if exclusive session creation fails", async () => {
    vi.spyOn(fs.promises, "mkdir").mockRejectedValueOnce("read-only");
    await expect(moveFirst()).rejects.toThrow("read-only");
    expect(fs.existsSync(first)).toBe(true);
  });

  it.each(["before", "after"])("reports the exact moves when the journal cannot be saved %s moving", async phase => {
    const rename = fs.renameSync;
    let count = 0;
    vi.spyOn(fs, "renameSync").mockImplementation((src, dest) => {
      if (dest === journal && ++count === (phase === "before" ? 1 : 2)) throw new Error("unwritable");
      return rename(src, dest);
    });
    syncBuiltinESMExports();
    if (phase === "before") {
      vi.spyOn(fs.promises, "rmdir").mockRejectedValueOnce(new Error("busy"));
      await expect(moveFirst()).rejects.toMatchObject({ phase: "validation", movedFiles: [] });
      expect(fs.existsSync(first)).toBe(true);
    } else {
      await expect(moveFirst()).rejects.toMatchObject({
        phase: "move", movedFiles: [{ from: first }], pendingFiles: [], manifestPath: journal,
      });
      expect(JSON.parse(fs.readFileSync(journal, "utf8")).status).toBe("planned");
      expect((await rollback()).restoredCount).toBe(1);
      expect(fs.readFileSync(first, "utf8")).toBe("original");
    }
  });

  it.each(["edited", "gone", "destination"])("rechecks entries just before moving when %s", async change => {
    const mkdir = fs.promises.mkdir;
    const dest = path.join(session, "one");
    vi.spyOn(fs.promises, "mkdir").mockImplementation((async (file: string, options: { recursive: true }) => {
      const result = await mkdir(file, options);
      if (file === session && fs.existsSync(journal)) {
        if (change === "destination") fs.writeFileSync(dest, "external");
        else if (change === "gone") fs.unlinkSync(first);
        else fs.writeFileSync(first, "edited");
      }
      return result;
    }) as never);
    await expect(moveFirst()).rejects.toThrow(/changed after planning|destination already exists/);
    expect((await rollback()).restoredCount).toBe(0);
    if (change === "destination") expect(fs.readFileSync(dest, "utf8")).toBe("external");
    if (change === "edited") expect(fs.readFileSync(first, "utf8")).toBe("edited");
  });

  it.each(["source", "copy", "collision"])("keeps both paths if a cross-device copy encounters a changed %s", async change => {
    vi.spyOn(fs.promises, "rename").mockRejectedValue(Object.assign(new Error("cross-volume"), { code: "EXDEV" }));
    const dest = path.join(session, "one");
    vi.spyOn(fs.promises, "cp").mockImplementation(async () => {
      fs.writeFileSync(dest, change === "source" ? "original" : "external");
      if (change === "source") fs.writeFileSync(first, "edited");
      if (change === "collision") throw new Error("collision");
    });
    await expect(moveFirst()).rejects.toThrow(/changed during|checksum|collision/);
    expect(fs.readFileSync(first, "utf8")).toBe(change === "source" ? "edited" : "original");
    expect(fs.readFileSync(dest, "utf8")).toBe(change === "source" ? "original" : "external");
    expect(JSON.parse(fs.readFileSync(journal, "utf8"))).toMatchObject({ status: "failed", completedMoves: 0 });
  });
});

describe("journal checks and rollback retries", () => {
  it("requires a readable journal matching the requested session and roots", async () => {
    const item = await moveFirst();
    const original = JSON.parse(fs.readFileSync(journal, "utf8"));
    fs.writeFileSync(journal, "bad");
    await expect(rollback()).rejects.toThrow("unreadable");
    for (const [changes, message] of [
      [{ sessionId: 4 }, "malformed"],
      [{ status: "broken" }, "Unknown quarantine journal status"],
      [{ sessionId: "other" }, "No matching"],
      [{ modsDir: root }, "roots do not match"],
      [{ quarantineDir: base }, "roots do not match"],
      [{ status: "failed", completedMoves: 2 }, "malformed"],
    ] as const) {
      fs.writeFileSync(journal, JSON.stringify({ ...original, ...changes }));
      await expect(rollback()).rejects.toThrow(message);
    }
    expect(fs.existsSync(first)).toBe(false);
    expect(fs.readFileSync(item.movedFiles[0].to, "utf8")).toBe("original");
  });

  it("refuses empty, incomplete and overlapping records before changing anything", async () => {
    const item = await moveFirst();
    const entry = item.movedFiles[0];
    const invalid: [QuarantineMove[], string][] = [
      [[], "explicit move journal"], [[{ from: first, to: entry.to }], "capture checksums"],
      [[{ ...entry, from: root }], "outside"],
      [[entry, entry], "Duplicate"],
      [[entry, { ...entry, from: path.join(first, "a"), to: path.join(session, "other") }], "Overlapping quarantine destinations"],
      [[{ ...entry, to: path.join(session, "tree") }, { ...entry, from: second, to: path.join(session, "tree", "a") }], "Overlapping quarantine sources"],
    ];
    for (const [moves, message] of invalid) {
      await expect(restoreQuarantineJournal(mods, session, moves)).rejects.toThrow(message);
    }
    await expect(restoreQuarantineJournal(session, session, [entry])).rejects.toThrow("roots");
    expect(fs.existsSync(first)).toBe(false);
  });

  it.each(["missing", "corrupt", "collision"])("leaves every target intact when the last source is %s", async change => {
    const item = await quarantineEntries([first, second].map(request), opts());
    const last = item.movedFiles[1];
    if (change === "missing") fs.unlinkSync(last.to);
    if (change === "corrupt") fs.writeFileSync(last.to, "corrupt");
    if (change === "collision") fs.writeFileSync(second, "new");
    await expect(rollback()).rejects.toThrow(/Missing|changed|collision/);
    expect(fs.existsSync(first)).toBe(false);
    acquireOperationLock(mods)();
    acquireOperationLock(session)();
  });

  it.each(["interrupted", "corrupt", "collision"])("permits a fresh retry after a staged copy is %s", async change => {
    const item = await moveFirst();
    const cp = vi.spyOn(fs.promises, "cp").mockImplementationOnce(async (_src, dest) => {
      fs.writeFileSync(dest, change === "collision" ? "original" : "partial");
      if (change === "interrupted") throw new Error("out of space");
      if (change === "collision") fs.writeFileSync(first, "new");
    });
    await expect(rollback()).rejects.toThrow(/out of space|checksum|collision/);
    cp.mockRestore();
    if (change === "collision") {
      expect(fs.readFileSync(first, "utf8")).toBe("new");
      fs.unlinkSync(first);
    }
    expect(fs.readdirSync(mods)).toEqual(["two"]);
    expect(fs.readFileSync(item.movedFiles[0].to, "utf8")).toBe("original");
    expect((await rollback()).restoredCount).toBe(1);
    expect(fs.readFileSync(first, "utf8")).toBe("original");
  });

  it("detects a restored destination changing while an earlier entry is copied", async () => {
    await quarantineEntries([first, second].map(request), opts());
    fs.writeFileSync(second, "second");
    const cp = fs.promises.cp;
    vi.spyOn(fs.promises, "cp").mockImplementationOnce(async (...args) => {
      await cp(...args);
      fs.writeFileSync(second, "new");
    });
    await expect(rollback()).rejects.toThrow("changed during restore");
    expect(fs.readFileSync(second, "utf8")).toBe("new");
  });
});
