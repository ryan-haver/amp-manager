import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  AmpFileManagerTransport, DeltaSyncEngine, LocalFilesystemTransport, computeFileSha256,
  type AmpFileManagerClientLike, type RemoteSyncTransport,
} from "../src/delta-sync.js";

let root: string, source: string, target: string, localFile: string;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "amp-delta-invariants-"));
  vi.stubEnv("AMP_STATE_DIR", path.join(root, "state"));
  source = path.join(root, "stage");
  target = path.join(root, "live");
  fs.mkdirSync(source);
  fs.mkdirSync(target);
  localFile = path.join(source, "data");
  fs.writeFileSync(localFile, "new");
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  fs.rmSync(root, { recursive: true, force: true });
});
const metadata = (relativePath: string) => ({ relativePath, sizeBytes: 3, sha256: "old" });
const record = (name: string) => [name, metadata(name)] as const;
const client = (overrides: Partial<AmpFileManagerClientLike> = {}): AmpFileManagerClientLike => ({
  listDirectory: async () => [], readFileChunk: vi.fn(), writeFileChunk: vi.fn(), deleteRemotePath: vi.fn(), ...overrides,
});
const directory = (filename: string) => ({ filename, isDirectory: true });
const file = (filename: string, sizeBytes = 0) => ({ filename, isDirectory: false, sizeBytes });
const remote = (input: Partial<AmpFileManagerClientLike>) => new AmpFileManagerTransport(client(input));
const special = (link: boolean) => ({
  name: "odd", isSymbolicLink: () => link, isDirectory: () => false, isFile: () => false,
});

describe("mounted storage integrity", () => {
  it("computes consistent hashes and plans with either public alias", async () => {
    const engine = new DeltaSyncEngine();
    expect(await engine.hashFile(localFile)).toBe(await computeFileSha256(localFile));
    expect(await engine.createPlan(source, target)).toEqual(await engine.computePlan(source, target));
    await expect(engine.computePlan(path.join(root, "missing"), target)).rejects.toThrow("does not exist");
  });

  it.each([true, false])("refuses links and unsupported file kinds (link = %s)", async isLink => {
    vi.spyOn(fs.promises, "readdir").mockResolvedValueOnce([special(isLink)] as never);
    await expect(new LocalFilesystemTransport().listFiles(source)).rejects.toThrow(/Symbolic link|Unsupported entry/);
  });

  it.each(["short", "interrupted"])("keeps the old file and orphans after a %s replacement", async issue => {
    const existing = path.join(target, "data");
    fs.writeFileSync(existing, "old");
    fs.writeFileSync(path.join(target, "orphan"), "other");
    vi.spyOn(fs.promises, "copyFile").mockImplementationOnce(async (_source, dest) => {
      fs.writeFileSync(dest, "n");
      if (issue === "interrupted") throw new Error("copy interrupted");
    });
    const result = await new DeltaSyncEngine().syncDirectories(source, target);
    expect(result).toMatchObject({ success: false, updatedCount: 0, deletedCount: 0 });
    expect(result.errors.join(" ")).toMatch(/Source changed|copy interrupted/);
    expect(fs.readFileSync(existing, "utf8")).toBe("old");
    expect(fs.readdirSync(target).sort()).toEqual(["data", "orphan"]);
  });

  it("supports local manual operations, including single-child renames with exact spellings", async () => {
    const local = new LocalFilesystemTransport();
    await local.putFile(localFile, target, "dir/file");
    await local.renameEntry(target, "dir", "file", "File");
    expect(await local.listNames(target, "dir")).toEqual(["File"]);
    await local.renameEntry(target, "", "dir", "Dir");
    expect(await local.listNames(target, "")).toEqual(["Dir"]);
    await expect(local.renameEntry(target, "", "dir", "DIR")).rejects.toThrow("source missing");
    await expect(local.renameEntry(target, "", "Dir/", "dir/")).rejects.toThrow("single entry");
    await local.deleteFile(target, "Dir/File");
    await local.deleteFile(target, "Dir/File");
    expect(await local.listNames(target, "Dir")).toEqual([]);
  });
});

describe("remote inventory bounds and naming", () => {
  it("supports each client constructor and verifies chunk limits before any writes", async () => {
    const listDirectory = vi.fn(async (dir: string) => dir === "" ? [directory("child")] : []);
    const fake = client({ listDirectory });
    for (const size of [0, 1.5, 16 * 1024 ** 2 + 1]) {
      expect(() => new AmpFileManagerTransport(fake, { chunkSizeBytes: size })).toThrow("Chunk size");
    }
    const instance = new AmpFileManagerTransport(fake, "fixture");
    expect(await instance.listDirectories(".")).toEqual(["child"]);
    expect(listDirectory).toHaveBeenCalledWith("child", "fixture");
    const standalone = new AmpFileManagerTransport(fake);
    expect(await standalone.listDirectories("/")).toEqual(["child"]);
    expect(listDirectory).toHaveBeenCalledWith("child", undefined);
    await expect(standalone.listNames("mods", "../other")).rejects.toThrow("Unsafe relative path");
  });

  it("bounds directory depth, directory count and total bytes before reading content", async () => {
    const large = remote({ listDirectory: async () => [file("region", 100 * 1024 ** 3), file("extra", 1)] });
    await expect(large.listFiles("mods")).rejects.toThrow("data limit");
    const nested = remote({ listDirectory: async () => [directory("sub")] });
    await expect(nested.listDirectories("mods")).rejects.toThrow("depth limit");
    const listing = vi.fn(async (dir: string) => dir === "mods" ? Array.from({ length: 100_000 }, (_, i) => directory("d" + i)) : []);
    await expect(remote({ listDirectory: listing }).listDirectories("mods")).rejects.toThrow("directory count limit");
    expect(listing).toHaveBeenCalledTimes(1);
  });

  it("handles missing child names and refuses directories when only file renames are available", async () => {
    const transport = remote({ listDirectory: async () => [{}, directory("folder")] });
    await expect(transport.listFiles("mods")).rejects.toThrow("Unsafe relative path");
    expect(await transport.listNames("mods", "sub")).toEqual(["", "folder"]);
    await expect(transport.renameEntry("mods", "sub", "folder", "Folder")).rejects.toThrow("cannot rename directories");
  });

  it("never deletes a nested path when the listing cannot confirm a bounded file size", async () => {
    const remove = vi.fn();
    const listing = vi.fn(async () => [file("region", -1)]);
    const transport = remote({ listDirectory: listing, deleteRemotePath: remove });
    await expect(transport.deleteFile("mods", "dir/region/")).rejects.toThrow("relative remote file");
    await expect(transport.deleteFile("mods", "dir/region", {
      ...metadata("dir/region"), sizeBytes: -1,
    })).rejects.toThrow("Invalid remote file size");
    expect(listing).toHaveBeenCalledWith("mods/dir", undefined);
    expect(remove).not.toHaveBeenCalled();
  });

  it("requires an empty download location and verifies remote bytes again while copying", async () => {
    let reads = 0;
    const transport = remote({
      listDirectory: async () => [file("item", 3)],
      readFileChunk: async () => ({ base64Data: Buffer.from(++reads === 3 ? "new" : "old").toString("base64"), bytesRead: 3 }),
    });
    await expect(transport.downloadDirectory("mods", source)).rejects.toThrow("must be empty");
    await expect(transport.downloadDirectory("mods", target)).rejects.toThrow("changed during download");
    expect(fs.readFileSync(localFile, "utf8")).toBe("new");
  });
});

describe("remote upload boundaries", () => {
  it("requires confirmed parent directories before any write", async () => {
    const noCreate = remote({});
    await expect(noCreate.uploadDirectory(source, "mods")).rejects.toThrow("directory creation unavailable");
    await expect(noCreate.putFile(localFile, "mods", "name/")).rejects.toThrow("relative remote file");
    await expect(noCreate.putFile(localFile, "mods", "sub/name")).rejects.toThrow("createDirectory capability");
    for (const listing of [[file("sub")], [directory("sub"), directory("sub")]]) {
      const write = vi.fn();
      const transport = remote({ listDirectory: async () => listing, writeFileChunk: write });
      await expect(transport.putFile(localFile, "mods", "sub/name")).rejects.toThrow(/parent/);
      expect(write).not.toHaveBeenCalled();
    }
  });

  it.each(["truncated", "grew"])("detects a local file that %s after the first chunk", async change => {
    let writes = 0;
    const fake = client({ writeFileChunk: async () => {
      if (++writes === 1) {
        if (change === "grew") fs.appendFileSync(localFile, "extra");
        else fs.truncateSync(localFile, 1);
      }
    } });
    const transport = new AmpFileManagerTransport(fake, { chunkSizeBytes: 1 });
    await expect(transport.putFile(localFile, "mods", "name")).rejects.toThrow("Source changed during upload");
    expect(writes).toBe(change === "grew" ? 3 : 1);
  });

  it.each(["link", "missing"])("stops when a second directory scan finds a %s", async change => {
    const fake = client({ createDirectory: vi.fn() });
    vi.spyOn(LocalFilesystemTransport.prototype, "listFiles").mockResolvedValueOnce(new Map([record("gone/data")]));
    if (change === "link") vi.spyOn(fs.promises, "readdir").mockResolvedValueOnce([special(true)] as never);
    const transport = new AmpFileManagerTransport(fake);
    await expect(transport.uploadDirectory(source, "mods")).rejects.toThrow(/Symbolic link|directory changed/);
    expect(fake.createDirectory).not.toHaveBeenCalled();
    expect(fake.writeFileChunk).not.toHaveBeenCalled();
  });
});

describe("transfer and deletion reporting", () => {
  const fixture = (names: string[], extra: Partial<RemoteSyncTransport> = {}): RemoteSyncTransport => ({
    listFiles: async () => new Map(names.map(record)), deleteFile: vi.fn(), putFile: vi.fn(), ...extra,
  });
  const failing = async () => { throw "offline"; };

  it("keeps distinct case-sensitive uploads while choosing a stable spelling for an old copy", async () => {
    const engine = new DeltaSyncEngine(fixture(["DATA"]));
    vi.spyOn(engine, "scanLocalDirectory").mockResolvedValue(new Map([record("data"), record("Data")]));
    const plan = await engine.createPlan(source, "remote");
    expect(plan.toUpload.map(item => item.relativePath)).toEqual(["Data", "data"]);
    expect(plan.caseRenames).toEqual([{ from: "DATA", to: "Data" }]);
    expect(plan.toDelete).toEqual([]);
  });

  it.each(["missing", "unsupported", "refused"])("retains the previous spelling when a rename is %s", async mode => {
    const transport = fixture(["DATA"], {
      listNames: async () => mode === "missing" ? [] : ["DATA"],
      renameEntry: mode === "refused" ? failing : undefined,
    });
    const result = await new DeltaSyncEngine(transport).syncDirectories(source, "remote");
    expect(result.success).toBe(true);
    expect(result.warnings[0]).toMatch(/neither spelling|cannot rename|offline/);
    expect(transport.deleteFile).not.toHaveBeenCalled();
  });

  it.each(["upload", "update", "verification", "orphan", "spelling"])("reports string errors during %s", async phase => {
    const transport = fixture([phase === "update" ? "data" : phase === "spelling" ? "DATA" : "other"], {
      putFile: phase === "upload" || phase === "update" ? failing : vi.fn(),
      verifyTransfers: phase === "verification" ? failing : undefined,
      listNames: async () => ["data", "DATA"],
      deleteFile: failing,
    });
    const result = await new DeltaSyncEngine(transport).syncDirectories(source, "remote");
    expect(result.success).toBe(false);
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]).toContain("offline");
    expect(result.deletedCount).toBe(0);
  });
});
