import { describe, expect, it } from "vitest";
import { AmpApiError, type AmpClient } from "../src/index.js";
import { json, stubClient, text } from "./review-helpers.js";

const hello = Buffer.from("hello").toString("base64");
const run = <T>(body: unknown, call: (client: AmpClient) => Promise<T>) => call(stubClient(() => json(body)).client);
const failure = async (promise: Promise<unknown>) => promise.then(() => undefined, (err: unknown) => err);

describe("AMP 2.8 controller exceptions with HTTP 200", () => {
  it("rejects bare and wrapped exceptions without disclosing their contents", async () => {
    for (const StackTrace of ["private-trace", null]) {
      const fault = { Title: "private-title", Message: "private-error", StackTrace };
      for (const body of [fault, { result: fault }, { Result: fault }, { Status: true, Result: fault }]) {
        for (const call of [
          (client: AmpClient) => client.api.StorePlugin.SearchStore({ StoreName: "test", SearchQuery: "x" }),
          (client: AmpClient) => client.callApi("StorePlugin/SearchStore"),
        ]) {
          const error = await failure(run(body, call));
          expect(error).toBeInstanceOf(AmpApiError);
          expect((error as Error).message).toBe("AMP returned an exception on StorePlugin/SearchStore");
          expect(JSON.stringify(error)).not.toContain("private-");
        }
      }
      const wrapped = { Status: true, Result: fault };
      await expect(run(wrapped, client => client.api.Core.ActivateAMPLicence({ LicenceKey: "sample", QueryOnly: true })))
        .rejects.toThrow("AMP returned an exception on Core/ActivateAMPLicence");
    }
  });

  it("accepts normal objects with a title and message", async () => {
    const value = { Title: "Example", Message: "Hello" };
    await expect(run(value, client => client.api.Core.GetModuleInfo({}))).resolves.toEqual(value);
  });

  it("checks store page rows and totals while allowing an omitted total", async () => {
    const read = (client: AmpClient) => client.api.StorePlugin.SearchStore({ StoreName: "test", SearchQuery: "x" });
    for (const page of [{ Records: [] }, { Records: [{ Id: "a" }], TotalCount: 1 }, { Records: [], TotalCount: 2 }]) {
      await expect(run(page, read)).resolves.toEqual(page);
    }
    for (const invalid of [false, {}, { Records: {} }, { Records: [null] }, { Records: [], TotalCount: 0.5 },
      { Records: [{}], TotalCount: 0 }]) {
      await expect(run(invalid, read)).rejects.toThrow("Invalid PagedRecords<JObject> response");
    }
  });
});

const mutations: Array<[string, (client: AmpClient) => Promise<unknown>]> = [
  ["LocalFileBackupPlugin/TakeBackup", (client) => client.takeBackup({ title: "t", description: "d", instanceId: "srv" })],
  ["LocalFileBackupPlugin/RestoreBackup", (client) => client.restoreBackup("bkp", "srv")],
  ["LocalFileBackupPlugin/DeleteBackup", (client) => client.deleteBackup("bkp", "srv")],
  ["ADSModule/DeleteInstance", (client) => client.deleteInstance("old")],
  ["FileManagerPlugin/WriteFileChunk", (client) => client.writeFileChunk("f", "AAAA", 0, "srv")],
  ["FileManagerPlugin/ReadFileChunk", (client) => client.readFileChunk("f", 0, 5, "srv")],
  ["Core/Start", (client) => client.startInstance("srv")],
  ["Core/SetConfigs", (client) => client.setConfigs({ a: "b" }, "srv")],
];

describe("review #9.4: wrapped failures throw on every endpoint", () => {
  it.each(mutations)("%s rejects {result:{Status:false}} and {Result:{Status:false}}", async (endpoint, call) => {
    for (const body of [
      { result: { Status: false, Reason: "No space left" } },
      { Result: { Status: false, Reason: "No space left" } },
      { Status: false, Reason: "No space left" },
    ]) {
      const error = await failure(run(body, call));
      expect(error).toBeInstanceOf(AmpApiError);
      expect(error).toMatchObject({ endpoint, statusCode: 200 });
      expect((error as AmpApiError).message).toBe(`AMP operation failed on ${endpoint}`);
      expect((error as AmpApiError).message).not.toContain("No space left");
      expect((error as AmpApiError).details).toBeUndefined();
    }
  });

  it("does not mistake an ActionResult<T> payload for a failure", async () => {
    // Outer Status is authoritative; Result is the payload, whatever fields it has.
    await expect(run({ Status: true, Result: { Status: false, Id: "bkp-1" } }, mutations[0][1])).resolves.toEqual({ Status: false, Id: "bkp-1" });
  });
});

describe("review #9.4: one lower-case {result: X} envelope is unwrapped before validation", () => {
  it("accepts wrapped ActionResults", async () => {
    await expect(run({ result: { Status: true } }, (client) => client.startInstance("srv"))).resolves.toEqual({ Status: true });
    await expect(run({ result: { Status: true } }, (client) => client.writeFileChunk("f", "AAAA", 0, "srv"))).resolves.toEqual({ Status: true });
  });

  it("keeps the AmpFileChunkResult shape for every accepted ReadFileChunk response", async () => {
    for (const body of [
      { Status: true, Result: hello, Reason: null },
      { result: { Status: true, Result: hello, Reason: null } },
      { Base64Data: hello, BytesRead: 5 },
      { result: { Base64Data: hello, BytesRead: 5 } },
      { Status: true, Result: { Base64Data: hello, BytesRead: 5 } },
    ]) {
      const chunk = await run(body, (client) => client.readFileChunk("f", 0, 5, "srv"));
      expect(chunk).toMatchObject({ base64Data: hello, bytesRead: 5 });
      expect(Object.keys(chunk).sort()).toEqual(["base64Data", "bytesRead", "raw"]);
    }
  });

  it("still rejects a chunk without a status or with a wrong byte count", async () => {
    await expect(run({ Result: hello }, (client) => client.readFileChunk("f", 0, 5, "srv"))).rejects.toThrow(/ActionResult status/);
    await expect(run({ result: { Base64Data: hello, BytesRead: 4 } }, (client) => client.readFileChunk("f", 0, 5, "srv"))).rejects.toThrow(/byte count/);
  });

  it("unwraps wrapped status, listing and instance payloads", async () => {
    await expect(run({ result: { State: 20 } }, (client) => client.getStatus("srv"))).resolves.toMatchObject({ appState: "Ready" });
    await expect(run({ result: [{ Filename: "mods", IsDirectory: true }] }, (client) => client.listDirectory("", "srv"))).resolves.toHaveLength(1);
    await expect(run({ result: { State: "banana" } }, (client) => client.getStatus("srv"))).rejects.toThrow(/lifecycle state/);
  });

  it("leaves void and unspecified endpoints tolerant of an empty wrapper", async () => {
    await expect(run({ result: null }, (client) => client.stopInstance("srv"))).resolves.toBeNull();
    await expect(run({ result: null }, (client) => client.startInstance("srv"))).rejects.toThrow(/ActionResult status/);
  });
});

describe("review #9.4: endpoints outside the ActionResult contract stay unconstrained", () => {
  it("accepts a RunningTask from ADSModule/DeleteInstance", async () => {
    const task = { Id: "0f8fad5b-d9cb-469f-a165-70867728950e", Name: "Deleting instance", State: 1 };
    await expect(run(task, (client) => client.deleteInstance("old"))).resolves.toEqual(task);
  });

  it("accepts status-less LocalFileBackupPlugin results (not described by the bundled spec)", async () => {
    await expect(run({}, (client) => client.deleteBackup("bkp", "srv"))).resolves.toEqual({});
    await expect(run({ Id: "bkp-2" }, (client) => client.takeBackup({ title: "t", description: "d" }))).resolves.toEqual({ Id: "bkp-2" });
  });
});

describe("review #9.4: Core/SetConfigs returns Boolean", () => {
  const set = (client: AmpClient) => client.setConfigs({ "Core.Meta.Name": "x" }, "srv");

  it.each([["false", false], ["{result:false}", { result: false }], ["{Result:false}", { Result: false }]])("rejects %s", async (_name, body) => {
    const error = await failure(run(body, set));
    expect(error).toBeInstanceOf(AmpApiError);
    expect(error).toMatchObject({ endpoint: "Core/SetConfigs" });
    expect((error as AmpApiError).message).toBe("AMP configuration update failed");
  });

  it.each([["true", true], ["{result:true}", { result: true }], ["{Result:true}", { Result: true }]])("accepts %s", async (_name, body) => {
    await expect(run(body, set)).resolves.toBe(true);
  });
});

describe("review #9.4: HTTP status is honoured before JSON parsing", () => {
  it("reports a non-JSON error page by its HTTP status", async () => {
    const { client, count, logins } = stubClient(() => text("<html>Bad Gateway</html>", 502));
    const error = await failure(client.startInstance("srv"));
    expect(error).toBeInstanceOf(AmpApiError);
    expect(error).toMatchObject({ statusCode: 502, endpoint: "Core/Start" });
    expect((error as AmpApiError).message).toBe("AMP API error (502) on Core/Start");
    expect(count("Core/Start")).toBe(1);
    expect(logins()).toBe(0);
  });

  it("still rejects a non-JSON 2xx body as invalid JSON", async () => {
    const error = await failure(stubClient(() => text("<html>proxy login</html>")).client.startInstance("srv"));
    expect(error).toBeInstanceOf(AmpApiError);
    expect((error as AmpApiError).message).toBe("Invalid JSON response on Core/Start");
  });

  it("raises contract violations as AmpApiError with the endpoint attached", async () => {
    for (const [body, call, endpoint, message] of [
      [{}, (client: AmpClient) => client.startInstance("srv"), "Core/Start", /ActionResult status/],
      [{ Status: true }, (client: AmpClient) => client.readFileChunk("f", 0, 5, "srv"), "FileManagerPlugin/ReadFileChunk", /chunk payload/],
      [[{ Filename: "world", IsDirectory: "false" }], (client: AmpClient) => client.listDirectory("", "srv"), "FileManagerPlugin/GetDirectoryListing", /entry fields/],
    ] as const) {
      const error = await failure(run<unknown>(body, call));
      expect(error).toBeInstanceOf(AmpApiError);
      expect(error).toMatchObject({ endpoint, statusCode: 200 });
      expect((error as AmpApiError).message).toMatch(message);
    }
  });
});
