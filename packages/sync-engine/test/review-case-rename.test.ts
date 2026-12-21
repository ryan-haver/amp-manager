import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AmpFileManagerTransport, DeltaSyncEngine, computeFileSha256, type RemoteSyncTransport, type SyncFileMetadata } from "../src/index.js";

/** In-memory target. `insensitive` models a case-preserving, case-insensitive filesystem (NTFS, APFS, Windows AMP). */
function memoryTarget(insensitive: boolean, seed: Record<string, string> = {}) {
  const files = new Map<string, string>(Object.entries(seed));
  const find = (name: string) => insensitive ? [...files.keys()].find(key => key.toLowerCase() === name.toLowerCase()) : files.has(name) ? name : undefined;
  const transport = {
    listFiles: async () => new Map<string, SyncFileMetadata>([...files].map(([name, sha256]) => [name, { relativePath: name, sizeBytes: 1, sha256 }])),
    putFile: vi.fn(async (local: string, _dir: string, name: string) => { files.set(find(name) ?? name, await computeFileSha256(local)); }),
    deleteFile: vi.fn(async (_dir: string, name: string) => { const key = find(name); if (key) files.delete(key); }),
  };
  const listNames = vi.fn(async (_dir: string, relativeDir: string) => [...new Set([...files.keys()].filter(key => !relativeDir || key.startsWith(`${relativeDir}/`)).map(key => key.slice(relativeDir ? relativeDir.length + 1 : 0).split("/")[0]))]);
  return { files, transport, listNames };
}

describe("review #1: case-only renames never delete the synced file", () => {
  let root: string; let insensitive: boolean;
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "amp-case-rename-"));
    fs.writeFileSync(path.join(root, "probe"), ""); insensitive = fs.existsSync(path.join(root, "PROBE"));
  });
  afterEach(() => { vi.restoreAllMocks(); fs.rmSync(root, { recursive: true, force: true }); });
  const dir = (name: string) => { const result = path.join(root, name); fs.mkdirSync(result, { recursive: true }); return result; };
  const caseRename = (parent: string, from: string, to: string) => { fs.renameSync(path.join(parent, from), path.join(parent, `${to}.tmp`)); fs.renameSync(path.join(parent, `${to}.tmp`), path.join(parent, to)); };
  const synced = async (target: string) => [...(await new DeltaSyncEngine().scanLocalDirectory(target)).keys()].sort();

  it("keeps a file renamed by case only and converges on the new spelling (local filesystem)", async () => {
    const source = dir("source"), target = dir("target"), engine = new DeltaSyncEngine();
    fs.writeFileSync(path.join(source, "Create-Mod.jar"), "jar"); fs.writeFileSync(path.join(source, "other.jar"), "other");
    await engine.syncDirectories(source, target);
    caseRename(source, "Create-Mod.jar", "create-mod.jar");
    const preview = await engine.calculatePlan(source, target);
    const result = await engine.syncDirectories(source, target);
    expect(fs.readdirSync(target).sort()).toEqual(["create-mod.jar", "other.jar"]);
    expect(fs.readFileSync(path.join(target, "create-mod.jar"), "utf8")).toBe("jar");
    expect(result.success).toBe(true); expect(result.warnings).toEqual([]);
    expect(preview.caseRenames).toEqual([{ from: "Create-Mod.jar", to: "create-mod.jar" }]); expect(preview.toDelete).toEqual([]);
    const next = await engine.syncDirectories(source, target);
    expect([next.plan.toUpload, next.plan.toUpdate, next.plan.toDelete, next.plan.caseRenames]).toEqual([[], [], [], undefined]);
    expect(next.plan.unchangedCount).toBe(2);
  });

  it("loses nothing when a directory is renamed by case only", async () => {
    const source = dir("source"), target = dir("target"), engine = new DeltaSyncEngine();
    fs.mkdirSync(path.join(source, "Config")); fs.writeFileSync(path.join(source, "Config", "a.toml"), "a=1"); fs.writeFileSync(path.join(source, "Config", "B.toml"), "b=1");
    await engine.syncDirectories(source, target);
    caseRename(source, "Config", "config"); caseRename(path.join(source, "config"), "B.toml", "b.toml"); fs.writeFileSync(path.join(source, "config", "a.toml"), "a=2");
    const result = await engine.syncDirectories(source, target);
    expect(await synced(target)).toEqual(["config/a.toml", "config/b.toml"]);
    expect(fs.readFileSync(path.join(target, "config", "a.toml"), "utf8")).toBe("a=2"); expect(fs.readFileSync(path.join(target, "config", "b.toml"), "utf8")).toBe("b=1");
    if (insensitive) expect(fs.readdirSync(target)).toEqual(["config"]);
    expect(result.success).toBe(true); expect(result.warnings).toEqual([]);
    const next = await engine.syncDirectories(source, target);
    expect([next.plan.toUpload, next.plan.toUpdate, next.plan.toDelete]).toEqual([[], [], []]); expect(next.plan.unchangedCount).toBe(2);
  });

  it("converges without re-uploading forever when orphan deletion is disabled", async () => {
    const source = dir("source"), target = dir("target"), engine = new DeltaSyncEngine();
    fs.writeFileSync(path.join(source, "Create-Mod.jar"), "v1");
    await engine.syncDirectories(source, target);
    caseRename(source, "Create-Mod.jar", "create-mod.jar"); fs.writeFileSync(path.join(source, "create-mod.jar"), "v2");
    const result = await engine.syncDirectories(source, target, { deleteOrphans: false });
    expect(fs.readFileSync(path.join(target, "create-mod.jar"), "utf8")).toBe("v2");
    // A case-sensitive filesystem legitimately keeps the old spelling as an orphan the caller chose not to delete.
    expect(fs.readdirSync(target).sort()).toEqual(insensitive ? ["create-mod.jar"] : ["Create-Mod.jar", "create-mod.jar"]);
    expect((await engine.calculatePlan(source, target, { deleteOrphans: false })).toUpload).toEqual([]);
    expect(result.success).toBe(true); expect(result.deletedCount).toBe(0); expect(result.warnings).toEqual([]);
  });

  it("skips the delete and warns when a case-insensitive transport cannot list names", async () => {
    const source = dir("source"); fs.writeFileSync(path.join(source, "create-mod.jar"), "jar");
    const target = memoryTarget(true, { "Create-Mod.jar": "stale-hash", "orphan.jar": "orphan-hash" });
    const result = await new DeltaSyncEngine(target.transport as RemoteSyncTransport).syncDirectories(source, "remote");
    expect(result.success).toBe(true); expect(result.uploadedCount).toBe(1); expect(result.deletedCount).toBe(1);
    expect(target.transport.deleteFile.mock.calls.map(call => call[1])).toEqual(["orphan.jar"]);
    expect([...target.files]).toEqual([["Create-Mod.jar", await computeFileSha256(path.join(source, "create-mod.jar"))]]);
    expect(result.warnings).toHaveLength(1); expect(result.warnings[0]).toMatch(/Create-Mod\.jar -> create-mod\.jar.*cannot list/);
  });

  it("deletes the old spelling once a listing proves a case-sensitive target holds both entries", async () => {
    const source = dir("source"); fs.mkdirSync(path.join(source, "config")); fs.writeFileSync(path.join(source, "create-mod.jar"), "jar"); fs.writeFileSync(path.join(source, "config", "a.toml"), "a");
    const target = memoryTarget(false, { "Create-Mod.jar": "stale-hash", "Config/a.toml": "stale-hash" });
    const result = await new DeltaSyncEngine({ ...target.transport, listNames: target.listNames } as RemoteSyncTransport).syncDirectories(source, "remote");
    expect(result.success).toBe(true); expect(result.warnings).toEqual([]); expect(result.deletedCount).toBe(2);
    expect([...target.files.keys()].sort()).toEqual(["config/a.toml", "create-mod.jar"]);
    // Every delete happened after every put.
    expect(Math.min(...target.transport.deleteFile.mock.invocationCallOrder)).toBeGreaterThan(Math.max(...target.transport.putFile.mock.invocationCallOrder));
  });

  it("still deletes a genuine case-variant orphan (A.jar beside a.jar) on a case-sensitive target", async () => {
    const source = dir("source"); fs.writeFileSync(path.join(source, "a.jar"), "new");
    const target = memoryTarget(false, { "A.jar": "stale-duplicate", "a.jar": "old-hash" });
    const result = await new DeltaSyncEngine({ ...target.transport, listNames: target.listNames } as RemoteSyncTransport).syncDirectories(source, "remote");
    expect(result.plan.toUpdate.map(item => item.relativePath)).toEqual(["a.jar"]); expect(result.plan.toDelete).toEqual(["A.jar"]); expect(result.plan.caseRenames).toBeUndefined();
    expect([...target.files.keys()]).toEqual(["a.jar"]); expect(result.warnings).toEqual([]);
  });

  it("never touches the old spelling when the upload of the new one fails", async () => {
    const source = dir("source"); fs.writeFileSync(path.join(source, "create-mod.jar"), "jar");
    const target = memoryTarget(false, { "Create-Mod.jar": "stale-hash" });
    target.transport.putFile.mockRejectedValue(new Error("upload failed"));
    const renameEntry = vi.fn();
    const result = await new DeltaSyncEngine({ ...target.transport, listNames: target.listNames, renameEntry } as RemoteSyncTransport).syncDirectories(source, "remote");
    expect(result.success).toBe(false);
    expect(target.transport.deleteFile).not.toHaveBeenCalled(); expect(renameEntry).not.toHaveBeenCalled(); expect(target.listNames).not.toHaveBeenCalled();
    expect([...target.files.keys()]).toEqual(["Create-Mod.jar"]);
  });

  it("keeps the refreshed file on a case-insensitive AMP instance and reports the stale spelling", async () => {
    const source = dir("source"); fs.writeFileSync(path.join(source, "create-mod.jar"), "new-jar");
    const remote = new Map<string, Buffer>([["mods/Create-Mod.jar", Buffer.from("old-jar")]]);
    const find = (name: string) => [...remote.keys()].find(key => key.toLowerCase() === name.toLowerCase());
    const client = {
      listDirectory: vi.fn(async (directory: string) => [...remote].filter(([key]) => key.startsWith(`${directory}/`)).map(([key, data]) => ({ Filename: key.slice(directory.length + 1), IsDirectory: false, SizeBytes: data.length }))),
      readFileChunk: async (file: string, offset = 0, length = 65536) => { const slice = (remote.get(find(file) ?? "") ?? Buffer.alloc(0)).subarray(offset, offset + length); return { base64Data: slice.toString("base64"), bytesRead: slice.length }; },
      writeFileChunk: async (file: string, data: string, offset = 0) => { const key = find(file) ?? file; remote.set(key, Buffer.concat([offset ? remote.get(key)!.subarray(0, offset) : Buffer.alloc(0), Buffer.from(data, "base64")])); return {}; },
      deleteRemotePath: vi.fn(async (file: string) => { const key = find(file); if (key) remote.delete(key); return {}; }),
    };
    const result = await new DeltaSyncEngine(new AmpFileManagerTransport({ client })).syncDirectories(source, "mods");
    expect(result.success).toBe(true); expect(client.deleteRemotePath).not.toHaveBeenCalled();
    expect([...remote].map(([key, data]) => [key, data.toString()])).toEqual([["mods/Create-Mod.jar", "new-jar"]]);
    expect(result.warnings).toHaveLength(1); expect(result.warnings[0]).toMatch(/cannot rename/);
  });
});

/**
 * Fake AMP FileManager on a case-preserving, case-insensitive host. `rename` selects what the two rename
 * endpoints do: really rename, resolve without changing anything, reject, or not exist on the client at all.
 */
function ampRemote(seed: Record<string, string>, rename: "works" | "noop" | "throws" | "absent" = "works") {
  const remote = new Map<string, Buffer>(Object.entries(seed).map(([key, value]) => [key, Buffer.from(value)]));
  const same = (left: string, right: string) => left.toLowerCase() === right.toLowerCase();
  const find = (name: string) => [...remote.keys()].find(key => same(key, name));
  const move = async (from: string, newName: string) => {
    if (rename === "throws") throw new Error("AMP refused the rename");
    if (rename === "noop") return {};
    const parentLength = from.lastIndexOf("/");
    for (const [key, data] of [...remote]) {
      if (!same(key, from) && !same(key.slice(0, from.length + 1), `${from}/`)) continue;
      remote.delete(key); remote.set(`${key.slice(0, parentLength)}/${newName}${key.slice(from.length)}`, data);
    }
    return {};
  };
  const client = {
    listDirectory: vi.fn(async (directory: string, _instanceId?: string) => {
      const children = new Map<string, { Filename: string; IsDirectory: boolean; SizeBytes: number }>();
      for (const [key, data] of remote) {
        if (!same(key.slice(0, directory.length + 1), `${directory}/`)) continue;
        const rest = key.slice(directory.length + 1).split("/");
        children.set(rest[0], { Filename: rest[0], IsDirectory: rest.length > 1, SizeBytes: rest.length > 1 ? 0 : data.length });
      }
      return [...children.values()];
    }),
    readFileChunk: async (file: string, offset = 0, length = 65536) => { const slice = (remote.get(find(file) ?? "") ?? Buffer.alloc(0)).subarray(offset, offset + length); return { base64Data: slice.toString("base64"), bytesRead: slice.length }; },
    writeFileChunk: async (file: string, data: string, offset = 0) => { const key = find(file) ?? file; remote.set(key, Buffer.concat([offset ? remote.get(key)!.subarray(0, offset) : Buffer.alloc(0), Buffer.from(data, "base64")])); return {}; },
    deleteRemotePath: vi.fn(async (file: string, _instanceId?: string) => { const key = find(file); if (key) remote.delete(key); return {}; }),
    createDirectory: vi.fn(async (_directory: string, _instanceId?: string) => ({})),
    ...(rename === "absent" ? {} : {
      renameFile: vi.fn(async (file: string, newName: string, _instanceId?: string) => move(file, newName)),
      renameDirectory: vi.fn(async (directory: string, newName: string, _instanceId?: string) => move(directory, newName)),
    }),
  };
  const contents = () => [...remote].map(([key, data]) => [key, data.toString()]).sort();
  return { client, contents };
}

describe("U1: a case-only rename converges through the AMP FileManager", () => {
  let root: string;
  beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), "amp-case-converge-")); });
  afterEach(() => { vi.restoreAllMocks(); fs.rmSync(root, { recursive: true, force: true }); });
  const write = (relative: string, content: string) => { const file = path.join(root, relative); fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, content); };
  const emptyPlan = (plan: { toUpload: unknown[]; toUpdate: unknown[]; toDelete: unknown[]; caseRenames?: unknown[] }) => [plan.toUpload, plan.toUpdate, plan.toDelete, plan.caseRenames];

  it("renames a file through the file endpoint with the instance ID, and the second sync plans nothing", async () => {
    write("create-mod.jar", "new-jar");
    const { client, contents } = ampRemote({ "mods/Create-Mod.jar": "old-jar", "mods/other.jar": "other" });
    write("other.jar", "other");
    const engine = new DeltaSyncEngine(new AmpFileManagerTransport({ client, instanceId: "inst-1" }));
    const result = await engine.syncDirectories(root, "mods");
    expect(result.success).toBe(true); expect(result.warnings).toEqual([]); expect(result.deletedCount).toBe(0);
    expect(contents()).toEqual([["mods/create-mod.jar", "new-jar"], ["mods/other.jar", "other"]]);
    expect(client.renameFile!.mock.calls).toEqual([["mods/Create-Mod.jar", "create-mod.jar", "inst-1"]]);
    expect(client.renameDirectory).not.toHaveBeenCalled(); expect(client.deleteRemotePath).not.toHaveBeenCalled();
    expect(client.listDirectory.mock.calls.every(call => call[1] === "inst-1")).toBe(true);
    const next = await engine.syncDirectories(root, "mods");
    expect(emptyPlan(next.plan)).toEqual([[], [], [], undefined]); expect(next.plan.unchangedCount).toBe(2); expect(next.warnings).toEqual([]);
    expect(client.renameFile).toHaveBeenCalledTimes(1);
  });

  it("renames a directory segment through the directory endpoint, then the file inside it", async () => {
    write("config/a.toml", "a=2"); write("config/b.toml", "b=1");
    const { client, contents } = ampRemote({ "mods/Config/a.toml": "a=1", "mods/Config/B.toml": "b=1" });
    const engine = new DeltaSyncEngine(new AmpFileManagerTransport({ client, instanceId: "inst-2" }));
    const result = await engine.syncDirectories(root, "mods");
    expect(result.success).toBe(true); expect(result.warnings).toEqual([]);
    expect(contents()).toEqual([["mods/config/a.toml", "a=2"], ["mods/config/b.toml", "b=1"]]);
    expect(client.renameDirectory!.mock.calls).toEqual([["mods/Config", "config", "inst-2"]]);
    expect(client.renameFile!.mock.calls).toEqual([["mods/config/B.toml", "b.toml", "inst-2"]]);
    expect(client.deleteRemotePath).not.toHaveBeenCalled();
    const next = await engine.syncDirectories(root, "mods");
    expect(emptyPlan(next.plan)).toEqual([[], [], [], undefined]); expect(next.plan.unchangedCount).toBe(2);
  });

  it.each([
    ["absent", /cannot rename/],
    ["throws", /AMP refused the rename/],
    ["noop", /not confirmed by the listing/],
  ] as const)("keeps the refreshed file, warns and deletes nothing when the rename endpoint is %s", async (mode, reason) => {
    write("create-mod.jar", "new-jar");
    const { client, contents } = ampRemote({ "mods/Create-Mod.jar": "old-jar" }, mode);
    const result = await new DeltaSyncEngine(new AmpFileManagerTransport({ client, instanceId: "inst-1" })).syncDirectories(root, "mods");
    expect(result.success).toBe(true); expect(result.deletedCount).toBe(0); expect(client.deleteRemotePath).not.toHaveBeenCalled();
    expect(contents()).toEqual([["mods/Create-Mod.jar", "new-jar"]]);
    expect(result.warnings).toHaveLength(1); expect(result.warnings[0]).toMatch(/Create-Mod\.jar -> create-mod\.jar.*old spelling left in place/); expect(result.warnings[0]).toMatch(reason);
  });

  it("does not trust a generic transport whose rename resolves without changing the listing", async () => {
    write("create-mod.jar", "jar");
    const target = memoryTarget(true, { "Create-Mod.jar": "stale-hash" });
    const renameEntry = vi.fn(async () => {});
    const result = await new DeltaSyncEngine({ ...target.transport, listNames: target.listNames, renameEntry } as RemoteSyncTransport).syncDirectories(root, "remote");
    expect(renameEntry).toHaveBeenCalledWith("remote", "", "Create-Mod.jar", "create-mod.jar");
    expect(result.success).toBe(true); expect(target.transport.deleteFile).not.toHaveBeenCalled();
    expect([...target.files.keys()]).toEqual(["Create-Mod.jar"]);
    expect(result.warnings).toHaveLength(1); expect(result.warnings[0]).toMatch(/did not change the listing/);
  });

  describe("transport guards", () => {
    const entry = (Filename: string, IsDirectory?: boolean) => ({ Filename, ...(IsDirectory === undefined ? {} : { IsDirectory }) });
    function scripted(...listings: Array<Array<{ Filename: string; IsDirectory?: boolean }>>) {
      const listDirectory = vi.fn(async (_directory: string, _instanceId?: string) => listings.shift() ?? []);
      const client = {
        listDirectory, readFileChunk: vi.fn(), writeFileChunk: vi.fn(), deleteRemotePath: vi.fn(),
        renameFile: vi.fn(async (_file: string, _name: string, _instanceId?: string) => ({})),
        renameDirectory: vi.fn(async (_directory: string, _name: string, _instanceId?: string) => ({})),
      };
      return { client, transport: new AmpFileManagerTransport({ client, instanceId: "inst-1" }) };
    }
    const untouched = (client: ReturnType<typeof scripted>["client"]) => { expect(client.renameFile).not.toHaveBeenCalled(); expect(client.renameDirectory).not.toHaveBeenCalled(); expect(client.deleteRemotePath).not.toHaveBeenCalled(); };

    it.each([
      ["a different name", "a.jar", "b.jar"],
      ["an unchanged name", "a.jar", "a.jar"],
      ["a nested source", "Sub/a.jar", "sub/a.jar"],
      ["a trailing separator", "A.jar/", "a.jar"],
      ["a backslash", "A\\b.jar", "a\\b.jar"],
      ["a parent reference", "..", ".."],
      ["an empty name", "", ""],
    ])("refuses %s before any request", async (_label, from, to) => {
      const { client, transport } = scripted([entry(from, false)]);
      await expect(transport.renameEntry("mods", "", from, to)).rejects.toThrow(/case-only renames of a single entry/);
      expect(client.listDirectory).not.toHaveBeenCalled(); untouched(client);
    });

    it("refuses an unsafe parent directory before any request", async () => {
      const { client, transport } = scripted([entry("A.jar", false)]);
      await expect(transport.renameEntry("mods", "../other", "A.jar", "a.jar")).rejects.toThrow(/Unsafe relative path/);
      expect(client.listDirectory).not.toHaveBeenCalled(); untouched(client);
    });

    it.each([
      ["the source is not listed", [entry("other.jar", false)]],
      ["the source is listed twice", [entry("A.jar", false), entry("A.jar", false)]],
      ["a distinct entry already has the new spelling", [entry("A.jar", false), entry("a.jar", false)]],
      ["a third spelling makes the source ambiguous", [entry("A.jar", false), entry("A.JAR", false)]],
      ["the listing does not give the entry type", [entry("A.jar")]],
    ])("renames nothing when %s", async (_label, listing) => {
      const { client, transport } = scripted(listing);
      await expect(transport.renameEntry("mods", "", "A.jar", "a.jar")).rejects.toThrow(/cannot rename A\.jar/);
      expect(client.listDirectory).toHaveBeenCalledTimes(1); untouched(client);
    });

    it.each([
      ["both spellings are listed afterwards", [entry("A.jar", false), entry("a.jar", false)]],
      ["the old spelling is still the only one", [entry("A.jar", false)]],
      ["neither spelling is listed afterwards", [entry("other.jar", false)]],
      ["the new spelling is a different kind of entry", [entry("a.jar", true)]],
    ])("reports the rename as unconfirmed, without deleting, when %s", async (_label, after) => {
      const { client, transport } = scripted([entry("A.jar", false)], after);
      await expect(transport.renameEntry("mods", "sub", "A.jar", "a.jar")).rejects.toThrow(/not confirmed by the listing/);
      expect(client.renameFile.mock.calls).toEqual([["mods/sub/A.jar", "a.jar", "inst-1"]]);
      expect(client.renameDirectory).not.toHaveBeenCalled(); expect(client.deleteRemotePath).not.toHaveBeenCalled();
      expect(client.listDirectory.mock.calls).toEqual([["mods/sub", "inst-1"], ["mods/sub", "inst-1"]]);
    });

    it("confirms a directory rename against the listing", async () => {
      const { client, transport } = scripted([entry("Config", true), entry("other", true)], [entry("config", true), entry("other", true)]);
      await expect(transport.renameEntry("mods", "", "Config", "config")).resolves.toBeUndefined();
      expect(client.renameDirectory.mock.calls).toEqual([["mods/Config", "config", "inst-1"]]); expect(client.renameFile).not.toHaveBeenCalled();
    });
  });
});
