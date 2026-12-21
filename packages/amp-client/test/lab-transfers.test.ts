import { expect, it, vi } from "vitest";
import { markerZip } from "./lab-zip-fixture.js";

vi.mock("../../../scripts/lib/amp-lab-storage.mjs", async original => ({
  ...await original<object>(), nonce: () => "aaaabbbbccccdddd",
}));
const script = "../../../scripts/lib/amp-lab-transfers.mjs";
const { attachUploadSource, inspectUpload, checkUpload } = await import(script);
const tag = "aaaabbbbccccdddd", name = "upload-" + tag, marker = "marker-" + tag + ".txt";
const initial = "AMP Manager " + tag, suffix = " verified";
const item = { id: "735874b5-a2b8-4ee5-a482-e168c06b63da" };
const base = "amp-manager-" + item.id, folder = base + "/" + name;
const file = (filename: string, Size: number) => ({ filename, Size, isDirectory: false });
const dir = { filename: name, isDirectory: true };
const b64 = (value: string) => Buffer.from(value).toString("base64");

it("requires an intact close receipt with the exact acknowledged write sequence", () => {
  const source = { sourceSHA256: "a".repeat(64) };
  const failure = "unexpected-lab-entry";
  const signed = { signedIn: true, logout: "confirmed" };
  const report = {
    success: false, failure, execution: { failed: 2, skipped: 0 }, mode: "execute", requireFullCatalog: true,
    recheck: { ...source, slot: "A", exercise: "closeupload", started: true, persisted: true, stopped: true, upload: {} },
    authentication: { ...signed, scope: "controller" }, managerAuthentication: [{ ...signed, scope: "lab-A" }],
    checks: ["CreateDirectory", "WriteFileChunk", "ReleaseFileUploadLock"].map((op, index) => ({
      scope: "lab-A", acknowledged: true, confirmed: !index, ok: !index, operation: "FileManagerPlugin/" + op,
      ...(index ? { failure } : {}),
    })),
  };
  const read = () => ({
    saved: JSON.stringify(report),
    history: [...["start-requested", "manager-started", "persistence-verified", "upload-folder-requested",
      "upload-chunk-requested", "upload-close-requested", "stop-requested", "manager-stopped"]
      .map(event => ({ event, slot: "A" })), { event: "result", report }].map(row => JSON.stringify(row)).join("\n"),
  });
  expect(() => attachUploadSource(source, "A", () => ({ history: "{" }))).toThrow("invalid-upload-evidence");
  report.checks.reverse();
  expect(() => attachUploadSource(source, "A", read)).toThrow("invalid-upload-evidence");
  expect(source).not.toHaveProperty("uploadSource");
  report.checks.reverse();
  attachUploadSource(source, "A", read);
  expect(source).toHaveProperty("uploadSource", expect.stringMatching(/^[a-f0-9]{64}$/));
});

function observe(rows: object[], player = false) {
  const result: Record<string, any> = {};
  const local = vi.fn(async (op: string, args?: { Dir?: string }) => {
    switch (op) {
      case "Core/GetTasks": return [];
      case "Core/GetUserList": return player ? { one: {} } : {};
      case "FileManagerPlugin/GetDirectoryListing": return args?.Dir === base ? [dir] : rows;
      case "FileManagerPlugin/ReadFileChunk": return { Result: b64(initial) };
      default: throw new Error("unexpected operation");
    }
  });
  const run = inspectUpload({ item, local, stopped: vi.fn(), note: vi.fn(), result, source: { uploadSource: "prior" } });
  return { run, result, local };
}

it.each([
  [marker, "final"], ["." + marker, "hidden"], [marker + ".tmp", ".tmp"],
  ["." + marker + ".part", ".part"], [marker + ".other", "other-suffix"],
  ["other" + marker, "other-prefix"], [tag, "tagged"], ["unrelated", "unknown"],
  ["../" + marker, "other-prefix"],
])("classifies %s without following arbitrary paths", async (filename, shape) => {
  const { run, result, local } = observe([file(filename, initial.length)]);
  await run;
  const read = filename.includes(marker) && !filename.includes("/");
  expect(result.uploadObservation).toEqual({ count: 1, sourceReport: "prior", shape, size: initial.length,
    ...(read ? { markerMatched: true } : {}) });
  expect(local.mock.calls.filter(([op]) => op.endsWith("ReadFileChunk"))).toHaveLength(read ? 1 : 0);
});

it("handles missing and oversized markers and refuses multiple candidates, invalid names or players", async () => {
  const empty = observe([]);
  await empty.run;
  expect(empty.result.uploadObservation).toEqual({ count: 0, sourceReport: "prior" });
  const large = observe([{ Name: marker, sizeBytes: 257, IsDirectory: false }]);
  await large.run;
  expect(large.result.uploadObservation).toEqual({ count: 1, sourceReport: "prior", shape: "final", size: "other" });
  await expect(observe([{}, {}]).run).rejects.toThrow("lab-upload-inventory-mismatch");
  await expect(observe([{}]).run).rejects.toThrow("unexpected-lab-entry");
  await expect(observe([], true).run).rejects.toThrow("unexpected-game-users");
});

// An in-memory manager with separate storage for a single staged folder.
// Faults apply after a particular write so tests exercise the real readback order.
function transfer(exercise: string, fault: string) {
  const result: Record<string, any> = {};
  const events: string[] = [];
  const note = (event: string) => {
    events.push(event);
    if (event === fault) throw new Error("journal full");
  };
  let created = fault === "exists", scans = 0, verified = 0, partial = 0;
  let written = false, closed = false, excluded = false, changes = 0, archived = false;
  const zip = markerZip(name + "/" + marker, Buffer.from(initial), fault === "directory" ? "other/" : name + "/");
  const listing = () => {
    if (!written) return ++scans === (fault === "occupied" ? 1 : fault === "raced" ? 2 : 0) ? [{}] : [];
    if (closed && exercise === "resumepart") return [file(marker + (++partial === 1 ? ".tmp" : ".part"), initial.length)];
    if (closed && exercise === "legacyappend") {
      if (fault === "invalid") return [file(marker + "..", 1)];
      if (fault === "mixed") return [file(marker, initial.length + suffix.length), file(marker + ".tmp", suffix.length)];
      return [file(marker, initial.length), file(marker + ".tmp", 7)];
    }
    const current = file(marker, initial.length);
    if (exercise !== "exclusion" || ++verified === 1) return [current];
    if (fault === "extra") return [current, {}];
    if (fault === "flag") return [{ ...current, Excluded: 1 }];
    if (fault === "preexisting") return [{ ...current, IsBackupExcluded: true }];
    if (fault === "changed" && verified === 4) return [current];
    if (fault === "reappeared" && verified === 6) return [{ ...current, Excluded: true }];
    return excluded ? [current, file(".backupExclude", fault === "empty" ? 0 : marker.length)] : [current];
  };
  const local = vi.fn(async (op: string, args: Record<string, any> = {}, verify?: (value: object) => Promise<void>) => {
    let reply = {};
    switch (op) {
      case "Core/GetTasks": return [];
      case "Core/GetUserList": return fault === "player" ? { one: {} } : {};
      case "FileManagerPlugin/GetDirectoryListing":
        if (args.Dir === folder) return listing();
        expect(args.Dir).toBe(base);
        return [...(created ? [dir] : []), ...(archived || fault === "prior-zip" ?
          [file(name + ".zip", fault === "too-big" ? 20000 : zip.length)] : [])];
      case "FileManagerPlugin/CreateDirectory": created = true; break;
      case "FileManagerPlugin/WriteFileChunk": written = true; break;
      case "FileManagerPlugin/AppendFileChunk": break;
      case "FileManagerPlugin/ReleaseFileUploadLock": closed = true; break;
      case "FileManagerPlugin/ReadFileChunk":
        if (args.Filename === folder + ".zip") return { Result: fault === "short" ? "" : zip.toString("base64") };
        if (args.Filename.endsWith("/.backupExclude")) return { Result: b64(marker) };
        if (fault === "corrupt" && verified > 1) return { Result: "" };
        if (closed && fault === "mixed") return { Result: b64(args.Filename.endsWith(".tmp") ? suffix : initial + suffix) };
        return { Result: b64(closed && fault === "different" ? "mismatch" : initial) };
      case "FileManagerPlugin/ChangeExclusion":
        expect(args).toEqual({ ModifyPath: folder + "/" + marker, AsDirectory: false, Exclude: changes++ === 0 });
        excluded = args.Exclude;
        if (fault === "lost" && excluded) throw new Error("lost response");
        break;
      case "FileManagerPlugin/DownloadFolderAsZip": {
        archived = true;
        const refs: Record<string, string> = { missing: "", malformed: "UEsDB!!!", broken: "UEsDBA==", other: "other.zip" };
        reply = { Result: refs[fault] ?? "/" + folder + ".zip" };
        break;
      }
      default: throw new Error("unexpected operation");
    }
    await verify!(reply);
    return reply;
  });
  const run = checkUpload({ item, exercise, local, result, note, stopped: vi.fn() });
  return { local, run, result, events, state: () => ({ changes, excluded }) };
}

it("rejects unrecognized exercises before any call", async () => {
  const trial = transfer("constructor", "");
  await expect(trial.run).rejects.toThrow("invalid-upload-exercise");
  expect(trial.local).not.toHaveBeenCalled();
});

it.each([
  ["player", "unexpected-game-users"], ["exists", "lab-file-already-exists"],
  ["occupied", "lab-directory-not-empty"], ["raced", "lab-directory-not-empty"],
  ["extra", "unexpected-exclusion-tree"], ["flag", "invalid-exclusion-flag"],
  ["preexisting", "unexpected-initial-exclusion"], ["corrupt", "lab-upload-content-mismatch"],
  ["empty", "unexpected-exclusion-rule"], ["changed", "exclusion-changed"],
  ["reappeared", "exclusion-restore-unconfirmed"],
])("refuses an uncertain exclusion state (%s)", async (fault, error) => {
  const trial = transfer("exclusion", fault);
  await expect(trial.run).rejects.toThrow(error);
  expect(trial.events).not.toContain("upload-verified");
});

it.each(["include-requested", "exclude-verified", "lost"])("restores the original inclusion despite %s", async fault => {
  const trial = transfer("exclusion", fault);
  await expect(trial.run).rejects.toThrow(fault === "lost" ? "lost response" : "journal full");
  expect(trial.result.exclusion).toMatchObject({ originalIncluded: true, restored: true });
  expect(trial.state()).toEqual({ changes: 2, excluded: false });
  expect(trial.events).not.toContain("inclusion-rechecked");
});

it.each([
  ["prior-zip", "lab-file-already-exists"], ["missing", "missing-lab-zip-result"],
  ["short", "unexpected-lab-zip-size"], ["too-big", "unexpected-lab-zip-size"],
  ["malformed", "invalid-lab-zip"], ["broken", "invalid-lab-zip"],
  ["directory", "lab-zip-content-mismatch"], ["other", "lab-zip-bytes-unavailable"],
])("rejects ambiguous or unverified archive bytes (%s)", async (fault, error) => {
  const trial = transfer("zipfolder", fault);
  await expect(trial.run).rejects.toThrow(error);
  expect(trial.result.folderZip).not.toHaveProperty("verified");
  if (fault === "other") expect(trial.result.folderZip.kind).toBe("archive-reference");
});

it("accepts a sibling archive with its expected parent directory", async () => {
  const trial = transfer("zipfolder", "");
  await trial.run;
  expect(trial.result.folderZip).toEqual({ kind: "sibling", verified: true });
});

it("never resumes when the temporary name changes between reads", async () => {
  const trial = transfer("resumepart", "");
  await expect(trial.run).rejects.toThrow("unexpected-lab-partial");
  expect(trial.events).not.toContain("upload-resume-requested");
  expect(trial.local.mock.calls.filter(([op]) => op.endsWith("WriteFileChunk"))).toHaveLength(1);
});

it("rejects ambiguous appendix files and reports only observed byte classes", async () => {
  await expect(transfer("legacyappend", "invalid").run).rejects.toThrow("unexpected-lab-entry");
  for (const fault of ["mixed", "different"]) {
    const trial = transfer("legacyappend", fault);
    await expect(trial.run).rejects.toThrow("lab-upload-inventory-mismatch");
    expect(trial.result.appendObservation).toEqual([
      { final: true, bytes: fault === "mixed" ? "combined" : "different" },
      { final: false, bytes: fault === "mixed" ? "suffix" : "other" },
    ]);
  }
});
