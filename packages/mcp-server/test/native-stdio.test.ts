import { Client, type JSONRPCMessage } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { AMP_OPERATIONS } from "@amp-manager/amp-client";
import { fixtureOperations as operations, startNativePeer } from "../../amp-client/test/native-peer.js";
import { nativePolicy } from "../src/native-policy.js";

// The SDK's pinned stdio client runs discovery in a separate process. A host
// probing on the original pipe can still choose legacy initialization there.
it("accepts initialize after a discovery probe on the same stdio connection", async () => {
  const transport = new StdioClientTransport({
    command: process.execPath, args: ["packages/mcp-server/dist/index.js", "--stdio"],
    env: { AMP_STATE_DIR: process.env.AMP_STATE_DIR!, AMP_PROFILES_PATH: process.env.AMP_PROFILES_PATH! },
  });
  const request = (id: number, method: string, params: Record<string, unknown>) =>
    new Promise<JSONRPCMessage>((resolve, reject) => {
      transport.onmessage = resolve;
      transport.onerror = reject;
      transport.onclose = () => reject(new Error(`Server closed before answering ${method}`));
      transport.send({ jsonrpc: "2.0", id, method, params }).catch(reject);
    });
  const clientInfo = { name: "probe-test", version: "1.0.0" };
  try {
    await transport.start();
    const discovery = await request(1, "server/discover", { _meta: {
      "io.modelcontextprotocol/protocolVersion": "2026-07-28",
      "io.modelcontextprotocol/clientInfo": clientInfo,
      "io.modelcontextprotocol/clientCapabilities": {},
    } });
    expect(discovery).toMatchObject({ id: 1, result: { supportedVersions: expect.arrayContaining(["2026-07-28"]) } });
    const init = await request(2, "initialize", { protocolVersion: "2025-11-25", clientInfo, capabilities: {} });
    expect(init).toMatchObject({ id: 2, result: { protocolVersion: "2025-11-25", capabilities: { tools: {} } } });
    expect(init).not.toHaveProperty(["result", "capabilities", "extensions", "io.modelcontextprotocol/tasks"]);
    expect(init).not.toHaveProperty("result.resultType");
    await transport.send({ jsonrpc: "2.0", method: "notifications/initialized" });
    const reply = await request(3, "tools/call", { name: "get_history", arguments: {} });
    expect(reply).toMatchObject({ id: 3, result: { isError: false, content: [{ type: "text" }] } });
    expect(reply).toMatchObject({ result: { structuredContent: { ok: true, tool: "get_action_history" } } });
    expect(reply).not.toHaveProperty("result.resultType");
    const list = await request(4, "tools/list", {});
    expect(list).not.toHaveProperty("result.ttlMs");
    expect(list).not.toHaveProperty("result.cacheScope");
  } finally {
    await transport.close();
  }
});

// Exercise every published operation through a freshly launched compiled server and a local HTTP peer.
// Only the fixture understands these synthetic values. It implements no admin actions.
it.each(["password", "service token"])("routes all granted AMP operations over stdio and HTTP with a %s and keeps client-only calls off the wire",
  { timeout: 120_000 }, async login => {
    const service = login === "service token";
    const serviceToken = "11111111-2222-4333-8444-555555555555";
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "amp-native-stdio-"));
    const state = path.join(root, "state");
    const peer = await startNativePeer("bare");
    const { calls } = peer;
    const client = new Client({ name: "local-native-test", version: "1.0.0" }, {
      versionNegotiation: { mode: { pin: "2026-07-28" } },
    });
    try {
      const allowed = AMP_OPERATIONS.filter(op => nativePolicy(op).access !== "client");
      const transport = new StdioClientTransport({
        command: process.execPath, args: ["packages/mcp-server/dist/index.js"],
        env: {
          AMP_STATE_DIR: state, AMP_PROFILES_PATH: path.join(root, "profiles.json"),
          AMP_API_URL: peer.baseUrl, AMP_USERNAME: "test-only", AMP_PASSWORD: service ? "" : "local-fixture",
          AMP_SERVICE_LOGIN_TOKEN: service ? serviceToken : "",
          AMP_NATIVE_OPERATIONS: allowed.join(","), TEMP: root, TMP: root, TMPDIR: root, NODE_DISABLE_COMPILE_CACHE: "1",
        },
      });
      await client.connect(transport);
      expect(client.getNegotiatedProtocolVersion()).toBe("2026-07-28");
      const catalog = await client.callTool({ name: "amp_api_catalog", arguments: {} });
      const catalogBody = JSON.parse((catalog.content as Array<{ text: string }>)[0].text);
      expect(catalogBody.data.operations).toHaveLength(operations.length);
      expect(calls).toHaveLength(0);

      let writes = 0, accepted = 0, blocked = 0;
      for (const entry of operations) {
        const { operation } = entry;
        const policy = catalogBody.data.operations.find((item: { operation: string }) => item.operation === operation);
        expect(policy, operation).toBeDefined();
        const write = policy.access === "write";
        const route = !operation.startsWith("ADSModule/") && policy.access !== "client";
        const parameters: Record<string, unknown> = { ...entry.parameters };
        if (operation === "ADSModule/CreateInstance") Object.assign(parameters, { AdminUsername: null, AdminPassword: null });
        const args = { operation, parameters, ...(route ? { instanceId: "isolated" } : {}) };
        const before = calls.length;
        const preview = await client.callTool({ name: "amp_api_call", arguments: args });
        expect(preview.isError, operation).not.toBe(true);
        expect(calls.length, operation).toBe(before);
        const execution = await client.callTool({ name: "amp_api_call", arguments: {
          ...args, dryRun: false, ...(write ? { confirm: operation } : {}),
        } });
        expect(JSON.stringify([preview, execution])).not.toContain(serviceToken);
        if (policy.access === "client") {
          expect(execution.isError, operation).toBe(true);
          expect(calls.length, operation).toBe(before);
          blocked++;
          continue;
        }
        const payload = JSON.parse((execution.content as Array<{ text: string }>)[0].text);
        expect(payload.ok, operation + " " + payload.summary).toBe(true);
        const request = calls.at(-1)!;
        expect(request.path, operation).toBe("/API/" + (route ? "ADSModule/Servers/isolated/API/" : "") + operation);
        if (operation === "ADSModule/CreateInstance") {
          expect(request.body).toEqual({ ...parameters, AdminUsername: expect.stringMatching(/^amp[a-f\d]{12}$/), AdminPassword: expect.stringMatching(/^[\w-]{32}!aA1$/) });
          expect(JSON.stringify([preview, execution])).not.toContain(String(request.body.AdminPassword));
        } else expect(request.body, operation).toEqual(parameters);
        expect(request.authorization, operation).toBe("Bearer new-fixture");
        expect(calls.slice(before).filter(c => c.operation === operation)).toHaveLength(1);
        if (write) { expect(payload.actionId).toBeTruthy(); writes++; }
        accepted++;
      }
      expect({ accepted, blocked, writes }).toEqual({ accepted: 187, blocked: 42, writes: 124 });
      const signIns = calls.filter(c => c.operation === "Core/Login");
      expect(signIns).toHaveLength(1);
      expect(signIns[0].body).toEqual({ username: "test-only", password: service ? "" : "local-fixture",
        token: service ? serviceToken : "", rememberMe: !service });
      expect(signIns[0].authorization).toBeUndefined();
      const history = fs.readFileSync(path.join(state, "action-history.json"), "utf8");
      expect(history).not.toContain(serviceToken);
      expect(history).not.toContain("local-fixture");
      expect(history).not.toContain("new-fixture");
      const ledger = JSON.parse(history);
      expect(ledger).toHaveLength(writes);
      expect(ledger.every((entry: { status: string }) => entry.status === "success")).toBe(true);
    } finally {
      try { await client.close(); }
      finally {
        await peer.close();
        fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 });
      }
    }
  });
