import { vi } from "vitest";
import path from "node:path";
import { format } from "node:util";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";

export const python = process.platform === "win32" ? "python.exe" : "python3";
export const hasPython = () => spawnSync(python, ["-P", "-B", "-c", "import sys; sys.exit(sys.version_info < (3, 11))"],
  { windowsHide: true, timeout: 30000 }).status === 0;

// Give only the child fixture terminal semantics. The hidden prompts still use
// real streams, so this catches a second prompt left paused after the first.
const terminal = "data:text/javascript," + encodeURIComponent([
  "Object.defineProperty(process.stdin, 'isTTY', {value: true});",
  "Object.defineProperty(process.stderr, 'isTTY', {value: true});",
  "process.stdin.isRaw = false;",
  "process.stdin.setRawMode = raw => { process.stdin.isRaw = raw; };",
  "process.on('exit', () => { if (process.stdin.isRaw) process.exitCode = 50; });",
].join("\n"));

// Keep the timer binding stable when a fixture imports the same helper before
// and after invoking a CLI. Only shorten polls while that CLI is executing.
const scope = vi.hoisted(() => ({ inProcess: false }));
vi.mock("node:timers/promises", async importOriginal => {
  const timers = await importOriginal<typeof import("node:timers/promises")>();
  return { ...timers, setTimeout: (ms = 1, value?: unknown, options?: { signal?: AbortSignal }) =>
    timers.setTimeout(scope.inProcess ? Math.min(ms, 10) : ms, value, options) };
});
let fixtureRun = 0;
let fixtureQueue: Promise<void> = Promise.resolve();

// The regular test run exercises actual child processes. During the extra
// coverage pass run noninteractive fixture commands in the isolated test worker
// so Vitest can count the source. Prompt tests always use a separate process.
// Serialize invocations through fixtureQueue so a timed-out test's in-process
// fixture always finishes restoring process globals before the next one starts.
export async function runFixtureSource(args: string[], env: NodeJS.ProcessEnv) {
  const prev = fixtureQueue;
  let release!: () => void;
  fixtureQueue = new Promise<void>(resolve => { release = resolve; });
  await prev;
  const argv = process.argv, exitCode = process.exitCode, previous = process.env;
  let out = "", err = "";
  const stdout = vi.spyOn(console, "log").mockImplementation((...parts) => { out += format(...parts) + "\n"; });
  const stderr = vi.spyOn(console, "error").mockImplementation((...parts) => { err += format(...parts) + "\n"; });
  try {
    process.argv = [process.execPath, path.resolve(args[0]), ...args.slice(1)];
    process.env = { ...env };
    process.exitCode = undefined;
    scope.inProcess = true;
    // Each invocation needs a fresh entry point (flags, output and evidence).
    // Share unchanged imports within the worker. Resetting the entire module
    // graph on every command retains hundreds of copies during V8 coverage.
    // Reuse a small set of entry URLs. This bounds the transform cache as
    // well as the number of distinct scripts V8 needs to account for.
    const slot = fixtureRun++ % 16;
    if (slot === 0) vi.resetModules();
    const source = "../../../" + args[0] + "?fixture=" + slot;
    await import(source);
    return { code: Number(process.exitCode ?? 0), out, err };
  } finally {
    process.argv = argv;
    process.env = previous;
    process.exitCode = exitCode;
    stdout.mockRestore();
    stderr.mockRestore();
    scope.inProcess = false;
    release();
  }
}

export function runCoverageSource(args: string[], env: NodeJS.ProcessEnv = process.env) {
  return runFixtureSource(["scripts/amp-coverage.mjs", ...args], env);
}

/** Keep the same CLI arguments and output assertions in the source and process suites. */
export async function runReview(args: string[], env: NodeJS.ProcessEnv = process.env) {
  const command = ["scripts/amp-coverage.mjs", "--json", ...args];
  if (process.env.AMP_TEST_SCRIPT_COVERAGE !== "1") {
    return spawnSync(process.execPath, command, { env, encoding: "utf8", timeout: 60000, windowsHide: true });
  }
  try {
    const { code, out, err } = await runCoverageSource(["--json", ...args], env);
    return { status: code, stdout: out, stderr: err };
  } catch (error) {
    // An invalid report or option stops the standalone reviewer before JSON is printed.
    if (!(error instanceof Error) || error.name !== "Error") throw error;
    return { status: 1, stdout: "", stderr: error.message };
  }
}

export async function runCli(args: string[], env: NodeJS.ProcessEnv, input?: string[], timeout = 90000) {
  if (!input && process.env.AMP_TEST_SCRIPT_COVERAGE === "1" && ["scripts/amp-live.mjs", "scripts/amp-lab.mjs",
      "scripts/doctor.mjs", "scripts/acceptance.mjs"].includes(args[0])) {
    return { ...(await runFixtureSource(args, env)), signal: null as NodeJS.Signals | null };
  }
  const flags = input ? ["--import", terminal] : [];
  const child = spawn(process.execPath, [...flags, ...args], {
    env, stdio: ["pipe", "pipe", "pipe"], windowsHide: true, timeout,
  });
  let out = "", err = "", sent = 0;
  child.stdout.on("data", chunk => { out += chunk; });
  child.stderr.on("data", chunk => {
    err += chunk;
    if (input && sent < input.length && err.split("(hidden)> ").length - 1 > sent) {
      child.stdin.write(input[sent++] + "\r");
    }
  });
  const [code, signal] = (await once(child, "close")) as [number | null, NodeJS.Signals | null];
  if (input && sent !== input.length) throw new Error("Unexpected number of terminal prompts");
  return { code, signal, out, err };
}
