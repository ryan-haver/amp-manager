import { registerRecoveryArtifact, unregisterRecoveryArtifact } from "./recovery-storage.js";
import { acquireCoordinatedLock, operationStateRoot } from "./operation-coordinator.js";
import * as fs from "node:fs";
import os from "node:os";
import * as path from "node:path";
import * as crypto from "node:crypto";

export function safeRelativePath(value: string): string {
  if (typeof value !== "string" || !value || /[\\:\x00-\x1f]/.test(value) || path.posix.isAbsolute(value)) {
    throw new Error(`Unsafe relative path: ${value}`);
  }
  const parts = value.replace(/\/$/, "").split("/");
  if (parts.some(p => !p || p === "." || p === ".." || /[. ]$/.test(p) || /^(con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i.test(p))) {
    throw new Error(`Unsafe relative path: ${value}`);
  }
  return parts.join("/");
}

/**
 * Lexical roots that the operator or the OS controls: the home and temp directories, the state directory and
 * AMP_TRUSTED_ROOTS (path-delimiter separated). A link at or above one of them (macOS /var, a relocated home, a
 * mounted data volume) is part of the host layout, not something a managed tree can plant.
 */
function trustedRoots(): string[] {
  const roots = (process.env.AMP_TRUSTED_ROOTS ?? "").split(path.delimiter).map(root => root.trim()).filter(root => path.isAbsolute(root));
  for (const root of [() => os.homedir(), () => os.tmpdir(), operationStateRoot]) { try { roots.push(root()); } catch { /* no such directory on this host */ } }
  return roots.filter(Boolean).map(root => path.resolve(root));
}

/** Keep filesystem and recovery journal comparisons consistent across hosts. */
export function localPathIdentity(resolved: string): string {
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

export function assertSafeTarget(target: string): string {
  const resolved = path.resolve(target);
  if (resolved === path.parse(resolved).root) throw new Error("Filesystem roots cannot be mutation targets");
  const folded = localPathIdentity(resolved);
  // Components at or above the deepest trusted root that holds the target are exempt; everything below stays strict.
  let anchor = "";
  for (const root of trustedRoots().map(localPathIdentity)) {
    if (root.length > anchor.length && (folded === root || folded.startsWith(root.endsWith(path.sep) ? root : root + path.sep))) anchor = root;
  }
  let current = resolved;
  while (localPathIdentity(current) !== anchor) {
    try {
      if (fs.lstatSync(current).isSymbolicLink()) throw new Error(`Symbolic link in target path: ${current}; if it is an operator-controlled mount, list it (or the directory below it that holds the target) in AMP_TRUSTED_ROOTS`);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    }
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return resolved;
}

/** Resolve existing ancestors too, so alternate spellings cannot bypass containment. */
export function canonicalLocalPath(target: string): string {
  let existing = assertSafeTarget(target);
  const suffix: string[] = [];
  while (!fs.existsSync(existing)) {
    suffix.unshift(path.basename(existing));
    const parent = path.dirname(existing);
    if (parent === existing) throw new Error(`No accessible filesystem ancestor: ${target}`);
    existing = parent;
  }
  const canonical = path.join(fs.realpathSync.native(existing), ...suffix);
  return localPathIdentity(canonical);
}

export function assertDisjointLocalPaths(first: string, second: string): void {
  const a = canonicalLocalPath(first), b = canonicalLocalPath(second);
  const contains = (parent: string, child: string) => {
    const relative = path.relative(parent, child);
    return relative === "" || (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
  };
  if (contains(a, b) || contains(b, a)) throw new Error("Source and target paths must be disjoint; overlapping trees are unsafe");
}

export function atomicWriteFile(file: string, content: string | Buffer): void {
  assertSafeTarget(file);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.${crypto.randomUUID()}.tmp`;
  try {
    const fd = fs.openSync(temp, "wx", 0o600);
    try { fs.writeFileSync(fd, content); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    fs.renameSync(temp, file);
  } finally {
    if (fs.existsSync(temp)) fs.unlinkSync(temp);
  }
}

/** Exclusive cross-process lock. Stale locks require operator recovery, never automatic deletion. */
export const acquireOperationLock = acquireCoordinatedLock;

/**
 * Replace from a verified sibling staging directory, retaining old data if installation fails.
 * Resolves to the retained `.previous-*` path (journal it as `previousPath` to pin it), or undefined when nothing was retained.
 */
export async function replaceDirectory(staged: string, target: string, retainPrevious = true): Promise<string | undefined> {
  const resolved = assertSafeTarget(target);
  const source = assertSafeTarget(staged);
  assertDisjointLocalPaths(source, resolved);
  const previous = `${resolved}.previous-${crypto.randomUUID()}`;
  const existed = fs.existsSync(resolved);
  if (existed) {
    if (retainPrevious) registerRecoveryArtifact(previous, "previous");
    try { await fs.promises.rename(resolved, previous); }
    catch (err) { if (retainPrevious) unregisterRecoveryArtifact(previous); throw err; }
  }
  try { await fs.promises.rename(source, resolved); }
  catch (err) {
    if (existed) {
      try {
        await fs.promises.rename(previous, resolved);
      } catch (rollback) {
        // Even a disposable trial must preserve the original when both
        // renames fail. Keep its path visible for manual recovery.
        throw new AggregateError([err, rollback], `Replacement and rollback failed. Original retained at ${previous}`);
      }
      if (retainPrevious) unregisterRecoveryArtifact(previous);
    }
    throw err;
  }
  if (existed && !retainPrevious) { assertSafeTarget(previous); await fs.promises.rm(previous, { recursive: true, force: false }); return undefined; }
  // Default retains prior data. Disposable trials may discard it after verified replacement.
  return existed ? previous : undefined;
}

export function assertSafeObject(value: unknown): void {
  // Ancestors only: a shared (aliased) subtree is legal, a subtree that contains itself is not.
  const ancestors = new Set<object>();
  const visit = (item: unknown): void => {
    if (!item || typeof item !== "object") return;
    if (ancestors.has(item)) throw new Error("Unsupported cyclic structure: a value must not contain itself");
    ancestors.add(item);
    for (const [key, child] of Object.entries(item)) {
      if (key.split(".").some(p => ["__proto__", "prototype", "constructor"].includes(p))) {
        throw new Error(`Unsafe property path: ${key}`);
      }
      visit(child);
    }
    ancestors.delete(item);
  };
  visit(value);
}
