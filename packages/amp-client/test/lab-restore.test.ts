import { createHash } from "node:crypto";
import { expect, it, vi } from "vitest";
import { normalizeAmpBackup } from "../src/index.js";

vi.mock("node:timers/promises", async original => ({
  ...await original<typeof import("node:timers/promises")>(), setTimeout: async () => {},
}));
const script = "../../../scripts/lib/amp-lab-storage.mjs";
const { checkBackupPin, checkRestore } = await import(script);
const item = { id: "a7485eb0-695d-4b8d-ad8d-572d0d43cc6e" };
const dir = "amp-manager-" + item.id;
const tag = "1111222233334444", extracted = "extracted-" + tag, sample = "sample-" + tag;
const value = Buffer.from("amp-manager baseline " + item.id).toString("base64");
const record = { Id: "5a2a377d-6a7e-4b75-afe1-d013e68baef6", Title: "AMP Manager " + tag,
  Description: "Disposable manager fixture verification", Sticky: false, Timestamp: "2026-12-14T00:00:00.000Z",
  StoredLocally: true, StoredRemotely: false, CompressedSizeBytes: 200, TotalSizeBytes: 400 };
const time = Date.parse(record.Timestamp);
const proof = { requestedAt: time, finishedAt: time + 500, trashAfterBackup: true };
const source = { restore: proof, sourceSHA256: "e".repeat(64) };
const directory = (Name: string) => ({ Name, isDirectory: true });
const file = (filename: string) => ({ filename, isDirectory: false });

function trial(fault: string) {
  const events: string[] = [], operations: string[] = [];
  let held = "", restored = false, lists = 0, tasks = 0;
  const local = async (op: string, args: Record<string, string>, verify: () => Promise<void>) => {
    operations.push(op);
    switch (op) {
      case "Core/GetTasks": return restored && tasks++ === 0 ? [{}] : [];
      case "LocalFileBackupPlugin/GetBackups": {
        if (fault === "absent") return [];
        if (fault === "more") return [record, record];
        if (fault === "ambiguous") return [{ ...record, BackupID: item.id }];
        if (fault === "timestamp") return [{ ...record, Timestamp: "unconfirmed" }];
        if (fault === "outside") return [{ ...record, Timestamp: new Date(time + 120000).toISOString() }];
        if (fault === "oversize") return [{ ...record, TotalSizeBytes: 9 * 1024 * 1024 }];
        if (fault === "remote") return [{ ...record, StoredOffsite: true }];
        if (fault === "sticky") return [{ ...record, Sticky: true }];
        if (fault === "replaced" && held) return [{ ...record, CompressedSizeBytes: 300 }];
        if (fault === "late-failure" && held) return [{ ...record, Failed: true }];
        if (fault === "incomplete" && held) return [{ ...record, Complete: false }];
        return [record];
      }
      case "FileManagerPlugin/GetDirectoryListing": {
        const path = args.Dir;
        if (!path) {
          const settings = { ...file("server.properties"), Size: fault === "huge" ? 1048577 : 12,
            LinkTarget: fault === "link" ? "ignored" : undefined };
          return [directory(dir), directory(".Trash"), directory("plugins"), settings,
            ...(fault === "duplicate" ? [settings] : []),
            ...(fault === "invalid" ? [directory("..")] : []),
            ...(fault === "other" ? [file("unrelated")] : []),
            ...(fault === "negative" ? [{ ...file("eula.txt"), sizeBytes: -1 }] : [])];
        }
        if (path === "plugins") return [];
        if (path === ".Trash") return [{ ...directory("previous"), isLink: fault === "trash-link" }];
        if (path === dir) return fault === "missing" ? [] : [directory(extracted), file(sample + ".zip")];
        if (path === dir + "/" + extracted) return [directory(sample)];
        expect(path).toBe(dir + "/" + extracted + "/" + sample);
        lists++;
        if (fault === "extra" || fault === "late-extra" && lists > 1) return [file("fixture.txt"), file("new")];
        if (!held) return [file("fixture.txt")];
        return [file(held), ...(fault === "collision" || restored && fault !== "silent" ? [file("fixture.txt")] : [])];
      }
      case "FileManagerPlugin/ReadFileChunk": return { Result: fault === "edited" ? "b3RoZXI=" : value };
      case "FileManagerPlugin/CalculateFileMD5Sum":
        expect(args).toEqual({ FilePath: "server.properties" });
        return { Result: fault === "checksum" ? "" : "a".repeat(32) };
      case "FileManagerPlugin/RenameFile":
        expect(held).toBe("");
        expect(args.Filename).toBe(dir + "/" + extracted + "/" + sample + "/fixture.txt");
        expect(args.NewFilename).toMatch(/^held-[a-f0-9]{16}\.txt$/);
        held = args.NewFilename;
        return verify();
      case "LocalFileBackupPlugin/RestoreBackup":
        expect(args).toEqual({ BackupId: record.Id, DeleteExistingData: false });
        expect(held).not.toBe("");
        expect(restored).toBe(false);
        restored = true;
        return verify();
      default: throw new Error("unexpected operation " + op);
    }
  };
  const result: Record<string, any> = {};
  const run = (inspection?: string) => checkRestore({ item, exercise: inspection ? "restore" : "inspect", local, result,
    source: fault === "no-proof" ? {} : { ...source, inspection }, stopped: async () => {},
    note: (event: string) => events.push(event) });
  return { run, result, events, operations };
}

it("accepts one nested sample and verifies both files after the backup task finishes", async () => {
  const inspection = trial("ok");
  await inspection.run();
  expect(inspection.result).toMatchObject({ window: "matched", verifiedRoot: true, trashContainers: 1, emptyDirectories: 1 });
  const test = trial("ok");
  await test.run(inspection.result.restoreSource);
  expect(test.result.backupRestored).toBe(true);
  expect(test.events).toEqual(["holding-copy", "copy-held", "backup-restore-requested", "backup-restore-verified"]);
  expect(test.operations.slice(-2)).toEqual(Array(2).fill("FileManagerPlugin/ReadFileChunk"));
  expect(JSON.stringify(test.result)).not.toContain(record.Id);
});

it.each([
  ["no-proof", "invalid-storage-evidence"], ["absent", "unexpected-lab-backup"], ["more", "unexpected-lab-backup"],
  ...["outside", "timestamp", "remote", "sticky", "ambiguous", "late-failure", "incomplete"].map(name => [name, "unverified-local-backup"]),
  ...["invalid", "other", "oversize", "trash-link", "replaced"].map(name => [name, "restore-source-changed"]),
  ...["huge", "duplicate", "late-extra", "extra", "link", "negative"].map(name => [name, "unexpected-lab-entry"]),
  ["missing", "lab-extraction-not-unique"], ["edited", "lab-file-content-mismatch"], ["checksum", "lab-checksum-mismatch"],
  ["collision", "lab-copy-not-isolated"], ["silent", "lab-backup-restore-unconfirmed"],
])("refuses an uncertain restore and never repeats it (%s)", async (fault, reason) => {
  const inspection = trial("ok");
  await inspection.run();
  const test = trial(fault);
  await expect(test.run(inspection.result.restoreSource)).rejects.toThrow(reason);
  expect(test.operations.filter(op => op.endsWith("/RestoreBackup"))).toHaveLength(Number(fault === "silent"));
  expect(test.events).not.toContain("backup-restore-verified");
  if (["link", "negative", "ambiguous", "duplicate", "trash-link"].includes(fault)) {
    expect(test.operations).not.toContain("FileManagerPlugin/RenameFile");
  }
});

it("still restores the verified local pin when its journal cannot record the request", async () => {
  const fingerprint = createHash("sha256").update(JSON.stringify(normalizeAmpBackup(record))).digest("hex");
  const backup = { ...record }, writes: boolean[] = [];
  const local = async (op: string, body: { Sticky: boolean }, verify: () => Promise<void>) => {
    if (op === "Core/GetTasks") return [];
    if (op === "Core/GetUserList") return {};
    if (op === "LocalFileBackupPlugin/GetBackups") return [backup];
    expect(op).toBe("LocalFileBackupPlugin/SetBackupSticky");
    writes.push(body.Sticky);
    backup.Sticky = body.Sticky;
    return verify();
  };
  await expect(checkBackupPin({ item, local, result: {}, stopped: vi.fn(), source: { pinSource: { fingerprint } },
    note: (event: string) => { if (event === "backup-unpin-requested") throw new Error("journal unavailable"); },
  })).rejects.toThrow("journal unavailable");
  expect(writes).toEqual([true, false]);
  expect(backup).toEqual(record);
});
