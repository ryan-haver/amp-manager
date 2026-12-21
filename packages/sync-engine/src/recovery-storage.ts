import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { operationStateDir, operationToken, withOperationContext } from "./operation-coordinator.js";
import { acquireOperationLock, assertSafeTarget, atomicWriteFile, canonicalLocalPath, localPathIdentity } from "./safety.js";

interface Pin { actionId: string; namespace: string; owner: string; status: string; paths: string[]; released?: boolean }
export interface RecoveryArtifact { id: string; owner: string; artifactPath: string; kind: "previous" | "scratch" | "snapshot"; createdAt: string }
export interface RecoveryPinEntry { actionId: string; status: string; values: unknown; owner?: string }
/** `skipped`: never attempted (reason given). `error`: removal was attempted and did not complete. Neither stops the other artifacts. */
export interface RecoveryPrunePlanItem extends RecoveryArtifact { pinned: boolean; bytes: number; removed: boolean; skipped?: string; error?: string }
export interface RecoveryPruneReport { dryRun: boolean; root: string; artifacts: RecoveryPrunePlanItem[]; plannedBytes: number; rejectedRecords: Array<{ file: string; error: string }>; staleRecords: number }
const folder = (name: string) => { const dir = assertSafeTarget(path.join(operationStateDir(), name)); fs.mkdirSync(dir, { recursive: true }); return dir; };
const idFor = (value: string) => crypto.createHash("sha256").update(value).digest("hex");
const errorText = (error: unknown) => error instanceof Error ? error.message : String(error);
/**
 * Both parts are hashed as a pair: the bare concatenation used before let ("mc","a1") and ("mca","1") share one
 * file. Records under that older name, or under another spelling of a ledger path, are found by their content.
 */
const pinName = (namespace: string, actionId: string) => `${idFor(JSON.stringify([namespace, actionId]))}.json`;
/** A pin that cannot be read is never treated as absent: that would silently unpin recovery evidence. */
function readPin(file: string, text?: string): Pin {
  let pin: Pin;
  try { pin = JSON.parse(text ?? fs.readFileSync(file, "utf8")) as Pin; }
  catch (error) { throw new Error(`Invalid recovery pin ${file}: ${errorText(error)}; manual recovery required`); }
  if (!pin || typeof pin !== "object" || !Array.isArray(pin.paths) ||
      pin.paths.some(item => typeof item !== "string") ||
      (pin.released !== undefined && typeof pin.released !== "boolean")) {
    throw new Error(`Invalid recovery pin ${file}; manual recovery required`);
  }
  return pin;
}
function pinFiles(): Array<{ file: string; pin: Pin }> { const dir = folder("recovery-pins"); return fs.readdirSync(dir).filter(name => name.endsWith(".json")).map(name => ({ file: path.join(dir, name), pin: readPin(path.join(dir, name)) })); }
function pins(): Pin[] { return pinFiles().map(item => item.pin); }
const pinnedIn = (list: Pin[], canonical: string, owner?: string): boolean => list.some(pin => !pin.released && (pin.paths.includes(canonical) || Boolean(owner && pin.owner === owner)));
/**
 * Identity of a journal path. One that cannot pass the mutation-target checks (missing drive, linked ancestor) is
 * still resolved as far as the filesystem allows, so the pin keeps protecting the real artifact and one bad
 * journal row cannot stop the whole journal from loading.
 */
function journalPath(value: string): string {
  try { return canonicalLocalPath(value); } catch { /* resolved leniently below: this is an identity, not a mutation target */ }
  let existing = path.resolve(value);
  const suffix: string[] = [];
  try {
    while (!fs.existsSync(existing)) { const parent = path.dirname(existing); if (parent === existing) break; suffix.unshift(path.basename(existing)); existing = parent; }
    if (fs.existsSync(existing)) existing = fs.realpathSync.native(existing);
  } catch { existing = path.resolve(value); suffix.length = 0; }
  return localPathIdentity(path.join(existing, ...suffix));
}
function journalPaths(values: unknown): string[] {
  const paths = new Set<string>();
  const visit = (value: unknown, key = "", depth = 0): void => {
    if (depth > 32) throw new Error("Recovery journal nesting limit exceeded");
    if (typeof value === "string" && ["archivePath", "backupPath", "previousPath"].includes(key) && path.isAbsolute(value)) paths.add(journalPath(value));
    else if (value && typeof value === "object") for (const [name, child] of Object.entries(value)) visit(child, name, depth + 1);
  };
  visit(values);
  return [...paths].sort();
}
export function acquireRecoveryPinsLock(): () => void { return acquireOperationLock(folder("recovery-pins")); }
/**
 * One identity for every spelling of a ledger path (drive-letter case, a junction, a short name), so a ledger
 * reached two ways keeps one pin set. A namespace that is not an absolute path is an opaque label and is used
 * byte for byte. The memo keeps one call to one filesystem resolution per distinct spelling.
 */
function namespaceIdentity(): (namespace: unknown) => unknown {
  const known = new Map<string, string>();
  return (namespace) => {
    if (typeof namespace !== "string" || !path.isAbsolute(namespace)) return namespace;
    let identity = known.get(namespace);
    if (identity === undefined) known.set(namespace, identity = journalPath(namespace));
    return identity;
  };
}
/** Same bound as the artifact inventory below. Beyond it no pin is consolidated; pins are still written. */
const PIN_INVENTORY_LIMIT = 100000;
interface StoredPin { file: string; text: string; pin: Pin }
interface PinInventory { complete: boolean; byFile: Map<string, StoredPin>; byAction: Map<string, StoredPin[]>; unreadable: Map<string, Error>; remember(file: string, actionId?: string): void }
/**
 * Which action each pin file of one directory is about, remembered for the life of the process so that a
 * journal mutation does not re-read every pin of every journal. Only the action is remembered, never status,
 * paths or release state: those are always read fresh. If another process replaced a file with a record of a
 * different action (possible only for a hand-edited file or a shared pre-pair name), the stale memory can make
 * a duplicate go unnoticed, which leaves that duplicate in place and protecting; it cannot unpin anything.
 */
let pinActions: { dir: string; byName: Map<string, string> } | undefined;
/**
 * One listing of the pins directory per call. Records are matched by what they contain, never by their name,
 * so every historical file name and spelling is seen. Content is read for the pins named in `files`, for every
 * record of an action in `actionIds`, and for files not seen before; the rest are known to be about other
 * actions. `complete` is false when a record could not be read or names no action: such a record might be a
 * duplicate that disagrees, so nothing is consolidated on the strength of an incomplete pass. Returns
 * undefined beyond the inventory bound.
 */
function pinInventory(dir: string, files: Set<string>, actionIds: Set<string>): PinInventory | undefined {
  const names = fs.readdirSync(dir).filter(name => name.endsWith(".json"));
  if (names.length > PIN_INVENTORY_LIMIT) return undefined;
  if (pinActions?.dir !== dir) pinActions = { dir, byName: new Map() };
  const known = pinActions.byName, present = new Set(names);
  for (const name of [...known.keys()]) if (!present.has(name)) known.delete(name);
  const inventory: PinInventory = { complete: true, byFile: new Map(), byAction: new Map(), unreadable: new Map(),
    remember: (file, actionId) => { if (actionId === undefined) known.delete(path.basename(file)); else known.set(path.basename(file), actionId); } };
  for (const name of names) {
    const file = path.join(dir, name), remembered = known.get(name);
    if (remembered !== undefined && !actionIds.has(remembered) && !files.has(file)) continue;
    try {
      const text = fs.readFileSync(file, "utf8"), pin = readPin(file, text);
      if (typeof pin.actionId !== "string" || typeof pin.namespace !== "string") throw new Error(`Invalid recovery pin ${file}; manual recovery required`);
      known.set(name, pin.actionId);
      const item = { file, text, pin };
      inventory.byFile.set(file, item);
      const sameAction = inventory.byAction.get(pin.actionId);
      if (sameAction) sameAction.push(item); else inventory.byAction.set(pin.actionId, [item]);
    } catch (error) { known.delete(name); inventory.complete = false; inventory.unreadable.set(file, error instanceof Error ? error : new Error(String(error))); }
  }
  return inventory;
}
const sharedOwner = (records: Pin[]): string => records.find(pin => pin.owner)?.owner ?? "";
/**
 * Names the first protection field on which records of one action disagree. Duplicates are merged only when
 * they agree on all of them; choosing between records that differ is left to the operator.
 */
function pinDisagreement(records: Pin[]): string | undefined {
  if (new Set(records.map(pin => pin.owner).filter(Boolean)).size > 1) return "owner";
  for (const pin of records) {
    if (pin.status !== records[0].status) return "status";
    if (JSON.stringify(pin.paths) !== JSON.stringify(records[0].paths)) return "paths";
    if (Boolean(pin.released) !== Boolean(records[0].released)) return "release state";
  }
  return undefined;
}
const unlinkIfPresent = (file: string): void => { try { fs.unlinkSync(file); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; } };
/**
 * Brings the pins of one namespace in line with its journal under a single pins lock: only pins whose content
 * would change are written, and pins of `removedActionIds` are deleted.
 *
 * An absolute namespace is identified by `journalPath`, so every spelling of one ledger path shares one pin.
 * Records of the same action stored under another spelling or an older file name are adopted only when they
 * agree with each other (and with the entry's owner) on owner, status, paths and release state. The agreed
 * protection is written under the canonical name before any of them is unlinked, so an interruption can leave
 * a duplicate but never an unpinned artifact. Records that disagree, and every duplicate when the directory
 * could not be read in full, are left exactly as they are and keep protecting; `releaseRecoveryAction` names
 * them. Nothing here throws because of a duplicate: a stale record must not stop the journal from being written.
 */
export function syncRecoveryPins(namespace: string, entries: RecoveryPinEntry[], removedActionIds: string[] = []): void {
  const release = acquireRecoveryPinsLock();
  try {
    const dir = folder("recovery-pins"), identityOf = namespaceIdentity(), canonical = identityOf(namespace) as string;
    const actionIds = [...entries.map(entry => entry.actionId), ...removedActionIds];
    const inventory = pinInventory(dir, new Set(actionIds.map(actionId => path.join(dir, pinName(canonical, actionId)))), new Set(actionIds));
    const write = (file: string, text: string, actionId: string): void => { atomicWriteFile(file, text); inventory?.remember(file, actionId); };
    const storedAt = (file: string): { text?: string; pin?: Pin } => {
      if (inventory) { const failure = inventory.unreadable.get(file); if (failure) throw failure; return inventory.byFile.get(file) ?? {}; }
      let text: string;
      try { text = fs.readFileSync(file, "utf8"); } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return {}; throw error; }
      return { text, pin: readPin(file, text) };
    };
    // Other records of this journal's action, whatever their file name or the spelling of the ledger path in them.
    const duplicatesOf = (actionId: string, file: string): StoredPin[] => inventory?.complete
      ? (inventory.byAction.get(actionId) ?? []).filter(item => item.file !== file && identityOf(item.pin.namespace) === canonical) : [];
    // Only nonempty groups selected from a complete inventory reach this point.
    const forget = (items: StoredPin[]): void => {
      const current = inventory!;
      const actionId = items[0].pin.actionId;
      const removed = new Set(items);
      for (const item of items) {
        fs.unlinkSync(item.file);
        current.byFile.delete(item.file);
        current.remember(item.file);
      }
      current.byAction.set(actionId, current.byAction.get(actionId)!.filter(item => !removed.has(item)));
    };
    for (const entry of entries) {
      const paths = journalPaths(entry.values), file = path.join(dir, pinName(canonical, entry.actionId)), duplicates = duplicatesOf(entry.actionId, file);
      const kept = storedAt(file);
      let stored = kept.text, previous = kept.pin;
      if (duplicates.length) {
        const group = [...(previous ? [previous] : []), ...duplicates.map(item => item.pin)], owner = sharedOwner(group);
        if (!pinDisagreement(group) && (!entry.owner || !owner || entry.owner === owner)) {
          const model = previous ?? duplicates[0].pin;
          const adopted: Pin = { namespace: canonical, actionId: entry.actionId, owner, status: model.status, paths: model.paths, released: model.released };
          const text = JSON.stringify(adopted);
          if (text !== stored) write(file, text, entry.actionId);
          forget(duplicates);
          stored = text; previous = adopted;
        }
      }
      const evidence = entry.values as { rollbackData?: unknown; recovery?: unknown };
      const hasEvidence = Boolean(evidence?.rollbackData) || (Array.isArray(evidence?.recovery) && evidence.recovery.length > 0);
      // An owner already on record is kept when the entry names none.
      const current: Pin = {
        namespace: canonical, actionId: entry.actionId,
        owner: entry.owner || previous?.owner || (entry.owner ?? operationToken()),
        status: entry.status, paths,
        released: entry.status === "rolled_back" || (!hasEvidence && entry.status !== "pending") ||
          (previous?.released && entry.status === "success" && JSON.stringify(previous.paths) === JSON.stringify(paths)),
      };
      const next = JSON.stringify(current);
      if (next !== stored) write(file, next, entry.actionId);
    }
    for (const actionId of removedActionIds) {
      const file = path.join(dir, pinName(canonical, actionId)), duplicates = duplicatesOf(actionId, file), kept = inventory?.byFile.get(file)?.pin;
      unlinkIfPresent(file); inventory?.remember(file);
      if (duplicates.length && !pinDisagreement([...(kept ? [kept] : []), ...duplicates.map(item => item.pin)])) forget(duplicates);
    }
  } finally { release(); }
}
export function pinRecovery(namespace: string, actionId: string, status: string, values: unknown, owner = operationToken()): void {
  syncRecoveryPins(namespace, [{ actionId, status, values, owner }]);
}
export function recoveryIsPinned(file: string, owner?: string): boolean { return pinnedIn(pins(), canonicalLocalPath(file), owner); }
export function recoveryOwnerIsPinned(owner: string): boolean { return !owner || pins().some(pin => !pin.released && pin.owner === owner); }
/**
 * Without `namespace` every journal's pin for the action is released together (and all of them must be complete).
 * A ledger path matches under any of its spellings. Every record of the action is checked before anything is
 * written: records of one journal that disagree are named and nothing is released, because picking one would
 * discard the protection of the other. Duplicates that agree are folded into the canonical pin first (written
 * before they are unlinked) and only then is it marked released, so an interrupted release can be repeated.
 */
export function releaseRecoveryAction(actionId: string, namespace?: string): void {
  const release = acquireRecoveryPinsLock();
  try {
  const dir = folder("recovery-pins"), identityOf = namespaceIdentity(), wanted = namespace === undefined ? undefined : identityOf(namespace), all = pinFiles();
  const matches = all.filter(item => item.pin.actionId === actionId && (wanted === undefined || identityOf(item.pin.namespace) === wanted));
  if (!matches.length || matches.some(item => !["success", "rolled_back"].includes(item.pin.status))) throw new Error("Only completed or verified recovered actions can release recovery artifacts");
  const groups = new Map<unknown, Array<{ file: string; pin: Pin }>>();
  for (const item of matches) { const key = identityOf(item.pin.namespace), group = groups.get(key); if (group) group.push(item); else groups.set(key, [item]); }
  const plans = [...groups].map(([key, group]) => {
    const records = group.map(item => item.pin), files = group.map(item => item.file).join(", ");
    if (typeof key !== "string") throw new Error(`Recovery pin for action ${actionId} names no journal: ${files}. Nothing was released; manual recovery required`);
    const current = path.join(dir, pinName(key, actionId)), disagreement = pinDisagreement(records);
    if (disagreement) throw new Error(`Recovery pins for action ${actionId} disagree on ${disagreement}: ${files}. Nothing was released. Compare them with the action ledger, remove the records that are stale, then release again`);
    if (!group.some(item => item.file === current) && all.some(item => item.file === current)) throw new Error(`Recovery pin ${current} is named for action ${actionId} but records another. Nothing was released; manual recovery required`);
    const model = group.find(item => item.file === current)?.pin ?? records[0];
    const agreed: Pin = { namespace: key, actionId, owner: sharedOwner(records), status: model.status, paths: model.paths, released: model.released };
    return { current, agreed, kept: group.find(item => item.file === current), duplicates: group.filter(item => item.file !== current) };
  });
  for (const { current, agreed, kept, duplicates } of plans) {
    if (duplicates.length) {
      if (!kept || JSON.stringify(kept.pin) !== JSON.stringify(agreed)) atomicWriteFile(current, JSON.stringify(agreed));
      for (const item of duplicates) fs.unlinkSync(item.file);
    }
    atomicWriteFile(current, JSON.stringify({ ...agreed, released: true }));
  }
  } finally { release(); }
}
export function registerRecoveryArtifact(artifactPath: string, kind: RecoveryArtifact["kind"], owner = operationToken()): void {
  const canonical = canonicalLocalPath(artifactPath), id = idFor(canonical);
  atomicWriteFile(path.join(folder("recovery-artifacts"), `${id}.json`), JSON.stringify({ id, artifactPath: canonical, kind, owner, createdAt: new Date().toISOString() } satisfies RecoveryArtifact));
}
/** Drops the registration of an artifact its creator has already cleaned up. A no-op when there is none. */
export function unregisterRecoveryArtifact(artifactPath: string): void {
  let record: string;
  try { record = path.join(folder("recovery-artifacts"), `${idFor(canonicalLocalPath(artifactPath))}.json`); } catch { return; }
  try { fs.unlinkSync(record); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
}
export function assertDiskCapacity(destination: string, requiredBytes: number, reserveBytes = 64 * 1024 * 1024): void {
  if (![requiredBytes, reserveBytes].every(bytes => Number.isSafeInteger(bytes) && bytes >= 0)) throw new Error("Invalid storage estimate");
  let existing = assertSafeTarget(destination);
  while (!fs.existsSync(existing)) { const parent = path.dirname(existing); if (parent === existing) throw new Error("Storage parent unavailable"); existing = parent; }
  const stats = fs.statfsSync(existing);
  if (stats.bavail * stats.bsize < requiredBytes + reserveBytes) throw new Error("Insufficient free disk space for verified recovery and reserve");
}
/**
 * Plans (and with `execute` performs) removal of aged, unpinned artifacts under `root`. A problem with one
 * artifact or record is reported on that item and never stops the others, so a dry run always returns a report.
 */
export async function pruneRecoveryArtifacts(root: string, options: { execute?: boolean; olderThanDays?: number } = {}): Promise<RecoveryPruneReport> {
  return withOperationContext(async () => {
    const days = options.olderThanDays ?? 7;
    if (!Number.isFinite(days) || days < 0) throw new Error("Days must be nonnegative");
    const scope = canonicalLocalPath(root), directory = folder("recovery-artifacts");
    const outside = (target: string) => { const rel = path.relative(scope, target); return !rel || rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel); };
    const plan: RecoveryPrunePlanItem[] = [];
    const rejectedRecords: RecoveryPruneReport["rejectedRecords"] = [];
    let staleRecords = 0, known: Pin[] | undefined;
    // Counted per artifact: one oversized or pinned tree must not exhaust the budget of every artifact after it.
    const identity = (stat: fs.Stats) => [stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs].join(":");
    const inventory = async (artifact: string): Promise<{ bytes: number; stamp: string }> => {
      let entries = 0;
      let stamp = "";
      const size = async (target: string, depth: number): Promise<number> => {
        if (++entries > 100000 || depth > 128) throw new Error("Recovery cleanup inventory limit exceeded (100000 entries or 128 levels); review and remove this artifact manually");
        const stat = await fs.promises.lstat(target);
        if (depth === 0) stamp = identity(stat);
        if (stat.isSymbolicLink()) throw new Error(`Symbolic link in recovery artifact: ${target}; review and remove this artifact manually`);
        if (stat.isFile()) return stat.size;
        if (!stat.isDirectory()) throw new Error(`Unsupported recovery artifact entry: ${target}; review and remove this artifact manually`);
        let total = 0; for (const name of await fs.promises.readdir(target)) total += await size(path.join(target, name), depth + 1); return total;
      };
      // Ancestors are checked once here; every entry below is checked by the walk itself.
      const bytes = await size(assertSafeTarget(artifact), 0);
      return { bytes, stamp };
    };
    for (const filename of fs.readdirSync(directory).filter(name => name.endsWith(".json"))) {
      const recordFile = path.join(directory, filename);
      let item: RecoveryArtifact, target: string, registration: string;
      try {
        registration = fs.readFileSync(recordFile, "utf8");
        item = JSON.parse(registration) as RecoveryArtifact;
        if (!item || typeof item.artifactPath !== "string" || !path.isAbsolute(item.artifactPath)) throw new Error("missing artifact path");
      } catch (error) { rejectedRecords.push({ file: recordFile, error: `Unreadable recovery artifact record: ${errorText(error)}` }); continue; }
      // Records hold canonical paths, so scope is decided lexically before touching the filesystem: a record on a
      // volume that is no longer mounted must not stop cleanup of an unrelated root.
      if (outside(item.artifactPath)) continue;
      try { target = canonicalLocalPath(item.artifactPath); }
      catch (error) { rejectedRecords.push({ file: recordFile, error: errorText(error) }); continue; }
      if (outside(target)) continue;
      if (item.id !== idFor(target) || filename !== `${item.id}.json` || !["previous", "scratch", "snapshot"].includes(item.kind)) { rejectedRecords.push({ file: recordFile, error: "Invalid recovery artifact ownership record" }); continue; }
      if (typeof item.owner !== "string" || !item.owner.trim() ||
          typeof item.createdAt !== "string" || !Number.isFinite(Date.parse(item.createdAt))) {
        rejectedRecords.push({ file: recordFile, error: "Invalid recovery artifact owner or creation date" });
        continue;
      }
      const aged = Date.now() - Date.parse(item.createdAt) >= days * 86400000;
      if (!fs.existsSync(target)) {
        // Cleaned-up scratch or an artifact removed by hand. Its record goes once aged, but only while the parent
        // is reachable: an unmounted volume must keep its registrations.
        if (aged && fs.existsSync(path.dirname(target))) {
          staleRecords++;
          if (options.execute) { try { fs.unlinkSync(recordFile); } catch (error) { rejectedRecords.push({ file: recordFile, error: errorText(error) }); } }
        }
        continue;
      }
      if (!aged) continue;
      // Pinned until proven otherwise: an artifact whose pins or inventory cannot be established is never removed.
      const record: RecoveryPrunePlanItem = { ...item, pinned: true, bytes: 0, removed: false };
      plan.push(record);
      let stamp: string;
      try {
        record.pinned = pinnedIn(known ??= pins(), target, item.owner);
        const measured = await inventory(target);
        record.bytes = measured.bytes;
        stamp = measured.stamp;
      } catch (error) { record.skipped = errorText(error); continue; }
      if (!options.execute || record.pinned) continue;
      try {
        const releasePins = acquireRecoveryPinsLock();
        try {
          const release = acquireOperationLock(target);
          try {
            if (pinnedIn(pins(), target, item.owner)) { record.pinned = true; record.skipped = "Recovery artifact became pinned"; continue; }
            // The inventory awaited filesystem work. A new registration or
            // replacement at the same path needs its own age and pin review.
            assertSafeTarget(target);
            if (fs.readFileSync(recordFile, "utf8") !== registration || identity(fs.lstatSync(target)) !== stamp) {
              record.skipped = "Recovery artifact changed during inventory";
              continue;
            }
            try {
              await fs.promises.rm(target, { recursive: true, force: false });
              record.removed = true;
              fs.unlinkSync(recordFile);
            } catch (error) { record.error = errorText(error); }
          } finally { release(); }
        } finally { releasePins(); }
      } catch (error) { if (record.removed || record.error) record.error ??= errorText(error); else record.skipped = errorText(error); }
    }
    return { dryRun: !options.execute, root: scope, artifacts: plan, plannedBytes: plan.filter(item => !item.pinned && !item.skipped).reduce((total, item) => total + item.bytes, 0), rejectedRecords, staleRecords };
  });
}
