import { afterEach, expect, it, vi } from "vitest";
import { AmpClient, type AmpOperation } from "@amp-manager/amp-client";
import { nativeGrants, nativePolicy } from "../src/native-policy.js";
import { executeNativeOperation, listNativeOperations, planNativeOperation } from "../src/native-tools.js";

afterEach(() => vi.unstubAllEnvs());

it("filters native methods by access and respects an explicit empty grant list", () => {
  vi.stubEnv("AMP_NATIVE_OPERATIONS", "  ");
  expect(nativeGrants(undefined).size).toBe(0);
  vi.stubEnv("AMP_NATIVE_OPERATIONS", "Core/GetConfigs ,Core/Stop");
  const allowed = nativeGrants(undefined);
  expect(Array.from(allowed)).toEqual(["Core/GetConfigs", "Core/Stop"]);
  expect(nativeGrants([]).size).toBe(0);
  expect(() => nativePolicy("Core/Unavailable" as AmpOperation)).toThrow("Missing AMP operation policy");
  const list = listNativeOperations({ access: "read" }, allowed);
  expect(list.data.operations).toHaveLength(12);
  expect(list.data.operations.every(entry => entry.access === "read")).toBe(true);
});

it("refuses a catalog with duplicate policy assignments at initialization", async () => {
  vi.resetModules();
  vi.doMock("@amp-manager/amp-client", () => ({
    AMP_OPERATIONS: ["ADSModule/GetDatastores"],
    ampOperationInfo: () => ({ operation: "ADSModule/GetDatastores" }),
  }));
  try {
    await expect(import("../src/native-policy.js")).rejects.toThrow("Duplicate AMP policy for ADSModule/GetDatastores");
  } finally {
    vi.doUnmock("@amp-manager/amp-client");
    vi.resetModules();
  }
});

it("rejects an extraneous confirmation and requires a client at planning and dispatch", async () => {
  const operation = "Core/GetStatus", grants = nativeGrants([]);
  const args = { operation, dryRun: false };
  expect(() => planNativeOperation({ ...args, confirm: operation }, grants, true)).toThrow("Confirmation");
  expect(() => planNativeOperation(args, grants, false)).toThrow("Configure AMP");
  const plan = planNativeOperation(args, grants, true);
  await expect(executeNativeOperation(plan, undefined, value => value)).rejects.toThrow("Configure AMP");
});

it("stops before an archive change if the target state could not be confirmed", async () => {
  const operation = "LocalFileBackupPlugin/RestoreBackup";
  const calls: string[] = [];
  const client = new AmpClient({ baseUrl: "http://peer.invalid", sessionId: "fixture", fetchImpl: async input => {
    calls.push(String(input).split("/API/").at(-1)!);
    return Response.json({ State: "unavailable" });
  } });
  const args = { operation, dryRun: false, confirm: operation, parameters: { BackupId: "archive" }, instanceId: "fixture" };
  const plan = planNativeOperation(args, nativeGrants([operation]), true);
  await expect(executeNativeOperation(plan, client, value => value)).rejects.toThrow("Could not confirm");
  expect(calls).toEqual(["Core/GetStatus"]);
});

it("bounds deeply nested read results and preserves the outer collection", async () => {
  const operation = "Core/GetAPISpec";
  let item: unknown = { Method: 1 };
  for (let index = 0; index < 36; index++) item = { child: item };
  const client = new AmpClient({ baseUrl: "http://peer.invalid", sessionId: "fixture",
    fetchImpl: async () => Response.json({ Core: { Example: item } }) });
  const plan = planNativeOperation({ operation, dryRun: false }, nativeGrants([operation]), true);
  const reply = await executeNativeOperation(plan, client, value => value);
  expect(reply).toMatchObject({ ok: true, data: { result: { Core: { Example: { child: {} } } } } });
  expect(JSON.stringify(reply.data)).toContain("[REDACTED]");
  expect(JSON.stringify(reply.data)).not.toContain("Method");
});
