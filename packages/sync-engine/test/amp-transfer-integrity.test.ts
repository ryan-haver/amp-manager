import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AmpFileManagerTransport, DeltaSyncEngine, LocalFilesystemTransport, type AmpFileManagerClientLike } from "../src/index.js";

const folder = (Filename: string) => ({ Filename, IsDirectory: true });
const file = (Filename: string, SizeBytes = 0) => ({ Filename, IsDirectory: false, SizeBytes });
const chunk = (data: string) => ({ base64Data: Buffer.from(data).toString("base64"), bytesRead: Buffer.byteLength(data) });

function manager(overrides: Partial<AmpFileManagerClientLike> = {}) {
  const client: AmpFileManagerClientLike = {
    listDirectory: async () => [], readFileChunk: vi.fn(), writeFileChunk: vi.fn(), deleteRemotePath: vi.fn(),
    createDirectory: vi.fn(async () => ({})), ...overrides,
  };
  return new AmpFileManagerTransport({ client, instanceId: "fixture", chunkSizeBytes: 2 });
}

describe("AMP transfer integrity", () => {
  let root: string;
  beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), "amp-transfer-")); });
  afterEach(() => { fs.rmSync(root, { recursive: true, force: true }); });

  it.each(["missing", "corrupt", "longer", "unknown"] as const)("preserves orphans after an acknowledged but %s upload", async issue => {
    fs.writeFileSync(path.join(root, "new.jar"), "new");
    const remove = vi.fn();
    const write = vi.fn();
    const old = file("old.jar", 3);
    const remote = manager({
      listDirectory: async () => {
        if (!write.mock.calls.length || issue === "missing") return [old];
        if (issue === "unknown") throw new Error("verification offline");
        return [old, file("new.jar", issue === "longer" ? 4 : 3)];
      },
      readFileChunk: async (name, offset = 0, length = 2) => chunk((name.endsWith("old.jar") ? "old" : "bad").slice(offset, offset + length)),
      writeFileChunk: write, deleteRemotePath: remove,
    });
    const result = await new DeltaSyncEngine(remote).syncDirectories(root, "mods");
    expect(result.success).toBe(false);
    expect(result.errors.join(" ")).toMatch(/transfer verification/i);
    expect(result.deletedCount).toBe(0);
    expect(remove).not.toHaveBeenCalled();
    expect(write).toHaveBeenCalledTimes(2);
  });

  it("skips excluded links and refuses included links before any reads or changes", async () => {
    const read = vi.fn(), remove = vi.fn(), rename = vi.fn();
    const remote = manager({
      listDirectory: async () => [{ ...file("a.jar", 3), isSymbolicLink: true }],
      readFileChunk: read, deleteRemotePath: remove, renameFile: rename,
    });
    expect((await remote.listFiles("mods", [/^a\.jar$/])).size).toBe(0);
    await expect(remote.listFiles("mods")).rejects.toThrow("Linked entry");
    await expect(remote.deleteFile("mods", "a.jar")).rejects.toThrow("unique remote file");
    await expect(remote.renameEntry("mods", "", "a.jar", "A.jar")).rejects.toThrow("file or a directory");
    for (const op of [read, remove, rename]) expect(op).not.toHaveBeenCalled();
  });

  it("checks every upload component, including newly linked targets and case aliases", async () => {
    const source = path.join(root, "file");
    fs.writeFileSync(source, "bytes");
    fs.mkdirSync(path.join(root, "region"));
    const write = vi.fn(), mkdir = vi.fn();
    const remote = manager({
      listDirectory: async () => [{ ...folder("REGION"), IsLink: true }, { filename: "file", linkTarget: "other" }],
      writeFileChunk: write, createDirectory: mkdir,
    });
    await expect(remote.putFile(source, "mods", "region/file")).rejects.toThrow("Linked remote upload target");
    await expect(remote.putFile(source, "mods", "file")).rejects.toThrow("Linked remote upload target");
    await expect(remote.uploadDirectory(root, "mods")).rejects.toThrow("Linked remote upload target");
    const unnamed = manager({ listDirectory: async () => [{ IsLink: true }], writeFileChunk: write });
    await expect(unnamed.putFile(source, "mods", "file")).rejects.toThrow("Linked remote upload target");
    expect(mkdir).not.toHaveBeenCalled();
    expect(write).not.toHaveBeenCalled();
  });

  it("retains excluded link aliases only for the current synchronization", async () => {
    fs.writeFileSync(path.join(root, "file"), "x");
    const write = vi.fn();
    const list = vi.fn<AmpFileManagerClientLike["listDirectory"]>()
      .mockResolvedValueOnce([{ ...file("FILE"), isSymlink: true }])
      .mockResolvedValueOnce([]).mockResolvedValueOnce([file("file", 1)]);
    const remote = manager({ listDirectory: list, readFileChunk: async () => chunk("x"), writeFileChunk: write });
    const sync = new DeltaSyncEngine(remote);
    const first = await sync.syncDirectories(root, "mods", { excludePatterns: [/^FILE$/] });
    expect(first.success).toBe(false);
    expect(first.errors.join(" ")).toContain("Linked remote upload target");
    expect(write).not.toHaveBeenCalled();
    expect(list).toHaveBeenCalledTimes(1);
    const next = await sync.syncDirectories(root, "mods");
    expect(next.success).toBe(true);
    expect(list).toHaveBeenCalledTimes(3);
    expect(write).toHaveBeenCalledOnce();
  });

  it("allows an unrelated linked sibling without exposing or following it", async () => {
    const source = path.join(root, "file");
    fs.writeFileSync(source, "one");
    const write = vi.fn();
    const remote = manager({ listDirectory: async () => [{ ...folder("other"), isLink: true }], writeFileChunk: write });
    await remote.putFile(source, "mods", "file");
    expect(write).toHaveBeenCalledTimes(2);
  });

  it("verifies a zero-byte replacement exists before deleting an orphan", async () => {
    fs.writeFileSync(path.join(root, "new.jar"), "");
    const remove = vi.fn();
    const remote = manager({ listDirectory: async () => [file("old.jar")], deleteRemotePath: remove });
    const result = await new DeltaSyncEngine(remote).syncDirectories(root, "mods");
    expect(result.success).toBe(false);
    expect(remove).not.toHaveBeenCalled();
  });

  it("detects a same-size update that kept stale bytes even without orphan deletion", async () => {
    fs.writeFileSync(path.join(root, "mod.jar"), "new");
    const remote = manager({
      listDirectory: async () => [file("mod.jar", 3)],
      readFileChunk: async (_name, offset = 0, length = 2) => chunk("old".slice(offset, offset + length)),
    });
    const result = await new DeltaSyncEngine(remote).syncDirectories(root, "mods", { deleteOrphans: false });
    expect(result.success).toBe(false);
    expect(result.errors.join(" ")).toMatch(/mod\.jar/);
  });

  it("does not touch the older spelling if a case-only upload had no effect", async () => {
    fs.writeFileSync(path.join(root, "mod.jar"), "new");
    const rename = vi.fn();
    const remote = manager({
      listDirectory: async () => [file("Mod.jar", 3)],
      readFileChunk: async (_name, offset = 0, length = 2) => chunk("old".slice(offset, offset + length)),
      renameFile: rename,
    });
    const result = await new DeltaSyncEngine(remote).syncDirectories(root, "mods");
    expect(result.success).toBe(false);
    expect(rename).not.toHaveBeenCalled();
  });

  it("does not count a trash acknowledgement as a deletion if the orphan remains", async () => {
    const remove = vi.fn();
    const remote = manager({ listDirectory: async () => [file("old.jar")], deleteRemotePath: remove });
    const result = await new DeltaSyncEngine(remote).syncDirectories(root, "mods");
    expect(result.success).toBe(false);
    expect(result.deletedCount).toBe(0);
    expect(remove).toHaveBeenCalledTimes(1);
  });

  it("never trashes a file that has become a directory since planning", async () => {
    let calls = 0;
    const remove = vi.fn();
    const remote = manager({
      listDirectory: async () => ++calls === 1 ? [file("old.jar")] : [folder("old.jar")],
      deleteRemotePath: remove,
    });
    const result = await new DeltaSyncEngine(remote).syncDirectories(root, "mods");
    expect(result.success).toBe(false);
    expect(remove).not.toHaveBeenCalled();
  });

  it("also preserves an edited orphan when the game directory is mounted locally", async () => {
    const source = path.join(root, "staging"), target = path.join(root, "mounted");
    fs.mkdirSync(source);
    fs.mkdirSync(target);
    fs.writeFileSync(path.join(source, "new.jar"), "new");
    const orphan = path.join(target, "other.jar");
    fs.writeFileSync(orphan, "v1");
    const mounted = new LocalFilesystemTransport();
    const write = mounted.putFile.bind(mounted);
    vi.spyOn(mounted, "putFile").mockImplementation(async (...args) => {
      await write(...args);
      fs.writeFileSync(orphan, "v2");
    });
    const result = await new DeltaSyncEngine(mounted).syncDirectories(source, target);
    expect(result).toMatchObject({ success: false, uploadedCount: 1, deletedCount: 0 });
    expect(result.errors.join(" ")).toMatch(/changed since planning/i);
    expect(fs.readFileSync(orphan, "utf8")).toBe("v2");
  });

  it.each(["same length", "different length", "unknown size"])("keeps an orphan that changed after planning (%s)", async mode => {
    let listings = 0;
    const remove = vi.fn();
    const remote = manager({
      listDirectory: async () => {
        if (++listings === 1 || mode === "same length") return [file("other.jar", 2)];
        return mode === "unknown size" ? [{ Filename: "other.jar", IsDirectory: false }] : [file("other.jar", 3)];
      },
      readFileChunk: async () => chunk(listings === 1 ? "v1" : "v2"), deleteRemotePath: remove,
    });
    const result = await new DeltaSyncEngine(remote).syncDirectories(root, "mods");
    expect(result.success).toBe(false);
    expect(result.deletedCount).toBe(0);
    expect(result.errors.join(" ")).toMatch(/changed since planning/i);
    expect(remove).not.toHaveBeenCalled();
  });

  it("checks the original bytes again before deleting an old spelling on a case-sensitive manager", async () => {
    fs.writeFileSync(path.join(root, "mod.jar"), "ok");
    let written = false;
    const remove = vi.fn();
    const remote = manager({
      listDirectory: async () => [file("Mod.jar", 2), ...(written ? [file("mod.jar", 2)] : [])],
      readFileChunk: async name => chunk(name === "mods/mod.jar" ? "ok" : written ? "v2" : "v1"),
      writeFileChunk: async () => { written = true; }, deleteRemotePath: remove,
    });
    const result = await new DeltaSyncEngine(remote).syncDirectories(root, "mods");
    expect(result).toMatchObject({ success: false, uploadedCount: 1, deletedCount: 0 });
    expect(result.errors.join(" ")).toMatch(/changed since planning/i);
    expect(remove).not.toHaveBeenCalled();
  });

  it.each([
    ["different case", "mod.jar", "Mod.jar"],
    ["equivalent Unicode", "caf\u00e9.jar", "cafe\u0301.jar"],
    ["directory names", "Mods/a.jar", "mods/b.jar"],
    ["a file and a directory", "Config", "config/game.ini"],
  ])("rejects ambiguous source names before any AMP write (%s)", async (_mode, first, second) => {
    const write = vi.fn(), remove = vi.fn(), create = vi.fn();
    const remote = manager({ writeFileChunk: write, deleteRemotePath: remove, createDirectory: create });
    const engine = new DeltaSyncEngine(remote);
    // A Linux source can contain both names even when this test runs on Windows.
    const entries = [first, second, "other.jar"].map(relativePath => ({ relativePath, sizeBytes: 0, sha256: "same" }));
    vi.spyOn(engine, "scanLocalDirectory").mockResolvedValue(new Map(entries.map(row => [row.relativePath, row])));
    vi.spyOn(remote, "listFiles").mockResolvedValue(new Map([[first, entries[0]]]));
    for (const dryRun of [true, false]) {
      await expect(engine.syncDirectories(root, "mods", { dryRun })).rejects.toThrow(/ambiguous source/i);
    }
    expect(write).not.toHaveBeenCalled();
    expect(remove).not.toHaveBeenCalled();
    expect(create).not.toHaveBeenCalled();
  });

  it("accepts both spellings when the manager already lists them as distinct entries", async () => {
    const remote = manager({ listDirectory: async () => [file("Mod.jar"), file("mod.jar")] });
    const engine = new DeltaSyncEngine(remote);
    const matching = await remote.listFiles("mods");
    vi.spyOn(engine, "scanLocalDirectory").mockResolvedValue(matching);
    const result = await engine.syncDirectories(root, "mods");
    expect(result).toMatchObject({ success: true, plan: { unchangedCount: 2 } });
  });

  it("reads back only changed files and uses one fresh listing for multiple uploads", async () => {
    for (const name of ["same", "a", "b"]) fs.writeFileSync(path.join(root, name), "x");
    const files = new Set(["same"]);
    const list = vi.fn(async () => [...files].map(name => file(name, 1)));
    const read = vi.fn(async () => chunk("x"));
    const remote = manager({
      listDirectory: list, readFileChunk: read,
      writeFileChunk: async name => files.add(path.posix.basename(name)),
    });
    const result = await new DeltaSyncEngine(remote).syncDirectories(root, "mods");
    expect(result.success).toBe(true);
    expect(list).toHaveBeenCalledTimes(2);
    expect(read).toHaveBeenCalledTimes(3);
    expect(result.uploadedCount).toBe(2);
  });

  it("rejects a successful create that never made the empty folder", async () => {
    fs.mkdirSync(path.join(root, "empty"));
    await expect(manager().uploadDirectory(root, "stage")).rejects.toThrow(/verification failed/i);
  });

  it("rejects a different empty folder even if the count matches", async () => {
    fs.mkdirSync(path.join(root, "empty"));
    const remote = manager({ listDirectory: async name => name === "stage" ? [folder("other")] : [] });
    await expect(remote.uploadDirectory(root, "stage")).rejects.toThrow(/verification failed/i);
  });

  it("checks parents before creation and verifies each directory once, ignoring excluded children", async () => {
    fs.mkdirSync(path.join(root, "keep", "empty"), { recursive: true });
    const listDirectory = vi.fn(async (name: string) => {
      if (name === "stage") return [folder("keep"), folder("CONFLICTS")];
      return name === "stage/keep" ? [folder("empty"), file("skip.tmp", 4)] : [];
    });
    await manager({ listDirectory }).uploadDirectory(root, "stage", [/^CONFLICTS$/, /\.tmp$/]);
    expect(listDirectory.mock.calls.map(([name]) => name)).toEqual([
      "stage", "stage/keep", // Check create destinations.
      "stage", "stage/keep", "stage/keep/empty", // Independently verify the result.
    ]);
  });

  it.each([
    ["duplicate folders", [folder("child"), folder("child")]],
    ["file and folder collision", [file("child"), folder("child")]],
    ["no known type", [{ Filename: "child", SizeBytes: 0 }]],
    ["unknown size", [{ Filename: "child", IsDirectory: false }]],
    ["non-child", [folder("child/")]],
  ] as const)("rejects a listing with %s", async (_reason, entries) => {
    const remote = manager({ listDirectory: async name => name === "world" ? [...entries] : [] });
    await expect(remote.listFiles("world")).rejects.toThrow(/remote/i);
  });

  it.each([
    ["file added", [folder("empty"), file("level.dat", 2), file("other")]],
    ["file removed", [folder("empty")]],
    ["resized", [folder("empty"), file("level.dat", 3)]],
    ["folder removed", [file("level.dat", 2)]],
    ["new empty folder", [folder("empty"), file("level.dat", 2), folder("new")]],
    ["folder replaced by file", [file("empty"), file("level.dat", 2)]],
  ] as const)("does not certify a changing snapshot (%s)", async (_change, after) => {
    let roots = 0;
    const remote = manager({
      listDirectory: async name => name !== "world" ? [] : ++roots === 1 ? [folder("empty"), file("level.dat", 2)] : [...after],
      readFileChunk: async () => chunk("ok"),
    });
    await expect(remote.downloadDirectory("world", root)).rejects.toThrow(/changed during download/i);
  });

  it("accepts listing reordering, short valid chunks and real empty folders", async () => {
    let roots = 0;
    const entries = [folder("empty"), file("level.dat", 3), file("zero")];
    const remote = manager({
      listDirectory: async name => name !== "world" ? [] : ++roots === 1 ? entries : [...entries].reverse(),
      readFileChunk: async (_name, offset = 0) => ({ ...chunk("abc"[offset]), totalBytes: 3 }),
    });
    await remote.downloadDirectory("world", root);
    expect(roots).toBe(2);
    expect(fs.readFileSync(path.join(root, "level.dat"), "utf8")).toBe("abc");
    expect(fs.statSync(path.join(root, "zero")).size).toBe(0);
    expect(fs.readdirSync(path.join(root, "empty"))).toEqual([]);
  });

  it.each([
    ["malformed base64", { ...chunk("ok"), base64Data: "b2s=!" }],
    ["trailing data", { ...chunk("ok"), base64Data: "b2s=YmFk" }],
    ["different total", { ...chunk("ok"), totalBytes: 5 }],
    ["fractional total", { ...chunk("ok"), totalBytes: 2.5 }],
    ["truncated", chunk("")],
    ["wrong count", { ...chunk("ok"), bytesRead: 1 }],
    ["oversized", chunk("bad")],
  ] as const)("rejects a chunk with %s", async (_change, response) => {
    const remote = manager({ listDirectory: async () => [file("level.dat", 2)], readFileChunk: async () => response });
    await expect(remote.listFiles("world")).rejects.toThrow(/remote chunk/i);
  });
});
