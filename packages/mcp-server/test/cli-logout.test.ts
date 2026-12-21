import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { expect, it } from "vitest";

type Scenario = "read" | "preview" | "disconnect" | "read-failure" | "logout-failure";

// Exercise real process shutdown with a disposable loopback peer. Neither the
// fixture's session nor an upstream error may reach the protocol or stderr.
async function run(mode: "stdio" | "discover", scenario: Scenario) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "amp-cli-session-"));
  const events: string[] = [];
  let endInput = () => {};
  const server = http.createServer(async (request, response) => {
    const operation = request.url?.split("/API/").at(-1);
    for await (const _part of request) { /* consume the request */ }
    const reply = (value: unknown, status = 200) => {
      response.writeHead(status, { "Content-Type": "application/json" });
      response.end(JSON.stringify(value));
    };
    if (operation === "Core/Login") {
      events.push("login");
      return reply({ success: true, sessionID: "private-fixture-session" });
    }
    if (request.headers.authorization !== "Bearer private-fixture-session") return reply({}, 401);
    if (operation === "Core/Logout") {
      events.push("logout");
      if (scenario === "logout-failure") return reply({ Reason: "private-fixture-reason" }, 503);
      response.writeHead(204).end();
      return;
    }
    if (operation !== (mode === "stdio" ? "Core/GetStatus" : "ADSModule/GetInstances")) return reply({}, 400);
    events.push("read");
    if (scenario === "disconnect") {
      endInput();
      await delay(75);
    }
    events.push("response");
    if (scenario === "read-failure") return reply({}, 400);
    reply(mode === "stdio" ? { State: "Stopped" } : []);
  });
  try {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const port = (server.address() as { port: number }).port;
    const args = mode === "stdio" ? ["--stdio"] : ["--discover", "--dry-run"];
    const child = spawn(process.execPath, ["packages/mcp-server/dist/index.js", ...args], {
      windowsHide: true, timeout: 10000,
      env: {
        PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, AMP_STATE_DIR: root,
        AMP_PROFILES_PATH: path.join(root, "profiles.json"), TEMP: root, TMP: root, TMPDIR: root,
        AMP_API_URL: "http://127.0.0.1:" + port, AMP_USERNAME: "fixture", AMP_SESSION_TRANSPORT: "bearer",
        ...(mode === "stdio" ? { AMP_SERVICE_LOGIN_TOKEN: "11111111-2222-4333-8444-555555555555" }
          : { AMP_PASSWORD: "local-fixture" }),
      },
    });
    const closed = once(child, "close");
    let stdout = "", stderr = "";
    child.stdout.on("data", data => { stdout += data; });
    child.stderr.on("data", data => { stderr += data; });
    endInput = () => { if (!child.stdin.writableEnded) child.stdin.end(); };
    if (mode === "stdio") {
      const send = (id: number | undefined, method: string, params: unknown) =>
        child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
      createInterface({ input: child.stdout }).on("line", line => {
        const message = JSON.parse(line);
        if (message.id === 1) {
          send(undefined, "notifications/initialized", {});
          send(2, "tools/call", { name: "amp_api_call", arguments: {
            operation: "Core/GetStatus", parameters: {}, dryRun: scenario === "preview",
          } });
        }
        if (message.id === 2) endInput();
      });
      send(1, "initialize", { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "fixture", version: "1" } });
    } else endInput();

    const [code, signal] = await closed;
    expect(signal).toBeNull();
    expect(code).toBe(scenario === "read-failure" ? 1 : 0);
    expect(events).toEqual(scenario === "preview" ? [] : ["login", "read", "response", "logout"]);
    expect(stdout + stderr).not.toContain("private-fixture-");
    if (scenario === "logout-failure") expect(stderr).toContain("AMP logout could not be confirmed");
    else expect(stderr).not.toContain("logout");
    if (mode === "discover" && scenario !== "read-failure") expect(JSON.parse(stdout)).toMatchObject({ ok: true, dryRun: true });
    if (mode === "stdio" && scenario !== "disconnect") {
      const reply = stdout.trim().split("\n").map(line => JSON.parse(line)).find(message => message.id === 2);
      expect(JSON.parse(reply.result.content[0].text)).toMatchObject({ ok: true, dryRun: scenario === "preview" });
    }
  } finally {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  }
}

it.each(["read", "preview", "disconnect", "logout-failure"] as const)(
  "releases the CLI's session after stdio drains (%s)", scenario => run("stdio", scenario));
it.each(["read", "read-failure", "logout-failure"] as const)(
  "releases the discovery session without changing its outcome (%s)", scenario => run("discover", scenario));
