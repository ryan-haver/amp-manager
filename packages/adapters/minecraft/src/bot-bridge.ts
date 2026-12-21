import * as childProcess from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import type { ServerHealthProbeResult } from "@amp-manager/types";

export interface MineflayerTestStep {
  name: string;
  passed: boolean;
  message: string;
}

export interface MineflayerBotRawResult {
  timestamp?: string;
  botName?: string;
  server?: string;
  forgeHandshakePlugin?: boolean;
  expectedMods?: string[];
  foundMods?: string[];
  tests?: MineflayerTestStep[];
  summary?: {
    passed: number;
    failed: number;
    total: number;
    successRate: string;
  };
  error?: string;
  [key: string]: unknown;
}

export interface ConnectTestOptions {
  host?: string;
  port?: number;
  username?: string;
  version?: string;
  forgeHandshake?: boolean;
  /**
   * Treat a Forge/FML mod-requirement kick as "server reachable" (exit 0).
   * Off by default: a server the bot cannot join is not a passing connect test.
   */
  allowForgeKick?: boolean;
  timeoutMs?: number;
}

export interface ModValidatorOptions extends ConnectTestOptions {
  expectedMods: string[];
  modVersions?: string[];
}

export interface MineflayerExecutionResult {
  success: boolean;
  exitCode: number;
  timedOut: boolean;
  durationMs: number;
  scriptPath: string;
  output?: MineflayerBotRawResult;
  rawStdout: string;
  rawStderr: string;
  error?: string;
}

export interface MineflayerBridgeOptions {
  botScriptsDir?: string;
  nodeExecutable?: string;
  defaultTimeoutMs?: number;
  spawnImpl?: typeof childProcess.spawn;
}

/**
 * Resolves the default `mineflayer-bot` directory relative to this package or `process.cwd()`.
 */
export function resolveDefaultBotScriptsDir(): string {
  const candidates: string[] = [
    path.resolve(process.cwd(), "mineflayer-bot"),
    path.resolve(process.cwd(), "../../../mineflayer-bot"),
  ];

  try {
    const currentFile = fileURLToPath(import.meta.url);
    const currentDir = path.dirname(currentFile);
    // packages/adapters/minecraft/src or dist -> ../../../../mineflayer-bot
    candidates.unshift(path.resolve(currentDir, "../../../../mineflayer-bot"));
  } catch {
    // Ignore URL resolution issues
  }

  for (const dir of candidates) {
    if (fs.existsSync(dir)) {
      return dir;
    }
  }
  return candidates[0];
}

/**
 * Bridge to invoke `mineflayer-bot/connect-test.js` and `mineflayer-bot/mod-validator.js`
 * against a live or containerized Forge/Vanilla Minecraft server.
 */
export class MineflayerBridge {
  private readonly botScriptsDir: string;
  private readonly nodeExecutable: string;
  private readonly defaultTimeoutMs: number;
  private readonly spawnImpl: typeof childProcess.spawn;

  constructor(options?: MineflayerBridgeOptions) {
    this.botScriptsDir = options?.botScriptsDir ?? resolveDefaultBotScriptsDir();
    this.nodeExecutable = options?.nodeExecutable ?? process.execPath;
    this.defaultTimeoutMs = options?.defaultTimeoutMs ?? 35_000;
    this.spawnImpl = options?.spawnImpl ?? childProcess.spawn;
  }

  /**
   * Invokes `mineflayer-bot/connect-test.js` against a target Minecraft server.
   */
  public async runConnectTest(
    options: ConnectTestOptions = {}
  ): Promise<MineflayerExecutionResult> {
    const scriptPath = path.join(this.botScriptsDir, "connect-test.js");
    const host = options.host ?? "localhost";
    const port = options.port ?? 25565;

    const env: NodeJS.ProcessEnv = {
      ...botProcessEnv(),
      MC_SERVER_HOST: host,
      MC_SERVER_PORT: String(port),
      MC_BOT_USERNAME: options.username ?? "TestBot",
      MC_VERSION: options.version ?? "1.20.1",
      MC_FORGE_HANDSHAKE:
        options.forgeHandshake === false ? "false" : "true",
      MC_ALLOW_FORGE_KICK: options.allowForgeKick === true ? "true" : "false",
    };

    return this.executeScript(
      scriptPath,
      [host, String(port)],
      env,
      options.timeoutMs ?? this.defaultTimeoutMs
    );
  }

  /**
   * Invokes `mineflayer-bot/mod-validator.js` to validate loaded mods on a server.
   */
  public async runModValidator(
    options: ModValidatorOptions
  ): Promise<MineflayerExecutionResult> {
    const scriptPath = path.join(this.botScriptsDir, "mod-validator.js");
    const host = options.host ?? "localhost";
    const port = options.port ?? 25565;

    const env: NodeJS.ProcessEnv = {
      ...botProcessEnv(),
      MC_SERVER_HOST: host,
      MC_SERVER_PORT: String(port),
      MC_BOT_USERNAME: options.username ?? "ModValidator",
      MC_VERSION: options.version ?? "1.20.1",
      MC_FORGE_HANDSHAKE:
        options.forgeHandshake === false ? "false" : "true",
      MC_EXPECTED_MODS: options.expectedMods.join(","),
      MC_MOD_VERSIONS: (options.modVersions ?? []).join(","),
    };

    return this.executeScript(
      scriptPath,
      [],
      env,
      options.timeoutMs ?? this.defaultTimeoutMs
    );
  }

  /**
   * Runs a connect test and formats the result as a `ServerHealthProbeResult`.
   */
  public async probeServer(
    options: ConnectTestOptions = {}
  ): Promise<ServerHealthProbeResult> {
    const host = options.host ?? "localhost";
    const port = options.port ?? 25565;
    const execResult = await this.runConnectTest(options);

    return {
      online: execResult.success,
      protocol: "mineflayer",
      host,
      port,
      latencyMs: execResult.durationMs,
      version: options.version ?? "1.20.1",
      details: execResult.output ? { ...execResult.output } : undefined,
      error: execResult.success ? undefined : execResult.error,
    };
  }

  private executeScript(
    scriptPath: string,
    args: string[],
    env: NodeJS.ProcessEnv,
    timeoutMs: number
  ): Promise<MineflayerExecutionResult> {
    const startTime = Date.now();

    return new Promise<MineflayerExecutionResult>((resolve) => {
      let stdout = "";
      let stderr = "";
      let timedOut = false;
      let settled = false;

      let child: childProcess.ChildProcess;
      try {
        child = this.spawnImpl(this.nodeExecutable, [scriptPath, ...args], {
          cwd: path.dirname(scriptPath),
          env,
          stdio: ["ignore", "pipe", "pipe"],
        });
      } catch (err) {
        resolve({
          success: false,
          exitCode: 1,
          timedOut: false,
          durationMs: Date.now() - startTime,
          scriptPath,
          rawStdout: "",
          rawStderr: "",
          error: err instanceof Error ? err.message : String(err),
        });
        return;
      }

      const finish = (code: number | null, childError?: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        const exitCode = code ?? (timedOut ? 2 : 1);
        const output = parseJsonFromStdout(stdout);
        const reportedError = typeof output?.error === "string" ? output.error.trim() : "";
        // Exit code 2 is also used for connection errors and kicks.
        const isTimeout = timedOut || /\btime(?:d\s*)?out\b/i.test(reportedError);
        const confirmed = Array.isArray(output?.tests) && output.tests.length > 0 &&
          output.tests.every((test) => test?.passed === true) && (output.summary?.failed ?? 0) === 0;
        const success = exitCode === 0 && !isTimeout && !output?.error && confirmed;
        const failure = timedOut
          ? `Bot script timed out after ${timeoutMs} ms`
          : childError?.message || reportedError || stderr.trim() ||
            (exitCode === 0 ? "Bot script did not confirm a passing test" : `Bot script exited with code ${exitCode}`);
        resolve({
          success, exitCode, timedOut: isTimeout, durationMs: Date.now() - startTime,
          scriptPath, output, rawStdout: stdout, rawStderr: stderr,
          error: success ? undefined : failure,
        });
      };

      const timer = setTimeout(() => {
        timedOut = true;
        try {
          child.kill("SIGKILL");
        } catch {
          // The process may have already exited.
        }
        // Do not wait indefinitely for a close event that might never arrive.
        finish(null);
      }, timeoutMs);

      // The bot writes its report last. Keep the tail when libraries emit large logs.
      child.stdout?.on("data", (chunk: Buffer | string) => {
        stdout = (stdout + chunk.toString()).slice(-MAX_CAPTURED_OUTPUT_CHARS);
      });
      child.stderr?.on("data", (chunk: Buffer | string) => {
        stderr = (stderr + chunk.toString()).slice(-MAX_CAPTURED_OUTPUT_CHARS);
      });
      child.on("error", (err) => finish(null, err));
      child.on("close", (code) => finish(code));
    });
  }
}

const MAX_CAPTURED_OUTPUT_CHARS = 1024 * 1024;

/**
 * Environment for the bot child process. The bot only needs the generic
 * runtime environment plus its MC_* settings; AMP credentials and other
 * secrets held by the manager process must not be handed to it.
 */
export function botProcessEnv(source: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(source)) {
    if (value === undefined) continue;
    if (/^MC_/i.test(name)) { env[name] = value; continue; }
    if (/^AMP_/i.test(name) || /PASSWORD|PASSWD|SECRET|TOKEN|CREDENTIAL|API_?KEY|PRIVATE_?KEY/i.test(name)) continue;
    env[name] = value;
  }
  return env;
}

/**
 * Extracts the bot's JSON report from stdout. Libraries may print other
 * objects first (mineflayer logs `Error { errno: … }` before the report), so
 * prefer the last top-level `{ … }` block that parses.
 */
export function parseJsonFromStdout(stdout: string): MineflayerBotRawResult | undefined {
  const trimmed = stdout.trim();
  if (!trimmed) return undefined;
  const asReport = (text: string): MineflayerBotRawResult | undefined => {
    try {
      const value: unknown = JSON.parse(text);
      return value && typeof value === "object" && !Array.isArray(value) ? (value as MineflayerBotRawResult) : undefined;
    } catch {
      return undefined;
    }
  };
  const whole = asReport(trimmed);
  if (whole) return whole;

  const lastBrace = trimmed.lastIndexOf("}");
  if (lastBrace === -1) return undefined;
  // Candidate starts: a "{" that begins a line, tried from the last one backwards.
  const starts: number[] = [];
  for (let index = trimmed.indexOf("{"); index !== -1 && index < lastBrace; index = trimmed.indexOf("{", index + 1)) {
    if (index === 0 || trimmed[index - 1] === "\n") starts.push(index);
  }
  for (let i = starts.length - 1; i >= 0; i--) {
    const report = asReport(trimmed.slice(starts[i], lastBrace + 1));
    if (report) return report;
  }
  return undefined;
}
