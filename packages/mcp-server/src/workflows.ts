import { createHash, randomBytes } from "node:crypto";
import {
  CLIENT_CAPABILITIES_META_KEY, ProtocolError, ProtocolErrorCode,
  acceptedContent, createRequestStateCodec, inputRequired, inputResponse,
  type ClientCapabilities, type Server, type ServerContext,
} from "@modelcontextprotocol/server";
import { memorySkillFiles, SkillsExtension } from "@modelcontextprotocol/server/ext/skills";
import { z } from "zod";
import type { AmpMcpDispatcher } from "./index.js";
import { MCP_PROMPT_DEFINITIONS } from "./schemas.js";

const guides: Record<string, string[]> = {
  "triage-crash": [
    "Identify the instance, affected game and time of the crash. Collect the relevant log excerpt without credentials.",
    "Run diagnose_instance with the available evidence. Use analyze_logs and detect_conflicts to test the suspected cause.",
    "Report which checks ran, what remains unknown and the smallest change worth previewing. A missing log cannot establish health.",
    "Preview resolve_conflicts before quarantining anything. Restrict runtime bisection to a disposable staging profile.",
  ],
  "safe-mod-upgrade": [
    "Identify the target profile and game version. Scan the staging directory with scan_mods_and_plugins.",
    "Use check_mod_updates and cross_version_check. Separate verified updates from unknown or failed lookups.",
    "Run detect_conflicts. Resolve blocking dependencies on staging and verify a backup of the real save before any upgrade.",
    "Preview deploy_pipeline with the named profile and dryRun true. Review the delta and recovery path with the operator.",
  ],
  "clone-staging-to-prod": [
    "Verify the source is staging and the selected destination is production. Confirm the transport and the precise profile paths.",
    "Compare the two inventories with scan_mods_and_plugins where both paths are mounted locally.",
    "Preview deploy_pipeline with dryRun true and inspect additions, replacements and deletions. Stop if the direction is unclear.",
    "Verify a current backup before deployment. After an approved run, check health and retain the action ID for recovery.",
  ],
  "tune-server-performance": [
    "Identify the instance and game adapter. Establish a baseline with amp_instance_status, probe_server_health and relevant logs.",
    "Inspect the actual configuration with inspect_config. Reproduce the reported symptoms and change one setting at a time.",
    "Preview patch_config with dryRun true. Record a target metric, a rollback plan and the approved testing window.",
    "Compare the same workload after each approved change and document the measured difference.",
  ],
};

// Serve only the four compiled guides. Never scan the user's personal skills or game directories.
const files = Object.fromEntries(MCP_PROMPT_DEFINITIONS.map(({ name, description }) => [
  "amp-" + name + "/SKILL.md",
  [
    "---", "name: amp-" + name, "description: " + JSON.stringify(description), "---",
    "", "# " + name.replaceAll("-", " "), "",
    ...guides[name].map((step, i) => (i + 1) + ". " + step),
    "", "Ask the operator before every write. A preview or a skill cannot grant permission. Never request credentials in chat.",
    "",
  ].join("\n"),
]));

export const ampSkills = await SkillsExtension.load(memorySkillFiles(files), {
  strict: true, cacheHint: { ttlMs: 60_000, cacheScope: "private" },
});

export function requestCapabilities(server: Server, ctx: ServerContext): ClientCapabilities | undefined {
  const envelope = ctx.mcpReq.envelope as Record<string, ClientCapabilities> | undefined;
  return envelope ? envelope[CLIENT_CAPABILITIES_META_KEY] : server.getClientCapabilities();
}

// One codec per local pipe or authenticated HTTP handler. Nothing from a profile,
// path, log, or tool argument is sent inside the signed (unencrypted) token.
export function workflowCodec() {
  return createRequestStateCodec<{ digest: string }>({
    key: randomBytes(32), ttlSeconds: 300,
    bind: ctx => ctx.mcpReq.method,
  });
}

export function promptChoices(dispatcher: AmpMcpDispatcher, key: string): string[] {
  switch (key) {
    case "gameFamily": return dispatcher.adapterRegistry.listAdapters().map(adapter => adapter.id);
    case "profileName": return dispatcher.profileManager.listProfiles().map(profile => profile.profileName);
    case "instanceId": return dispatcher.profileManager.listProfiles().flatMap(profile => profile.amp?.instanceId ?? []);
    default: return [];
  }
}

export function registerWorkflows(server: Server, dispatcher: AmpMcpDispatcher, codec: ReturnType<typeof workflowCodec>) {
  server.setRequestHandler("prompts/list", () => ({ prompts: dispatcher.listPrompts() }));
  server.setRequestHandler("prompts/get", async ({ params }, ctx) => {
    const { name, arguments: args = {} } = params;
    const definition = MCP_PROMPT_DEFINITIONS.find(prompt => prompt.name === name);
    if (!definition) throw new ProtocolError(ProtocolErrorCode.InvalidParams, "Unknown AMP workflow");
    const field = definition.arguments.some(arg => arg.name === "profileName") ? "profileName" : "gameFamily";
    const state = ctx.mcpReq.requestState<{ digest: string }>();
    const form = requestCapabilities(server, ctx)?.elicitation;
    const canAsk = form && (form.form !== undefined || Object.keys(form).length === 0);
    const selected = { ...args };
    if (state || (canAsk && !args[field]?.trim())) {
      const digest = createHash("sha256").update(JSON.stringify([name, Object.entries(args).sort()])).digest("hex");
      const choices = [...new Set(promptChoices(dispatcher, field))].filter(Boolean);
      const schema = z.object({ [field]: z.enum(choices) });
      if (state) {
        if (!canAsk || state.digest !== digest || !choices.length) {
          throw new ProtocolError(ProtocolErrorCode.InvalidParams, "Workflow selection expired or changed");
        }
        const response = inputResponse(ctx.mcpReq.inputResponses, "selection");
        if (response.kind !== "elicit") throw new ProtocolError(ProtocolErrorCode.InvalidParams, "Missing workflow selection");
        if (response.action !== "accept") {
          return { description: definition.description, messages: [{
            role: "user" as const, content: { type: "text" as const, text: "Workflow cancelled. Take no action." },
          }] };
        }
        const accepted = acceptedContent(ctx.mcpReq.inputResponses, "selection", schema);
        if (!accepted) throw new ProtocolError(ProtocolErrorCode.InvalidParams, "Invalid workflow selection");
        selected[field] = accepted[field];
      } else if (choices.length && choices.length <= 100) {
        return inputRequired({
          inputRequests: { selection: inputRequired.elicit({
            message: field === "profileName" ? "Which AMP profile should the workflow use?" : "Which game adapter should the workflow use?",
            requestedSchema: schema,
          }) },
          requestState: await codec.mint({ digest }, ctx),
        });
      }
    }
    const { description, messages } = dispatcher.getPrompt(name, selected);
    return { description, messages };
  });
}
