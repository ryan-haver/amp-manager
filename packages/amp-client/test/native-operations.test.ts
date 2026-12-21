import { describe, expect, it } from "vitest";
import { AmpApiError, AmpClient, AMP_OPERATIONS, ampOperationInfo, prepareAmpOperation, type AmpApi } from "../src/index.js";
import { answer, bundledCases, controllerCases, minecraftCases, guid, paramsFor, prelogin, resultFor, specCases } from "./native-fixtures.js";

function harness(respond: (url: string) => Response | Promise<Response>, sessionTransport: "bearer" | "legacy-body" = "bearer") {
  const requests: { url: string; body: Record<string, unknown>; method?: string; authorization: string | null }[] = [];
  const client = new AmpClient({ baseUrl: "http://fixture.invalid", sessionId: "fixture-session", username: "fixture",
    sessionTransport, fetchImpl: async (url, init) => {
      requests.push({ url: String(url), body: JSON.parse(String(init?.body)), method: init?.method,
        authorization: new Headers(init?.headers).get("authorization") });
      return respond(String(url));
    },
  });
  return { client, requests };
}

type DynamicApi = Record<string, Record<string, (params: Record<string, unknown>, route?: string) => Promise<unknown>>>;

describe("AMP service login configuration", () => {
  const token = "11111111-2222-4333-8444-555555555555";
  const options = { baseUrl: "https://service.fixture.invalid/amp", username: "fixture", serviceLoginToken: token };

  it("signs in lazily once for concurrent SDK reads, keeps the token private and logs out", async () => {
    const calls: Array<{ path: string; body: object; auth: string | null }> = [];
    const client = new AmpClient({ ...options, fetchImpl: async (url, init) => {
      const path = new URL(String(url)).pathname;
      calls.push({ path, body: JSON.parse(String(init?.body)), auth: new Headers(init?.headers).get("authorization") });
      if (path.endsWith("/Core/Login")) return answer({ success: true, sessionID: "fixture-session" });
      if (path.endsWith("/Core/GetStatus")) return answer({ State: 0 });
      return answer(undefined);
    } });
    expect(calls).toHaveLength(0);
    expect(JSON.stringify(client)).not.toContain(token);
    await Promise.all([client.getStatus(), client.api.Core.GetStatus()]);
    await client.api.Core.Logout();
    expect(client.getSessionId()).toBeUndefined();
    expect(calls[0]).toEqual({ path: "/amp/API/Core/Login", auth: null,
      body: { username: "fixture", token, password: "", rememberMe: false } });
    expect(calls.slice(1)).toEqual(["GetStatus", "GetStatus", "Logout"].map(name => ({
      path: "/amp/API/Core/" + name, body: {}, auth: "Bearer fixture-session",
    })));
  });

  it.each([401, 403])("never replays a refused operation after HTTP %d", async status => {
    const calls: string[] = [];
    const client = new AmpClient({ ...options, fetchImpl: async url => {
      const name = new URL(String(url)).pathname.split("/API/")[1];
      calls.push(name);
      if (name === "Core/Login") return answer({ success: true, sessionID: "temporary" });
      return name === "Core/GetStatus" ? answer({ State: 0 }) : new Response(null, { status });
    } });
    await expect(client.callApi("Core/Start")).rejects.toMatchObject({ statusCode: status });
    expect(calls).toEqual(["Core/Login", "Core/Start"]);
    expect(client.getSessionId()).toBe(status === 401 ? undefined : "temporary");
    await client.api.Core.GetStatus();
    expect(calls.slice(2)).toEqual(status === 401 ? ["Core/Login", "Core/GetStatus"] : ["Core/GetStatus"]);
  });

  it("keeps an echoed service token out of errors and does not try a password", async () => {
    let sent = 0;
    const client = new AmpClient({ ...options, fetchImpl: async () => {
      sent++;
      return answer({ success: false, resultReason: token });
    } });
    const failure = await client.api.Core.GetStatus().catch(error => error);
    expect(failure).toMatchObject({ message: "AMP service login failed", endpoint: "Core/Login", details: undefined });
    expect(JSON.stringify(failure)).not.toContain(token);
    expect(sent).toBe(1);
    expect(client.getSessionId()).toBeUndefined();
  });

  it("refuses mixed accounts, malformed service tokens, ambiguous targets and insecure transport", () => {
    for (const override of [{ password: "conflict" }, { sessionId: "earlier" }, { username: "" },
      { username: "other:account" }, { serviceLoginToken: "fixture:" + token }, { serviceLoginToken: "123456" },
      { managedInstanceId: guid }, { baseUrl: "http://fixture.invalid" }, { baseUrl: options.baseUrl + "?q=x" },
      { baseUrl: options.baseUrl + "#x" }, { baseUrl: "https://other@fixture.invalid" }, { baseUrl: "https://\nfixture.invalid" }]) {
      expect(() => new AmpClient({ ...options, ...override })).toThrow(/service|verified HTTPS/);
    }
  });
});

describe("ADS managed client", () => {
  it("keeps one manager route for native calls, convenience methods and logout while preserving the lock origin", async () => {
    const seen: Array<{ path: string; auth: string | null }> = [];
    const baseUrl = "https://fixture.invalid/amp";
    const manager = new AmpClient({ baseUrl, managedInstanceId: guid,
      fetchImpl: async (input, init) => {
        const path = new URL(String(input)).pathname;
        seen.push({ path, auth: new Headers(init?.headers).get("authorization") });
        if (path.endsWith("/Core/Login")) return answer({ success: true, sessionID: "test-manager-session" });
        if (path.endsWith("/Core/GetStatus")) return answer({ State: 0 });
        return answer(undefined);
      } });
    expect(manager.getApiUrl()).toBe(baseUrl);
    await expect(manager.getStatus(guid)).rejects.toThrow("requires its own login");
    await manager.api.Core.Login({ username: "fixture", password: "", token: "single-use", rememberMe: false });
    await expect(manager.api.ADSModule.GetInstances()).rejects.toThrow("does not belong");
    await expect(manager.api.Core.GetStatus({}, "other")).rejects.toThrow("does not belong");
    await expect(manager.getStatus("other")).rejects.toThrow("does not belong");
    await manager.api.Core.GetStatus();
    await manager.getStatus(guid.toUpperCase());
    await manager.api.Core.Logout();
    expect(manager.getSessionId()).toBeUndefined();
    await expect(manager.getStatus(guid)).rejects.toThrow("requires its own login");
    expect(seen).toEqual(["Login", "GetStatus", "GetStatus", "Logout"].map(method => ({
      path: "/amp/API/ADSModule/Servers/" + guid + "/API/Core/" + method,
      auth: method === "Login" ? null : "Bearer test-manager-session",
    })));
  });

  it("clears an expired manager session without replay or controller login", async () => {
    let count = 0;
    const client = new AmpClient({ baseUrl: "https://fixture.invalid", managedInstanceId: guid,
      fetchImpl: async () => ++count === 1 ? answer({ success: true, sessionID: "temporary" }) : new Response(null, { status: 401 }) });
    await client.api.Core.Login({ username: "fixture", password: "", token: "grant", rememberMe: false });
    await expect(client.getStatus(guid)).rejects.toMatchObject({ statusCode: 401 });
    expect(client.getSessionId()).toBeUndefined();
    await expect(client.getStatus(guid)).rejects.toThrow("requires its own login");
    expect(count).toBe(2);
  });

  it("requires a GUID and a new login for each manager", () => {
    for (const config of [{ managedInstanceId: "server" }, { managedInstanceId: guid, sessionId: "old" },
      { managedInstanceId: guid, username: "controller" }, { managedInstanceId: guid, password: "controller" }]) {
      expect(() => new AmpClient({ baseUrl: "https://fixture.invalid", ...config })).toThrow("separate login");
    }
  });
});

describe("AMP specification conformance", () => {
  it("binds all operations exactly once and tracks the native backup plugin separately", () => {
    const { client } = harness(() => { throw new Error("Offline"); });
    const names = Object.entries(client.api).flatMap(([group, ops]) => Object.keys(ops).map(method => group + "/" + method));
    expect(names.sort()).toEqual(AMP_OPERATIONS);
    expect(names.filter(k => ampOperationInfo(k).source === "bundled")).toEqual(bundledCases.map(c => c.operation).sort());
    expect(names.filter(k => ampOperationInfo(k).source === "controller-2.8")).toHaveLength(27);
    expect(names.filter(k => k.startsWith("LocalFileBackupPlugin/"))).toHaveLength(11);
    expect(names.filter(k => ampOperationInfo(k).source === "manager-2.8")).toHaveLength(19);
    expect(bundledCases).toHaveLength(179);
    expect(controllerCases).toHaveLength(206);
    expect(minecraftCases).toHaveLength(160);
    expect(specCases).toHaveLength(229);
    expect(specCases.map(row => row.operation).sort()).toEqual(names);
  });

  it.each(specCases)("$operation sends exact names, typed values and route and decodes its result", async test => {
    const { operation, group, method, Parameters, ReturnTypeName } = test;
    const payload = resultFor(operation, ReturnTypeName);
    const { client, requests } = harness(() => answer(payload));
    const info = ampOperationInfo(operation);
    expect(info.returns).toBe(ReturnTypeName);
    expect(info.isComplexType).toBe(test.IsComplexType);
    expect(info.description).toBe(test.Description || undefined);
    expect(info.returnDescription).toBe(test.Returns || undefined);
    expect(info.parameters.map(p => [p.name, p.type, p.optional, p.values, p.description])).toEqual(
      Parameters.map(p => [p.Name, p.TypeName, p.Optional, p.ParamEnumValues ?? undefined, p.Description || undefined]));
    const route = group === "ADSModule" || prelogin.has(operation) || operation === "Core/Logout" ? undefined : "server-01";
    const params = paramsFor(Parameters);
    // Use the specification's strings independently of the statically typed method keys.
    const result = await (client.api as unknown as DynamicApi)[group][method](params, route);
    expect(result).toEqual(payload);
    expect(requests).toEqual([{
      url: "http://fixture.invalid/API/" + (route ? "ADSModule/Servers/server-01/API/" : "") + operation,
      body: params, method: "POST", authorization: prelogin.has(operation) ? null : "Bearer fixture-session",
    }]);
    expect(client.getSessionId()).toBe(operation === "Core/Logout" ? undefined : operation === "Core/Login" ? "new-fixture" : "fixture-session");
  });

  const profiles = [
    ...specCases.map(test => ({ ...test, contract: "bundled" as const })),
    ...controllerCases.map(test => ({ ...test, contract: "2026-12-12" as const })),
    ...minecraftCases.map(test => ({ ...test, contract: "2026-12-13" as const })),
  ];

  it("covers the complete default surface and each pinned signature independently", () => {
    const keys = profiles.map(({ contract, operation }) => contract + " " + operation);
    expect(new Set(keys).size).toBe(229 + 206 + 160);
    expect(keys).toHaveLength(new Set(keys).size);
    for (const [contract, records] of [["2026-12-12", controllerCases], ["2026-12-13", minecraftCases]] as const) {
      expect(profiles.filter(row => row.contract === contract).map(row => row.operation).sort())
        .toEqual(records.map(row => row.operation).sort());
    }
  });

  it.each(profiles)("$contract $operation validates each parameter before sending a request", async test => {
    const { operation, Parameters, contract } = test;
    const { client, requests } = harness(() => { throw new Error("Must not make a request"); });
    const required = paramsFor(Parameters, true);
    const full = paramsFor(Parameters);
    const prepare = (data: Record<string, unknown>) => prepareAmpOperation(operation, data, undefined, contract).parameters;
    expect(prepare(required)).toEqual(required);
    expect(prepare(full)).toEqual(full);
    await expect(client.executeOperation(operation, { ...required, SESSIONID: "forbidden" }, undefined, contract))
      .rejects.toThrow("Unexpected parameter");
    for (const field of Parameters) {
      const incomplete = { ...full };
      delete incomplete[field.Name];
      if (field.Optional) expect(prepare(incomplete), field.Name).toEqual(incomplete);
      else expect(() => prepare(incomplete), field.Name).toThrow("Missing required");
      const invalid = ["String[]", "List<String>"].includes(field.TypeName) ? [false] : [null];
      await expect(client.executeOperation(operation, { ...required, [field.Name]: invalid }, undefined, contract),
        field.Name).rejects.toThrow("Invalid");
      if (field.TypeName.startsWith("Nullable<")) {
        const nullable = { ...required, [field.Name]: null };
        expect(prepare(nullable), field.Name).toEqual(nullable);
      }
      if (field.ParamEnumValues) {
        for (const value of Object.values(field.ParamEnumValues)) {
          const selected = { ...required, [field.Name]: value };
          expect(prepare(selected), field.Name).toEqual(selected);
        }
        const unknown = Math.max(...Object.values(field.ParamEnumValues)) + 1;
        expect(() => prepare({ ...full, [field.Name]: unknown }), field.Name).toThrow("Invalid");
      }
    }
    expect(requests).toEqual([]);
  });

  it.each(profiles)("$contract $operation rejects provider, transport and payload errors on both transports without replay", async test => {
    const { operation, Parameters, contract, ReturnTypeName } = test;
    const params = paramsFor(Parameters);
    for (const transport of ["bearer", "legacy-body"] as const) {
      for (const response of [Response.json({ Status: false, Reason: "fixture refused" }), new Response(null, { status: 401 }),
        ReturnTypeName === "Void" ? Response.json({ error: "bad" }) : new Response(null, { status: 204 })]) {
        const { client, requests } = harness(() => response, transport);
        await expect(client.executeOperation(operation, params, undefined, contract))
          .rejects.toMatchObject({ name: "AmpApiError", endpoint: operation });
        const authenticated = !prelogin.has(operation);
        expect(requests).toEqual([{
          url: "http://fixture.invalid/API/" + operation, method: "POST",
          authorization: authenticated && transport === "bearer" ? "Bearer fixture-session" : null,
          body: authenticated && transport === "legacy-body" ? { ...params, SESSIONID: "fixture-session" } : params,
        }]);
      }
    }
  });
});

it("does not forward arbitrary routes, mismatched modules, unsafe values, or argument changes during login", async () => {
  const { client, requests } = harness(() => answer({ Status: true }));
  await expect(client.executeOperation("Unregistered/Operation")).rejects.toThrow("Unknown AMP operation");
  await expect(client.executeOperation("ADSModule/GetInstances", {}, "instance")).rejects.toThrow("route");
  await expect(client.executeOperation("Core/GetTasks", {}, "../wrong")).rejects.toThrow("route");
  expect(() => prepareAmpOperation("Core/GetAuditLogEntries", { Before: null, Count: 1 })).not.toThrow();
  expect(() => prepareAmpOperation("Core/SetAMPRolePermission", { Enabled: null, RoleId: guid, PermissionNode: "node" })).not.toThrow();
  expect(() => prepareAmpOperation("Core/GetAuditLogEntries", { Before: "yesterday", Count: 1 })).toThrow("Before");
  expect(() => prepareAmpOperation("ADSModule/CreateInstanceFromSpec", { SpecId: guid, TargetADSInstance: guid, FriendlyName: "Test", PostCreate: 7 })).toThrow("PostCreate");
  expect(() => prepareAmpOperation("Core/SetConfigs", { data: JSON.parse('{"__proto__":"invalid"}') })).toThrow("key");
  expect(() => prepareAmpOperation("FileManagerPlugin/RenameFile", { Filename: "one", NewFilename: "../two" })).toThrow("path");
  expect(() => prepareAmpOperation("FileManagerPlugin/ReadFileChunk", { Filename: "one", Offset: Number.MAX_SAFE_INTEGER + 1 })).toThrow("Offset");
  expect(requests).toHaveLength(0);
  const args = { data: { Example: "before" } };
  const sent: unknown[] = [];
  const loggedOut = new AmpClient({ baseUrl: "http://fixture.invalid", username: "fixture", fetchImpl: async (url, init) => {
    if (String(url).endsWith("/Login")) return answer({ sessionID: "sample" });
    sent.push(JSON.parse(String(init?.body)).data);
    return answer(true);
  } });
  const pending = loggedOut.api.Core.SetConfigs(args);
  args.data.Example = "after";
  await pending;
  expect(sent).toEqual([{ Example: "before" }]);
});

describe("AMP 2.8 controller signatures", () => {
  it("generates a fresh credential pair only at dispatch when both administrator fields are null", async () => {
    const { client, requests } = harness(() => answer({ Status: true }));
    const params = { TargetADSInstance: guid, NewInstanceId: guid, Module: "Minecraft", InstanceName: "test",
      FriendlyName: "Test", IPBinding: "127.0.0.1", PortNumber: 8280, AdminUsername: null, AdminPassword: null, ProvisionSettings: {} };
    for (const profile of ["bundled", "2026-12-12"] as const) {
      for (const field of ["AdminUsername", "AdminPassword"] as const) {
        const { [field]: _value, ...rest } = params;
        expect(() => prepareAmpOperation("ADSModule/CreateInstance", rest, undefined, profile)).toThrow("Missing required");
        expect(() => prepareAmpOperation("ADSModule/CreateInstance", { ...params, [field]: "" }, undefined, profile)).toThrow("non-empty");
        expect(() => prepareAmpOperation("ADSModule/CreateInstance", { ...params, [field]: "user" }, undefined, profile)).toThrow("both administrator");
      }
      expect(() => prepareAmpOperation("ADSModule/CreateInstance", { ...params, InstanceName: null }, undefined, profile)).toThrow("Invalid");
      await client.apiFor(profile).ADSModule.CreateInstance(params);
      expect(requests.at(-1)?.body).toEqual({ ...params, AdminUsername: expect.stringMatching(/^amp[a-f\d]{12}$/),
        AdminPassword: expect.stringMatching(/^[\w-]{32}!aA1$/) });
      expect(prepareAmpOperation("ADSModule/CreateInstance", params, undefined, profile).parameters).toEqual(params);
    }
    expect(requests).toHaveLength(2);
    expect(requests[0].body.AdminUsername).not.toEqual(requests[1].body.AdminUsername);
    expect(requests[0].body.AdminPassword).not.toEqual(requests[1].body.AdminPassword);
  });

  it("normalizes InstanceId before a numeric Id and preserves the child target", async () => {
    const { client } = harness(() => answer([{ Id: 42, InstanceId: guid, AvailableInstances: [
      { InstanceID: "manager-1", InstanceName: "test" }, { InstanceId: "manager-2", TargetId: "explicit" },
    ] }]));
    expect(await client.listInstances()).toMatchObject([
      { instanceId: "manager-1", targetId: guid }, { instanceId: "manager-2", targetId: "explicit" },
    ]);
  });

  it("allows a bare JSON null only for an absent in-game player", async () => {
    const core = (value: unknown) => harness(() => answer(value)).client.apiFor("2026-12-13").Core;
    const request = { UID: guid };
    const missing: Promise<Record<string, unknown> | null> = core(null).GetUserInfo(request);
    await expect(missing).resolves.toBeNull();
    await expect(core({ UID: guid }).GetUserInfo(request)).resolves.toEqual(request);
    await expect(core(undefined).GetUserInfo(request)).rejects.toThrow("SimpleUser");
    await expect(core({ Result: null }).GetUserInfo(request)).rejects.toThrow("SimpleUser");
    await expect(core({ Status: false, Result: null }).GetUserInfo(request)).rejects.toThrow("operation failed");
    await expect(core(null).GetUserList()).rejects.toThrow("Dictionary");
  });

  it("accepts bare JSON null only for a missing analytics record", async () => {
    const analytics = (value: unknown) => harness(() => answer(value)).client.apiFor("2026-12-13").AnalyticsPlugin;
    const request = { Username: "MMLab-example" };
    await expect(analytics(null).GetUserDetails(request)).resolves.toBeNull();
    await expect(analytics(null).GetAnalyticsSummary({ PeriodDays: 1 })).rejects.toThrow("Invalid Object");
    await expect(analytics(undefined).GetUserDetails(request)).rejects.toThrow("empty body");
    await expect(analytics({ result: null }).GetUserDetails(request)).rejects.toThrow("null payload");
    await expect(analytics({ Status: true, Result: null }).GetUserDetails(request)).rejects.toThrow("null payload");
    await expect(analytics({ Status: false, Result: null }).GetUserDetails(request)).rejects.toThrow("operation failed");
  });

  it("allows a null fitness sample only on the declared read and refuses empty bodies", async () => {
    const json = harness(() => answer(null)).client;
    await expect(json.api.ADSModule.GetProvisionFitness()).resolves.toBeNull();
    await expect(json.api.ADSModule.GetInstance({ InstanceId: guid })).rejects.toThrow("JObject");
    await expect(harness(() => answer(undefined)).client.api.ADSModule.GetProvisionFitness()).rejects.toThrow("JObject");
  });

  it.each([...controllerCases.map(row => ({ ...row, profile: "2026-12-12" as const })),
    ...minecraftCases.map(row => ({ ...row, profile: "2026-12-13" as const }))])(
    "$operation matches the $profile declaration and decodes its result", async test => {
    const { operation, group, method, Parameters, ReturnTypeName } = test;
    const info = ampOperationInfo(operation, test.profile);
    expect(info.returns).toBe(ReturnTypeName);
    expect(info.isComplexType).toBe(test.IsComplexType);
    expect(info.parameters.map(p => [p.name, p.type, p.optional, p.values])).toEqual(
      Parameters.map(p => [p.Name, p.TypeName, p.Optional, p.ParamEnumValues ?? undefined]));
    const payload = resultFor(operation, ReturnTypeName);
    const { client, requests } = harness(() => answer(payload));
    const api = client.apiFor(test.profile) as unknown as DynamicApi;
    const params = paramsFor(Parameters);
    expect(await api[group][method](params)).toEqual(payload);
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({ body: params, url: "http://fixture.invalid/API/" + operation });
  });

  it("uses GUIDs and action results for the Minecraft backup profile and preserves older calls", async () => {
    const { client, requests } = harness(() => answer({ Status: true }));
    const current = client.apiFor("2026-12-13").LocalFileBackupPlugin;
    await current.TakeBackup({ Title: "fixture", Description: "local", Sticky: false, Local: true, S3: false, BackupWhileRunning: null });
    await current.RestoreBackup({ BackupId: guid, DeleteExistingData: false });
    await expect(current.RestoreBackup({ BackupId: "legacy" })).rejects.toThrow("Guid");
    // @ts-expect-error the observed manager declares Sticky as required
    await expect(current.TakeBackup({ Title: "fixture", Description: "local" })).rejects.toThrow("Sticky");
    await client.api.LocalFileBackupPlugin.TakeBackup({ Title: "fixture", Description: "legacy" });
    await client.api.LocalFileBackupPlugin.RestoreBackup({ BackupId: "legacy" });
    expect(requests).toHaveLength(4);
    expect(requests[1].body).toEqual({ BackupId: guid, DeleteExistingData: false });
  });

  it("changes the request and response types on the selected profile only", async () => {
    const { client, requests } = harness(() => answer({ Status: true }));
    const current = client.apiFor("2026-12-12");
    await current.ADSModule.UpdateInstanceInfo({ InstanceId: guid, ContainerCPUSet: "0-2" });
    await current.FileManagerPlugin.CreateArchive({ PathToArchive: "saves", OverwriteExisting: false });
    const result = await current.Core.RestartAMP();
    expect(result.Status).toBe(true);
    await expect(client.api.Core.RestartAMP()).resolves.toBeUndefined();
    // @ts-expect-error The earlier API has no overwrite field.
    await expect(client.api.FileManagerPlugin.CreateArchive({ PathToArchive: "saves", OverwriteExisting: false })).rejects.toThrow("Unexpected parameter");
    expect(requests).toHaveLength(4);
    const empty = harness(() => answer(undefined));
    await expect(empty.client.apiFor("2026-12-12").Core.UpgradeAMP()).rejects.toThrow("ActionResult");
  });
});

describe("observed changes to public method signatures", () => {
  it("binds the revised request shapes explicitly and preserves the original client", async () => {
    const { client, requests } = harness(url =>
      url.endsWith("GetOIDCLoginURL") ? answer("https://fixture.invalid/") :
      url.endsWith("OIDCLogin") ? answer({ success: true }) : answer(undefined));
    const updated = client.apiFor("2026-12-12");
    await updated.WebhookPlugin.TriggerWebhookEvent({ data: "sample" });
    await updated.WebhookPlugin.TriggerWebhookEvent();
    await updated.Core.GetOIDCLoginURL({ redirect_uri: "https://fixture.invalid/" });
    const login = { code: "example", state: "test", redirect_uri: "https://fixture.invalid/", serverId: null };
    await updated.Core.OIDCLogin(login);
    expect(requests.map(r => r.body)).toEqual([
      { data: "sample" }, {},
      { redirect_uri: "https://fixture.invalid/" }, login,
    ]);
    // @ts-expect-error The dated signature places state on the callback.
    await expect(updated.Core.GetOIDCLoginURL({ state: "sample" })).rejects.toThrow("Unexpected parameter");
    // @ts-expect-error The revised callback requires state.
    await expect(updated.Core.OIDCLogin({ code: "sample", redirect_uri: "url", serverId: null })).rejects.toThrow("state");
    // @ts-expect-error The original contract still requires payload.
    await expect(client.api.WebhookPlugin.TriggerWebhookEvent()).rejects.toThrow("payload");
    // @ts-expect-error The input cannot select an unregistered contract.
    expect(() => client.apiFor("latest")).toThrow("contract profile");
    expect(requests).toHaveLength(4);
    await client.api.Core.GetOIDCLoginURL({ state: "sample" });
    expect(requests.at(-1)?.body).toEqual({ state: "sample" });
  });
});

describe("native session lifecycle", () => {
  it("keeps public controller metadata separate from authenticated requests", async () => {
    const { client, requests } = harness(url => answer(url.endsWith("/GetAPISpec")
      ? { result: { Core: { GetAPISpec: { Parameters: [] } } } } : { ModuleName: "ADS" }));
    await expect(client.readPublic("Core/GetAPISpec")).resolves.toHaveProperty("Core.GetAPISpec");
    await expect(client.readPublic("Core/GetModuleInfo")).resolves.toHaveProperty("ModuleName");
    // @ts-expect-error Runtime and static checks both restrict the anonymous API.
    await expect(client.readPublic("Core/GetTasks")).rejects.toThrow("Only public controller metadata");
    expect(requests.map(r => r.body)).toEqual([{}, {}]);
    expect(client.getSessionId()).toBe("fixture-session");
    await client.api.Core.GetModuleInfo();
    expect(requests.map(r => r.authorization)).toEqual([null, null, "Bearer fixture-session"]);
    expect(requests[2].body).toEqual({});
  });

  it.each(["http", "envelope"])("clears an expired session on %s failure and authenticates only for a new request", async kind => {
    const { client, requests } = harness(url => {
      if (url.endsWith("/Login")) return answer({ success: true, sessionID: "renewed" });
      if (url.endsWith("/GetTasks")) return answer([]);
      return kind === "http" ? new Response("Expired", { status: 401 }) : answer({ Title: "Session expired" });
    });
    await expect(client.api.Core.Restart()).rejects.toMatchObject({ statusCode: 401 });
    expect(requests).toHaveLength(1);
    expect(client.getSessionId()).toBeUndefined();
    await expect(client.api.Core.GetTasks()).resolves.toEqual([]);
    expect(requests.map(req => req.url.split("/").at(-1))).toEqual(["Restart", "Login", "GetTasks"]);
    expect(requests.map(r => r.authorization)).toEqual(["Bearer fixture-session", null, "Bearer renewed"]);
    expect(requests[2].body).toEqual({});
  });

  it("never starts an empty login and leaves failed login and permission denials isolated", async () => {
    let calls = 0;
    const client = new AmpClient({ baseUrl: "http://fixture.invalid", sessionId: "fixture",
      fetchImpl: async () => { calls++; return new Response(null, { status: 401 }); } });
    await expect(client.api.Core.GetTasks()).rejects.toBeInstanceOf(AmpApiError);
    await expect(client.api.Core.GetTasks()).rejects.toThrow("No AMP credentials");
    await expect(client.api.Core.Logout()).rejects.toThrow("No AMP session");
    expect(calls).toBe(1);
    const denied = harness(url => new Response(null, { status: url.endsWith("/Login") ? 401 : 403 }));
    await expect(denied.client.api.Core.GetTasks()).rejects.toMatchObject({ statusCode: 403 });
    await expect(denied.client.api.Core.Login({ username: "demo", password: "fixture", token: "", rememberMe: false }))
      .rejects.toMatchObject({ statusCode: 401 });
    expect(denied.client.getSessionId()).toBe("fixture-session");
    expect(denied.requests).toHaveLength(2);
  });

  it("keeps the complete login object when a result code accompanies success", async () => {
    const { client } = harness(() => answer({ success: true, result: 0, sessionID: "synthetic" }));
    const data = await client.api.Core.Login({ username: "fixture", password: "demo", token: "", rememberMe: false });
    expect(data.result).toBe(0);
    expect(client.getSessionId()).toBe("synthetic");
  });

  it.each(["logout", "expiry"])("a late %s response cannot displace a newer login", async kind => {
    let respond!: (response: Response) => void;
    const delayed = new Promise<Response>(resolve => { respond = resolve; });
    const { client } = harness(url => url.endsWith("/Login") ? answer({ sessionID: "new" }) : delayed);
    const pending = kind === "logout" ? client.api.Core.Logout() : client.api.Core.GetTasks();
    await client.api.Core.Login({ username: "demo", password: "fixture", token: "", rememberMe: false });
    respond(new Response(null, { status: kind === "logout" ? 204 : 401 }));
    if (kind === "logout") await expect(pending).resolves.toBeUndefined();
    else await expect(pending).rejects.toBeInstanceOf(AmpApiError);
    expect(client.getSessionId()).toBe("new");
  });
});

it("validates calendar dates, transport URLs, file ranges and JSON structures before dispatch", () => {
  const audit = (Before: string) => prepareAmpOperation("Core/GetAuditLogEntries", { Before, Count: 10 });
  expect(() => audit("2024-02-29T23:59:59.1234567-07:00")).not.toThrow();
  for (const stamp of ["2025-02-29T00:00:00Z", "2026-04-31T12:00Z", "2026-03-01T24:00Z", "0000-01-01T12:00Z"]) {
    expect(() => audit(stamp)).toThrow("Before");
  }
  const download = (Source: string) => prepareAmpOperation("FileManagerPlugin/DownloadFileFromURL", { Source, TargetDirectory: "/" });
  expect(() => download("https://fixture.invalid/example")).not.toThrow();
  expect(() => download("https://demo:fixture@fixture.invalid/example")).toThrow("Source");
  expect(() => download("file:///example")).toThrow("Source");
  expect(() => prepareAmpOperation("FileManagerPlugin/ReadFileChunk", { Filename: "one", Offset: -1 })).toThrow("file range");
  const data: Record<string, unknown> = {};
  data.circular = data;
  expect(() => prepareAmpOperation("Core/SetConfigs", { data })).toThrow("structure limit");
  let accessed = false;
  const unsafe = { get key() { accessed = true; return "value"; } };
  expect(() => prepareAmpOperation("Core/SetConfigs", { data: unsafe })).toThrow("accessors");
  expect(accessed).toBe(false);
  expect(() => prepareAmpOperation("Core/GetConfigs", { nodes: new Array(5) })).toThrow("collection size");
});

it("normalizes supported envelopes and rejects incorrect primitive, collection and nested response types", async () => {
  const value = (body: unknown) => harness(() => answer(body)).client.api.Core;
  expect(await value({ result: false }).CurrentSessionHasPermission({ PermissionNode: "p" })).toBe(false);
  expect(await value({ Result: guid }).GetNewGuid()).toBe(guid);
  expect(await value({ result: "name" }).GetUserList()).toEqual({ result: "name" });
  expect(await value({ Result: "first", name: "second" }).GetUserList()).toEqual({ Result: "first", name: "second" });
  expect(await value({ result: { label: "user" } }).GetUserList()).toEqual({ label: "user" });
  expect(await value({ Result: "fixture", Text: "keep" }).GetScheduleData()).toEqual({ Result: "fixture", Text: "keep" });
  expect(await value({ result: { Status: true, Result: guid } }).CreateRole({ Name: "demo" })).toMatchObject({ Result: guid });
  await expect(value(false).SetConfigs({ data: { a: "a" } })).rejects.toThrow("configuration update failed");
  await expect(value({ Status: true, Result: "bad" }).CreateRole({ Name: "demo" })).rejects.toThrow("ActionResult<Guid>");
  await expect(value({ Status: true, Reason: {} }).Restart()).rejects.toThrow("ActionResult");
  await expect(value("yes").CurrentSessionHasPermission({ PermissionNode: "p" })).rejects.toBeInstanceOf(AmpApiError);
  await expect(value([false]).GetTasks()).rejects.toBeInstanceOf(AmpApiError);
  await expect(value({ nested: [false] }).GetSettingsSpec()).rejects.toBeInstanceOf(AmpApiError);
  await expect(value({ wrong: "id" }).GetRoleIds()).rejects.toBeInstanceOf(AmpApiError);
});

// These assertions are checked by tsc, including the compile-time parameter and result mappings.
function checkTypes(api: AmpApi) {
  const tasks: Promise<Record<string, unknown>[]> = api.Core.GetTasks();
  const role: Promise<{ Status: true; Result: string }> = api.Core.CreateRole({ Name: "example" });
  const granted: Promise<boolean> = api.Core.CurrentSessionHasPermission({ PermissionNode: "example" });
  const requirements: Promise<(Record<string, unknown> | string | number)[]> = api.Core.GetAuthenticationRequirements({ username: "fixture" });
  api.ADSModule.UpdateInstanceInfo({ InstanceId: "a", Suspended: null });
  // @ts-expect-error The API takes InstanceName, not an instance ID.
  api.ADSModule.DeleteInstance({ InstanceId: "missing" });
  // @ts-expect-error Required parameters must be supplied.
  api.Core.GetRole();
  // @ts-expect-error A controller-only action cannot target an instance.
  api.ADSModule.GetInstances({}, "instance");
  // @ts-expect-error An unknown operation is not callable.
  api.Core.Unregistered();
  // @ts-expect-error Optional enum values must match the specification.
  api.ADSModule.DeployTemplate({ TemplateID: 1, PostCreate: 8 });
  return { tasks, role, granted, requirements };
}
void checkTypes;
