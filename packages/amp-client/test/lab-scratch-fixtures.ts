import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";

type Row = Record<string, any>;
const failures: Record<string, string> = {
  occupied: "lab-directory-not-empty", collision: "lab-directory-not-empty", other: "unexpected-lab-partial",
  invalid: "unexpected-lab-partial", traversal: "unexpected-lab-partial", missing: "unexpected-lab-partial",
  multiple: "lab-upload-inventory-mismatch", directory: "unexpected-lab-entry", lost: "lost-reply",
  silent: "lab-upload-inventory-mismatch", short: "lab-upload-size-mismatch", corrupt: "lab-upload-content-mismatch",
};
export const scratchCases = ["normal", "invisible", "folder", "folder-silent", "folder-corrupt",
  ...Object.keys(failures)];
export async function scratchCase(fault: string) {
  const source = "../../../scripts/lib/amp-lab-transfers.mjs";
  const { checkUpload } = await import(source);
  const whole = fault.startsWith("folder");
  const item = { id: randomUUID(), slot: "A" };
  const base = "amp-manager-" + item.id;
  let folder = "", marker = "", bytes = "", lists = 0, appends = 0, closed = false;
  const calls: string[] = [], events: string[] = [], result: Row = {};
  const stopped = async () => { calls.push("Core/GetStatus"); };
  const file = (Filename: unknown, IsDirectory = false) => ({ Filename, IsDirectory, SizeBytes: bytes.length });
  const note = (step: string) => events.push(step);
  const b64 = (s: string) => Buffer.from(s).toString("base64");
  const local = async (op: string, p: Row = {}, verify?: (row: unknown) => Promise<unknown>) => {
    calls.push(op);
    if (op === "Core/GetUserList") return {};
    if (op === "Core/GetTasks") return [];
    if (op === "FileManagerPlugin/GetDirectoryListing") {
      if (p.Dir === base) return folder ? [file(folder.slice(base.length + 1), true)] : [];
      assert(folder && p.Dir === folder);
      lists++;
      if (whole) return !closed || fault === "folder-silent" ? [] : [file(marker)];
      if (!appends) return fault === "occupied" || (lists === 2 && fault === "collision") ? [file("other")] : [];
      if (closed) return fault === "silent" ? [] : [file(marker)];
      switch (fault) {
        case "multiple": return [file(marker), file("other")];
        case "other": return [file("unknown")];
        case "invalid": return [file(marker + "\\")];
        case "traversal": return [file(marker + "..")];
        case "missing": return [file(null)];
        case "directory": return [file(marker, true)];
        case "invisible": return [];
        default: return [file(marker + ".part")];
      }
    }
    if (op === "FileManagerPlugin/CreateDirectory") {
      assert.equal(folder, "");
      assert(p.NewPath.startsWith(base + "/"));
      const tag = /^upload-([0-9a-f]{16})$/.exec(p.NewPath.slice(base.length + 1))![1];
      folder = p.NewPath;
      marker = "marker-" + tag + ".txt";
      return verify!({ Status: true });
    }
    if (op === "FileManagerPlugin/UploadFolder") {
      assert(whole && !closed && folder && marker);
      bytes = "AMP Manager " + folder.slice(-16);
      assert.deepEqual(p, { TargetDirectory: folder, Files: [{ RelativePath: marker,
        Base64Data: b64(bytes) }] });
      closed = true;
      return verify!({ Status: true });
    }
    assert(folder && marker);
    assert.equal(p.Filename, folder + "/" + marker);
    if (op === "FileManagerPlugin/ReadFileChunk") {
      assert(closed);
      return { Result: b64(fault.endsWith("corrupt") ? "z".repeat(bytes.length) : bytes) };
    }
    if (op === "FileManagerPlugin/AppendFileChunk") {
      assert(!closed && appends < 2);
      assert.equal(p.Delete, appends === 0);
      const chunk = appends ? " verified" : "AMP Manager " + folder.slice(-16);
      assert.equal(p.Data, b64(chunk));
      if (fault !== "short" || appends === 0) bytes += chunk;
      appends++;
      if (fault === "lost") throw new Error("lost-reply");
    } else {
      assert.equal(op, "FileManagerPlugin/ReleaseFileUploadLock");
      assert.equal(appends, 2);
      assert(!closed);
      closed = true;
    }
    return verify!(undefined);
  };
  const run = () => checkUpload({ item, exercise: whole ? "folderbase64" : "appendtrial", stopped, local, note, result });
  if (whole) {
    if (fault === "folder-silent") await assert.rejects(run, /lab-upload-inventory-mismatch/);
    else if (fault === "folder-corrupt") await assert.rejects(run, /lab-upload-content-mismatch/);
    else {
      await run();
      assert.deepEqual(result.upload, { folder: true, verified: true });
      assert.equal(calls.filter(name => name.endsWith("/ReadFileChunk")).length, 2);
    }
    assert.equal(calls.filter(name => name.endsWith("/UploadFolder")).length, 1);
  } else if (failures[fault]) {
    await assert.rejects(run, { message: failures[fault] });
    assert(!result.upload?.verified);
    if (["occupied", "collision"].includes(fault)) assert.equal(appends, 0);
    else if (!["silent", "short", "corrupt"].includes(fault)) assert.equal(appends, 1);
  } else {
    await run();
    assert.deepEqual(result.upload, { openEntries: Number(fault !== "invisible"), closed: true, appended: true, verified: true });
    assert.equal(calls.filter(name => name.endsWith("/ReadFileChunk")).length, 2);
  }
  assert(!JSON.stringify(result).includes(item.id));
  return { calls, events, result };
}

export function checkFolderParameters(api: Pick<typeof import("../src/index.js"), "ampParameterSchema" | "prepareAmpOperation">) {
  const name = "FileManagerPlugin/UploadFolder";
  const { prepareAmpOperation, ampParameterSchema } = api;
  const valid = { RelativePath: "save/region/file.mca", Base64Data: "c2F2ZQ==" };
  const sibling = { RelativePath: "save/region/file.mca.bak", Base64Data: "" };
  const parent = { RelativePath: "save/region", Base64Data: "YQ==" };
  const args = { TargetDirectory: "scratch", Files: [valid, sibling] };
  const schema = ampParameterSchema(name, "2026-12-13").properties.Files as Row;
  assert.equal(schema.minItems, 1);
  assert.equal(schema.items.additionalProperties, false);
  assert.deepEqual(schema.items.required, ["RelativePath", "Base64Data"]);
  assert.equal(schema.items.properties.Base64Data.contentEncoding, "base64");
  const prepared = prepareAmpOperation(name, args, undefined, "2026-12-13");
  assert.deepEqual(JSON.parse(JSON.stringify(prepared.parameters)), args);
  let invalid = 0;
  for (const Files of [null, {}, [], [null], [{}], [true], [valid, valid], [valid, parent], [parent, valid],
    [{ Path: "old", Data: "YQ==" }], [{ Filename: "old", Data: "YQ==" }], [{ ...valid, extra: true }],
    ...[null, "", "   ", "/file", "file/", "a//b", ".", "..", "./file", "a/../b", "z:/file", "a\\b", "a\0b"]
      .map(RelativePath => [{ ...valid, RelativePath }]),
    ...[null, "YQ", "YQ=?", "YR==", "YWJj\n", "===="].map(Base64Data => [{ ...valid, Base64Data }]),
  ]) {
    assert.throws(() => prepareAmpOperation(name, { ...args, Files }, undefined, "2026-12-13"), /Invalid .* parameter Files/);
    invalid++;
  }
  return invalid;
}
