import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";

const driverPath = "../../../scripts/lib/amp-docker-driver.mjs";
const proofPath = "../../../scripts/lib/amp-docker-proof.mjs";
const { localFetch, runLocalLab } = await import(driverPath);
const { checkSpec, exerciseController, totals } = await import(proofPath);
const spec = JSON.parse(readFileSync(new URL("../spec/2.8.0.8-controller.json", import.meta.url), "utf8"));

// Test the exact resource arguments, ownership checks and teardown without
// giving unit tests an engine, credentials or an actual network transport.
function engine(fault = "") {
  const id = "c".repeat(64), network = "e".repeat(64);
  const calls: string[][] = [];
  let state = "created", removed = false, name: string, tag: string, image: string;
  const run = async (args: string[]) => {
    calls.push(args);
    const value = (flag: string) => args[args.indexOf(flag) + 1];
    const [action, sub] = args;
    if (action === "context") return fault === "remote" ? "tcp://remote" : "npipe:////./pipe/dockerDesktopLinuxEngine";
    if (action === "info") return "docker-desktop linux x86_64";
    if (action === "ps") return fault === "conflict" ? "other" : "";
    if (action === "network" && sub === "create") {
      tag = value("--label");
      name = args.at(-1)!;
      return network;
    }
    const labels = { [tag.split("=")[0]]: tag.split("=")[1] };
    if (action === "network" && sub === "inspect") {
      const members: Record<string, object> = {};
      if (state === "running") members[id] = {};
      if (fault === "joined" && removed) members.other = {};
      return JSON.stringify([{ Id: network, Name: name, Labels: labels, Driver: "bridge", Containers: members }]);
    }
    if (action === "create") {
      expect(value("--label")).toBe(tag);
      expect(value("--network")).toBe(name);
      expect(args).toEqual(expect.arrayContaining(["--cpus=1", "--memory=2g", "--memory-swap=2g",
        "--pids-limit=512", "--cap-drop=NET_RAW", "--security-opt=no-new-privileges"]));
      expect(args.some(item => /^(?:-v|-p|--publish|--mount|--privileged|--env)/.test(item))).toBe(false);
      image = args.at(-3)!;
      expect(image).toMatch(/^ubuntu@sha256:[a-f0-9]{64}$/);
      return id;
    }
    if (action === "container" && args.includes("--size")) return "1234";
    if (action === "container") {
      return JSON.stringify([{ Id: id, Name: "/" + name.slice(0, -4), State: { Status: state, Running: state === "running" },
        Config: { Image: image, Hostname: "amp-lab", Labels: fault === "owner" ? {} : labels },
        HostConfig: { Privileged: fault === "privileged", NanoCpus: 1e9, Memory: 2 ** 31, MemorySwap: 2 ** 31,
          PidsLimit: 512, RestartPolicy: { Name: "no" }, SecurityOpt: ["no-new-privileges"],
          CapDrop: ["CAP_NET_RAW"], LogConfig: { Type: "none" },
          NetworkMode: name, PortBindings: fault === "port" ? { "8080": [{}] } : {} },
        NetworkSettings: { Ports: {} }, Mounts: fault === "mount" ? [{}] : [] }]);
    }
    if (action === "start") state = "running";
    else if (action === "stop") state = "exited";
    else if (action === "rm") {
      expect(state).toBe("exited");
      expect(args).toEqual(["rm", id]);
      removed = true;
      return id;
    } else if (action === "network") {
      expect(args).toEqual(["network", "rm", network]);
    } else if (action !== "exec") throw new Error("Unexpected operation");
    return "";
  };
  const start = vi.fn(async (_id, test) => {
    if (fault === "boot") throw new Error("private-input");
    return test({});
  });
  return { calls, run, start };
}

describe("isolated AMP Docker driver", () => {
  it.each(["", "boot", "joined"])("tears down only owned resources (%s)", async fault => {
    const { run, start, calls } = engine(fault);
    const result = await runLocalLab(() => ({ ok: true }), run, start);
    expect(start).toHaveBeenCalledTimes(1);
    expect(result.containerRemoved).toBe(true);
    expect(result.layerBytes).toBe(1234);
    expect(!!result.networkRemoved).toBe(fault !== "joined");
    expect(!!result.cleanupFailed).toBe(fault === "joined");
    expect(result.phase).toBe(fault === "boot" ? "install" : "complete");
    expect(JSON.stringify(result)).not.toContain("private-input");
    expect(calls.some(([op, arg]) => op === "network" && arg === "rm")).toBe(fault !== "joined");
  });
  it.each(["remote", "conflict", "mount", "privileged", "owner", "port"])("refuses %s", async fault => {
    const { run, start, calls } = engine(fault);
    expect((await runLocalLab(vi.fn(), run, start)).failed).toBe(true);
    expect(start).not.toHaveBeenCalled();
    expect(calls.every(([op]) => !["start", "exec", "stop", "rm"].includes(op))).toBe(true);
  });
  it("forwards a single POST over the pipe, rejects arbitrary targets and never follows redirects", async () => {
    const send = vi.fn(async () => JSON.stringify([200, "e30="]));
    const fetch = localFetch(send);
    const options = { method: "POST", redirect: "error", headers: {}, body: "{}" };
    const base = "http://127.0.0.1:8080/API/";
    for (const url of ["http://localhost/API/Core/GetStatus", base + "Core/../GetStatus", base + "Core/GetStatus?target=1"]) {
      await expect(fetch(url, options)).rejects.toThrow();
    }
    expect(send).not.toHaveBeenCalled();
    const request = () => fetch(base + "Core/GetStatus", options);
    expect(await (await request()).json()).toEqual({});
    for (const reply of ["failed", "[302,\"\"]"]) {
      send.mockResolvedValueOnce(reply);
      await expect(request()).rejects.toThrow();
    }
    expect(send).toHaveBeenCalledTimes(3);
  });
});

function fixture(fault = "") {
  const InstanceId = randomUUID();
  const info = { InstanceId, ModuleName: "ADSModule", AMPVersion: fault === "version" ? "2.8.0.8" : "2.8.0.10" };
  const row = { InstanceID: InstanceId, Module: "ADS", InstanceName: "ADS01", Running: true,
    IP: "127.0.0.1", Port: 8080, IsContainerInstance: false };
  const group = { InstanceId, CreatesInContainers: false, IsRemote: fault === "remote",
    AvailableInstances: fault === "foreign" ? [row, row] : [row] };
  let loggedIn = false;
  return {
    getApiUrl: () => fault === "host" ? "https://amp.example.invalid" : "http://127.0.0.1:8080",
    getSessionId: () => loggedIn ? "fixture" : undefined,
    login: vi.fn(async () => { loggedIn = true; }),
    executeOperation: vi.fn(async (method: string) => {
      switch (method) {
        case "Core/GetModuleInfo": return info;
        case "ADSModule/GetInstances": return [group];
        case "Core/GetAPISpec": return spec;
        case "Core/Logout":
          if (fault === "logout") throw new Error("private-logout");
          loggedIn = false;
          return;
        default: return { private: "private-result" };
      }
    }),
  };
}

describe("isolated controller evidence", () => {
  it("verifies the exact declaration before running any new check", () => {
    expect(checkSpec(spec)).toBe(347);
    const changed = structuredClone(spec);
    changed.Core.GetStatus.Parameters.push({ Name: "hidden", Optional: true, TypeName: "String" });
    expect(() => checkSpec(changed)).toThrow();
    expect(() => checkSpec({ ...spec, Extra: { Fake: {} } })).toThrow();
    expect(() => totals([{ methods: ["Unknown/Fake"] }])).toThrow();
  });
  it.each(["host", "remote", "foreign", "version"])("stops before mutations on %s", async fault => {
    const client = fixture(fault);
    const edit = vi.fn();
    const result = await exerciseController(client, { edit });
    expect(result.ok).toBe(false);
    expect(edit).not.toHaveBeenCalled();
    expect(client.login).toHaveBeenCalledTimes(fault === "host" ? 0 : 1);
    expect(result.successful).toEqual(fault === "host" ? [] : ["Core/Logout"]);
  });
  it("throws away all successes in an unfinished case and always tries logout", async () => {
    const client = fixture();
    const result = await exerciseController(client, {
      probe: async ({ call }: any) => {
        await call("Core/GetSettingsSpec");
        await call("Core/SetConfig", {}, () => { throw new Error("private-reason"); });
      },
    });
    expect(result.failure).toEqual({ group: "probe", method: "Core/SetConfig", kind: "request-failed" });
    expect(result.loggedOut).toBe(true);
    expect(result.successful).not.toContain("Core/GetSettingsSpec");
    expect(result.successful).not.toContain("Core/SetConfig");
    expect(JSON.stringify(result)).not.toContain("private-");
    expect(client.executeOperation.mock.calls.filter(([op]) => op === "Core/SetConfig")).toHaveLength(1);
  });
  it("distinguishes confirmed methods, acknowledged changes and rejected cleanup", async () => {
    for (const fault of ["", "logout"]) {
      const result = await exerciseController(fixture(fault), {
        probe: async ({ call, unconfirmed }: any) => {
          await call("Core/GetSettingsSpec");
          await call("Core/GetSettingsSpec");
          await call("FileManagerPlugin/AppendFileChunk");
          unconfirmed("FileManagerPlugin/AppendFileChunk", "append-unchanged");
        },
      });
      expect(result.ok).toBe(fault === "");
      expect(result.declared).toBe(206);
      expect(result.succeeded + result.remaining.length).toBe(result.declared);
      expect(result.successful.filter((name: string) => name === "Core/GetSettingsSpec")).toHaveLength(1);
      expect(result.successful.includes("Core/Logout")).toBe(fault === "");
      expect(result.remaining).toContain("FileManagerPlugin/AppendFileChunk");
      expect(result.unconfirmed).toHaveLength(1);
      expect(JSON.stringify(result)).not.toContain("private-");
    }
  });
});

it("binds the published Docker proof to reviewed, duplicate-free case membership", async () => {
  const { recordedDockerProof } = await import(proofPath);
  const receipt = JSON.parse(readFileSync(new URL("../spec/2.8.0.10-docker-execution.json", import.meta.url), "utf8"));
  const proof = recordedDockerProof(receipt);
  expect(proof.successful).toHaveLength(126);
  expect(new Set(proof.successful).size).toBe(proof.successful.length);
  expect(proof.successful).toContain("ADSModule/RequestDatastoreSizeCalculation");
  expect(proof.successful).toContain("StorePlugin/GetStoreFilterValues");
  expect(proof.successful).toContain("ADSModule/UpdateInstanceInfo");
  expect(proof.successful).not.toContain("ADSModule/SetInstanceConfig");
  expect(proof.successful).not.toContain("ADSModule/HandoutInstanceConfigs");
  expect(proof.successful).not.toContain("FileManagerPlugin/AppendFileChunk");
  for (const change of [{ scope: "controller" }, { verifiedRuns: 1 }, { loggedOut: false }, { removed: false },
    { version: "2.8.0.8" }, { specSha256: "" }, { unconfirmed: [] }, { groups: receipt.groups.slice(1) }]) {
    expect(() => recordedDockerProof({ ...receipt, ...change })).toThrow();
  }
  receipt.groups[0].methods.push("ADSModule/DeleteInstance");
  expect(() => recordedDockerProof(receipt)).toThrow();
});

describe("populated ADS datastore proof", () => {
  const deploymentPath = "../../../scripts/lib/amp-docker-deployment.mjs";
  it.each(["positive", "stale", "empty", "negative", "mismatch", "moved", "foreign", "changed", "job-failed"])(
    "requires a completed job and matching positive measurements (%s)", async fault => {
      const { measureUsage } = await import(deploymentPath);
      const self = { InstanceID: randomUUID() };
      const initial = { Id: 7, Directory: "/home/amp/local", Active: true, CurrentUsageMB: fault === "stale" ? 285 : -1 };
      const detail = { ...initial, CurrentUsageMB: fault === "empty" ? 0 : fault === "negative" ? -1 : 285 };
      const displaced = { InstanceID: randomUUID() };
      let jobs = 0, checks = 0;
      const call = async (method: string, args: any) => {
        switch (method) {
          case "ADSModule/GetDatastoreInstances":
            expect(args).toEqual({ datastoreId: 7 });
            checks++;
            return fault === "foreign" || (fault === "changed" && checks > 1) ? [displaced] : [self];
          case "ADSModule/RequestDatastoreSizeCalculation":
            expect(args).toEqual({ datastoreId: 7 });
            jobs++;
            return { Id: randomUUID(), EndTime: "done", Status: fault !== "job-failed", State: 4 };
          case "Core/GetTasks": return [];
          case "ADSModule/GetDatastores": return [{ ...detail, ...(fault === "mismatch" ? { CurrentUsageMB: 284 } : {}) }];
          case "ADSModule/GetDatastore":
            expect(args).toEqual({ id: 7 });
            return fault === "moved" ? { ...detail, Directory: "/elsewhere" } : detail;
          default: throw new Error(method);
        }
      };
      const test = measureUsage({ call, self }, initial);
      if (fault === "positive") {
        await expect(test).resolves.toBeUndefined();
        expect(checks).toBe(2);
      } else await expect(test).rejects.toThrow();
      expect(jobs).toBe(["stale", "foreign"].includes(fault) ? 0 : 1);
    });
});

it("assigns each open method a prerequisite and drops resolved methods without double counting", async () => {
  const planPath = "../../../scripts/lib/amp-docker-plan.mjs";
  const { dockerPlan } = await import(planPath);
  expect(dockerPlan([])).toEqual([]);
  const method = "Core/ActivateAMPLicence";
  expect(dockerPlan([method])).toMatchObject([{ name: "One licensed manager", methods: [method] }]);
  expect(() => dockerPlan(["new/method"])).toThrow("unassigned-docker-method");
  expect(() => dockerPlan([method, method])).toThrow("unassigned-docker-method");
});

describe("controller display name changes", () => {
  const path = "../../../scripts/lib/amp-docker-controller.mjs";
  it.each(["normal", "changed-owner", "lost-reply", "failed-job", "changed-port", "unrelated-name"])(
    "edits and restores the owned name only (%s)", async fault => {
      const { instanceLabel } = await import(path);
      const self = { InstanceID: randomUUID(), InstanceName: "ADS01", FriendlyName: "Docker ADS", Port: 8080 };
      const current = { ...self };
      const changes: string[] = [];
      let job = false;
      const inventory = async () => ({ ...current });
      const call = async (method: string, parameters: any) => {
        if (method === "Core/GetTasks") {
          if (job && fault === "failed-job") { job = false; return [{ Status: false, EndTime: "done" }]; }
          return [];
        }
        expect(method).toBe("ADSModule/UpdateInstanceInfo");
        expect(parameters).toEqual({ InstanceId: self.InstanceID, FriendlyName: expect.any(String), SaveOnly: true });
        changes.push(parameters.FriendlyName);
        current.FriendlyName = parameters.FriendlyName;
        job = changes.length === 1;
        if (fault === "changed-owner") current.InstanceID = randomUUID();
        if (fault === "changed-port") current.Port = 8081;
        if (fault === "unrelated-name") current.FriendlyName = "changed-elsewhere";
        if (fault === "lost-reply" && job) throw new Error("interrupted");
      };
      const run = instanceLabel({ inventory, self, call });
      if (fault === "normal") await expect(run).resolves.toBeUndefined();
      else await expect(run).rejects.toThrow();
      const restored = ["normal", "lost-reply", "failed-job"].includes(fault);
      expect(changes).toHaveLength(restored ? 2 : 1);
      expect(changes[0]).toMatch(/^MMController[\da-f]{8}$/);
      if (restored) expect(current).toEqual(self);
    });
});
