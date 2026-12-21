import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import crypto from "node:crypto";
import { AsyncLocalStorage } from "node:async_hooks";
import { assertSafeTarget, atomicWriteFile, canonicalLocalPath } from "./safety.js";

const key = Symbol.for("amp-manager.operation-context.v1");
const leaseKey = Symbol.for("amp-manager.operation-leases.v1");
const globals = globalThis as unknown as Record<symbol, unknown>;
const context = (globals[key] ??= new AsyncLocalStorage<string>()) as AsyncLocalStorage<string>;
interface Lease { count: number; release: () => void }
/**
 * Nested same-owner acquisitions share the outer lease instead of taking a second one. They are counted per lock
 * record token (never per path: an operator release followed by a re-acquire reuses the path) and kept on a global
 * symbol like the context, so a second loaded copy of this module cannot bypass the count.
 */
const leases = (globals[leaseKey] ??= new Map<string, Lease>()) as Map<string, Lease>;
export function withOperationContext<T>(fn: () => T): T {
  return context.getStore() ? fn() : context.run(crypto.randomUUID(), fn);
}
export function operationToken(): string { return context.getStore() ?? crypto.randomUUID(); }
/** Lexical state directory. assertSafeTarget treats it as a trusted anchor, so this must never call assertSafeTarget. */
export function operationStateRoot(): string { return path.resolve(process.env.AMP_STATE_DIR || path.join(os.homedir(), ".amp-manager")); }
export function operationStateDir(): string { return assertSafeTarget(operationStateRoot()); }
interface Lock { owner: string; token: string; target: string; lock: string; pid: number; createdAt: string }
function contains(a: string, b: string): boolean {
  const rel = path.relative(a, b);
  return !rel || (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}
const errorCode = (error: unknown): string => (error as NodeJS.ErrnoException)?.code ?? "";
const errorText = (error: unknown): string => error instanceof Error ? error.message : String(error);

/**
 * Serializes registry changes across processes; stale gates and leases require explicit recovery.
 * `undo` reverts what `fn` created when the gate cannot be removed afterwards, so a failed acquisition never
 * leaves a lease nobody holds a release for.
 */
function registryTransaction<T>(fn: (directory: string) => T, undo?: () => void): T {
  const directory = assertSafeTarget(path.join(operationStateDir(), "operation-locks"));
  fs.mkdirSync(directory, { recursive: true });
  const gate = path.join(directory, ".gate");
  const deadline = Date.now() + 2000;
  while (true) {
    let fd: number;
    try { fd = fs.openSync(gate, "wx", 0o600); }
    catch (error) {
      // EPERM/EACCES is how Windows reports a gate that is pending deletion. This gate is someone else's: never unlink it here.
      if (!["EEXIST", "EPERM", "EACCES"].includes(errorCode(error))) throw error;
      if (Date.now() >= deadline) throw new Error(`Operation registry locked: ${gate}; inspect the owning process before recovery`);
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
      continue;
    }
    // The gate is ours from here on, so a failed owner note must not leave it behind for every other operation.
    try { try { fs.writeFileSync(fd, String(process.pid)); } finally { fs.closeSync(fd); } }
    catch (error) { try { fs.unlinkSync(gate); } catch { /* the original failure is the one to report */ } throw error; }
    break;
  }
  let value: T;
  try { value = fn(directory); }
  catch (error) { try { fs.unlinkSync(gate); } catch { /* never mask the operation's own failure */ } throw error; }
  try { fs.unlinkSync(gate); }
  catch (error) {
    try { undo?.(); } catch { /* the stuck gate is the failure to report */ }
    throw new Error(`Operation registry gate could not be removed (${errorCode(error) || errorText(error)}): ${gate}; inspect the owning process before removing it`, { cause: error });
  }
  return value;
}

function readRegistryRecord(file: string): Lock {
  let record: Lock;
  try { record = JSON.parse(fs.readFileSync(file, "utf8")) as Lock; }
  catch (error) { throw new Error(`Invalid operation registry record ${file}: ${errorText(error)}; manual recovery required`); }
  if (!record || !record.target || !record.owner || !record.lock) throw new Error(`Invalid operation registry record ${file}; manual recovery required`);
  return record;
}

/** One idempotent release per acquisition; the lease itself is released when the last holder lets go. */
function holdLease(token: string): () => void {
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const lease = leases.get(token);
    if (!lease || --lease.count > 0) return;
    leases.delete(token);
    lease.release();
  };
}

export function acquireCoordinatedLock(target: string): () => void {
  const resolved = canonicalLocalPath(target), owner = operationToken();
  let created: { lock: string; file: string; token: string } | undefined, shared: Lease | undefined;
  return registryTransaction(directory => {
    for (const name of fs.readdirSync(directory).filter(name => name.endsWith(".json"))) {
      const record = readRegistryRecord(path.join(directory, name));
      // A deleted legacy sibling lease is an explicit operator release, never a PID timeout.
      if (!fs.existsSync(record.lock)) { fs.unlinkSync(path.join(directory, name)); continue; }
      if (contains(record.target, resolved) || contains(resolved, record.target)) {
        if (record.owner !== owner) throw new Error(`Operation locked: ${record.target}; inspect recovery journal before releasing it`);
        if (contains(record.target, resolved)) {
          const lease = leases.get(record.token);
          if (!lease) return () => {};
          lease.count++; shared = lease;
          return holdLease(record.token);
        }
      }
    }
    const lock = assertSafeTarget(`${resolved}.amp-operation.lock`);
    // Honor locks made by a previous process/version at an ancestor too.
    for (let parent = path.dirname(resolved); parent !== path.dirname(parent); parent = path.dirname(parent)) {
      const ancestorLock = `${parent}.amp-operation.lock`;
      if (fs.existsSync(ancestorLock)) {
        let prior: Lock | undefined;
        try { prior = JSON.parse(fs.readFileSync(ancestorLock, "utf8")) as Lock; }
        catch { throw new Error(`Operation locked (unreadable lock): ${ancestorLock}`); }
        if (prior?.owner !== owner) throw new Error(`Operation locked: ${parent}`);
      }
    }
    fs.mkdirSync(path.dirname(lock), { recursive: true });
    const record: Lock = { owner, token: crypto.randomUUID(), target: resolved, lock, pid: process.pid, createdAt: new Date().toISOString() };
    const file = path.join(directory, `${crypto.createHash("sha256").update(resolved).digest("hex")}.json`);
    if (fs.existsSync(file)) throw new Error(`Invalid operation registry record ${file}; manual recovery required`);
    let fd: number;
    try { fd = fs.openSync(lock, "wx", 0o600); }
    catch (error) { if (errorCode(error) === "EEXIST") throw new Error(`Operation locked: ${lock}`); throw error; }
    try {
      // Close before any cleanup: an open handle can make the unlink fail and leave an empty lease behind.
      try { fs.writeFileSync(fd, JSON.stringify(record)); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
      // Atomic, so a crash cannot leave a truncated record that fails every later acquisition.
      atomicWriteFile(file, JSON.stringify(record));
    } catch (error) { try { fs.unlinkSync(lock); } catch { /* keep the original failure */ } throw error; }
    created = { lock, file, token: record.token };
    leases.set(record.token, { count: 1, release: () => registryTransaction(() => {
      let stored: Lock | undefined;
      try { stored = JSON.parse(fs.readFileSync(lock, "utf8")) as Lock; }
      catch (error) { if (errorCode(error) !== "ENOENT") throw error; }
      if (stored) {
        if (stored.token !== record.token) throw new Error(`Lock ownership changed: ${lock}`);
        fs.unlinkSync(lock);
        try { fs.unlinkSync(file); } catch (error) { if (errorCode(error) !== "ENOENT") throw error; }
        return;
      }
      // The operator removed the sibling lease (the documented release). The registry name may already belong to
      // a newer owner, so only a record that still carries our token goes with it.
      try { if ((JSON.parse(fs.readFileSync(file, "utf8")) as Lock)?.token === record.token) fs.unlinkSync(file); }
      catch { /* missing or unreadable: the next acquisition reconciles or reports it */ }
    }) });
    return holdLease(record.token);
  }, () => {
    if (shared) shared.count--;
    if (!created) return;
    leases.delete(created.token);
    for (const leftover of [created.lock, created.file]) { try { fs.unlinkSync(leftover); } catch { /* best effort */ } }
  });
}

export function acquireInstanceOperation(apiUrl: string, instanceId: string): () => void {
  if (!apiUrl || !instanceId) throw new Error("Instance coordination requires an API URL and instance ID");
  const url = new URL(apiUrl); url.hash = ""; url.search = "";
  const identity = `${url.toString().replace(/\/+$/, "")}\n${instanceId}`;
  const id = crypto.createHash("sha256").update(identity).digest("hex");
  return acquireCoordinatedLock(path.join(operationStateDir(), "instance-locks", id));
}

export async function withPathOperation<T>(target: string, fn: () => Promise<T>): Promise<T> {
  return withOperationContext(async () => { const release = acquireCoordinatedLock(target); try { return await fn(); } finally { release(); } });
}
