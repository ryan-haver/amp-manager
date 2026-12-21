import { afterEach, beforeAll, expect, it, vi } from "vitest";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { DeltaSyncEngine, type AmpFileManagerClientLike } from "@amp-manager/sync-engine";

vi.mock("../../../scripts/lib/amp-lab-world.mjs", () => ({
  runWorld: vi.fn(), verifyStoppedWorld: async () => 25571,
}));
const { clients } = vi.hoisted(() => ({ clients: [] as AmpFileManagerClientLike[] }));
// Capture the scoped adapters while keeping all transfer, archive, restore
// and verification work in the real sync engine.
vi.mock("@amp-manager/sync-engine", async original => {
  const sdk = await original<typeof import("@amp-manager/sync-engine")>();
  return { ...sdk, AmpFileManagerTransport: class extends sdk.AmpFileManagerTransport {
    constructor(opts: { client: AmpFileManagerClientLike }) {
      super(opts);
      clients.push(opts.client);
    }
  } };
});
const script = "../../../scripts/lib/amp-lab-save.mjs";
const { measureSave, worldPlan, workingSaveDigest, captureWorld, stageWorld, verifyRetainedWorld, playRestoredWorld,
  checkSavedArchive, hasFolder, idleRoot, deploymentKey } = await import(script);
const tree = new Map<string, Buffer | null>([
  ["level.dat", Buffer.from("level")], ["data", null], ["data/scoreboard.dat", Buffer.from("score")],
  ["region", null], ["region/r.0.0.mca", Buffer.alloc(262151, 42)], ["region/empty", null],
]);
const item = { slot: "A" };
let snapshot: Record<string, any>, worldLayout: Record<string, any>;
const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const file = (Name: string, Size = 1) => ({ Name, isDirectory: false, Size });
const dir = (Name: string) => ({ Name, isDirectory: true });
afterEach(() => { vi.restoreAllMocks(); clients.length = 0; });

function fixture(fault = "", exercise = "playback", key = "nested") {
  const source = { sourceSHA256: sha(key), snapshot, worldPlan: worldLayout, deploymentRun: undefined as number | undefined };
  const result: Record<string, any> = { portChecks: [], exercise };
  const prefix = exercise === "sleepcycle" ? "c-" : exercise === "deployrunning" ? "r-" : "";
  const suffix = snapshot?.digest.slice(0, 16);
  const stage = "mm-" + prefix + "stage-" + suffix, held = "mm-" + prefix + "held-" + suffix;
  const played = "mm-" + prefix + "played-" + suffix;
  const folders = new Map([["world", new Map(tree)]]);
  const original = folders.get("world");
  const moves: string[][] = [];
  const events: string[] = [];
  const note = (event: string) => {
    events.push(event);
    if (fault === event) throw new Error("journal full");
    if (fault === "raced" && event === "holding-entry-world") folders.set(held, new Map());
  };
  const split = (name: string) => {
    const [folder, ...parts] = name.split("/");
    return { content: folders.get(folder)!, relative: parts.join("/") };
  };
  const listing = (Dir: string) => {
    if (!Dir) return [...folders.keys()].map(dir);
    const { content, relative } = split(Dir);
    const prefix = relative ? relative + "/" : "";
    return [...content].filter(([name]) => name.startsWith(prefix) && !name.slice(prefix.length).includes("/"))
      .map(([name, bytes]) => bytes ? file(name.slice(prefix.length), bytes.length) : dir(name.slice(prefix.length)));
  };
  const manager = {
    listDirectory: async (name: string) => {
      const entries = listing(name).map(row => ({
        Filename: row.Name, IsDirectory: row.isDirectory, SizeBytes: "Size" in row ? Number(row.Size) : 0,
        IsSymlink: fault === "linked",
      }));
      if (fault === "duplicate" && name === "world") entries.push(entries[0]);
      if (fault === "resized" && name === "world") entries[0].SizeBytes++;
      if (fault === "missing-dir" && name === "world") entries[0].IsDirectory = true;
      return fault === "missing-file" ? entries.filter(row => row.Filename !== "level.dat") : entries;
    },
    readFileChunk: async (name: string, offset: number, length: number) => {
      const { content, relative } = split(name);
      const bytes = content.get(relative)!.subarray(offset, offset + length);
      return { base64Data: bytes.toString("base64"), bytesRead: bytes.length };
    },
    createDirectory: vi.fn(async (name: string) => {
      const { content, relative } = split(name);
      if (content.has(relative)) throw new Error("duplicate directory");
      content.set(relative, null);
    }),
    writeFileChunk: vi.fn(async (name: string, data: string, offset: number) => {
      const { content, relative } = split(name);
      const current = content.get(relative) ?? Buffer.alloc(0);
      expect(offset).toBe(current.length);
      content.set(relative, Buffer.concat([current, Buffer.from(data, "base64")]));
    }),
  };
  const local = async (op: string, args: Record<string, string> = {}, verify?: () => Promise<void>) => {
    switch (op) {
      case "Core/GetTasks": return fault === "tasks" ? [{}] : [];
      case "Core/GetUserList": return fault === "player" ? { one: {} } : {};
      case "FileManagerPlugin/GetDirectoryListing": return listing(args.Dir);
      case "FileManagerPlugin/CreateDirectory":
        folders.set(args.NewPath, fault === "occupied" ? new Map(tree) : new Map());
        if (fault === "retarget") source.deploymentRun = 2;
        return verify!();
      case "FileManagerPlugin/RenameDirectory": {
        const from = args.oldDirectory, to = args.NewDirectoryName;
        moves.push([from, to]);
        if (fault === "refused" && to === played) throw new Error("move refused");
        if (fault !== "unchanged") {
          expect(folders.has(to)).toBe(false);
          folders.set(to, folders.get(from)!);
          folders.delete(from);
        }
        if (fault === "lost-" + moves.length) throw new Error("lost reply");
        await verify!();
        return;
      }
      default: throw new Error("unknown operation");
    }
  };
  const options = {
    item, source, exercise, manager, local, result, note, stopped: vi.fn(),
    checkedFile: (_op: string, action: () => Promise<unknown>) => action(),
    gameEndpoint: (port: number) => {
      result.portChecks.push(fault === "open");
      return { host: "127.0.0.1", port };
    },
  };
  return { options, original, folders, moves, events, stage, played, held };
}

beforeAll(async () => {
  const { options } = fixture();
  options.source.worldPlan = worldLayout = await measureSave(options.local);
  await captureWorld(options);
  snapshot = options.result.snapshot;
  expect(options.result).toMatchObject({ extractedSave: true, downloadVerified: true });
});

it("captures a nested save with empty directories and verifies the real multi-chunk staged copy", async () => {
  const { folders, options, stage, original } = fixture();
  expect(worldLayout).toMatchObject({ files: 3, directories: 3, scoreboard: true, regionFiles: 1 });
  expect(await checkSavedArchive(options)).toBe(await workingSaveDigest(options));
  await stageWorld(options);
  expect(options.result).toMatchObject({ entryVerified: true, originalWorldIntact: true, uploadVerified: true });
  expect(options.manager.createDirectory).toHaveBeenCalledTimes(3);
  expect(options.manager.writeFileChunk).toHaveBeenCalledTimes(4);
  expect(folders.get(stage)).toEqual(tree);
  expect(folders.get("world")).toBe(original);
  const staged = clients.at(-1)!;
  await expect(staged.createDirectory!(stage + "/region")).rejects.toThrow("unexpected-upload-target");
  await expect(staged.writeFileChunk(stage + "/level.dat", "AA==", 0, undefined, true)).rejects.toThrow("unexpected-upload-target");
  await expect(staged.listDirectory(stage + "/unlisted")).rejects.toThrow("unexpected-world-entry");
  await expect(staged.readFileChunk("world/level.dat", 0, 1)).rejects.toThrow("unexpected-world-entry");
  for (const [offset, length] of [[0, 1], [0.5, 1], [0, 0.5], [-1, 1], [0, 0], [0, 9]]) {
    const name = offset === 0 && length === 1 ? stage : stage + "/level.dat";
    await expect(staged.readFileChunk(name, offset, length)).rejects.toThrow("unexpected-world-entry");
  }
});

it("bounds metadata and rejects prefilled data, unverified worlds, links and deep or wide trees", async () => {
  await expect(measureSave(vi.fn(), "world", [["level.dat", 1]])).rejects.toThrow("unexpected-world-entry");
  await expect(measureSave(() => [])).rejects.toThrow("unverified-save-layout");
  await expect(measureSave(() => [dir("nested")])).rejects.toThrow("world-depth-limit");
  await expect(measureSave((_op: string, { Dir }: any) => Dir === "world"
    ? Array.from({ length: 161 }, (_, i) => dir("d" + i)) : [])).rejects.toThrow("world-directory-limit");
  await expect(measureSave(() => [{ ...file("level.dat"), linkTarget: "unrelated" }])).rejects.toThrow("unexpected-world-entry");
  expect(() => hasFolder([{ ...dir("world"), isSymbolicLink: true }], "world")).toThrow("unexpected-world-entry");
  expect(() => deploymentKey(snapshot, 1)).toThrow("invalid-deployment-run");
  await expect(idleRoot(fixture("player").options)).rejects.toThrow("game-not-idle");
});

it("records only bounded local backup settings and requires an idle manager after planning", async () => {
  const { options } = fixture();
  const local = async (op: string, args: Record<string, string>) => {
    if (op === "LocalFileBackupPlugin/GetBackups") return [{
      Title: "AMP Manager 0123456789abcdef", Description: "Disposable manager fixture verification",
      StoredLocally: true, StoredRemotely: false, Sticky: false, CompressedSizeBytes: 4, TotalSizeBytes: 10,
    }];
    if (op === "Core/GetSettingsSpec") return { backup: [
      ["Retention", true], ["MaxFiles", "25"], ["MaxSize", "unbounded"], ["Frequency", "10"], ["SecretLimit", "100"],
    ].map(([key, CurrentValue]) => ({ Node: "BackupPlugin.Settings." + key, CurrentValue })) };
    return options.local(op, args);
  };
  await worldPlan({ ...options, local });
  expect(options.result.backupPlan).toEqual({ priorFixture: true, count: 1,
    limits: { "BackupPlugin.Settings.Retention": true, "BackupPlugin.Settings.MaxFiles": 25 } });
  await expect(worldPlan({ ...options, local: (op: string, args: any) => op === "Core/GetTasks" ? [{}] : local(op, args) }))
    .rejects.toThrow("game-not-idle");
});

it.each([
  ["duplicate", "unexpected-world-entry"], ["linked", "unexpected-world-entry"],
  ["resized", "save-content-changed"], ["missing-file", "save-content-changed"], ["missing-dir", "save-content-changed"],
])("checks normalized listings again on readback (%s)", async (fault, reason) => {
  await expect(workingSaveDigest(fixture(fault).options)).rejects.toThrow(reason);
});

it.each([
  ["tasks", "game-not-idle"], ["missing-file", "save-content-changed"], ["extraction", "save-extraction-mismatch"],
  ["special", "save-extraction-mismatch"], ["changed", "save-content-changed"], ["moved", "save-staging-directory-changed"],
])("rejects incomplete local capture or restoration (%s)", async (fault, expected) => {
  const { options } = fixture(fault, "snapshot", "capture-" + fault);
  if (fault === "changed") options.source.worldPlan = { ...worldLayout, bytes: 0 };
  if (fault === "extraction") vi.spyOn(DeltaSyncEngine.prototype, "scanLocalDirectory").mockResolvedValueOnce(new Map());
  if (fault === "special") {
    const original = DeltaSyncEngine.prototype.scanLocalDirectory;
    vi.spyOn(DeltaSyncEngine.prototype, "scanLocalDirectory").mockImplementationOnce(async function (this: DeltaSyncEngine, ...args) {
      const files = await original.apply(this, args);
      vi.spyOn(fs, "readdir").mockResolvedValueOnce([{ isSymbolicLink: () => false, isFile: () => false,
        isDirectory: () => false }] as never);
      return files;
    });
  }
  if (fault === "moved") {
    // Keep the intentionally retained directory inside the disposable test root.
    const owned = process.env.AMP_STATE_DIR!;
    vi.spyOn(os, "tmpdir").mockReturnValue(owned);
    options.stopped.mockImplementationOnce(() => {
      vi.spyOn(fs, "lstat").mockResolvedValueOnce({ isDirectory: () => false } as never);
      throw new Error("interrupted capture");
    });
  }
  await expect(captureWorld(options)).rejects.toThrow(expected);
  expect(options.result.downloadVerified).toBeUndefined();
  if (fault === "moved") expect((await fs.readdir(path.resolve(process.env.AMP_STATE_DIR!)))
    .some(name => name.startsWith("amp-lab-save-"))).toBe(true);
});

it("requires a clean root and a confirmed idle endpoint before reading back a retained save", async () => {
  const trial = fixture();
  trial.folders.set(trial.stage, new Map());
  await expect(verifyRetainedWorld(trial.options)).rejects.toThrow("unexpected-staged-world");
  await expect(verifyRetainedWorld(fixture("open").options)).rejects.toThrow("unconfirmed-idle-endpoint");
});

it.each([["retarget", "unexpected-upload-target"], ["occupied", "save-stage-not-empty"]])(
  "refuses an altered stage before uploading (%s)", async (fault, error) => {
    const { options } = fixture(fault);
    await expect(stageWorld(options)).rejects.toThrow(error);
    expect(options.manager.writeFileChunk).not.toHaveBeenCalled();
  },
);

it.each(["lost-1", "lost-2", "lost-3", "lost-4", "retaining-played-world", "returning-entry-world", "entry-world-restored"])(
  "recovers a verified original after %s without replaying any move", async fault => {
    const { options, original, folders, stage, played, held, moves } = fixture(fault);
    const copy = new Map(tree);
    folders.set(stage, copy);
    await expect(playRestoredWorld(options, async () => { options.result.gameStopped = true; }))
      .rejects.toThrow(fault.startsWith("lost") ? "lost reply" : "journal full");
    expect(moves).toEqual(fault === "lost-1" ? [["world", held], [held, "world"]] :
      [["world", held], [stage, "world"], ["world", played], [held, "world"]]);
    expect(folders.get("world")).toBe(original);
    expect(folders.has(held)).toBe(false);
    expect(folders.get(fault === "lost-1" ? stage : played)).toBe(copy);
    expect(options.result.originalWorldIntact).toBe(true);
  },
);

it.each([
  ["absent", "expected-save-missing"], ["raced", "save-name-conflict"], ["unchanged", "save-transition-unconfirmed"],
  ["deployrunning", "deployment-copy-unconfirmed"], ["sleepcycle", "sleep-port-unverified"],
  ["collision", "save-name-conflict"], ["lost-held", "unconfirmed-entry-world"], ["refused", "move refused"],
  ["unconfirmed", "unconfirmed-entry-world"],
])("will not declare uncertain world state restored (%s)", async (fault, reason) => {
  const trial = fixture(fault, fault);
  const { options, folders, stage, played, held } = trial;
  if (fault !== "absent") folders.set(stage, new Map(tree));
  const run = async () => {
    if (fault === "deployrunning") options.result.deployment = {};
    if (fault === "sleepcycle") options.result.manualSleep = { owned: true, closed: false };
    if (fault === "collision") folders.set(played, new Map());
    if (fault === "lost-held") folders.delete(held);
    if (fault !== "unconfirmed") options.result.gameStopped = true;
  };
  await expect(playRestoredWorld(options, run)).rejects.toThrow(reason);
  if (["sleepcycle", "collision", "refused"].includes(fault)) {
    expect(folders.get(held)).toBe(trial.original);
    expect(options.result.originalWorldIntact).toBeUndefined();
  }
  if (["deployrunning", "unconfirmed"].includes(fault)) expect(folders.get("world")).toBe(trial.original);
});
