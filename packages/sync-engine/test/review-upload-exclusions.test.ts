import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AmpFileManagerTransport, DeltaSyncEngine, LocalFilesystemTransport, type RemoteSyncTransport } from "../src/index.js";

/** In-memory AMP FileManager: only the list/read/write/delete calls plus createDirectory. */
function remoteFiles() {
  const directories = new Set<string>(["staged"]); const files = new Map<string, Buffer>();
  const childOf = (directory: string, entry: string) => entry.startsWith(`${directory}/`) && !entry.slice(directory.length + 1).includes("/");
  const client = {
    listDirectory: async (directory: string) => [
      ...[...directories].filter(entry => childOf(directory, entry)).map(entry => ({ Filename: entry.slice(directory.length + 1), IsDirectory: true, SizeBytes: 0 })),
      ...[...files].filter(([entry]) => childOf(directory, entry)).map(([entry, data]) => ({ Filename: entry.slice(directory.length + 1), IsDirectory: false, SizeBytes: data.length })),
    ],
    readFileChunk: async (file: string, offset = 0, length = 65536) => { const slice = (files.get(file) ?? Buffer.alloc(0)).subarray(offset, offset + length); return { base64Data: slice.toString("base64"), bytesRead: slice.length }; },
    writeFileChunk: async (file: string, data: string, offset = 0) => { files.set(file, Buffer.concat([offset ? files.get(file)!.subarray(0, offset) : Buffer.alloc(0), Buffer.from(data, "base64")])); return {}; },
    deleteRemotePath: async (file: string) => { files.delete(file); return {}; },
    createDirectory: vi.fn(async (directory: string) => { directories.add(directory); return {}; }),
  };
  return { client, created: () => [...directories].filter(entry => entry !== "staged").sort(), uploaded: () => [...files.keys()].sort() };
}

describe("review #12.1: uploadDirectory exclusions", () => {
  let root: string; let source: string;
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "amp-upload-exclude-")); source = path.join(root, "staging");
    for (const [file, content] of Object.entries({ "a.jar": "a", "sub/b.jar": "b", "mixed/keep.jar": "keep", "mixed/.resolution-manifest.json": "{}", "meta/.resolution-manifest.json": "{}", "meta/nested/.resolution-manifest.json": "{}", ".resolution-manifest.json": "{}", "CONFLICTS/dup.jar": "dup", "CONFLICTS/deep/x.jar": "x" })) {
      fs.mkdirSync(path.dirname(path.join(source, file)), { recursive: true }); fs.writeFileSync(path.join(source, file), content);
    }
    fs.mkdirSync(path.join(source, "empty"));
  });
  afterEach(() => { vi.restoreAllMocks(); fs.rmSync(root, { recursive: true, force: true }); });

  it("uploads neither excluded files nor the directories that exclusion leaves empty", async () => {
    const remote = remoteFiles();
    await new AmpFileManagerTransport({ client: remote.client }).uploadDirectory(source, "staged", [/^CONFLICTS(?:\/|$)/i, /\.resolution-manifest\.json$/i]);
    expect(remote.uploaded()).toEqual(["staged/a.jar", "staged/mixed/keep.jar", "staged/sub/b.jar"]);
    // `empty` was empty in the source and is kept; `meta` (and `meta/nested`) only held excluded files.
    expect(remote.created()).toEqual(["staged/empty", "staged/mixed", "staged/sub"]);
    expect(remote.client.createDirectory.mock.calls.map(call => call[0]).sort()).toEqual(["staged/empty", "staged/mixed", "staged/sub"]);
  });

  it.each([[undefined], [[] as RegExp[]]])("uploads everything, including empty directories, without patterns (%j)", async patterns => {
    const remote = remoteFiles();
    await new AmpFileManagerTransport({ client: remote.client }).uploadDirectory(source, "staged", patterns);
    expect(remote.uploaded()).toEqual([".resolution-manifest.json", "CONFLICTS/deep/x.jar", "CONFLICTS/dup.jar", "a.jar", "meta/.resolution-manifest.json", "meta/nested/.resolution-manifest.json", "mixed/.resolution-manifest.json", "mixed/keep.jar", "sub/b.jar"].map(file => `staged/${file}`).sort());
    expect(remote.created()).toEqual(["CONFLICTS", "CONFLICTS/deep", "empty", "meta", "meta/nested", "mixed", "sub"].map(directory => `staged/${directory}`));
    // Each directory is created exactly once, parents before children.
    const calls = remote.client.createDirectory.mock.calls.map(call => call[0]);
    expect(calls).toHaveLength(7); expect(calls.indexOf("staged/CONFLICTS")).toBeLessThan(calls.indexOf("staged/CONFLICTS/deep")); expect(calls.indexOf("staged/meta")).toBeLessThan(calls.indexOf("staged/meta/nested"));
  });

  it("still fails verification when the remote is missing a non-excluded file", async () => {
    const remote = remoteFiles(); const write = remote.client.writeFileChunk;
    remote.client.writeFileChunk = async (file, data, offset) => file.endsWith("b.jar") ? {} : write(file, data, offset);
    await expect(new AmpFileManagerTransport({ client: remote.client }).uploadDirectory(source, "staged", [/^CONFLICTS(?:\/|$)/i])).rejects.toThrow(/verification failed/);
  });
});

describe("review: local transport is recognised by brand, not class identity", () => {
  let root: string;
  beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), "amp-local-brand-")); });
  afterEach(() => { fs.rmSync(root, { recursive: true, force: true }); });

  it("applies local overlap protection and path locking to a transport from another copy of the package", async () => {
    const source = path.join(root, "source"); fs.mkdirSync(source); fs.writeFileSync(path.join(source, "keep.txt"), "precious");
    const real = new LocalFilesystemTransport();
    // What a LocalFilesystemTransport created by a second loaded copy of sync-engine looks like: same shape, different class.
    const foreign: RemoteSyncTransport = { kind: real.kind, listFiles: (...args) => real.listFiles(...args), putFile: (...args) => real.putFile(...args), deleteFile: (...args) => real.deleteFile(...args) } as RemoteSyncTransport;
    expect(foreign instanceof LocalFilesystemTransport).toBe(false);
    const engine = new DeltaSyncEngine();
    await expect(engine.syncDirectories(source, path.join(source, "inside"), { transport: foreign })).rejects.toThrow(/disjoint/);
    await expect(engine.calculatePlan(source, source, { transport: foreign })).rejects.toThrow(/disjoint/);
    const target = path.join(root, "target"); let lockSeen = false;
    const observing = { ...foreign, putFile: async (local: string, directory: string, name: string) => { lockSeen = fs.readdirSync(root).some(entry => entry.toLowerCase() === "target.amp-operation.lock"); await real.putFile(local, directory, name); } } as RemoteSyncTransport;
    expect((await engine.syncDirectories(source, target, { transport: observing })).success).toBe(true);
    expect(lockSeen).toBe(true); expect(fs.readFileSync(path.join(target, "keep.txt"), "utf8")).toBe("precious");
    // A transport without the brand is still treated as remote.
    const unbranded = { listFiles: async () => new Map(), putFile: async () => {}, deleteFile: async () => {} };
    expect((await engine.syncDirectories(source, path.join(source, "inside"), { transport: unbranded })).success).toBe(true);
    expect(fs.readdirSync(source)).toEqual(["keep.txt"]);
  });
});
