import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { syncBuiltinESMExports } from "node:module";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ActionHistoryEntry } from "@amp-manager/types";
import { ActionLedger, type RecordActionInput } from "../src/action-ledger.js";
import { syncEngineMod } from "../src/workspace-loader.js";

let root: string, file: string, target: string, archiveDir: string;
let ledger: ActionLedger;
const input = (overrides: Partial<RecordActionInput> = {}): RecordActionInput => ({
  description: "fixture", status: "success", type: "backup", ...overrides,
});
const record = (rollbackData: ActionHistoryEntry["rollbackData"], details?: Record<string, unknown>) =>
  ledger.recordAction(input({ rollbackData, details }));
const absent = () => record({ type: "config_snapshot", previousConfigExisted: false, targetPath: target });
const row = (actionId: string, overrides: Partial<ActionHistoryEntry> = {}): ActionHistoryEntry => ({
  ...input(), actionId, timestamp: "2026-10-01T01:02:03.000Z", ...overrides,
});
const write = (rows: ActionHistoryEntry[]) => fs.writeFileSync(file, JSON.stringify(rows));
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "amp-ledger-outcomes-"));
  vi.stubEnv("AMP_STATE_DIR", path.join(root, "state"));
  vi.stubEnv("AMP_CREDENTIALS_SECRET", undefined);
  file = path.join(root, "ledger.json");
  target = path.join(root, "original");
  archiveDir = path.join(root, "archives");
  ledger = new ActionLedger(file, 0);
});
afterEach(() => {
  vi.restoreAllMocks();
  syncBuiltinESMExports();
  vi.unstubAllEnvs();
  fs.rmSync(root, { recursive: true, force: true });
});

describe("ledger consistency", () => {
  it("does not restore over a configuration when the patch was never installed", async () => {
    const entry = absent();
    ledger.updateActionStatus(entry.actionId, "failure", { applied: false });
    fs.writeFileSync(target, "independent update");
    expect(await ledger.rollbackAction(entry.actionId)).toMatchObject({ success: false, message: expect.stringContaining("never installed") });
    expect(fs.readFileSync(target, "utf8")).toBe("independent update");
  });

  it("rejects duplicate or malformed actions before publishing a broken store", () => {
    const initial = Reflect.get(ledger, "changeRevision");
    const entry = ledger.recordAction(input({ actionId: "one" }));
    const saved = fs.readFileSync(file, "utf8");
    expect(() => ledger.recordAction(input({ actionId: "one" }))).toThrow("duplicate");
    expect(() => ledger.recordAction(input({ timestamp: "bad" }))).toThrow("Invalid");
    expect(() => ledger.updateActionStatus("one", "unknown" as never)).toThrow("Invalid action status");
    expect(fs.readFileSync(file, "utf8")).toBe(saved);
    expect(ledger.getAction(entry.actionId)).toEqual(entry);
    expect(ledger.getAction("missing")).toBeNull();
    expect(ledger.updateActionStatus("missing", "pending")).toBeNull();
    if (initial !== undefined) expect(Reflect.get(ledger, "changeRevision")).toBe(initial + 1);
  });

  it("takes ownership of nested input without editing the caller's snapshots or leaking dry-run data", () => {
    const memory = new ActionLedger();
    const rollbackData = { type: "config_snapshot" as const, targetPath: target, previousConfigContent: "test property" };
    const action = memory.recordAction(input({ rollbackData }));
    expect(rollbackData.previousConfigContent).toBe("test property");
    expect(action.rollbackData?.previousConfigContent).toBeUndefined();
    const details = { payload: { count: 1 } };
    memory.updateActionStatus(action.actionId, "success", details);
    details.payload.count = 2;
    expect(memory.getAction(action.actionId)?.details?.payload).toEqual({ count: 1 });
    const dry = ledger.recordAction(input({ dryRun: true, rollbackData }));
    expect(dry.rollbackData).toBeUndefined();
    expect(fs.readFileSync(file, "utf8")).not.toContain("test property");
  });

  it("reports unavailable storage even when its driver does not throw an Error", () => {
    write([row("one")]);
    const read = fs.readFileSync;
    vi.spyOn(fs, "readFileSync").mockImplementation(((name: string, format: "utf8") => {
      if (name === file) throw "volume ejected";
      return read(name, format);
    }) as never);
    syncBuiltinESMExports();
    expect(() => ledger.getHistory()).toThrow("volume ejected");
  });

  it("updates legacy records that have no details and stops at the next acceptance operation", () => {
    const owner = { operationOwner: "trial" };
    const acceptance = { type: "test" as const, status: "pending" as const, details: { ...owner, kind: "acceptance" } };
    const deploy = { type: "deploy" as const, details: owner };
    write([row("old"), row("parent", acceptance), row("nested", deploy), row("other", { ...deploy, instanceId: "different" }),
      row("next", acceptance), row("another", deploy)]);
    expect(ledger.updateActionStatus("old", "success", { checked: true })?.details).toMatchObject({ checked: true });
    expect(() => ledger.completeAcceptance("other")).toThrow("Pending acceptance");
    ledger.completeAcceptance("parent");
    expect(ledger.getAction("nested")?.status).toBe("rolled_back");
    for (const name of ["other", "another"]) expect(ledger.getAction(name)?.status).toBe("success");
    expect(() => ledger.completeAcceptance("parent")).toThrow("Pending acceptance");
  });
});

describe("verified save references", () => {
  async function snapshot() {
    fs.mkdirSync(target);
    const original = path.join(target, "world");
    fs.writeFileSync(original, "saved");
    const manager = new syncEngineMod.SaveBackupManager(archiveDir);
    const backup = await manager.createBackup({ sourcePath: target, backupId: "fixture-rollback" });
    fs.writeFileSync(original, "live");
    const details = {
      archiveSha256: backup.archiveSha256, backupId: backup.backupId, totalFiles: backup.totalFiles, sourceKind: backup.sourceKind,
    };
    return { manager, backup, original, details };
  }

  it.each(["id", "stem", "manifest", "archive"])("requires journal agreement when resolving a stored %s", async form => {
    const { manager, backup, original, details } = await snapshot();
    const stem = path.join(archiveDir, backup.backupId);
    const paths = { id: backup.backupId, stem, manifest: stem + ".manifest.json", archive: backup.archivePath };
    const item = record({ type: "save_backup", backupPath: paths[form as keyof typeof paths], targetPath: target }, details);
    expect(await ledger.verifySaveRollback(item, manager)).toMatchObject(details);
    const outcome = await ledger.rollbackAction(item.actionId, { saveManager: manager });
    expect(outcome).toMatchObject({ success: true, restoredPath: target });
    expect(fs.readFileSync(original, "utf8")).toBe("saved");
    fs.writeFileSync(original, "new progress");
    expect((await ledger.rollbackAction(item.actionId, { saveManager: manager })).success).toBe(false);
    expect(fs.readFileSync(original, "utf8")).toBe("new progress");
  });

  it("matches the recorded digest, count, target and kind before accepting a snapshot", async () => {
    const { manager, backup, details, original } = await snapshot();
    const rollbackData = { type: "save_backup" as const, backupPath: backup.archivePath, targetPath: target };
    const item = row("id", { rollbackData, details });
    for (const changes of [{ archiveSha256: "" }, { backupId: "other" }, { totalFiles: 0 }, { sourceKind: "file" }]) {
      await expect(ledger.verifySaveRollback({ ...item, details: { ...details, ...changes } }, manager)).rejects.toThrow("does not match");
    }
    await expect(ledger.verifySaveRollback({ ...item, rollbackData: { ...rollbackData, targetPath: undefined } }, manager)).rejects.toThrow("Missing");
    await expect(ledger.verifySaveRollback({ ...item, rollbackData: { ...rollbackData, targetPath: path.join(root, "different") } }, manager)).rejects.toThrow("does not match");
    fs.appendFileSync(backup.archivePath, "changed");
    await expect(ledger.verifySaveRollback(item, manager)).rejects.toThrow("Unusable");
    expect(fs.readFileSync(original, "utf8")).toBe("live");
  });

  it.each(["save_backup", "sync_manifest"] as const)("converts legacy %s trees through a verified copy", async type => {
    fs.mkdirSync(archiveDir);
    fs.writeFileSync(path.join(archiveDir, "entry"), "original");
    const action = record({ type, targetPath: target, backupPath: archiveDir });
    expect((await ledger.rollbackAction(action.actionId)).success).toBe(true);
    for (const dir of [target, archiveDir]) expect(fs.readFileSync(path.join(dir, "entry"), "utf8")).toBe("original");
  });

  it("restores legacy configuration files and refuses to move a directory with a reused filename", async () => {
    fs.writeFileSync(archiveDir, "saved");
    const entry = record({ type: "config_snapshot", targetPath: target, backupPath: archiveDir });
    expect((await ledger.rollbackAction(entry.actionId)).success).toBe(true);
    expect(fs.readFileSync(target, "utf8")).toBe("saved");
    fs.unlinkSync(target);
    fs.mkdirSync(target);
    expect((await ledger.rollbackAction(absent().actionId)).message).toContain("regular file");
    expect(fs.statSync(target).isDirectory()).toBe(true);
  });
});

describe("rollback claims and audit reporting", () => {
  it("rejects missing actions, previews, and entries without a recovery procedure", async () => {
    expect((await ledger.rollbackAction("none")).message).toContain("not found");
    const preview = ledger.recordAction(input({ dryRun: true }));
    expect((await ledger.rollbackAction(preview.actionId)).message).toContain("Dry-run");
    for (const details of [{ kind: "acceptance" }, { transport: "amp" }, {}]) {
      const entry = ledger.recordAction(input({ details }));
      const outcome = await ledger.rollbackAction(entry.actionId);
      expect(outcome.success).toBe(false);
      expect(outcome.message.includes("recover()")).toBe(Object.keys(details).length > 0);
    }
  });

  it("refuses incomplete legacy payloads without consuming the claim", async () => {
    const items: NonNullable<ActionHistoryEntry["rollbackData"]>[] = [
      { type: "save_backup" }, { type: "conflict_quarantine" }, { type: "config_snapshot" }, { type: "sync_manifest" },
      { type: "sync_manifest", targetPath: target, backupPath: archiveDir }, { type: "config_snapshot", targetPath: target },
      { type: "unknown" as never },
    ];
    for (const data of items) {
      const { actionId } = record(data);
      expect((await ledger.rollbackAction(actionId)).success).toBe(false);
      expect(ledger.getAction(actionId)?.details?.rollbackClaim).toBeUndefined();
    }
    expect(fs.existsSync(target)).toBe(false);
  });

  it("checks again for a lost action between preview and transaction and claims a legacy entry", async () => {
    const item = row("legacy", { rollbackData: { type: "config_snapshot", targetPath: target, previousConfigExisted: false } });
    vi.spyOn(ledger, "getAction").mockReturnValueOnce(item);
    expect((await ledger.rollbackAction(item.actionId)).message).toMatch(/not found/i);
    write([item]);
    expect((await ledger.rollbackAction(item.actionId)).success).toBe(true);
  });

  it("distinguishes failed claims and failed restores from incomplete recording after a successful restore", async () => {
    const item = absent();
    const lock = syncEngineMod.canonicalLocalPath(file) + ".amp-operation.lock";
    const open = fs.openSync;
    const fault = vi.spyOn(fs, "openSync").mockImplementation(((name: string, flags: string, mode: number) => {
      if (String(name) === lock) throw "no lock";
      return open(name, flags, mode);
    }) as never);
    syncBuiltinESMExports();
    const claim = await ledger.rollbackAction(item.actionId);
    expect(claim.message).toContain("no lock");
    fault.mockRestore();
    syncBuiltinESMExports();
    const manager = new syncEngineMod.SaveBackupManager(archiveDir);
    const action = record({ type: "save_backup", targetPath: target, backupPath: "fixture-absent" });
    vi.spyOn(manager, "restoreBackup").mockRejectedValueOnce("cannot restore");
    expect((await ledger.rollbackAction(action.actionId, { saveManager: manager })).message).toContain("cannot restore");

    vi.spyOn(ledger, "updateActionStatus").mockImplementationOnce(() => { throw "unwritable"; });
    const result = await ledger.rollbackAction(item.actionId);
    expect(result).toMatchObject({ success: true, ledgerUpdated: false });
    expect(result.message).toContain("unwritable");
    expect((await ledger.rollbackAction(item.actionId)).message).toContain("already being rolled back");
  });

  it.each([new Error("audit failed"), "audit failed"])("keeps the rolled-back status if the audit append fails", async failure => {
    const item = absent();
    vi.spyOn(ledger, "recordAction").mockImplementationOnce(() => { throw failure; });
    const result = await ledger.rollbackAction(item.actionId);
    expect(result).toMatchObject({ success: true, ledgerUpdated: false });
    expect(result.message).toContain("audit failed");
    expect(ledger.getAction(item.actionId)?.status).toBe("rolled_back");
  });
});
