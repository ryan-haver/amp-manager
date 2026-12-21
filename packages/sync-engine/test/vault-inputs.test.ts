import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { CredentialVault } from "../src/credentials.js";

let root: string, storageDir: string, vault: CredentialVault;
const hostname = "server.invalid";
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "amp-vault-fixture-"));
  storageDir = path.join(root, "vault");
  vi.stubEnv("AMP_CREDENTIALS_DIR", storageDir);
  vi.stubEnv("AMP_CREDENTIALS_SECRET", "fixture-only");
  vault = new CredentialVault({ storageDir, secretKey: Buffer.alloc(32, 1) });
});
afterEach(() => {
  vi.unstubAllEnvs();
  fs.rmSync(root, { recursive: true, force: true });
});

it("round trips synthetic records through the supported constructor and context forms", () => {
  const writer = new CredentialVault(storageDir);
  const reader = new CredentialVault({ secretKey: Buffer.from("fixture-only") });
  const data = { hostname, username: "fixture", password: "example-value", port: 443, metadata: { local: true } };
  const file = writer.saveCredentials(data);
  expect(path.dirname(file)).toBe(storageDir);
  expect(fs.readFileSync(file, "utf8")).not.toContain(data.password);
  expect(reader.getCredentials(hostname)).toMatchObject(data);
  const context = Buffer.from("sample");
  const record = vault.encryptSecret("sample data", context);
  expect(vault.decryptSecret(record, context)).toBe("sample data");
  expect(vault.decryptSecret(record, "sample")).toBe("sample data");
});

it("validates inputs before creating the storage directory", () => {
  expect(() => new CredentialVault({ secretKey: Buffer.alloc(0) })).toThrow("requires");
  expect(() => vault.sanitizeHostname("   ")).toThrow("empty");
  expect(() => vault.sanitizeHostname("...")).toThrow("Invalid hostname");
  expect(() => vault.getCacheFilePath(null as never)).toThrow("empty");
  expect(() => vault.getCacheFilePath(" ")).toThrow("empty");
  expect(() => vault.saveCredentials("  ")).toThrow("hostname");
  expect(() => vault.saveCredentials(hostname)).toThrow("username");
  expect(() => vault.saveCredentials(hostname, "  ")).toThrow("username");
  for (const port of [0, -1, 65536, NaN, 3.5]) {
    expect(() => vault.saveCredentials(hostname, "fixture", "value", { port })).toThrow("port");
  }
  expect(vault.listSavedServers()).toEqual([]);
  expect(fs.existsSync(storageDir)).toBe(false);
});

it("does not discard an unreadable legacy record during a new save", () => {
  fs.mkdirSync(storageDir);
  const legacy = path.join(storageDir, hostname + ".cred.json");
  fs.writeFileSync(legacy, "{broken");
  const file = vault.saveCredentials(hostname, "fixture", "sample");
  expect(fs.readFileSync(legacy, "utf8")).toBe("{broken");
  expect(vault.removeCredentials(hostname)).toBe(true);
  expect(fs.existsSync(legacy)).toBe(true);
  fs.mkdirSync(file);
  expect(() => vault.getCredentials(hostname)).toThrow();
});

it("prefers current filenames in either listing order and dates undated summaries consistently", () => {
  const current = vault.saveCredentials(hostname, "current", "example");
  const record = JSON.parse(fs.readFileSync(current, "utf8"));
  for (const stem of ["aaa", "zzz"]) {
    fs.writeFileSync(path.join(storageDir, stem + ".cred.json"), JSON.stringify({ ...record, username: "legacy" }));
  }
  fs.mkdirSync(path.join(storageDir, "nested.cred.json"));
  fs.writeFileSync(path.join(storageDir, "other.txt"), "ignored");
  expect(vault.listSavedServers()).toMatchObject([{ filePath: current, username: "current" }]);
  fs.writeFileSync(current, JSON.stringify({ ...record, updatedAt: undefined }));
  expect(vault.listSavedServers()).toMatchObject([{ filePath: current, updatedAt: new Date(0).toISOString() }]);
});
