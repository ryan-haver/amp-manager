import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Ajv } from "ajv";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AmpClient, AMP_OPERATIONS, AMP_REVISED_OPERATIONS, ampOperationInfo } from "@amp-manager/amp-client";
import { ActionLedger } from "@amp-manager/orchestrator";
import { acquireInstanceOperation } from "@amp-manager/sync-engine";
import { answer, controllerCases, minecraftCases, guid, paramsFor, resultFor, specCases } from "../../amp-client/test/native-fixtures.js";
import { fixtureOperations as cases } from "../../amp-client/test/native-peer.js";
import { AmpMcpDispatcher } from "../src/index.js";
import { nativePolicy } from "../src/native-policy.js";

const baseUrl = "http://amp.fixture.invalid";
const permitted = AMP_OPERATIONS.filter(name => nativePolicy(name).access !== "client");
const contracts = [
  ...cases.map(row => ({ ...row, contract: "bundled" })),
  ...controllerCases.filter(row => AMP_REVISED_OPERATIONS.some(op => op === row.operation)).map(row => ({
    operation: row.operation, returns: row.ReturnTypeName, contract: "2026-12-12",
    parameters: paramsFor(row.Parameters, row.operation === "Core/CreateUser"),
  })),
  ...minecraftCases.filter(row => AMP_REVISED_OPERATIONS.some(op => op === row.operation)).map(row => ({
    operation: row.operation, returns: row.ReturnTypeName, contract: "2026-12-13",
    parameters: paramsFor(row.Parameters, row.operation === "Core/CreateUser"),
  })),
] as const;
const secret = "private-fixture-should-never-appear";
type Row = Record<string, unknown>;
function fixture(grants: readonly string[] = [], handler?: (endpoint: string) => Response | Promise<Response>, ledger = new ActionLedger()) {
  const calls: { endpoint: string; body: Row; authorization: string | null }[] = [];
  const ampClient = new AmpClient({ baseUrl, sessionId: "fixture", fetchImpl: async (url, init) => {
    const endpoint = String(url).split("/API/").at(-1)!;
    calls.push({ endpoint, body: JSON.parse(String(init?.body)), authorization: new Headers(init?.headers).get("authorization") });
    if (handler) return handler(endpoint);
    if (endpoint === "Core/GetStatus") return answer({ State: "Stopped" });
    return answer(resultFor(endpoint, ampOperationInfo(endpoint).returns));
  } });
  const mcp = new AmpMcpDispatcher({ nativeOperations: grants, ampClient, actionLedger: ledger });
  const call = (args: Row) => mcp.callTool<Row>("amp_api_call", args);
  return { mcp, call, calls, ledger };
}
afterEach(() => vi.unstubAllEnvs());

describe("native MCP coverage", () => {
  it("publishes a usable parameter schema for each method, including enum constraints and required nullable fields", async () => {
    const ajv = new Ajv({ strict: false });
    const { mcp, calls } = fixture();
    for (const { operation, parameters } of cases) {
      const descriptor = await mcp.callTool<{ operations: { parameterSchema: object }[] }>("amp_api_catalog", { operation });
      const schema = descriptor.data.operations[0].parameterSchema;
      const validate = ajv.compile(schema);
      const fields = specCases.find(row => row.operation === operation)?.Parameters;
      const full = fields ? paramsFor(fields) : parameters;
      expect(validate(full), operation).toBe(true);
      expect(validate(parameters), operation).toBe(true);
      expect(validate({ ...full, UnknownField: "example" }), operation).toBe(false);
      for (const field of fields ?? []) {
        const partial = { ...full } as Row; delete partial[field.Name];
        expect(validate(partial), operation + "/" + field.Name).toBe(field.Optional);
        const localAdmin = operation === "ADSModule/CreateInstance" && ["AdminUsername", "AdminPassword"].includes(field.Name);
        expect(validate({ ...full, [field.Name]: null }), operation + "/" + field.Name).toBe(field.TypeName.startsWith("Nullable<"));
        if (localAdmin) {
          expect(validate({ ...full, [field.Name]: "" }), field.Name).toBe(false);
          expect(validate({ ...full, AdminUsername: null, AdminPassword: null })).toBe(true);
        }
        if (field.ParamEnumValues) expect(validate({ ...full, [field.Name]: 999 })).toBe(false);
      }
    }
    expect(calls).toEqual([]);
  });

  it("separates controller and plugin coverage and exposes exact parameters and restrictions offline", async () => {
    const { mcp, calls } = fixture();
    const list = async (args: Row) => (await mcp.callTool<{ operations: Row[] }>("amp_api_catalog", args)).data;
    const catalog = await list({});
    expect(catalog).toMatchObject({ total: 229, bundled: 179, controller28: 206, minecraft28: 160 });
    expect(catalog.operations.map(entry => entry.operation)).toEqual(AMP_OPERATIONS);
    expect(await list({ area: "backups" })).toMatchObject({ total: 11, bundled: 0, controller28: 0, minecraft28: 10 });
    expect(await list({ area: "minecraft" })).toMatchObject({ total: 10, bundled: 0, controller28: 0, minecraft28: 10 });
    expect(await list({ area: "analytics" })).toMatchObject({ total: 2, bundled: 0, controller28: 0, minecraft28: 2 });
    expect((await list({ operation: "MinecraftModule/AcceptEULA" })).operations[0]).toMatchObject({ access: "client" });
    expect((await list({ operation: "LocalFileBackupPlugin/TakeBackup" })).operations[0]).toMatchObject({
      signatureProfiles: ["bundled", "2026-12-13"],
    });
    expect(await list({ module: "Core" })).toMatchObject({ total: 98 });
    expect(await list({ area: "store" })).toMatchObject({ total: 17, bundled: 0, controller28: 17 });
    const role = await list({ operation: "Core/CreateRole" });
    expect(role.operations).toMatchObject([{ permission: "requires-grant", confirm: "Core/CreateRole", parameters: [
      { name: "Name", type: "String", optional: false }, { name: "AsCommonRole", type: "Boolean", optional: true },
    ] }]);
    const template = await list({ operation: "ADSModule/DeployTemplate" });
    expect(template.operations[0].parameters).toContainEqual(expect.objectContaining({ name: "PostCreate", values: expect.objectContaining({ DoNothing: 0 }) }));
    expect(template.operations[0].parameterSchema).toMatchObject({ properties: {
      RequiredTags: { description: expect.stringContaining("target") },
      PostCreate: { description: expect.stringContaining("DoNothing = 0") },
    } });
    const detail = await list({ operation: "Core/EnableTwoFactor" });
    expect(detail.operations[0]).toMatchObject({ isComplexType: true, returnDescription: expect.stringContaining("QR code") });
    expect(calls).toEqual([]);
  });

  it.each(contracts)("$contract $operation previews offline and enforces its execution policy", async ({ operation, parameters: source, contract, returns }) => {
    const info = ampOperationInfo(operation);
    const params: Row = { ...source };
    if (operation === "ADSModule/CreateInstance") Object.assign(params, { AdminUsername: null, AdminPassword: null });
    const { access } = nativePolicy(info.operation);
    const request = { operation, contract, parameters: params, ...(info.acceptsInstanceId ? { instanceId: "fixture" } : {}) };
    const { calls, call, ledger } = fixture(permitted, endpoint =>
      endpoint === "Core/GetStatus" ? answer({ State: "Stopped" }) : answer(resultFor(endpoint, returns)));
    const preview = await call(request);
    expect(preview.ok, preview.summary).toBe(true);
    expect(preview.dryRun).toBe(true);
    expect(preview.data).toMatchObject({ operation, access });
    expect(preview.data).not.toHaveProperty("parameters");
    expect(calls).toEqual([]);
    expect(ledger.getHistory()).toEqual([]);

    const executed = await call({ ...request, dryRun: false, ...(access === "write" ? { confirm: operation } : {}) });
    if (access === "client") {
      expect(executed.ok).toBe(false);
      expect(executed.summary).toMatch(/trusted TypeScript client/);
      expect(calls).toEqual([]);
      expect(ledger.getHistory()).toEqual([]);
      return;
    }
    expect(executed.ok, executed.summary).toBe(true);
    expect(calls.map(call => call.endpoint)).toEqual(preview.data.requiresStopped ? ["Core/GetStatus", operation] : [operation]);
    if (operation === "ADSModule/CreateInstance") {
      expect(calls.at(-1)?.body).toEqual({ ...params, AdminUsername: expect.stringMatching(/^amp[a-f\d]{12}$/), AdminPassword: expect.stringMatching(/^[\w-]{32}!aA1$/) });
      expect(JSON.stringify([preview, executed, ledger.getHistory()])).not.toContain(String(calls.at(-1)?.body.AdminPassword));
    } else expect(calls.at(-1)?.body).toEqual(params);
    expect(calls.at(-1)?.authorization).toBe("Bearer fixture");
    if (access === "write") {
      expect(ledger.getHistory()).toMatchObject([{ status: "success", actionId: executed.actionId, details: { operation } }]);
      expect(ledger.getHistory()[0].details).not.toHaveProperty("parameters");
    } else expect(ledger.getHistory()).toEqual([]);
  });
});

describe("native admission, coordination and output", () => {
  it.each([["2026-12-12", controllerCases], ["2026-12-13", minecraftCases]] as const)(
    "validates all signed-in %s schemas, including each optional field, without dispatch", async (contract, declarations) => {
    const ajv = new Ajv({ strict: false });
    const { mcp, call, calls, ledger } = fixture();
    for (const { operation, Parameters, ReturnTypeName } of declarations) {
      const description = await mcp.callTool<{ operations: { parameterSchema: object; returns: string }[] }>(
        "amp_api_catalog", { operation, contract });
      const [detail] = description.data.operations;
      expect(detail.returns, operation).toBe(ReturnTypeName);
      const validate = ajv.compile(detail.parameterSchema);
      const parameters = paramsFor(Parameters);
      expect(validate(parameters), operation).toBe(true);
      expect(validate(paramsFor(Parameters, true)), operation).toBe(true);
      expect(validate({ ...parameters, Unexpected: true }), operation).toBe(false);
      for (const field of Parameters) {
        const partial = { ...parameters };
        delete partial[field.Name];
        expect(validate(partial), operation + "/" + field.Name).toBe(field.Optional);
      }
      const preview = await call({ operation, contract, parameters });
      expect(preview.ok, operation).toBe(true);
      expect(preview.data).toMatchObject({ operation, contract });
    }
    expect(calls).toHaveLength(0);
    expect(ledger.getHistory()).toHaveLength(0);
  });

  it.each([{ IsOIDCUser: true }, { OIDCSub: secret }])("keeps OIDC identity changes in the trusted client", async fields => {
    const operation = "Core/CreateUser";
    const { calls, call, ledger } = fixture([operation]);
    const args = { operation, contract: "2026-12-12", parameters: { Username: "fixture", ...fields } };
    const preview = await call(args);
    expect(preview.data.permission).toBe("client-only");
    expect(preview.data).not.toHaveProperty("confirm");
    const result = await call({ ...args, dryRun: false, confirm: operation });
    expect(result.ok).toBe(false);
    expect(result.summary).toContain("trusted TypeScript client");
    expect(JSON.stringify([preview, result])).not.toContain(secret);
    expect(calls).toHaveLength(0);
    expect(ledger.getHistory()).toHaveLength(0);
  });

  it.each(["InstallStoreEntry", "UninstallStoreEntry", "UpdateStoreEntry", "SetStoreEntryDisabled",
    "ClearStoreData", "UpdateStoreEntries", "UpdateEverything"])("stops StorePlugin/%s before dispatch on a running game", async name => {
    const operation = "StorePlugin/" + name;
    const { calls, call, ledger } = fixture([operation], () => answer({ State: "Ready" }));
    const parameters = paramsFor(controllerCases.find(row => row.operation === operation)!.Parameters);
    const args = { operation, parameters, instanceId: "store-lab" };
    expect((await call(args)).data.requiresStopped).toBe(true);
    const denied = await call({ ...args, dryRun: false, confirm: operation });
    expect(denied.ok).toBe(false);
    expect(denied.summary).toContain("Stop the AMP application");
    expect(calls.map(row => row.endpoint)).toEqual(["Core/GetStatus"]);
    expect(ledger.getHistory()).toMatchObject([{ status: "failure" }]);
  });

  it("warns before creating a non-ending test task without a task ID", async () => {
    const operation = "Core/CreateTestTask";
    const { mcp, call, calls } = fixture([operation]);
    const details = await mcp.callTool<{ operations: Row[] }>("amp_api_catalog", { operation });
    expect(details.data.operations[0].operationalWarning).toMatch(/50% indefinitely.*no task ID/);
    expect((await fixture().call({ operation })).warnings).toEqual([
      expect.stringMatching(/50%/), expect.stringMatching(/grant/),
    ]);
    const preview = await call({ operation, instanceId: "fixture" });
    expect(preview.warnings).toEqual([details.data.operations[0].operationalWarning]);
    expect(calls).toEqual([]);
    expect((await call({ operation, dryRun: false })).ok).toBe(false);
    expect(calls).toEqual([]);
    const answer = await call({ operation, instanceId: "fixture", dryRun: false, confirm: operation });
    expect(answer.ok, answer.summary).toBe(true);
    expect(answer.data.result).toEqual({ accepted: true });
    expect(answer.warnings).toEqual(preview.warnings);
    expect(calls.map(c => c.endpoint)).toEqual([operation]);
  });

  it("distinguishes a legacy append acknowledgment from verified content", async () => {
    const operation = "FileManagerPlugin/AppendFileChunk";
    const request = { operation, instanceId: "fixture",
      parameters: { Filename: "sandbox.txt", Data: Buffer.from(secret).toString("base64"), Delete: false } };
    const { mcp, call, calls } = fixture([operation]);
    const details = await mcp.callTool<{ operations: Row[] }>("amp_api_catalog", { operation });
    expect(details.data.operations[0].compatibilityWarning).toMatch(/WriteFileChunk/);
    const restricted = await fixture().call(request);
    expect(restricted.warnings).toEqual([expect.stringMatching(/unchanged/), expect.stringMatching(/grant/)]);
    const preview = await call(request);
    expect(preview.warnings).toEqual([expect.stringMatching(/FinalChunk/)]);
    expect(calls).toEqual([]);
    const answer = await call({ ...request, dryRun: false, confirm: operation });
    expect(answer.ok, answer.summary).toBe(true);
    expect(answer.warnings).toEqual(preview.warnings);
    expect(answer.data.result).toEqual({ accepted: true, effectVerified: false });
    expect(calls.map(c => c.endpoint)).toEqual(["Core/GetStatus", operation]);
    expect(JSON.stringify(answer)).not.toContain(request.parameters.Data);
  });

  it("uses the requested signature for the catalog, preview and execution without broadening access", async () => {
    const operation = "WebhookPlugin/TriggerWebhookEvent", contract = "2026-12-12";
    const { mcp, call, calls, ledger } = fixture([operation]);
    const details = await mcp.callTool<{ operations: Row[] }>("amp_api_catalog", { operation, contract });
    expect(details.data.operations[0]).toMatchObject({ access: "write", signatureProfiles: ["bundled", contract, "2026-12-13"],
      parameterSchema: { properties: { data: { type: "string" }, payload: { type: "string" } }, required: [] } });
    const params = { operation, contract, parameters: { data: "test" } };
    expect((await call(params)).data).toMatchObject({ contract, confirm: operation });
    expect((await call({ ...params, contract: "bundled" })).ok).toBe(false);
    expect((await call({ ...params, contract: "latest" })).ok).toBe(false);
    expect((await call({ ...params, dryRun: false })).ok).toBe(false);
    expect((await call({ operation: "Core/GetOIDCLoginURL", dryRun: false, contract })).ok).toBe(false);
    expect(calls).toHaveLength(0);
    const confirmed = { ...params, dryRun: false, confirm: operation };
    expect((await fixture().call(confirmed)).ok).toBe(false);
    expect((await call(confirmed)).ok).toBe(true);
    expect(calls).toEqual([{ endpoint: operation, body: { data: "test" }, authorization: "Bearer fixture" }]);
    expect(ledger.getHistory()).toMatchObject([{ details: { operation, contract } }]);
  });

  it("requires exact launcher grants and confirmation, rejects unrecognized arguments before login and never treats demo as live", async () => {
    vi.stubEnv("AMP_NATIVE_OPERATIONS", "Core/Stop");
    const { call, calls, ledger } = fixture([]);
    const stop = { operation: "Core/Stop", instanceId: "fixture", dryRun: false, confirm: "Core/Stop" };
    for (const args of [stop, { ...stop, confirm: undefined }, { ...stop, parameters: { SESSIONID: secret } },
      { ...stop, grants: ["Core/Stop"] }, { operation: "Core/GetRoleData", dryRun: false }, { operation: "Core/Unknown" },
      { operation: "ADSModule/GetInstance", parameters: { InstanceId: guid }, instanceId: "wrong" }]) {
      expect((await call(args)).ok).toBe(false);
    }
    expect(calls).toEqual([]);
    expect(ledger.getHistory()).toEqual([]);
    expect(() => fixture(["Core/*"])).toThrow("Unknown AMP");
    expect(() => fixture(["Core/Login"])).toThrow("Client-only");
    const granted = fixture(["Core/Stop"]);
    expect((await granted.call({ ...stop, confirm: "Core/Start" })).ok).toBe(false);
    expect((await granted.call({ ...stop, confirm: undefined })).ok).toBe(false);
    expect(granted.calls).toEqual([]);
    const demo = new AmpMcpDispatcher({ demoMode: true, actionLedger: new ActionLedger(), ampClient: granted.mcp.ampClient });
    expect((await demo.callTool("amp_api_call", stop)).ok).toBe(false);
    expect(granted.calls).toEqual([]);
  });

  it("serializes fleet-wide native writes with deployments and permits reads under a lease", async () => {
    const { calls, ledger, call } = fixture(["ADSModule/StopAllInstances"]);
    const op = "ADSModule/StopAllInstances";
    const args = { operation: op, dryRun: false, confirm: op, parameters: { TargetADSInstance: guid } };
    const release = acquireInstanceOperation(baseUrl, "other-instance");
    try {
      expect((await call(args)).summary).toMatch(/locked/i);
      expect(calls).toEqual([]);
      expect(ledger.getHistory()).toEqual([]);
      expect((await call({ operation: "Core/GetStatus", dryRun: false })).ok).toBe(true);
    } finally { release(); }
    expect((await call(args)).ok).toBe(true);
    expect(calls.map(item => item.endpoint)).toEqual(["Core/GetStatus", op]);
  });

  it("keeps an instance lease and pending record through a native mutation and releases them after an uncertain response", async () => {
    const operation = "Core/Stop";
    let finish!: (response: Response) => void;
    const delayed = new Promise<Response>(resolve => { finish = resolve; });
    const { call, ledger, calls } = fixture([operation], () => delayed);
    const args = { operation, instanceId: "fixture", confirm: operation, dryRun: false };
    const request = call(args);
    try {
      await vi.waitFor(() => expect(calls).toHaveLength(1));
      expect(ledger.getHistory()).toMatchObject([{ status: "pending", details: { operation } }]);
      expect(() => acquireInstanceOperation(baseUrl, "fixture")).toThrow(/locked/i);
      expect((await call(args)).summary).toMatch(/locked/i);
      expect(calls).toHaveLength(1);
    } finally { finish(new Response(null, { status: 502 })); }
    expect((await request).ok).toBe(false);
    expect(ledger.getHistory()).toMatchObject([{ status: "failure", details: { operation } }]);
    const release = acquireInstanceOperation(baseUrl, "fixture");
    release();
  });

  it("treats an explicit settings refresh as a write and still returns its sanitized options", async () => {
    const operation = "Core/GetSettingValues";
    const { calls, ledger, call } = fixture([operation], () => answer({ Normal: "value", apiToken: secret }));
    const query = { operation, parameters: { SettingNode: "Mode" }, dryRun: false };
    const read = await call(query);
    expect(read.data.access).toBe("restricted");
    expect(read.content[0].text).not.toContain(secret);
    expect(ledger.getHistory()).toHaveLength(0);
    const refresh = { ...query, parameters: { ...query.parameters, WithRefresh: true } };
    const preview = await call({ ...refresh, dryRun: true });
    expect(preview.data).toMatchObject({ access: "write", confirm: operation });
    expect((await call(refresh)).ok).toBe(false);
    expect(calls).toHaveLength(1);
    const confirmed = await call({ ...refresh, confirm: operation });
    expect(confirmed.data.result).toMatchObject({ Normal: "value" });
    expect(confirmed.content[0].text).not.toContain(secret);
    expect(ledger.getHistory()).toMatchObject([{ status: "success", actionId: confirmed.actionId }]);
  });

  it.each([
    ["Core/GetConfig", { node: "Admin.Password" }],
    ["Core/GetConfigs", { nodes: ["Admin.DisplayName", "Database.ApiKey"] }],
    ["Core/GetSettingValues", { SettingNode: "ServiceToken" }],
    ["Core/SetConfigs", { data: { "Server.RconPassword": secret } }],
  ] as const)("keeps a sensitive %s request in the trusted client even without a response label", async (operation, parameters) => {
    const { call, calls, ledger } = fixture([operation], () => answer({ Value: secret }));
    const preview = await call({ operation, parameters });
    expect(preview.data.permission).toEqual("client-only");
    expect(preview.data).not.toHaveProperty("confirm");
    expect(preview.content[0].text).not.toContain(secret);
    const refused = await call({ operation, parameters, dryRun: false });
    expect(refused.ok).toBe(false);
    expect(refused.content[0].text).not.toContain(secret);
    expect(calls).toEqual([]);
    expect(ledger.getHistory()).toEqual([]);
  });

  it("refuses changes to live files until stopped and rechecks on the next attempt", async () => {
    const op = "LocalFileBackupPlugin/RestoreBackup";
    let state = "Ready";
    const { calls, ledger, call } = fixture([op], method => method === "Core/GetStatus" ? answer({ State: state }) : answer({ Status: true }));
    const args = { operation: op, parameters: { BackupId: "backup" }, instanceId: "target", dryRun: false, confirm: op };
    expect((await call(args)).summary).toMatch(/Stop the AMP application/);
    expect(calls.map(item => item.endpoint)).toEqual(["Core/GetStatus"]);
    state = "Stopped";
    expect((await call(args)).ok).toBe(true);
    expect(calls.map(item => item.endpoint)).toEqual(["Core/GetStatus", "Core/GetStatus", op]);
    expect(ledger.getHistory().map(row => row.status)).toEqual(["failure", "success"]);
  });

  it("masks native settings, refuses secret writes and keeps provider text and submitted data out of durable history", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "amp-native-history-"));
    try {
      const history = path.join(root, "history.json");
      const { call, calls } = fixture(["Core/GetConfigs", "Core/SetConfig"], op =>
        op === "Core/GetConfigs" ? answer([{ Name: "Example", Value: "visible", password: secret, nested: { SessionID: secret } },
          { SettingNode: "Server.Password", CurrentValue: secret }, { Node: "PrivateKey", Value: secret }])
        : answer({ Status: false, Reason: secret }), new ActionLedger(history));
      const response = await call({ operation: "Core/GetConfigs", parameters: { nodes: ["Example"] }, dryRun: false });
      expect(response.ok).toBe(true);
      expect(response.content[0].text).toContain("visible");
      expect(response.content[0].text).not.toContain(secret);
      const args = { operation: "Core/SetConfig", parameters: { node: "Server.Password", value: secret }, dryRun: false, confirm: "Core/SetConfig" };
      const denied = await call(args);
      expect(denied.summary).toContain("secret-bearing");
      expect(calls).toHaveLength(1);
      const failed = await call({ ...args, parameters: { node: "Description", value: secret } });
      expect(failed.ok).toBe(false);
      expect(calls).toHaveLength(2);
      for (const value of [denied.content[0].text, failed.content[0].text, fs.readFileSync(history, "utf8")]) expect(value).not.toContain(secret);
      expect(new ActionLedger(history).getHistory()).toMatchObject([{ status: "failure", details: { operation: "Core/SetConfig" } }]);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });
});
