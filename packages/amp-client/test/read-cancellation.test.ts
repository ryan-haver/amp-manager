import { expect, it } from "vitest";
import * as transport from "../src/http-budget.js";

// The SDK can expose a read context to hosts which propagate cancellation
// across adapters. Check the same isolation rules with and without that API.
type RunRead = <T>(signal: AbortSignal | undefined, read: () => T) => T;
const context = "withHttpReadSignal" in transport ? transport.withHttpReadSignal as RunRead : undefined;
const modes = ["request", ...(context ? ["context", "combined"] : [])];

it.each(modes)("isolates concurrent reads when one %s signal is cancelled", async mode => {
  const first = new AbortController(), second = new AbortController();
  const other = new AbortController();
  const pending = new Map<string, { signal: AbortSignal; finish: (value: Response) => void }>();
  const fetcher = transport.boundedFetch(async (key: string, init: RequestInit = {}) =>
    new Promise<Response>(finish => pending.set(key, { signal: init.signal!, finish })));
  const read = (key: string, signal: AbortSignal) => {
    const work = () => fetcher(key, { signal: mode === "context" ? undefined : mode === "request" ? signal : other.signal });
    return context ? context(mode === "request" ? undefined : signal, work) : work();
  };
  const a = read("a", first.signal), b = read("b", second.signal);
  const failure = new Error("first read stopped");
  first.abort(failure);
  await expect(a).rejects.toBe(failure);
  expect(pending.get("a")?.signal.aborted).toBe(true);
  expect(pending.get("b")?.signal.aborted).toBe(false);
  expect(other.signal.aborted).toBe(false);
  pending.get("b")!.finish(new Response("second completed"));
  expect(await (await b).text()).toBe("second completed");
  expect(pending.get("b")?.signal.aborted).toBe(false);
  if (mode === "combined") {
    const c = read("c", second.signal);
    other.abort(new Error("request stopped"));
    await expect(c).rejects.toThrow("request stopped");
    expect(second.signal.aborted).toBe(false);
  }
});

it.each(modes)("does not start a cancelled %s read", async mode => {
  const controller = new AbortController();
  controller.abort(new Error("read cancelled before dispatch"));
  let calls = 0;
  const fetcher = transport.boundedFetch(async (_key: string, _init: RequestInit) => {
    calls++;
    return new Response("unexpected");
  });
  const request = () => fetcher("cancelled", { signal: mode === "context" ? undefined : controller.signal });
  const read = async () => context && mode !== "request" ? context(controller.signal, request) : request();
  await expect(read()).rejects.toThrow("read cancelled before dispatch");
  expect(calls).toBe(0);
});
