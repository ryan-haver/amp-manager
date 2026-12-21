import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { gameManager, gameSpec } from "./docker-game-fixture.js";

const runtimePath = "../../../scripts/lib/amp-docker-runtime.mjs";
const proofPath = "../../../scripts/lib/amp-docker-proof.mjs";
const { activate, ownedManager, provision, runtimeKey } = await import(runtimePath);
const { checkMinecraftSpec, checkSpec } = await import(proofPath);
const key = "no-such-activation-000";
type Data = Record<string, any>;

describe("dedicated runtime activation", () => {
  it("checks the entire Minecraft contract independently of the ADS contract", () => {
    expect(checkMinecraftSpec(gameSpec)).toBe(209);
    expect(() => checkSpec(gameSpec)).toThrow("catalog");
    const drift = structuredClone(gameSpec);
    drift.Core.GetAPISpec.ReturnTypeName = "Void";
    expect(() => checkMinecraftSpec(drift)).toThrow("declaration");
  });
  it("rejects invalid input before activation", () => {
    for (const invalid of ["", "short", key + "\n", key + " ", key + ":", key.repeat(10), undefined]) {
      expect(() => runtimeKey(invalid)).toThrow("invalid-runtime-input");
    }
    expect(runtimeKey(key)).toBe(key);
  });
  it.each(["Standard", "Professional", "Advanced", "Enterprise", "Developer", "unknown", "different", "binding", "pending"])(
    "checks the grade before committing and never reads back a key (%s)", async grade => {
      const queries: boolean[] = [];
      const inventory = vi.fn();
      const call = vi.fn(async (method: string, data: Data) => {
        switch (method) {
          case "Core/GetTasks": return grade === "pending" ? [{}] : [];
          case "Core/ActivateAMPLicence":
            queries.push(data.QueryOnly);
            expect(data.LicenceKey).toBe(key);
            return { Status: true, Result: { GradeName: grade === "different" ? (data.QueryOnly ? "Standard" : "Advanced")
              : grade === "binding" ? "Standard" : grade } };
          case "Core/SetConfigs":
            expect(data.data).toEqual({ "ADSModule.Defaults.NewInstanceKey": key, "ADSModule.Network.DefaultIPBinding": "127.0.0.1" });
            return true;
          case "Core/GetConfig":
            expect(data.node).toBe("ADSModule.Network.DefaultIPBinding");
            return { Node: data.node, CurrentValue: grade === "binding" ? "0.0.0.0" : "127.0.0.1" };
          default: throw new Error(method);
        }
      });
      const run = activate({ call, inventory }, key);
      if (grade === "pending") {
        await expect(run).rejects.toThrow("before-activation");
        expect(queries).toEqual([]);
      } else if (["Developer", "unknown"].includes(grade)) {
        await expect(run).rejects.toThrow("runtime-edition");
        expect(queries).toEqual([true]);
      } else {
        if (["different", "binding"].includes(grade)) await expect(run).rejects.toThrow();
        else await expect(run).resolves.toBe(grade);
        expect(queries).toEqual([true, false]);
      }
    });
});

function fixture(fault = "") {
  const target = randomUUID();
  const self = { InstanceID: target, InstanceName: "ADS01", IP: "127.0.0.1", Module: "ADS",
    IsContainerInstance: false, Running: true, Port: 8080 };
  const calls: string[] = [], game: string[] = [];
  let row: Data | undefined;
  const rows = () => [{ InstanceId: target, AvailableInstances: row ? [self, row] : [self], IsRemote: false,
    CreatesInContainers: false, CanCreate: fault !== "capacity" }];
  const inventory = async () => { expect(row).toBeUndefined(); return self; };
  const manager = vi.fn((id: string) => {
    expect(id).toBe(row!.InstanceID);
    return gameManager(id, game, fault);
  });
  const call = async (method: string, data: Data = {}) => {
    calls.push(method);
    switch (method) {
      case "Core/GetTasks": return [];
      case "ADSModule/GetDatastores": return [{ Active: fault !== "datastore", Id: 1 }];
      case "ADSModule/GetInstances": return rows();
      case "ADSModule/GetLocalInstances": return [self];
      case "ADSModule/CreateInstance":
        expect(data).toMatchObject({ TargetADSInstance: target, Module: "Minecraft", IPBinding: "127.0.0.1",
          PortNumber: 8284, StartOnBoot: false, TargetDatastore: 1, AutoConfigure: false, PostCreate: 0,
          AdminUsername: null, AdminPassword: null });
        if (fault === "refused") throw new Error("private-response");
        row = { ...self, InstanceID: data.NewInstanceId, InstanceName: data.InstanceName, Module: "Minecraft",
          FriendlyName: data.FriendlyName, Running: fault === "started", Port: 8284, TargetID: target,
          IP: fault === "foreign" ? "0.0.0.0" : "127.0.0.1" };
        if (fault === "lost-response") throw new Error("private-response");
        return { Status: true };
      case "ADSModule/GetInstance": expect(data.InstanceId).toBe(row!.InstanceID); return row;
      case "ADSModule/StartInstance":
        expect(data.InstanceName).toBe(row!.InstanceName);
        row!.Running = true;
        return;
      case "ADSModule/ManageInstance":
        expect(data.InstanceId).toBe(row!.InstanceID);
        return { Result: fault === "bad-grant" ? "" : "fixture-only" };
      case "ADSModule/StopInstance":
        expect(game.at(-1)).toBe("Core/Logout");
        expect(data.InstanceName).toBe(row!.InstanceName);
        row!.Running = false;
        if (fault === "reassigned") row!.InstanceID = randomUUID();
        return;
      case "ADSModule/DeleteInstance":
        expect(data.InstanceName).toBe(row!.InstanceName);
        expect(row!.Running).toBe(false);
        row = undefined;
        return { Id: randomUUID(), EndTime: "done", Status: fault !== "delete-failed", State: 4 };
      default: throw new Error("unexpected method " + method);
    }
  };
  return { calls, game, manager, self, target, rows, run: (acceptEula = false) =>
    provision({ call, inventory, self }, { manager, acceptEula }) };
}

describe("single owned game", () => {
  it("requires one local controller and one exact manager, rejecting extra rows or aliases", () => {
    const { rows, self, target } = fixture();
    const item = { id: randomUUID(), name: "MMDockerFixture", port: 8284, binding: "127.0.0.1" };
    const other = { ...self, InstanceID: item.id, InstanceName: item.name, FriendlyName: item.name,
      Module: "Minecraft", Port: item.port, Running: false };
    const make = (extra = {}, base = self, changes = {}) =>
      [{ ...rows()[0], ...changes, AvailableInstances: [base, { ...other, ...extra }] }];
    expect(ownedManager(make(), target, item)).toEqual(other);
    for (const current of [rows(), [...rows(), ...make()], [{ ...rows()[0], AvailableInstances: [self, other, other] }],
      make({}, self, { IsRemote: true }), make({}, self, { Disabled: true }), make({}, { ...self, Running: false }),
      ...[{ InstanceID: randomUUID() }, { InstanceName: "foreign" }, { FriendlyName: "other" }, { Port: 8080 },
        { Module: "ADS" }, { TargetID: randomUUID() }, { IsContainerInstance: true }, { StartOnBoot: true },
        { IP: "0.0.0.0" }].map(invalid => make(invalid))]) {
      expect(() => ownedManager(current, target, item)).toThrow();
    }
  });

  it.each(["", "started"])("proves recovery without launching or agreeing to a game (%s)", async fault => {
    const { run, calls, game } = fixture(fault);
    const result = await run();
    expect(result).toMatchObject({ scope: "docker-minecraft", declared: 160, parameters: 209, loggedOut: true,
      fileRestored: true, worldReloaded: false });
    expect(result.methods).toEqual([...new Set(game)].sort());
    expect(game).not.toContain("MinecraftModule/AcceptEULA");
    expect(game).not.toContain("Core/UpdateApplication");
    expect(game).not.toContain("Core/Start");
    expect(calls.includes("ADSModule/StartInstance")).toBe(fault === "");
    expect(calls.filter(m => m.endsWith("/DeleteInstance"))).toHaveLength(1);
  });

  it("checks a packaged game, one agreement, two boots, a restart and persistence", async () => {
    const { run, game } = fixture();
    const proof = await run(true);
    expect(proof.worldReloaded).toBe(true);
    expect(game.filter(m => m === "MinecraftModule/AcceptEULA")).toHaveLength(1);
    expect(game.filter(m => m === "Core/Start")).toHaveLength(2);
    expect(game.filter(m => m === "Core/Stop")).toHaveLength(2);
    expect(game.filter(m => m === "Core/Restart")).toHaveLength(1);
    expect(game.at(-1)).toBe("Core/Logout");
  });

  it.each(["capacity", "datastore", "refused", "lost-response", "foreign", "origin", "bad-grant",
    "wrong-id", "contract", "player", "readback", "agreement", "world", "logout", "reassigned", "delete-failed"])(
    "fails closed without a second create, grant or destructive retry (%s)", async fault => {
      const { run, calls, game } = fixture(fault);
      await expect(run(["agreement", "world"].includes(fault))).rejects.toThrow();
      const count = (name: string) => calls.filter(method => method === "ADSModule/" + name).length;
      expect(count("CreateInstance")).toBe(["capacity", "datastore"].includes(fault) ? 0 : 1);
      expect(count("ManageInstance")).toBeLessThanOrEqual(1);
      expect(count("DeleteInstance")).toBe(fault === "delete-failed" ? 1 : 0);
      if (["refused", "lost-response", "foreign"].includes(fault)) expect(count("StartInstance")).toBe(0);
      if (game.includes("Core/Login")) expect(game.at(-1)).toBe("Core/Logout");
      if (fault === "agreement") expect(game).not.toContain("Core/Start");
      if (fault === "world") expect(game).toContain("Core/Stop");
    });
});

it("routes the real SDK's manager metadata, sign-in, status and logout through the private Docker channel", async () => {
  const path = "../../../scripts/lib/amp-docker-driver.mjs";
  const { localFetch } = await import(path);
  const { AmpClient } = await import("../src/index.js");
  const id = randomUUID();
  const prefix = "/API/ADSModule/Servers/" + id + "/API/Core/";
  const calls: string[] = [];
  const exchange = async (line: string) => {
    const [route, headers, body] = JSON.parse(line);
    expect(route.startsWith(prefix)).toBe(true);
    const action = route.slice(prefix.length);
    calls.push(action);
    const grant = ["Login", "GetModuleInfo"].includes(action) ? undefined : "Bearer fixture-session";
    expect(headers.Authorization).toBe(grant);
    expect(JSON.parse(body)).not.toHaveProperty("SESSIONID");
    const response = action === "Login" ? { success: true, sessionID: "fixture-session" }
      : action === "GetModuleInfo" ? { ModuleName: "", AMPVersion: "" }
      : action === "GetStatus" ? { State: 0 } : {};
    return JSON.stringify([200, Buffer.from(JSON.stringify(response)).toString("base64")]);
  };
  const client = new AmpClient({ baseUrl: "http://127.0.0.1:8080", managedInstanceId: id,
    sessionTransport: "bearer", fetchImpl: localFetch(exchange) });
  await client.readPublic("Core/GetModuleInfo");
  await client.api.Core.Login({ username: "LabOwner", password: "", token: "fixture-only", rememberMe: false });
  await expect(client.api.ADSModule.GetInstances()).rejects.toThrow("does not belong");
  await client.executeOperation("Core/GetStatus", {}, undefined, "2026-12-13");
  await client.executeOperation("Core/Logout", {}, undefined, "2026-12-13");
  expect(client.getSessionId()).toBeUndefined();
  expect(calls).toEqual(["GetModuleInfo", "Login", "GetStatus", "Logout"]);
});
