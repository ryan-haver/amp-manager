import { describe, expect, it } from "vitest";
import { normalizeAmpBackup, normalizeAmpInstance, normalizeAmpSchedules, normalizeAppState, normalizeMetrics } from "../src/index.js";
import { guid } from "./native-fixtures.js";
import { json, stubClient } from "./review-helpers.js";

describe("AMP display and inventory compatibility", () => {
  it("handles an unknown text state and absent schedule aliases explicitly", () => {
    expect(normalizeAppState("provider-specific", false)).toBe("Stopped");
    expect(normalizeAppState("provider-specific")).toBe("Undefined");
    expect(normalizeAmpBackup({})).toMatchObject({ id: "", sizeBytes: 0 });
    expect(normalizeAmpSchedules([{ Id: "example", Enabled: null }])).toMatchObject([{ enabled: null, tasks: [] }]);
    expect(() => normalizeAmpSchedules(null)).toThrow("Invalid schedule inventory");
  });

  it("normalizes sparse metrics without inventing a measurement for an unknown field", () => {
    expect(normalizeMetrics({ Other: 0 })).toBeUndefined();
    expect(normalizeMetrics({
      CPU: { value: 4, max: 12, units: "cores" }, Memory: { Value: "bad", Max: "bad", percent: "bad" },
      Players: {}, fps: { rawValue: 35, maxValue: 50, Percent: 52 },
    })).toEqual({
      cpuUsage: { rawValue: 4, maxValue: 12, percent: 33.33, units: "cores" },
      memoryUsage: { rawValue: 0, maxValue: 0, percent: 0, units: "MB" },
      activeUsers: { rawValue: 0, maxValue: 0, percent: 0, units: "Players" },
      tpsOrFps: { rawValue: 35, maxValue: 50, percent: 52, units: "TPS" },
    });
  });

  it("uses the target defaults only for fields missing from the instance", () => {
    const defaults = { targetId: "target", ip: "127.0.0.2" };
    const info = normalizeAmpInstance({ Id: "test", Port: "n/a", running: true,
      DeploymentArgs: "GenericModule.App.DisplayName=Test game;FileManagerPlugin.SFTP.SFTPPortNumber=2222;" }, defaults);
    expect(info).toMatchObject({ ...defaults, instanceId: "test", port: 0, sftpPort: 2222,
      moduleDisplayName: "Test game", applicationName: "Test game", running: true });
    expect(normalizeAmpInstance({ id: "other", targetId: "parent", ip: "127.0.0.3", state: 0, running: true }, defaults))
      .toMatchObject({ instanceId: "other", targetId: "parent", ip: "127.0.0.3", appState: "Stopped", running: false });
    expect(normalizeAmpInstance({})).toMatchObject({ instanceId: "", targetId: "local" });
  });

  it("keeps nested targets and flat rows separate and ignores missing rows", async () => {
    const rows = [null, { id: "parent", ip: "127.0.0.5", Instances: [{ id: "first" }, null] },
      { AvailableInstances: [{ id: "second" }] }, { InstanceID: "third", TargetID: "another" }];
    const { client } = stubClient(() => json({ result: rows }));
    expect(await client.listInstances()).toMatchObject([
      { instanceId: "first", targetId: "parent", ip: "127.0.0.5" },
      { instanceId: "second", targetId: "local" },
      { instanceId: "third", targetId: "another" },
    ]);
  });

  it.each(["Result", "result"])("uses the same validated %s payload even with extra metadata", async key => {
    const body = (value: unknown) => json({ [key]: value, elapsed: 3, note: "fixture" });
    const { client } = stubClient(c => {
      if (c.endpoint === "Core/GetStatus") return body({ State: 20 });
      if (c.endpoint === "ADSModule/GetInstances") return body([{ InstanceID: "test" }]);
      if (c.endpoint.endsWith("ReadFileChunk")) return json({ [key]: { Data: "YQ==", bytesRead: 1 },
        Status: true, Reason: null, elapsed: 4 });
      return body([{ Filename: "fixture", IsDirectory: true }]);
    });
    expect(await client.listInstances()).toMatchObject([{ instanceId: "test" }]);
    expect(await client.getStatus()).toMatchObject({ appState: "Ready", running: true });
    expect(await client.listDirectory("")).toMatchObject([{ Filename: "fixture", IsDirectory: true }]);
    expect(await client.readFileChunk("test")).toMatchObject({ base64Data: "YQ==", bytesRead: 1 });
    expect(await client.api.ADSModule.GetInstances()).toEqual([{ InstanceID: "test" }]);
    expect(await client.api.Core.GetStatus()).toEqual({ State: 20 });
    expect(await client.api.FileManagerPlugin.GetDirectoryListing({ Dir: "" }))
      .toEqual([{ Filename: "fixture", IsDirectory: true }]);
    expect(await client.api.FileManagerPlugin.ReadFileChunk({ Filename: "test", Offset: 0, ChunkSize: 1 }))
      .toMatchObject({ Status: true, Result: "YQ==" });
  });

  it("refuses conflicting result fields before exposing inventories, status or chunks", async () => {
    const { client } = stubClient(c => {
      if (c.endpoint === "Core/GetStatus") return json({ Result: { State: 0 }, result: { State: 20 } });
      if (c.endpoint === "Core/SetConfigs") return json({ Status: true, Result: true, result: false });
      if (c.endpoint.endsWith("ReadFileChunk")) return json({ Status: true, Result: "YQ==", result: "Yg==" });
      return json({ Result: [], result: [{ Filename: "file", IsDirectory: true }] });
    });
    for (const read of [
      () => client.getStatus(), () => client.api.Core.GetStatus(), () => client.listInstances(),
      () => client.listDirectory(""), () => client.readFileChunk("a"), () => client.setConfigs({ Name: "a" }),
    ]) await expect(read()).rejects.toThrow("Conflicting AMP result");
    expect(await stubClient(() => json({ Result: [], result: [] })).client.listInstances()).toEqual([]);
  });

  it("prefers the verified action payload when the envelope also contains a chunk-shaped field", async () => {
    const { client } = stubClient(() => json({ Status: true, Result: "YQ==", Base64Data: "ignored", BytesRead: 1 }));
    const request = { Filename: "f", Offset: 0, ChunkSize: 1 };
    expect(await client.api.FileManagerPlugin.ReadFileChunk(request)).toMatchObject({ Status: true, Result: "YQ==" });
    expect(await client.readFileChunk("f")).toMatchObject({ base64Data: "YQ==", bytesRead: 1 });
  });

  it("rejects a non-list instead of reporting an empty manager or file inventory", async () => {
    const { client } = stubClient(() => json({ result: {}, elapsed: 4 }));
    await expect(client.listInstances()).rejects.toThrow("Expected AMP result array");
    await expect(client.listDirectory("")).rejects.toThrow("Expected AMP result array");
  });

  const create = { module: "Minecraft", instanceName: "name", friendlyName: "Title", portNumber: 25565 };
  it("resolves a single parent GUID on flat inventory rows", async () => {
    const { client, calls } = stubClient(c => c.endpoint === "ADSModule/GetInstances"
      ? json([null, { InstanceID: "flat-without-a-target" }, { TargetId: guid }, { targetId: guid }]) : json({ Status: true }));
    expect(await client.createInstance(create)).toMatchObject({ targetAdsInstance: guid });
    expect(calls.map(c => c.endpoint)).toEqual(["ADSModule/GetInstances", "ADSModule/CreateInstance"]);
    expect(calls[1].body.TargetADSInstance).toBe(guid);
  });

  it("never creates an instance when several targets lack a usable identifier", async () => {
    const { client, calls } = stubClient(() => json([{ Instances: [] }, { AvailableInstances: [null] }]));
    await expect(client.createInstance(create)).rejects.toThrow(/2 targets.*none with a GUID/);
    expect(calls.map(c => c.endpoint)).toEqual(["ADSModule/GetInstances"]);
  });

  it("reads old and new backup sizes and distinguishes a bad response from no backups", async () => {
    expect(normalizeAmpBackup({ ID: "a", Size: 24 })).toMatchObject({ id: "a", sizeBytes: 24 });
    expect(normalizeAmpBackup({ BackupID: "b", FileSize: "6" })).toMatchObject({ id: "b", sizeBytes: 6 });
    expect(normalizeAmpBackup({ id: "c", sizeBytes: "0", TotalSizeBytes: 150 })).toMatchObject({ id: "c", sizeBytes: 0 });
    expect(normalizeAmpBackup({ TotalSizeBytes: "65" })).toMatchObject({ id: "", sizeBytes: 65 });
    const { client } = stubClient(() => json({ Result: { warning: true } }));
    await expect(client.listBackups()).rejects.toThrow("Invalid backup listing");
  });

  it("normalizes schedule and task aliases without deciding a missing enable flag", () => {
    expect(normalizeAmpSchedules({ triggers: [{ id: "x", type: "Timed", description: "timer", tasks: [
      "text", { Name: "name" }, { Description: "note" }, {},
    ] }] })).toEqual([{ id: "x", description: "timer", type: "cron", enabled: null, tasks: ["text", "name", "note", ""] }]);
    expect(normalizeAmpSchedules({ Triggers: [{ TriggerId: "a", Type: "Event", IsEnabled: "TrUe", Tasks: [] }] }))
      .toEqual([{ id: "a", description: "", type: "event", enabled: true, tasks: [] }]);
    for (const task of [null, 1, { Name: 1 }]) {
      expect(() => normalizeAmpSchedules([{ Id: "a", Tasks: [task] }])).toThrow("Invalid schedule inventory");
    }
  });

  it.each([
    { state: "Stopped", running: true, uptime: "0" },
    { AppState: 0, Running: true, Uptime: 0 },
    { appState: "0", Running: false, uptime: 0 },
  ])("prefers the application state over the manager process in status replies", async row => {
    const { client } = stubClient(() => json({ result: row }));
    expect(await client.getStatus()).toMatchObject({ appState: "Stopped", running: false, uptime: "0" });
  });

  it("preserves console metadata, drops empty events and omits an absent cursor", async () => {
    const { client } = stubClient(() => json({ result: { entries: [null, {},
      { timestamp: "time", source: "fixture", type: "debug", contents: "hello" }] } }));
    const result = await client.getConsoleUpdates();
    expect(result).toEqual({ entries: [
      { timestamp: "", source: "Server", type: "Info", contents: "" },
      { timestamp: "time", source: "fixture", type: "debug", contents: "hello" },
    ], lastTimestamp: "time" });
    const blank = stubClient(() => json({ result: null })).client;
    expect(await blank.getConsoleUpdates()).toEqual({ entries: [] });
    const empty = stubClient(() => json({ Other: [] })).client;
    expect(await empty.getConsoleUpdates()).toEqual({ entries: [] });
    expect(await empty.getConfigs([])).toEqual([]);
  });

  it.each(["IsSymlink", "IsSymbolicLink", "IsLink", "LinkTarget", "isSymlink", "isSymbolicLink", "isLink", "linkTarget"])(
    "retains the %s link hint without exposing the target", async field => {
      const value = field.toLowerCase().endsWith("target") ? "private-target" : true;
      const { client } = stubClient(() => json([
        { Filename: "data", IsDirectory: true, IsSymlink: false, [field]: value },
        { Filename: "ordinary", IsDirectory: true, [field]: false },
      ]));
      const listing = await client.listDirectory("");
      expect(listing[0].IsSymlink).toBe(true);
      expect(listing[1]).not.toHaveProperty("IsSymlink");
      expect(JSON.stringify(listing)).not.toContain("private-target");
    },
  );

  it("reads legacy listing, size and chunk fields, and passes only the chosen folder to trash", async () => {
    const { client, calls } = stubClient(c => {
      if (c.endpoint.endsWith("/GetDirectoryListing")) return json([
        { Name: "a", isDirectory: false, Size: 3 }, { filename: "b", isDirectory: true }]);
      if (c.endpoint.endsWith("/ReadFileChunk")) return json({ Status: true, Result: { base64Data: "YWJj", bytesRead: 3, totalBytes: 9 } });
      return json({ Status: true });
    });
    expect(await client.listDirectory("test///")).toMatchObject([
      { Filename: "a", SizeBytes: 3, VirtualPath: "test/a" }, { Filename: "b", IsDirectory: true, VirtualPath: "test/b" }]);
    expect(await client.readFileChunk("test/a")).toMatchObject({ base64Data: "YWJj", bytesRead: 3, totalBytes: 9 });
    await client.trashDirectory("test", "local");
    expect(calls[2]).toMatchObject({ endpoint: "FileManagerPlugin/TrashDirectory", body: { DirectoryName: "test" } });
    expect(calls[2].url).toContain("/API/ADSModule/Servers/local/API/");
  });
});
