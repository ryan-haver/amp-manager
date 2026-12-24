import {
  ProtocolError, ProtocolErrorCode, ResourceNotFoundError, ResourceTemplate,
  type McpServer, type Server,
} from "@modelcontextprotocol/server";
import { AMP_OPERATIONS } from "@amp-manager/amp-client";
import type { AmpMcpDispatcher } from "./index.js";
import { ampSkills, promptChoices } from "./workflows.js";
import { AMP_MCP_DISCOVERY_VERSION, MCP_PROMPT_DEFINITIONS } from "./schemas.js";

const operationTemplate = "amp://operations/{module}/{method}";
const actionTemplate = "amp://history/{actionId}";
const operations = AMP_OPERATIONS.map(name => name.split("/"));

function jsonResource(uri: URL, value: unknown) {
  return { contents: [{ uri: uri.href, mimeType: "application/json", text: JSON.stringify(value, null, 2) }] };
}

export function registerResources(mcp: McpServer, dispatcher: AmpMcpDispatcher) {
  const { server } = mcp;
  for (const { name, uri, description, mimeType } of dispatcher.listResources()) {
    mcp.registerResource(name, uri, { description, mimeType }, async () => {
      const { contents } = await dispatcher.readResource(uri);
      return { contents };
    });
  }
  mcp.registerResource("AMP operation contract", new ResourceTemplate(operationTemplate, { list: undefined }), {
    description: "Local native parameter schema and current launcher policy for one Module/Method.",
    mimeType: "application/json",
  }, async (uri, variables) => {
    const operation = variables.module + "/" + variables.method;
    if (!AMP_OPERATIONS.some(name => name === operation)) throw new ResourceNotFoundError(uri.href);
    const result = await dispatcher.callTool("amp_api_catalog", { operation });
    if (!result.ok) throw new ResourceNotFoundError(uri.href);
    return jsonResource(uri, result.data);
  });
  mcp.registerResource("AMP audit entry", new ResourceTemplate(actionTemplate, { list: undefined }), {
    description: "One public audit entry by action ID, with private recovery fields removed.",
    mimeType: "application/json",
  }, async (uri, variables) => {
    const entry = typeof variables.actionId === "string" ? dispatcher.actionLedger.getAction(variables.actionId) : null;
    if (!entry) throw new ResourceNotFoundError(uri.href);
    // getAction is for internal recovery. Only the public history projection is safe to serve.
    return jsonResource(uri, dispatcher.actionLedger.publicAction(entry));
  });
  ampSkills.attach(mcp);
  // Keep the four stable AMP resources. Skills have their own paged index and URI template.
  server.setRequestHandler("resources/list", () => ({ resources: dispatcher.listResources() }));
  server.setRequestHandler("completion/complete", ({ params }) => {
    const { ref, argument, context } = params;
    const key = argument.name;
    let choices: string[] = [];
    if (ref.type === "ref/prompt") {
      const prompt = MCP_PROMPT_DEFINITIONS.find(item => item.name === ref.name);
      if (!prompt) throw new ProtocolError(ProtocolErrorCode.InvalidParams, "Unknown AMP workflow");
      if (prompt.arguments.some(arg => arg.name === key)) choices = promptChoices(dispatcher, key);
    } else if (ref.uri === operationTemplate) {
      if (key === "module") choices = operations.map(([module]) => module);
      const selected = context?.arguments?.module;
      if (key === "method") choices = operations.filter(([module]) => !selected || module === selected).map(([, method]) => method);
    } else if (ref.uri === actionTemplate && key === "actionId") {
      choices = dispatcher.actionLedger.getHistory({ last: 50 }).reverse().map(row => row.actionId);
    }
    const prefix = argument.value.toLowerCase();
    const matches = [...new Set(choices)].filter(value => value.toLowerCase().startsWith(prefix));
    return { completion: { values: matches.slice(0, 100), total: matches.length, hasMore: matches.length > 100 } };
  });
}

export type UpdatedResource = "amp://history" | "amp://instances";
export type PublishChange = (uri: UpdatedResource) => void | Promise<void>;

export function resourcePublisher(server: Server): PublishChange {
  // The SDK handles modern subscriptions/listen filters. Legacy subscriptions
  // are per connection and must be tracked by the application.
  const subscriptions = new Set<string>();
  server.setRequestHandler("resources/subscribe", ({ params }) => {
    if (params.uri !== "amp://history" && params.uri !== "amp://instances") {
      throw new ResourceNotFoundError(params.uri, "This resource does not publish updates");
    }
    subscriptions.add(params.uri);
    return {};
  });
  server.setRequestHandler("resources/unsubscribe", ({ params }) => {
    subscriptions.delete(params.uri);
    return {};
  });
  return async uri => {
    if ((server.getNegotiatedProtocolVersion() ?? "") >= AMP_MCP_DISCOVERY_VERSION || subscriptions.has(uri)) {
      await server.sendResourceUpdated({ uri });
    }
  };
}
