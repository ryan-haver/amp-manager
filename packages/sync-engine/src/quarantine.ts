import * as fs from "node:fs";
import * as path from "node:path";
import type { ConflictResolutionPolicy, GameFamilyId, ModOrPluginMetadata } from "@amp-manager/types";
import { withPathOperation } from "./operation-coordinator.js";
import { hashQuarantineEntry, restoreQuarantineJournal } from "./quarantine-recovery.js";
import { assertSafeTarget, atomicWriteFile, canonicalLocalPath, safeRelativePath } from "./safety.js";

export const QUARANTINE_MANIFEST_FILENAME = ".resolution-manifest.json";
const DEFAULT_QUARANTINE_DIRNAME = "CONFLICTS";
const QUARANTINE_ERROR_CODE = "AMP_QUARANTINE_FAILED";

/**
 * A duplicate policy may move all but one copy. Leave incomplete groups for a
 * fresh scan if any source disappeared, aliases another or has no known version.
 */
export function createDuplicateLookup(mods: readonly ModOrPluginMetadata[]) {
  const byPath = new Map(mods.map(mod => [path.resolve(mod.filePath), mod]));
  return (files: readonly string[]): ModOrPluginMetadata[] => {
    if (files.length < 2) return [];
    const copies: ModOrPluginMetadata[] = [];
    const seen = new Set<string>();
    for (const file of files) {
      const mod = byPath.get(path.resolve(file));
      if (typeof mod?.version !== "string" || !mod.version.trim() || !fs.existsSync(file)) return [];
      const key = canonicalLocalPath(file);
      if (seen.has(key)) return [];
      seen.add(key);
      copies.push(mod);
    }
    return copies;
  };
}

export interface QuarantineRequest { from: string; reason: string }

export interface QuarantineOptions {
  /** Directory the conflict report was produced for; every source must be strictly inside it. */
  modsDir: string;
  sessionId: string;
  /** Parent for session directories. The session always lives in `<quarantineDir>/<sessionId>`; default `<modsDir>/CONFLICTS`. */
  quarantineDir?: string;
  policy: ConflictResolutionPolicy;
  gameFamily: GameFamilyId;
  dryRun?: boolean;
}

/** `from` is returned exactly as the caller supplied it; `sha256` is absent on dry runs. */
export interface QuarantinedEntry { from: string; to: string; reason: string; sha256?: string }

export interface QuarantineResult {
  sessionId: string;
  /** The session directory: the root to hand to `restoreQuarantineJournal`. */
  quarantineDir: string;
  /** Present only when a live run moved something. */
  manifestPath?: string;
  movedFiles: QuarantinedEntry[];
}

/**
 * On-disk journal. The first six fields are the layout the Minecraft resolver has always written;
 * the rest are optional so older manifests still parse.
 */
export interface QuarantineManifest {
  sessionId: string;
  policy: ConflictResolutionPolicy;
  modsDir: string;
  quarantineDir: string;
  createdAt: string;
  /** The complete plan, in move order, with absolute paths and capture checksums. */
  movedFiles: Array<{ from: string; to: string; reason: string; sha256: string }>;
  version?: number;
  gameFamily?: GameFamilyId;
  /**
   * `planned`: written before the first move; if it is still set afterwards the process died mid-run and
   * each entry may or may not have moved. `complete`: every entry moved. `failed`: a move threw; exactly
   * the first `completedMoves` entries moved.
   */
  status?: "planned" | "complete" | "failed";
  completedMoves?: number;
  completedAt?: string;
  failure?: string;
}

export interface QuarantineRollbackResult {
  sessionId: string;
  restoredCount: number;
  restoredFiles: Array<{ from: string; to: string }>;
}

interface QuarantineErrorDetails {
  phase: "validation" | "move";
  sessionId: string;
  quarantineDir: string;
  manifestPath?: string;
  movedFiles?: QuarantinedEntry[];
  pendingFiles?: QuarantinedEntry[];
}

/** Carries enough for a caller to journal a partial run: `movedFiles` are the entries that did move. */
export class QuarantineError extends Error {
  public readonly code = QUARANTINE_ERROR_CODE;
  public readonly phase: "validation" | "move";
  public readonly sessionId: string;
  public readonly quarantineDir: string;
  public readonly manifestPath?: string;
  public readonly movedFiles: QuarantinedEntry[];
  public readonly pendingFiles: QuarantinedEntry[];

  constructor(message: string, details: QuarantineErrorDetails, cause?: unknown) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = "QuarantineError";
    this.phase = details.phase;
    this.sessionId = details.sessionId;
    this.quarantineDir = details.quarantineDir;
    this.manifestPath = details.manifestPath;
    this.movedFiles = details.movedFiles ?? [];
    this.pendingFiles = details.pendingFiles ?? [];
  }
}

/** Matches on a code, not `instanceof`, so it still works if two copies of this package are loaded. */
export function isQuarantineError(error: unknown): error is QuarantineError {
  return error instanceof Error && (error as { code?: unknown }).code === QUARANTINE_ERROR_CODE;
}

interface PlannedEntry { from: string; source: string; canonical: string; to: string; reason: string; directory: boolean; sha256?: string }
interface Plan { sessionId: string; modsDir: string; quarantineDir: string; manifestPath: string; entries: PlannedEntry[] }

function isInside(parent: string, child: string): boolean {
  const relative = path.relative(parent, child);
  return Boolean(relative) && relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

function reasonOf(error: unknown): string { return error instanceof Error ? error.message : String(error); }

function assertSessionId(sessionId: unknown): asserts sessionId is string {
  if (typeof sessionId !== "string") throw new Error("Invalid quarantine session ID");
  safeRelativePath(sessionId);
  if (sessionId.includes("/")) throw new Error("Invalid quarantine session ID");
}

function publicEntry(entry: PlannedEntry): QuarantinedEntry {
  return entry.sha256 === undefined
    ? { from: entry.from, to: entry.to, reason: entry.reason }
    : { from: entry.from, to: entry.to, reason: entry.reason, sha256: entry.sha256 };
}

/** Read-only: validates the request and decides every destination. Dry and live runs share it, so their plans match. */
function buildPlan(requests: QuarantineRequest[], opts: QuarantineOptions): Plan {
  // An empty string would resolve to the working directory, so reject it before any path arithmetic.
  if (!opts || typeof opts.modsDir !== "string" || !opts.modsDir.trim()) throw new Error("Quarantine requires a mods directory");
  if (opts.quarantineDir !== undefined && (typeof opts.quarantineDir !== "string" || !opts.quarantineDir.trim())) throw new Error("Quarantine directory must be a non-empty path");
  const sessionId = String(opts.sessionId);
  const modsDir = path.resolve(opts.modsDir);
  const base = opts.quarantineDir ? path.resolve(opts.quarantineDir) : path.join(modsDir, DEFAULT_QUARANTINE_DIRNAME);
  const quarantineDir = path.join(base, sessionId);
  const manifestPath = path.join(quarantineDir, QUARANTINE_MANIFEST_FILENAME);
  const refuse = (message: string, cause?: unknown) =>
    new QuarantineError(`${message}; nothing was moved`, { phase: "validation", sessionId, quarantineDir }, cause);
  const checked = <T>(what: string, fn: () => T): T => {
    try { return fn(); } catch (error) { throw refuse(`${what}: ${reasonOf(error)}`, error); }
  };

  checked("Invalid quarantine session ID", () => assertSessionId(opts.sessionId));
  if (!Array.isArray(requests)) throw refuse("Quarantine requires a list of entries");

  const modsStat = fs.lstatSync(modsDir, { throwIfNoEntry: false });
  if (!modsStat || !modsStat.isDirectory()) throw refuse(`Mods directory is not an existing directory: ${modsDir}`);
  const modsCanonical = checked(`Unsafe mods directory '${modsDir}'`, () => canonicalLocalPath(modsDir));
  const baseCanonical = checked(`Unsafe quarantine directory '${base}'`, () => canonicalLocalPath(base));
  const sessionCanonical = checked(`Unsafe quarantine directory '${quarantineDir}'`, () => canonicalLocalPath(quarantineDir));
  if (baseCanonical === modsCanonical) throw refuse("The quarantine directory must not be the mods directory");
  if (sessionCanonical === modsCanonical || isInside(sessionCanonical, modsCanonical)) throw refuse("The quarantine session directory must not contain the mods directory");
  // A session directory is single use: reusing one could overwrite earlier evidence and its journal.
  if (fs.lstatSync(quarantineDir, { throwIfNoEntry: false })) throw refuse(`Quarantine session directory already exists: ${quarantineDir}`);
  const modsReal = fs.realpathSync.native(modsDir);
  // When the base is an ancestor of the mods directory, "inside the base" is true of every source and means nothing.
  const baseHoldsOnlyQuarantine = !isInside(baseCanonical, modsCanonical);

  const seen = new Set<string>();
  const entries: PlannedEntry[] = [];
  for (const request of requests) {
    if (!request || typeof request.from !== "string" || !request.from.trim() || typeof request.reason !== "string") throw refuse("Each quarantine entry needs a source path and a reason");
    const from = request.from;
    const source = path.resolve(from);
    const stat = fs.lstatSync(source, { throwIfNoEntry: false });
    if (!stat) throw refuse(`Quarantine source does not exist: ${from}`);
    if (stat.isSymbolicLink()) throw refuse(`Quarantine source is a symbolic link or junction: ${from}`);
    if (!stat.isFile() && !stat.isDirectory()) throw refuse(`Quarantine source is neither a file nor a directory: ${from}`);
    const canonical = checked(`Unsafe quarantine source '${from}'`, () => canonicalLocalPath(source));
    if (!isInside(modsCanonical, canonical)) throw refuse(`Quarantine source must be strictly inside the mods directory: ${from}`);
    if (canonical === sessionCanonical || isInside(sessionCanonical, canonical) || (baseHoldsOnlyQuarantine && (canonical === baseCanonical || isInside(baseCanonical, canonical)))) throw refuse(`Quarantine source is inside the quarantine directory: ${from}`);
    if (isInside(canonical, sessionCanonical) || isInside(canonical, baseCanonical)) throw refuse(`Quarantine source contains the quarantine directory: ${from}`);
    if (seen.has(canonical)) continue;
    seen.add(canonical);
    // Real paths keep the on-disk spelling (the canonical form is lower-cased on Windows) for the mirrored destination.
    const real = fs.realpathSync.native(source);
    if (!isInside(modsReal, real)) throw refuse(`Quarantine source must be strictly inside the mods directory: ${from}`);
    const relative = path.relative(modsReal, real);
    entries.push({ from, source, canonical, to: path.join(quarantineDir, relative), reason: request.reason, directory: stat.isDirectory() });
  }

  // A planned directory already carries its descendants; journaling both would overlap and restore would refuse it.
  const planned = entries.filter(entry => !entries.some(other => other !== entry && other.directory && isInside(other.canonical, entry.canonical)));

  // Mirroring the source layout makes destinations unique by construction; verify rather than assume.
  const manifestCanonical = canonicalLocalPath(manifestPath);
  const destinations = new Set<string>();
  for (const entry of planned) {
    const destination = checked(`Unsafe quarantine destination for '${entry.from}'`, () => canonicalLocalPath(entry.to));
    if (!isInside(sessionCanonical, destination) || destination === manifestCanonical || isInside(manifestCanonical, destination)) throw refuse(`Quarantine destination is reserved or outside the session directory: ${entry.from}`);
    if (destinations.has(destination)) throw refuse(`Two quarantine entries map to the same destination: ${entry.from}`);
    destinations.add(destination);
  }
  return { sessionId, modsDir, quarantineDir, manifestPath, entries: planned };
}

async function sourceUnchanged(entry: PlannedEntry): Promise<boolean> {
  try { return await hashQuarantineEntry(entry.source) === entry.sha256; } catch { return false; }
}

async function moveEntry(entry: PlannedEntry): Promise<void> {
  assertSafeTarget(entry.source);
  assertSafeTarget(entry.to);
  await fs.promises.mkdir(path.dirname(entry.to), { recursive: true });
  // rename() replaces an existing file silently, so refuse first; the session directory is exclusively ours.
  if (!await sourceUnchanged(entry)) throw new Error("Quarantine source changed after planning; original retained");
  if (fs.lstatSync(entry.to, { throwIfNoEntry: false })) throw new Error(`Quarantine destination already exists: ${entry.to}`);
  try {
    await fs.promises.rename(entry.source, entry.to);
    return;
  } catch (error) {
    // Only a cross-device move may fall back to copying. Any other failure (locked file, permissions)
    // must stop here: copy-then-delete could leave the source half removed.
    if ((error as NodeJS.ErrnoException).code !== "EXDEV") throw error;
  }
  // Retain both paths on failure. A failed exclusive copy may have collided
  // with a different writer's file, so an intact source does not justify removal.
  await fs.promises.cp(entry.source, entry.to, { recursive: true, force: false, errorOnExist: true, preserveTimestamps: true });
  if (await hashQuarantineEntry(entry.to) !== entry.sha256) throw new Error("Quarantine copy does not match the captured checksum");
  if (!await sourceUnchanged(entry)) throw new Error("Quarantine source changed during capture; original and copy retained");
  await fs.promises.rm(entry.source, { recursive: true, force: false });
}

async function executePlan(plan: Plan, opts: QuarantineOptions): Promise<QuarantineResult> {
  const details = { sessionId: plan.sessionId, quarantineDir: plan.quarantineDir };
  // Hash before anything moves: links, unsafe child names and oversized trees become a refusal, not a half-finished run.
  for (const entry of plan.entries) {
    try { entry.sha256 = await hashQuarantineEntry(entry.source); }
    catch (error) { throw new QuarantineError(`Quarantine refused for '${entry.from}': ${reasonOf(error)}; nothing was moved`, { phase: "validation", ...details }, error); }
  }

  const manifest: QuarantineManifest = {
    sessionId: plan.sessionId,
    policy: opts.policy,
    modsDir: plan.modsDir,
    quarantineDir: plan.quarantineDir,
    createdAt: new Date().toISOString(),
    movedFiles: plan.entries.map(entry => ({ from: entry.source, to: entry.to, reason: entry.reason, sha256: entry.sha256! })),
    version: 2,
    gameFamily: opts.gameFamily,
    status: "planned",
    completedMoves: 0,
  };
  const persist = () => atomicWriteFile(plan.manifestPath, JSON.stringify(manifest, null, 2));

  try {
    await fs.promises.mkdir(path.dirname(plan.quarantineDir), { recursive: true });
    await fs.promises.mkdir(plan.quarantineDir);
  } catch (error) {
    throw new QuarantineError(`Quarantine session directory could not be created exclusively (${plan.quarantineDir}): ${reasonOf(error)}; nothing was moved`, { phase: "validation", ...details }, error);
  }
  try { persist(); }
  catch (error) {
    await fs.promises.rmdir(plan.quarantineDir).catch(() => {});
    throw new QuarantineError(`Quarantine journal could not be written: ${reasonOf(error)}; nothing was moved`, { phase: "validation", ...details }, error);
  }

  // The complete plan is durable before the first move, so an interrupted run is recoverable from disk.
  for (let index = 0; index < plan.entries.length; index++) {
    try { await moveEntry(plan.entries[index]); }
    catch (error) {
      manifest.status = "failed";
      manifest.completedMoves = index;
      manifest.failure = `${plan.entries[index].source}: ${reasonOf(error)}`;
      try { persist(); } catch { /* the planned journal written above still describes the run */ }
      throw new QuarantineError(
        `Quarantine stopped at '${plan.entries[index].from}' after ${index} of ${plan.entries.length} entries: ${reasonOf(error)}`,
        { phase: "move", ...details, manifestPath: plan.manifestPath, movedFiles: plan.entries.slice(0, index).map(publicEntry), pendingFiles: plan.entries.slice(index).map(publicEntry) },
        error
      );
    }
  }
  manifest.status = "complete";
  manifest.completedMoves = plan.entries.length;
  manifest.completedAt = new Date().toISOString();
  try { persist(); }
  catch (error) {
    throw new QuarantineError(
      `Quarantine moves completed but the journal could not be finalized: ${reasonOf(error)}`,
      { phase: "move", ...details, manifestPath: plan.manifestPath, movedFiles: plan.entries.map(publicEntry), pendingFiles: [] },
      error
    );
  }
  return { sessionId: plan.sessionId, quarantineDir: plan.quarantineDir, manifestPath: plan.manifestPath, movedFiles: plan.entries.map(publicEntry) };
}

/**
 * Moves a finished plan of files and/or directories into `<quarantineDir>/<sessionId>`, mirroring each
 * source's path relative to `modsDir`. Deciding what to quarantine stays with the caller.
 *
 * A dry run performs the same validation and returns the same destinations, without hashing, locking or writing.
 */
export async function quarantineEntries(requests: QuarantineRequest[], opts: QuarantineOptions): Promise<QuarantineResult> {
  const preview = buildPlan(requests, opts);
  if (opts.dryRun || preview.entries.length === 0) {
    return { sessionId: preview.sessionId, quarantineDir: preview.quarantineDir, movedFiles: preview.entries.map(publicEntry) };
  }
  // Plan again under the lock: the preview was computed before other writers were excluded.
  return withPathOperation(preview.modsDir, () => executePlan(buildPlan(requests, opts), opts));
}

function readManifest(manifestPath: string): QuarantineManifest {
  let manifest: QuarantineManifest;
  try { manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8")) as QuarantineManifest; }
  catch (error) { throw new Error(`Quarantine journal is unreadable (${manifestPath}): ${reasonOf(error)}; manual recovery required`); }
  if (!manifest || typeof manifest.sessionId !== "string" || typeof manifest.modsDir !== "string" || typeof manifest.quarantineDir !== "string" || !Array.isArray(manifest.movedFiles)) {
    throw new Error(`Quarantine journal is malformed (${manifestPath}); manual recovery required`);
  }
  if (manifest.status !== undefined && !["planned", "complete", "failed"].includes(manifest.status)) {
    throw new Error("Unknown quarantine journal status; manual recovery required");
  }
  return manifest;
}

/**
 * Restores a session from its on-disk journal via `restoreQuarantineJournal`. Looks for the journal in
 * `<quarantineDir>/<sessionId>`, `<quarantineDir>` and `<modsDir>/CONFLICTS/<sessionId>`.
 */
export async function rollbackQuarantineSession(sessionId: string, opts: { quarantineDir?: string; modsDir?: string } = {}): Promise<QuarantineRollbackResult> {
  assertSessionId(sessionId);
  const candidates = [
    ...(opts.quarantineDir ? [path.join(opts.quarantineDir, sessionId), opts.quarantineDir] : []),
    ...(opts.modsDir ? [path.join(opts.modsDir, DEFAULT_QUARANTINE_DIRNAME, sessionId)] : []),
  ];
  if (!candidates.length) throw new Error("Quarantine rollback needs the quarantine directory or the mods directory");
  for (const candidate of candidates) {
    const directory = assertSafeTarget(candidate);
    const manifestPath = assertSafeTarget(path.join(directory, QUARANTINE_MANIFEST_FILENAME));
    if (!fs.existsSync(manifestPath)) continue;
    const manifest = readManifest(manifestPath);
    if (manifest.sessionId !== sessionId) continue;
    if (canonicalLocalPath(manifest.quarantineDir) !== canonicalLocalPath(directory) || (opts.modsDir && canonicalLocalPath(opts.modsDir) !== canonicalLocalPath(manifest.modsDir))) {
      throw new Error("Quarantine manifest roots do not match the requested recovery");
    }
    let entries = manifest.movedFiles;
    if (manifest.status === "failed") {
      // The entry that failed may be half captured; only the ones recorded as moved are safe to restore.
      const completed = manifest.completedMoves;
      if (typeof completed !== "number" || !Number.isInteger(completed) || completed < 0 || completed > entries.length) throw new Error(`Quarantine journal is malformed (${manifestPath}); manual recovery required`);
      entries = entries.slice(0, completed);
    }
    const restoredCount = entries.length ? await restoreQuarantineJournal(manifest.modsDir, directory, entries) : 0;
    return { sessionId, restoredCount, restoredFiles: entries.map(move => ({ from: move.to, to: move.from })) };
  }
  throw new Error("No matching quarantine move journal; manual recovery required");
}
