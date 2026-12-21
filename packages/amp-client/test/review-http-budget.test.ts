import { describe, expect, it } from "vitest";
import { AmpClient, boundedFetch } from "../src/index.js";

const hungBody = () => new Response(new ReadableStream({ start() {} }));
const never = (..._args: unknown[]) => new Promise<Response>(() => {});
const message = (promise: Promise<unknown>) => promise.then(() => "resolved", (err: unknown) => (err as Error).message);

describe("review #27: boundedFetch reports the first cause of a failure", () => {
  it("reports the byte limit for a declared Content-Length", async () => {
    const fetcher = boundedFetch(async () => new Response("x".repeat(200), { headers: { "content-length": "200" } }), { maxBytes: 64, timeoutMs: 1000 });
    expect(await message(fetcher())).toBe("HTTP response byte limit exceeded");
  });

  it("reports the byte limit for a streamed body without Content-Length", async () => {
    const body = () => new ReadableStream({ start(controller) { controller.enqueue(new Uint8Array(40)); controller.enqueue(new Uint8Array(40)); controller.close(); } });
    const fetcher = boundedFetch(async () => new Response(body()), { maxBytes: 64, timeoutMs: 1000 });
    expect(await message(fetcher())).toBe("HTTP response byte limit exceeded");
  });

  it("reports the deadline for a hung transport and a hung body", async () => {
    expect(await message(boundedFetch(never, { timeoutMs: 20 })())).toBe("HTTP request deadline exceeded");
    expect(await message(boundedFetch(async () => hungBody(), { timeoutMs: 20 })())).toBe("HTTP request deadline exceeded");
  });

  it("reports a caller abort, during the request or before it starts", async () => {
    const during = new AbortController();
    const pending = message(boundedFetch(never, { timeoutMs: 1000 })("http://unused.invalid", { signal: during.signal }));
    during.abort();
    expect(await pending).toBe("HTTP request aborted by caller");

    const before = new AbortController();
    before.abort();
    let called = false;
    const fetcher = boundedFetch(async (..._args: unknown[]) => { called = true; return new Response("{}"); }, { timeoutMs: 1000 });
    expect(await message(fetcher("http://unused.invalid", { signal: before.signal }))).toBe("HTTP request aborted by caller");
    expect(called).toBe(false);
  });

  it("keeps a caller-supplied abort reason", async () => {
    const controller = new AbortController();
    const pending = message(boundedFetch(never, { timeoutMs: 1000 })("http://unused.invalid", { signal: controller.signal }));
    controller.abort(new Error("shutdown requested"));
    expect(await pending).toBe("shutdown requested");
  });

  it("keeps the first cause when a later one follows", async () => {
    // The deadline fires while the body is still pending; the late oversize chunk must not relabel it.
    let push: ((chunk: Uint8Array) => void) | undefined;
    const body = new ReadableStream<Uint8Array>({ start(controller) { push = (chunk) => { try { controller.enqueue(chunk); } catch { /* already cancelled */ } }; } });
    const pending = message(boundedFetch(async () => new Response(body), { maxBytes: 8, timeoutMs: 20 })());
    expect(await pending).toBe("HTTP request deadline exceeded");
    push?.(new Uint8Array(64));
  });

  it("returns a successful response untouched by the cause tracking", async () => {
    const response = await boundedFetch(async () => new Response('{"ok":true}', { status: 200 }), { maxBytes: 64, timeoutMs: 1000 })();
    expect(await response.json()).toEqual({ ok: true });
  });
});

describe("review #27: AmpClient surfaces the distinct causes", () => {
  it("reports an oversized response as a byte-limit failure", async () => {
    const fetchImpl = (async () => new Response("{}", { headers: { "content-length": String(33 * 1024 * 1024) } })) as typeof fetch;
    const client = new AmpClient({ baseUrl: "http://amp.invalid", sessionId: "s", fetchImpl });
    await expect(client.getStatus("srv")).rejects.toThrow("HTTP response byte limit exceeded");
  });

  it("reports a hung request as a deadline failure", async () => {
    const client = new AmpClient({ baseUrl: "http://amp.invalid", sessionId: "s", timeoutMs: 20, fetchImpl: never as unknown as typeof fetch });
    await expect(client.getStatus("srv")).rejects.toThrow("HTTP request deadline exceeded");
    const login = new AmpClient({ baseUrl: "http://amp.invalid", username: "u", password: "p", timeoutMs: 20, fetchImpl: never as unknown as typeof fetch });
    await expect(login.login()).rejects.toThrow("HTTP request deadline exceeded");
  });
});
