import { EventEmitter } from "node:events";
import { afterEach, expect, it, vi } from "vitest";

const flagsModule = "../../../scripts/lib/cli-args.mjs";
const promptModule = "../../../scripts/lib/secret-prompt.mjs";
const { readFlags } = await import(flagsModule);

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.doUnmock("node:process");
  vi.resetModules();
});

it("accepts one unambiguous argument per option and preserves a filename with spaces", () => {
  expect(readFlags(["file", "days"], ["list"], ["--file", "one two.json", "--days=1.5", "--list"]))
    .toEqual({ file: "one two.json", days: 1.5, list: true });
  expect(readFlags(["days"], [], ["--days=0.000"]).days).toBe(0);
  expect(readFlags(["days"], [], ["--days", "0.5"]).days).toBe(0.5);
  expect(Object.getPrototypeOf(readFlags([], [], []))).toBeNull();
  const argv = process.argv;
  try {
    process.argv = [process.execPath, "test", "--file=value"];
    expect(readFlags(["file"]).file).toBe("value");
  } finally { process.argv = argv; }
});

it("blocks malformed, conflicting and incomplete maintenance options including retention underflow", () => {
  const run = (args: string[]) => readFlags(["file", "days"], ["apply"], args);
  for (const args of [
    ["bare"], ["--other"], ["--apply=true"], ["--apply", "--apply"], ["--file=a", "--file", "b"],
    ["--file"], ["--file="], ["--file", "  "], ["--file", "  --apply"], ["--days"], ["--days="], ["--days", "-1"],
    ["--days=1e3"], ["--days=Infinity"], ["--days=" + "9".repeat(400)], ["--days=0." + "0".repeat(350) + "1"],
  ]) expect(() => run(args)).toThrow();
});

async function terminal() {
  const stdin = Object.assign(new EventEmitter(), {
    isTTY: true, isRaw: false, setRawMode: vi.fn(), setEncoding: vi.fn(), resume: vi.fn(), pause: vi.fn(),
  });
  const stderr = { isTTY: true, write: vi.fn() };
  vi.doMock("node:process", () => ({ stdin, stderr }));
  const { readHiddenLine } = await import(promptModule);
  return { stdin, stderr, read: () => readHiddenLine("label> ") as Promise<string> };
}

it("requires interactive input and output and raw-mode support", async () => {
  const { stdin, stderr, read } = await terminal();
  stdin.isTTY = false;
  await expect(read()).rejects.toThrow("terminal");
  stdin.isTTY = true;
  stderr.isTTY = false;
  await expect(read()).rejects.toThrow("terminal");
  stderr.isTTY = true;
  Object.assign(stdin, { setRawMode: undefined });
  await expect(read()).rejects.toThrow("terminal");
  expect(stderr.write).not.toHaveBeenCalled();
});

it("restores the previous terminal mode and edits a whole Unicode character at a time", async () => {
  const { stdin, stderr, read } = await terminal();
  for (const [index, end] of ["\r", "\n"].entries()) {
    stdin.isRaw = index === 1;
    const input = read();
    expect(stdin.setRawMode).toHaveBeenLastCalledWith(true);
    stdin.emit("data", "\babc\u007f\ud83c\udf08\b");
    stdin.emit("data", "d" + end + "unrelated");
    await expect(input).resolves.toBe("abd");
    expect(stdin.eventNames()).toEqual([]);
    expect(stdin.setRawMode).toHaveBeenLastCalledWith(stdin.isRaw);
  }
  expect(stdin.resume).toHaveBeenCalledTimes(2);
  expect(stdin.pause).toHaveBeenCalledTimes(2);
  expect(stderr.write.mock.calls.flat()).toEqual(["label> ", "\n", "label> ", "\n"]);
});

it("accepts the exact input limit, permits editing it and refuses overflow before enter", async () => {
  const { stdin, read } = await terminal();
  const full = "x".repeat(4096);
  const ok = read();
  stdin.emit("data", full + "\ba\r");
  await expect(ok).resolves.toBe(full.slice(1) + "a");
  const excess = read();
  stdin.emit("data", full + "x\r");
  await expect(excess).rejects.toThrow("cancelled");
  expect(stdin.eventNames()).toEqual([]);
});

it("cleans up partial stream setup and always restores raw mode when pausing fails", async () => {
  const { stdin, read } = await terminal();
  stdin.resume.mockImplementationOnce(() => { throw new Error("unavailable"); });
  await expect(read()).rejects.toThrow("cancelled");
  expect(stdin.eventNames()).toEqual([]);
  stdin.pause.mockImplementationOnce(() => { throw new Error("disconnected"); });
  const done = read();
  stdin.emit("data", "value\r");
  await expect(done).rejects.toThrow("disconnected");
  expect(stdin.setRawMode).toHaveBeenLastCalledWith(false);
  expect(stdin.eventNames()).toEqual([]);
});

it("restores input after control keys, stream failures, disconnects and idle timeout", async () => {
  vi.useFakeTimers();
  const { stdin, stderr, read } = await terminal();
  for (const code of ["\x03", "\x04", "\x1b", "end", "close", "error", "timeout"]) {
    const pending = expect(read()).rejects.toThrow("cancelled");
    if (code === "end" || code === "close" || code === "error") stdin.emit(code);
    else if (code === "timeout") await vi.advanceTimersByTimeAsync(120_000);
    else stdin.emit("data", "ignored" + code);
    await pending;
    expect(stdin.eventNames()).toEqual([]);
    expect(stdin.setRawMode).toHaveBeenLastCalledWith(false);
    expect(vi.getTimerCount()).toBe(0);
  }
  expect(JSON.stringify(stderr.write.mock.calls)).not.toContain("ignored");
});
