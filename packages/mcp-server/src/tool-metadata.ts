import type { Tool } from "@modelcontextprotocol/server";
import type { McpToolDefinition } from "./schemas.js";

/** JSON view of McpToolResponse. The payload varies by operation, including on failure. */
export const MCP_OUTPUT_SCHEMA = {
  type: "object",
  properties: {
    ok: { type: "boolean" },
    tool: { type: "string" },
    timestamp: { type: "string" },
    actionId: { type: "string" },
    dryRun: { type: "boolean" },
    summary: { type: "string" },
    data: { description: "Tool-specific payload or diagnostic details on failure." },
    warnings: { type: "array", items: { type: "string" } },
    nextSuggestedActions: {
      type: "array",
      items: {
        type: "object",
        properties: {
          tool: { type: "string" },
          reason: { type: "string" },
          suggestedArgs: { type: "object" },
        },
        required: ["tool", "reason"],
        additionalProperties: false,
      },
    },
  },
  required: ["ok", "tool", "timestamp", "summary", "data"],
  additionalProperties: false,
} satisfies NonNullable<Tool["outputSchema"]>;

// Classify the most consequential supported invocation. Previews and read modes
// of a mixed tool cannot make the entire tool read-only. Unknown tools fail closed.
const readOnly = new Set([
  "amp_list_instances", "amp_instance_status", "analyze_logs", "stream_instance_logs",
  "probe_server_health", "scan_mods_and_plugins", "check_mod_updates", "inspect_config",
  "cross_version_check", "amp_api_catalog",
]);
// get_action_history can reconcile abandoned pending requests. The history resource only reads.
const auditOnly = new Set(["diagnose_instance", "detect_conflicts", "get_action_history"]);

export function describeTool(tool: McpToolDefinition) {
  const { name } = tool;
  return {
    ...tool,
    title: name.split("_").map(word => word === "amp" || word === "api"
      ? word.toUpperCase() : word[0].toUpperCase() + word.slice(1)).join(" "),
    annotations: {
      readOnlyHint: readOnly.has(name),
      destructiveHint: !readOnly.has(name) && !auditOnly.has(name),
      idempotentHint: readOnly.has(name),
      openWorldHint: name !== "amp_api_catalog" && name !== "get_action_history",
    },
    outputSchema: MCP_OUTPUT_SCHEMA,
  } satisfies Tool & McpToolDefinition;
}

export type DescribedTool = ReturnType<typeof describeTool>;
