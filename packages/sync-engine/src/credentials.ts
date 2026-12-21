import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { atomicWriteFile } from "./safety.js";

export interface StoredCredential {
  hostname: string;
  username: string;
  password: string;
  port?: number;
  updatedAt: string;
  metadata?: Record<string, unknown>;
}

export interface CredentialEnvelope {
  /** 2 binds hostname, username and port to the ciphertext; 1 (or absent) is the legacy unbound form, still readable. */
  version: 1 | 2;
  hostname: string;
  username: string;
  port?: number;
  iv: string;
  authTag: string;
  ciphertext: string;
  updatedAt: string;
  metadata?: Record<string, unknown>;
}

export interface SavedServerSummary {
  hostname: string;
  username: string;
  port?: number;
  updatedAt: string;
  filePath: string;
  metadata?: Record<string, unknown>;
}

export interface CredentialVaultOptions {
  /**
   * Directory where encrypted `.cred.json` files are stored.
   * Defaults to `~/.amp-manager/credentials` or `AMP_CREDENTIALS_DIR`.
   */
  storageDir?: string;
  /**
   * Optional explicit encryption secret or 32-byte key.
   * Required unless AMP_CREDENTIALS_SECRET is set. Machine metadata is not a secret.
   */
  secretKey?: string | Buffer;
  /**
   * Optional salt used for key derivation.
   */
  salt?: string;
}

const DEFAULT_SALT = "amp-manager-v4-credential-vault-salt";
const ENVELOPE_AAD_LABEL = "amp-manager.credential-envelope.v2";
const GCM_IV_BYTES = 12;
const GCM_TAG_BYTES = 16;

/**
 * Cross-platform AES-256-GCM encrypted credential storage replacing Windows-only DPAPI SecureString files.
 */
export class CredentialVault {
  private readonly storageDir: string;
  private readonly key: Buffer;

  constructor(options?: CredentialVaultOptions | string) {
    const resolvedOptions: CredentialVaultOptions =
      typeof options === "string" ? { storageDir: options } : options ?? {};

    this.storageDir =
      resolvedOptions.storageDir ??
      process.env.AMP_CREDENTIALS_DIR ??
      path.join(os.homedir(), ".amp-manager", "credentials");

    const salt = resolvedOptions.salt ?? DEFAULT_SALT;
    this.key = this.deriveKey(resolvedOptions.secretKey ?? process.env.AMP_CREDENTIALS_SECRET, salt);
  }

  private deriveKey(secretKey: string | Buffer | undefined, salt: string): Buffer {
    if (Buffer.isBuffer(secretKey) && secretKey.length > 0) {
      if (secretKey.length === 32) {
        return Buffer.from(secretKey);
      }
      return crypto.scryptSync(secretKey, salt, 32);
    }

    if (typeof secretKey === "string" && secretKey.length > 0) {
      return crypto.scryptSync(secretKey, salt, 32);
    }

    throw new Error("CredentialVault requires secretKey or AMP_CREDENTIALS_SECRET. Re-enter credentials stored with the legacy machine-derived key.");
  }

  /**
   * Sanitizes a hostname or server identifier into a safe filename stem.
   */
  public sanitizeHostname(hostname: string): string {
    const trimmed = hostname.trim();
    if (!trimmed) {
      throw new Error("Hostname cannot be empty");
    }
    const sanitized = trimmed
      .replace(/\.\.+/g, "_")
      .replace(/[^a-zA-Z0-9._-]/g, "_")
      .replace(/_+/g, "_")
      .replace(/^[._-]+|[._-]+$/g, "");

    if (!sanitized) {
      throw new Error(`Invalid hostname after sanitization: "${hostname}"`);
    }
    return sanitized;
  }

  /**
   * Identity of a stored host: trimmed and case-folded, so every spelling of one host shares one entry.
   */
  private hostnameKey(hostname: string): string {
    const key = typeof hostname === "string" ? hostname.trim().toLowerCase() : "";
    if (!key) {
      throw new Error("Hostname cannot be empty");
    }
    return key;
  }

  /**
   * Returns the full path to the encrypted credential file for a given hostname.
   * The stem stays readable; the hash of the hostname key keeps hosts apart that sanitize to the same stem.
   */
  public getCacheFilePath(hostname: string): string {
    const key = this.hostnameKey(hostname);
    const digest = crypto.createHash("sha256").update(key).digest("hex").slice(0, 16);
    return path.join(this.storageDir, `${this.sanitizeHostname(key).slice(0, 100)}-${digest}.cred.json`);
  }

  /**
   * File name used before the hash suffix existed. Distinct hosts can share it, so its content decides whose it is.
   */
  private legacyFilePath(hostname: string): string {
    return path.join(this.storageDir, `${this.sanitizeHostname(hostname)}.cred.json`);
  }

  private envelopeAad(hostnameKey: string, username: unknown, port: unknown): string {
    return `${ENVELOPE_AAD_LABEL}\n${JSON.stringify([hostnameKey, username, port ?? null])}`;
  }

  /**
   * Reads an envelope file. Returns undefined when there is none; a file that is torn or not an envelope is an error.
   */
  private readEnvelope(filePath: string): CredentialEnvelope | undefined {
    let raw: string;
    try {
      raw = fs.readFileSync(filePath, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return undefined;
      }
      throw error;
    }
    try {
      const envelope = JSON.parse(raw) as CredentialEnvelope;
      if (!envelope || [envelope.hostname, envelope.username, envelope.iv, envelope.authTag, envelope.ciphertext].some((field) => typeof field !== "string")) {
        throw new Error("missing envelope fields");
      }
      return envelope;
    } catch {
      throw new Error(`Credential file is unreadable or corrupt: ${filePath}`);
    }
  }

  /**
   * The legacy-named file, but only when it holds this host's credentials.
   */
  private ownLegacyFile(hostname: string): string | undefined {
    const legacyPath = this.legacyFilePath(hostname);
    try {
      const envelope = this.readEnvelope(legacyPath);
      return envelope && this.hostnameKey(envelope.hostname) === this.hostnameKey(hostname) ? legacyPath : undefined;
    } catch {
      return undefined;
    }
  }

  /**
   * Encrypts a plaintext string using AES-256-GCM. `aad` binds context to the ciphertext: decryption needs the same value.
   */
  public encryptSecret(plaintext: string, aad?: string | Buffer): { iv: string; authTag: string; ciphertext: string } {
    const iv = crypto.randomBytes(GCM_IV_BYTES);
    const cipher = crypto.createCipheriv("aes-256-gcm", this.key, iv, { authTagLength: GCM_TAG_BYTES });
    if (aad !== undefined) {
      cipher.setAAD(typeof aad === "string" ? Buffer.from(aad, "utf8") : aad);
    }
    const encrypted = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
    const authTag = cipher.getAuthTag();

    return {
      iv: iv.toString("base64"),
      authTag: authTag.toString("base64"),
      ciphertext: encrypted.toString("base64"),
    };
  }

  /**
   * Decrypts an AES-256-GCM payload back to plaintext. Pass the `aad` it was encrypted with, if any.
   */
  public decryptSecret(payload: { iv: string; authTag: string; ciphertext: string }, aad?: string | Buffer): string {
    if (!payload || [payload.iv, payload.authTag, payload.ciphertext].some((field) => typeof field !== "string")) {
      throw new Error("Invalid encrypted payload: iv, authTag and ciphertext are required");
    }
    const iv = Buffer.from(payload.iv, "base64");
    const authTag = Buffer.from(payload.authTag, "base64");
    const ciphertext = Buffer.from(payload.ciphertext, "base64");
    // Never rely on the runtime for these: a shortened tag weakens authentication on runtimes that accept it.
    if (iv.length !== GCM_IV_BYTES) {
      throw new Error(`Invalid encrypted payload: AES-256-GCM IV must be ${GCM_IV_BYTES} bytes`);
    }
    if (authTag.length !== GCM_TAG_BYTES) {
      throw new Error(`Invalid encrypted payload: AES-256-GCM authentication tag must be ${GCM_TAG_BYTES} bytes`);
    }

    const decipher = crypto.createDecipheriv("aes-256-gcm", this.key, iv, { authTagLength: GCM_TAG_BYTES });
    if (aad !== undefined) {
      decipher.setAAD(typeof aad === "string" ? Buffer.from(aad, "utf8") : aad);
    }
    decipher.setAuthTag(authTag);
    const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    return decrypted.toString("utf8");
  }

  /**
   * Encrypts and saves credentials for a hostname.
   */
  public saveCredentials(
    hostnameOrInput:
      | string
      | {
          hostname: string;
          username: string;
          password: string;
          port?: number;
          metadata?: Record<string, unknown>;
        },
    username?: string,
    password?: string,
    extra?: { port?: number; metadata?: Record<string, unknown> }
  ): string {
    let targetHost: string;
    let targetUser: string;
    let targetPass: string;
    let port: number | undefined;
    let metadata: Record<string, unknown> | undefined;

    if (typeof hostnameOrInput === "object" && hostnameOrInput !== null) {
      targetHost = hostnameOrInput.hostname;
      targetUser = hostnameOrInput.username;
      targetPass = hostnameOrInput.password;
      port = hostnameOrInput.port;
      metadata = hostnameOrInput.metadata;
    } else {
      targetHost = hostnameOrInput;
      targetUser = username ?? "";
      targetPass = password ?? "";
      port = extra?.port;
      metadata = extra?.metadata;
    }

    if (!targetHost || !targetHost.trim()) {
      throw new Error("hostname is required to save credentials");
    }
    if (typeof targetUser !== "string" || !targetUser.trim()) {
      throw new Error("username is required to save credentials");
    }

    if (port !== undefined && (!Number.isInteger(port) || port < 1 || port > 65535)) {
      throw new Error("Credential port must be an integer from 1 to 65535");
    }
    const filePath = this.getCacheFilePath(targetHost);
    const encrypted = this.encryptSecret(targetPass, this.envelopeAad(this.hostnameKey(targetHost), targetUser, port));

    const envelope: CredentialEnvelope = {
      version: 2,
      hostname: targetHost.trim(),
      username: targetUser,
      port,
      iv: encrypted.iv,
      authTag: encrypted.authTag,
      ciphertext: encrypted.ciphertext,
      updatedAt: new Date().toISOString(),
      metadata,
    };

    atomicWriteFile(filePath, JSON.stringify(envelope, null, 2));
    // Upgrade in place: the legacy-named copy goes, unless it belongs to another host that shares the name.
    const legacyPath = this.ownLegacyFile(targetHost);
    if (legacyPath) {
      fs.unlinkSync(legacyPath);
    }

    return filePath;
  }

  /**
   * Retrieves and decrypts credentials for a hostname, or returns null if none are stored.
   * A stored file that is torn, tampered with or bound to another host is an error, never "not found".
   */
  public getCredentials(hostname: string): StoredCredential | null {
    const key = this.hostnameKey(hostname);
    const filePath = this.getCacheFilePath(hostname);
    let envelope = this.readEnvelope(filePath);
    if (envelope) {
      if (this.hostnameKey(envelope.hostname) !== key) {
        throw new Error(`Credential file does not belong to the requested host: ${filePath}`);
      }
    } else {
      // Legacy name: another host may own it (same sanitized stem), in which case this host has nothing stored.
      envelope = this.readEnvelope(this.legacyFilePath(hostname));
      if (!envelope || this.hostnameKey(envelope.hostname) !== key) {
        return null;
      }
    }

    if (envelope.version !== undefined && envelope.version !== 1 && envelope.version !== 2) {
      throw new Error(`Unsupported credential envelope version: ${String(envelope.version)}`);
    }
    const password = this.decryptSecret(
      {
        iv: envelope.iv,
        authTag: envelope.authTag,
        ciphertext: envelope.ciphertext,
      },
      envelope.version === 2 ? this.envelopeAad(key, envelope.username, envelope.port) : undefined
    );

    return {
      hostname: envelope.hostname,
      username: envelope.username,
      password,
      port: envelope.port,
      updatedAt: envelope.updatedAt,
      metadata: envelope.metadata,
    };
  }

  /**
   * Deletes stored credentials for a hostname. Returns true if a file was removed.
   */
  public removeCredentials(hostname: string): boolean {
    let removed = false;
    for (const filePath of [this.getCacheFilePath(hostname), this.ownLegacyFile(hostname)]) {
      if (filePath && fs.existsSync(filePath)) {
        fs.unlinkSync(filePath);
        removed = true;
      }
    }
    return removed;
  }

  /**
   * Lists all saved servers in the vault without exposing decrypted passwords.
   */
  public listSavedServers(): SavedServerSummary[] {
    if (!fs.existsSync(this.storageDir)) {
      return [];
    }

    const entries = fs.readdirSync(this.storageDir, { withFileTypes: true });
    // One entry per host: a legacy-named copy that has not been upgraded yet is shadowed by the current file.
    const byHost = new Map<string, SavedServerSummary>();

    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith(".cred.json")) {
        continue;
      }

      const fullPath = path.join(this.storageDir, entry.name);
      try {
        const raw = fs.readFileSync(fullPath, "utf8");
        const envelope = JSON.parse(raw) as Partial<CredentialEnvelope>;
        if (typeof envelope.hostname === "string" && typeof envelope.username === "string") {
          const key = this.hostnameKey(envelope.hostname);
          if (!byHost.has(key) || fullPath === this.getCacheFilePath(envelope.hostname)) {
            byHost.set(key, {
              hostname: envelope.hostname,
              username: envelope.username,
              port: envelope.port,
              updatedAt: envelope.updatedAt ?? new Date(0).toISOString(),
              filePath: fullPath,
              metadata: envelope.metadata,
            });
          }
        }
      } catch {
        // Ignore malformed files in directory
      }
    }

    return [...byHost.values()].sort((a, b) => a.hostname.localeCompare(b.hostname));
  }
}
