import { randomUUID } from "node:crypto";
import { setImmediate } from "node:timers/promises";
import {
  CancelTaskRequestV2Schema, GetTaskRequestV2Schema, UpdateTaskRequestV2Schema,
  TASKS_EXTENSION_ID_V2, hasTaskClientCapabilityV2, type DetailedTaskV2,
} from "@modelcontextprotocol/ext-tasks/core/v2";
import {
  MissingRequiredClientCapabilityError, ProtocolError, ProtocolErrorCode,
  type ServerContext, type ServerExtension, type ServerExtensionContext,
} from "@modelcontextprotocol/server";

const backgroundReads = new Set(["scan_mods_and_plugins", "check_mod_updates", "cross_version_check"]);
const ttlMs = 5 * 60_000;
const maxTasks = 16;
const maxActive = 4;
const maxResultBytes = 2 * 1024 * 1024;

interface Entry {
  state: DetailedTaskV2;
  controller: AbortController;
  expiry: NodeJS.Timeout;
}

function optedIn(ctx: ServerContext) {
  return hasTaskClientCapabilityV2({ _meta: ctx.mcpReq.envelope });
}

/** One bounded store per pipe or authenticated HTTP principal. No files, task listing or replay of writes. */
export class AmpReadTasks implements ServerExtension {
  readonly id = TASKS_EXTENSION_ID_V2;
  private readonly entries = new Map<string, Entry>();
  private active = 0;

  setup(ext: ServerExtensionContext) {
    ext.capability({});
    // This extension uses the modern per-request capability and wire format.
    // A legacy initialize on the same stdio entry must not advertise it.
    ext.use("initialize", async (request, ctx, next) => {
      const result = await next(request, ctx);
      const capabilities = ext.mcp.server.getCapabilities();
      const { [this.id]: _tasks, ...extensions } = capabilities.extensions ?? {};
      return { ...result, capabilities: { ...capabilities, extensions } };
    });
    ext.use("tools/call", async (request, ctx, next) => {
      const name = request.params?.name;
      if (typeof name !== "string" || !backgroundReads.has(name) || !optedIn(ctx)
        || this.active >= maxActive || this.entries.size >= maxTasks) {
        return next(request, ctx);
      }
      ctx.mcpReq.signal.throwIfAborted();
      const taskId = randomUUID();
      const createdAt = new Date().toISOString();
      const entry: Entry = {
        state: { taskId, status: "working", createdAt, lastUpdatedAt: createdAt, ttlMs, pollIntervalMs: 500 },
        controller: new AbortController(),
        expiry: setTimeout(() => this.remove(taskId), ttlMs).unref(),
      };
      this.entries.set(taskId, entry);
      this.active++;
      const initial = { ...entry.state, resultType: "task" };
      // The original request ends with the task receipt. Run the exact same
      // validation and dispatcher under a separate lifetime, with no late
      // notifications on the original request or its HTTP response stream.
      const background: ServerContext = { ...ctx, mcpReq: {
        ...ctx.mcpReq, signal: entry.controller.signal,
        _meta: { ...ctx.mcpReq._meta, progressToken: taskId },
        log: async () => {},
        notify: async ({ method, params }) => {
          if (method === "notifications/progress" && typeof params?.message === "string" && entry.state.status === "working") {
            entry.state.statusMessage = params.message;
            entry.state.lastUpdatedAt = new Date().toISOString();
          }
        },
      } };
      void this.run(entry, () => next(request, background));
      return initial;
    });

    ext.setRequestHandler("tasks/get", { params: GetTaskRequestV2Schema.shape.params },
      ({ taskId }, ctx) => ({ ...this.find(ctx, taskId).state }));
    ext.setRequestHandler("tasks/cancel", { params: CancelTaskRequestV2Schema.shape.params }, ({ taskId }, ctx) => {
      const entry = this.find(ctx, taskId);
      if (entry.state.status === "working") {
        entry.state = { ...entry.state, status: "cancelled", statusMessage: "Cancelled", lastUpdatedAt: new Date().toISOString() };
        entry.controller.abort();
      }
      return {};
    });
    ext.setRequestHandler("tasks/update", { params: GetTaskRequestV2Schema.shape.params }, ({ taskId }, ctx) => {
      // The SDK lifts inputResponses out of params before it validates extension requests.
      // Validate the reconstructed shape, then ignore keys these reads never solicited.
      this.find(ctx, taskId);
      if (ctx.mcpReq.droppedInputResponseKeys?.length ||
          !UpdateTaskRequestV2Schema.shape.params.safeParse({ taskId, inputResponses: ctx.mcpReq.inputResponses }).success) {
        throw new ProtocolError(ProtocolErrorCode.InvalidParams, "Invalid task input responses");
      }
      return {};
    });
  }

  private async run(entry: Entry, invoke: () => Promise<object>) {
    try {
      await setImmediate();
      if (entry.controller.signal.aborted) return;
      const result = await invoke();
      if (entry.state.status !== "working" || entry.controller.signal.aborted) return;
      const serialized = JSON.stringify({ ...result, resultType: "complete" });
      if (Buffer.byteLength(serialized) > maxResultBytes) throw new TaskSizeError();
      // A completed tool error remains an isError result. Only protocol failures fail a task.
      entry.state = {
        ...entry.state, status: "completed", statusMessage: "Completed", lastUpdatedAt: new Date().toISOString(),
        result: JSON.parse(serialized),
      };
    } catch (error) {
      if (entry.state.status !== "working" || entry.controller.signal.aborted) return;
      const message = error instanceof TaskSizeError
        ? "Result exceeds task storage limit. Repeat the read without the Tasks capability."
        : "Background read failed";
      entry.state = {
        ...entry.state, status: "failed", statusMessage: message, lastUpdatedAt: new Date().toISOString(),
        error: { code: error instanceof ProtocolError ? error.code : ProtocolErrorCode.InternalError, message },
      };
    } finally {
      this.active--;
    }
  }

  private find(ctx: ServerContext, taskId: string): Entry {
    if (!optedIn(ctx)) throw new MissingRequiredClientCapabilityError({ requiredCapabilities: { extensions: { [this.id]: {} } } });
    const entry = this.entries.get(taskId);
    if (!entry) throw new ProtocolError(ProtocolErrorCode.InvalidParams, "Unknown or expired AMP task");
    return entry;
  }

  private remove(taskId: string) {
    const entry = this.entries.get(taskId);
    if (!entry) return;
    clearTimeout(entry.expiry);
    entry.controller.abort();
    this.entries.delete(taskId);
  }

  close() {
    for (const id of this.entries.keys()) this.remove(id);
  }
}

class TaskSizeError extends Error {}
