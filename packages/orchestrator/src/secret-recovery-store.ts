import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { CredentialVault, atomicWriteFile, assertSafeTarget, registerRecoveryArtifact } from "@amp-manager/sync-engine";

type StoredSnapshot = ReturnType<CredentialVault["encryptSecret"]> & { version?: number };
/** Version 2 snapshots are bound to their own id: a ciphertext copied over another snapshot's file no longer decrypts. */
const BOUND_VERSION = 2;
const snapshotAad = (id: string) => `amp-manager-config-recovery:${id}`;

/** Keys are supplied externally; ciphertext artifacts never contain their decryption key. */
export class SecretRecoveryStore {
  private readonly memory = new Map<string, StoredSnapshot>();
  private readonly ephemeralKey = crypto.randomBytes(32);
  constructor(private readonly directory?: string) {}
  private vault(): CredentialVault {
    return new CredentialVault({ secretKey: this.directory ? process.env.AMP_CREDENTIALS_SECRET : this.ephemeralKey, salt: "amp-manager-config-recovery-v1" });
  }
  put(content: string, owner?: string): string {
    const id = crypto.randomUUID(), encrypted: StoredSnapshot = { version: BOUND_VERSION, ...this.vault().encryptSecret(content, snapshotAad(id)) };
    if (this.directory) { const file = assertSafeTarget(path.join(this.directory, `${id}.json`)); registerRecoveryArtifact(file, "snapshot", owner); atomicWriteFile(file, JSON.stringify(encrypted)); }
    else this.memory.set(id, encrypted);
    return id;
  }
  get(id: string): string {
    if (!/^[a-f0-9-]{36}$/.test(id)) throw new Error("Invalid recovery artifact ID");
    const encrypted: StoredSnapshot | undefined = this.directory ? JSON.parse(fs.readFileSync(assertSafeTarget(path.join(this.directory, `${id}.json`)), "utf8")) : this.memory.get(id);
    if (!encrypted || typeof encrypted !== "object") throw new Error("Recovery artifact unavailable");
    const { version, ...payload } = encrypted;
    // Snapshots written before the binding carry no version 2 marker and were encrypted without associated data.
    return version === BOUND_VERSION ? this.vault().decryptSecret(payload, snapshotAad(id)) : this.vault().decryptSecret(payload);
  }
}
