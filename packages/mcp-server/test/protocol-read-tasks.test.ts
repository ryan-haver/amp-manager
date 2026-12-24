import { setImmediate } from "node:timers/promises";
import { CLIENT_CAPABILITIES_META_KEY, ProtocolError, ProtocolErrorCode } from "@modelcontextprotocol/server";
import { afterEach, expect, it, vi } from "vitest";
import { AmpReadTasks } from "../src/read-tasks.js";

// The real wire tests cover negotiation. A minimal extension host lets us
// control completion order, including failures after a client cancels.
interface RequestContext {
  mcpReq: {
    signal: AbortSignal;
    envelope: object;
    notify(message: { method: string; params?: { message?: string } }): Promise<void>;
  };
}
type Read = (ctx: RequestContext) => Promise<object>;
type Middleware = (request: object, ctx: RequestContext, next: (request: object, ctx: RequestContext) => Promise<object>) => Promise<{
  taskId: string; resultType: string; status: string;
}>;
type Handler = (params: { taskId: string }, ctx: RequestContext) => {
  status: string; statusMessage?: string; result?: object; error?: { code: number; message: string };
};

const extensions: AmpReadTasks[] = [];
afterEach(() => {
  extensions.splice(0).forEach(tasks => tasks.close());
  vi.restoreAllMocks();
});

function fixture() {
  const tasks = new AmpReadTasks();
  extensions.push(tasks);
  const hooks = new Map<string, Middleware>();
  const handlers = new Map<string, Handler>();
  tasks.setup({
    capability: vi.fn(),
    mcp: { server: { getCapabilities: () => ({ tools: {} }) } },
    use: (method: string, hook: Middleware) => hooks.set(method, hook),
    setRequestHandler: (name: string, _schema: unknown, handler: Handler) => handlers.set(name, handler),
  } as never);
  const ctx = { mcpReq: {
    envelope: { [CLIENT_CAPABILITIES_META_KEY]: { extensions: { [tasks.id]: {} } } },
    signal: new AbortController().signal, notify: vi.fn(async () => {}),
  } };
  const read = (run: Read) => hooks.get("tools/call")!({ params: { name: "check_mod_updates" } }, ctx, (_, context) => run(context));
  return {
    read,
    legacy: () => hooks.get("initialize")!({}, ctx, async () => ({ protocolVersion: "2025-11-25" })),
    get: (taskId: string) => handlers.get("tasks/get")!({ taskId }, ctx),
    cancel: (taskId: string) => handlers.get("tasks/cancel")!({ taskId }, ctx),
    close: () => tasks.close(),
  };
}

it("supports a legacy host with no extensions and ignores non-progress and out-of-order messages", async () => {
  const host = fixture();
  expect(await host.legacy()).toEqual({ protocolVersion: "2025-11-25", capabilities: { tools: {}, extensions: {} } });
  let context!: RequestContext;
  let release!: () => void;
  const ready = new Promise<void>(resolve => { release = resolve; });
  const task = await host.read(async ctx => {
    context = ctx;
    await ctx.mcpReq.notify({ method: "notifications/progress", params: { message: "scanning" } });
    await ctx.mcpReq.notify({ method: "notifications/progress" });
    await ctx.mcpReq.notify({ method: "notifications/message", params: { message: "ignored" } });
    await ready;
    return { sample: true };
  });
  await setImmediate();
  try {
    expect(host.get(task.taskId)).toMatchObject({ status: "working", statusMessage: "scanning" });
  } finally { release(); }
  await setImmediate();
  await context.mcpReq.notify({ method: "notifications/progress", params: { message: "too late" } });
  expect(host.get(task.taskId)).toMatchObject({ status: "completed", statusMessage: "Completed", result: { sample: true } });
});

it("cancels before dispatch and tolerates an already queued expiry after shutdown", async () => {
  const host = fixture();
  const timer = vi.spyOn(globalThis, "setTimeout");
  const check = vi.fn(async () => ({}));
  const task = await host.read(check);
  const expire = timer.mock.calls.find(([, ms]) => ms === 300_000)![0];
  host.cancel(task.taskId);
  await setImmediate();
  expect(check).not.toHaveBeenCalled();
  expect(host.get(task.taskId).status).toBe("cancelled");
  host.close();
  expect(() => expire()).not.toThrow();
  expect(() => host.get(task.taskId)).toThrow("Unknown or expired");
});

it("preserves cancellation if an in-flight read rejects afterwards", async () => {
  const host = fixture();
  let reject!: (error: Error) => void;
  const pending = new Promise<object>((_, fail) => { reject = fail; });
  const task = await host.read(async () => pending);
  await setImmediate();
  host.cancel(task.taskId);
  reject(new Error("private fixture failure"));
  await setImmediate();
  const state = host.get(task.taskId);
  expect(state).toMatchObject({ status: "cancelled", statusMessage: "Cancelled" });
  expect(state.error).toBeUndefined();
  expect(state.result).toBeUndefined();
});

it("distinguishes oversized UTF-8 results and protocol failures without retaining their data", async () => {
  const host = fixture();
  const cases: Array<[Read, number, string]> = [
    [async () => ({ payload: "\u20ac".repeat(710000) }), ProtocolErrorCode.InternalError, "Result exceeds task storage limit"],
    [async () => { throw new ProtocolError(ProtocolErrorCode.InvalidParams, "private input"); }, ProtocolErrorCode.InvalidParams, "Background read failed"],
    [async () => { throw new Error("private failure"); }, ProtocolErrorCode.InternalError, "Background read failed"],
  ];
  for (const [read, code, message] of cases) {
    const task = await host.read(read);
    await setImmediate();
    const state = host.get(task.taskId);
    expect(state).toMatchObject({ status: "failed", error: { code, message: expect.stringContaining(message) } });
    expect(state.result).toBeUndefined();
    expect(JSON.stringify(state)).not.toMatch(/private|\u20ac/);
  }
});

it("bounds both active work and retained receipts and releases active slots after failure", async () => {
  const host = fixture();
  let unblock!: () => void;
  const wait = new Promise<void>(resolve => { unblock = resolve; });
  const active = await Promise.all(Array.from({ length: 4 }, () => host.read(async () => { await wait; throw new Error("failed"); })));
  try {
    expect(active.every(task => task.resultType === "task")).toBe(true);
    expect(await host.read(async () => ({ inline: true }))).toEqual({ inline: true });
  } finally { unblock(); }
  await setImmediate();
  expect(active.every(task => host.get(task.taskId).status === "failed")).toBe(true);
  for (let i = active.length; i < 16; i++) {
    const task = await host.read(async () => ({ index: i }));
    expect(task.resultType).toBe("task");
    await setImmediate();
    expect(host.get(task.taskId).status).toBe("completed");
  }
  expect(await host.read(async () => ({ inline: true }))).toEqual({ inline: true });
});
