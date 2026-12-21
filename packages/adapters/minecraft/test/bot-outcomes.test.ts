import { EventEmitter } from "node:events";
import * as fs from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  botProcessEnv, MineflayerBridge, parseJsonFromStdout, resolveDefaultBotScriptsDir,
} from "../src/bot-bridge.js";

vi.mock("node:fs", { spy: true });
type Spawn = typeof import("node:child_process").spawn;
const successful = JSON.stringify({ botName: "Test", tests: [{ name: "Spawn", passed: true, message: "OK" }] });

function setup() {
  const child = Object.assign(new EventEmitter(), {
    stdout: new EventEmitter(), stderr: new EventEmitter(), kill: vi.fn(() => true),
  });
  const handshakes: string[] = [];
  const spawn = (_cmd: string, _args: string[], opts: { env: Record<string, string> }) => {
    handshakes.push(opts.env.MC_FORGE_HANDSHAKE);
    return child;
  };
  const bridge = new MineflayerBridge({ spawnImpl: spawn as unknown as Spawn, botScriptsDir: "bots" });
  return { bridge, child, handshakes };
}

afterEach(() => {
  vi.useRealTimers();
  vi.clearAllMocks();
});

describe("Mineflayer child process lifecycle", () => {
  it("uses deterministic defaults even with no scripts installed", () => {
    const exists = vi.mocked(fs.existsSync);
    exists.mockReturnValueOnce(false).mockReturnValueOnce(false).mockReturnValueOnce(false);
    const dir = resolveDefaultBotScriptsDir();
    expect(dir).toBe(exists.mock.calls[0][0]);
    expect(botProcessEnv({ LANG: "en", MISSING: undefined })).toEqual({ LANG: "en" });
  });

  it.each([new Error("spawn failed"), "spawn failed"])("handles a synchronous spawn failure (%s)", async (error) => {
    const bridge = new MineflayerBridge({ spawnImpl: () => { throw error; } });
    expect(await bridge.runConnectTest()).toMatchObject({ success: false, timedOut: false, error: "spawn failed", exitCode: 1 });
  });

  it("resolves on a child error once and ignores later errors and closure", async () => {
    const { bridge, child } = setup();
    const result = bridge.probeServer();
    child.emit("error", new Error("missing runtime"));
    child.emit("error", new Error("secondary"));
    child.emit("close", 0);
    expect(await result).toMatchObject({ online: false, host: "localhost", port: 25565, error: "missing runtime", details: undefined });
  });

  it.each(["closed", "no close", "kill failed"])("settles at the deadline even when termination reports %s", async (behavior) => {
    vi.useFakeTimers();
    const { bridge, child } = setup();
    child.kill.mockImplementationOnce(() => {
      if (behavior === "kill failed") throw new Error("process already gone");
      if (behavior === "closed") child.emit("close", null);
      return true;
    });
    const pending = bridge.runConnectTest({ timeoutMs: 100 });
    await vi.advanceTimersByTimeAsync(100);
    const first = await Promise.race([pending, Promise.resolve("still pending")]);
    child.emit("close", 0);
    expect(first).toMatchObject({ success: false, timedOut: true, exitCode: 2, error: expect.stringMatching(/timed out/i) });
    expect(child.kill).toHaveBeenCalledTimes(1);
  });

  it("retains bounded diagnostics and the final bot report after verbose logs", async () => {
    const { bridge, child, handshakes } = setup();
    const pending = bridge.runModValidator({ expectedMods: ["sample"], forgeHandshake: false });
    const full = Buffer.alloc(1024 * 1024, 65);
    for (const stream of [child.stdout, child.stderr]) stream.emit("data", full);
    child.stdout.emit("data", "\n" + successful);
    child.stderr.emit("data", "\nfinal warning");
    child.emit("close", 0);
    const result = await pending;
    expect(handshakes).toEqual(["false"]);
    expect(result).toMatchObject({ success: true, output: { botName: "Test" } });
    expect(result.rawStdout.length).toBeLessThanOrEqual(full.length);
    expect(result.rawStderr.length).toBeLessThanOrEqual(full.length);
    expect(result.rawStderr.endsWith("final warning")).toBe(true);
  });

  it("reports a successful probe only with a passing report", async () => {
    const { bridge, child, handshakes } = setup();
    const result = bridge.probeServer({ forgeHandshake: false });
    child.stdout.emit("data", successful);
    child.emit("close", 0);
    expect(handshakes).toEqual(["false"]);
    expect(await result).toMatchObject({ online: true, protocol: "mineflayer", error: undefined, details: { botName: "Test" } });
  });

  it.each(["", "{}", '{"error":"disconnected"}', '{"tests":[]}', '{"tests":[{"passed":false}]}',
    '{"tests":[{"passed":true}],"summary":{"failed":1}}'])("rejects an unconfirmed successful exit (%s)", async (output) => {
    const { bridge, child } = setup();
    const result = bridge.runConnectTest();
    child.stdout.emit("data", output);
    child.emit("close", 0);
    expect(await result).toMatchObject({ success: false, timedOut: false, error: expect.any(String) });
  });

  it.each([["unavailable", "unavailable"], ["", "Bot script exited with code 1"]])(
    "reports the final diagnostic when the child closes without a code (%s)", async (stderr, expected) => {
      const { bridge, child } = setup();
      const result = bridge.runConnectTest();
      child.stderr.emit("data", stderr);
      child.emit("close", null);
      expect(await result).toMatchObject({ success: false, timedOut: false, exitCode: 1, error: expected });
    },
  );

  it("skips malformed blocks and ignores unrelated text before and after a report", () => {
    expect(parseJsonFromStdout("noise\n{broken}\nend")).toBeUndefined();
    expect(parseJsonFromStdout("message {bad}\n" + successful + "\nfinished")).toMatchObject({ botName: "Test" });
    expect(parseJsonFromStdout('note\n{\n"data":\n{"a":1}\n}')).toEqual({ data: { a: 1 } });
  });
});
