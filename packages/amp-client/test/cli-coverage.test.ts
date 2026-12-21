import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { spec } from "./native-fixtures.js";
import { checkRecordedSelection } from "./lab-recorded-fixtures.js";
import { checkBatchInputs } from "./lab-report-input-fixtures.js";
import { runCoverageSource } from "./cli-terminal.js";

const reviewModule = "../../../scripts/lib/amp-lab-review.mjs";
const contracts = "../../../scripts/lib/amp-contracts.mjs";
const doc = new URL("../../../docs/AMP_API_COVERAGE.md", import.meta.url);
let root: string;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "amp-review-cli-"));
  vi.stubEnv("AMP_STATE_DIR", root);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.doUnmock(reviewModule);
  vi.doUnmock(contracts);
  vi.resetModules();
  vi.unstubAllEnvs();
  fs.rmSync(root, { recursive: true, force: true });
});

const run = (...args: string[]) => runCoverageSource(args);
const repeat = (flag: string, count: number) => Array.from({ length: count }, () => [flag, "fixture"]).flat();
const rechecks = ["--verify-pair", "pair", ...repeat("--verify-recheck", 2)];
const games = [...rechecks, ...repeat("--verify-game", 12)];

it("rejects incomplete stage combinations before opening a report", async () => {
  for (const key of ["access", "controls", "intervals", "tasks", "events", "folders", "audit", "history", "player", "immediate", "score", "integrity", "sleep", "exits", "labels", "files", "settings", "sync", "running", "deployments"]) {
    await expect(run("--verify-" + key)).rejects.toThrow("--verify-lab");
  }
  for (const args of [
    ["--json", "--json"], ["--checkpoint", "Old1"], ["--schedule-checkpoint", "Old1"], ["--history-checkpoint", "Old1"], ["--deployment-run", "2"],
    ["--verify-lab", "Test", "--spec", "fixture"], ["--resume-from", "fixture"],
    ...["maintenance", "world", "storage", "resources", "game", "recheck"].map(key => ["--verify-" + key, "fixture"]),
    [...games, "--verify-maintenance", "one"], [...games, "--verify-world", "one"], [...games, "--verify-resources", "one"],
    [...rechecks, ...repeat("--verify-game", 19)], [...rechecks, "--verify-game", "one"],
    [...rechecks, "--verify-storage", "one"], [...rechecks, "--verify-recheck", "extra"],
    ["--verify-pair", "a", "--review-report", "b"], ["--verify-pair", "a", "--spec", "b"],
    ["--verify-pair", "a", "--write-docs"], ["--verify-pair", "a", "--check-docs"],
    ["--review-batch", "Xyz1", "--spec", "x"], ["--review-batch", "Xyz1", "--verify-pair", "x"],
    ["--review-batch", "Xyz1", "--verify-lab", "Xyz1"], ["--review-batch", "Xyz1", "--review-batch", "Xyz2"],
    repeat("--review-report", 129), ["--review-report", "a", "--spec", "b"],
    ["--review-report", "a", "--write-docs"], ["--review-report", "a", "--check-docs"],
    ["--check-docs", "--write-docs"], ["--check-docs", "--json"], ["--check-docs", "--spec", "fixture"],
    ...["controller", "minecraft"].flatMap(scope => [["--check-docs"], ["--write-docs"], ["--spec", "fixture"]]
      .map(other => ["--require-live-" + scope, ...other])),
  ]) await expect(run(...args)).rejects.toThrow(/--|option|report|stage|check|verification|review|pinned|documentation flag/i);
});

it("selects a named controller batch without previews, duplicates or adjacent batches", async () => {
  await checkBatchInputs(root);
});

it("pins selected inputs, detects drift and keeps a saved review independent of later reports", async () => {
  await checkRecordedSelection(root);
});

it("separates controller sources and refuses to save a review with a missing method", async () => {
  const { controller28, liveController } = JSON.parse((await run("--json")).out);
  const total = controller28.declared;
  const done = (operation: string) => ({ scope: "controller", operation, ok: true });
  const report = (more: string[]) => JSON.stringify({
    mode: "execute",
    catalogs: { controller: { ...controller28, visible: total, version: liveController.version,
      controller28: { visible: total, matched: total, total } } },
    authentication: { scope: "controller", signedIn: true, logout: "confirmed" },
    checks: ["Core/Login", "Core/GetModuleInfo", "Core/GetAPISpec", ...more, "Core/Logout"].map(done),
  });
  const dir = path.join(root, "lab-reports"), original = report([]), extra = path.join(dir, "extra.json");
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, "DEMO.execute.json"), original);
  fs.writeFileSync(extra, report(["Core/GetStatus"]));
  vi.doMock(reviewModule, () => ({
    reviewLabBatch: async (_batch: string, _point: string,
      options: { onJournal: (step: string, journal: string, saved: string) => void }) => {
      options.onJournal("execute", "private-journal", original);
      return {
        labReview: { reports: 1, journals: 1, archives: [] },
        managerReview: { succeededOnBoth: 0, matchesRecordedSuccesses: false, matchesSelectedStages: false,
          newSuccesses: [], missingSuccesses: [], laterConfirmed: [] },
      };
    },
  }));
  const save = (...args: string[]) => run("--save-review", "Local1", "--verify-lab", "Demo", ...args);
  const incomplete = await save();
  expect(incomplete.code).toBe(1);
  expect(incomplete.out).toContain("Private review incomplete");
  expect(incomplete.out).not.toContain("Additional methods");
  const combined = await save("--review-report", extra);
  expect(combined.out).toContain("Additional methods Core/GetStatus");
  expect(combined.out).not.toContain("private-journal");
  expect(combined.out).not.toContain(root);
  const result = await save("--review-report", extra, "--json");
  expect(result.code).toBe(1);
  expect(JSON.parse(result.out).recordedReview).toEqual({ batchReports: 1, additionalReports: 1,
    batchSucceeded: 4, additionalSuccesses: ["Core/GetStatus"], status: "incomplete" });
  expect(fs.existsSync(path.join(root, "lab-reviews"))).toBe(false);
});

it("bounds both API exports and individual reports without printing private file contents", async () => {
  const file = path.join(root, "test-input.json");
  for (const item of [root, file]) {
    await expect(run("--spec", item)).rejects.toThrow("32 MiB");
    await expect(run("--review-report", item)).rejects.toThrow("2 MiB");
  }
  fs.writeFileSync(file, "private-fixture");
  await expect(run("--review-report", file)).rejects.toThrow("regular local JSON");
  fs.writeFileSync(file, "[]");
  await expect(run("--spec", file)).rejects.toThrow("32 MiB");
  const stat = fs.statSync, lstat = fs.lstatSync;
  const large = Object.assign(stat(file), { size: 32 * 1024 * 1024 + 1 });
  vi.spyOn(fs, "statSync").mockImplementation(((name: fs.PathLike) => name === file ? large : stat(name)) as typeof fs.statSync);
  vi.spyOn(fs, "lstatSync").mockImplementation(((name: fs.PathLike) => name === file ? large : lstat(name)) as typeof fs.lstatSync);
  await expect(run("--spec", file)).rejects.toThrow("32 MiB");
  await expect(run("--review-report", file)).rejects.toThrow("2 MiB");
});

it("reports drift from raw or wrapped snapshots without confusing new names with signature changes", async () => {
  const file = path.join(root, "saved.json");
  for (const snapshot of [spec, { result: spec }, { Result: spec }]) {
    fs.writeFileSync(file, "\uFEFF" + JSON.stringify(snapshot));
    const result = await run("--spec", file, "--json");
    expect(result.code).toBe(0);
    expect(JSON.parse(result.out)).toMatchObject({ declared: 179, matched: 179, missing: [], changed: [] });
  }
  const changed = structuredClone(spec);
  changed.Core.GetStatus.ReturnTypeName = "String";
  changed.Core.Unrecognized = { ReturnTypeName: "Void", Parameters: [] };
  fs.writeFileSync(file, JSON.stringify(changed));
  const result = await run("--spec", file);
  expect(result.code).toBe(1);
  expect(result.out).not.toContain("Recorded live successes for");
  expect(result.out).toContain("Missing (1) Core/Unrecognized");
  expect(result.out).toContain("Changed signature (1) Core/GetStatus");
});

it("keeps successful default reads separate from the full live coverage totals", async () => {
  const result = await run();
  expect(result.code).toBe(0);
  expect(result.out).toContain("Recorded live successes for the controller include default reads 12/12, restricted reads 19/46, writes 7/108, client-only operations 4/40. 164 methods still need verification.");
  expect(result.out).toContain("Recorded live successes for each Minecraft manager include default reads 6/6, restricted reads 33/41, writes 42/80, client-only operations 8/33. 71 methods still need verification.");
});

it("requires operational evidence independently on each release", async () => {
  for (const flag of ["--require-live-minecraft", "--require-live-controller", "--require-live-docker"]) {
    const result = await run(flag, "--json");
    expect(result.code).toBe(1);
    const data = JSON.parse(result.out);
    expect(data.controller28).toMatchObject({ matched: 206 });
    expect(data.minecraft28).toMatchObject({ matched: 160 });
    expect(data.liveController.outstanding).toBeGreaterThan(0);
    expect(data.liveDocker).toMatchObject({ scope: "docker-controller", version: "2.8.0.10",
      declared: 206, succeeded: 126, outstanding: 80, verifiedRuns: 2 });
    expect(data.liveDocker.successful).toContain("Core/RestartAMP");
    expect(data.liveController.successful).not.toContain("Core/RestartAMP");
    expect(data.liveDocker.unconfirmed).toEqual([{ method: "FileManagerPlugin/AppendFileChunk", reason: "append-unchanged" }]);
    expect(data.liveDocker.remainingByRequirement.flatMap((group: any) => group.methods).sort())
      .toEqual([...data.liveDocker.unverified, ...data.liveDocker.declined].sort());
    expect(data.liveMinecraft.outstanding).toBeGreaterThan(0);
  }
});

it("compares generated documentation and reports an absent or changed reference without editing the checkout", async () => {
  const published = fs.readFileSync(doc, "utf8").replaceAll("\r\n", "\n");
  const copies = path.join(root, "generated.md");
  const write = fs.writeFileSync;
  const same = (name: unknown) => name instanceof URL && fileURLToPath(name) === fileURLToPath(doc);
  vi.spyOn(fs, "writeFileSync").mockImplementation((file, body, options) => {
    if (!same(file)) throw new Error("Unexpected generation target");
    write(copies, body, options);
  });
  expect((await run("--write-docs")).code).toBe(0);
  expect(fs.readFileSync(copies, "utf8")).toBe(published);
  vi.restoreAllMocks();
  expect((await run("--check-docs")).code).toBe(0);
  const exists = fs.existsSync;
  vi.spyOn(fs, "existsSync").mockImplementation(file => same(file) ? false : exists(file));
  await expect(run("--check-docs")).rejects.toThrow("reference is stale");
  vi.restoreAllMocks();
  const read = fs.readFileSync;
  vi.spyOn(fs, "readFileSync").mockImplementation(((file: fs.PathOrFileDescriptor, options?: BufferEncoding) =>
    same(file) ? "old" : read(file, options)) as typeof fs.readFileSync);
  await expect(run("--check-docs")).rejects.toThrow("reference is stale");
  expect(read(doc, "utf8").replaceAll("\r\n", "\n")).toBe(published);
});

it("summarizes missing, skipped, rejected and unconfirmed observations without publishing private fields", async () => {
  const { controller28, liveController } = JSON.parse((await run("--json")).out);
  const file = path.join(root, "observations.json");
  const total = controller28.declared;
  const catalog = { ...controller28, visible: total, version: liveController.version,
    controller28: { visible: total, matched: total, total } };
  const passed = (operation: string) => ({ scope: "controller", operation, ok: true });
  const checks = [
    ...["Core/Login", "Core/GetModuleInfo", "Core/GetAPISpec"].map(passed),
    { scope: "controller", operation: "Core/GetStatus", skipped: true },
    { scope: "controller", operation: "ADSModule/CreateInstance", ok: false, failure: "private-diagnostic" },
    passed("ADSModule/StartInstance"), passed("Core/Logout"),
  ];
  const evidence = {
    mode: "execute", catalogs: { controller: catalog }, checks,
    authentication: { scope: "controller", signedIn: true, logout: "confirmed" },
  };
  fs.writeFileSync(file, JSON.stringify(evidence));
  const result = await run("--review-report", file);
  expect(result.code).toBe(1);
  expect(result.out).toContain("Reviewed 1 reports with 4 distinct successful controller methods");
  expect(result.out).toContain("skipped Core/GetStatus");
  expect(result.out).toContain("failed ADSModule/CreateInstance");
  expect(result.out).toContain("unconfirmed ADSModule/StartInstance");
  expect(result.out).toContain("missingSuccesses");
  expect(result.out).not.toContain("private-diagnostic");
  const dir = path.join(root, "lab-reports");
  fs.mkdirSync(dir);
  const named = path.join(dir, "DEMO.execute.json");
  fs.writeFileSync(named, JSON.stringify(evidence));
  fs.writeFileSync(path.join(dir, "DEMO.preview.json"), "private-diagnostic");
  const compare = async (...extra: string[]) => run("--json", "--review-batch", "Demo", ...extra);
  const one = await compare();
  expect(JSON.parse(one.out).reportReview).toMatchObject({ reports: 1, succeeded: 4 });
  const both = await compare("--review-report", file);
  expect(JSON.parse(both.out).reportReview).toMatchObject({ reports: 2, succeeded: 4 });
  expect(both.out).not.toContain("private-diagnostic");
  expect(both.out).not.toContain(root);
  await expect(compare("--review-report", named)).rejects.toThrow("distinct reports");
  checks.splice(-1, 0, passed("Core/CurrentSessionHasPermission"));
  fs.writeFileSync(file, JSON.stringify(evidence));
  const unbound = JSON.parse((await compare("--review-report", file)).out).reportReview;
  expect(unbound.unconfirmed).toContain("Core/CurrentSessionHasPermission");
  expect(unbound.successful).not.toContain("Core/CurrentSessionHasPermission");
  checks.splice(-1, 0, passed("Missing/Unverified"));
  fs.writeFileSync(file, JSON.stringify(evidence));
  await expect(run("--review-report", file)).rejects.toThrow("matching controller report");
});

it("rejects a pinned release whose declared count no longer matches the generated client", async () => {
  vi.doMock(contracts, async load => {
    const original = await load<{ compareAmpContracts: (...args: unknown[]) => { declared: number } }>();
    return { ...original, compareAmpContracts: (...args: unknown[]) => {
      const result = original.compareAmpContracts(...args);
      if (result.declared === 206) result.declared--;
      return result;
    } };
  });
  expect((await run("--json")).code).toBe(1);
});

it("prints only verified stages and keeps a full-batch mismatch visible", async () => {
  for (const full of [false, true]) {
    const verified = Object.fromEntries([
      "game", "maintenance", "recovery", "resources", "backupPins", "intervals", "tasks", "events", "folders", "audit", "history", "player", "immediate", "score", "integrity", "sleep", "exits", "files", "settings", "sync", "transfers", "storage",
    ].map(key => [key + "Verified", full]));
    const managerReview = {
      succeededOnBoth: 10, ...verified, matchesSelectedStages: true, matchesRecordedSuccesses: full,
      laterConfirmed: [{ scope: "A", operation: "LocalFileBackupPlugin/CreateBackup" }],
      missingSuccesses: full ? [] : ["Core/GetStatus"], newSuccesses: [],
    };
    const stage = { histories: 2, archives: 6 };
    const labReview = {
      reports: 4, archives: [{ slot: "A", files: 2, directories: 1, bytes: 100 }],
      ...(full ? { access: 2, labels: 2, deployments: stage, runningDeployments: stage,
        controls: { restarts: 2, suspensions: 2, viewChanges: 1, recoveredViews: 1, repeatedPreflights: 0 } } : {}),
    };
    vi.doMock(reviewModule, () => ({
      reviewLabBatch: async () => ({ pairReview: {}, managerReview, labReview }),
    }));
    const result = await run("--verify-lab", "Trial1");
    expect(result.code).toBe(full ? 0 : 1);
    expect(result.out).toContain("Archive A verified 2 files");
    expect(result.out).toContain("Both managers passed creation");
    if (full) {
      expect(result.out).toContain("2 deployment and rollback drills, 6 console score checks");
      expect(result.out).toContain("2 running-game drills, 10 console score checks");
      expect(result.out).toContain("confirmed by subsequent inventory");
      expect(result.out).toContain("temporary display labels");
      expect(result.out).toContain("confirmed access to both stopped lab managers");
      expect(result.out).toContain("removed empty intervals");
      expect(result.out).toContain("deleted two waits");
      expect(result.out).toContain("removed empty player events");
      expect(result.out).toContain("uploaded a folder marker");
      expect(result.out).toContain("two empty audit pages");
      expect(result.out).toContain("two synthetic player history lookups");
      expect(result.out).toContain("two generated game player IDs");
      expect(result.out).toContain("ran an empty interval once");
      expect(result.out).toContain("saved score from a scheduled read");
    } else {
      expect(result.out).toContain("missingSuccesses Core/GetStatus");
      expect(result.out).not.toContain("Both games passed");
    }
    vi.doUnmock(reviewModule);
  }
});
