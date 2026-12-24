import {
  McpServer, ProtocolError, ProtocolErrorCode, fromJsonSchema, requireScopes,
  type ContentBlock, type ServerContext,
} from "@modelcontextprotocol/server";
import { createMcpResponse, type McpToolResponse } from "@amp-manager/types";
import type { AmpMcpDispatcher, AmpMcpServerOptions, AmpToolExecution } from "./index.js";
import { registerResources, resourcePublisher, type PublishChange } from "./resources.js";
import { registerWorkflows, workflowCodec } from "./workflows.js";
import { describeTool, MCP_OUTPUT_SCHEMA } from "./tool-metadata.js";
import { MCP_TOOL_DEFINITIONS, V3_TOOL_ALIASES } from "./schemas.js";
import { AmpReadTasks } from "./read-tasks.js";

const catalogCache = { ttlMs: 60_000, cacheScope: "private" } as const;
// Compile the shared JSON Schemas once. An HTTP request only constructs a registry.
const outputSchema = fromJsonSchema<McpToolResponse>(MCP_OUTPUT_SCHEMA);
const registrations = MCP_TOOL_DEFINITIONS.map(describeTool).map(({ name, title, description, annotations, inputSchema }) => ({
  name,
  config: {
    title, description, annotations, outputSchema,
    inputSchema: fromJsonSchema<Record<string, unknown>>(inputSchema),
    scopeChallenge: annotations.readOnlyHint ? undefined : requireScopes("amp:manage", "amp:write"),
  },
}));
const names = new Set(registrations.map(({ name }) => name));
const instructions = [
  "Start with the read-only inventory or local operation catalog. Inspect structuredContent.ok and warnings.",
  "Preview changes when supported. Obtain operator approval before writing. Never send credentials as tool inputs.",
  "Native AMP writes require an explicit launcher grant and exact operation confirmation.",
  "Use amp://history for public audit records. Workflow prompts and skills do not confer permission.",
].join(" ");

// A closed progress or notification channel must never turn a successful write into a reported failure.
async function bestEffort(send: () => void | Promise<void>) {
  try { await send(); } catch { /* The peer may have disconnected. */ }
}

function registerTools(mcp: McpServer, dispatcher: AmpMcpDispatcher, publish: PublishChange) {
  const { server } = mcp;
  let legacyLogs = false;
  server.use("logging/setLevel", async (request, ctx, next) => {
    const result = await next(request, ctx);
    legacyLogs = true;
    return result;
  });
  // Scope challenges run before dispatch over HTTP. Resolve old aliases at
  // both boundaries so that they carry exactly their canonical tool's scope.
  const resolve = mcp.resolveScopeChallenge;
  mcp.resolveScopeChallenge = context => {
    const { request } = context;
    const name = request.params?.name;
    if (request.method !== "tools/call" || typeof name !== "string" || !Object.hasOwn(V3_TOOL_ALIASES, name)) return resolve(context);
    return resolve({ ...context, request: { ...request, params: { ...request.params, name: V3_TOOL_ALIASES[name] } } });
  };
  server.use("tools/call", async (request, ctx, next) => {
    const name = request.params?.name;
    if (typeof name !== "string") throw new ProtocolError(ProtocolErrorCode.InvalidParams, "Missing AMP tool name");
    const canonical = Object.hasOwn(V3_TOOL_ALIASES, name) ? V3_TOOL_ALIASES[name] : name;
    if (!names.has(canonical)) throw new ProtocolError(ProtocolErrorCode.InvalidParams, "Unknown AMP tool");
    const result = await next({ ...request, params: { ...request.params, name: canonical } }, ctx);
    if (result.isError !== true || result.structuredContent !== undefined) return result;
    // The SDK handles schema failures before dispatch. Keep its diagnostic
    // (which may contain user input) out of the response and the audit log.
    const text = JSON.stringify(createMcpResponse({
      ok: false, tool: canonical, summary: "Tool request failed. Check the published schema and arguments.",
      data: { error: "Invalid tool request or result" },
    }), null, 2);
    return { isError: true, content: [{ type: "text", text }], structuredContent: JSON.parse(text) };
  });
  for (const { name, config } of registrations) mcp.registerTool(name, config, async (args, ctx) => {
    const { signal, _meta } = ctx.mcpReq;
    const progressToken = _meta?.progressToken;
    const progress = progressToken === undefined ? undefined : async (value: number, message: string) => {
      await bestEffort(() => ctx.mcpReq.notify({
        method: "notifications/progress", params: { progressToken, progress: value, total: 100, message },
      }));
    };
    await progress?.(0, "Received request");
    const result = await executeTool(dispatcher, name, args, { signal, progress }, publish);
    // Links follow the compatibility JSON block. Older revisions only understand text.
    if ((server.getNegotiatedProtocolVersion() ?? "") >= "2025-06-18") {
      const { actionId } = result.structuredContent;
      if (actionId) result.content.push({
        type: "resource_link", uri: "amp://history/" + encodeURIComponent(actionId),
        name: "View audit entry", mimeType: "application/json",
      });
      if ((name === "amp_api_call" || name === "amp_api_catalog") && typeof args.operation === "string" &&
          !result.isError && (args.contract === undefined || args.contract === "bundled")) {
        result.content.push({
          type: "resource_link", uri: "amp://operations/" + args.operation,
          name: "View AMP operation contract", mimeType: "application/json",
        });
      }
    }
    await progress?.(100, result.isError ? "Finished with an error" : "Completed");
    if (ctx.mcpReq.envelope || legacyLogs) await logOutcome(ctx, name, !result.isError);
    return result;
  });
}

async function logOutcome(ctx: ServerContext, tool: string, ok: boolean) {
  // Never log free-form arguments, results, paths, URIs or caught exceptions.
  await bestEffort(() => ctx.mcpReq.log(ok ? "info" : "warning", { tool, ok }, "amp-manager"));
}

async function executeTool(
  dispatcher: AmpMcpDispatcher, name: string, args: Record<string, unknown>,
  execution: AmpToolExecution, publish: PublishChange,
) {
  const revision = dispatcher.actionLedger.changeRevision;
  let instancesChanged = false;
  try {
    const { content, structuredContent, isError } = await dispatcher.callTool(name, args, {
      ...execution, onInstanceMutation: () => { instancesChanged = true; },
    });
    const blocks: ContentBlock[] = [...content];
    return isError ? { content: blocks, structuredContent, isError: true as const }
      : { content: blocks, structuredContent, isError: false as const };
  } finally {
    if (revision !== dispatcher.actionLedger.changeRevision) await bestEffort(() => publish("amp://history"));
    if (instancesChanged) await bestEffort(() => publish("amp://instances"));
  }
}

export function createProtocolHost(
  dispatcher: AmpMcpDispatcher,
  options?: AmpMcpServerOptions,
  http?: { codec: ReturnType<typeof workflowCodec>; publish: PublishChange; tasks: AmpReadTasks },
): McpServer {
  const codec = http?.codec ?? workflowCodec();
  const tasks = http?.tasks ?? new AmpReadTasks();
  const mcp = new McpServer({
    name: options?.name ?? "@amp-manager/mcp-server",
    title: "AMP Manager",
    version: options?.version ?? "4.0.0",
    description: "CubeCoders AMP inventory, diagnostics, deployment and recovery.",
  }, {
    capabilities: {
      tools: { listChanged: false }, prompts: { listChanged: false },
      resources: { subscribe: true, listChanged: false }, completions: {}, logging: {},
    },
    instructions,
    logger: options?.logger,
    openTelemetry: options?.openTelemetry ?? process.env.AMP_MCP_OTEL === "1",
    cacheHints: {
      "server/discover": catalogCache, "tools/list": catalogCache, "prompts/list": catalogCache,
      "resources/list": catalogCache, "resources/templates/list": catalogCache,
      "resources/read": { ttlMs: 0, cacheScope: "private" },
    },
    requestState: { verify: codec.verify },
    extensions: [tasks],
  });

  const { server } = mcp;
  registerResources(mcp, dispatcher);
  registerWorkflows(server, dispatcher, codec);
  registerTools(mcp, dispatcher, http?.publish ?? resourcePublisher(server));
  if (!http) server.onclose = () => tasks.close();
  return mcp;
}
