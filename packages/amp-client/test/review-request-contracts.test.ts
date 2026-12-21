import fs from "node:fs";
import { describe, expect, it } from "vitest";
import { AmpApiError } from "../src/index.js";
import { json, params, stubClient, type RecordedCall } from "./review-helpers.js";

interface SpecParameter { Name: string; TypeName: string; Optional: boolean }
const spec = JSON.parse(
  fs.readFileSync(new URL("../../../config/AMP_API_Spec.json", import.meta.url), "utf8")
) as Record<string, Record<string, { Parameters: SpecParameter[]; ReturnTypeName: string }>>;

const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TARGET = "6f0d1c1e-2b3a-4c5d-8e9f-0a1b2c3d4e5f";
const OTHER_TARGET = "0f8fad5b-d9cb-469f-a165-70867728950e";

/** Every sent key is declared, every required parameter is present, and every Guid parameter holds a GUID. */
function expectMatchesSpec(call: RecordedCall): void {
  const [moduleName, method] = call.endpoint.split("/");
  const declared = spec[moduleName][method].Parameters;
  const sent = params(call);
  expect(Object.keys(sent).filter((key) => !declared.some((p) => p.Name === key))).toEqual([]);
  expect(declared.filter((p) => !p.Optional && !(p.Name in sent)).map((p) => p.Name)).toEqual([]);
  for (const p of declared) if (p.TypeName === "Guid" && p.Name in sent) expect(sent[p.Name]).toMatch(GUID);
}

describe("review #9.2: Core/SetTriggerEnabled parameters", () => {
  it("sends the declared Id/Enabled names", async () => {
    const { client, calls } = stubClient(() => json({ Status: true }));
    await client.setTriggerEnabled(OTHER_TARGET, false, "srv");
    expect(params(calls[0])).toEqual({ Id: OTHER_TARGET, Enabled: false });
    expectMatchesSpec(calls[0]);
  });

  it("passes non-GUID trigger ids through unchanged", async () => {
    const { client, calls } = stubClient(() => json({ Status: true }));
    await client.setTriggerEnabled("sched-backup-demo", true, "srv");
    expect(params(calls[0])).toEqual({ Id: "sched-backup-demo", Enabled: true });
  });
});

describe("review #9.3: ADSModule/CreateInstance request", () => {
  const base = { module: "Minecraft", instanceName: "NeoForge01", friendlyName: "NeoForge 1.21", portNumber: 25566 };
  const targets = (...rows: unknown[]) => (call: RecordedCall) =>
    call.endpoint === "ADSModule/GetInstances" ? json(rows) : json({ Status: true });

  it("uses disposable credentials when neither administrator field was configured", async () => {
    const { client, calls } = stubClient(call => json({ Status: true, Reason: String(call.body.AdminPassword) }));
    const result = await client.createInstance({ ...base, targetAdsInstance: TARGET });
    expectMatchesSpec(calls[0]);
    expect(params(calls[0])).toMatchObject({ AdminUsername: expect.stringMatching(/^amp[a-f\d]{12}$/),
      AdminPassword: expect.stringMatching(/^[\w-]{32}!aA1$/), AutoConfigure: false });
    expect(result.result).toEqual({ Status: true });
    expect(calls).toHaveLength(1);
  });

  it.each([{ adminUsername: "", adminPassword: "" }, { adminUsername: "owner" }, { adminPassword: "private" }])(
    "rejects empty or incomplete credentials before dispatch", async settings => {
      const { client, calls } = stubClient(() => json({ Status: true }));
      await expect(client.createInstance({ ...base, ...settings, targetAdsInstance: TARGET })).rejects.toThrow(/non-empty|both administrator/);
      expect(calls).toHaveLength(0);
    });

  it.each([200, 400, 403])("redacts echoed credentials in an HTTP %i exception and never replays creation", async status => {
    const { client, calls } = stubClient(call => json({ Title: "Argument", Message: "Invalid AdminUsername " + call.body.AdminPassword }, status));
    const error = await client.createInstance({ ...base, targetAdsInstance: TARGET }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(AmpApiError);
    expect(error).toMatchObject({ details: { creationFailure: status === 403 ? "creation-permission" : "creation-admin-username" } });
    expect(calls).toHaveLength(1);
    expect(String(error) + JSON.stringify(error)).not.toContain(String(calls[0].body.AdminPassword));
  });

  it("sends only declared parameters, real GUIDs, AutoConfigure=false and no LicenceKey", async () => {
    const { client, calls, count } = stubClient(() => json({ Status: true, Reason: "" }));
    const result = await client.createInstance({
      ...base,
      targetAdsInstance: TARGET,
      licenceKey: "ignored-licence",
      ipBinding: "10.0.0.5",
      adminUsername: "owner",
      adminPassword: "pw",
      provisionSettings: { "MinecraftModule.Java.MaxHeapSizeMB": "8192" },
      startOnBoot: true,
    });

    expect(count("ADSModule/GetInstances")).toBe(0);
    expect(calls).toHaveLength(1);
    expectMatchesSpec(calls[0]);
    const sent = params(calls[0]);
    expect(sent).not.toHaveProperty("LicenceKey");
    expect(JSON.stringify(sent)).not.toContain("ignored-licence");
    expect(sent).toEqual({
      TargetADSInstance: TARGET,
      NewInstanceId: expect.stringMatching(GUID),
      Module: "Minecraft",
      InstanceName: "NeoForge01",
      FriendlyName: "NeoForge 1.21",
      IPBinding: "10.0.0.5",
      PortNumber: 25566,
      AdminUsername: "owner",
      AdminPassword: "pw",
      ProvisionSettings: { "MinecraftModule.Java.MaxHeapSizeMB": "8192" },
      AutoConfigure: false,
      StartOnBoot: true,
    });
    expect(result).toEqual({
      instanceId: sent.NewInstanceId,
      targetAdsInstance: TARGET,
      autoConfigure: false,
      result: { Status: true, Reason: "" },
    });
  });

  it("honours newInstanceId and autoConfigure, and generates a fresh id per call otherwise", async () => {
    const { client, calls } = stubClient(() => json({ Status: true }));
    const explicit = await client.createInstance({ ...base, targetAdsInstance: TARGET, newInstanceId: OTHER_TARGET, autoConfigure: true });
    expect(params(calls[0])).toMatchObject({ NewInstanceId: OTHER_TARGET, AutoConfigure: true });
    expect(explicit).toMatchObject({ instanceId: OTHER_TARGET, autoConfigure: true });

    const first = await client.createInstance({ ...base, targetAdsInstance: TARGET });
    const second = await client.createInstance({ ...base, targetAdsInstance: TARGET });
    expect(first.instanceId).toMatch(GUID);
    expect(second.instanceId).toMatch(GUID);
    expect(first.instanceId).not.toBe(second.instanceId);
  });

  it.each([
    ["omitted", undefined],
    ["empty", ""],
    ["'Local'", "Local"],
  ])("resolves an %s target from the single ADS target listed by GetInstances", async (_name, targetAdsInstance) => {
    const { client, calls } = stubClient(
      targets({ InstanceID: TARGET, FriendlyName: "Controller", AvailableInstances: [{ InstanceID: OTHER_TARGET, TargetID: TARGET, InstanceName: "ADS01" }] })
    );
    const result = await client.createInstance({ ...base, targetAdsInstance });
    expect(calls.map((call) => call.endpoint)).toEqual(["ADSModule/GetInstances", "ADSModule/CreateInstance"]);
    expect(params(calls[1]).TargetADSInstance).toBe(TARGET);
    expectMatchesSpec(calls[1]);
    expect(result.targetAdsInstance).toBe(TARGET);
  });

  it.each([
    ["an InstanceId-cased GUID next to a numeric Id", { Id: 1, InstanceId: TARGET, AvailableInstances: [] }],
    ["only the TargetID reported by its instances", { Id: 1, AvailableInstances: [{ InstanceID: OTHER_TARGET, TargetID: TARGET }] }],
  ])("resolves a single target identified by %s", async (_name, row) => {
    const { client, calls } = stubClient(targets(row));
    await client.createInstance(base);
    expect(params(calls[1]).TargetADSInstance).toBe(TARGET);
  });

  it.each([
    ["several targets are listed", [{ InstanceID: TARGET, AvailableInstances: [] }, { InstanceID: OTHER_TARGET, AvailableInstances: [] }], /listed 2 targets.*target ADS instance GUID/],
    ["no target is listed", [], /listed no target.*target ADS instance GUID/],
    ["the only target has no GUID", [{ Id: 1, AvailableInstances: [] }], /has no GUID.*target ADS instance GUID/],
  ])("refuses to guess when %s", async (_name, rows, message) => {
    const { client, count } = stubClient(targets(...rows));
    const error = await client.createInstance(base).catch((err: unknown) => err);
    expect(error).toBeInstanceOf(AmpApiError);
    expect(error).toMatchObject({ endpoint: "ADSModule/CreateInstance" });
    expect((error as AmpApiError).message).toMatch(message);
    expect(count("ADSModule/CreateInstance")).toBe(0);
  });

  it("rejects a non-GUID target name or instance id before any request", async () => {
    const { client, calls } = stubClient(() => json({ Status: true }));
    await expect(client.createInstance({ ...base, targetAdsInstance: "node-2" })).rejects.toThrow(/'node-2' is not a GUID/);
    await expect(client.createInstance({ ...base, targetAdsInstance: TARGET, newInstanceId: "NeoForge01" })).rejects.toThrow(/newInstanceId 'NeoForge01' is not a GUID/);
    expect(calls).toHaveLength(0);
  });
});

describe("review: FileManagerPlugin/RenameFile wrapper", () => {
  it("sends the declared Filename/NewFilename names and only accepts a sibling basename", async () => {
    const { client, calls } = stubClient(() => json({ Status: true }));
    await client.renameFile("mods/old.jar", "old.jar.disabled", "srv");
    expect(calls[0].endpoint).toBe("FileManagerPlugin/RenameFile");
    expect(params(calls[0])).toEqual({ Filename: "mods/old.jar", NewFilename: "old.jar.disabled" });
    expectMatchesSpec(calls[0]);
    for (const bad of ["", "..", "sub/new.jar", "..\\new.jar"]) {
      await expect(client.renameFile("mods/old.jar", bad, "srv")).rejects.toThrow(/basename/);
    }
    expect(calls).toHaveLength(1);
  });

  it("treats the response as an ActionResult", async () => {
    await expect(stubClient(() => json({})).client.renameFile("a", "b", "srv")).rejects.toThrow(/ActionResult status/);
    const err = await stubClient(() => json({ Status: false, Reason: "File in use" })).client.renameFile("a", "b", "srv").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AmpApiError);
    expect((err as AmpApiError).message).toBe("AMP operation failed on FileManagerPlugin/RenameFile");
    expect((err as AmpApiError).message).not.toContain("File in use");
  });
});

describe("review #27: getSchedules trigger classification", () => {
  it("classifies event triggers before time-based ones", async () => {
    const types = ["RuntimeEvent", "OneTimeEvent", "EventTrigger", "SimpleTimeInterval", "TimeIntervalTrigger", "Cron", "IntervalTrigger"];
    const { client } = stubClient(() =>
      json({ PopulatedTriggers: types.map((TriggerType, index) => ({ Id: `t${index}`, Description: TriggerType, TriggerType, Enabled: true, Tasks: [] })) })
    );
    const classified = Object.fromEntries((await client.getSchedules("srv")).map((trigger) => [trigger.description, trigger.type]));
    expect(classified).toEqual({
      RuntimeEvent: "event",
      OneTimeEvent: "event",
      EventTrigger: "event",
      SimpleTimeInterval: "cron",
      TimeIntervalTrigger: "cron",
      Cron: "cron",
      IntervalTrigger: "interval",
    });
  });
});
