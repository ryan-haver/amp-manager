import { expect, it, vi } from "vitest";
import { controllerSpec, guid, minecraftSpec } from "./native-fixtures.js";

const fake = vi.hoisted(() => ({
  dispatch: vi.fn(), delay: vi.fn(), stage: vi.fn(), play: vi.fn(), control: vi.fn(), layout: vi.fn(),
}));
vi.mock("node:timers/promises", async original => ({
  ...await original<typeof import("node:timers/promises")>(), setTimeout: fake.delay,
}));
vi.mock("@amp-manager/mcp-server", () => ({ AmpMcpDispatcher: class { callTool = fake.dispatch; } }));
vi.mock("../../../scripts/lib/amp-lab.mjs", async original => ({ ...await original<object>(), waitForManager: vi.fn() }));
vi.mock("../../../scripts/lib/amp-lab-controls.mjs", async original => ({
  ...await original<object>(), inspectManagerControl: vi.fn(), applyManagerControl: fake.control,
}));
vi.mock("../../../scripts/lib/amp-lab-world.mjs", async original => ({
  ...await original<object>(), verifyStoppedWorld: vi.fn(),
}));
vi.mock("../../../scripts/lib/amp-lab-game.mjs", async original => ({ ...await original<object>(), inspectGameLayout: fake.layout }));
vi.mock("../../../scripts/lib/amp-lab-save.mjs", async original => ({
  ...await original<object>(), stageWorld: fake.stage, playRestoredWorld: fake.play,
}));
vi.mock("../../../scripts/lib/amp-lab-manifest.mjs", () => ({ checkManifest: vi.fn() }));
const script = "../../../scripts/lib/amp-lab-recheck.mjs";
const evidence = "../../../scripts/lib/amp-evidence.mjs";
const { recheckLab } = await import(script);
const { createEvidence } = await import(evidence);
const target = "735874b5-a2b8-4ee5-a482-e168c06b63da";
const item = { id: guid, slot: "A", name: "TrialA", port: 8280 };
const directory = "amp-manager-" + guid;
const viewNode = "MinecraftModule.Minecraft.ViewDistance";
const encoded = (label: string) => Buffer.from("amp-manager " + label + " " + guid);
const host = "192.168.40.12";
const port = 25571;
const operation = "ADSModule/GetInstance";
const detail = { InstanceId: guid, InstanceName: item.name, State: "Stopped" };
const catalogRow = { operation, access: "read", permission: "enabled", contract: "2026-12-12" };

function trial(fault: string, exercise?: string, observe = false, mcp = false) {
  const tracker = createEvidence(), { report, check } = tracker;
  const source = { target, items: fault === "slot" ? [] : [item], sourceSHA256: "a".repeat(64),
    previousCycle: exercise === "cycle" ? "b".repeat(64) : undefined };
  const flags = { execute: true, exercise, observe, mcp, recheck: "A", "managed-login": true };
  const notes: string[] = [];
  const note = (event: string) => {
    notes.push(event);
    if (event === fault) throw new Error("journal full");
  };
  const methods = structuredClone(minecraftSpec);
  if (fault === "missing-method") delete methods.Core.GetUpdates;
  let running = observe, session = true, managers = 0, tasks = 0, ticks = 0;
  let restarted: (() => void) | undefined;
  const row = () => ({ InstanceID: guid, InstanceName: item.name, IP: "127.0.0.1", Port: item.port, Module: "Minecraft",
    Running: running, ApplicationEndpoints: [{ DisplayName: "Minecraft", Endpoint: host + ":" + port }] });
  const controllerCall = vi.fn(async (op: string) => {
    switch (op) {
      case "ADSModule/GetInstances":
        if (restarted && ++ticks >= 17) {
          running = ticks !== 17;
          if (running) { restarted(); restarted = undefined; }
        }
        return [{ TargetID: target, IsRemote: false, Instances: [row()], AvailableIPs: [host] }];
      case "ADSModule/GetInstanceStatuses":
        if (fault === "conflicting") return [{ InstanceID: guid, InstanceId: target, State: "Ready" }];
        return [{ Id: guid, ApplicationStatus: { State: "Stopped" } }];
      case "ADSModule/GetInstance": return detail;
      case "Core/GetTasks":
        if (fault === "pending" || (fault === "after-busy" && managers)) return [{}];
        return fault === "cleared" && !tasks++ ? [{}] : [];
      case "ADSModule/StartInstance": running = fault !== "start"; return {};
      case "ADSModule/StopInstance": running = fault === "stop"; return {};
      case "ADSModule/RestartInstance": return new Promise<void>(resolve => { restarted = resolve; });
      default: throw new Error("unexpected controller call");
    }
  });
  const managerCall = vi.fn(async (op: string, args: Record<string, any> = {}) => {
    switch (op) {
      case "Core/GetStatus": return { appState: "Stopped" };
      case "Core/GetTasks": return fault === "manager-busy" ? [{}] : [];
      case "Core/GetScheduleData": return { AvailableMethods: fault === "no-score" ? [] :
        [{ Id: "Event.MinecraftModule.SendConsole", Inputs: [{ Name: "Input" }] }] };
      case "Core/GetConfig": return { Node: viewNode, CurrentValue: fault === "invalid-view" ? 33 : "5" };
      case "Core/GetModuleInfo": return { ModuleName: "Minecraft" };
      case "Core/GetPortSummaries": return [{ PortNumber: port, IsListening: false }];
      case "FileManagerPlugin/GetDirectoryListing": return args.Dir === "" ? [{ Name: directory, isDirectory: true }] :
        [{ Name: "fixture.txt", isDirectory: false, Size: fault === "size" ? 9 : encoded("baseline").length },
          { Name: "trial.txt", isDirectory: false, sizeBytes: encoded("trial").length }];
      case "FileManagerPlugin/ReadFileChunk": return { Result: encoded(args.Filename.endsWith("/trial.txt") ? "trial" : fault === "content" ? "replaced" : "baseline").toString("base64") };
      case "Core/GetUpdates":
        if (fault === "expired") session = false;
        if (["expired", "read-error"].includes(fault)) throw new Error("optional read failed");
        return {};
      case "Core/GetProvisionSpec": case "Core/GetUserList": case "AnalyticsPlugin/GetAnalyticsSummary": return {};
      default: throw new Error("unexpected manager call");
    }
  });
  const client = { getApiUrl: () => "http://127.0.0.1:1", getSessionId: () => "fixture", executeOperation: controllerCall };
  const manager = { executeOperation: managerCall, getSessionId: () =>
    !session || fault === "lost" || (managers === 2 && fault === "lost-after") ? undefined : "fixture" };
  tracker.catalog = async (_client: unknown, _flags: unknown, scope: string, _route: unknown, validate?: (row: object) => void) => {
    const controller = scope === "controller";
    const version = controller ? "2.8.0.8" : "2.8.0.10";
    report.catalogs[scope] = { version: fault === (controller ? "controller" : "manager") ? "other" : version,
      minecraft28: { matched: 160 }, missing: [], changed: [] };
    validate?.({ ModuleName: "Minecraft", ...(fault === "identity" ? {} : { InstanceId: guid }) });
    return controller ? controllerSpec : methods;
  };
  tracker.withManager = async (_client: unknown, scope: string, id: string, run: (value: object) => Promise<void>) => {
    expect(id).toBe(guid);
    managers++;
    await run(manager);
    if (fault !== "no-logout") await check(scope, "Core/Logout", async () => true);
  };
  fake.delay.mockClear();
  fake.control.mockImplementation(({ verifyAgain }) => verifyAgain());
  fake.stage.mockImplementation(({ result }) => {
    result.originalWorldIntact = fault !== "unverified";
    result.uploadVerified = true;
  });
  fake.play.mockImplementation(async ({ verifyManager, gameEndpoint }) => {
    if (fault === "no-id") await verifyManager();
    if (exercise === "sleepcycle") expect(await gameEndpoint(port)).toEqual({ host, port });
  });
  fake.dispatch.mockReset().mockImplementation(async (tool, { dryRun }) => {
    if (tool === "amp_api_catalog") return { ok: true, data: { operations: [fault === "catalog" ? null : catalogRow] } };
    expect(tool).toBe("amp_api_call");
    return { ok: true, dryRun, data: { ...catalogRow, route: fault === "read" && !dryRun ? "wrong" : "controller",
      ...(!dryRun || fault === "preview" ? { result: { ...detail, Running: false } } : {}) } };
  });
  return { report, notes, managerCall, controllerCall, run: recheckLab(client, tracker, flags, source, note) };
}

it.each([
  ["catalog", "lab-mcp-catalog-mismatch"], ["preview", "lab-mcp-preview-mismatch"],
  ["read", "lab-mcp-read-unconfirmed"], ["ok", ""],
])("requires an exact MCP catalog, preview and read (%s)", async (fault, error) => {
  const run = trial(fault, undefined, true, true);
  if (error) await expect(run.run).rejects.toThrow(error);
  else {
    await run.run;
    expect(run.report.observation).toEqual({ managerRunning: false, mcp: { catalog: true, preview: true, identity: true } });
  }
  expect(run.controllerCall).not.toHaveBeenCalled();
  expect(run.managerCall).not.toHaveBeenCalled();
  expect(fake.dispatch).toHaveBeenCalledTimes(fault === "catalog" ? 1 : fault === "preview" ? 2 : 3);
});

it.each(["ok", "conflicting", "invalid-view", "manager-busy"])("checks a stopped manager without a state change (%s)", async fault => {
  const { run, report, controllerCall } = trial(fault, undefined, true);
  await run;
  expect(report.observation).toMatchObject({ matched: fault !== "conflicting", direct: "Stopped",
    status: fault === "conflicting" ? "Undefined" : "Stopped" });
  expect(report.observation.viewDistance).toBe(fault === "invalid-view" || fault === "manager-busy" ? undefined : 5);
  expect(controllerCall.mock.calls.every(([op]) => op.startsWith("ADSModule/Get"))).toBe(true);
});

it.each(["manager", "identity"])("checks manager metadata for both observations and execution (%s)", async fault => {
  for (const observe of [true, false]) {
    const { run, managerCall } = trial(fault, undefined, observe);
    await expect(run).rejects.toThrow(fault === "identity" ? "unverified-manager-id" : "unexpected-recheck-manager-version");
    expect(managerCall).not.toHaveBeenCalled();
  }
});

it.each([
  ["slot", "", "unverified-completed-pair"], ["controller", "", "unexpected-recheck-controller-version"],
  ["pending", "", "lab-tasks-need-review"], ["after-busy", "cycle", "lab-tasks-need-review"],
  ["start", "", "lab-start-not-confirmed"], ["stop", "", "lab-stop-not-confirmed"],
  ["stop-requested", "", "journal full"], ["size", "", "lab-file-content-mismatch"],
  ["content", "", "lab-file-content-mismatch"],
  ["expired", "", "optional read failed"], ["manager-busy", "", "lab-tasks-need-review"],
  ["bad-prior", "recoverview", "unverified-view-interruption"], ["no-id", "forceexit", "unverified-manager-id"],
  ["unverified", "forceexit", "unconfirmed-restored-world"], ["unverified-force", "forceexit", "forced-exit-unconfirmed"],
  ["no-score", "scorepulse", "scheduled-score-unavailable"], ["unverified-score", "scorepulse", "unconfirmed-score-trial"],
  ["unverified-sleep", "sleepcycle", "manual-sleep-unconfirmed"], ["no-logout", "cycle", "manager-logout-unconfirmed"],
  ["lost", "cycle", "lab-game-not-stopped"], ["lost-after", "cycle", "lab-game-not-stopped"],
  ["lost-after", "adsview", "lab-game-not-stopped"], ["lost", "", "lab-stop-not-confirmed"],
])("halts the recheck on %s during %s", async (fault, exercise, error) => {
  const { run, controllerCall, report } = trial(fault, exercise || undefined);
  await expect(run).rejects.toThrow(error);
  const count = (method: string) => controllerCall.mock.calls.filter(([op]) => op === "ADSModule/" + method).length;
  for (const op of ["StartInstance", "RestartInstance", "StopInstance"]) expect(count(op)).toBeLessThanOrEqual(1);
  if (["pending", "bad-prior", "controller", "slot"].includes(fault)) expect(count("StartInstance")).toBe(0);
  if (fault === "stop-requested") expect(report.recheck.stopped).toBe(true);
  if (fault === "lost-after" && exercise === "cycle") expect(count("RestartInstance")).toBe(1);
  if (fault === "unverified-sleep") expect(report.recheck.portChecks).toEqual([false]);
  if (fault === "no-score") expect(report.recheck.uploadVerified).toBeUndefined();
  if (fault === "no-logout" || fault === "after-busy") expect(count("RestartInstance")).toBe(0);
});

it("requires an actual down and up transition, even if restart takes several seconds", async () => {
  const { run, report, notes } = trial("cleared", "cycle");
  await run;
  expect(report.recheck).toMatchObject({ previousCycle: "b".repeat(64), stopped: true,
    cycle: { down: true, up: true, reverified: true } });
  expect(notes.indexOf("manager-offline")).toBeLessThan(notes.indexOf("manager-online"));
  expect(fake.delay).toHaveBeenCalledWith(750);
});

it.each(["missing-method", "read-error", "manifest", "layout"])("rechecks the stopped game after %s", async fault => {
  const exercise = ["layout", "manifest"].includes(fault) ? fault : undefined;
  const { run, managerCall, report } = trial(fault, exercise);
  await run;
  expect(report.recheck).toMatchObject({ persisted: true, stopped: true });
  if (fault === "layout") expect(fake.layout).toHaveBeenCalled();
  const updates = managerCall.mock.calls.filter(([op]) => op === "Core/GetUpdates");
  expect(updates).toHaveLength(fault === "read-error" ? 1 : 0);
  if (fault === "read-error") expect(report.checks).toContainEqual(expect.objectContaining({ operation: "Core/GetUpdates", ok: false }));
});
