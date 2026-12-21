import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  QUARANTINE_MANIFEST_FILENAME,
  isQuarantineError,
  quarantineEntries,
  restoreQuarantineJournal,
  rollbackQuarantineSession,
  type QuarantineManifest,
  type QuarantineOptions,
} from "../src/index.js";

describe("November review: shared collision-safe quarantine", () => {
  let root: string;
  let mods: string;
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "amp-review-quarantine-"));
    mods = path.join(root, "mods");
    fs.mkdirSync(mods);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(root, { recursive: true, force: true });
  });

  function write(relative: string, content: string | Buffer = relative): string {
    const file = path.join(mods, relative);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
    return file;
  }
  function options(sessionId: string, extra: Partial<QuarantineOptions> = {}): QuarantineOptions {
    return { modsDir: mods, sessionId, policy: "quarantine_all_conflicting", gameFamily: "steam-ue", ...extra };
  }
  const request = (from: string) => ({ from, reason: `conflict: ${path.basename(from)}` });
  const manifestOf = (file: string) => JSON.parse(fs.readFileSync(file, "utf8")) as QuarantineManifest;
  /** Every regular file under `dir`, as sorted forward-slash relative paths. */
  function listing(dir: string): string[] {
    if (!fs.existsSync(dir)) return [];
    return (fs.readdirSync(dir, { recursive: true, withFileTypes: true }) as fs.Dirent[])
      .filter(entry => entry.isFile())
      .map(entry => path.relative(dir, path.join(entry.parentPath, entry.name)).split(path.sep).join("/"))
      .sort();
  }
  async function expectRefusal(run: Promise<unknown>, message: RegExp): Promise<void> {
    const error = await run.then(() => undefined, (caught: unknown) => caught);
    expect(isQuarantineError(error)).toBe(true);
    if (!isQuarantineError(error)) return;
    expect(error.message).toMatch(message);
    expect(error.phase).toBe("validation");
    expect(error.movedFiles).toEqual([]);
  }

  it("keeps two same-named Workshop files apart and restores both", async () => {
    const first = write("11111/Mod.pak", "PAK-CONTENT-OF-WORKSHOP-11111");
    const second = write("22222/Mod.pak", "PAK-CONTENT-OF-WORKSHOP-22222");

    const result = await quarantineEntries([request(first), request(second)], options("steam-ue-1"));

    expect(result.quarantineDir).toBe(path.join(mods, "CONFLICTS", "steam-ue-1"));
    expect(result.movedFiles.map(move => move.to)).toEqual([
      path.join(result.quarantineDir, "11111", "Mod.pak"),
      path.join(result.quarantineDir, "22222", "Mod.pak"),
    ]);
    expect(result.movedFiles.map(move => move.reason)).toEqual(["conflict: Mod.pak", "conflict: Mod.pak"]);
    expect(fs.readFileSync(result.movedFiles[0].to, "utf8")).toBe("PAK-CONTENT-OF-WORKSHOP-11111");
    expect(fs.readFileSync(result.movedFiles[1].to, "utf8")).toBe("PAK-CONTENT-OF-WORKSHOP-22222");
    expect(result.movedFiles[0].sha256).not.toBe(result.movedFiles[1].sha256);
    expect(fs.existsSync(first)).toBe(false);
    expect(fs.existsSync(second)).toBe(false);

    expect(await restoreQuarantineJournal(mods, result.quarantineDir, result.movedFiles)).toBe(2);
    expect(fs.readFileSync(first, "utf8")).toBe("PAK-CONTENT-OF-WORKSHOP-11111");
    expect(fs.readFileSync(second, "utf8")).toBe("PAK-CONTENT-OF-WORKSHOP-22222");
  });

  it("preserves every one of many same-named files moved in one tight loop", async () => {
    const sources = Array.from({ length: 12 }, (_, index) => write(`plugins-${index}/Broken.cs`, `// source ${index}`));

    const result = await quarantineEntries(sources.map(request), options("sz-1", { gameFamily: "source-zomboid" }));

    expect(new Set(result.movedFiles.map(move => move.to)).size).toBe(12);
    expect(listing(result.quarantineDir).filter(name => name.endsWith("Broken.cs"))).toHaveLength(12);
    result.movedFiles.forEach((move, index) => expect(fs.readFileSync(move.to, "utf8")).toBe(`// source ${index}`));
    const manifest = manifestOf(result.manifestPath!);
    expect(manifest.status).toBe("complete");
    expect(manifest.completedMoves).toBe(12);
    expect(await restoreQuarantineJournal(mods, result.quarantineDir, result.movedFiles)).toBe(12);
    sources.forEach((source, index) => expect(fs.readFileSync(source, "utf8")).toBe(`// source ${index}`));
  });

  it("nests each session under an explicit quarantine directory so reuse cannot overwrite evidence", async () => {
    const shared = path.join(root, "quarantine");
    const pack = write("pack.zip", "session-1 content");
    const first = await quarantineEntries([request(pack)], options("generic-1", { quarantineDir: shared }));
    write("pack.zip", "session-2 DIFFERENT content");
    const second = await quarantineEntries([request(pack)], options("generic-2", { quarantineDir: shared }));

    expect(first.quarantineDir).toBe(path.join(shared, "generic-1"));
    expect(second.quarantineDir).toBe(path.join(shared, "generic-2"));
    expect(fs.readFileSync(first.movedFiles[0].to, "utf8")).toBe("session-1 content");
    expect(fs.readFileSync(second.movedFiles[0].to, "utf8")).toBe("session-2 DIFFERENT content");

    // A session directory is single use, in dry runs too.
    write("pack.zip", "session-3 content");
    await expectRefusal(quarantineEntries([request(pack)], options("generic-2", { quarantineDir: shared })), /already exists/);
    await expectRefusal(quarantineEntries([request(pack)], options("generic-2", { quarantineDir: shared, dryRun: true })), /already exists/);
    expect(fs.readFileSync(pack, "utf8")).toBe("session-3 content");

    fs.unlinkSync(pack);
    expect((await rollbackQuarantineSession("generic-1", { quarantineDir: shared })).restoredCount).toBe(1);
    expect(fs.readFileSync(pack, "utf8")).toBe("session-1 content");
  });

  it("moves whole directories and drops requests already covered by a planned directory", async () => {
    write("111/mods/Foo/mod.info", "id=Foo");
    const inner = write("111/mods/Foo/media/payload.lua", "-- payload 111");
    const modDir = path.join(mods, "111", "mods", "Foo");
    const loose = write("oxide/Loose.cs", "// loose");

    const result = await quarantineEntries([request(inner), request(modDir), request(loose), request(modDir)], options("sz-dirs"));

    expect(result.movedFiles.map(move => move.from)).toEqual([modDir, loose]);
    expect(result.movedFiles[0].to).toBe(path.join(result.quarantineDir, "111", "mods", "Foo"));
    expect(result.movedFiles[0].sha256).toMatch(/^tree:[a-f0-9]{64}$/);
    expect(result.movedFiles[1].sha256).toMatch(/^[a-f0-9]{64}$/);
    expect(fs.existsSync(modDir)).toBe(false);
    expect(listing(result.movedFiles[0].to)).toEqual(["media/payload.lua", "mod.info"]);

    expect(await restoreQuarantineJournal(mods, result.quarantineDir, result.movedFiles)).toBe(2);
    expect(listing(modDir)).toEqual(["media/payload.lua", "mod.info"]);
    expect(fs.readFileSync(inner, "utf8")).toBe("-- payload 111");
    expect(fs.readFileSync(loose, "utf8")).toBe("// loose");
  });

  it("returns the same plan for a dry run as the live run then executes", async () => {
    const sources = [write("a/Mod.pak", "a"), write("b/Mod.pak", "b"), write("c/Mod.pak", "c")];
    const before = listing(root);

    const dry = await quarantineEntries(sources.map(request), options("plan-1", { dryRun: true }));

    expect(listing(root)).toEqual(before);
    expect(fs.existsSync(path.join(mods, "CONFLICTS"))).toBe(false);
    expect(fs.existsSync(`${mods}.amp-operation.lock`)).toBe(false);
    expect(dry.manifestPath).toBeUndefined();
    for (const move of dry.movedFiles) expect("sha256" in move).toBe(false);

    const live = await quarantineEntries(sources.map(request), options("plan-1"));

    expect(live.quarantineDir).toBe(dry.quarantineDir);
    expect(live.movedFiles.map(({ from, to, reason }) => ({ from, to, reason }))).toEqual(dry.movedFiles);
    expect(live.movedFiles.every(move => /^[a-f0-9]{64}$/.test(move.sha256 ?? ""))).toBe(true);
    expect(live.manifestPath).toBe(path.join(live.quarantineDir, QUARANTINE_MANIFEST_FILENAME));
    expect(fs.existsSync(`${mods}.amp-operation.lock`)).toBe(false);
  });

  it("does nothing for an empty plan", async () => {
    const result = await quarantineEntries([], options("empty-1"));
    expect(result.movedFiles).toEqual([]);
    expect(result.manifestPath).toBeUndefined();
    expect(fs.existsSync(path.join(mods, "CONFLICTS"))).toBe(false);
  });

  it("refuses sources and quarantine directories that break containment", async () => {
    const inside = write("inside.pak", "inside");
    const outside = path.join(root, "outside.pak");
    fs.writeFileSync(outside, "outside");
    const previouslyQuarantined = write("held/old-session/x.pak", "evidence");
    const before = listing(root);

    await expectRefusal(quarantineEntries([request(inside), request(outside)], options("c-1")), /strictly inside the mods directory/);
    await expectRefusal(quarantineEntries([request(mods)], options("c-2")), /strictly inside the mods directory/);
    await expectRefusal(quarantineEntries([request(inside)], options("c-3", { quarantineDir: mods })), /must not be the mods directory/);
    await expectRefusal(quarantineEntries([request(previouslyQuarantined)], options("c-4", { quarantineDir: path.join(mods, "held") })), /inside the quarantine directory/);
    await expectRefusal(quarantineEntries([request(path.join(mods, "held"))], options("c-5", { quarantineDir: path.join(mods, "held", "deeper") })), /contains the quarantine directory/);
    await expectRefusal(quarantineEntries([request(inside)], options("../escape")), /session ID/);
    await expectRefusal(quarantineEntries([{ from: "", reason: "empty" }], options("c-6")), /source path/);

    expect(listing(root)).toEqual(before);
    expect(fs.existsSync(path.join(mods, "CONFLICTS"))).toBe(false);
  });

  it("refuses a missing source without moving or journaling the rest of the plan", async () => {
    const present = write("present.pak", "present");
    const before = listing(root);

    await expectRefusal(quarantineEntries([request(present), request(path.join(mods, "gone.pak"))], options("m-1")), /does not exist.*gone\.pak/);
    await expectRefusal(quarantineEntries([request(present), request(path.join(mods, "gone.pak"))], options("m-1", { dryRun: true })), /does not exist/);

    expect(listing(root)).toEqual(before);
    expect(fs.existsSync(path.join(mods, "CONFLICTS"))).toBe(false);
  });

  it("refuses a link inside a directory entry, or as the entry itself, before anything moves", async () => {
    const elsewhere = path.join(root, "elsewhere");
    fs.mkdirSync(elsewhere);
    fs.writeFileSync(path.join(elsewhere, "secret.txt"), "not a mod");
    const zip = write("zzz.zip", "zip");
    write("modA/info.json", "{}");
    const modA = path.join(mods, "modA");
    const linkType = process.platform === "win32" ? "junction" : "dir";
    fs.symlinkSync(elsewhere, path.join(modA, "linked"), linkType);
    const linkedEntry = path.join(mods, "linked-mod");
    fs.symlinkSync(elsewhere, linkedEntry, linkType);

    await expectRefusal(quarantineEntries([request(zip), request(modA)], options("l-1")), /refused for '.*modA'.*[Ss]ymbolic link/);
    await expectRefusal(quarantineEntries([request(zip), request(linkedEntry)], options("l-2")), /symbolic link or junction.*linked-mod/);

    expect(fs.readFileSync(zip, "utf8")).toBe("zip");
    expect(fs.existsSync(path.join(modA, "info.json"))).toBe(true);
    expect(fs.existsSync(path.join(mods, "CONFLICTS", "l-1"))).toBe(false);
    expect(fs.existsSync(path.join(mods, "CONFLICTS", "l-2"))).toBe(false);
    expect(fs.readFileSync(path.join(elsewhere, "secret.txt"), "utf8")).toBe("not a mod");
  });

  it.skipIf(process.platform === "win32")("refuses a directory holding a child name that is unsafe to restore", async () => {
    const zip = write("zzz.zip", "zip");
    write("modB/aux.lua", "-- reserved device name on Windows");

    await expectRefusal(quarantineEntries([request(zip), request(path.join(mods, "modB"))], options("u-1")), /refused for '.*modB'.*Unsafe relative path/);

    expect(fs.readFileSync(zip, "utf8")).toBe("zip");
    expect(fs.existsSync(path.join(mods, "modB", "aux.lua"))).toBe(true);
    expect(fs.existsSync(path.join(mods, "CONFLICTS", "u-1"))).toBe(false);
  });

  it("journals the whole plan before the first move and reports exactly what moved when a later move fails", async () => {
    const sources = [write("a/one.pak", "one"), write("b/two.pak", "two"), write("c/three.pak", "three")];
    const manifestPath = path.join(mods, "CONFLICTS", "f-1", QUARANTINE_MANIFEST_FILENAME);
    const realRename = fs.promises.rename.bind(fs.promises);
    const manifestsSeenByMoves: Array<QuarantineManifest | undefined> = [];
    vi.spyOn(fs.promises, "rename").mockImplementation(async (from, to) => {
      manifestsSeenByMoves.push(fs.existsSync(manifestPath) ? manifestOf(manifestPath) : undefined);
      if (String(from).endsWith("two.pak")) throw Object.assign(new Error("EBUSY: resource busy or locked"), { code: "EBUSY" });
      return realRename(from, to);
    });

    const error = await quarantineEntries(sources.map(request), options("f-1")).then(() => undefined, (caught: unknown) => caught);
    vi.restoreAllMocks();

    // The journal existed, complete with checksums, before the first rename was attempted.
    expect(manifestsSeenByMoves).toHaveLength(2);
    expect(manifestsSeenByMoves[0]?.status).toBe("planned");
    expect(manifestsSeenByMoves[0]?.movedFiles.map(move => move.from)).toEqual(sources);
    expect(manifestsSeenByMoves[0]?.movedFiles.every(move => /^[a-f0-9]{64}$/.test(move.sha256))).toBe(true);

    expect(isQuarantineError(error)).toBe(true);
    if (!isQuarantineError(error)) return;
    expect(error.phase).toBe("move");
    expect(error.message).toMatch(/two\.pak.*after 1 of 3.*EBUSY/);
    expect(error.sessionId).toBe("f-1");
    expect(error.quarantineDir).toBe(path.join(mods, "CONFLICTS", "f-1"));
    expect(error.manifestPath).toBe(manifestPath);
    expect(error.movedFiles.map(move => move.from)).toEqual([sources[0]]);
    expect(error.movedFiles[0].sha256).toMatch(/^[a-f0-9]{64}$/);
    expect(error.pendingFiles.map(move => move.from)).toEqual([sources[1], sources[2]]);

    // No fallback to copy-and-delete: the failed and the untouched sources are intact.
    expect(fs.existsSync(sources[0])).toBe(false);
    expect(fs.readFileSync(sources[1], "utf8")).toBe("two");
    expect(fs.readFileSync(sources[2], "utf8")).toBe("three");
    expect(listing(error.quarantineDir)).toEqual([QUARANTINE_MANIFEST_FILENAME, "a/one.pak"]);

    const manifest = manifestOf(manifestPath);
    expect(manifest).toMatchObject({ sessionId: "f-1", policy: "quarantine_all_conflicting", modsDir: mods, quarantineDir: error.quarantineDir, gameFamily: "steam-ue", status: "failed", completedMoves: 1 });
    expect(manifest.movedFiles).toHaveLength(3);
    expect(manifest.failure).toMatch(/two\.pak.*EBUSY/);

    // A caller can journal what the error reports, and the on-disk journal recovers the same thing.
    expect(await restoreQuarantineJournal(mods, error.quarantineDir, error.movedFiles)).toBe(1);
    expect(fs.readFileSync(sources[0], "utf8")).toBe("one");
    fs.unlinkSync(sources[0]);
    expect(await rollbackQuarantineSession("f-1", { modsDir: mods })).toMatchObject({ restoredCount: 1, restoredFiles: [{ from: error.movedFiles[0].to, to: sources[0] }] });
    expect(fs.readFileSync(sources[0], "utf8")).toBe("one");
  });

  it("recovers an interrupted run whose journal still says planned", async () => {
    const sources = [write("a/one.pak", "one"), write("b/two.pak", "two")];
    const result = await quarantineEntries(sources.map(request), options("p-1"));
    // Simulate a process that died after the first move: the second entry is back in place and the journal was never finalised.
    fs.renameSync(result.movedFiles[1].to, sources[1]);
    const manifest = manifestOf(result.manifestPath!);
    fs.writeFileSync(result.manifestPath!, JSON.stringify({ ...manifest, status: "planned", completedMoves: 0, completedAt: undefined }));

    expect((await rollbackQuarantineSession("p-1", { quarantineDir: result.quarantineDir })).restoredCount).toBe(2);
    expect(fs.readFileSync(sources[0], "utf8")).toBe("one");
    expect(fs.readFileSync(sources[1], "utf8")).toBe("two");
  });

  it("falls back to copy, verify and remove only for a cross-device move", async () => {
    const file = write("11111/Mod.pak", crypto.randomBytes(4096));
    const original = fs.readFileSync(file);
    write("plugin/manifest.json", "{}");
    write("plugin/lib/Plugin.dll", "MZ");
    const plugin = path.join(mods, "plugin");
    vi.spyOn(fs.promises, "rename").mockRejectedValue(Object.assign(new Error("EXDEV: cross-device link not permitted"), { code: "EXDEV" }));

    const result = await quarantineEntries([request(file), request(plugin)], options("x-1"));
    vi.restoreAllMocks();

    expect(fs.existsSync(file)).toBe(false);
    expect(fs.existsSync(plugin)).toBe(false);
    expect(fs.readFileSync(result.movedFiles[0].to).equals(original)).toBe(true);
    expect(listing(result.movedFiles[1].to)).toEqual(["lib/Plugin.dll", "manifest.json"]);
    expect(manifestOf(result.manifestPath!).status).toBe("complete");
    expect(await restoreQuarantineJournal(mods, result.quarantineDir, result.movedFiles)).toBe(2);
    expect(fs.readFileSync(file).equals(original)).toBe(true);
    expect(listing(plugin)).toEqual(["lib/Plugin.dll", "manifest.json"]);
  });

  it("round-trips bytes exactly and returns each source path as the caller wrote it", async () => {
    const binary = crypto.randomBytes(256 * 1024);
    const empty = Buffer.alloc(0);
    const file = write("Workshop/11111/Big.pak", binary);
    write("Plugins/Author-Cool/Cool.dll", binary.subarray(0, 4097));
    write("Plugins/Author-Cool/empty.cfg", empty);
    const plugin = path.join(mods, "Plugins", "Author-Cool");
    // Deliberately not normalised: callers compare the returned path with the one they passed in.
    const spelledByCaller = `${mods}${path.sep}Workshop${path.sep}11111${path.sep}..${path.sep}11111${path.sep}Big.pak`;

    const result = await quarantineEntries([request(spelledByCaller), request(plugin)], options("r-1", { gameFamily: "bepinex" }));

    expect(result.movedFiles[0].from).toBe(spelledByCaller);
    expect(result.movedFiles[0].to).toBe(path.join(result.quarantineDir, "Workshop", "11111", "Big.pak"));
    expect(result.movedFiles[0].sha256).toBe(crypto.createHash("sha256").update(binary).digest("hex"));
    const manifest = manifestOf(result.manifestPath!);
    expect(Object.keys(manifest).slice(0, 6)).toEqual(["sessionId", "policy", "modsDir", "quarantineDir", "createdAt", "movedFiles"]);
    expect(manifest.movedFiles[0]).toEqual({ from: file, to: result.movedFiles[0].to, reason: "conflict: Big.pak", sha256: result.movedFiles[0].sha256 });
    expect(fs.existsSync(file)).toBe(false);

    expect(await rollbackQuarantineSession("r-1", { quarantineDir: path.join(mods, "CONFLICTS"), modsDir: mods })).toMatchObject({ sessionId: "r-1", restoredCount: 2 });
    expect(fs.readFileSync(file).equals(binary)).toBe(true);
    expect(fs.readFileSync(path.join(plugin, "Cool.dll")).equals(binary.subarray(0, 4097))).toBe(true);
    expect(fs.readFileSync(path.join(plugin, "empty.cfg")).equals(empty)).toBe(true);
    // Restore copies; the quarantined evidence stays for a verified retry.
    expect(fs.readFileSync(result.movedFiles[0].to).equals(binary)).toBe(true);
    await expect(rollbackQuarantineSession("r-1", { modsDir: path.join(root, "other-mods") })).rejects.toThrow(/No matching quarantine move journal/);
    await expect(rollbackQuarantineSession("r-1")).rejects.toThrow(/needs the quarantine directory or the mods directory/);
  });
});
