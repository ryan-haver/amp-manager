import { expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import { normalizeAmpBackup } from "../src/index.js";

vi.mock("node:timers/promises", async original => ({
  ...await original<typeof import("node:timers/promises")>(), setTimeout: async () => {},
}));
const script = "../../../scripts/lib/amp-lab-storage.mjs";
const { checkStorage, checkBackupPin, checkLocalBackup, inspectLocalBackup, find } = await import(script);
const item = { id: "5907ddf9-7bf7-4e1f-bd07-129cf5d43717" };
const dir = "amp-manager-" + item.id;
const tag = "aaaabbbbccccdddd", old = "verified-" + tag;
const b64 = (value: string) => Buffer.from(value).toString("base64");
const original = "amp-manager trial " + item.id;
const baseline = b64("amp-manager baseline " + item.id);
const suffix = " verified";
const folder = (Filename: string) => ({ Filename, IsDirectory: true });
const file = (Filename: string) => ({ Filename, IsDirectory: false });

it.each([
  ["multiple", ""], ["absent", ""], ["unchanged", original], ["appended", original + suffix],
  ["replaced", suffix], ["encoded-text", original + b64(suffix)], ["different", "other"],
])("classifies the remaining marker without changing or deleting it (%s)", async (kind, bytes) => {
  const result = {};
  const local = vi.fn(async (op: string, args: Record<string, unknown>) => {
    if (op === "FileManagerPlugin/GetDirectoryListing") {
      if (args.Dir === dir) return kind === "multiple" ? [folder(old), folder("verified-1234567890123456")] : [folder(old)];
      expect(args.Dir).toBe(dir + "/" + old);
      return kind === "absent" ? [] : [file("append-" + tag + ".txt")];
    }
    expect(op).toBe("FileManagerPlugin/ReadFileChunk");
    expect(args.Filename).toBe(dir + "/" + old + "/append-" + tag + ".txt");
    return { Result: b64(bytes) };
  });
  const stopped = () => { throw new Error("stopped after classification"); };
  await expect(checkStorage({ item, exercise: "archive", local, result, note: vi.fn(), stopped }))
    .rejects.toThrow("stopped after classification");
  expect(result).toEqual({ priorMarker: kind });
  expect(local).toHaveBeenCalledTimes(kind === "multiple" ? 1 : kind === "absent" ? 2 : 3);
});

it("rejects ambiguous or linked directory entries under every listing spelling", () => {
  for (const flag of ["IsSymlink", "IsSymbolicLink", "IsLink", "LinkTarget", "isSymlink", "isSymbolicLink", "isLink", "linkTarget"]) {
    expect(() => find([{ ...folder("tree"), [flag]: true }], "tree", true)).toThrow("unexpected-lab-entry");
  }
  expect(() => find([file("name"), file(" NAME ")], "name", false)).toThrow("unexpected-lab-entry");
  expect(find([{}, file("name")], "name", false)).toEqual(file("name"));
});

function storage(mode: string) {
  const result: Record<string, unknown> = {}, events: string[] = [], calls: string[] = [];
  let sample = "", output = "", renamed = "", marker = "", copied = false, created = false, extracted = false, trashed = false;
  const local = async (method: string, args: any, verify: (value?: unknown) => Promise<void>) => {
    const op = method.split("/")[1];
    calls.push(op);
    switch (op) {
      case "GetTasks": return [];
      case "GetDirectoryListing":
        if (args.Dir === dir) {
          const entries: (ReturnType<typeof file> & { sizeBytes?: number })[] = [file("fixture.txt")];
          if (sample) entries.push(folder(sample));
          if (renamed && !trashed) entries.push(folder(renamed));
          if (output) entries.push(folder(output));
          if (created && mode !== "timeout") entries.push({ ...file(sample + ".zip"), sizeBytes: 71 });
          return entries;
        }
        if (sample && args.Dir === dir + "/" + sample) {
          if (!copied) return mode === "collision" && calls.includes("ReadFileChunk") ? [file("fixture.txt")] : [];
          return mode === "extra" ? [file("fixture.txt"), file("other")] : [file("fixture.txt")];
        }
        if (output && args.Dir === dir + "/" + output) {
          if (mode === "occupied" && created) return [file("other")];
          if (!extracted) return [];
          return [folder(sample)];
        }
        if (extracted && args.Dir === dir + "/" + output + "/" + sample) {
          return mode === "empty" ? [] : [file("fixture.txt")];
        }
        if (renamed && args.Dir === dir + "/" + renamed) {
          if (mode === "leftover" && calls.includes("TrashFile")) return [file("fixture.txt"), file("other")];
          return [file("fixture.txt"), ...(marker ? [file(marker)] : [])];
        }
        throw new Error("unexpected listing");
      case "CreateDirectory":
        if (!sample) sample = args.NewPath.split("/").at(-1);
        else output = args.NewPath.split("/").at(-1);
        return verify();
      case "ReadFileChunk":
        if (args.Filename.endsWith("/fixture.txt")) return { Result: baseline };
        expect(args.Filename).toBe(dir + "/" + renamed + "/" + marker);
        return { Result: b64(original + (calls.includes("AppendFileChunk") ? suffix : "")) };
      case "CopyFile": copied = true; return verify();
      case "CreateArchive": created = true; return verify();
      case "ExtractArchive": extracted = true; return verify();
      case "RenameDirectory": sample = ""; renamed = args.NewDirectoryName; return verify();
      case "WriteFileChunk": marker = args.Filename.split("/").at(-1); return verify();
      case "AppendFileChunk": return verify();
      case "TrashFile": marker = ""; return verify();
      case "TrashDirectory": trashed = true; return verify();
      case "GetFileChunk": return verify({ Result: mode === "legacy" ? "different" : baseline });
      default: throw new Error("unexpected operation " + method);
    }
  };
  return { result, events, calls, run: (exercise: string) => checkStorage({ exercise, result, item, local,
    note: (name: string) => events.push(name), stopped: vi.fn() }) };
}

it("rules out an unknown exercise before listing or creating any scratch files", async () => {
  const trial = storage("ok");
  await expect(trial.run("other")).rejects.toThrow("invalid-storage-exercise");
  expect(trial.calls).toEqual([]);
  expect(trial.events).toEqual([]);
});

it("verifies a nested archive root and a legacy result field", async () => {
  const archive = storage("ok");
  await archive.run("archive");
  expect(archive.result).toMatchObject({ copied: true, archived: true, extracted: true });
  const legacy = storage("ok");
  await legacy.run("files");
  expect(legacy.result).toMatchObject({ copied: true, appended: true, trashed: true, legacyRead: true });
});

it.each([
  ["archive", "collision", "lab-file-already-exists", "CopyFile"],
  ["archive", "extra", "unexpected-lab-entry", "CreateArchive"],
  ["archive", "timeout", "lab-archive-unconfirmed", "ExtractArchive"],
  ["archive", "occupied", "lab-directory-not-empty", "ExtractArchive"],
  ["archive", "empty", "unexpected-lab-entry", "TrashFile"],
  ["files", "leftover", "unexpected-lab-entry", "TrashDirectory"],
  ["files", "legacy", "lab-file-content-mismatch", "CreateArchive"],
])("refuses to proceed after a conflicting %s result (%s)", async (exercise, mode, failure, forbidden) => {
  const test = storage(mode);
  await expect(test.run(exercise)).rejects.toThrow(failure);
  expect(test.calls).not.toContain(forbidden);
  expect(test.events).not.toContain("legacy-read-verified");
});

const label = "AMP Manager " + tag;
const backup = { id: item.id, title: label, Local: true, TotalSizeBytes: 12, CompressedSizeBytes: 8,
  Files: ["private"], FileCount: 0, Status: null };

it.each(["success", "none", "duplicate", "invalid", "remote", "zero"])("checks local inventory shape without reporting values (%s)", async mode => {
  const result: Record<string, unknown> = {};
  const local = async (name: string) => {
    if (name === "Core/GetTasks") return [];
    expect(name).toBe("LocalFileBackupPlugin/GetBackups");
    if (mode === "none") return [];
    if (mode === "duplicate") return [backup, backup];
    if (mode === "remote") return [{ ...backup, StoredRemotely: true }];
    if (mode === "invalid") return [{ ...backup, id: "changed" }];
    if (mode === "zero") return [{ ...backup, CompressedSizeBytes: 0 }];
    return [backup];
  };
  const run = inspectLocalBackup({ local, result, item, stopped: vi.fn(), note: vi.fn() });
  if (mode === "success") {
    await run;
    expect(result).toMatchObject({ localRecord: true, structure: { Files: "list", FileCount: "nonpositive", Status: "null" } });
  } else await expect(run).rejects.toThrow(/backup/);
  expect(JSON.stringify(result)).not.toContain("private");
});

it.each(["refresh", "duplicate", "missing", "remote", "delayed"])("requires one completed local backup after refreshing (%s)", async mode => {
  let refreshed = false, attempts = 0, taken = 0;
  const row = { ...backup, title: "" };
  const local = async (op: string, body: Record<string, string>, verify: () => Promise<void>) => {
    switch (op) {
      case "Core/GetTasks": return mode === "delayed" && attempts === 2 ? [{}] : [];
      case "LocalFileBackupPlugin/RefreshBackupList": refreshed = true; return verify();
      case "LocalFileBackupPlugin/TakeBackup":
        row.title = body.Title;
        taken++;
        return verify();
      case "LocalFileBackupPlugin/GetBackups":
        if (refreshed && mode === "refresh") return [backup];
        if (!taken) return [];
        attempts++;
        if (mode === "missing" || attempts === 1) return [];
        if (mode === "duplicate") return [row, row];
        if (mode === "remote") return [{ ...row, StoredRemotely: true }];
        return [row];
      default: throw new Error("unexpected call");
    }
  };
  const result = {};
  const run = checkLocalBackup({ item, result, local, stopped: vi.fn(), note: vi.fn() });
  if (mode === "delayed") {
    await run;
    expect(result).toMatchObject({ backup: true });
    expect(attempts).toBe(3);
  } else await expect(run).rejects.toThrow(/backup/);
  expect(taken).toBe(Number(mode !== "refresh"));
});

it("does not unpin again after an independent pin change", async () => {
  const row = { ...backup, StoredLocally: true, StoredRemotely: false, Sticky: false,
    Description: "Disposable manager fixture verification", Timestamp: "2026-12-14T00:00:00Z" };
  const fingerprint = createHash("sha256").update(JSON.stringify(normalizeAmpBackup(row))).digest("hex");
  const writes: boolean[] = [];
  let reads = 0;
  const local = async (op: string, body: { Sticky: boolean }, verify: () => Promise<void>) => {
    if (op === "Core/GetTasks") return [];
    if (op === "Core/GetUserList") return {};
    if (op === "LocalFileBackupPlugin/GetBackups") {
      if (++reads === 3) row.Sticky = false;
      return [row];
    }
    expect(op).toBe("LocalFileBackupPlugin/SetBackupSticky");
    writes.push(body.Sticky);
    row.Sticky = body.Sticky;
    await verify();
  };
  await expect(checkBackupPin({ item, source: { pinSource: { fingerprint } }, result: {}, local,
    note: vi.fn(), stopped: vi.fn() })).rejects.toThrow("backup-pin-changed");
  expect(writes).toEqual([true]);
});
