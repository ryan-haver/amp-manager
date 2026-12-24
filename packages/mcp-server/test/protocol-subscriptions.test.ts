import { ActionLedger } from "@amp-manager/orchestrator";
import { McpServer, InMemoryTransport, type JSONRPCMessage } from "@modelcontextprotocol/server";
import { afterEach, expect, it, vi } from "vitest";
import { createAmpMcpServer, createAmpMcpHttpHandler, type AmpMcpHttpOptions } from "../src/index.js";
import { registerResources, resourcePublisher } from "../src/resources.js";
import { localProfile, writeProfiles } from "./review-helpers.js";

afterEach(() => vi.restoreAllMocks());

const operationTemplate = "amp://operations/{module}/{method}";
const historyTemplate = "amp://history/{actionId}";
const clientInfo = { name: "test", version: "1" };

async function connected(protocolVersion = "2025-11-25") {
  const [client, peer] = InMemoryTransport.createLinkedPair();
  const server = createAmpMcpServer({ demoMode: true, mockInstances: [], actionLedger: new ActionLedger() });
  const notices: Array<{ method: string; params?: Record<string, unknown> }> = [];
  let id = 0;
  let deliver: (response: JSONRPCMessage) => void;
  client.onmessage = message => {
    if ("id" in message) deliver(message);
    else if ("method" in message) notices.push(message);
  };
  await client.start();
  await server.connect(peer);
  async function rpc(method: string, params: Record<string, unknown>) {
    const response = new Promise<JSONRPCMessage>((resolve, reject) => {
      deliver = resolve;
      client.onerror = reject;
    });
    await client.send({ id: ++id, method, jsonrpc: "2.0", params });
    const value = await response;
    expect(value, method).toMatchObject({ id });
    return value;
  }
  async function ok(method: string, params: Record<string, unknown>) {
    const response = await rpc(method, params);
    if (!("result" in response)) throw new Error(method + " failed: " + JSON.stringify(response));
    return response.result;
  }
  const hello = await ok("initialize", { clientInfo, protocolVersion, capabilities: {} });
  expect(hello.protocolVersion).toBe(protocolVersion);
  await client.send({ jsonrpc: "2.0", method: "notifications/initialized" });
  return { server, rpc, ok, notices };
}

it("serves only public history details and rejects missing audit or unavailable operation entries", async () => {
  const { server, rpc, ok } = await connected();
  try {
    const { actionId } = server.dispatcher.actionLedger.recordAction({
      description: "test", type: "config_patch", status: "success",
      rollbackData: { type: "config_snapshot", targetPath: "example.json", previousConfigContent: "private-test-data" },
    });
    const uri = "amp://history/" + actionId;
    const entry = await ok("resources/read", { uri });
    expect(entry).toMatchObject({ contents: [{ uri, mimeType: "application/json" }] });
    expect(JSON.stringify(entry)).toContain(actionId);
    expect(JSON.stringify(entry)).not.toContain("private-test-data");
    expect(await rpc("resources/read", { uri: "amp://history/unavailable" })).toHaveProperty("error");
    vi.spyOn(server.dispatcher, "callTool").mockResolvedValueOnce({ ok: false } as never);
    expect(await rpc("resources/read", { uri: "amp://operations/Core/GetStatus" })).toHaveProperty("error");
  } finally { await server.close(); }
});

it("completes prompt fields, contextual operation methods and recent audit identifiers", async () => {
  const root = process.env.AMP_STATE_DIR!;
  writeProfiles(process.env.AMP_PROFILES_PATH!, [
    localProfile(root, "local").profile, localProfile(root, "staging", "slot-id").profile,
  ]);
  const { server, ok, rpc } = await connected();
  const prompt = (name: string) => ({ type: "ref/prompt", name });
  const resource = (uri: string) => ({ type: "ref/resource", uri });
  const complete = async (ref: object, name: string, value = "", module?: string) => {
    const result = await ok("completion/complete", {
      ref, argument: { name, value }, ...(module ? { context: { arguments: { module } } } : {}),
    });
    return result.completion as { values: string[]; total: number; hasMore: boolean };
  };
  try {
    const triage = prompt("triage-crash");
    expect((await complete(triage, "instanceId", "SL")).values).toEqual(["slot-id"]);
    expect((await complete(triage, "gameFamily", "Mine")).values).toContain("minecraft");
    expect((await complete(triage, "logPath")).values).toEqual([]);
    expect((await complete(triage, "other")).values).toEqual([]);
    expect((await complete(prompt("safe-mod-upgrade"), "profileName", "s")).values).toEqual(["staging"]);
    expect(await rpc("completion/complete", { ref: prompt("unknown"), argument: { name: "gameFamily", value: "" } })).toHaveProperty("error");
    expect(await rpc("prompts/get", { name: "unknown" })).toHaveProperty("error");
    const operation = resource(operationTemplate);
    expect((await complete(operation, "module", "aDs")).values).toContain("ADSModule");
    const methods = await complete(operation, "method");
    expect(methods.total).toBeGreaterThan(100);
    expect(methods.values).toHaveLength(100);
    expect(methods.hasMore).toBe(true);
    const selected = await complete(operation, "method", "get", "Core");
    expect(selected.values).toContain("GetStatus");
    expect(selected.values).not.toContain("GetInstances");
    expect((await complete(resource("amp://unknown/{key}"), "key")).values).toEqual([]);
    const ledger = server.dispatcher.actionLedger;
    for (const actionId of ["one", "two"]) ledger.recordAction({ actionId, type: "test", status: "success", description: "test" });
    expect((await complete(resource(historyTemplate), "actionId")).values).toEqual(["two", "one"]);
  } finally { await server.close(); }
});

it("publishes only subscribed changes on legacy transports and sends a final progress event on failure", async () => {
  const { server, rpc, ok, notices } = await connected();
  const updates = () => notices.filter(entry => entry.method === "notifications/resources/updated").map(entry => entry.params?.uri);
  try {
    await ok("logging/setLevel", { level: "info" });
    expect(await rpc("resources/subscribe", { uri: "amp://profiles" })).toHaveProperty("error");
    for (const uri of ["amp://history", "amp://instances"]) await ok("resources/subscribe", { uri });
    const create = await server.callTool("amp_create_instance", {
      instanceName: "demo", module: "Minecraft", portNumber: 25566, friendlyName: "Demo",
    });
    expect(create.ok, create.summary).toBe(true);
    const call = (instanceId: string) => ok("tools/call", { name: "amp_control_instance", arguments: {
      instanceId, action: "stop",
    }, _meta: { progressToken: "state-change" } });
    expect(await call("demo")).toMatchObject({ isError: false });
    expect(updates()).toEqual(["amp://history", "amp://instances"]);
    await ok("resources/unsubscribe", { uri: "amp://instances" });
    notices.length = 0;
    expect(await call("missing")).toMatchObject({ isError: true });
    expect(updates()).toEqual(["amp://history"]);
    expect(notices).toContainEqual(expect.objectContaining({
      method: "notifications/progress", params: expect.objectContaining({ progress: 100, message: "Finished with an error" }),
    }));
    expect(notices.some(entry => entry.method === "notifications/message")).toBe(true);
    expect(await ok("tools/call", { name: "get_history" })).toMatchObject({ structuredContent: { ok: true, tool: "get_action_history" } });
    expect(await rpc("tools/call", {})).toHaveProperty("error");
  } finally { await server.close(); }
});

it("serves text alone before resource links and includes links for an explicit bundled contract", async () => {
  for (const version of ["2025-03-26", "2025-11-25"]) {
    const { server, ok } = await connected(version);
    try {
      const reply = await ok("tools/call", { name: "amp_api_catalog", arguments: { operation: "Core/GetStatus", contract: "bundled" } });
      expect(reply.isError).toBe(false);
      expect(reply.content).toHaveLength(version === "2025-03-26" ? 1 : 2);
      vi.spyOn(server, "getNegotiatedProtocolVersion").mockReturnValue(undefined);
      const unversioned = await ok("tools/call", { name: "amp_api_catalog", arguments: { operation: "Core/GetStatus" } });
      expect(unversioned.content).toHaveLength(1);
    } finally { await server.close(); }
  }
});

it("handles missing template variables and selects notifications according to the negotiated version", async () => {
  const server = createAmpMcpServer();
  const host = new McpServer(clientInfo, { capabilities: { completions: {}, resources: { subscribe: true } } });
  const register = vi.spyOn(host, "registerResource");
  try {
    // A custom host can call a template with a missing variable even though the
    // SDK URI matcher ordinarily supplies a string.
    registerResources(host, server.dispatcher);
    const audit = register.mock.calls.find(([name]) => name === "AMP audit entry")![3] as (uri: URL, values: object) => Promise<unknown>;
    await expect(audit(new URL("amp://history/absent"), {})).rejects.toThrow();
    const sendResourceUpdated = vi.fn(async () => {});
    const version = vi.fn<() => string | undefined>(() => undefined);
    const publish = resourcePublisher({ setRequestHandler: vi.fn(), getNegotiatedProtocolVersion: version, sendResourceUpdated } as never);
    await publish("amp://history");
    expect(sendResourceUpdated).not.toHaveBeenCalled();
    version.mockReturnValue("2026-07-28");
    await publish("amp://instances");
    expect(sendResourceUpdated).toHaveBeenCalledWith({ uri: "amp://instances" });
  } finally { await host.close(); await server.close(); }
});

const resourceServerUrl = new URL("https://manager.test/mcp");
function httpOptions(wait?: Promise<void>) {
  const verifyAccessToken = vi.fn(async (token: string) => {
    await wait;
    return { token, extra: { sub: "fixture" }, clientId: "test", scopes: ["amp:manage"], expiresAt: Math.floor(Date.now() / 1000) + 90, resource: resourceServerUrl };
  });
  const auth: AmpMcpHttpOptions = {
    resourceServerUrl, subject: "fixture", verifier: { verifyAccessToken },
    oauthMetadata: {
      issuer: "https://auth.test", authorization_endpoint: "https://auth.test/authorize",
      token_endpoint: "https://auth.test/token", response_types_supported: ["code"],
    },
  };
  return { auth, verifyAccessToken };
}

it("asks for a profile only when there are selectable profiles on a form-capable client", async () => {
  const profiles = process.env.AMP_PROFILES_PATH!;
  const info = {
    "io.modelcontextprotocol/protocolVersion": "2026-07-28",
    "io.modelcontextprotocol/clientInfo": clientInfo,
    "io.modelcontextprotocol/clientCapabilities": { elicitation: {} },
  };
  for (const available of [false, true]) {
    writeProfiles(profiles, available ? [localProfile(process.env.AMP_STATE_DIR!, "stage").profile] : []);
    const host = createAmpMcpHttpHandler(httpOptions().auth);
    try {
      const response = await host.fetch(new Request(resourceServerUrl, {
        method: "POST",
        headers: {
          "content-type": "application/json", accept: "application/json, text/event-stream", authorization: "Bearer fixture",
          "mcp-method": "prompts/get", "mcp-name": "safe-mod-upgrade", "mcp-protocol-version": "2026-07-28",
        },
        body: JSON.stringify({ id: 1, jsonrpc: "2.0", method: "prompts/get", params: { name: "safe-mod-upgrade", _meta: info } }),
      }));
      const reply = await response.json();
      if (available) expect(reply).toMatchObject({ result: { resultType: "input_required", inputRequests: {
        selection: { params: { message: "Which AMP profile should the workflow use?" } },
      } } });
      else expect(reply).toMatchObject({ result: { resultType: "complete", messages: expect.any(Array) } });
    } finally { await host.close(); }
  }
});

it("validates the configured endpoint and ignores a late verifier after HTTP shutdown", async () => {
  let resume!: () => void;
  const wait = new Promise<void>(resolve => { resume = resolve; });
  const { auth, verifyAccessToken } = httpOptions(wait);
  for (const extra of [{ subject: "  " }, { verifier: {} as never }]) {
    expect(() => createAmpMcpHttpHandler({ ...auth, ...extra })).toThrow("subject and an OAuth token verifier");
  }
  const host = createAmpMcpHttpHandler(auth);
  try {
    for (const url of ["https://manager.test/other", resourceServerUrl + "?extra=true"]) {
      expect((await host.fetch(new Request(url))).status).toBe(404);
    }
    const denied = await host.fetch(new Request(resourceServerUrl, { headers: { origin: "http://manager.test" } }));
    expect(denied.status).toBe(403);
    expect(verifyAccessToken).not.toHaveBeenCalled();
    const pending = host.fetch(new Request(resourceServerUrl, { headers: { authorization: "Bearer fixture" } }));
    await vi.waitFor(() => expect(verifyAccessToken).toHaveBeenCalledTimes(1));
    await host.close();
    resume();
    expect((await pending).status).toBe(503);
  } finally { resume(); await host.close(); }
});
