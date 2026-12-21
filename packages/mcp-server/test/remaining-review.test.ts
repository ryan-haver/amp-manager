import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createAmpMcpServer } from "../src/index.js";
import type { AmpClient } from "@amp-manager/amp-client";
import { acquireInstanceOperation, acquireOperationLock } from "@amp-manager/sync-engine";
import { ActionLedger } from "@amp-manager/orchestrator";

describe("remaining review: public tool admission and secret boundaries", () => {
  let root: string;
  beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), "amp-mcp-remaining-")); vi.stubEnv("AMP_STATE_DIR", root); vi.stubEnv("AMP_API_URL", ""); });
  afterEach(() => { vi.unstubAllEnvs(); fs.rmSync(root, { recursive: true, force: true }); });
  const server = (client?: Partial<AmpClient>) => createAmpMcpServer({ ampClient: client as AmpClient, profilesFilePath: path.join(root, "profiles.json") });
  it.each(["start", "stop", "restart", "kill"])("blocks %s during an owned deployment lease", async action => {
    const startInstance = vi.fn(), stopInstance = vi.fn(), restartInstance = vi.fn(), killInstance = vi.fn();
    const mcp = server({ getApiUrl: () => "http://fixture.invalid", startInstance, stopInstance, restartInstance, killInstance });
    const release = acquireInstanceOperation("http://fixture.invalid/", "fixture");
    try { const result = await mcp.callTool("amp_control_instance", { instanceId: "fixture", action }); expect(result.ok).toBe(false); expect(result.summary).toMatch(/locked/); }
    finally { release(); }
    for (const method of [startInstance, stopInstance, restartInstance, killInstance]) expect(method).not.toHaveBeenCalled();
  });
  it("blocks configuration writes below a deployment tree lock", async () => {
    const mods = path.join(root, "mods"); fs.mkdirSync(mods);
    const file = path.join(mods, "server.properties"); fs.writeFileSync(file, "motd=Original\n");
    const release = acquireOperationLock(mods);
    try { expect((await server().callTool("patch_config", { filePath: file, updates: { motd: "Changed" } })).ok).toBe(false); }
    finally { release(); }
    expect(fs.readFileSync(file, "utf8")).toBe("motd=Original\n");
  });
  it("keeps secrets out of patch responses, history and resources, while rollback survives restart", async () => {
    const secret = "audit-secret-canary-419", file = path.join(root, "server.properties");
    const original = `rcon.password=${secret}\nmotd=Original\n`; fs.writeFileSync(file, original);
    const result = await server().callTool("patch_config", { filePath: file, updates: { motd: "Changed" } });
    expect(result.ok).toBe(true); expect(JSON.stringify(result)).not.toContain(secret);
    const next = server();
    expect(JSON.stringify(await next.callTool("get_action_history", {}))).not.toContain(secret);
    expect(JSON.stringify(await next.readResource("amp://history"))).not.toContain(secret);
    expect(fs.readFileSync(path.join(root, "action-history.json"), "utf8")).not.toContain(secret);
    const artifacts = path.join(root, "action-history.json.recovery");
    for (const artifact of fs.readdirSync(artifacts)) expect(fs.readFileSync(path.join(artifacts, artifact), "utf8")).not.toContain(secret);
    expect((await next.callTool("rollback_action", { actionId: result.actionId })).ok).toBe(true);
    expect(fs.readFileSync(file, "utf8")).toBe(original);
  });
  it("dry-run config patches require no encryption key and persist no snapshot secrets", async () => {
    vi.stubEnv("AMP_CREDENTIALS_SECRET", "");
    const file = path.join(root, "server.properties"); fs.writeFileSync(file, "rcon.password=dry-run-canary\nmotd=Original\n");
    const result = await server().callTool("patch_config", { filePath: file, updates: { motd: "Changed", "rcon.password": "new-secret-canary" }, dryRun: true });
    expect(result.ok).toBe(true); expect(JSON.stringify(result)).not.toContain("dry-run-canary"); expect(JSON.stringify(result)).not.toContain("new-secret-canary");
    expect(fs.existsSync(path.join(root, "action-history.json.recovery"))).toBe(false);
    expect(fs.readFileSync(path.join(root, "action-history.json"), "utf8")).not.toContain("dry-run-canary");
    expect((await server().callTool("patch_config", { filePath: file, updates: { motd: "Changed" } })).ok).toBe(false);
    expect(fs.readFileSync(file, "utf8")).toContain("motd=Original");
  });
  it("does not disclose secret-bearing parser diagnostics on patch failure", async () => {
    const file = path.join(root, "config.yaml"), secret = "parser-secret-canary";
    const content = `password: [${secret}\n`; fs.writeFileSync(file, content);
    const result = await server().callTool("patch_config", { filePath: file, updates: { motd: "Changed" }, format: "yaml" });
    expect(result.ok).toBe(false); expect(JSON.stringify(result)).not.toContain(secret);
    expect(fs.readFileSync(file, "utf8")).toBe(content);
  });
  it("migrates legacy plaintext snapshots only with an external key and rejects wrong-key recovery", async () => {
    const history = path.join(root, "legacy.json"), file = path.join(root, "server.properties"); fs.writeFileSync(file, "motd=Changed");
    fs.writeFileSync(history, JSON.stringify([{ actionId: "legacy", timestamp: new Date().toISOString(), type: "config_patch", status: "success", description: "Legacy", rollbackData: { type: "config_snapshot", targetPath: file, previousConfigContent: "rcon.password=legacy-canary" }, details: { updates: { password: "legacy-canary" } } }]));
    vi.stubEnv("AMP_CREDENTIALS_SECRET", "");
    expect(JSON.stringify(new ActionLedger(history).getHistory())).not.toContain("legacy-canary");
    vi.stubEnv("AMP_CREDENTIALS_SECRET", "correct-key");
    new ActionLedger(history);
    expect(fs.readFileSync(history, "utf8")).not.toContain("legacy-canary");
    vi.stubEnv("AMP_CREDENTIALS_SECRET", "wrong-key");
    expect((await new ActionLedger(history).rollbackAction("legacy")).success).toBe(false);
    expect(fs.readFileSync(file, "utf8")).toBe("motd=Changed");
  });
  it("rejects potentially exponential alert regexes before processing log content", async () => {
    const result = await server().callTool("stream_instance_logs", { logContent: "a".repeat(10000), alertPatterns: ["(a+)+$"] });
    expect(result.ok).toBe(false);
  });
});
