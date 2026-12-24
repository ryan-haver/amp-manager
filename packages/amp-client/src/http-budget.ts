import { AsyncLocalStorage } from "node:async_hooks";

const readCancellation = new AsyncLocalStorage<AbortSignal>();

/** Limit cancellation to one read operation, even when concurrent callers share adapters. */
export function withHttpReadSignal<T>(signal: AbortSignal | undefined, read: () => T): T {
  if (!signal) return read();
  signal.throwIfAborted();
  return readCancellation.run(signal, read);
}

/** Bounds the whole request, including response consumption, even for injected transports. */
export function boundedFetch<T extends (...args: any[]) => Promise<any>>(fetcher: T, options: { timeoutMs?: number; maxBytes?: number } = {}): T {
  return (async (input: unknown, init: RequestInit = {}) => {
    const readSignal = readCancellation.getStore();
    readSignal?.throwIfAborted();
    const signal = readSignal && init.signal ? AbortSignal.any([readSignal, init.signal]) : readSignal ?? init.signal;
    const timeoutMs = options.timeoutMs ?? 15000, maxBytes = options.maxBytes ?? 8 * 1024 * 1024;
    const controller = new AbortController();
    // The first failure wins: aborting synchronously rejects `deadline`, so it must carry the real cause.
    let cause: Error | undefined;
    const fail = (error: Error): Error => { cause ??= error; controller.abort(cause); return cause; };
    const onAbort = () => {
      // A caller that aborts with its own Error (not the default AbortError) keeps that reason.
      const reason: unknown = signal?.reason;
      fail(reason instanceof Error && reason.name !== "AbortError" ? reason : new Error("HTTP request aborted by caller"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    if (signal?.aborted) onAbort();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => { fail(new Error("HTTP request deadline exceeded")); }, timeoutMs);
      controller.signal.addEventListener("abort", () => reject(controller.signal.reason), { once: true });
    });
    try {
      return await Promise.race([deadline, (async () => {
        controller.signal.throwIfAborted();
        const response = await fetcher(input, { ...init, signal: controller.signal });
        const length = response.headers?.get?.("content-length");
        if (length && Number(length) > maxBytes) throw fail(new Error("HTTP response byte limit exceeded"));
        const chunks: Uint8Array[] = []; let size = 0;
        if (response.body?.getReader) {
          const reader = response.body.getReader();
          const cancel = () => { void reader.cancel().catch(() => undefined); };
          controller.signal.addEventListener("abort", cancel, { once: true });
          try {
            while (true) {
              const { done, value } = await reader.read(); if (done) break;
              size += value.byteLength;
              if (size > maxBytes) throw fail(new Error("HTTP response byte limit exceeded"));
              chunks.push(value);
            }
          } finally { controller.signal.removeEventListener("abort", cancel); await reader.cancel().catch(() => undefined); }
        } else {
          // Small test/embedded transports may expose json/text without a native stream.
          const data = Buffer.from(response.text ? await response.text() : JSON.stringify(await response.json()));
          if (data.length > maxBytes) throw new Error("HTTP response byte limit exceeded");
          chunks.push(data);
        }
        const data = Buffer.concat(chunks.map(chunk => Buffer.from(chunk)));
        return new Response([204, 205, 304].includes(response.status) ? null : data, { status: response.status ?? (response.ok === false ? 500 : 200), statusText: response.statusText, headers: response.headers });
      })()]);
    } finally { clearTimeout(timer); signal?.removeEventListener("abort", onAbort); }
  }) as T;
}
