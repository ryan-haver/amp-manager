import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { syncBuiltinESMExports } from "node:module";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { canonicalLocalPath, pinRecovery, pruneRecoveryArtifacts, recoveryIsPinned, recoveryOwnerIsPinned, registerRecoveryArtifact, releaseRecoveryAction, replaceDirectory, syncRecoveryPins, unregisterRecoveryArtifact, withOperationContext } from "../src/index.js";

describe("review #19.1/#14.1: recovery pins, artifact registry and pruning", () => {
  let root: string; let previousState: string | undefined;
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "amp-review-recovery-"));
    previousState = process.env.AMP_STATE_DIR; process.env.AMP_STATE_DIR = path.join(root, "state");
  });
  afterEach(() => {
    vi.restoreAllMocks();
    if (previousState === undefined) delete process.env.AMP_STATE_DIR; else process.env.AMP_STATE_DIR = previousState;
    fs.rmSync(root, { recursive: true, force: true });
  });
  const dir = (...names: string[]) => { const result = path.join(root, ...names); fs.mkdirSync(result, { recursive: true }); return result; };
  const sha = (value: string) => crypto.createHash("sha256").update(value).digest("hex");
  const pinsDir = () => path.join(root, "state", "recovery-pins");
  const recordsDir = () => path.join(root, "state", "recovery-artifacts");
  const pinFiles = () => fs.existsSync(pinsDir()) ? fs.readdirSync(pinsDir()).filter(name => name.endsWith(".json")).sort() : [];
  const readPin = (name: string) => JSON.parse(fs.readFileSync(path.join(pinsDir(), name), "utf8"));
  const newPinName = (namespace: string, actionId: string) => `${sha(JSON.stringify([namespace, actionId]))}.json`;
  const legacyPinName = (namespace: string, actionId: string) => `${sha(namespace + actionId)}.json`;
  const recordOf = (artifact: string) => path.join(recordsDir(), `${sha(canonicalLocalPath(artifact))}.json`);
  const artifact = (name: string, content = "12345") => { const result = dir("scope", name); fs.writeFileSync(path.join(result, "data"), content); registerRecoveryArtifact(result, "previous"); return result; };
  const link = (target: string, at: string) => fs.symlinkSync(target, at, process.platform === "win32" ? "junction" : "dir");
  const named = (report: Awaited<ReturnType<typeof pruneRecoveryArtifacts>>, name: string) => report.artifacts.find(item => path.basename(item.artifactPath) === path.basename(name).toLowerCase() || path.basename(item.artifactPath) === path.basename(name))!;
  /** Makes `directory` look like it holds `count` plain files without creating them. */
  function simulateEntries(sizes: Map<string, number>) {
    const realReaddir = fs.promises.readdir.bind(fs.promises) as (...args: unknown[]) => Promise<unknown>, realLstat = fs.promises.lstat.bind(fs.promises) as (...args: unknown[]) => Promise<unknown>;
    vi.spyOn(fs.promises, "readdir").mockImplementation((async (target: unknown, ...rest: unknown[]) => {
      const count = sizes.get(String(target)); return count ? Array.from({ length: count }, (_, index) => `f${index}`) : realReaddir(target, ...rest);
    }) as never);
    vi.spyOn(fs.promises, "lstat").mockImplementation((async (target: unknown, ...rest: unknown[]) => sizes.has(path.dirname(String(target)))
      ? { isSymbolicLink: () => false, isFile: () => true, isDirectory: () => false, size: 1 } : realLstat(target, ...rest)) as never);
  }

  it("counts the inventory per artifact: an oversized one is reported and kept, the others are still pruned", async () => {
    const huge = artifact("huge.previous-a"), first = artifact("first.previous-b"), second = artifact("second.previous-c");
    simulateEntries(new Map([[canonicalLocalPath(huge), 100001], [canonicalLocalPath(first), 60000], [canonicalLocalPath(second), 60000]]));
    const preview = await pruneRecoveryArtifacts(dir("scope"), { olderThanDays: 0 });
    expect(preview.dryRun).toBe(true); expect(preview.artifacts).toHaveLength(3);
    expect(named(preview, huge).skipped).toMatch(/inventory limit/); expect(named(preview, first).bytes).toBe(60000);
    expect(preview.plannedBytes).toBe(120000);
    const executed = await pruneRecoveryArtifacts(dir("scope"), { olderThanDays: 0, execute: true });
    expect(named(executed, first).removed).toBe(true); expect(named(executed, second).removed).toBe(true);
    expect(named(executed, huge).removed).toBe(false); expect(fs.existsSync(path.join(huge, "data"))).toBe(true); expect(fs.existsSync(recordOf(huge))).toBe(true);
    expect(fs.existsSync(first)).toBe(false); expect(fs.existsSync(second)).toBe(false);
  });
  it("does not let pinned artifacts consume the budget of the ones after them", async () => {
    const pinnedArtifacts: string[] = [];
    await withOperationContext(async () => {
      for (const name of ["p1.previous-a", "p2.previous-b"]) pinnedArtifacts.push(artifact(name));
      pinRecovery("ledger", "act-pending", "pending", { rollbackData: { kept: true } });
    });
    const loose = artifact("loose.previous-c");
    simulateEntries(new Map(pinnedArtifacts.map(item => [canonicalLocalPath(item), 60000] as [string, number])));
    const executed = await pruneRecoveryArtifacts(dir("scope"), { olderThanDays: 0, execute: true });
    expect(executed.artifacts.filter(item => item.pinned)).toHaveLength(2); expect(executed.artifacts.every(item => !item.skipped)).toBe(true);
    expect(named(executed, loose).removed).toBe(true); expect(pinnedArtifacts.every(item => fs.existsSync(item))).toBe(true);
  });
  it("skips an artifact that contains a link without following or removing it, and prunes the rest", async () => {
    const elsewhere = dir("elsewhere"); fs.writeFileSync(path.join(elsewhere, "keep"), "precious");
    const linked = artifact("linked.previous-a"); link(elsewhere, path.join(linked, "alias"));
    const plain = artifact("plain.previous-b");
    for (const execute of [false, true]) {
      const report = await pruneRecoveryArtifacts(dir("scope"), { olderThanDays: 0, execute });
      expect(named(report, linked).skipped).toMatch(/Symbolic link in recovery artifact/); expect(named(report, linked).removed).toBe(false);
      expect(named(report, plain).removed).toBe(execute);
    }
    expect(fs.existsSync(path.join(linked, "data"))).toBe(true); expect(fs.readFileSync(path.join(elsewhere, "keep"), "utf8")).toBe("precious");
    expect(fs.existsSync(plain)).toBe(false);
  });
  it("reports corrupt or mismatched records instead of throwing, and never deletes on their word", async () => {
    const plain = artifact("plain.previous-a"), forged = dir("scope", "forged.previous-b");
    fs.writeFileSync(path.join(recordsDir(), "deadbeef.json"), "{\"id\":");
    const forgedRecord = path.join(recordsDir(), `${"0".repeat(64)}.json`);
    fs.writeFileSync(forgedRecord, JSON.stringify({ id: "0".repeat(64), artifactPath: canonicalLocalPath(forged), kind: "previous", owner: "x", createdAt: new Date(0).toISOString() }));
    const report = await pruneRecoveryArtifacts(dir("scope"), { olderThanDays: 0, execute: true });
    expect(named(report, plain).removed).toBe(true);
    expect(report.rejectedRecords.map(item => [path.basename(item.file), item.error.split(":")[0]]).sort()).toEqual([[`${"0".repeat(64)}.json`, "Invalid recovery artifact ownership record"], ["deadbeef.json", "Unreadable recovery artifact record"]]);
    expect(fs.existsSync(forged)).toBe(true); expect(fs.existsSync(forgedRecord)).toBe(true);
  });
  it.runIf(process.platform === "win32")("is not stopped by a record on a drive that is no longer present", async () => {
    const letter = "QRSTUVWXYZ".split("").find(candidate => !fs.existsSync(`${candidate}:\\`))!;
    const ghost = `${letter.toLowerCase()}:\\server\\world.previous-abc`, ghostRecord = path.join(recordsDir(), `${sha(ghost)}.json`);
    const plain = artifact("plain.previous-a");
    fs.writeFileSync(ghostRecord, JSON.stringify({ id: sha(ghost), artifactPath: ghost, kind: "previous", owner: "x", createdAt: new Date(0).toISOString() }));
    const report = await pruneRecoveryArtifacts(dir("scope"), { olderThanDays: 0, execute: true });
    expect(named(report, plain).removed).toBe(true); expect(report.rejectedRecords).toEqual([]);
    expect(fs.existsSync(ghostRecord)).toBe(true);
  });
  it("drops records of artifacts that are gone only on execute and only while their parent is reachable", async () => {
    const scratch = dir("scope", "work", ".amp-restore-x"); registerRecoveryArtifact(scratch, "scratch");
    const orphan = dir("scope", "unmounted", "world.previous-y"); registerRecoveryArtifact(orphan, "previous");
    const scratchRecord = recordOf(scratch), orphanRecord = recordOf(orphan);
    fs.rmSync(scratch, { recursive: true }); fs.rmSync(path.join(root, "scope", "unmounted"), { recursive: true });
    const preview = await pruneRecoveryArtifacts(dir("scope"), { olderThanDays: 0 });
    expect(preview.staleRecords).toBe(1); expect(preview.artifacts).toEqual([]); expect(fs.existsSync(scratchRecord)).toBe(true);
    expect((await pruneRecoveryArtifacts(dir("scope"), { olderThanDays: 7, execute: true })).staleRecords).toBe(0);
    expect(fs.existsSync(scratchRecord)).toBe(true);
    expect((await pruneRecoveryArtifacts(dir("scope"), { olderThanDays: 0, execute: true })).staleRecords).toBe(1);
    expect(fs.existsSync(scratchRecord)).toBe(false); expect(fs.existsSync(orphanRecord)).toBe(true);
  });
  it("unregisters an artifact and is a no-op when there is nothing registered", () => {
    const scratch = dir("scope", ".amp-restore-x"); registerRecoveryArtifact(scratch, "scratch");
    const record = recordOf(scratch);
    expect(fs.existsSync(record)).toBe(true);
    fs.rmSync(scratch, { recursive: true });
    unregisterRecoveryArtifact(scratch);
    expect(fs.existsSync(record)).toBe(false);
    expect(() => unregisterRecoveryArtifact(scratch)).not.toThrow();
    expect(() => unregisterRecoveryArtifact(path.join(root, "never", "registered"))).not.toThrow();
  });

  it("keeps pins of actions whose namespace and id concatenate to the same string apart", () => {
    pinRecovery("mc", "a1", "pending", { rollbackData: { kept: true } }, "owner-1");
    pinRecovery("mca", "1", "success", {}, "owner-2");
    expect(pinFiles()).toHaveLength(2); expect(recoveryOwnerIsPinned("owner-1")).toBe(true);
  });
  it("migrates a pin from its legacy file name, keeping an operator release sticky", () => {
    const archive = path.join(dir("backups"), "world.tar.gz"); fs.writeFileSync(archive, "archive");
    const paths = [canonicalLocalPath(archive)], values = { rollbackData: { archivePath: archive } };
    fs.mkdirSync(pinsDir(), { recursive: true });
    fs.writeFileSync(path.join(pinsDir(), legacyPinName("ledger", "act-1")), JSON.stringify({ namespace: "ledger", actionId: "act-1", owner: "o", status: "success", paths, released: true }));
    fs.writeFileSync(path.join(pinsDir(), legacyPinName("ledger", "act-2")), JSON.stringify({ namespace: "ledger", actionId: "act-2", owner: "o", status: "success", paths }));
    pinRecovery("ledger", "act-1", "success", values, "o");
    expect(pinFiles()).toEqual([newPinName("ledger", "act-1"), legacyPinName("ledger", "act-2")].sort());
    expect(readPin(newPinName("ledger", "act-1")).released).toBe(true);
    expect(recoveryIsPinned(archive)).toBe(true);
    releaseRecoveryAction("act-2");
    expect(pinFiles()).toEqual([newPinName("ledger", "act-1"), newPinName("ledger", "act-2")].sort());
    expect(recoveryIsPinned(archive)).toBe(false);
  });
  it("leaves a legacy-named pin alone when it belongs to a different action", () => {
    fs.mkdirSync(pinsDir(), { recursive: true });
    const shared = legacyPinName("mc", "a1");
    expect(shared).toBe(legacyPinName("mca", "1"));
    fs.writeFileSync(path.join(pinsDir(), shared), JSON.stringify({ namespace: "mca", actionId: "1", owner: "other", status: "pending", paths: [] }));
    pinRecovery("mc", "a1", "rolled_back", {}, "mine");
    expect(pinFiles()).toEqual([newPinName("mc", "a1"), shared].sort());
    expect(recoveryOwnerIsPinned("other")).toBe(true);
  });
  it("releases one journal's action without touching another journal that reuses the id", () => {
    pinRecovery("ledger-a", "act-1", "success", { rollbackData: { kept: true } }, "owner-a");
    pinRecovery("ledger-b", "act-1", "pending", { rollbackData: { kept: true } }, "owner-b");
    expect(() => releaseRecoveryAction("act-1")).toThrow(/completed/);
    expect(() => releaseRecoveryAction("act-1", "ledger-b")).toThrow(/completed/);
    releaseRecoveryAction("act-1", "ledger-a");
    expect(recoveryOwnerIsPinned("owner-a")).toBe(false); expect(recoveryOwnerIsPinned("owner-b")).toBe(true);
    expect(() => releaseRecoveryAction("act-1", "ledger-missing")).toThrow(/completed/);
  });

  it("syncs a whole journal under one pins lock and rewrites only pins that changed", () => {
    const entries = Array.from({ length: 25 }, (_, index) => ({ actionId: `act-${index}`, status: index % 2 ? "pending" : "success", values: { rollbackData: { index } }, owner: `owner-${index}` }));
    const opens = vi.spyOn(fs, "openSync");
    const pinLocks = () => opens.mock.calls.filter(call => String(call[0]).endsWith("recovery-pins.amp-operation.lock")).length;
    syncRecoveryPins("ledger", entries);
    expect(pinLocks()).toBe(1); expect(pinFiles()).toHaveLength(25);
    const stamp = () => new Map(pinFiles().map(name => { const stat = fs.statSync(path.join(pinsDir(), name), { bigint: true }); return [name, `${stat.ino}:${stat.mtimeNs}`] as [string, string]; }));
    const before = stamp();
    entries[3] = { ...entries[3], status: "rolled_back" };
    syncRecoveryPins("ledger", entries, ["act-24", "act-never-existed"]);
    expect(pinLocks()).toBe(2);
    const after = stamp(), changed = [...after].filter(([name, value]) => before.get(name) !== value).map(([name]) => name);
    expect(changed).toEqual([newPinName("ledger", "act-3")]);
    expect(after.size).toBe(24); expect(after.has(newPinName("ledger", "act-24"))).toBe(false);
    expect(readPin(newPinName("ledger", "act-3")).released).toBe(true); expect(recoveryOwnerIsPinned("owner-1")).toBe(true);
  });
  it("gives pinRecovery and the batch the same pin", () => {
    const archive = path.join(dir("backups"), "world.tar.gz"); fs.writeFileSync(archive, "archive");
    const values = { rollbackData: { type: "save", archivePath: archive }, recovery: [{ backupPath: archive }] };
    pinRecovery("single", "act-1", "pending", values, "owner");
    syncRecoveryPins("batch", [{ actionId: "act-1", status: "pending", values, owner: "owner" }]);
    expect({ ...readPin(newPinName("batch", "act-1")), namespace: "single" }).toEqual(readPin(newPinName("single", "act-1")));
    expect(readPin(newPinName("single", "act-1"))).toEqual({ namespace: "single", actionId: "act-1", owner: "owner", status: "pending", paths: [canonicalLocalPath(archive)] });
  });
  it("does not let a journal path that cannot be canonicalised stop pinning, and still protects the real artifact", () => {
    const real = dir("real"), alias = path.join(root, "alias"); link(real, alias);
    const archive = path.join(real, "world.tar.gz"); fs.writeFileSync(archive, "archive");
    expect(() => canonicalLocalPath(path.join(alias, "world.tar.gz"))).toThrow(/link/i);
    const values: Record<string, unknown> = { rollbackData: { archivePath: path.join(alias, "world.tar.gz") } };
    if (process.platform === "win32") values.recovery = [{ backupPath: `${"QRSTUVWXYZ".split("").find(candidate => !fs.existsSync(`${candidate}:\\`))}:\\gone\\backup.tar.gz` }];
    expect(() => pinRecovery("ledger", "act-1", "pending", values, "owner")).not.toThrow();
    expect(readPin(newPinName("ledger", "act-1")).paths).toContain(canonicalLocalPath(archive));
    expect(recoveryIsPinned(archive)).toBe(true);
  });
  it("fails closed on a corrupt pin, names it, and prune reports instead of removing", async () => {
    const kept = artifact("kept.previous-a");
    fs.mkdirSync(pinsDir(), { recursive: true });
    const corrupt = path.join(pinsDir(), "broken.json"); fs.writeFileSync(corrupt, "{\"namespace\":");
    let message = ""; try { recoveryIsPinned(kept); } catch (error) { message = (error as Error).message; }
    expect(message).toContain("Invalid recovery pin"); expect(message).toContain(corrupt);
    expect(() => recoveryOwnerIsPinned("anyone")).toThrow(/Invalid recovery pin/);
    const report = await pruneRecoveryArtifacts(dir("scope"), { olderThanDays: 0, execute: true });
    expect(named(report, kept).skipped).toContain(corrupt); expect(named(report, kept).removed).toBe(false); expect(report.plannedBytes).toBe(0);
    expect(fs.existsSync(kept)).toBe(true);
  });

  /**
   * U2: a ledger reached through another spelling of its path (drive-letter case, a junction) used to get a
   * second pin set. The stale set was never released, so its artifacts were never pruned, and release by the
   * other spelling found nothing.
   */
  describe("U2: one pin set per ledger, whatever the spelling of its path", () => {
    /** One ledger file reached directly and through two directory links. Only `canonical` is the stored identity. */
    function ledgerSpellings(...below: string[]) {
      const real = dir("ledgers"), alias = path.join(root, "ledgers-alias"), other = path.join(root, "ledgers-other");
      link(real, alias); link(real, other);
      const at = (base: string) => path.join(base, ...below, "ledger.json");
      return { real, viaReal: at(real), viaAlias: at(alias), viaOther: at(other), canonical: canonicalLocalPath(at(real)) };
    }
    function archived(name = "world.tar.gz") {
      const archive = path.join(dir("backups"), name); fs.writeFileSync(archive, "archive");
      return { archive, paths: [canonicalLocalPath(archive)], values: { rollbackData: { archivePath: archive } } };
    }
    const writePin = (name: string, pin: Record<string, unknown> | string) => { fs.mkdirSync(pinsDir(), { recursive: true }); fs.writeFileSync(path.join(pinsDir(), name), typeof pin === "string" ? pin : JSON.stringify(pin)); return name; };
    const pinBytes = () => new Map(pinFiles().map(name => [name, fs.readFileSync(path.join(pinsDir(), name), "utf8")] as [string, string]));
    const inPins = (target: unknown) => (path.resolve(String(target)).toLowerCase() + path.sep).startsWith(pinsDir().toLowerCase() + path.sep);
    // Modules that import fs as a namespace see a spy only after the builtin exports are synced.
    const spied = <T>(spy: T): T => { syncBuiltinESMExports(); return spy; };
    const unspy = (spy?: { mockRestore(): void }) => { if (spy) spy.mockRestore(); else vi.restoreAllMocks(); syncBuiltinESMExports(); };
    afterEach(() => unspy());

    it("gives every spelling of an absolute ledger path the same pin", () => {
      const { viaReal, viaAlias, viaOther, canonical } = ledgerSpellings(), { values, paths } = archived();
      fs.writeFileSync(viaReal, "[]");
      pinRecovery(viaReal, "act-1", "pending", values, "owner");
      pinRecovery(viaAlias, "act-1", "pending", values, "owner");
      pinRecovery(viaOther, "act-2", "pending", values, "owner");
      expect(pinFiles()).toEqual([newPinName(canonical, "act-1"), newPinName(canonical, "act-2")].sort());
      expect(readPin(newPinName(canonical, "act-1"))).toEqual({ namespace: canonical, actionId: "act-1", owner: "owner", status: "pending", paths });
    });
    it("identifies a ledger whose directories do not exist yet the same way before and after they are created", () => {
      const { viaReal, viaAlias, canonical } = ledgerSpellings("not", "created", "yet"), { values } = archived();
      pinRecovery(viaAlias, "act-1", "pending", values, "owner");
      fs.mkdirSync(path.dirname(viaReal), { recursive: true }); fs.writeFileSync(viaReal, "[]");
      pinRecovery(viaReal, "act-1", "pending", values, "owner");
      pinRecovery(viaAlias, "act-1", "pending", values, "owner");
      expect(pinFiles()).toEqual([newPinName(canonical, "act-1")]);
    });
    it.runIf(process.platform === "win32")("treats drive-letter and letter case as the same ledger on Windows", () => {
      const { viaReal, canonical } = ledgerSpellings(), { values } = archived();
      const upper = viaReal.toUpperCase(), lowerDrive = viaReal[0].toLowerCase() + viaReal.slice(1);
      expect(new Set([viaReal, upper, lowerDrive]).size).toBe(3);
      for (const spelling of [viaReal, upper, lowerDrive]) pinRecovery(spelling, "act-1", "pending", values, "owner");
      expect(pinFiles()).toEqual([newPinName(canonical, "act-1")]);
      releaseRecoveryActionWhenComplete(upper);
      function releaseRecoveryActionWhenComplete(spelling: string) { pinRecovery(viaReal, "act-1", "success", values, "owner"); releaseRecoveryAction("act-1", spelling); }
      expect(readPin(newPinName(canonical, "act-1")).released).toBe(true);
    });
    it("leaves namespaces that are not absolute paths byte for byte as they are", () => {
      const { values } = archived(), labels = ["Ledger", "ledger", "ledgers/main.json", "..\\ledger.json"];
      for (const label of labels) pinRecovery(label, "act-1", "pending", values, "owner");
      expect(pinFiles()).toEqual(labels.map(label => newPinName(label, "act-1")).sort());
      for (const label of labels) expect(readPin(newPinName(label, "act-1")).namespace).toBe(label);
      pinRecovery("Ledger", "act-1", "success", values, "owner");
      releaseRecoveryAction("act-1", "Ledger");
      expect(readPin(newPinName("Ledger", "act-1")).released).toBe(true); expect(readPin(newPinName("ledger", "act-1")).released).toBeFalsy();
      expect(() => releaseRecoveryAction("act-1", "LEDGER")).toThrow(/completed/);
    });

    it("adopts agreeing records from a third spelling and from both file-name formats, keeping owner and release", () => {
      const { viaReal, viaAlias, viaOther, canonical } = ledgerSpellings(), { archive, values, paths } = archived();
      const record = (namespace: string) => ({ namespace, actionId: "act-1", owner: "first-owner", status: "success", paths, released: true });
      writePin(newPinName(viaAlias, "act-1"), record(viaAlias));
      writePin(legacyPinName(viaOther, "act-1"), record(viaOther));
      writePin(legacyPinName(canonical, "act-1"), record(canonical));
      // Another journal's record of the same action id is not this ledger's.
      writePin(newPinName("label", "act-1"), { ...record("label"), released: false });
      syncRecoveryPins(viaReal, [{ actionId: "act-1", status: "success", values }]);
      expect(pinFiles()).toEqual([newPinName(canonical, "act-1"), newPinName("label", "act-1")].sort());
      expect(readPin(newPinName(canonical, "act-1"))).toEqual({ namespace: canonical, actionId: "act-1", owner: "first-owner", status: "success", paths, released: true });
      expect(recoveryIsPinned(archive)).toBe(true); expect(readPin(newPinName("label", "act-1")).released).toBe(false);
    });
    it("applies the journal's own transition to an adopted record, as it does for a pin under the same spelling", () => {
      const { viaReal, viaAlias, canonical } = ledgerSpellings(), { archive, values, paths } = archived();
      writePin(newPinName(viaAlias, "act-1"), { namespace: viaAlias, actionId: "act-1", owner: "owner", status: "pending", paths });
      syncRecoveryPins(viaReal, [{ actionId: "act-1", status: "success", values, owner: "" }]);
      expect(pinFiles()).toEqual([newPinName(canonical, "act-1")]);
      // The entry named no owner, so the one on record is kept; evidence of a completed action stays pinned.
      expect(readPin(newPinName(canonical, "act-1"))).toMatchObject({ owner: "owner", status: "success" }); expect(recoveryIsPinned(archive)).toBe(true);
      syncRecoveryPins(viaAlias, [{ actionId: "act-1", status: "rolled_back", values, owner: "owner" }]);
      expect(readPin(newPinName(canonical, "act-1"))).toMatchObject({ status: "rolled_back", released: true }); expect(recoveryIsPinned(archive)).toBe(false);
    });
    it("removes agreeing records of an evicted action under every spelling", () => {
      const { viaReal, viaAlias, canonical } = ledgerSpellings();
      writePin(newPinName(viaAlias, "act-1"), { namespace: viaAlias, actionId: "act-1", owner: "owner", status: "success", paths: [], released: true });
      writePin(newPinName(viaAlias, "act-2"), { namespace: viaAlias, actionId: "act-2", owner: "owner", status: "success", paths: [], released: true });
      writePin(newPinName(canonical, "act-2"), { namespace: canonical, actionId: "act-2", owner: "owner", status: "pending", paths: [] });
      syncRecoveryPins(viaReal, [], ["act-1", "act-2", "act-never-existed"]);
      // act-2's records disagreed, so only the journal's own pin went.
      expect(pinFiles()).toEqual([newPinName(viaAlias, "act-2")]);
    });

    const conflicts: Array<[string, Record<string, unknown>, Record<string, unknown>]> = [
      ["owner", { owner: "owner-a" }, { owner: "owner-b" }],
      ["status", { status: "success" }, { status: "rolled_back" }],
      ["paths", {}, { paths: [] }],
      ["release state", { released: true }, {}],
    ];
    it.each(conflicts)("leaves records that disagree on %s untouched and protecting, and release names them", (field, first, second) => {
      const { viaReal, viaAlias, viaOther, canonical } = ledgerSpellings(), { archive, values, paths } = archived();
      const base = { actionId: "act-1", owner: "owner", status: "success", paths };
      const a = writePin(newPinName(viaAlias, "act-1"), { namespace: viaAlias, ...base, ...first });
      const b = writePin(legacyPinName(viaOther, "act-1"), { namespace: viaOther, ...base, ...second });
      const before = pinBytes();
      for (const spelling of [viaReal, viaAlias, viaOther, undefined]) {
        let message = ""; try { releaseRecoveryAction("act-1", spelling); } catch (error) { message = (error as Error).message; }
        expect(message).toContain(`disagree on ${field}`); expect(message).toContain(a); expect(message).toContain(b); expect(message).toContain("Nothing was released");
        expect(pinBytes()).toEqual(before);
      }
      // The journal can still be written: its own pin appears, the disagreeing records stay byte for byte.
      syncRecoveryPins(viaReal, [{ actionId: "act-1", status: "rolled_back", values, owner: "owner" }], []);
      expect(readPin(newPinName(canonical, "act-1"))).toMatchObject({ namespace: canonical, status: "rolled_back", released: true });
      expect(pinBytes().get(a)).toBe(before.get(a)); expect(pinBytes().get(b)).toBe(before.get(b)); expect(pinFiles()).toHaveLength(3);
      expect(recoveryIsPinned(archive)).toBe(true);
      syncRecoveryPins(viaReal, [], ["act-1"]);
      expect(pinFiles()).toEqual([a, b].sort()); expect(recoveryIsPinned(archive)).toBe(true);
      expect(() => releaseRecoveryAction("act-1", viaReal)).toThrow(/disagree on/);
    });
    it("does not adopt a record whose owner differs from the entry's owner", () => {
      const { viaReal, viaAlias, canonical } = ledgerSpellings(), { values, paths } = archived();
      const stale = writePin(newPinName(viaAlias, "act-1"), { namespace: viaAlias, actionId: "act-1", owner: "earlier-owner", status: "pending", paths });
      const before = pinBytes().get(stale);
      syncRecoveryPins(viaReal, [{ actionId: "act-1", status: "rolled_back", values, owner: "journal-owner" }]);
      expect(pinBytes().get(stale)).toBe(before); expect(readPin(newPinName(canonical, "act-1")).owner).toBe("journal-owner");
      expect(recoveryOwnerIsPinned("earlier-owner")).toBe(true);
    });
    it("refuses to release over a pin file that is named for the action but records another", () => {
      const { viaReal, viaAlias, canonical } = ledgerSpellings();
      writePin(newPinName(viaAlias, "act-1"), { namespace: viaAlias, actionId: "act-1", owner: "owner", status: "success", paths: [] });
      const foreign = writePin(newPinName(canonical, "act-1"), { namespace: "another-journal", actionId: "act-9", owner: "other", status: "pending", paths: [] });
      const before = pinBytes();
      expect(() => releaseRecoveryAction("act-1", viaReal)).toThrow(/records another/);
      expect(pinBytes()).toEqual(before); expect(before.has(foreign)).toBe(true);
    });

    it("releases through any spelling once the records agree", () => {
      const { viaReal, viaAlias, viaOther, canonical } = ledgerSpellings(), { archive, values, paths } = archived();
      pinRecovery(viaReal, "act-1", "success", values, "owner");
      expect(recoveryIsPinned(archive)).toBe(true);
      releaseRecoveryAction("act-1", viaOther);
      expect(pinFiles()).toEqual([newPinName(canonical, "act-1")]); expect(recoveryIsPinned(archive)).toBe(false);
      // Agreeing duplicates written before the fix are folded into the one released pin.
      for (const spelling of [viaAlias, viaOther]) writePin(newPinName(spelling, "act-2"), { namespace: spelling, actionId: "act-2", owner: "owner", status: "success", paths });
      expect(recoveryIsPinned(archive)).toBe(true);
      releaseRecoveryAction("act-2", viaReal);
      expect(pinFiles()).toEqual([newPinName(canonical, "act-1"), newPinName(canonical, "act-2")].sort());
      expect(readPin(newPinName(canonical, "act-2"))).toEqual({ namespace: canonical, actionId: "act-2", owner: "owner", status: "success", paths, released: true });
      expect(recoveryIsPinned(archive)).toBe(false);
      expect(() => releaseRecoveryAction("act-2", path.join(root, "some", "other", "ledger.json"))).toThrow(/completed/);
    });

    it("keeps the artifact pinned when adoption is interrupted, before or after the canonical write, and finishes on the next sync", () => {
      const { viaReal, viaAlias, canonical } = ledgerSpellings(), { archive, values, paths } = archived();
      const stale = writePin(newPinName(viaAlias, "act-1"), { namespace: viaAlias, actionId: "act-1", owner: "owner", status: "pending", paths });
      const rolledBack = () => syncRecoveryPins(viaReal, [{ actionId: "act-1", status: "rolled_back", values, owner: "owner" }]);
      // Interrupted before the canonical pin exists.
      const rename = spied(vi.spyOn(fs, "renameSync").mockImplementationOnce(() => { throw new Error("power lost before rename"); }));
      expect(rolledBack).toThrow(/power lost before rename/);
      unspy(rename);
      expect(pinFiles()).toEqual([stale]); expect(recoveryIsPinned(archive)).toBe(true);
      // Interrupted after it was written and before the old record was unlinked: the canonical pin holds the
      // adopted protection, not yet the journal's release.
      const realUnlink = fs.unlinkSync.bind(fs);
      const unlink = spied(vi.spyOn(fs, "unlinkSync").mockImplementation(((target: fs.PathLike) => { if (path.basename(String(target)) === stale) throw new Error("power lost before unlink"); return realUnlink(target); }) as never));
      expect(rolledBack).toThrow(/power lost before unlink/);
      unspy(unlink);
      expect(pinFiles()).toEqual([newPinName(canonical, "act-1"), stale].sort());
      expect(readPin(newPinName(canonical, "act-1"))).toEqual({ namespace: canonical, actionId: "act-1", owner: "owner", status: "pending", paths });
      expect(recoveryIsPinned(archive)).toBe(true);
      rolledBack();
      expect(pinFiles()).toEqual([newPinName(canonical, "act-1")]); expect(readPin(newPinName(canonical, "act-1"))).toMatchObject({ status: "rolled_back", released: true });
      expect(recoveryIsPinned(archive)).toBe(false);
    });
    it("keeps the artifact pinned when a release is interrupted, and the release can be repeated", () => {
      const { viaReal, viaAlias, canonical } = ledgerSpellings(), { archive, paths } = archived();
      const stale = writePin(newPinName(viaAlias, "act-1"), { namespace: viaAlias, actionId: "act-1", owner: "owner", status: "success", paths });
      const realUnlink = fs.unlinkSync.bind(fs);
      const unlink = spied(vi.spyOn(fs, "unlinkSync").mockImplementation(((target: fs.PathLike) => { if (path.basename(String(target)) === stale) throw new Error("power lost before unlink"); return realUnlink(target); }) as never));
      expect(() => releaseRecoveryAction("act-1", viaReal)).toThrow(/power lost before unlink/);
      unspy(unlink);
      expect(pinFiles()).toEqual([newPinName(canonical, "act-1"), stale].sort()); expect(readPin(newPinName(canonical, "act-1")).released).toBeFalsy();
      expect(recoveryIsPinned(archive)).toBe(true);
      releaseRecoveryAction("act-1", viaAlias);
      expect(pinFiles()).toEqual([newPinName(canonical, "act-1")]); expect(recoveryIsPinned(archive)).toBe(false);
    });

    it.each([
      ["cannot be parsed", "{\"namespace\":"],
      ["names no action", JSON.stringify({ paths: [] })],
    ])("consolidates nothing while a pin record %s, yet still writes the journal's pins", (_label, content) => {
      const { viaReal, viaAlias, canonical } = ledgerSpellings(), { archive, values, paths } = archived();
      const stale = writePin(newPinName(viaAlias, "act-1"), { namespace: viaAlias, actionId: "act-1", owner: "owner", status: "pending", paths });
      const broken = writePin("broken.json", content), before = pinBytes();
      expect(() => syncRecoveryPins(viaReal, [{ actionId: "act-1", status: "rolled_back", values, owner: "owner" }, { actionId: "act-2", status: "pending", values, owner: "owner" }], ["act-1"])).not.toThrow();
      expect(pinBytes().get(stale)).toBe(before.get(stale)); expect(pinBytes().get(broken)).toBe(before.get(broken));
      expect(readPin(newPinName(canonical, "act-2"))).toMatchObject({ status: "pending" });
      if (content.startsWith("{\"namespace\"")) expect(() => releaseRecoveryAction("act-1", viaReal)).toThrow(/Invalid recovery pin/);
      fs.unlinkSync(path.join(pinsDir(), broken));
      syncRecoveryPins(viaReal, [{ actionId: "act-1", status: "pending", values, owner: "owner" }]);
      expect(pinFiles()).toEqual([newPinName(canonical, "act-1"), newPinName(canonical, "act-2")].sort()); expect(recoveryIsPinned(archive)).toBe(true);
    });
    it("stops at the journal's own pin when it is the unreadable record, as before", () => {
      const { viaReal, canonical } = ledgerSpellings(), { values } = archived();
      const own = writePin(newPinName(canonical, "act-1"), "{\"namespace\":");
      expect(() => pinRecovery(viaReal, "act-1", "rolled_back", values, "owner")).toThrow(/Invalid recovery pin/);
      expect(fs.readFileSync(path.join(pinsDir(), own), "utf8")).toBe("{\"namespace\":");
    });
    it("reads no pin and consolidates nothing beyond the inventory bound, yet still writes the journal's pin", () => {
      const { viaReal, viaAlias, canonical } = ledgerSpellings(), { values, paths } = archived();
      const stale = writePin(newPinName(viaAlias, "act-1"), { namespace: viaAlias, actionId: "act-1", owner: "owner", status: "pending", paths });
      const realReaddir = fs.readdirSync.bind(fs) as (...args: unknown[]) => unknown;
      vi.spyOn(fs, "readdirSync").mockImplementation(((target: unknown, ...rest: unknown[]) => inPins(target) ? Array.from({ length: 100001 }, (_, index) => `f${index}.json`) : realReaddir(target, ...rest)) as never);
      const reads = vi.spyOn(fs, "readFileSync");
      syncRecoveryPins(viaReal, [{ actionId: "act-1", status: "pending", values, owner: "owner" }]);
      expect(reads.mock.calls.filter(call => inPins(call[0])).map(call => path.basename(String(call[0])))).toEqual([newPinName(canonical, "act-1")]);
      unspy();
      expect(pinFiles()).toEqual([newPinName(canonical, "act-1"), stale].sort());
    });

    it("migrates and then maintains a 1,000-pin ledger with one directory listing per call and no rescan of other pins", () => {
      const { viaReal, viaAlias, canonical } = ledgerSpellings(), { values, paths } = archived();
      const entries = Array.from({ length: 1000 }, (_, index) => ({ actionId: `act-${index}`, status: index % 2 ? "pending" : "success", values, owner: `owner-${index}` }));
      for (const entry of entries) writePin(newPinName(viaAlias, entry.actionId), { namespace: viaAlias, actionId: entry.actionId, owner: entry.owner, status: entry.status, paths, ...(entry.actionId === "act-0" ? { released: true } : {}) });
      const opens = vi.spyOn(fs, "openSync"), lists = vi.spyOn(fs, "readdirSync"), reads = spied(vi.spyOn(fs, "readFileSync"));
      const io = <T>(fn: () => T) => {
        opens.mockClear(); lists.mockClear(); reads.mockClear();
        const started = Date.now(); fn();
        const inside = (calls: unknown[][]) => calls.filter(call => inPins(call[0]));
        return { ms: Date.now() - started, locks: opens.mock.calls.filter(call => String(call[0]).endsWith("recovery-pins.amp-operation.lock")).length,
          writes: inside(opens.mock.calls).filter(call => String(call[0]).endsWith(".tmp")).length, lists: inside(lists.mock.calls).filter(call => path.resolve(String(call[0])).toLowerCase() === pinsDir().toLowerCase()).length, reads: inside(reads.mock.calls).length };
      };
      // Upgrade: every pin written under the other spelling is adopted once.
      const migrated = io(() => syncRecoveryPins(viaReal, entries));
      expect(migrated).toMatchObject({ locks: 1, lists: 1, reads: 1000, writes: 1000 });
      expect(pinFiles()).toEqual(entries.map(entry => newPinName(canonical, entry.actionId)).sort());
      expect(readPin(newPinName(canonical, "act-0")).released).toBe(true); expect(readPin(newPinName(canonical, "act-7")).owner).toBe("owner-7");
      // Steady state: a full reconcile reads each of its own pins once and writes nothing.
      const reconciled = io(() => syncRecoveryPins(viaAlias, entries));
      expect(reconciled).toMatchObject({ locks: 1, lists: 1, reads: 1000, writes: 0 });
      // One changed entry and one eviction read those two pins only, not the other 998.
      const mutated = io(() => syncRecoveryPins(viaReal, [{ ...entries[3], status: "rolled_back" }], ["act-999"]));
      expect(mutated).toMatchObject({ locks: 1, lists: 1, reads: 2, writes: 1 });
      expect(pinFiles()).toHaveLength(999); expect(readPin(newPinName(canonical, "act-3")).released).toBe(true);
      // A record that appears later under another spelling (an older build still running) is still found and adopted.
      const late = writePin(newPinName(viaAlias, "act-5"), { namespace: viaAlias, actionId: "act-5", owner: "owner-5", status: "pending", paths });
      const adopted = io(() => syncRecoveryPins(viaReal, [entries[5]]));
      expect(adopted).toMatchObject({ locks: 1, lists: 1, reads: 2, writes: 0 });
      expect(pinFiles()).toHaveLength(999); expect(pinFiles()).not.toContain(late);
      // A generous ceiling against a per-entry rescan creeping back in; not a measured performance claim.
      for (const pass of [reconciled, mutated, adopted]) expect(pass.ms).toBeLessThan(5000);
    }, 120000);
  });

  it("returns the retained previous directory so a journal can pin it by path", async () => {
    const target = dir("scope", "world"); fs.writeFileSync(path.join(target, "level.dat"), "old");
    const staged = dir("scope", "staged"); fs.writeFileSync(path.join(staged, "level.dat"), "new");
    const previousPath = await replaceDirectory(staged, target);
    expect(previousPath).toMatch(/world\.previous-[0-9a-f-]{36}$/); expect(fs.readFileSync(path.join(previousPath!, "level.dat"), "utf8")).toBe("old");
    expect(fs.readFileSync(path.join(target, "level.dat"), "utf8")).toBe("new");
    pinRecovery("ledger", "act-1", "pending", { recovery: [{ target, previousPath }] }, "journal-owner");
    expect(recoveryIsPinned(previousPath!)).toBe(true);
    const report = await pruneRecoveryArtifacts(dir("scope"), { olderThanDays: 0, execute: true });
    expect(report.artifacts).toHaveLength(1); expect(report.artifacts[0].pinned).toBe(true); expect(fs.existsSync(previousPath!)).toBe(true);
    expect(await replaceDirectory(dir("scope", "staged-2"), path.join(root, "scope", "fresh"))).toBeUndefined();
    const discarded = dir("scope", "trial"); expect(await replaceDirectory(dir("scope", "staged-3"), discarded, false)).toBeUndefined();
  });
  it("leaves no registration behind when the replacement fails and the original is put back", async () => {
    const target = dir("scope", "world"); fs.writeFileSync(path.join(target, "level.dat"), "old");
    await expect(replaceDirectory(path.join(root, "scope", "missing-staged"), target)).rejects.toThrow();
    expect(fs.readFileSync(path.join(target, "level.dat"), "utf8")).toBe("old");
    expect(fs.readdirSync(recordsDir()).filter(name => name.endsWith(".json"))).toEqual([]);
    expect(fs.readdirSync(path.join(root, "scope")).filter(name => name.includes(".previous-"))).toEqual([]);
  });
});
