import { expect, it, vi } from "vitest";
import { controllerSpec, guid, minecraftSpec } from "./native-fixtures.js";

const { metadata } = vi.hoisted(() => ({ metadata: vi.fn() }));
vi.mock("@amp-manager/amp-client", async original => ({
  ...await original<typeof import("@amp-manager/amp-client")>(),
  AmpClient: class { readPublic = metadata; },
}));
vi.mock("node:timers/promises", async original => ({
  ...await original<typeof import("node:timers/promises")>(), setTimeout: async () => {},
}));
const lab = "../../../scripts/lib/amp-lab.mjs", evidence = "../../../scripts/lib/amp-evidence.mjs";
const { createEvidence } = await import(evidence);
const { labRequests, verifiedProbe, interruptedPair, inventory, checkLabManager, validateLabDetail,
  validateManagerModule, waitForManager, runLab, reconcileLab, labOptions } = await import(lab);
const target = "735874b5-a2b8-4ee5-a482-e168c06b63da";
const origin = { getApiUrl: () => "http://127.0.0.1:1" };
const item = { slot: "A", name: "MMLabTRIAL1A", id: guid, port: 8280 };
const rowFor = (value = item) => ({ InstanceID: value.id, InstanceName: value.name, Module: "Minecraft",
  IP: "127.0.0.1", Port: value.port, Running: true });

it("accepts the inventory and detail aliases but rejects malformed inventory", () => {
  const fleet = (rows: object[]) => inventory([{ TargetID: target, IsRemote: false, Instances: rows }]);
  expect(checkLabManager(fleet([rowFor()]), item, target, true)).toMatchObject({ Running: true });
  validateLabDetail({ InstanceId: guid }, item, target);
  expect(() => inventory([null])).toThrow("unrecognized-ads-inventory");
  expect(() => fleet([{ ...rowFor(), ApplicationEndpoints: {} }])).toThrow("incomplete-ads-inventory");
  expect(() => checkLabManager(fleet([]), item, target, true)).toThrow("lab-identity-or-binding-mismatch");
  expect(() => validateManagerModule({}, item)).toThrow("unexpected-instance-module");
});

it("only accepts a wildcard binding shared by every other local manager", () => {
  const binding = "0.0.0.0";
  const peer = { ...rowFor(), InstanceID: target, InstanceName: "Another", IP: binding };
  const current = { ...rowFor(), IP: binding };
  const verify = (...peers: object[]) => checkLabManager(inventory([{
    TargetID: target, IsRemote: false, Instances: [current, ...peers],
  }]), { ...item, binding }, target, true);
  expect(verify(peer)).toEqual(current);
  expect(() => verify()).toThrow("lab-identity-or-binding-mismatch");
  expect(() => verify({ ...peer, IP: "::" })).toThrow("lab-identity-or-binding-mismatch");
});

it("rejects incomplete, reordered or inconsistent journal records and unreadable reports", () => {
  const first = { ...item, target, event: "create-requested" };
  const trace = (events: object[]) => events.map(event => JSON.stringify(event)).join("\n");
  for (const events of [[{ ...first, slot: "B" }], [{ ...first, slot: "C" }], [first, { ...first, target: guid }],
    [{ ...first, name: "another" }], [{ ...first, event: "identity-assigned" }], [first, first]]) {
    expect(() => labRequests(trace(events), "TRIAL1")).toThrow("invalid-lab-journal");
  }
  expect(() => labRequests(trace([{ event: "result" }]), "TRIAL1")).toThrow("no-create-request-in-journal");
  expect(() => interruptedPair(trace([first]), "{", "TRIAL1")).toThrow("invalid-resume-report");
  expect(() => verifiedProbe("!", "{}", {})).toThrow("invalid-resume-report");
});

it("polls only public metadata after transient transport errors and gateway responses", async () => {
  metadata.mockReset().mockRejectedValueOnce(new Error("transient")).mockRejectedValueOnce({ statusCode: 503 })
    .mockResolvedValueOnce({ ModuleName: "MinecraftModule", AMPVersion: "test" });
  const result = {};
  await waitForManager(origin, item, () => rowFor(), result);
  expect(result).toEqual({ readinessAttempts: 3 });
  expect(metadata.mock.calls).toEqual(Array.from({ length: 3 }, () => ["Core/GetModuleInfo"]));
});

it.each(["before", "after", "timeout", "refused"])("stops polling on %s without a login", async mode => {
  metadata.mockReset().mockResolvedValue(mode === "timeout" ? {} : { ModuleName: "", AMPVersion: "test" });
  if (mode === "refused") metadata.mockRejectedValue({ statusCode: 403 });
  const lookup = vi.fn().mockResolvedValue(undefined);
  if (mode === "after") lookup.mockResolvedValueOnce(rowFor());
  if (mode === "timeout" || mode === "refused") lookup.mockResolvedValue(rowFor());
  await expect(waitForManager(origin, item, lookup, {})).rejects.toThrow(mode === "timeout" ? "manager-metadata-not-ready" :
    mode === "refused" ? "manager-metadata-refused" : "lab-manager-not-running");
  expect(metadata).toHaveBeenCalledTimes(mode === "timeout" ? 31 : mode === "before" ? 0 : 1);
});

// A narrow in-memory controller. All operations pass through the production
// evidence recorder, with no network or persistent login.
function setup(fault: string) {
  const tracker = createEvidence(), { report } = tracker;
  const flags = { batch: "TRIAL1", target: target.toUpperCase(), execute: true,
    "manager-reads": fault === "lost-before-reads", "java-template": fault.startsWith("template") };
  const items = labOptions(flags);
  report.pair = items.map(({ slot, name }: typeof item) => ({ slot, name }));
  const spec = structuredClone(controllerSpec);
  if (fault === "minimal") {
    for (const name of ["GetDeploymentTemplates", "GetProvisionFitness", "GetInstanceStatuses", "GetLocalInstances", "GetInstance"]) {
      delete spec.ADSModule[name];
    }
  }
  const events: string[] = [];
  const note = (event: string) => {
    events.push(event);
    if (event === "manager-stopped" && fault === "partial") report.pair[0].restored = false;
  };
  const files = new Map<string, string>();
  let scans = 0, views = 0, folder = "", readAttempts = 0;
  let current = fault === "resume-busy" ? rowFor() : undefined;
  const existing = () => {
    if (!current) throw new Error("missing test manager");
    return current;
  };
  tracker.catalog = async (_client: unknown, _flags: unknown, scope: string, verify?: unknown, apply?: (info: object) => void) => {
    report.catalogs[scope] = { changed: [], missing: [] };
    if (scope === "controller") return spec;
    apply!({ ModuleName: "Minecraft", InstanceID: existing().InstanceID });
    if (fault === "lost-after-login") existing().Running = false;
    return minecraftSpec;
  };
  const executeOperation = vi.fn(async (op: string, args: Record<string, any> = {}) => {
    switch (op) {
      case "ADSModule/GetInstances": {
        if (fault === "target-gone" && views) return [];
        const parent = { TargetID: target, Instances: current ? [current] : [], CanCreate: true,
          IsRemote: ++views === 2 && fault === "template-remote",
          Datastores: fault === "bad-store" ? [{ Id: -1 }] : [] };
        return [parent];
      }
      case "Core/GetTasks": return fault === "resume-busy" ? [{}] : [];
      case "ADSModule/GetSupportedApplications": return flags["java-template"]
        ? [{ ModuleName: "Minecraft", FriendlyName: "Java", Id: guid }] : [{ Name: "Minecraft" }];
      case "ADSModule/GetSupportedAppSummaries": case "ADSModule/GetInstanceStatuses":
      case "ADSModule/GetLocalInstances": case "ADSModule/GetDeploymentTemplates": return [];
      case "ADSModule/GetProvisionFitness": return {};
      case "StorePlugin/GetAvailableStores":
        if (fault === "store-refused") throw new Error("refused");
        return [];
      case "ADSModule/CreateInstanceFromSpec": return {};
      case "ADSModule/CreateInstance":
        files.clear(); folder = "";
        if (fault !== "creation-timeout") {
          current = rowFor({ ...item, id: args.NewInstanceId, name: args.InstanceName, port: args.PortNumber });
          if (fault === "start-timeout") current.Running = false;
        }
        return {};
      case "ADSModule/GetInstance":
        if (fault === "detail-refused") throw new Error("detail refused");
        return existing();
      case "ADSModule/StartInstance": return {};
      case "ADSModule/StopInstance":
        if (fault !== "stop-timeout") existing().Running = false;
        return {};
      case "Core/GetNewGuid": case "Core/GetUpdateInfo": case "Core/AsyncTest": case "FileManagerPlugin/Dummy": return {};
      case "Core/GetStatus":
        if (fault === "lost-before-stop" && events.includes("restored")) existing().Running = false;
        return { appState: "Stopped" };
      case "ADSModule/GetApplicationEndpoints": existing().Running = false; return [];
      case "FileManagerPlugin/CreateDirectory": folder = args.NewPath; return {};
      case "FileManagerPlugin/GetDirectoryListing":
        if (!args.Dir) return folder ? [{ Name: folder, IsDirectory: true, IsLink: fault === "linked-dir" }] : [];
        expect(args.Dir).toBe(folder);
        scans++;
        if (scans === 1 && fault === "occupied") return [{}];
        if (scans === 2 && fault === "write-race") return [{ filename: " Fixture.TXT " }];
        if (scans === 4 && fault === "rename-race") return [{ filename: "BASELINE.TXT" }];
        return [...files].map(([Name, bytes]) => ({ Name, IsDirectory: false, IsLink: fault === "linked-file",
          Size: fault === "wrong-size" ? 0 : Buffer.from(bytes, "base64").length }));
      case "FileManagerPlugin/WriteFileChunk": files.set("fixture.txt", args.Data); return {};
      case "FileManagerPlugin/ReadFileChunk":
        return { Result: ++readAttempts === 2 && fault === "changed" ? "" : files.get(args.Filename.split("/").pop()) };
      case "FileManagerPlugin/RenameFile": {
        const from = args.Filename.split("/").pop();
        files.set(args.NewFilename, files.get(from)!);
        files.delete(from);
        return {};
      }
      default: throw new Error("unexpected " + op);
    }
  });
  const client = { ...origin, getSessionId: () => fault === "expired-manager" ? undefined : "fixture", executeOperation };
  const resume = fault.startsWith("resume-") ? { first: item, second: items[1].name,
    target: fault === "resume-busy" ? target : guid } : undefined;
  const run = () => runLab(client, tracker, flags, items, note, fault === "prior" ? guid : undefined, resume);
  return { run, report, events, client, tracker, flags, executeOperation };
}

it("requires the journal target to remain visible during reconciliation", async () => {
  const { client, tracker, flags } = setup("reconcile");
  await expect(reconcileLab(client, tracker, flags, { target: guid, requests: [] })).rejects.toThrow("journal-target-not-visible");
});

it.each([
  ["prior", "prior-target-mismatch"], ["resume-mismatch", "prior-target-mismatch"], ["resume-busy", "lab-tasks-need-review"],
  ["bad-store", "datastore-not-confirmed"], ["target-gone", "target-no-longer-visible"],
  ["template-remote", "template-requires-local-target"], ["template-timeout", "template-assignment-not-confirmed"],
  ["creation-timeout", "lab-creation-not-confirmed"], ["start-timeout", "lab-start-not-confirmed"],
  ["stop-timeout", "lab-stop-not-confirmed"], ["detail-refused", "detail refused"],
  ["lost-after-login", "lab-manager-not-running"], ["lost-before-reads", "lab-manager-not-running"],
  ["lost-before-stop", "lab-manager-not-running"], ["partial", "first-manager-not-complete"],
  ["expired-manager", "lab-stop-not-confirmed"],
])("does not request another manager after %s", async (fault, reason) => {
  const { run, executeOperation, events } = setup(fault);
  await expect(run()).rejects.toThrow(reason);
  const creates = executeOperation.mock.calls.filter(([op]) => op.startsWith("ADSModule/CreateInstance"));
  expect(creates.length).toBeLessThanOrEqual(1);
  if (fault.startsWith("lost-")) expect(events).not.toContain("stop-requested");
  if (fault.endsWith("timeout")) expect(executeOperation.mock.calls.filter(([op]) => op === "ADSModule/GetInstances").length).toBeGreaterThan(30);
});

it.each([
  ["occupied", "lab-directory-not-empty"], ["write-race", "lab-file-already-exists"],
  ["rename-race", "lab-file-already-exists"], ["linked-dir", "unexpected-lab-entry"],
  ["linked-file", "unexpected-lab-entry"], ["wrong-size", "lab-file-content-mismatch"],
  ["changed", "lab-file-content-mismatch"],
])("never renames files after %s", async (fault, error) => {
  const { run, executeOperation } = setup(fault);
  await expect(run()).rejects.toThrow(error);
  expect(executeOperation.mock.calls.some(([op]) => op.endsWith("/RenameFile"))).toBe(false);
  expect(executeOperation.mock.calls.filter(([op]) => op.endsWith("/WriteFileChunk"))).toHaveLength(
    ["occupied", "write-race", "linked-dir"].includes(fault) ? 0 : 1);
});

it.each(["minimal", "store-refused"])("records unavailable optional calls and verifies both fixtures (%s)", async fault => {
  const { run, report } = setup(fault);
  await run();
  expect(report.pair).toHaveLength(2);
  for (const manager of report.pair) expect(manager).toMatchObject({ stopped: true, restored: true, created: true });
  expect(report.checks).toContainEqual(expect.objectContaining(fault === "minimal" ?
    { operation: "ADSModule/GetLocalInstances", skipped: "no-compatible-declaration" } :
    { operation: "StorePlugin/GetAvailableStores", ok: false }));
});
