import { createInterface } from "node:readline";
import { PassThrough } from "node:stream";
import { expect, it } from "vitest";
import * as mcp from "../src/index.js";
import { localProfile, writeProfiles } from "./review-helpers.js";

// Use real SDK transports in the test worker so coverage includes the wire
// handlers. No fixtures can inherit the user's terminal or AMP credentials.
async function onPipes(run: (input: PassThrough, output: PassThrough) => Promise<void>) {
  const saved = Object.getOwnPropertyDescriptors(process);
  const input = new PassThrough(), output = new PassThrough();
  try {
    Object.defineProperties(process, {
      stdin: { configurable: true, value: input },
      stdout: { configurable: true, value: output },
    });
    await run(input, output);
  } finally {
    Object.defineProperties(process, { stdin: saved.stdin, stdout: saved.stdout });
    input.destroy();
    output.destroy();
  }
}

it("closes the stdio listener before the first client request", async () => {
  await onPipes(async input => {
    const server = await mcp.startStdioServer();
    try {
      expect(input.listenerCount("data")).toBeGreaterThan(0);
      const profiles = await server.readResource("amp://profiles");
      expect(profiles.data).toMatchObject({ activeProfile: null, totalProfiles: 0, profiles: [] });
      if ("createAmpMcpHttpHandler" in mcp) await expect(server.startStdio()).rejects.toThrow("already started");
    } finally {
      await server.close();
    }
    expect(input.listenerCount("data")).toBe(0);
  });
});

it("routes every list, read, get and call handler through one stdio session", async () => {
  const { profile } = localProfile(process.env.AMP_STATE_DIR!, "test-profile");
  writeProfiles(process.env.AMP_PROFILES_PATH!, [profile]);
  await onPipes(async (input, output) => {
    const lines = createInterface({ input: output });
    const replies = lines[Symbol.asyncIterator]();
    const info = { name: "fixture", version: "1.0.0" };
    const server = await mcp.startStdioServer(info);
    let id = 0;
    const send = (method: string, params: object, id?: number) =>
      input.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    const request = async (method: string, params = {}) => {
      send(method, params, ++id);
      const next = await replies.next();
      expect(next.done, method).toBeFalsy();
      const response = JSON.parse(next.value);
      expect(response, method).toMatchObject({ id, jsonrpc: "2.0", result: expect.any(Object) });
      return response.result;
    };
    try {
      if ("createAmpMcpHttpHandler" in mcp) {
        const probe = await request("server/discover", { _meta: {
          "io.modelcontextprotocol/protocolVersion": "2026-07-28",
          "io.modelcontextprotocol/clientInfo": info,
          "io.modelcontextprotocol/clientCapabilities": {},
        } });
        expect(probe.supportedVersions).toContain("2026-07-28");
      }
      const hello = await request("initialize", { protocolVersion: "2025-11-25", clientInfo: info, capabilities: {} });
      expect(hello).toMatchObject({ protocolVersion: "2025-11-25", serverInfo: info });
      send("notifications/initialized", {});
      const lists = [
        ["tools", "name", "get_action_history"], ["resources", "uri", "amp://profiles"], ["prompts", "name", "triage-crash"],
      ];
      for (const [kind, key, value] of lists) {
        const result = await request(kind + "/list");
        expect(result[kind]).toContainEqual(expect.objectContaining({ [key]: value }));
      }
      const read = await request("resources/read", { uri: "amp://profiles" });
      expect(read.contents[0].uri).toBe("amp://profiles");
      expect(JSON.parse(read.contents[0].text).activeProfile).toBe("test-profile");
      for (const args of [undefined, { last: 1 }]) {
        const history = await request("tools/call", { name: "get_action_history", arguments: args });
        expect(history.isError).toBe(false);
        expect(JSON.parse(history.content[0].text)).toMatchObject({ tool: "get_action_history", ok: true });
      }
      for (const args of [undefined, { instanceId: "fixture-server" }]) {
        const prompt = await request("prompts/get", { name: "triage-crash", arguments: args });
        expect(prompt.messages[0].content.text).toContain(args ? "fixture-server" : "diagnose_instance");
      }
    } finally {
      await server.close();
      lines.close();
    }
    expect(input.listenerCount("data")).toBe(0);
  });
});
