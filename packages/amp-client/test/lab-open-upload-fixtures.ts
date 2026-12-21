import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";

type Row = Record<string, any>;
const failures: Record<string, string> = {
  busy: "lab-tasks-need-review", joined: "unexpected-game-users", open: "open-rejected",
  append: "lost-reply", skipped: "unconfirmed-open-append", close: "close-rejected",
  journal: "journal-error", inventory: "lab-upload-inventory-mismatch", silent: "lab-upload-size-mismatch",
  replaced: "unexpected-lab-partial", published: "unexpected-lab-partial", link: "unexpected-lab-entry",
  corrupt: "lab-upload-content-mismatch", changed: "lab-upload-content-mismatch", stale: "lab-upload-content-mismatch",
  missing: "lab-upload-size-mismatch", resume: "resume-rejected",
};
export const openCases = ["ok", "ordinary", ...Object.keys(failures)];
export async function openCase(fault: string) {
  const path = "../../../scripts/lib/amp-lab-transfers.mjs";
  const { checkUpload } = await import(path);
  const item = { id: randomUUID(), slot: "A" };
  const base = "amp-manager-" + item.id;
  const exercise = fault === "ordinary" ? "resumepart" : "appendopen";
  let folder = "", file = "", marker = "", initial = "", bytes = "", state = "new";
  let appends = 0, releases = 0, reads = 0, uploads = 0;
  const calls: string[] = [], events: string[] = [], result: Row = {};
  const stopped = async () => { calls.push("Core/GetStatus"); };
  const encode = (s: string) => Buffer.from(s).toString("base64");
  const note = (name: string) => {
    events.push(name);
    if (name === "upload-close-requested" && fault === "journal") throw new Error("journal-error");
  };
  const local = async (op: string, args: Row = {}, check?: (row: unknown) => Promise<unknown>) => {
    calls.push(op);
    if (op === "Core/GetTasks") return state === "open" && fault === "busy" ? [{}] : [];
    if (op === "Core/GetUserList") return state === "open" && fault === "joined" ? { player: "private" } : {};
    if (op === "FileManagerPlugin/CreateDirectory") {
      assert(!folder && args.NewPath.startsWith(base + "/"));
      folder = args.NewPath;
      const tag = /^upload-([a-f0-9]{16})$/.exec(folder.slice(base.length + 1))![1];
      initial = "AMP Manager " + tag;
      marker = "marker-" + tag + ".txt";
      file = folder + "/" + marker;
      return check!({ Status: true });
    }
    if (op === "FileManagerPlugin/GetDirectoryListing") {
      if (args.Dir === base) return folder ? [{ Filename: folder.slice(base.length + 1), IsDirectory: true }] : [];
      assert.equal(args.Dir, folder);
      if (state === "new" || fault === "inventory") return [];
      assert(state === "released" || state === "final");
      const suffix = state === "final" || fault === "published" ? "" : reads && fault === "replaced" ? ".other" : ".part";
      return [{ Filename: marker + suffix, IsDirectory: false, SizeBytes: bytes.length, IsLink: fault === "link" }];
    }
    if (op === "FileManagerPlugin/ReadFileChunk") {
      assert(state === "released" || state === "final");
      const suffix = state === "final" ? "" : reads && fault === "replaced" ? ".other" : ".part";
      assert.deepEqual(args, { Filename: file + suffix, Offset: 0, ChunkSize: bytes.length });
      reads++;
      const bad = fault === "corrupt" || (fault === "changed" && reads === 2) || (fault === "stale" && reads === 4);
      return { Status: true, Result: encode(bad ? "z".repeat(bytes.length) : bytes) };
    }
    assert(file && args.Filename === file);
    if (op === "FileManagerPlugin/AppendFileChunk") {
      assert.equal(state, "open");
      assert.equal(exercise, "appendopen");
      assert.equal(++appends, 1);
      assert.deepEqual(args, { Filename: file, Data: encode(" verified"), Delete: false });
      if (fault === "append") throw new Error("lost-reply");
      if (fault === "skipped") return;
      if (fault !== "silent") bytes += " verified";
      return check!(undefined);
    }
    if (op === "FileManagerPlugin/ReleaseFileUploadLock") {
      assert.equal(state, "open");
      assert.equal(++releases, 1);
      assert.deepEqual(args, { Filename: file });
      if (fault === "close") throw new Error("close-rejected");
      state = "released";
      return check?.({ Status: true });
    }
    assert.equal(op, "FileManagerPlugin/WriteFileChunk");
    if (++uploads === 1) {
      assert.deepEqual(args, { Filename: file, Data: encode(initial), Offset: 0, FinalChunk: false });
      if (fault === "open") throw new Error("open-rejected");
      bytes = initial;
      state = "open";
    } else {
      assert.equal(uploads, 2);
      assert.equal(reads, 2);
      assert.equal(state, "released");
      const end = exercise === "appendopen" ? "." : " verified";
      assert.deepEqual(args, { Filename: file, Offset: bytes.length, Data: encode(end), FinalChunk: true });
      if (fault === "resume") throw new Error("resume-rejected");
      if (fault !== "missing") bytes += end;
      state = "final";
    }
    return check!({ Status: true });
  };
  const run = () => checkUpload({ item, exercise, local, stopped, result, note });
  if (failures[fault]) {
    await assert.rejects(run, { message: failures[fault] });
    assert(!result.upload?.verified);
    if (fault === "silent") assert.deepEqual(result.appendObservation, [{ final: false, bytes: "original" }]);
    assert.equal(uploads, ["missing", "stale", "resume"].includes(fault) ? 2 : 1);
  } else {
    await run();
    assert.deepEqual(result.upload, { partial: true, closed: true, resumed: true, verified: true,
      ...(exercise === "appendopen" ? { appended: true } : {}) });
    assert.equal(reads, 4);
    assert.equal(bytes, initial + " verified" + (exercise === "appendopen" ? "." : ""));
  }
  assert.equal(releases, fault === "open" ? 0 : 1);
  assert.equal(appends, ["ordinary", "busy", "joined", "open"].includes(fault) ? 0 : 1);
  assert(!JSON.stringify(result).includes(item.id));
  return { calls, result, events };
}
