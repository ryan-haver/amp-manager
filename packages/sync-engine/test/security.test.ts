import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import zlib from "node:zlib";
import * as tar from "tar";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SaveBackupManager, ConfigEngine, CredentialVault, DeltaSyncEngine, AmpFileManagerTransport, type AmpFileManagerClientLike } from "../src/index.js";

describe("audit security regressions", () => {
  let root: string;
  beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), "amp-security-")); });
  afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); fs.rmSync(root, { recursive: true, force: true }); });
  function dir(name: string) { const p = path.join(root, name); fs.mkdirSync(p, { recursive: true }); return p; }
  async function backup() {
    const source = dir("source"); fs.writeFileSync(path.join(source, "save.dat"), "original");
    const manager = new SaveBackupManager();
    return { manager, manifest: await manager.createBackup({ sourcePath: source, backupDir: dir("backups") }) };
  }
  it.each(["__proto__.audit", "constructor.prototype.audit", "nested.__proto__.audit"])("blocks prototype path %s", key => {
    expect(() => new ConfigEngine().patch("{}", "json", { [key]: true })).toThrow(/Unsafe/);
    expect(({} as Record<string, unknown>).audit).toBeUndefined();
  });
  it.each(["json", "yaml", "toml"] as const)("blocks unsafe parsed keys in %s", format => {
    const content = format === "json" ? '{"__proto__":{"audit":true}}' : format === "yaml" ? "__proto__:\n  audit: true" : "[__proto__]\naudit = true";
    expect(() => new ConfigEngine().parse(content, format)).toThrow(/Unsafe/);
  });
  it("requires a secret and rejects an incorrect key", () => {
    vi.stubEnv("AMP_CREDENTIALS_SECRET", "");
    expect(() => new CredentialVault()).toThrow(/requires/);
    const vault = new CredentialVault({ secretKey: "one" });
    expect(() => new CredentialVault({ secretKey: "two" }).decryptSecret(vault.encryptSecret("private"))).toThrow();
  });
  it("creates standard tar archives and preserves old target until verified replacement", async () => {
    const { manager, manifest } = await backup();
    const names: string[] = [];
    await tar.list({ file: manifest.archivePath, onEntry: entry => { names.push(entry.path); } });
    expect(names).toEqual(["save.dat"]);
    const target = dir("target"); fs.writeFileSync(path.join(target, "old.dat"), "old");
    await manager.restoreBackup({ backupIdOrPath: manifest.archivePath, targetPath: target });
    expect(fs.readFileSync(path.join(target, "save.dat"), "utf8")).toBe("original");
    const previous = fs.readdirSync(root).find(p => p.startsWith("target.previous-"))!;
    expect(fs.readFileSync(path.join(root, previous, "old.dat"), "utf8")).toBe("old");
  });
  it("rejects a checksum-consistent traversal payload without changing the target", async () => {
    const { manager, manifest } = await backup();
    const data = Buffer.from("escape"); const hash = crypto.createHash("sha256").update(data).digest("hex");
    const archive = zlib.gzipSync(JSON.stringify({ format: "amp-save-bundle-v1", entries: [{ relativePath: "../escaped.txt", contentBase64: data.toString("base64"), sha256: hash }] }));
    const malicious = { ...manifest, archiveFormat: undefined, fileHashes: { "../escaped.txt": hash }, archiveSha256: crypto.createHash("sha256").update(archive).digest("hex") };
    fs.writeFileSync(manifest.archivePath, archive);
    fs.writeFileSync(manifest.archivePath.replace(/\.tar\.gz$/, ".manifest.json"), JSON.stringify(malicious));
    const target = dir("target"); fs.writeFileSync(path.join(target, "keep"), "keep");
    await expect(manager.restoreBackup({ backupIdOrPath: manifest.archivePath, targetPath: target })).rejects.toThrow(/Unsafe/);
    expect(fs.readdirSync(target)).toEqual(["keep"]);
    expect(fs.existsSync(path.join(root, "escaped.txt"))).toBe(false);
  });
  it("rejects corrupt archives and resource limits before replacement", async () => {
    const { manager, manifest } = await backup();
    expect((await new SaveBackupManager({ maxBytes: 1 }).verifyBackupIntegrity(manifest.archivePath)).valid).toBe(false);
    const target = dir("target"); fs.writeFileSync(path.join(target, "keep"), "keep");
    fs.appendFileSync(manifest.archivePath, "corruption");
    await expect(manager.restoreBackup({ backupIdOrPath: manifest.archivePath, targetPath: target })).rejects.toThrow(/SHA256/);
    expect(fs.readdirSync(target)).toEqual(["keep"]);
  });
  it("retains the original target if final installation fails", async () => {
    const { manager, manifest } = await backup(); const target = dir("target"); fs.writeFileSync(path.join(target, "keep"), "keep");
    const rename = fs.promises.rename;
    vi.spyOn(fs.promises, "rename").mockImplementation(async (from, to) => {
      if (String(from).endsWith(`${path.sep}content`)) throw new Error("installation failed");
      return rename(from, to);
    });
    await expect(manager.restoreBackup({ backupIdOrPath: manifest.archivePath, targetPath: target })).rejects.toThrow(/installation/);
    expect(fs.readFileSync(path.join(target, "keep"), "utf8")).toBe("keep");
  });
  it("backs up and restores a single file as a file", async () => {
    const source = path.join(root, "world.sav"); fs.writeFileSync(source, "data");
    const manager = new SaveBackupManager(); const manifest = await manager.createBackup({ sourcePath: source, backupDir: dir("backups") });
    const target = path.join(root, "restored.sav"); await manager.restoreBackup({ backupIdOrPath: manifest.archivePath, targetPath: target });
    expect(fs.readFileSync(target, "utf8")).toBe("data");
  });
  it("round-trips an empty directory", async () => {
    const manager = new SaveBackupManager();
    const manifest = await manager.createBackup({ sourcePath: dir("empty"), backupDir: dir("backups") });
    const targetPath = path.join(root, "restored");
    await manager.restoreBackup({ backupIdOrPath: manifest.archivePath, targetPath });
    expect(fs.readdirSync(targetPath)).toEqual([]);
  });
  it.each(["SymbolicLink", "Link", "CharacterDevice", "duplicate"] as const)("rejects checksum-consistent tar %s entries", async kind => {
    const { manager, manifest } = await backup();
    const header = new tar.Header({ path: "save.dat", type: kind === "duplicate" ? "File" : kind, linkpath: kind === "Link" || kind === "SymbolicLink" ? "../../outside" : undefined, mode: 0o600, size: 0 });
    header.encode();
    const archive = zlib.gzipSync(Buffer.concat([header.block!, ...(kind === "duplicate" ? [header.block!] : []), Buffer.alloc(1024)]));
    const malicious = { ...manifest, uncompressedBytes: 0, fileHashes: { "save.dat": crypto.createHash("sha256").update("").digest("hex") }, archiveSha256: crypto.createHash("sha256").update(archive).digest("hex") };
    fs.writeFileSync(manifest.archivePath, archive);
    fs.writeFileSync(manifest.archivePath.replace(/\.tar\.gz$/, ".manifest.json"), JSON.stringify(malicious));
    const targetPath = dir("target"); fs.writeFileSync(path.join(targetPath, "keep"), "keep");
    await expect(manager.restoreBackup({ backupIdOrPath: manifest.archivePath, targetPath })).rejects.toThrow(/Unsupported|Duplicate/);
    expect(fs.readdirSync(targetPath)).toEqual(["keep"]);
  });
  it("does not delete old files after an upload failure", async () => {
    const source = dir("source"); fs.writeFileSync(path.join(source, "new"), "new");
    const deleteFile = vi.fn();
    const sync = new DeltaSyncEngine({ listFiles: async () => new Map([["old", { relativePath: "old", sizeBytes: 3, sha256: "old" }]]), putFile: async () => { throw new Error("upload failed"); }, deleteFile });
    expect((await sync.syncDirectories(source, "remote")).success).toBe(false);
    expect(deleteFile).not.toHaveBeenCalled();
  });
  it("propagates remote listing failures and finalizes only the last chunk", async () => {
    const client = { listDirectory: vi.fn<AmpFileManagerClientLike["listDirectory"]>(async () => { throw new Error("offline"); }), readFileChunk: vi.fn(), writeFileChunk: vi.fn<AmpFileManagerClientLike["writeFileChunk"]>(async () => ({})), deleteRemotePath: vi.fn() };
    const transport = new AmpFileManagerTransport({ client, chunkSizeBytes: 2 });
    await expect(transport.listFiles("mods")).rejects.toThrow("offline");
    const file = path.join(root, "mod"); fs.writeFileSync(file, "abcde");
    await expect(transport.putFile(file, "mods", "mod")).rejects.toThrow("offline");
    expect(client.writeFileChunk).not.toHaveBeenCalled();
    client.listDirectory.mockResolvedValueOnce([]);
    await transport.putFile(file, "mods", "mod");
    expect(client.writeFileChunk.mock.calls.map(c => c[4])).toEqual([false, false, true]);
  });
  it("rejects truncated remote reads before accepting file hashes", async () => {
    const client = { listDirectory: async () => [{ Filename: "save", IsDirectory: false, SizeBytes: 10 }], readFileChunk: async () => ({ base64Data: "", bytesRead: 0 }), writeFileChunk: vi.fn(), deleteRemotePath: vi.fn() };
    await expect(new AmpFileManagerTransport({ client }).listFiles("world")).rejects.toThrow(/Truncated/);
  });
});
