import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CredentialVault } from "../src/index.js";

describe("review #21: CredentialVault binding, file identity and atomic storage", () => {
  let root: string; let storageDir: string; let vault: CredentialVault;
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "amp-review-vault-"));
    storageDir = path.join(root, "creds"); vault = new CredentialVault({ storageDir, secretKey: "review-fixture-secret" });
  });
  afterEach(() => { fs.rmSync(root, { recursive: true, force: true }); });
  const read = (file: string) => JSON.parse(fs.readFileSync(file, "utf8"));
  const rewrite = (file: string, change: (envelope: Record<string, unknown>) => Record<string, unknown>) => fs.writeFileSync(file, JSON.stringify(change(read(file))));
  const legacyFile = (stem: string) => path.join(storageDir, `${stem}.cred.json`);
  /** A file exactly as the previous version wrote it: version 1, no bound context, bare sanitized name. */
  const writeLegacy = (stem: string, hostname: string, username: string, password: string, version: number | undefined = 1) => {
    fs.mkdirSync(storageDir, { recursive: true });
    fs.writeFileSync(legacyFile(stem), JSON.stringify({ version, hostname, username, port: 8080, ...vault.encryptSecret(password), updatedAt: new Date(0).toISOString() }, null, 2));
    return legacyFile(stem);
  };

  it("stores a version 2 envelope atomically under a hashed, readable file name", () => {
    const file = vault.saveCredentials("AMP.Example.com", "admin", "s3cret", { port: 8080, metadata: { env: "prod" } });
    expect(path.basename(file)).toMatch(/^amp\.example\.com-[0-9a-f]{16}\.cred\.json$/);
    expect(read(file)).toMatchObject({ version: 2, hostname: "AMP.Example.com", username: "admin", port: 8080 });
    expect(fs.readFileSync(file, "utf8")).not.toContain("s3cret"); expect(fs.readdirSync(storageDir)).toEqual([path.basename(file)]);
    expect(vault.getCredentials(" amp.example.COM ")).toMatchObject({ hostname: "AMP.Example.com", username: "admin", password: "s3cret", port: 8080, metadata: { env: "prod" } });
    expect(path.basename(vault.getCacheFilePath("CON"))).toMatch(/^con-[0-9a-f]{16}\.cred\.json$/);
  });
  it("rejects a ciphertext transplanted from another host's entry", () => {
    const prod = vault.saveCredentials("prod.example", "admin", "PROD-PASSWORD", { port: 8080 });
    const evil = vault.saveCredentials("evil.example", "admin", "whatever", { port: 8080 });
    const stolen = read(prod);
    rewrite(evil, envelope => ({ ...envelope, iv: stolen.iv, authTag: stolen.authTag, ciphertext: stolen.ciphertext }));
    expect(() => vault.getCredentials("evil.example")).toThrow();
    fs.copyFileSync(prod, evil);
    expect(() => vault.getCredentials("evil.example")).toThrow(/does not belong to the requested host/);
    expect(vault.getCredentials("prod.example")?.password).toBe("PROD-PASSWORD");
  });
  it("rejects edited envelope metadata and a downgrade to the unbound version", () => {
    const file = vault.saveCredentials("prod.example", "admin", "PROD-PASSWORD", { port: 8080 });
    const original = fs.readFileSync(file, "utf8");
    for (const change of [{ username: "root" }, { port: 4444 }, { port: undefined }, { version: 1 }, { version: undefined }, { hostname: "attacker.example" }, { version: 3 }]) {
      rewrite(file, envelope => ({ ...envelope, ...change }));
      expect(() => vault.getCredentials("prod.example"), JSON.stringify(change)).toThrow();
      fs.writeFileSync(file, original);
    }
    expect(vault.getCredentials("prod.example")?.password).toBe("PROD-PASSWORD");
  });
  it("keeps hosts apart that sanitize to the same stem", () => {
    const first = vault.saveCredentials("https://10.0.0.1:8080", "alice", "alice-pw"), second = vault.saveCredentials("https://10.0.0.1/8080", "bob", "bob-pw");
    expect(first).not.toBe(second); expect(fs.readdirSync(storageDir)).toHaveLength(2);
    expect(vault.getCredentials("https://10.0.0.1:8080")).toMatchObject({ username: "alice", password: "alice-pw" });
    expect(vault.getCredentials("https://10.0.0.1/8080")).toMatchObject({ username: "bob", password: "bob-pw" });
    expect(vault.removeCredentials("https://10.0.0.1/8080")).toBe(true);
    expect(vault.getCredentials("https://10.0.0.1:8080")?.username).toBe("alice"); expect(vault.getCredentials("https://10.0.0.1/8080")).toBeNull();
    for (const [left, right] of [["host.example", "host.example."], ["a b", "a_b"], ["::1", "1"]]) expect(vault.getCacheFilePath(left)).not.toBe(vault.getCacheFilePath(right));
  });
  it("treats case variants of a hostname as one entry on every platform", () => {
    vault.saveCredentials("Server", "upper", "pw-upper"); vault.saveCredentials("server", "lower", "pw-lower");
    expect(fs.readdirSync(storageDir)).toHaveLength(1);
    expect(vault.getCredentials("SERVER")).toMatchObject({ username: "lower", password: "pw-lower" }); expect(vault.listSavedServers()).toHaveLength(1);
  });
  it("still reads a legacy version 1 file and upgrades it on the next save", () => {
    const legacy = writeLegacy("amp.example.com", "amp.example.com", "admin", "legacy-pw");
    expect(vault.getCredentials("amp.example.com")).toMatchObject({ username: "admin", password: "legacy-pw", port: 8080 });
    expect(fs.existsSync(legacy)).toBe(true);
    expect(vault.listSavedServers().map(item => item.filePath)).toEqual([legacy]);
    const upgraded = vault.saveCredentials("amp.example.com", "admin", "new-pw", { port: 8080 });
    expect(fs.existsSync(legacy)).toBe(false); expect(read(upgraded).version).toBe(2);
    expect(vault.getCredentials("amp.example.com")?.password).toBe("new-pw"); expect(vault.listSavedServers()).toHaveLength(1);
    const unversioned = writeLegacy("old.example", "old.example", "admin", "older-pw", undefined);
    expect(vault.getCredentials("old.example")?.password).toBe("older-pw");
    expect(vault.removeCredentials("old.example")).toBe(true); expect(fs.existsSync(unversioned)).toBe(false);
  });
  it("never reads, replaces or removes a legacy file that belongs to a colliding host", () => {
    const legacy = writeLegacy("https_10.0.0.1_8080", "https://10.0.0.1/8080", "bob", "bob-pw");
    expect(vault.getCredentials("https://10.0.0.1:8080")).toBeNull();
    expect(vault.removeCredentials("https://10.0.0.1:8080")).toBe(false);
    vault.saveCredentials("https://10.0.0.1:8080", "alice", "alice-pw");
    expect(fs.existsSync(legacy)).toBe(true);
    expect(vault.getCredentials("https://10.0.0.1/8080")).toMatchObject({ username: "bob", password: "bob-pw" });
    expect(vault.getCredentials("https://10.0.0.1:8080")).toMatchObject({ username: "alice", password: "alice-pw" });
    expect(vault.listSavedServers().map(item => item.username).sort()).toEqual(["alice", "bob"]);
  });
  it("rejects a shortened authentication tag and a wrong-length IV explicitly", () => {
    const sealed = vault.encryptSecret("secret");
    const cut = (value: string, bytes: number) => Buffer.from(value, "base64").subarray(0, bytes).toString("base64");
    for (const bytes of [15, 12, 8, 4, 0]) expect(() => vault.decryptSecret({ ...sealed, authTag: cut(sealed.authTag, bytes) }), `tag ${bytes}`).toThrow(/authentication tag must be 16 bytes/);
    expect(() => vault.decryptSecret({ ...sealed, authTag: Buffer.concat([Buffer.from(sealed.authTag, "base64"), Buffer.alloc(1)]).toString("base64") })).toThrow(/authentication tag must be 16 bytes/);
    for (const bytes of [16, 8, 0]) expect(() => vault.decryptSecret({ ...sealed, iv: Buffer.alloc(bytes, 1).toString("base64") }), `iv ${bytes}`).toThrow(/IV must be 12 bytes/);
    expect(() => vault.decryptSecret({ iv: sealed.iv, authTag: sealed.authTag } as never)).toThrow(/Invalid encrypted payload/);
    const file = vault.saveCredentials("tag.example", "admin", "pw");
    rewrite(file, envelope => ({ ...envelope, authTag: cut(String(envelope.authTag), 4) }));
    expect(() => vault.getCredentials("tag.example")).toThrow(/authentication tag must be 16 bytes/);
  });
  it("binds optional context to a secret while blobs written without it stay readable", () => {
    const bound = vault.encryptSecret("config body", "snapshot-1");
    expect(vault.decryptSecret(bound, "snapshot-1")).toBe("config body"); expect(vault.decryptSecret(bound, Buffer.from("snapshot-1"))).toBe("config body");
    expect(() => vault.decryptSecret(bound, "snapshot-2")).toThrow(); expect(() => vault.decryptSecret(bound)).toThrow();
    // The shape SecretRecoveryStore persists: no context, plus a version marker.
    const stored = JSON.parse(JSON.stringify({ version: 1, ...vault.encryptSecret("config body") }));
    expect(vault.decryptSecret(stored)).toBe("config body"); expect(() => vault.decryptSecret(stored, "snapshot-1")).toThrow();
  });
  it("reports a torn credential file instead of pretending nothing is stored", () => {
    const file = vault.saveCredentials("torn.example", "admin", "pw"); vault.saveCredentials("fine.example", "admin", "pw");
    for (const content of ["", fs.readFileSync(file, "utf8").slice(0, 60), "{\"hostname\":\"torn.example\"}", "null"]) {
      fs.writeFileSync(file, content);
      let message = ""; try { vault.getCredentials("torn.example"); } catch (error) { message = (error as Error).message; }
      expect(message, content).toBe(`Credential file is unreadable or corrupt: ${file}`);
    }
    expect(vault.listSavedServers().map(item => item.hostname)).toEqual(["fine.example"]);
    expect(vault.getCredentials("absent.example")).toBeNull();
    vault.saveCredentials("torn.example", "admin", "restored");
    expect(vault.getCredentials("torn.example")?.password).toBe("restored");
  });
});
