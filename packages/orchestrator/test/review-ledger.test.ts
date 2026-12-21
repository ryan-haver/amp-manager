import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { syncBuiltinESMExports } from "node:module";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ActionHistoryEntry } from "@amp-manager/types";
import { ActionLedger } from "../src/index.js";
import { SecretRecoveryStore } from "../src/secret-recovery-store.js";
import { syncEngineMod } from "../src/workspace-loader.js";

/**
 * Review finding #14: every ledger mutation re-pinned every entry (thousands of fsyncs), one legacy plaintext
 * snapshot stopped all writes when the key was unset, one row on a missing drive stopped the ledger from loading,
 * and rollback could run twice, misreport a ledger failure as a failed restore, or read through an unchecked path.
 */
describe("action ledger (review #14)", () => {
  let root: string; let file: string;
  const pinDir = () => path.join(root, "state", "recovery-pins");
  const pins = (): Array<{ namespace?: string; actionId: string; owner?: string; status: string; paths: string[]; released?: boolean }> =>
    fs.existsSync(pinDir()) ? fs.readdirSync(pinDir()).filter(name => name.endsWith(".json")).map(name => JSON.parse(fs.readFileSync(path.join(pinDir(), name), "utf8"))) : [];
  const pinOf = (actionId: string) => pins().find(pin => pin.actionId === actionId);
  const onDisk = (): ActionHistoryEntry[] => JSON.parse(fs.readFileSync(file, "utf8"));
  /** Counts fsyncSync calls from every module, including the built packages that import fs as a namespace. */
  function fsyncsOf<T>(fn: () => T): { value: T; fsyncs: number } {
    const real = fs.fsyncSync; let count = 0;
    fs.fsyncSync = ((fd: number) => { count++; return real(fd); }) as typeof fs.fsyncSync;
    syncBuiltinESMExports();
    try { const value = fn(); return { value, fsyncs: count }; }
    finally { fs.fsyncSync = real; syncBuiltinESMExports(); }
  }
  const seed = (count: number) => fs.writeFileSync(file, JSON.stringify(Array.from({ length: count }, (_, i) => ({
    actionId: `seed-${i}`, timestamp: new Date(Date.now() - (count - i) * 1000).toISOString(), type: "test", status: "success", description: `seed ${i}`, details: { operationOwner: `owner-${i}` } }))));
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "amp-review-ledger-")); file = path.join(root, "ledger.json");
    vi.stubEnv("AMP_STATE_DIR", path.join(root, "state"));
  });
  afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); fs.rmSync(root, { recursive: true, force: true }); });

  describe("recovery pins are synchronised in one batch (#14.1)", () => {
    it("keeps the fsync count of a mutation small and independent of the ledger size", () => {
      const measure = (count: number) => {
        file = path.join(root, `ledger-${count}.json`); seed(count);
        new ActionLedger(file); // first load of a journal without pins writes each pin once
        const reopened = fsyncsOf(() => new ActionLedger(file));
        const ledger = reopened.value;
        const recorded = fsyncsOf(() => ledger.recordAction({ type: "test", status: "pending", description: "wrapper operation" }));
        const updated = fsyncsOf(() => ledger.updateActionStatus(recorded.value.actionId, "success"));
        const read = fsyncsOf(() => ledger.getAction(recorded.value.actionId));
        expect(ledger.getHistory()).toHaveLength(count + 1);
        return { reopened: reopened.fsyncs, recorded: recorded.fsyncs, updated: updated.fsyncs, read: read.fsyncs };
      };
      const small = measure(40), large = measure(300);
      // The counter sees the built packages' writes (a ledger write is always synced), so the bounds below are real.
      expect(small.recorded).toBeGreaterThan(0);
      // One ledger write plus at most two pin writes and their locks: a constant, where it used to be ~4 per entry.
      for (const counts of [small, large]) {
        expect(counts.reopened).toBeLessThanOrEqual(4); expect(counts.read).toBe(0);
        expect(counts.recorded).toBeLessThanOrEqual(16); expect(counts.updated).toBeLessThanOrEqual(16);
      }
      expect(large.recorded).toBe(small.recorded); expect(large.updated).toBe(small.updated); expect(large.reopened).toBe(small.reopened);
    });

    it("pins conservatively, releases on completion and deletes the pins of evicted entries", async () => {
      const ledger = new ActionLedger(file, 5);
      const pending = ledger.recordAction({ type: "test", status: "pending", description: "in flight" });
      expect(pinOf(pending.actionId)).toMatchObject({ status: "pending", paths: [] }); expect(pinOf(pending.actionId)?.released).toBeFalsy();
      ledger.updateActionStatus(pending.actionId, "success");
      expect(pinOf(pending.actionId)).toMatchObject({ status: "success", released: true });
      const world = path.join(root, "world"); fs.mkdirSync(world); fs.writeFileSync(path.join(world, "level.dat"), "v1");
      const backup = await new syncEngineMod.SaveBackupManager().createBackup({ sourcePath: world, backupDir: path.join(root, "bk") });
      const kept = ledger.recordAction({ type: "backup", status: "success", description: "evidence", rollbackData: { type: "save_backup", backupPath: backup.archivePath, targetPath: world } });
      expect(pinOf(kept.actionId)?.paths).toHaveLength(1); expect(pinOf(kept.actionId)?.released).toBeFalsy();
      for (let i = 0; i < 20; i++) ledger.recordAction({ type: "test", status: "success", description: `filler ${i}` });
      const live = ledger.getHistory().map(entry => entry.actionId);
      // Entries with rollback evidence are never evicted; every other evicted entry takes its pin with it.
      expect(live).toContain(kept.actionId); expect(live).not.toContain(pending.actionId); expect(live).toHaveLength(5);
      expect(pins().map(pin => pin.actionId).sort()).toEqual([...live].sort());
      expect((await ledger.rollbackAction(kept.actionId)).success).toBe(true);
      expect(pinOf(kept.actionId)).toMatchObject({ status: "rolled_back", released: true });
      // An entry evicted by the very transaction that recorded it leaves no pin behind either.
      file = path.join(root, "full.json");
      const full = new ActionLedger(file, 1);
      const evidence = full.recordAction({ type: "backup", status: "success", description: "evidence", rollbackData: { type: "save_backup", backupPath: backup.archivePath, targetPath: world } });
      const transient = full.recordAction({ type: "test", status: "success", description: "evicted at once" });
      expect(full.getHistory().map(entry => entry.actionId)).toEqual([evidence.actionId]);
      expect(pinOf(transient.actionId)).toBeUndefined();
    });

    it.runIf(process.platform === "win32")("loads and writes a ledger holding a row whose backup is on a missing drive", () => {
      const letter = "QYXWVU".split("").find(candidate => !fs.existsSync(`${candidate}:/`));
      if (!letter) return;
      fs.writeFileSync(file, JSON.stringify([{ actionId: "old-backup", timestamp: new Date().toISOString(), type: "backup", status: "success", description: "backup on a since-unmounted drive",
        rollbackData: { type: "save_backup", backupPath: `${letter}:/backups/w.tar.gz`, targetPath: path.join(root, "world") } }]));
      const ledger = new ActionLedger(file);
      expect(ledger.getHistory()).toHaveLength(1);
      expect(ledger.recordAction({ type: "test", status: "success", description: "unrelated write" }).status).toBe("success");
      expect(ledger.updateActionStatus("old-backup", "success")?.status).toBe("success");
      // The evidence stays pinned under the path as recorded.
      expect(pinOf("old-backup")?.paths).toEqual([`${letter.toLowerCase()}:\\backups\\w.tar.gz`]); expect(pinOf("old-backup")?.released).toBeFalsy();
    });
  });

  /**
   * U2: the pin namespace was the ledger path after `path.resolve` only, so the same ledger opened through a
   * directory link or another letter case got a second pin set that nothing ever released.
   */
  describe("one pin set per ledger, whatever the spelling of its path (U2)", () => {
    const sha = (value: string) => crypto.createHash("sha256").update(value).digest("hex");
    const pairName = (namespace: string, actionId: string) => `${sha(JSON.stringify([namespace, actionId]))}.json`;
    const concatName = (namespace: string, actionId: string) => `${sha(namespace + actionId)}.json`;
    const pinsOf = (actionId: string) => pins().filter(pin => pin.actionId === actionId);
    /** The ledger directory reached through an operator-controlled link, trusted so the ledger can be written through it. */
    function linked() {
      const real = path.join(root, "data"), alias = path.join(root, "data-link");
      fs.mkdirSync(real); fs.symlinkSync(real, alias, "junction");
      vi.stubEnv("AMP_TRUSTED_ROOTS", alias);
      return { viaReal: path.join(real, "ledger.json"), viaAlias: path.join(alias, "ledger.json") };
    }
    async function backedUp() {
      const world = path.join(root, "world"); fs.mkdirSync(world); fs.writeFileSync(path.join(world, "level.dat"), "v1");
      const backup = await new syncEngineMod.SaveBackupManager().createBackup({ sourcePath: world, backupDir: path.join(root, "bk") });
      return { world, archive: backup.archivePath };
    }

    it("shares the pins between both spellings within the fsync budget, and releases by either", async () => {
      const { viaReal, viaAlias } = linked(), { world, archive } = await backedUp();
      const first = new ActionLedger(viaReal);
      const kept = first.recordAction({ type: "backup", status: "success", description: "evidence", rollbackData: { type: "save_backup", backupPath: archive, targetPath: world } });
      for (let i = 0; i < 10; i++) first.recordAction({ type: "test", status: "success", description: `filler ${i}` });
      const before = JSON.stringify(pins());
      const reopened = fsyncsOf(() => new ActionLedger(viaAlias));
      expect(reopened.fsyncs).toBeLessThanOrEqual(4); expect(JSON.stringify(pins())).toBe(before);
      const second = reopened.value;
      const later = second.recordAction({ type: "test", status: "pending", description: "recorded through the link" });
      second.updateActionStatus(later.actionId, "success");
      const ids = pins().map(pin => pin.actionId);
      expect(new Set(ids).size).toBe(ids.length); expect([...ids].sort()).toEqual(second.getHistory().map(entry => entry.actionId).sort());
      expect([...new Set(pins().map(pin => pin.namespace))]).toEqual([syncEngineMod.canonicalLocalPath(viaReal)]);
      expect(syncEngineMod.recoveryIsPinned(archive)).toBe(true);
      syncEngineMod.releaseRecoveryAction(kept.actionId, viaAlias);
      expect(syncEngineMod.recoveryIsPinned(archive)).toBe(false);
      // The operator's release survives the next load under the other spelling.
      new ActionLedger(viaReal);
      expect(pinsOf(kept.actionId)).toHaveLength(1); expect(pinOf(kept.actionId)?.released).toBe(true);
    });

    it("adopts pins an earlier version wrote under another spelling, and leaves the ones that disagree", async () => {
      const { viaReal, viaAlias } = linked(), { world, archive } = await backedUp();
      const paths = [syncEngineMod.canonicalLocalPath(archive)], canonical = syncEngineMod.canonicalLocalPath(viaReal);
      const row = (actionId: string, status: string) => ({ actionId, timestamp: new Date().toISOString(), type: "backup", status, description: actionId,
        details: { operationOwner: `owner-${actionId}` }, rollbackData: { type: "save_backup", backupPath: archive, targetPath: world } });
      fs.writeFileSync(viaReal, JSON.stringify([row("released", "success"), row("in-flight", "pending"), row("disputed", "success")]));
      fs.mkdirSync(pinDir(), { recursive: true });
      const old = (name: string, actionId: string, status: string, extra: Record<string, unknown> = {}) =>
        fs.writeFileSync(path.join(pinDir(), name), JSON.stringify({ namespace: viaAlias, actionId, owner: `owner-${actionId}`, status, paths, ...extra }));
      old(pairName(viaAlias, "released"), "released", "success", { released: true });
      old(concatName(viaAlias, "in-flight"), "in-flight", "pending");
      old(pairName(viaAlias, "disputed"), "disputed", "success", { released: true });
      old(concatName(viaAlias, "disputed"), "disputed", "success");
      const disputed = [pairName(viaAlias, "disputed"), concatName(viaAlias, "disputed")].map(name => fs.readFileSync(path.join(pinDir(), name), "utf8"));

      const ledger = new ActionLedger(viaReal);
      expect(pinsOf("released")).toEqual([{ namespace: canonical, actionId: "released", owner: "owner-released", status: "success", paths, released: true }]);
      expect(pinsOf("in-flight")).toEqual([{ namespace: canonical, actionId: "in-flight", owner: "owner-in-flight", status: "pending", paths }]);
      // Two records that disagree on release state: both stay byte for byte beside the journal's own pin.
      expect(pinsOf("disputed")).toHaveLength(3);
      expect([pairName(viaAlias, "disputed"), concatName(viaAlias, "disputed")].map(name => fs.readFileSync(path.join(pinDir(), name), "utf8"))).toEqual(disputed);
      expect(syncEngineMod.recoveryIsPinned(archive)).toBe(true);
      expect(() => syncEngineMod.releaseRecoveryAction("disputed", viaReal)).toThrow(/disagree on release state.*Nothing was released/);
      // The ledger keeps working around them.
      expect(ledger.recordAction({ type: "test", status: "success", description: "unrelated write" }).status).toBe("success");
      expect(ledger.updateActionStatus("in-flight", "success")?.status).toBe("success");
      expect(pinsOf("in-flight")).toHaveLength(1); expect(pinsOf("disputed")).toHaveLength(3);
    });

    it.runIf(process.platform === "win32")("does not duplicate pins when the path differs only by letter case", () => {
      seed(20);
      new ActionLedger(file);
      const before = JSON.stringify(pins());
      const reopened = fsyncsOf(() => new ActionLedger(file.toUpperCase()));
      expect(reopened.fsyncs).toBeLessThanOrEqual(4); expect(JSON.stringify(pins())).toBe(before);
      reopened.value.recordAction({ type: "test", status: "success", description: "through the other case" });
      const ids = pins().map(pin => pin.actionId);
      expect(ids).toHaveLength(21); expect(new Set(ids).size).toBe(21);
    });
  });

  describe("legacy plaintext snapshots without the recovery key (#14.2)", () => {
    const legacy = (cfg: string, extra: Record<string, unknown> = {}) => [{ actionId: "legacy", timestamp: new Date().toISOString(), type: "config_patch", status: "success", description: "Legacy entry",
      rollbackData: { type: "config_snapshot", targetPath: cfg, previousConfigContent: "rcon.password=legacy-canary\n" }, ...extra }];
    it("does not stop unrelated writes, never writes a new plaintext snapshot and migrates once the key is available", async () => {
      const cfg = path.join(root, "server.properties"); fs.writeFileSync(cfg, "motd=Changed\n");
      fs.writeFileSync(file, JSON.stringify(legacy(cfg)));
      vi.stubEnv("AMP_CREDENTIALS_SECRET", "");
      const ledger = new ActionLedger(file);
      expect(JSON.stringify(ledger.getHistory())).not.toContain("legacy-canary");
      const unrelated = ledger.recordAction({ type: "test", status: "pending", description: "unrelated operation" });
      expect(ledger.updateActionStatus(unrelated.actionId, "success")?.status).toBe("success");
      expect(ledger.recordAction({ type: "backup", status: "success", description: "unrelated backup", rollbackData: { type: "save_backup", backupPath: path.join(root, "b.tar.gz"), targetPath: path.join(root, "w") } }).status).toBe("success");
      expect(ledger.updateActionStatus("legacy", "success", { reviewed: true })?.details?.reviewed).toBe(true);
      expect(onDisk()).toHaveLength(3);
      // The legacy row is left exactly as recoverable as it was: not dropped, not half-migrated.
      expect(onDisk()[0].rollbackData?.previousConfigContent).toBe("rcon.password=legacy-canary\n");
      expect(fs.existsSync(`${file}.recovery`)).toBe(false);
      // A new snapshot is the entry being written: without the key it is refused, not stored in plaintext.
      expect(() => ledger.recordAction({ type: "config_patch", status: "success", description: "keyless patch", rollbackData: { type: "config_snapshot", targetPath: cfg, previousConfigContent: "rcon.password=fresh-canary\n" } })).toThrow();
      expect(fs.readFileSync(file, "utf8")).not.toContain("fresh-canary"); expect(ledger.getHistory()).toHaveLength(3);
      const refused = await ledger.rollbackAction("legacy");
      expect(refused.success).toBe(false); expect(refused.message).toMatch(/requires migration with AMP_CREDENTIALS_SECRET/);
      expect(fs.readFileSync(cfg, "utf8")).toBe("motd=Changed\n");
      expect(ledger.getAction("legacy")).toMatchObject({ status: "success" }); expect(ledger.getAction("legacy")?.details?.rollbackClaim).toBeUndefined();

      vi.stubEnv("AMP_CREDENTIALS_SECRET", "review-fixture-key");
      const migrated = new ActionLedger(file);
      expect(fs.readFileSync(file, "utf8")).not.toContain("legacy-canary");
      expect(onDisk()[0].rollbackData?.previousConfigSnapshotId).toMatch(/^[a-f0-9-]{36}$/);
      for (const artifact of fs.readdirSync(`${file}.recovery`)) expect(fs.readFileSync(path.join(`${file}.recovery`, artifact), "utf8")).not.toContain("legacy-canary");
      expect((await migrated.rollbackAction("legacy")).success).toBe(true);
      expect(fs.readFileSync(cfg, "utf8")).toBe("rcon.password=legacy-canary\n");
    });

    it("still redacts raw update values without the key", () => {
      const cfg = path.join(root, "server.properties");
      fs.writeFileSync(file, JSON.stringify(legacy(cfg, { rollbackData: undefined, details: { updates: { "rcon.password": "updates-canary", motd: "x" } } })));
      vi.stubEnv("AMP_CREDENTIALS_SECRET", "");
      const ledger = new ActionLedger(file);
      expect(JSON.stringify(ledger.getHistory())).not.toContain("updates-canary");
      ledger.recordAction({ type: "test", status: "success", description: "unrelated operation" });
      expect(fs.readFileSync(file, "utf8")).not.toContain("updates-canary");
      expect(onDisk()[0].details?.updatedKeys).toEqual(["rcon.password", "motd"]);
    });
  });

  describe("rollback claim and outcome reporting (#14.3b)", () => {
    async function backedUp() {
      const world = path.join(root, "world"); fs.mkdirSync(world); fs.writeFileSync(path.join(world, "level.dat"), "v1");
      const saves = new syncEngineMod.SaveBackupManager();
      const backup = await saves.createBackup({ sourcePath: world, backupDir: path.join(root, "bk") });
      const ledger = new ActionLedger(file);
      const action = ledger.recordAction({ type: "backup", status: "success", description: "save backup", rollbackData: { type: "save_backup", backupPath: backup.archivePath, targetPath: world } });
      fs.writeFileSync(path.join(world, "level.dat"), "v2-live");
      const level = () => fs.readFileSync(path.join(world, "level.dat"), "utf8");
      return { ledger, saves, id: action.actionId, level };
    }
    const claimOf = (ledger: ActionLedger, id: string) => ledger.getAction(id)?.details?.rollbackClaim;

    it("lets exactly one of two concurrent rollbacks restore", async () => {
      const f = await backedUp();
      const restore = vi.spyOn(f.saves, "restoreBackup");
      const results = await Promise.all([f.ledger.rollbackAction(f.id, { saveManager: f.saves }), f.ledger.rollbackAction(f.id, { saveManager: f.saves })]);
      expect(results.map(result => result.success).sort()).toEqual([false, true]);
      expect(results.find(result => !result.success)?.message).toMatch(/already being rolled back/);
      expect(restore).toHaveBeenCalledTimes(1); expect(f.level()).toBe("v1");
      expect(f.ledger.getAction(f.id)?.status).toBe("rolled_back"); expect(claimOf(f.ledger, f.id)).toBeUndefined();
      expect((await f.ledger.rollbackAction(f.id)).message).toMatch(/already been rolled back/);
    });

    it("decides the claim inside the ledger transaction, so a second process that read the ledger earlier is refused", async () => {
      const f = await backedUp();
      const other = new ActionLedger(file), stale = other.getAction(f.id);
      let finish!: () => void; const blocked = new Promise<void>(resolve => { finish = resolve; });
      const real = f.saves.restoreBackup.bind(f.saves);
      const restore = vi.spyOn(f.saves, "restoreBackup").mockImplementation(async options => { await blocked; return real(options); });
      const first = f.ledger.rollbackAction(f.id, { saveManager: f.saves });
      // The other process passed its own early check before the claim was written.
      vi.spyOn(other, "getAction").mockReturnValueOnce(stale);
      const second = await other.rollbackAction(f.id, { saveManager: f.saves });
      expect(second.success).toBe(false); expect(second.message).toMatch(/already being rolled back \(claimed .* by process \d+\)/);
      finish();
      expect((await first).success).toBe(true); expect(restore).toHaveBeenCalledTimes(1); expect(f.level()).toBe("v1");
    });

    it("gives the claim back when the restore fails, so the rollback can be retried", async () => {
      const f = await backedUp();
      vi.spyOn(f.saves, "restoreBackup").mockRejectedValueOnce(new Error("disk full"));
      const failed = await f.ledger.rollbackAction(f.id, { saveManager: f.saves });
      expect(failed.success).toBe(false); expect(failed.message).toBe(`Rollback failed for action '${f.id}': disk full`); expect(failed.ledgerUpdated).toBeUndefined();
      expect(f.ledger.getAction(f.id)?.status).toBe("success"); expect(claimOf(f.ledger, f.id)).toBeUndefined(); expect(f.level()).toBe("v2-live");
      expect(f.ledger.getHistory({ type: "rollback" }).at(-1)).toMatchObject({ status: "failure" });
      expect((await f.ledger.rollbackAction(f.id, { saveManager: f.saves })).success).toBe(true); expect(f.level()).toBe("v1");
    });

    it("reports a ledger failure after a good restore as such and keeps the action from being rolled back again", async () => {
      const f = await backedUp();
      const real = f.saves.restoreBackup.bind(f.saves); let saved = "";
      const restore = vi.spyOn(f.saves, "restoreBackup").mockImplementationOnce(async options => {
        const result = await real(options);
        // The ledger becomes unreadable only after the restore has completed.
        saved = fs.readFileSync(file, "utf8"); fs.writeFileSync(file, "{ not json");
        return result;
      });
      const result = await f.ledger.rollbackAction(f.id, { saveManager: f.saves });
      expect(result.success).toBe(true); expect(result.ledgerUpdated).toBe(false);
      expect(result.message).toMatch(/Restored save backup/); expect(result.message).toMatch(/WARNING: the restore completed but the ledger could not be updated/);
      expect(f.level()).toBe("v1");
      fs.writeFileSync(file, saved);
      // The claim written before the restore is still there: the action cannot be restored a second time by accident.
      expect(f.ledger.getAction(f.id)?.status).toBe("success"); expect(claimOf(f.ledger, f.id)).toMatchObject({ pid: process.pid });
      fs.writeFileSync(path.join(root, "world", "level.dat"), "v3-played-since");
      const again = await f.ledger.rollbackAction(f.id, { saveManager: f.saves });
      expect(again.success).toBe(false); expect(again.message).toMatch(/already being rolled back.*takeOverClaim/);
      expect(restore).toHaveBeenCalledTimes(1); expect(f.level()).toBe("v3-played-since");
      // The operator override, after verifying the target, is explicit.
      expect((await f.ledger.rollbackAction(f.id, { saveManager: f.saves, takeOverClaim: true })).success).toBe(true);
      expect(f.ledger.getAction(f.id)?.status).toBe("rolled_back"); expect(claimOf(f.ledger, f.id)).toBeUndefined();
    });

    it("restores nothing when the claim itself cannot be recorded", async () => {
      const f = await backedUp();
      const restore = vi.spyOn(f.saves, "restoreBackup");
      const saved = fs.readFileSync(file, "utf8");
      vi.spyOn(f.ledger, "getAction").mockReturnValueOnce(f.ledger.getAction(f.id));
      fs.writeFileSync(file, "{ not json");
      const result = await f.ledger.rollbackAction(f.id, { saveManager: f.saves });
      expect(result.success).toBe(false); expect(result.message).toMatch(/was not started: the ledger could not record the claim/);
      expect(restore).not.toHaveBeenCalled(); expect(f.level()).toBe("v2-live");
      fs.writeFileSync(file, saved);
      expect((await f.ledger.rollbackAction(f.id, { saveManager: f.saves })).success).toBe(true);
    });
  });

  describe("recorded backup paths are checked before anything is read or written through them (#14.3c)", () => {
    /** Replaces the backup directory with a junction to another directory holding the same names. */
    function swapForJunction(directory: string): string {
      const elsewhere = path.join(root, "elsewhere");
      fs.cpSync(directory, elsewhere, { recursive: true });
      fs.renameSync(directory, `${directory}-moved`); fs.symlinkSync(elsewhere, directory, "junction");
      return elsewhere;
    }
    const listing = (dir: string): string[] => fs.readdirSync(dir, { recursive: true }).map(String).sort();
    async function refused(ledger: ActionLedger, id: string) {
      const result = await ledger.rollbackAction(id);
      expect(result.success).toBe(false); expect(result.message).toMatch(/Symbolic link in target path/);
      expect(ledger.getAction(id)?.status).toBe("success"); expect(ledger.getAction(id)?.details?.rollbackClaim).toBeUndefined();
      // The refusal is an ordinary failed rollback: the ledger keeps working.
      expect(ledger.recordAction({ type: "test", status: "success", description: "unrelated later write" }).status).toBe("success");
    }

    it("config_snapshot with a backup file", async () => {
      const bk = path.join(root, "bk"); fs.mkdirSync(bk); fs.writeFileSync(path.join(bk, "server.properties"), "motd=Original");
      const cfg = path.join(root, "server.properties"); fs.writeFileSync(cfg, "motd=Changed");
      const ledger = new ActionLedger(file);
      const action = ledger.recordAction({ type: "config_patch", status: "success", description: "file snapshot", rollbackData: { type: "config_snapshot", targetPath: cfg, backupPath: path.join(bk, "server.properties") } });
      const elsewhere = swapForJunction(bk); fs.writeFileSync(path.join(elsewhere, "server.properties"), "content reached through the junction");
      await refused(ledger, action.actionId);
      expect(fs.readFileSync(cfg, "utf8")).toBe("motd=Changed");
    });

    it("save_backup with an archive path", async () => {
      const world = path.join(root, "world"); fs.mkdirSync(world); fs.writeFileSync(path.join(world, "level.dat"), "v1");
      const bk = path.join(root, "bk");
      const backup = await new syncEngineMod.SaveBackupManager().createBackup({ sourcePath: world, backupDir: bk });
      const ledger = new ActionLedger(file);
      const action = ledger.recordAction({ type: "backup", status: "success", description: "save backup", rollbackData: { type: "save_backup", backupPath: backup.archivePath, targetPath: world } });
      fs.writeFileSync(path.join(world, "level.dat"), "v2-live");
      const elsewhere = swapForJunction(bk), before = listing(elsewhere);
      await refused(ledger, action.actionId);
      expect(fs.readFileSync(path.join(world, "level.dat"), "utf8")).toBe("v2-live"); expect(listing(root).filter(name => name.startsWith("world.") && !name.endsWith(".lock"))).toEqual([]);
      expect(listing(elsewhere)).toEqual(before);
    });

    it("sync_manifest with a snapshot directory", async () => {
      const bk = path.join(root, "bk"), snapshot = path.join(bk, "snapshot"); fs.mkdirSync(snapshot, { recursive: true }); fs.writeFileSync(path.join(snapshot, "old.jar"), "original");
      const mods = path.join(root, "mods"); fs.mkdirSync(mods); fs.writeFileSync(path.join(mods, "new.jar"), "updated");
      const ledger = new ActionLedger(file);
      const action = ledger.recordAction({ type: "sync", status: "success", description: "sync snapshot", rollbackData: { type: "sync_manifest", backupPath: snapshot, targetPath: mods } });
      const elsewhere = swapForJunction(bk), before = listing(elsewhere);
      await refused(ledger, action.actionId);
      // Before the check this branch wrote a conversion archive beside the snapshot, i.e. through the junction.
      expect(listing(elsewhere)).toEqual(before); expect(listing(mods)).toEqual(["new.jar"]);
    });

    it("conflict_quarantine with a quarantine directory", async () => {
      const mods = path.join(root, "mods"), quarantine = path.join(root, "bk", "session"); fs.mkdirSync(mods); fs.mkdirSync(quarantine, { recursive: true });
      fs.writeFileSync(path.join(mods, "keep.jar"), "keep"); fs.writeFileSync(path.join(quarantine, "dup.jar"), "duplicate");
      const ledger = new ActionLedger(file);
      const action = ledger.recordAction({ type: "remediate", status: "success", description: "quarantine", rollbackData: { type: "conflict_quarantine", targetPath: mods, backupPath: quarantine, sessionId: "session" },
        details: { movedFiles: [{ from: path.join(mods, "dup.jar"), to: path.join(quarantine, "dup.jar") }] } });
      const elsewhere = swapForJunction(path.join(root, "bk")), before = listing(elsewhere);
      await refused(ledger, action.actionId);
      expect(listing(mods)).toEqual(["keep.jar"]); expect(listing(elsewhere)).toEqual(before);
    });
  });
});

/** Adjacent finding: a recovery snapshot was not bound to its id, so one ciphertext could be copied over another. */
describe("secret recovery store binds each snapshot to its id", () => {
  let root: string;
  beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), "amp-review-secrets-")); vi.stubEnv("AMP_STATE_DIR", path.join(root, "state")); vi.stubEnv("AMP_CREDENTIALS_SECRET", "review-fixture-key"); });
  afterEach(() => { vi.unstubAllEnvs(); fs.rmSync(root, { recursive: true, force: true }); });
  const vault = () => new syncEngineMod.CredentialVault({ secretKey: "review-fixture-key", salt: "amp-manager-config-recovery-v1" });

  it("round-trips and refuses a ciphertext moved to another snapshot's id", () => {
    const directory = path.join(root, "recovery"), store = new SecretRecoveryStore(directory);
    const first = store.put("rcon.password=first\n"), second = store.put("rcon.password=second\n");
    expect(store.get(first)).toBe("rcon.password=first\n"); expect(store.get(second)).toBe("rcon.password=second\n");
    const stored = JSON.parse(fs.readFileSync(path.join(directory, `${first}.json`), "utf8"));
    expect(stored.version).toBe(2); expect(JSON.stringify(stored)).not.toContain("first");
    fs.copyFileSync(path.join(directory, `${first}.json`), path.join(directory, `${second}.json`));
    expect(() => store.get(second)).toThrow(); expect(store.get(first)).toBe("rcon.password=first\n");
    // Dropping the marker does not turn a bound snapshot into an unbound one.
    fs.writeFileSync(path.join(directory, `${first}.json`), JSON.stringify({ ...stored, version: 1 }));
    expect(() => store.get(first)).toThrow();
  });

  it("still reads snapshots written before the binding", () => {
    const directory = path.join(root, "recovery"), store = new SecretRecoveryStore(directory); fs.mkdirSync(directory);
    const versioned = "11111111-1111-4111-8111-111111111111", bare = "22222222-2222-4222-8222-222222222222";
    fs.writeFileSync(path.join(directory, `${versioned}.json`), JSON.stringify({ version: 1, ...vault().encryptSecret("motd=old format\n") }));
    fs.writeFileSync(path.join(directory, `${bare}.json`), JSON.stringify(vault().encryptSecret("motd=older format\n")));
    expect(store.get(versioned)).toBe("motd=old format\n"); expect(store.get(bare)).toBe("motd=older format\n");
    expect(() => store.get("../escape")).toThrow(/Invalid recovery artifact ID/);
  });

  it("binds in-memory snapshots too and needs no external key for them", () => {
    vi.stubEnv("AMP_CREDENTIALS_SECRET", "");
    const store = new SecretRecoveryStore();
    const id = store.put("motd=memory\n");
    expect(store.get(id)).toBe("motd=memory\n");
    expect(() => store.get("33333333-3333-4333-8333-333333333333")).toThrow(/unavailable/);
    expect(() => new SecretRecoveryStore(path.join(root, "keyless")).put("motd=x\n")).toThrow();
  });
});
