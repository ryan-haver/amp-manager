import { afterEach, beforeEach, expect, it } from "vitest";
import { runCli } from "./cli-terminal.js";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { once } from "node:events";
import { controllerSpec as signedControllerSpec, guid, resultFor, spec } from "./native-fixtures.js";

const password = "private-fixture-password";
const serviceToken = "private-fixture-service-value";
const serviceGuid = "11111111-1111-4111-8111-111111111111";
const username = "private-login";
const session = "private-session";
const target = "private-game-server";
const controllerSpec = {
  Core: { GetAPISpec: spec.Core.GetAPISpec, GetModuleInfo: spec.Core.GetModuleInfo },
  ADSModule: { GetInstances: spec.ADSModule.GetInstances, GetInstanceStatuses: spec.ADSModule.GetInstanceStatuses },
};
const instanceSpec = {
  Core: { ...controllerSpec.Core, GetStatus: spec.Core.GetStatus, GetTasks: spec.Core.GetTasks,
    GetScheduleData: spec.Core.GetScheduleData, GetSettingsSpec: spec.Core.GetSettingsSpec },
  FileManagerPlugin: { GetDirectoryListing: spec.FileManagerPlugin.GetDirectoryListing },
  LocalFileBackupPlugin: { GetBackups: { Parameters: [], ReturnTypeName: "IEnumerable<JObject>" } },
};
const publicSpec = {
  Core: {
    ...controllerSpec.Core,
    GetOIDCLoginURL: { ...spec.Core.GetOIDCLoginURL, Parameters: spec.Core.GetOIDCLoginURL.Parameters.slice(1) },
    OIDCLogin: { ...spec.Core.OIDCLogin, Parameters: [...spec.Core.OIDCLogin.Parameters, { Name: "state", TypeName: "String", Optional: false }] },
  },
  WebhookPlugin: { TriggerWebhookEvent: { ...spec.WebhookPlugin.TriggerWebhookEvent, Parameters: [
    { Name: "data", TypeName: "String", Optional: true }, { Name: "payload", TypeName: "String", Optional: true },
  ] } },
};
const inventory = { InstanceID: guid, InstanceName: target };
type Row = Record<string, unknown>;
type Handler = (method: string, data: Row, instance: boolean, authenticated: boolean) => unknown;
let server: http.Server;
let origin: string;
let requests: { method: string; data: Row; path: string; authorization?: string }[];
let handler: Handler;
const normal: Handler = (method, _data, instance, authenticated) => {
  switch (method) {
    case "Core/Login": return { success: true, sessionID: session, result: 0 };
    case "Core/Logout": return undefined;
    case "Core/GetAPISpec": return { result: !authenticated ? publicSpec : instance ? instanceSpec : controllerSpec };
    case "Core/GetModuleInfo": return { AMPVersion: "2.6.0.0 Release", ModuleName: instance ? "Example" : "ADS", address: origin };
    case "ADSModule/GetInstances": return [{ AvailableInstances: [inventory] }];
    case "ADSModule/GetInstanceStatuses": return [{ ...inventory, Running: true }];
    case "Core/GetStatus": return { State: "Ready" };
    case "Core/GetScheduleData": return { Task: password };
    case "Core/GetSettingsSpec": return { Example: [{ SettingNode: "a", Private: session }] };
    case "FileManagerPlugin/GetDirectoryListing": return [{ Filename: password, SizeBytes: 0, IsDirectory: false }];
    case "LocalFileBackupPlugin/GetBackups": return [{ Name: password }];
    case "Core/GetTasks": return [{ Id: guid }];
    default: throw new Error("Unexpected fixture request");
  }
};
beforeEach(async () => {
  requests = [];
  handler = normal;
  server = http.createServer(async (req, res) => {
    try {
      const body: Buffer[] = [];
      for await (const chunk of req) body.push(Buffer.from(chunk));
      const data = JSON.parse(Buffer.concat(body).toString("utf8"));
      const path = req.url!;
      const method = path.split("/API/").at(-1)!;
      const authorization = req.headers.authorization;
      requests.push({ method, data, path, authorization });
      const response = handler(method, data, path.includes("/Servers/"), authorization === "Bearer " + session);
      if (response === "throttled") {
        res.writeHead(429);
        res.end(password);
        return;
      }
      if (response === "unauthorized") {
        res.writeHead(401);
        res.end(password);
        return;
      }
      if (response === "redirect") {
        res.writeHead(307, { Location: origin + "/unapproved" });
        res.end();
        return;
      }
      res.writeHead(response === undefined ? 204 : 200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(response));
    } catch { res.writeHead(500); res.end(); }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  origin = "http://127.0.0.1:" + (server.address() as { port: number }).port;
});
afterEach(async () => {
  const closed = once(server, "close");
  server.close();
  server.closeAllConnections();
  await closed;
});

async function cli(args: string[], url = origin, pass = password, input?: string[], service = "", account = username) {
  const env = { ...process.env, AMP_API_URL: url, AMP_USERNAME: account, AMP_PASSWORD: pass,
    AMP_SERVICE_LOGIN_TOKEN: service, NODE_TLS_REJECT_UNAUTHORIZED: "1" };
  const { out, err, code } = await runCli(["scripts/amp-live.mjs", ...args], env, input);
  for (const privateValue of [username, password, session, serviceToken, serviceGuid, target, origin, guid, "012345", "012 345", "private-setup-key"]) {
    expect(out + err).not.toContain(privateValue);
  }
  const report = JSON.parse(out);
  expect(code).toEqual(report.success ? 0 : 1);
  return report;
}

it("compares the visible public contract and reports execution separately even with account settings present", async () => {
  const report = await cli(["--public"]);
  expect(report).toMatchObject({ success: true, mode: "public", executed: 2,
    execution: { bundledSucceeded: 2, bundledTotal: 179, failed: 0 },
    catalogs: { controller: { visible: 5, matched: 5, declaredParameters: 7, matchedParameters: 7,
      overrides: { "Core/GetOIDCLoginURL": "2026-12-12", "Core/OIDCLogin": "2026-12-12",
        "WebhookPlugin/TriggerWebhookEvent": "2026-12-12" } } } });
  expect(requests.map(r => r.method)).toEqual(["Core/GetModuleInfo", "Core/GetAPISpec"]);
  expect(requests.map(r => r.data)).toEqual([{}, {}]);
  expect(requests.every(r => !r.authorization)).toBe(true);
});

it("does not count unsupported or partially matching signatures as compatible", async () => {
  const changed = structuredClone(publicSpec);
  changed.Core.GetOIDCLoginURL.Parameters[0].Optional = false;
  handler = (name, ...args) => name === "Core/GetAPISpec" ? changed : normal(name, ...args);
  const report = await cli(["--public", "--signatures"]);
  expect(report.success).toBe(false);
  expect(report.catalogs.controller.changed).toEqual(["Core/GetOIDCLoginURL"]);
  expect(report.catalogs.controller.signatures["Core/GetOIDCLoginURL"]).toEqual(["String", [["redirect_uri", "String", false]], false]);
});

it("can require every bundled method to be visible and matched across the selected catalogs", async () => {
  const partial = await cli(["--authenticated", "--require-full-catalog"]);
  expect(partial).toMatchObject({ success: false, failure: "incomplete-bundled-catalog",
    coverage: { bundledMatched: 4, bundledTotal: 179 }, execution: { bundledSucceeded: 6,
      byScope: { controller: { succeeded: 6, visibleSucceeded: 4, visibleTotal: 4, skipped: 0, failed: 0 } } } });
  handler = (name, ...args) => name === "Core/GetAPISpec" ? spec : normal(name, ...args);
  const full = await cli(["--authenticated", "--require-full-catalog"]);
  expect(full).toMatchObject({ success: true, coverage: { bundledMatched: 179, bundledTotal: 179 },
    execution: { bundledSucceeded: 6, bundledTotal: 179 } });
});

it("requires all controller methods with 2.8.0.8 signatures on that exact release", async () => {
  let catalog = structuredClone(signedControllerSpec);
  handler = (name, ...args) => name === "Core/GetModuleInfo" ? { AMPVersion: "2.8.0.8 Release", ModuleName: "ADS" }
    : name === "Core/GetAPISpec" ? catalog : normal(name, ...args);
  const args = ["--authenticated", "--require-full-catalog"];
  const pass = await cli(args);
  expect(pass).toMatchObject({ success: true, catalogs: { controller: { controller28: { visible: 206, matched: 206, total: 206 } } },
    authentication: { scope: "controller", signedIn: true, logout: "confirmed" },
    execution: { controllerSucceeded: 6, controllerTotal: 206 } });
  delete catalog.StorePlugin.GetAvailableStores;
  expect(await cli(args)).toMatchObject({ success: false, failure: "incomplete-controller-catalog",
    catalogs: { controller: { controller28: { visible: 205, matched: 205, total: 206 } } } });
  catalog = structuredClone(signedControllerSpec);
  catalog.Core.RestartAMP = spec.Core.RestartAMP;
  expect(await cli(args)).toMatchObject({ success: false, failure: "incomplete-controller-catalog",
    catalogs: { controller: { matched: 206, controller28: { visible: 206, matched: 205, total: 206 } } } });
  expect(requests.at(-1)?.method).toBe("Core/Logout");
});

it("checks a separately configured instance directly without controller inventory or proxy calls", async () => {
  handler = (name, data, _instance, authenticated) => normal(name, data, true, authenticated);
  const report = await cli(["--authenticated", "--direct-instance", "--service-login"], origin, "", undefined, serviceToken);
  expect(report).toMatchObject({ success: true, executed: 10,
    catalogs: { "direct-instance": { visible: 8, matched: 8 } },
    authentication: { scope: "direct-instance", signedIn: true, logout: "confirmed" } });
  expect(report.execution).not.toHaveProperty("controllerSucceeded");
  expect(requests.every(r => r.path === "/API/" + r.method)).toBe(true);
  expect(requests.map(r => r.method)).toEqual(["Core/Login", "Core/GetModuleInfo", "Core/GetAPISpec", "Core/GetStatus",
    "Core/GetTasks", "Core/GetScheduleData", "Core/GetSettingsSpec", "FileManagerPlugin/GetDirectoryListing",
    "LocalFileBackupPlugin/GetBackups", "Core/Logout"]);
});

it("refuses ambiguous direct-instance options and stops if the endpoint is ADS", async () => {
  const direct = ["--authenticated", "--direct-instance"];
  for (const other of [["--instance", guid], ["--all-running"], ["--sample-running"], ["--default-reads"], ["--deployment-reads"], ["--require-full-catalog"]]) {
    expect((await cli([...direct, ...other])).success).toBe(false);
  }
  expect((await cli(["--public", "--direct-instance"])).success).toBe(false);
  expect(requests).toHaveLength(0);
  expect(await cli(direct)).toMatchObject({ success: false, failure: "expected-instance-endpoint" });
  expect(requests.map(r => r.method)).toEqual(["Core/Login", "Core/GetModuleInfo", "Core/Logout"]);
});

it("reports an instance HTTP 401 without replay or attributing controller success to the instance", async () => {
  const limited = {
    WebhookPlugin: signedControllerSpec.WebhookPlugin,
    Core: Object.fromEntries(["GetWebauthnCredentialIDs", "EnableTwoFactor", "ConfirmTwoFactorSetup", "ChangeUserPassword",
      "GetOIDCLoginURL", "OIDCLogin", "GetModuleInfo", "GetAPISpec", "GetAuthenticationRequirements", "Login"]
      .map(method => [method, signedControllerSpec.Core[method]])),
  };
  handler = (name, data, instance, authenticated) => {
    if (name === "Core/GetStatus") return "unauthorized";
    if (name === "Core/GetAPISpec") return instance ? limited : signedControllerSpec;
    return normal(name, data, instance, authenticated);
  };
  const report = await cli(["--authenticated", "--instance", guid]);
  expect(report).toMatchObject({ success: false, failure: "http-401",
    authentication: { scope: "controller", signedIn: true, logout: "unconfirmed" },
    catalogs: { controller: { matched: 206 }, instance: { matched: 11, matchedParameters: 21 } },
    execution: { controllerSucceeded: 5, failed: 1 } });
  expect(report.checks.at(-1)).toEqual({ scope: "instance", operation: "Core/GetStatus", ok: false, failure: "http-401" });
  expect(requests.filter(r => r.method === "Core/Login")).toHaveLength(1);
  expect(requests.filter(r => r.method === "Core/GetStatus")).toHaveLength(1);
  expect(requests.at(-1)?.method).toBe("Core/GetStatus");
});

it("uses a temporary login and the single explicit instance for read-only metadata without echoing private values", async () => {
  const report = await cli(["--authenticated", "--instance", target]);
  expect(report).toMatchObject({ success: true, visibleInstances: 1, catalogs: {
    controller: { matched: 4, version: "2.6.0.0" }, instance: { matched: 8 },
  } });
  expect(requests[0].data).toEqual({ username, password, token: "", rememberMe: false });
  expect(requests[0].authorization).toBeUndefined();
  expect(requests.slice(1).every(r => r.authorization === "Bearer " + session && !("SESSIONID" in r.data))).toBe(true);
  expect(requests.map(r => r.method)).toEqual([
    "Core/Login", "Core/GetModuleInfo", "Core/GetAPISpec", "ADSModule/GetInstances", "ADSModule/GetInstanceStatuses",
    "Core/GetModuleInfo", "Core/GetAPISpec", "Core/GetStatus", "Core/GetTasks", "Core/GetScheduleData",
    "Core/GetSettingsSpec", "FileManagerPlugin/GetDirectoryListing", "LocalFileBackupPlugin/GetBackups", "Core/Logout",
  ]);
  expect(requests.slice(5, -1).every(r => r.path === "/API/ADSModule/Servers/" + guid + "/API/" + r.method)).toBe(true);
});

it.each([0, 1, 2])("uses only fixed deployment metadata requests with %i active datastores and saves no payloads", async count => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "amp-deployment-reads-"));
  handler = (name, data, instance, authenticated) => {
    if (name === "Core/GetAPISpec") return signedControllerSpec;
    if (name === "ADSModule/GetDatastores") return [{ Id: 77, Active: false },
      ...Array.from({ length: count }, (_, Id) => ({ Id, Active: true, Private: password }))];
    if (["Core/Login", "Core/Logout", "Core/GetModuleInfo", "ADSModule/GetInstances"].includes(name)) {
      return normal(name, data, instance, authenticated);
    }
    const [group, method] = name.split("/");
    return resultFor(name, signedControllerSpec[group][method].ReturnTypeName);
  };
  try {
    const args = ["scripts/amp-live.mjs", "--authenticated", "--default-reads", "--deployment-reads", "--require-full-catalog", "--save-report"];
    const { code, out, err } = await runCli(args, { ...process.env, AMP_API_URL: origin, AMP_USERNAME: username, AMP_PASSWORD: password,
      AMP_STATE_DIR: root, NODE_TLS_REJECT_UNAUTHORIZED: "1" });
    expect(code, err).toBe(0);
    const report = JSON.parse(out);
    expect(report).toMatchObject({ success: true, execution: { controllerSucceeded: count === 1 ? 30 : 28, skipped: count === 1 ? 0 : 2 } });
    expect(requests.filter(r => r.method === "Core/GetPermissionsSpec").map(r => r.data)).toEqual([{}]);
    const files = fs.readdirSync(path.join(root, "lab-reports"));
    expect(files).toHaveLength(1);
    expect(files[0]).toMatch(/^live-[a-f\d-]+\.json$/);
    const saved = fs.readFileSync(path.join(root, "lab-reports", files[0]), "utf8");
    expect(JSON.parse(saved)).toEqual(report);
    for (const value of [target, username, password, guid, session, origin]) expect(saved + out + err).not.toContain(value);
    expect(requests.filter(r => r.method === "ADSModule/GetDatastore").map(r => r.data)).toEqual(count === 1 ? [{ id: 0 }] : []);
    expect(requests.filter(r => r.method === "ADSModule/GetDatastoreInstances").map(r => r.data)).toEqual(count === 1 ? [{ datastoreId: 0 }] : []);
    expect(requests.find(r => r.method === "ADSModule/GetProvisionArguments")?.data).toEqual({ ModuleName: "Minecraft" });
    expect(requests.every(r => !r.path.includes("/Servers/") && !/\/(?:GetConfig|GetSettingValues|GetUserInfo|Set|Install|Create)/.test(r.method))).toBe(true);
    expect(requests.at(-1)?.method).toBe("Core/Logout");
  } finally { fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); }
});

it("uses no instance route without an explicit target", async () => {
  const report = await cli(["--authenticated"]);
  expect(report).toMatchObject({ success: true, visibleInstances: 1, executed: 6 });
  expect(requests.some(r => r.path.includes("/Servers/"))).toBe(false);
});

it("submits hidden password and one-time code once, preserving leading zeroes and logging out", async () => {
  const report = await cli(["--authenticated", "--prompt", "--two-factor"], origin, "", [password, "012 345"]);
  expect(report.success).toBe(true);
  expect(requests[0].data).toEqual({ username, password, token: "012345", rememberMe: false });
  expect(requests.filter(r => r.method === "Core/Login")).toHaveLength(1);
  expect(requests.at(-1)?.method).toBe("Core/Logout");
});

it("uses a launcher service login only on explicit selection and signs out the temporary session", async () => {
  const result = await cli(["--authenticated", "--service-login"], origin, "", undefined, serviceToken);
  expect(result.success).toBe(true);
  expect(requests[0].data).toEqual({ username, password: "", token: serviceToken, rememberMe: false });
  expect(requests[0].authorization).toBeUndefined();
  expect(requests.slice(1).every(r => r.authorization === "Bearer " + session && !("token" in r.data))).toBe(true);
  expect(requests.at(-1)?.method).toBe("Core/Logout");
  expect((await cli(["--authenticated"], origin, "", undefined, serviceToken)).failure).toBe("missing-password");
  expect(requests.filter(r => r.method === "Core/Login")).toHaveLength(1);
});

it("rejects missing, inline, mixed and public service-login inputs without contacting AMP", async () => {
  const service = ["--authenticated", "--service-login"];
  expect((await cli(service, origin, "")).failure).toBe("missing-service-login-token");
  expect((await cli(service, origin, password, undefined, serviceToken)).failure).toBe("choose-one-login-method");
  for (const args of [["--public", "--service-login"], ["--authenticated", "--service-login=" + serviceToken],
    [...service, "--prompt"], [...service, "--two-factor"]]) {
    expect((await cli(args, origin, "", undefined, serviceToken)).success).toBe(false);
  }
  expect(requests).toHaveLength(0);
});

it("does not disclose a declined service login or try another sign-in method", async () => {
  handler = () => ({ success: false, resultReason: serviceToken });
  const result = await cli(["--authenticated", "--service-login"], origin, "", undefined, serviceToken);
  expect(result).toMatchObject({ success: false, executed: 0 });
  expect(requests.map(r => r.method)).toEqual(["Core/Login"]);
});

const promptService = ["--authenticated", "--prompt-service-login"];
it("reads a combined login from a hidden prompt without needing a launcher username", async () => {
  const result = await cli(promptService, origin, "", [username + ":" + serviceGuid], "", "");
  expect(result.success).toBe(true);
  expect(requests[0].data).toEqual({ username, password: "", token: serviceGuid, rememberMe: false });
  expect(requests.filter(r => r.method === "Core/Login")).toHaveLength(1);
  expect(requests.at(-1)?.method).toBe("Core/Logout");
  expect(requests.slice(1).every(r => !("token" in r.data) && !("username" in r.data))).toBe(true);
});

it("rejects wrong-account, malformed or cancelled service prompts and refuses noninteractive input", async () => {
  for (const input of ["", ":", username + ":", serviceGuid, ":" + serviceGuid, username + ":" + password,
    username + ":" + serviceGuid + ":extra", username + ":private-setup-key", "bad user:" + serviceGuid]) {
    expect((await cli(promptService, origin, "", [input])).failure).toBe("invalid-service-login");
  }
  expect((await cli(promptService, origin, "", ["another:" + serviceGuid])).failure).toBe("service-login-username-mismatch");
  expect((await cli(promptService, origin, "", ["\x03"])).failure).toBe("input-cancelled");
  expect((await cli(promptService, origin, "")).failure).toBe("interactive-terminal-required");
  expect(requests).toHaveLength(0);
});

it("rejects inline, public and ambiguous service prompts before contacting the controller", async () => {
  expect((await cli(promptService)).failure).toBe("choose-one-login-method");
  expect((await cli(promptService, origin, "", undefined, serviceToken)).failure).toBe("choose-one-login-method");
  for (const flag of ["--prompt", "--two-factor", "--service-login"]) {
    expect((await cli([...promptService, flag], origin, "")).failure).toBe("choose-one-login-method");
  }
  expect((await cli(["--public", "--prompt-service-login"], origin, "")).failure).toBe("public-mode-takes-no-account-or-instance");
  expect((await cli(["--authenticated", "--prompt-service-login=" + serviceGuid], origin, "")).failure).toBe("invalid-command-options");
  expect(requests).toHaveLength(0);
});

it("redacts a refused combined login without retrying", async () => {
  handler = (_method, data) => ({ success: false, resultReason: String(data.username) + ":" + data.token });
  const result = await cli(promptService, origin, "", [username + ":" + serviceGuid]);
  expect(result).toMatchObject({ success: false, executed: 0 });
  expect(requests.map(r => r.method)).toEqual(["Core/Login"]);
});

it("can prompt for the second factor with a launcher password and never retries a rejected code", async () => {
  handler = (_, data) => ({ success: false, resultReason: "Invalid 2FA code " + data.token });
  const report = await cli(["--authenticated", "--two-factor"], origin, password, ["012345"]);
  expect(report).toMatchObject({ success: false, failure: "additional-factor-required", executed: 0 });
  expect(requests.map(r => r.method)).toEqual(["Core/Login"]);
  expect(requests[0].data).toEqual({ username, password, token: "012345", rememberMe: false });
});

it("refuses malformed codes, setup keys and cancellation before sending credentials", async () => {
  for (const value of ["", "12345", "private-setup-key", "123456789"]) {
    const report = await cli(["--authenticated", "--two-factor"], origin, password, [value]);
    expect(report.failure).toBe("invalid-one-time-code");
  }
  const cancel = await cli(["--authenticated", "--prompt", "--two-factor"], origin, "", [password, "\x03"]);
  expect(cancel.failure).toBe("input-cancelled");
  expect(requests).toHaveLength(0);
});

it("requires a terminal and refuses inline codes and conflicting modes before network access", async () => {
  expect((await cli(["--authenticated", "--two-factor"])).failure).toBe("interactive-terminal-required");
  for (const args of [["--authenticated", "--two-factor=012345"], ["--authenticated", "--two-factor", "012345"],
    ["--public", "--default-reads"], ["--public", "--all-running"], ["--authenticated", "--all-running", "--sample-running"],
    ["--authenticated", "--all-running", "--instance", guid],
    ["--public", "--two-factor"], ["--public", "--sample-running"], ["--authenticated", "--instance", guid, "--sample-running"]]) {
    expect((await cli(args)).success).toBe(false);
  }
  expect(requests).toHaveLength(0);
});

it("checks every distinct running manager without changing game state and counts all default reads", async () => {
  const ids = [guid, "11111111-0000-4000-8000-000000000012", "11111111-0000-4000-8000-000000000013"];
  const running = ids.map(InstanceID => ({ InstanceID, Module: "Minecraft", Running: true }));
  handler = (method, data, instance, authenticated) => {
    if (method === "ADSModule/GetInstances") return [{ AvailableInstances: [...running, running[0],
      { InstanceID: "do-not-start", Module: "Minecraft", Running: false },
      { InstanceID: "skip-ads", Module: "ADSModule", Running: true }] }];
    if (method === "Core/GetAPISpec" && !instance) return { result: signedControllerSpec };
    if (["Core/Login", "Core/Logout", "Core/GetModuleInfo", "Core/GetAPISpec"].includes(method)) {
      return normal(method, data, instance, authenticated);
    }
    const [group, operation] = method.split("/");
    return resultFor(method, signedControllerSpec[group][operation].ReturnTypeName);
  };
  const report = await cli(["--authenticated", "--all-running", "--default-reads", "--require-full-catalog"]);
  expect(report).toMatchObject({ success: true, visibleInstances: 6, selectedManagers: 3, executed: 15,
    execution: { defaultReadsSucceeded: 12, defaultReadsTotal: 12, controllerDefaultReadsSucceeded: 12, failed: 0 } });
  expect(requests.find(r => r.method === "ADSModule/GetInstance")?.data).toEqual({ InstanceId: guid });
  expect(requests.filter(r => r.path.includes("/Servers/")).map(r => r.path)).toEqual(
    ids.flatMap(id => ["Core/GetModuleInfo", "Core/GetAPISpec", "Core/GetStatus"].map(op => "/API/ADSModule/Servers/" + id + "/API/" + op)));
  expect(requests.at(-1)?.method).toBe("Core/Logout");
});

it("fails the explicit default-read check when the controller advertises only a partial set", async () => {
  const report = await cli(["--authenticated", "--default-reads"]);
  expect(report).toMatchObject({ success: false, failure: "incomplete-default-reads",
    execution: { defaultReadsSucceeded: 3, defaultReadsTotal: 12, skipped: 9 } });
  expect(requests.at(-1)?.method).toBe("Core/Logout");
});

it("keeps default controller reads incomplete when a missing method only succeeds on an instance", async () => {
  const incomplete = structuredClone(signedControllerSpec);
  delete incomplete.Core.GetStatus;
  handler = (name, data, instance, authenticated) => {
    if (name === "Core/GetAPISpec" && !instance) return incomplete;
    if (instance || ["Core/Login", "Core/Logout", "Core/GetModuleInfo", "ADSModule/GetInstances"].includes(name)) {
      return normal(name, data, instance, authenticated);
    }
    const [group, method] = name.split("/");
    return resultFor(name, incomplete[group][method].ReturnTypeName);
  };
  const report = await cli(["--authenticated", "--instance", target, "--default-reads"]);
  expect(report).toMatchObject({ success: false, failure: "incomplete-default-reads",
    execution: { defaultReadsSucceeded: 12, controllerDefaultReadsSucceeded: 11, skipped: 1 } });
  expect(requests.filter(r => r.method === "Core/GetStatus").map(r => r.path)).toEqual(["/API/ADSModule/Servers/" + guid + "/API/Core/GetStatus"]);
});

it("samples only metadata and status on at most two already-running AMP processes of distinct modules", async () => {
  const other = "856cff5c-dc43-4226-a3a1-56255620023f";
  const row = (id: string, module: string, running?: boolean) => ({
    InstanceID: id, Module: module, Running: running, AppState: running ? "Stopped" : "Ready",
  });
  handler = (name, ...args) => name === "ADSModule/GetInstances" ? [{ AvailableInstances: [
    row(other, "ADS", true), row(other, "Example", false), row(other, "Example"),
    row(guid, "Minecraft", true), row(guid, "GenericModule", true), row(other, "Minecraft", true),
    row(other, "GenericModule", true), row("d16902c2-1870-4152-b317-4d46150961e5", "Example", true),
  ] }] : normal(name, ...args);
  const report = await cli(["--authenticated", "--sample-running"]);
  expect(report).toMatchObject({ success: true, executed: 7, visibleInstances: 8 });
  expect(Object.keys(report.catalogs)).toEqual(["controller", "sample-1", "sample-2"]);
  expect(JSON.stringify(report)).not.toContain(other);
  expect(requests.filter(r => r.path.includes("/Servers/")).map(r => r.path)).toEqual(
    [guid, other].flatMap(id => ["Core/GetModuleInfo", "Core/GetAPISpec", "Core/GetStatus"].map(
      op => "/API/ADSModule/Servers/" + id + "/API/" + op)));
  expect(requests.at(-1)?.method).toBe("Core/Logout");
});

it("fails the sample and logs out when no AMP process is confirmed running", async () => {
  const report = await cli(["--authenticated", "--sample-running"]);
  expect(report).toMatchObject({ success: false, failure: "no-running-instance" });
  expect(requests.some(r => r.path.includes("/Servers/"))).toBe(false);
  expect(requests.at(-1)?.method).toBe("Core/Logout");
});

it("reports a denied instance read separately from login, checks the other module once, and logs out", async () => {
  const other = "856cff5c-dc43-4226-a3a1-56255620023f";
  let denied = false;
  handler = (name, data, instance, authenticated) => {
    if (name === "ADSModule/GetInstances") return [{ Instances: [
      { ...inventory, Module: "Minecraft", Running: true },
      { InstanceID: other, Module: "GenericModule", Running: true },
    ] }];
    if (instance && !denied) { denied = true; return { Status: false, Reason: "no access " + session }; }
    return normal(name, data, instance, authenticated);
  };
  const report = await cli(["--authenticated", "--sample-running"]);
  expect(report).toMatchObject({ success: false, execution: { failed: 1 } });
  expect(report.checks).toContainEqual({ scope: "sample-1", operation: "Core/GetModuleInfo", ok: false, failure: "amp-response-rejected" });
  expect(report.checks).toContainEqual({ scope: "sample-2", operation: "Core/GetStatus", ok: true });
  expect(requests.filter(r => r.method === "Core/Login")).toHaveLength(1);
  expect(requests.at(-1)?.method).toBe("Core/Logout");
});

it("logs into a single verified manager with ADS authorization, then closes both sessions", async () => {
  const child = "fixture-managed-session";
  const grant = "fixture-managed-grant";
  handler = (name, data, instance, authenticated) => {
    if (name === "ADSModule/GetInstances") return [{ AvailableInstances: [{ ...inventory, Running: true, Module: "Minecraft" }] }];
    if (name === "Core/GetAPISpec" && !instance) {
      return { ...controllerSpec, ADSModule: { ...controllerSpec.ADSModule, ManageInstance: spec.ADSModule.ManageInstance } };
    }
    if (name === "ADSModule/ManageInstance") return { Status: true, Result: grant };
    if (instance && name === "Core/Login") return { success: true, sessionID: child };
    return normal(name, data, instance, authenticated || requests.at(-1)?.authorization === "Bearer " + child);
  };
  const report = await cli(["--authenticated", "--managed-login", "--instance", target, "--service-login"], origin, "", undefined, serviceToken);
  expect(report).toMatchObject({ success: true, authentication: { scope: "controller", signedIn: true, logout: "confirmed" },
    managerAuthentication: [{ scope: "instance", signedIn: true, logout: "confirmed" }] });
  expect(requests.find(r => r.method === "ADSModule/ManageInstance")).toMatchObject({
    data: { InstanceId: guid }, authorization: "Bearer " + session });
  const scoped = requests.filter(r => r.path.includes("/Servers/"));
  expect(scoped[0]).toEqual({ method: "Core/Login", path: "/API/ADSModule/Servers/" + guid + "/API/Core/Login",
    authorization: undefined, data: { username, password: "", token: grant, rememberMe: false } });
  expect(scoped.slice(1).every(r => r.authorization === "Bearer " + child)).toBe(true);
  expect(scoped.at(-1)?.method).toBe("Core/Logout");
  expect(requests.at(-1)).toMatchObject({ method: "Core/Logout", authorization: "Bearer " + session });
  for (const secret of [grant, child]) expect(JSON.stringify(report)).not.toContain(secret);
});

it.each(["missing", "stopped", "duplicate", "controller", "invalid-id"])("requires an unambiguous running target before ADS authorization (%s)", async reason => {
  const row = { ...inventory, Running: reason !== "stopped", Module: reason === "controller" ? "ADS" : "Minecraft",
    InstanceID: reason === "invalid-id" ? "not-a-guid" : guid };
  handler = (name, ...args) => {
    if (name === "ADSModule/GetInstances") return [{ AvailableInstances: [row, ...(reason === "duplicate" ? [{ ...row, InstanceName: "other" }] : [])] }];
    if (name === "Core/GetAPISpec" && reason !== "missing") {
      return { ...controllerSpec, ADSModule: { ...controllerSpec.ADSModule, ManageInstance: spec.ADSModule.ManageInstance } };
    }
    return normal(name, ...args);
  };
  const report = await cli(["--authenticated", "--managed-login", "--instance", target]);
  expect(report.success).toBe(false);
  expect(requests.some(r => r.method === "ADSModule/ManageInstance" || r.path.includes("/Servers/"))).toBe(false);
  expect(requests.at(-1)?.method).toBe("Core/Logout");
});

it("rejects broad managed login before sending an account", async () => {
  for (const args of [[], ["--sample-running"], ["--all-running"], ["--direct-instance"]]) {
    expect((await cli(["--authenticated", "--managed-login", ...args])).failure).toBe("managed-login-requires-one-instance");
  }
  expect(requests).toEqual([]);
});

it("signs out without touching an ambiguous target", async () => {
  handler = (name, ...args) => name === "ADSModule/GetInstances" ? [inventory, inventory] : normal(name, ...args);
  const report = await cli(["--authenticated", "--instance", target]);
  expect(report.failure).toBe("target-must-match-exactly-one-visible-instance");
  expect(requests.at(-1)?.method).toBe("Core/Logout");
  expect(requests.some(r => r.path.includes("/Servers/"))).toBe(false);
});

it.each([
  ["blocked", "This request was blocked", "login-blocked", 200],
  ["locked", "Account locked", "login-locked", 200],
  ["multiple causes", "Invalid username or password, or your account is locked", "login-lock-ambiguous", 200],
  ["alternative first", "The account may be locked or the login details incorrect", "login-lock-ambiguous", 200],
  ["future lock", "Invalid password. The account will be locked after another failure", "login-credentials-not-accepted", 200],
  ["negation", "Your account is not locked. Permission denied", "login-not-permitted", 200],
  ["setting", "Invalid login. Check your lockout policy", "login-credentials-not-accepted", 200],
  ["address", "The IP address is temporarily locked", "login-address-locked", 200],
  ["service", "This service login is locked", "login-service-locked", 200],
  ["token address mismatch", "Token was locked to a different IP than the one you are connecting from.", "login-token-address-mismatch", 200],
  ["service binding", "The service token is locked to another IP address", "login-token-address-mismatch", 200],
  ["partial token reason", "Token was locked to", "login-token-locked", 200],
  ["other binding", "The token has been locked to a device", "login-token-locked", 200],
  ["possible binding", "Invalid password or token was locked to a different IP", "login-lock-ambiguous", 200],
  ["request", "Request blocked by lockout policy", "login-blocked", 200],
  ["unspecified lock", "Locked out", "login-lock-unspecified", 200],
  ["temporary", "Your account has been temporarily locked", "login-account-temporarily-locked", 200],
  ["failed attempts", "This account is locked due to too many failed login attempts", "login-account-attempt-limit", 200],
  ["concurrent", "The system is locked for maintenance", "login-lock-unspecified", 200],
  ["unlocked", "Account unlocked, permission denied", "login-not-permitted", 200],
  ["unrelated", "This request was not accepted", "login-declined", 200],
  ["busy", "Too many concurrent sign-ins", "login-limited", 200],
  ["rate", "Rate limited", "login-rate-limited", 200],
  ["throttled", "", "login-rate-limited", 429],
] as const)("distinguishes %s login refusals without exposing their contents or retrying", async (mode, reason, failure, httpStatus) => {
  handler = () => mode === "throttled" ? "throttled" : { success: false, resultReason: reason + " " + password };
  const report = await cli(["--authenticated"]);
  expect(report).toMatchObject({ success: false, failure, executed: 0,
    checks: [{ scope: "controller", operation: "Core/Login", ok: false, failure, httpStatus }] });
  expect(requests.map(r => r.method)).toEqual(["Core/Login"]);
  if (reason) expect(JSON.stringify(report)).not.toContain(reason);
});

it("reports server rejection once, without credential output, retry, or public fallback", async () => {
  handler = () => ({ success: false, resultReason: "Invalid username or password " + password });
  const report = await cli(["--authenticated"]);
  expect(report).toMatchObject({ success: false, failure: "login-credentials-not-accepted", executed: 0 });
  expect(requests.map(r => r.method)).toEqual(["Core/Login"]);
});

it("continues independent reads after a rejected call and signs out in the failure path", async () => {
  handler = (name, ...args) => name === "Core/GetTasks" ? { Status: false, Reason: session } : normal(name, ...args);
  const report = await cli(["--authenticated", "--instance", guid]);
  expect(report).toMatchObject({ success: false, execution: { failed: 1 } });
  expect(requests.at(-2)?.method).toBe("LocalFileBackupPlugin/GetBackups");
  expect(requests.at(-1)?.method).toBe("Core/Logout");
});

it("refuses redirects before a login could be relayed", async () => {
  handler = () => "redirect";
  const report = await cli(["--authenticated"]);
  expect(report.success).toBe(false);
  expect(requests.map(r => r.path)).toEqual(["/API/Core/Login"]);
});

it("rejects missing modes, missing account settings, mixed arguments and insecure remote URLs before dispatch", async () => {
  for (const args of [[], ["--public", "--authenticated"], ["--public", "--instance", "foo"], ["--public", "--prompt"]]) {
    expect((await cli(args)).success).toBe(false);
  }
  expect((await cli(["--authenticated"], origin, "")).failure).toBe("missing-password");
  expect((await cli(["--authenticated", "--prompt"])).failure).toBe("interactive-terminal-required");
  expect((await cli(["--authenticated", "--instance"])).failure).toBe("invalid-command-options");
  expect((await cli(["--authenticated"], "http://example.invalid")).failure).toBe("require-verified-https-or-loopback");
  expect((await cli(["--authenticated"], "https://user:pass@example.invalid")).failure).toBe("require-verified-https-or-loopback");
  expect(requests).toHaveLength(0);
});
