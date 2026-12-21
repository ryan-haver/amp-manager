import { afterEach, beforeEach, expect, it, vi } from "vitest";

const helper = "../../../scripts/lib/amp-sign-in.mjs";
const prompt = "../../../scripts/lib/secret-prompt.mjs";
const guid = "11111111-2222-4444-8888-eeeeeeeeeeee";
const token = "11111111-2222-4444-8888-aaaaaaaaaaaa";
const user = "fixture";
const service = { "service-login": true };
const interactive = { "prompt-service-login": true };
const target = { "managed-login": true };
const host = "https://unit.invalid";
const read = vi.fn<() => Promise<string>>();
const network = vi.fn(async () => { throw new Error("unexpected network access"); });

beforeEach(() => {
  vi.stubEnv("AMP_API_URL", host);
  vi.stubEnv("AMP_USERNAME", user);
  vi.stubEnv("NODE_TLS_REJECT_UNAUTHORIZED", "1");
  vi.stubGlobal("fetch", network);
  vi.doMock(prompt, () => ({ readHiddenLine: read }));
});

afterEach(() => {
  vi.doUnmock(prompt);
  vi.doUnmock("../dist/index.js");
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.resetModules();
  expect(network).not.toHaveBeenCalled();
  vi.clearAllMocks();
});

it("validates local configuration without contacting any controller", async () => {
  const { hasAmpSettings, validateLoginMode, loginParameters } = await import(helper);
  expect(hasAmpSettings(interactive)).toBe(true);
  expect(hasAmpSettings({})).toBe(false);
  expect(hasAmpSettings({ prompt: true })).toBe(true);
  expect(hasAmpSettings(service)).toBe(false);
  await expect(loginParameters(service)).rejects.toThrow("missing-service-login-token");
  await expect(loginParameters({})).rejects.toThrow("missing-password");
  vi.stubEnv("AMP_SERVICE_LOGIN_TOKEN", token);
  expect(hasAmpSettings(service)).toBe(true);
  expect(hasAmpSettings({})).toBe(true);
  expect(hasAmpSettings({ live: true })).toBe(false);
  expect(hasAmpSettings({ execute: true })).toBe(false);
  expect(await loginParameters(service)).toEqual({ username: user, password: "", token, rememberMe: false });
  for (const mixed of [interactive, { ...service, ...interactive }, { ...service, prompt: true }, { ...service, "two-factor": true }]) {
    expect(() => validateLoginMode(mixed)).toThrow("choose-one-login-method");
  }
  vi.stubEnv("AMP_PASSWORD", "fixture-only");
  expect(hasAmpSettings({})).toBe(false);
  expect(() => validateLoginMode(service)).toThrow("choose-one-login-method");
  vi.stubEnv("AMP_USERNAME", " ");
  expect(hasAmpSettings({ live: true })).toBe(false);
  await expect(loginParameters({})).rejects.toThrow("missing-username");
  vi.stubEnv("AMP_API_URL", "");
  vi.stubEnv("AMP_SERVICE_LOGIN_TOKEN", "");
  vi.stubEnv("AMP_PASSWORD", "");
  expect(hasAmpSettings({ prompt: true })).toBe(false);
  expect(hasAmpSettings(interactive)).toBe(false);
});

it("limits clients to complete, unambiguous controller URLs", async () => {
  const { temporaryClient } = await import(helper);
  for (const address of [host, "http://localhost:1234", "http://127.0.0.1", "http://[::1]"]) {
    vi.stubEnv("AMP_API_URL", address);
    expect(temporaryClient(500).getSessionId()).toBeFalsy();
  }
  for (const address of [
    "", "unqualified", "https://\nunit.invalid", "ftp://unit.invalid", "http://unit.invalid", "https://name@unit.invalid",
    "https://:test@unit.invalid", host + "#test", host + "?test", host + "#", host + "?", host + "/test path", host + "\\x",
  ]) {
    vi.stubEnv("AMP_API_URL", address);
    expect(() => temporaryClient(), address).toThrow();
  }
  vi.stubEnv("AMP_API_URL", host);
  vi.stubEnv("NODE_TLS_REJECT_UNAUTHORIZED", "0");
  expect(() => temporaryClient()).toThrow("require-verified-https-or-loopback");
});

it("keeps terminal input local and propagates cancellation without retrying", async () => {
  const { loginParameters } = await import(helper);
  const saved = [process.stdin, process.stderr].map(stream => Object.getOwnPropertyDescriptor(stream, "isTTY"));
  const tty = (input: boolean, output: boolean) => {
    Object.defineProperty(process.stdin, "isTTY", { configurable: true, value: input });
    Object.defineProperty(process.stderr, "isTTY", { configurable: true, value: output });
  };
  try {
    tty(false, true);
    await expect(loginParameters(interactive)).rejects.toThrow("interactive-terminal-required");
    tty(true, false);
    await expect(loginParameters(interactive)).rejects.toThrow("interactive-terminal-required");
    tty(true, true);
    read.mockRejectedValueOnce(new Error("fixture details")).mockResolvedValueOnce("invalid")
      .mockResolvedValueOnce("other:" + token).mockResolvedValueOnce(user + ":" + token);
    for (const message of ["input-cancelled", "invalid-service-login", "service-login-username-mismatch"]) {
      await expect(loginParameters(interactive)).rejects.toThrow(message);
    }
    vi.stubEnv("AMP_USERNAME", "");
    expect(await loginParameters(interactive)).toEqual({ username: user, password: "", token, rememberMe: false });
    vi.stubEnv("AMP_USERNAME", user);
    read.mockResolvedValueOnce("sample").mockResolvedValueOnce("012 345")
      .mockResolvedValueOnce("sample").mockResolvedValueOnce("not-a-code");
    const flags = { prompt: true, "two-factor": true };
    expect(await loginParameters(flags)).toMatchObject({ password: "sample", token: "012345", rememberMe: false });
    await expect(loginParameters(flags)).rejects.toThrow("invalid-one-time-code");
    expect(read).toHaveBeenCalledTimes(8);
  } finally {
    [process.stdin, process.stderr].forEach((stream, index) => {
      const property = saved[index];
      if (property) Object.defineProperty(stream, "isTTY", property);
      else Reflect.deleteProperty(stream, "isTTY");
    });
  }
});

// Two short-lived fixture clients share only an event recorder. No provider,
// external endpoint or machine credentials are involved in this lifecycle.
function clients() {
  const calls: string[] = [];
  const inventory = vi.fn(async (): Promise<unknown> => [
    { AvailableInstances: [{ InstanceID: guid.toUpperCase(), Running: true, Module: "Minecraft" }] },
  ]);
  const moduleInfo = vi.fn(async (): Promise<object | null> => ({ ModuleName: "MinecraftModule", InstanceID: guid }));
  const grant = vi.fn(async (): Promise<unknown> => "per-manager-fixture");
  const fail = new Set<string>();
  const record = (event: string) => {
    calls.push(event);
    if (fail.has(event)) throw new Error("private fixture rejection");
  };
  class Client {
    private session = "";
    readonly label: string;
    constructor(options: { managedInstanceId?: string }) { this.label = options.managedInstanceId ? "manager" : "controller"; }
    getApiUrl() { return host; }
    getSessionId() { return this.session; }
    api = {
      Core: {
        Login: async (input: { token: string }) => {
          record(this.label + "-login");
          if (this.label === "manager") expect(input.token).toBe("per-manager-fixture");
          this.session = this.label;
        },
        Logout: async () => { record(this.label + "-logout"); this.session = ""; },
        GetModuleInfo: moduleInfo,
      },
      ADSModule: {
        GetInstances: inventory,
        ManageInstance: async () => ({ Result: await grant() }),
      },
    };
  }
  vi.doMock("../dist/index.js", () => ({ AmpClient: Client }));
  return { calls, fail, inventory, moduleInfo, grant, Client };
}

it("releases both profile clients in order and never retries an action when cleanup fails", async () => {
  const { calls, fail, inventory, moduleInfo } = clients();
  const { withProfileClient } = await import(helper);
  vi.stubEnv("AMP_PASSWORD", "sample");
  const run = vi.fn(async (client: { label: string }) => client.label);
  await expect(withProfileClient({}, run)).resolves.toBe("controller");
  expect(calls).toEqual([]);
  vi.stubEnv("AMP_PASSWORD", "");
  vi.stubEnv("AMP_SERVICE_LOGIN_TOKEN", token);
  await expect(withProfileClient(service, run)).resolves.toBe("controller");
  expect(calls.splice(0)).toEqual(["controller-login", "controller-logout"]);
  vi.stubEnv("AMP_PASSWORD", "sample");
  vi.stubEnv("AMP_SERVICE_LOGIN_TOKEN", "");
  await expect(withProfileClient(target, run, "bad")).rejects.toThrow("managed-login-requires-profile-guid");
  await expect(withProfileClient(target, run, guid)).resolves.toBe("manager");
  expect(calls.splice(0)).toEqual(["controller-login", "manager-login", "manager-logout", "controller-logout"]);
  inventory.mockResolvedValueOnce([{ Instances: [{ InstanceId: guid, Running: true, Module: "Minecraft" }] }]);
  moduleInfo.mockResolvedValueOnce({ ModuleName: "Minecraft", InstanceId: guid });
  const warn = vi.spyOn(console, "error").mockImplementation(() => {});
  fail.add("manager-logout");
  fail.add("controller-logout");
  await expect(withProfileClient(target, run, guid)).resolves.toBe("manager");
  expect(calls.splice(0)).toEqual(["controller-login", "manager-login", "manager-logout", "controller-logout"]);
  expect(run).toHaveBeenCalledTimes(4);
  expect(warn).toHaveBeenCalledTimes(2);
  expect(JSON.stringify(warn.mock.calls)).not.toContain("private fixture rejection");
  fail.clear();
  run.mockRejectedValueOnce(new Error("application failed"));
  await expect(withProfileClient(target, run, guid)).rejects.toThrow("application failed");
  expect(calls.splice(0)).toEqual(["controller-login", "manager-login", "manager-logout", "controller-logout"]);
});

it("refuses incomplete or contradictory manager identities before running a profile operation", async () => {
  const { fail, inventory, moduleInfo, grant } = clients();
  const { withProfileClient } = await import(helper);
  vi.stubEnv("AMP_PASSWORD", "sample");
  const run = vi.fn();
  const invoke = () => withProfileClient(target, run, guid);
  const row = { InstanceID: guid, Running: true, Module: "Minecraft" };
  for (const entries of [
    {}, [], [null], [row, row], [{ ...row, InstanceId: 4 }], [{ ...row, InstanceID: "other", InstanceId: guid }],
    [{ ...row, Running: false }], [{ ...row, Module: undefined }], [{ ...row, Module: "ADSModule" }],
  ]) {
    inventory.mockResolvedValueOnce(entries);
    await expect(invoke()).rejects.toThrow("expected-one-running-manager");
  }
  expect(grant).not.toHaveBeenCalled();
  for (const info of [
    null, { InstanceID: 3 }, { InstanceID: guid, InstanceId: token }, { ModuleName: "different" },
  ]) {
    moduleInfo.mockResolvedValueOnce(info);
    await expect(invoke()).rejects.toThrow("unexpected-instance-module");
  }
  fail.add("manager-login");
  await expect(invoke()).rejects.toThrow("manager-login-failed");
  fail.add("controller-login");
  await expect(invoke()).rejects.toThrow("temporary-login-failed");
  expect(run).not.toHaveBeenCalled();
});

it("rejects unbound manager requests and distinguishes observed grant errors from cleanup warnings", async () => {
  const { Client, grant, fail } = clients();
  const { withManagedLogin } = await import(helper);
  const controller = new Client({});
  const run = vi.fn(async (client: { api: { Core: { Logout(): Promise<void> } } }) => client.api.Core.Logout());
  const invoke = (scope = "fixture", name = user, id = guid) => withManagedLogin(controller, name, id, run, scope);
  await expect(invoke()).rejects.toThrow("invalid-managed-target");
  await controller.api.Core.Login({ token: "" });
  await expect(invoke("controller")).rejects.toThrow("invalid-managed-target");
  await expect(invoke("fixture", "")).rejects.toThrow("invalid-managed-target");
  await expect(invoke("fixture", user, "bad")).rejects.toThrow("invalid-managed-target");
  expect(grant).not.toHaveBeenCalled();
  const observe = vi.fn(async (_scope, _operation, action) => action());
  for (const malformed of [false, "", "a".repeat(4097), "one two"]) {
    grant.mockResolvedValueOnce(malformed);
    await expect(withManagedLogin(controller, user, guid, run, "fixture", observe)).rejects.toThrow("invalid-instance-authorization");
  }
  expect(run).not.toHaveBeenCalled();
  await invoke();
  expect(run).toHaveBeenCalledTimes(1);
  fail.add("manager-logout");
  const warn = vi.spyOn(console, "error").mockImplementation(() => {});
  const result = await withManagedLogin(controller, user, guid, async () => "ok", "fixture", observe);
  expect(result).toBe("ok");
  expect(observe.mock.calls.at(-1)?.[1]).toBe("Core/Logout");
  expect(warn).not.toHaveBeenCalled();
});
