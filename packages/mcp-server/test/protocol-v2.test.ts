import { setImmediate } from "node:timers/promises";
import { afterEach, expect, it, vi } from "vitest";
import { z } from "zod";
import { trace } from "@opentelemetry/api";
import { BepInExAdapter, type FetchLike } from "@amp-manager/adapter-bepinex";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import {
  CallToolResultV2Schema, CancelTaskResultV2Schema, CreateTaskResultV2Schema, GetTaskResultV2Schema,
  TASKS_EXTENSION_ID_V2, UpdateTaskResultV2Schema,
} from "@modelcontextprotocol/ext-tasks/core/v2";
import { ActionLedger, AdapterRegistry } from "@amp-manager/orchestrator";
import {
  createAmpMcpHttpHandler, createAmpMcpServer,
  type AmpMcpHttpOptions, type AmpMcpServerOptions,
} from "../src/index.js";

const endpoint = new URL("https://manager.test/mcp");
const version = "2026-07-28";
const clientInfo = { name: "fixture", version: "1" };
const tasks = { extensions: { [TASKS_EXTENSION_ID_V2]: {} } };
const forms = { elicitation: { form: {} } };
const auth: AmpMcpHttpOptions = {
  resourceServerUrl: endpoint, subject: "operator",
  oauthMetadata: {
    issuer: "https://auth.test", authorization_endpoint: "https://auth.test/authorize",
    token_endpoint: "https://auth.test/token", response_types_supported: ["code"],
  },
  verifier: {
    async verifyAccessToken(token) {
      return {
        token, clientId: "fixture", resource: token === "wrong-audience" ? new URL("https://other.test") : endpoint,
        extra: { sub: token === "other-user" ? "other" : "operator" },
        scopes: token === "admin" ? ["amp:manage", "amp:write"] : ["amp:manage"],
        expiresAt: token === "expired" ? 0 : Math.floor(Date.now() / 1000) + 60,
      };
    },
  },
};

const hosts: ReturnType<typeof createAmpMcpHttpHandler>[] = [];
afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  await Promise.all(hosts.splice(0).map(host => host.close()));
});

// Never open a socket. Exercise the SDK's real HTTP envelope, routing, auth and SSE paths.
function fixture(options: AmpMcpServerOptions = {}) {
  const host = createAmpMcpHttpHandler({ ...auth, actionLedger: new ActionLedger(), ...options });
  hosts.push(host);
  let id = 0;
  function send(method: string, params: Record<string, unknown> = {}, capabilities: object = {}, headers: Record<string, string> = {}) {
    const name = params.name ?? params.uri ?? params.taskId;
    return host.fetch(new Request(endpoint, {
      method: "POST",
      headers: {
        accept: "application/json, text/event-stream", "content-type": "application/json", authorization: "Bearer admin",
        "mcp-method": method, "mcp-protocol-version": version, ...(name ? { "mcp-name": String(name) } : {}), ...headers,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params: {
        ...params, _meta: {
          "io.modelcontextprotocol/protocolVersion": version, "io.modelcontextprotocol/clientInfo": clientInfo,
          "io.modelcontextprotocol/clientCapabilities": capabilities,
        },
      } }),
    }));
  }
  async function rpc(...args: Parameters<typeof send>) {
    const response = await send(...args);
    return z.object({
      result: z.record(z.string(), z.unknown()).default({}),
      error: z.object({ code: z.number() }).optional(),
    }).parse(await response.json());
  }
  return { host, send, rpc };
}

it("publishes private catalog TTLs and current live reads only on the modern wire", async () => {
  const { rpc } = fixture();
  for (const method of ["server/discover", "tools/list", "prompts/list", "resources/list", "resources/templates/list"]) {
    const { result } = await rpc(method);
    expect(result).toMatchObject({
      _meta: { "io.modelcontextprotocol/serverInfo": { title: "AMP Manager" } },
      cacheScope: "private", ttlMs: 60_000, resultType: "complete",
    });
    if (method === "server/discover") {
      expect(result.capabilities).toMatchObject({
        resources: { subscribe: true }, logging: {}, completions: {},
        extensions: { [TASKS_EXTENSION_ID_V2]: {}, "io.modelcontextprotocol/skills": { directoryRead: true } },
      });
      expect(result.instructions).toContain("operator approval");
    }
  }
  for (const uri of ["amp://history", "amp://profiles", "amp://operations/Core/Stop"]) {
    expect((await rpc("resources/read", { uri })).result).toMatchObject({ cacheScope: "private", ttlMs: 0 });
  }
  const unknown = await rpc("resources/read", { uri: "amp://operations/Core/NoSuchOperation" });
  expect(unknown.error?.code).toBe(-32602);
  expect((await rpc("tools/call", { name: "constructor" })).error?.code).toBe(-32602);
});

it("validates identity, issuer, audience, routing headers and write scopes before dispatch, including v3 aliases", async () => {
  const ledger = new ActionLedger();
  const { host, send } = fixture({ actionLedger: ledger });
  expect(() => createAmpMcpHttpHandler({ ...auth, resourceServerUrl: new URL("http://manager.test/mcp") })).toThrow(/HTTPS/);
  expect(() => createAmpMcpHttpHandler({ ...auth, oauthMetadata: { ...auth.oauthMetadata, issuer: "http://auth.test" } })).toThrow();
  const metadata = await host.fetch(new Request("https://manager.test/.well-known/oauth-protected-resource/mcp"));
  expect(await metadata.json()).toMatchObject({ resource: endpoint.href, scopes_supported: ["amp:manage", "amp:write"] });
  const denied = await host.fetch(new Request(endpoint));
  expect(denied.status).toBe(401);
  expect(denied.headers.get("www-authenticate")).toContain("oauth-protected-resource");
  for (const [token, status] of [["wrong-audience", 401], ["expired", 401], ["other-user", 403]] as const) {
    expect((await send("tools/list", {}, {}, { authorization: "Bearer " + token })).status).toBe(status);
  }
  expect((await send("server/discover", {}, {}, { host: "other.test" })).status).toBe(403);
  expect((await send("server/discover", {}, {}, { origin: "https://other.test" })).status).toBe(403);
  const params = { name: "amp_api_catalog", arguments: { operation: "Core/Stop" } };
  const mismatch = await send("tools/call", params, {}, { "mcp-param-operation": "Core/Start" });
  expect(mismatch.status).toBe(400);
  expect(await mismatch.json()).toMatchObject({ error: { code: -32020 } });
  for (const name of ["diagnose_instance", "get_history", "apply_remediation", "run_ci_pipeline", "amp_control_instance"]) {
    const challenge = await send("tools/call", { name, arguments: {} }, {}, { authorization: "Bearer reader" });
    expect(challenge.status).toBe(403);
    expect(challenge.headers.get("www-authenticate")).toContain("amp:write");
  }
  expect((await send("resources/read", { uri: "amp://history" }, {}, { authorization: "Bearer reader" })).status).toBe(200);
  const native = await send("tools/call", {
    name: "amp_api_call", arguments: { operation: "Core/Stop", instanceId: "example", dryRun: false, confirm: "Core/Stop" },
  }, {}, { "mcp-param-operation": "Core/Stop" });
  expect(await native.json()).toMatchObject({ result: { isError: true, structuredContent: { ok: false } } });
  expect(ledger.getHistory()).toEqual([]);
  await host.close();
  expect((await send("server/discover")).status).toBe(503);
});

it("uses the SDK client cache, request-scoped log level, progress, form retries and live subscription filters", async () => {
  const { host } = fixture();
  const client = new Client(clientInfo, { versionNegotiation: { mode: { pin: version } }, capabilities: forms });
  const methods: (string | null)[] = [], logs: unknown[] = [], updates: string[] = [], progress: number[] = [];
  const transport = new StreamableHTTPClientTransport(endpoint, {
    fetch: (url, init) => {
      const request = new Request(url, init);
      methods.push(request.headers.get("mcp-method"));
      request.headers.set("authorization", "Bearer admin");
      return host.fetch(request);
    },
  });
  client.setRequestHandler("elicitation/create", () => ({ action: "accept", content: { gameFamily: "minecraft" } }));
  client.setNotificationHandler("notifications/message", notification => { logs.push(notification.params.data); });
  client.setNotificationHandler("notifications/resources/updated", notification => { updates.push(notification.params.uri); });
  try {
    await client.connect(transport);
    await client.listTools();
    await client.listTools();
    expect(methods.filter(m => m === "tools/list")).toHaveLength(1);
    for (let i = 0; i < 2; i++) await client.readResource({ uri: "amp://history" });
    expect(methods.filter(m => m === "resources/read")).toHaveLength(2);
    const contract = await client.callTool({ name: "amp_api_catalog", arguments: { operation: "Core/Stop" } });
    expect(contract.isError).toBe(false);
    expect(contract.content?.[1]).toMatchObject({ type: "resource_link", uri: "amp://operations/Core/Stop" });
    expect(logs).toEqual([]);
    const listen = await client.listen({ resourceSubscriptions: ["amp://history"] });
    const ignored = await client.listen({ resourceSubscriptions: ["amp://instances"] });
    const diagnosis = await client.callTool({
      name: "diagnose_instance", arguments: { gameFamily: "generic-amp", logContent: "fixture marker" },
      _meta: { "io.modelcontextprotocol/logLevel": "info" },
    }, { onprogress: event => { progress.push(event.progress); } });
    expect(diagnosis.isError).toBe(false);
    expect(diagnosis.content?.[1]).toMatchObject({ type: "resource_link", uri: expect.stringMatching(/^amp:\/\/history\//) });
    expect(progress).toEqual([0, 10, 30, 45, 65, 90, 100]);
    expect(logs).toEqual([{ tool: "diagnose_instance", ok: true }]);
    expect(updates).toEqual(["amp://history"]);
    await listen.close();
    await ignored.close();
    const prompt = await client.getPrompt({ name: "triage-crash" });
    expect(prompt.messages[0].content).toMatchObject({ text: expect.stringContaining("minecraft") });
    expect(methods.filter(m => m === "prompts/get")).toHaveLength(2);
  } finally { await client.close(); }
});

it("uses host tracing only when enabled and never copies tool inputs to span attributes", async () => {
  const tracer = trace.getTracer("test-host");
  const span = vi.spyOn(tracer, "startSpan");
  vi.spyOn(trace, "getTracer").mockReturnValue(tracer);
  const query = { name: "analyze_logs", arguments: { logContent: "fixture-only log line" } };
  await fixture().rpc("tools/call", query);
  expect(span).not.toHaveBeenCalled();
  await fixture({ openTelemetry: true }).rpc("tools/call", query);
  expect(span).toHaveBeenCalledWith("tools/call analyze_logs",
    expect.objectContaining({ attributes: expect.objectContaining({ "mcp.method.name": "tools/call" }) }), expect.anything());
  expect(JSON.stringify(span.mock.calls.map(([, options]) => options?.attributes))).not.toContain(query.arguments.logContent);
});

it("interrupts a pending registry read without cancelling another lookup on the same adapter", async () => {
  const waits = new Map<string, { signal: AbortSignal; finish: () => void }>();
  const fetchImpl: FetchLike = async (url, init) => {
    const signal = init!.signal!;
    const name = String(url).includes("First") ? "first" : "second";
    await new Promise<void>((resolve, reject) => {
      waits.set(name, { signal, finish: resolve });
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    });
    return new Response(JSON.stringify({ latest: { version_number: "1.0.0" } }));
  };
  const mcp = createAmpMcpServer({ customAdapters: [new BepInExAdapter({ fetchImpl })] });
  const first = new AbortController(), second = new AbortController();
  const read = (name: string, signal: AbortSignal) => mcp.callTool("check_mod_updates", {
    gameFamily: "bepinex", mods: [{ id: "Example-" + name, name, fileName: name + ".dll", version: "1.0.0" }],
  }, { signal });
  const a = read("First", first.signal), b = read("Second", second.signal);
  try {
    await vi.waitFor(() => expect(waits.size).toBe(2));
    first.abort();
    await expect(a).rejects.toMatchObject({ name: "AbortError" });
    expect(waits.get("first")!.signal.aborted).toBe(true);
    expect(waits.get("second")!.signal.aborted).toBe(false);
    waits.get("second")!.finish();
    expect((await b).ok).toBe(true);
  } finally {
    first.abort(); second.abort();
    await Promise.allSettled([a, b]);
    await mcp.close();
  }
});

it("binds form replies to the original prompt and operator, rejects tampering and respects cancellation", async () => {
  const { rpc } = fixture();
  const params = { name: "triage-crash", arguments: { instanceId: "fixture-instance" } };
  const plain = await rpc("prompts/get", params);
  expect(plain.result.resultType).toBe("complete");
  const round = await rpc("prompts/get", params, forms);
  expect(round.result).toMatchObject({
    resultType: "input_required",
    inputRequests: { selection: { method: "elicitation/create", params: { requestedSchema: { type: "object" } } } },
  });
  const requestState = z.string().parse(round.result.requestState);
  const accepted = { selection: { action: "accept", content: { gameFamily: "generic-amp" } } };
  const reply = { ...params, requestState, inputResponses: accepted };
  expect((await fixture().rpc("prompts/get", reply, forms)).error?.code).toBe(-32602);
  for (const bad of [
    { ...reply, requestState: requestState + "x" },
    { ...reply, name: "tune-server-performance" },
    { ...reply, arguments: { instanceId: "swapped" } },
    { ...reply, inputResponses: { selection: { action: "accept", content: { gameFamily: "invented" } } } },
    { ...reply, inputResponses: {} },
  ]) expect((await rpc("prompts/get", bad, forms)).error?.code).toBe(-32602);
  for (const action of ["decline", "cancel"]) {
    const declined = await rpc("prompts/get", { ...reply, inputResponses: { selection: { action } } }, forms);
    expect(declined.result).toMatchObject({
      resultType: "complete", messages: [{ content: { text: "Workflow cancelled. Take no action." } }],
    });
  }
  const answer = await rpc("prompts/get", reply, forms);
  expect(answer.result).toMatchObject({ resultType: "complete", messages: [{ content: { text: expect.stringContaining("generic-amp") } }] });
});

it("serves only negotiated background reads, validates the official V2 schemas and isolates task owners", async () => {
  const { rpc } = fixture();
  const query = { name: "check_mod_updates", arguments: { gameFamily: "generic-amp", mods: [] } };
  expect((await rpc("tools/call", query)).result.resultType).toBe("complete");
  expect((await rpc("tools/call", { name: "amp_control_instance", arguments: {} }, tasks)).result)
    .toMatchObject({ resultType: "complete", isError: true, structuredContent: { ok: false } });
  for (const [params, failure] of [[query, false], [{ name: "scan_mods_and_plugins", arguments: {} }, true]] as const) {
    const task = CreateTaskResultV2Schema.parse((await rpc("tools/call", params, tasks)).result);
    const id = { taskId: task.taskId };
    expect(task.status).toBe("working");
    expect(task.ttlMs).toBe(300_000);
    expect((await rpc("tasks/get", id)).error?.code).toBe(-32021);
    expect((await fixture().rpc("tasks/get", id, tasks)).error?.code).toBe(-32602);
    const ack = await rpc("tasks/update", { ...id, inputResponses: {} }, tasks);
    expect(UpdateTaskResultV2Schema.parse(ack.result).resultType).toBe("complete");
    expect((await rpc("tasks/update", id, tasks)).error?.code).toBe(-32602);
    await setImmediate();
    const polled = GetTaskResultV2Schema.parse((await rpc("tasks/get", id, tasks)).result);
    expect(polled.status).toBe("completed");
    if (polled.status !== "completed") throw new Error("Unexpected task status");
    expect(CallToolResultV2Schema.parse(polled.result)).toMatchObject({
      resultType: "complete", isError: failure, structuredContent: { tool: params.name, ok: !failure },
    });
    expect(CancelTaskResultV2Schema.parse((await rpc("tasks/cancel", id, tasks)).result).resultType).toBe("complete");
    expect((await rpc("tasks/get", id, tasks)).result.status).toBe("completed");
  }
});

it("cancels a running scan between directories, discards its late result and expires the receipt", async () => {
  const adapterRegistry = new AdapterRegistry();
  const adapter = adapterRegistry.getAdapter("generic-amp");
  let release!: () => void;
  const blocked = new Promise<void>(resolve => { release = resolve; });
  const original = adapter.detectConflicts.bind(adapter);
  const scan = vi.spyOn(adapter, "detectConflicts").mockImplementation(async dir => {
    await blocked;
    return original(dir);
  });
  const { rpc } = fixture({ adapterRegistry });
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const dir = process.env.AMP_STATE_DIR!;
  const call = await rpc("tools/call", {
    name: "scan_mods_and_plugins", arguments: { gameFamily: "generic-amp", modsDir: dir, remoteModsDir: dir },
  }, tasks);
  const id = { taskId: call.result.taskId };
  try {
    await setImmediate();
    expect(scan).toHaveBeenCalledTimes(1);
    expect((await rpc("tasks/get", id, tasks)).result.status).toBe("working");
    expect((await rpc("tasks/cancel", id, tasks)).result.resultType).toBe("complete");
  } finally { release(); }
  await scan.mock.results[0].value;
  await setImmediate();
  expect(scan).toHaveBeenCalledTimes(1);
  expect((await rpc("tasks/get", id, tasks)).result.status).toBe("cancelled");
  vi.advanceTimersByTime(300_001);
  expect((await rpc("tasks/get", id, tasks)).error?.code).toBe(-32602);
});

it("stops a request cancelled during validation before it can create a ledger entry or mutate an instance", async () => {
  const actionLedger = new ActionLedger();
  const server = createAmpMcpServer({ demoMode: true, actionLedger });
  const controller = new AbortController();
  await expect(server.callTool("amp_control_instance", { instanceId: "mc-forge-01", action: "stop" }, {
    signal: controller.signal, progress: async () => { controller.abort(); },
  })).rejects.toMatchObject({ name: "AbortError" });
  expect(actionLedger.getHistory()).toHaveLength(0);
  await server.close();
});
