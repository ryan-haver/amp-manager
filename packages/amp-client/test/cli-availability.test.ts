import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { runCli } from "./cli-terminal.js";
import { controllerSpec, minecraftSpec } from "./native-fixtures.js";

const signIn = "../../../scripts/lib/amp-sign-in.mjs";
const labModule = "../../../scripts/lib/amp-lab.mjs";
const recheck = "../../../scripts/lib/amp-lab-recheck.mjs";
const review = "../../../scripts/lib/amp-lab-review.mjs";
const network = vi.fn(async () => { throw new Error("unexpected network access"); });
const mockId = "eeea2c69-e72a-4431-8367-85299308108f";
let root: string;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "amp-command-fixture-"));
  vi.stubEnv("AMP_TEST_SCRIPT_COVERAGE", "1");
  vi.stubGlobal("fetch", network);
});
afterEach(() => {
  for (const name of [signIn, labModule, recheck]) vi.doUnmock(name);
  vi.resetModules();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  fs.rmSync(root, { recursive: true, force: true });
  expect(network).not.toHaveBeenCalled();
});

function fixture(spec = structuredClone(controllerSpec)) {
  let active = false;
  const state = {
    replies: new Map<string, unknown>(),
    rows: [{ InstanceID: mockId, InstanceName: "test", Running: true, Module: "Minecraft" }],
    expired: "", failed: "", onLogin: () => {},
  };
  const invoke = vi.fn(async (name: string) => {
    if (state.expired === name) active = false;
    if (state.expired === name || name === state.failed) throw new Error("private fault");
    if (name === "Core/GetModuleInfo") return { ModuleName: "Minecraft", AMPVersion: "2.8.0.10" };
    if (name === "Core/GetAPISpec") return spec;
    return state.replies.get(name) ?? [];
  });
  const Login = vi.fn(async () => { active = true; state.onLogin(); });
  const Logout = vi.fn(async () => { active = false; });
  const client = {
    getApiUrl: () => "https://unit.invalid",
    getSessionId: () => active ? "fixture" : undefined,
    api: {
      Core: { Login, Logout, GetStatus: () => invoke("Core/GetStatus") },
      ADSModule: { GetInstances: () => state.rows, GetInstanceStatuses: () => invoke("ADSModule/GetInstanceStatuses") },
    },
    executeOperation: invoke, readPublic: invoke,
  };
  vi.doMock(signIn, async original => ({ ...await original<object>(), temporaryClient: () => client }));
  return { state, invoke, Login, Logout };
}

async function command(...args: string[]) {
  const { code, out, err } = await runCli(args, { ...process.env, AMP_API_URL: "https://unit.invalid", AMP_STATE_DIR: root,
    AMP_USERNAME: "fixture", AMP_PASSWORD: "fixture-input", AMP_SERVICE_LOGIN_TOKEN: "" });
  expect(out + err).not.toMatch(/private fault|fixture-input|unit\.invalid/);
  const report = JSON.parse(out);
  expect(code).toBe(report.success ? 0 : 1);
  return report;
}
const live = (...args: string[]) => command("scripts/amp-live.mjs", "--authenticated", ...args);
const lab = (...args: string[]) => command("scripts/amp-lab.mjs", "--batch", "Test1", ...args);

it.each([
  ["--default-reads", "ADSModule/GetLocalInstances", "Core/GetUpdateInfo"],
  ["--deployment-reads", "ADSModule/GetDatastores", "ADSModule/GetTargetInfo"],
  ["--all-running", "Core/GetStatus", "Core/GetStatus"],
])("stops on an expired login and never retries a failed operation (%s)", async (mode, failed, later) => {
  const { state, invoke, Login, Logout } = fixture();
  state.expired = failed;
  const report = await live(mode);
  expect(report).toMatchObject({ success: false, failure: "transport-or-contract-error", execution: { failed: 1 } });
  expect(Login).toHaveBeenCalledOnce();
  expect(Logout).not.toHaveBeenCalled();
  expect(invoke.mock.calls.filter(([op]) => op === failed)).toHaveLength(1);
  if (failed !== later) expect(invoke).not.toHaveBeenCalledWith(later, expect.anything());
  expect(report.checks.at(-1).operation).toBe(failed);
});

it.each([
  ["--default-reads", "ADSModule/GetLocalInstances", "Core/GetUpdateInfo"],
  ["--deployment-reads", "ADSModule/GetDatastores", "ADSModule/GetTargetInfo"],
])("retains failed reads and continues independent checks while signed in (%s)", async (mode, failed, later) => {
  const { state, invoke, Logout } = fixture();
  state.failed = failed;
  const report = await live(mode);
  expect(report).toMatchObject({ success: false, execution: { failed: 1 } });
  expect(invoke.mock.calls.some(([op]) => op === later)).toBe(true);
  expect(Logout).toHaveBeenCalledOnce();
});

it("distinguishes an unavailable method from ambiguous datastore selection", async () => {
  const spec = structuredClone(controllerSpec);
  delete spec.ADSModule.GetInstanceStatuses;
  delete spec.ADSModule.GetProvisionFitness;
  const { state, invoke } = fixture(spec);
  state.replies.set("ADSModule/GetDatastores", [{ Id: 1, Active: true }, { Id: 2, Active: true }]);
  const report = await live("--deployment-reads");
  expect(report.success).toBe(true);
  expect(report.checks).toEqual(expect.arrayContaining([
    { scope: "controller", operation: "ADSModule/GetDatastore", skipped: "no-single-active-datastore" },
    { scope: "controller", operation: "ADSModule/GetProvisionFitness", skipped: "unavailable-deployment-read" },
  ]));
  for (const name of ["GetInstanceStatuses", "GetDatastore", "GetProvisionFitness"]) {
    expect(invoke.mock.calls.some(([op]) => op === "ADSModule/" + name)).toBe(false);
  }
});

it("refuses a direct instance whose spec still exposes ADS", async () => {
  const { Logout } = fixture();
  expect((await live("--direct-instance")).failure).toBe("expected-instance-endpoint");
  expect(Logout).toHaveBeenCalledOnce();
});

it("skips hidden and incompatible instance reads without suppressing the drift", async () => {
  const spec = structuredClone(minecraftSpec);
  delete spec.Core.GetTasks;
  spec.Core.GetSettingsSpec.ReturnTypeName = "Changed";
  const { invoke } = fixture(spec);
  const report = await live("--direct-instance");
  expect(report.success).toBe(false);
  expect(report.checks).toEqual(expect.arrayContaining([
    { scope: "direct-instance", operation: "Core/GetTasks", skipped: "not-advertised" },
    { scope: "direct-instance", operation: "Core/GetSettingsSpec", skipped: "incompatible-declaration" },
  ]));
  expect(invoke.mock.calls.map(([op]) => op)).not.toContain("Core/GetSettingsSpec");
});

it("requires an inventory identifier before requesting statuses", async () => {
  const { state, invoke } = fixture();
  state.rows[0].InstanceID = "";
  expect((await live("--sample-running")).failure).toBe("missing-instance-identifier");
  expect(invoke.mock.calls.map(([op]) => op)).not.toContain("ADSModule/GetInstanceStatuses");
});

it("does not claim a saved read report if the report directory is unavailable", async () => {
  fixture();
  fs.writeFileSync(path.join(root, "lab-reports"), "occupied");
  expect(await live("--save-report")).toMatchObject({ success: false, reportError: "live-report-write-failed" });
});

it("reports lab flush failure even if the preview succeeded", async () => {
  fixture();
  vi.doMock(labModule, async original => ({ ...await original<object>(), runLab: async () => {} }));
  const flush = vi.spyOn(fs, "fsyncSync").mockImplementationOnce(() => { throw new Error("private fault"); });
  const report = await lab("--save-report");
  expect(flush).toHaveBeenCalledOnce();
  expect(report).toMatchObject({ success: false, reportError: "lab-report-write-failed" });
  expect(report).not.toHaveProperty("failure");
});

it("rejects malformed or unsupported checkpoint and stage selections before sign-in", async () => {
  const { Login } = fixture();
  expect((await lab("--exercise", "other", "--recheck", "A")).failure).toBe("invalid-storage-exercise");
  expect((await lab("--exercise", "inspect", "--checkpoint", "x")).failure).toBe("invalid-inspection-label");
  expect((await lab("--exercise", "files", "--checkpoint", "Safe1")).failure).toBe("invalid-inspection-label");
  expect(Login).not.toHaveBeenCalled();
});

const current = ["--managed-login", "--save-report", "--require-full-catalog"];
const recheckA = [...current, "--recheck", "A"];
function seed() {
  fs.mkdirSync(path.join(root, "lab"));
  fs.mkdirSync(path.join(root, "lab-reports"));
  const journal = path.join(root, "lab", "pair-TEST1");
  fs.writeFileSync(journal + ".jsonl", "{}\n");
  fs.writeFileSync(path.join(root, "lab-reports", "TEST1.execute.json"), "{}");
  return journal;
}

it("rejects a second resume with no first resume and rejects oversized input", async () => {
  const { Login } = fixture();
  const base = seed();
  fs.writeFileSync(base + ".resume-2.jsonl", "{}\n");
  expect((await lab(...recheckA)).failure).toBe("unverified-completed-pair");
  fs.truncateSync(base + ".jsonl", 2 * 1024 * 1024 + 1);
  expect((await lab(...recheckA)).failure).toBe("invalid-lab-journal");
  expect(Login).not.toHaveBeenCalled();
});

it.each(["resume", "recheck"])("compares %s evidence a second time after sign-in", async stage => {
  const { Login, Logout } = fixture();
  seed();
  const load = vi.fn().mockReturnValueOnce({ marker: 1 }).mockReturnValueOnce({ marker: 2 });
  vi.doMock(labModule, async original => ({ ...await original<object>(), interruptedPair: load }));
  vi.doMock(recheck, async original => ({ ...await original<object>(), completedPair: load }));
  const report = await lab(...(stage === "resume" ? [...current, "--resume", "--java-template"] : recheckA));
  expect(report.failure).toBe(stage + "-evidence-changed");
  expect(load).toHaveBeenCalledTimes(2);
  expect(Login).toHaveBeenCalledOnce();
  expect(Logout).toHaveBeenCalledOnce();
});

it("does not attempt a second logout when the lab no longer has an active session", async () => {
  const { state, Logout } = fixture();
  state.expired = "Core/GetModuleInfo";
  const report = await lab();
  expect(report.success).toBe(false);
  expect(Logout).not.toHaveBeenCalled();
});

it("requires valid review labels and an explicitly selected deployment for later runs", async () => {
  const { reviewLabBatch } = await import(review);
  for (const args of [["xx", undefined, {}], ["Trial1", "x", {}], ["Trial1", undefined, { scheduleCheckpoint: "TEST" }]]) {
    await expect(reviewLabBatch(...args)).rejects.toThrow("Expected a batch");
  }
  await expect(reviewLabBatch("Trial1", undefined, { deploymentRun: "2" })).rejects.toThrow("Select at least one deployment");
});
