import fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { gzipSync } from "node:zlib";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BepInExAdapter, verifyGzipFile } from "../src/bepinex-adapter.js";

const adapter = new BepInExAdapter();
let root: string;
function put(name: string, body: string | Buffer = "world payload") {
  const file = path.join(root, name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, body);
  return file;
}
beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), "unity-world-")); });
afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(root, { force: true, recursive: true });
});

describe("BepInEx save boundaries", () => {
  it("cannot validate absent files or an unrelated file by inspecting a sibling world", async () => {
    expect(await adapter.validateSave(path.join(root, "absent"))).toMatchObject({ valid: false, issues: [expect.stringContaining("does not exist")] });
    const unknown = put("readme.txt");
    const db = put("Sample.db");
    const fwl = put("Sample.FWL");
    put("Other.fwl");
    put("subdir/again/third/fourth/unknown.db");
    expect(await adapter.validateSave(unknown)).toMatchObject({ valid: false, issues: [expect.stringContaining("No recognized")] });
    for (const target of [db, fwl]) {
      expect(await adapter.validateSave(target)).toEqual({ valid: true, detectedSaveFormat: "valheim", issues: [] });
    }
    expect(await adapter.validateSave(root)).toMatchObject({ valid: false, issues: [expect.stringContaining("Other.db")] });
  });

  it("detects empty metadata and worlds whose parts are in separate folders", async () => {
    put("alpha/Pair.db");
    put("beta/Pair.fwl", "");
    put("alpha/main.ttw");
    put("beta/players.xml");
    const result = await adapter.validateSave(root);
    expect(result).toMatchObject({ valid: false, detectedSaveFormat: "mixed" });
    // alpha/main.ttw alone is a valid new 7DTD world; beta/players.xml lacks main.ttw.
    expect(result.issues).toHaveLength(4);
    expect(result.issues.filter(i => i.includes("0 bytes"))).toHaveLength(1);
  });

  it("validates each requested 7DTD target with only its own companions", async () => {
    const main = put("main.ttw");
    put("other.db", "");
    // A brand-new world has no players.xml yet.
    expect(await adapter.validateSave(main)).toEqual({ valid: true, detectedSaveFormat: "7dtd", issues: [] });
    const players = put("players.xml", "");
    expect(await adapter.validateSave(main)).toMatchObject({ valid: false, issues: [expect.stringContaining("'players.xml' file is 0 bytes")] });
    fs.writeFileSync(players, "<players/>");
    expect((await adapter.validateSave(players)).valid).toBe(true);
    fs.writeFileSync(main, "");
    expect(await adapter.validateSave(players)).toMatchObject({ valid: false, issues: [expect.stringContaining("main.ttw")] });
  });

  it("reports a directory read failure instead of silently skipping it", async () => {
    vi.spyOn(fs, "readdirSync").mockImplementationOnce(() => { throw new Error("busy"); });
    expect(await adapter.validateSave(root)).toMatchObject({ valid: false, issues: [expect.stringContaining("Could not read")] });
  });

  it("rejects empty, mislabeled and compressed-but-empty V Rising archives", async () => {
    const valid = put("AutoSave_4.save.gz", gzipSync("world"));
    put("AutoSave_1.save.gz", "");
    put("AutoSave_2.save.gz", "plain text");
    put("AutoSave_3.save.gz", gzipSync(""));
    const result = await adapter.validateSave(root);
    expect(result).toMatchObject({ valid: false, detectedSaveFormat: "vrising" });
    expect(result.issues).toHaveLength(3);
    expect(result.issues.join(" ")).toContain("no world data");
    expect(await adapter.validateSave(valid)).toEqual({ valid: true, detectedSaveFormat: "vrising", issues: [] });
  });

  it("reports a resource limit separately from corruption and validates a precise budget", async () => {
    const save = put("AutoSave_8.save.gz", gzipSync(Buffer.alloc(2048, 1)));
    expect(await adapter.validateSave(save, 2047)).toMatchObject({ valid: false, issues: [expect.stringContaining("2047 byte")] });
    expect(await adapter.validateSave(save, 2048)).toMatchObject({ valid: true });
    for (const budget of [-1, 0.1, Infinity, NaN]) await expect(verifyGzipFile(save, budget)).rejects.toThrow(RangeError);
    expect(await verifyGzipFile(save, 0)).toMatchObject({ status: "too_large" });
  });

  it("does not misdiagnose a failed archive read as corrupt bytes", async () => {
    const file = put("test.save.gz", gzipSync("ok"));
    const open = fs.createReadStream;
    vi.spyOn(fs, "createReadStream").mockImplementationOnce(() => open(path.join(root, "gone")));
    expect(await adapter.validateSave(file)).toMatchObject({ valid: false, issues: [expect.stringContaining("could not be read")] });
    expect(await verifyGzipFile(file)).toEqual({ status: "ok", inflatedBytes: 2 });
  });
});
