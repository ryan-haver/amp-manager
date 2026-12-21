import { createHash } from "node:crypto";
import { expect, it, vi } from "vitest";
import { normalizeAmpBackup } from "../src/index.js";

vi.mock("node:timers/promises", async importOriginal => ({
  ...await importOriginal<typeof import("node:timers/promises")>(), setTimeout: async () => {},
}));
const script = "../../../scripts/lib/amp-lab-local-copy.mjs";
const { inspectLocalSpace, verifyRetainedBackup } = await import(script);
const sha = (input: unknown) => createHash("sha256").update(JSON.stringify(input)).digest("hex");
const original = { Id: "933bfdbd-5795-4305-989f-7e3a41c74f21", Title: "AMP Manager 1234567890abcdef",
  Description: "Disposable manager fixture verification", StoredLocally: true, StoredRemotely: false, Sticky: false,
  Timestamp: "2026-12-13T02:01:00Z", TotalSizeBytes: 830, CompressedSizeBytes: 400 };
const fingerprint = sha(normalizeAmpBackup(original));
const limits = {
  "LocalFileBackupPlugin.Limits.MaxTotalSizeMB": 2048,
  "LocalFileBackupPlugin.Limits.MaxIndividualSizeMB": 1024,
  "LocalFileBackupPlugin.Limits.MaxBackupCount": 6,
};
const settings = (values: Record<string, unknown>) =>
  ({ limits: Object.entries(values).map(([Node, CurrentValue]) => ({ Node, CurrentValue })) });
const source = { pinSource: { fingerprint, restoreReport: "a".repeat(64) },
  backupPlan: { priorFixture: true, count: 1, limits }, gameProof: { playback: "b".repeat(64) } };
const create = "LocalFileBackupPlugin.Backup.TakeBackup";

it.each(["pass", "missing", "extra", "foreign", "renamed", "sticky", "remote", "size", "pending", "no-proof", "changed-proof"])(
  "checks the original archive without any backup writes (%s)", async mode => {
    const row = { ...original, Sticky: mode === "sticky", StoredRemotely: mode === "remote", Complete: mode !== "pending" };
    if (mode === "foreign") row.Id = "ae75cf0b-d102-42d2-979b-619d8e689639";
    if (mode === "renamed") row.Title = "AMP Manager 9876543210abcdef";
    if (mode === "size") row.CompressedSizeBytes++;
    const calls: string[] = [];
    const local = async (op: string) => {
      calls.push(op);
      return mode === "missing" ? [] : mode === "extra" ? [row, original] : [row];
    };
    const prior = mode === "no-proof" ? {} : mode === "changed-proof" ?
      { pinSource: { ...source.pinSource, fingerprint: "0".repeat(64) } } : source;
    const check = verifyRetainedBackup({ source: prior, local });
    if (mode === "pass") await expect(check).resolves.toEqual({ fingerprint, restoreReport: source.pinSource.restoreReport });
    else await expect(check).rejects.toThrow();
    expect(calls).toEqual(mode === "no-proof" ? [] : ["LocalFileBackupPlugin/GetBackups"]);
  });

it.each(["pass", "unavailable", "denied", "ambiguous", "conflict", "foreign", "wrong", "remote", "sticky", "pending",
  "count", "space", "limit", "missing", "changed", "player", "collision", "without-proof",
  "not-array", "depth", "oversize", "invalid-child"])(
  "checks only the existing disposable backup and the current session's advertised capability (%s)", async mode => {
    const result: Record<string, any> = {}, calls: string[] = [];
    const config = { ...limits };
    if (mode === "space") config["LocalFileBackupPlugin.Limits.MaxTotalSizeMB"] = 1024;
    if (mode === "count") config["LocalFileBackupPlugin.Limits.MaxBackupCount"] = 1;
    if (mode === "limit") config["LocalFileBackupPlugin.Limits.MaxIndividualSizeMB"] = 0;
    const row = { ...original, Sticky: mode === "sticky", StoredRemotely: mode === "remote" };
    if (mode === "wrong") row.Id = "d467ab0c-b969-4c51-b0c8-5da6631294ff";
    const prior = { ...source, backupPlan: { ...source.backupPlan, limits: mode === "changed" ? {} : config } };
    const local = async (op: string, args: Record<string, unknown>, verify: (data: boolean) => Promise<void>) => {
      calls.push(op);
      switch (op) {
        case "Core/GetTasks": return mode === "pending" ? [{}] : [];
        case "Core/GetUserList": return mode === "player" ? { player: true } : {};
        case "Core/GetSettingsSpec": return settings(mode === "missing" ? {} : config);
        case "Core/GetPermissionsSpec":
          if (mode === "not-array") return { Node: create };
        if (mode === "depth") {
          let tree: object[] = [{ Node: create }];
          for (let i = 0; i < 11; i++) tree = [{ Children: tree }];
          return tree;
        }
        if (mode === "oversize") return Array(8193).fill({ IsLeaf: true });
        if (mode === "invalid-child") return [{ Node: create, Children: [null] }];
        if (mode === "unavailable") return [{ Node: "private" }];
          if (mode === "foreign") return [{ PermissionNode: "Other.Backup.TakeBackup", Description: create }];
          if (mode === "conflict") return [{ Node: create, PermissionNode: "Other.Backup.TakeBackup" }];
          return [{ Node: "LocalFileBackupPlugin", Children: [
            { PermissionNode: create, Description: "private" }, ...(mode === "ambiguous" ? [{ PermissionNode: create }] : []),
          ] }];
        case "Core/CurrentSessionHasPermission":
          expect(args).toEqual({ PermissionNode: create });
          return verify(mode !== "denied");
        case "LocalFileBackupPlugin/GetBackups": return mode === "collision" ? [row, row] : [row];
        default: throw new Error("unexpected manager call");
      }
    };
    const options = { local, result, source: mode === "without-proof" ? {} : prior, stopped: async () => {}, note: () => {} };
    if (["pass", "unavailable", "foreign"].includes(mode)) {
      await inspectLocalSpace(options);
      expect(result.backupSpace).toMatchObject({ original: true, capacity: true, allowed: mode === "pass" });
    } else await expect(inspectLocalSpace(options)).rejects.toThrow();
    expect(calls.filter(c => c === "Core/CurrentSessionHasPermission")).toHaveLength(["pass", "denied"].includes(mode) ? 1 : 0);
    expect(calls.every(c => c.includes("/Get") || c === "Core/CurrentSessionHasPermission")).toBe(true);
    for (const key of ["private", create, original.Id, original.Title]) expect(JSON.stringify(result)).not.toContain(key);
  });

const { checkTemporaryBackup } = await import(script);
const tempId = "3290b10e-e3cc-4d50-a426-0b40f896554a";

it.each(["pass", "nested", "missing-space", "no-room", "pending", "player", "new-before", "new-after", "clash",
  "moved", "replaced", "lost", "lost-delete", "remote", "wrong-name", "wrong-time", "changed", "sticky", "ignored", "partial", "other-id",
  "late-player", "late-task", "wrong-size", "denied", "unknown-action", "receipt-changed", "timeout"])(
  "targets only the new local archive and never replays an ambiguous deletion (%s)", async mode => {
    const supplied = { ...source, spaceReport: mode === "missing-space" ? undefined : "e".repeat(64) };
    const originalCopy = { ...original };
    const rows: Record<string, unknown>[] = [originalCopy];
    const result: Record<string, any> = {}, events: string[] = [], calls: string[] = [];
    let created = false, removed = false, polls = 0, readCount = 0;
    const local = async (op: string, body: Record<string, unknown>, verify: (reply?: boolean) => Promise<void>) => {
      calls.push(op);
      switch (op) {
        case "Core/GetTasks":
          if (created && !removed) polls++;
          return mode === "pending" || mode === "late-task" && polls === 2 || mode === "timeout" && created ? [{}] : [];
        case "Core/GetUserList": return mode === "player" || mode === "late-player" && created ? { player: true } : {};
        case "Core/GetPermissionsSpec": {
          if (mode === "nested") return [{ Node: "LocalFileBackupPlugin", Children: [
            { Node: "LocalFileBackupPlugin.Backups.Create" }] }];
          if (mode === "unknown-action") return [{ Node: "LocalFileBackupPlugin.Backups.Update" }];
          return [{ Node: create }];
        }
        case "Core/CurrentSessionHasPermission":
          expect(body.PermissionNode).toBe(mode === "nested" ? "LocalFileBackupPlugin.Backups.Create" : create);
          return verify(mode !== "denied");
        case "Core/GetSettingsSpec":
          return settings(mode === "no-room" ? { ...limits, "LocalFileBackupPlugin.Limits.MaxBackupCount": 1 } : limits);
        case "LocalFileBackupPlugin/GetBackups": {
          readCount++;
          if (mode === "new-before" && readCount === 2 || mode === "new-after" && created) return [...rows, { unrelated: true }];
          if (mode === "moved" && created) return rows.slice(1);
        if (mode === "replaced" && created) return [{ ...originalCopy, Id: "75cc72ac-0bc8-471f-8dc2-4fb7e29a6067" }, rows[1]];
          if (mode === "receipt-changed" && removed) return [{ ...originalCopy, TotalSizeBytes: 888 }];
          if (mode === "changed" && created && readCount >= 4) rows[1].CompressedSizeBytes = 9444;
          return rows;
        }
        case "LocalFileBackupPlugin/TakeBackup":
          expect(body).toMatchObject({ Local: true, S3: false, BackupWhileRunning: false, Sticky: false, DirtyOnly: false,
            WasCreatedAutomatically: false });
          expect(body.Title).toMatch(/^AMP Manager temporary [a-f0-9]{16}$/);
          expect(created).toBe(false);
          created = true;
          rows.push({ ...originalCopy, Id: mode === "clash" ? original.Id : tempId,
            Title: mode === "wrong-name" ? "other" : body.Title, Description: body.Description,
            Timestamp: mode === "wrong-time" ? new Date(Date.now() - 3600000).toISOString() : new Date().toISOString(),
            TotalSizeBytes: mode === "wrong-size" ? 1099000000 : 9300, CompressedSizeBytes: 4600, Complete: mode !== "partial",
            ...(mode === "other-id" ? { BackupID: original.Id } : {}),
            Sticky: mode === "sticky", StoredRemotely: mode === "remote" });
          if (mode === "lost") throw new Error("lost backup response");
          return verify();
        case "LocalFileBackupPlugin/DeleteLocalBackup":
          expect(body).toEqual({ BackupId: tempId });
          expect(removed).toBe(false);
          removed = true;
          if (mode !== "ignored") rows.splice(1, 1);
          if (mode === "lost-delete") throw new Error("lost removal response");
          return verify();
        default: throw new Error("unexpected manager call " + op);
      }
    };
    const options = { source: supplied, item: { slot: "A" }, local, result, stopped: async () => {},
      note: (step: string) => events.push(step) };
    const run = checkTemporaryBackup(options);
    const success = ["pass", "nested"].includes(mode);
    if (success) {
      await run;
      expect(result.temporaryBackup).toMatchObject({ created: true, deleted: true, retained: true, spaceReport: supplied.spaceReport });
      expect(rows).toEqual([original]);
    } else await expect(run).rejects.toThrow();
    if (mode === "unknown-action") expect(created).toBe(false);
    expect(rows[0]).toEqual(original);
    expect(calls.filter(op => op.endsWith("TakeBackup")).length).toBeLessThanOrEqual(1);
    expect(calls.filter(op => op.endsWith("/DeleteLocalBackup"))).toHaveLength(
      success || ["lost-delete", "ignored", "receipt-changed"].includes(mode) ? 1 : 0);
    for (const value of [tempId, original.Id, original.Title]) expect(JSON.stringify(result)).not.toContain(value);
  });
