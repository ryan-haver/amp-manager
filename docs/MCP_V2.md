# MCP 2.x in AMP Manager

AMP Manager uses the [TypeScript SDK 2.5.0](https://github.com/modelcontextprotocol/typescript-sdk/releases/tag/v2.5.0). The [protocol revision](https://modelcontextprotocol.io/specification/2026-07-28/changelog) is `2026-07-28`. AMP Manager has its own application version.

## Start and verify

Keep the existing [stdio client configuration](../README.md#quick-start). After installing dependencies and building, restart the MCP server process in the client. An existing process keeps its loaded code. The CLI does not start a web server.

```sh
npm ci
npm run build
node packages/mcp-server/dist/index.js --health
npm run test:stdio
```

Check `mcp.discoveryVersion` and `mcp.capabilities` in the health output. The test starts fresh processes for modern discovery and legacy initialization, uses disposable files, and requires no controller. Run `npm run verify:offline` for the full set of protocol, HTTP, task, recovery and adapter tests.

For clients built with the SDK, select the discovery revision explicitly when testing modern features. The SDK client otherwise defaults to legacy initialization.

```ts
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";

const client = new Client(
  { name: "amp-inventory", version: "1.0" },
  { versionNegotiation: { mode: { pin: "2026-07-28" } } },
);
try {
  await client.connect(new StdioClientTransport({
    command: process.execPath,
    args: ["packages/mcp-server/dist/index.js"],
  }));
  const { tools } = await client.listTools();
  console.log(tools.map(tool => [tool.title, tool.annotations?.readOnlyHint]));
  const result = await client.callTool({
    name: "amp_api_catalog", arguments: { operation: "Core/GetModuleInfo" },
  });
  console.log(result.structuredContent);
} finally {
  await client.close();
}
```

## What a client can use

| Feature | AMP Manager behavior |
| --- | --- |
| Discovery | The same pipe supports `server/discover`, legacy `initialize`, and a probe followed by legacy initialization. The SDK handles the modern per-request envelope, result type, server identity and revision errors. |
| [26 tools](MCP_TOOLS_REFERENCE.md) | Stable order, display titles, input and output JSON Schemas, and annotations. The first block remains JSON text. `structuredContent` carries the same envelope, including for tool failures. Inspect `isError`, `ok`, `warnings` and `dryRun`. Existing v3 aliases still work. |
| Links | On compatible clients an action ID links to its public audit entry. An exact bundled AMP operation links to its local contract. Alternate signature profiles remain available through `amp_api_catalog`. |
| Private cache hints | Discovery and the tool, prompt, resource and template catalogs have a 60-second lifetime. Compiled skills use the same lifetime. Live AMP data, launcher permissions, profiles and history have zero freshness. Partition any shared SDK cache by authenticated principal. |
| Resources | The four static URIs are `amp://instances`, `amp://adapters`, `amp://profiles` and `amp://history`. Read one contract at `amp://operations/Core/GetModuleInfo` or one public record at `amp://history/{actionId}`. No generic filesystem resource is exposed. |
| Completions | `completion/complete` suggests known game adapters, configured profile names, profile-bound instance IDs, native modules and methods, and recent action IDs. Provide the module in `context.arguments` to narrow method suggestions. Completions never poll the fleet or scan paths. |
| Resource updates | Subscribe to `amp://history` or `amp://instances`. Re-read the resource after a notification. Updates reflect ledger commits and potential changes to instances from this manager. External programs and other manager processes do not send events through it. |
| Progress and cancellation | Supply an SDK `onprogress` callback. Diagnostics, scans, update checks and version checks report intermediate steps. Cancelling an update check interrupts the active registry fetch. Other reads stop at cooperative checkpoints. Once a write has begun, let it finish its audit and recovery work. Check history before any retry. |
| Four prompts | A client offering form elicitation can choose a missing adapter or configured profile. The SDK uses `input_required` and a signed, five-minute continuation bound to the original workflow and arguments. The server validates selections again on return. Decline or cancel stops the workflow. A client without forms gets the ordinary prompt. No form grants permission or asks for credentials. |
| Four skills | Use `skills/list`, `skills/get` and skill resource reads through [SkillsClient](https://ts.sdk.modelcontextprotocol.io/v2/clients/skills.html). The compiled guides cover crash triage, upgrades, staging promotion and performance. The SDK verifies file digests. No personal skill store is scanned. |

For modern subscriptions, register a `notifications/resources/updated` handler before calling `client.listen({ resourceSubscriptions: ["amp://history"] })`. Close the returned subscription when finished. Legacy clients use `subscribeResource` and `unsubscribeResource`.

For short stdio calls, SDK 2.5.0 can receive progress and the result in one pipe read and retire its per-call callback early. If every event matters, use the explicit `_meta.progressToken` and `notifications/progress` handler shown in [the stdio smoke test](../scripts/mcp-smoke.mjs). Give concurrent requests distinct tokens.

For read-only history, use the `amp://history` resource. The `get_action_history` tool can also close abandoned request markers, which counts as an audit write.

## Background reads

The [Tasks extension](https://tasks.extensions.modelcontextprotocol.io/specification/2026-07-28/tasks) is optional and modern-only. A Tasks-aware client declares `"extensions": { "io.modelcontextprotocol/tasks": {} }` in its client capabilities **on each request**, including polling and cancellation. Use a requester that understands both ordinary and task results. A plain `Client.callTool` caller can leave the extension out.

* `scan_mods_and_plugins`, `check_mod_updates` and `cross_version_check` can return a `resultType: "task"` receipt. Writes always use the normal synchronous tool path.
* Poll `tasks/get` with the returned `taskId` at the suggested interval. A completed task contains the tool result. Check its `isError` even when the task completed. Use `tasks/cancel` to stop a running read. These jobs never request input. `tasks/update` acknowledges well-formed replies and ignores unrelated keys.
* Results stay in memory for five minutes from creation, limited to 16 records, four running reads and 2 MiB per serialized result. When slots are full the normal tool path remains available. For larger results, repeat the read without Tasks support.
* Poll on the same pipe or through the same authenticated HTTP handler. Receipts expire on shutdown. The server supports polling, with no task list or task push stream. These receipts are separate from AMP jobs and durable recovery action IDs.

## Optional Streamable HTTP

For a trusted administrative host, `createAmpMcpHttpHandler` returns a Web `fetch(request)` handler and an asynchronous `close()`. It binds no socket. The application supplies HTTPS, [OAuth metadata and a real token verifier](https://ts.sdk.modelcontextprotocol.io/v2/serving/authorization.html). Route both the MCP URL and the SDK's well-known metadata routes to `fetch`. Use a dedicated handler per trusted operator and keep it alive across requests. Do not expose this interface to untrusted users. The tools have the filesystem and controller access of the server account.

```ts
import { createAmpMcpHttpHandler, type AmpMcpHttpOptions } from "@amp-manager/mcp-server";

export function forOperator(
  subject: string,
  oauthMetadata: AmpMcpHttpOptions["oauthMetadata"],
  verifier: AmpMcpHttpOptions["verifier"],
) {
  return createAmpMcpHttpHandler({
    subject, verifier, oauthMetadata,
    resourceServerUrl: new URL("https://manager.example.com/mcp"),
    nativeOperations: [],
  });
}
```

Supply an HTTPS `resourceServerUrl`, the issuer's `oauthMetadata`, the expected `subject`, and a host-owned `verifier.verifyAccessToken`. The verifier must validate the token with the configured issuer and return the SDK's verified `AuthInfo` including the audience in `resource`, expiration in epoch seconds, scopes, and the verified subject in `extra.sub`. Use separate MCP and AMP credentials. The handler checks the endpoint, Host and Origin, audience, expiry, subject and scopes. It accepts same-origin or non-browser requests. A trusted proxy must preserve the configured public URL.

All calls require `amp:manage`. Tools that can change state or write history also require `amp:write`, including aliases and previews of mixed tools. Neither scope bypasses AMP's launcher grants, stopped-instance checks, locks or write confirmation. This adapter accepts modern requests only. The SDK validates `Mcp-Method`, `Mcp-Name` and, when supplied in a native tool body, `Mcp-Param-Operation`. No parameter values, tokens or user paths are designated as custom routing headers beyond that operation name. A modern SDK client can derive the header from `listTools()`. Use `Mcp-Name: <taskId>` on task methods.

## Observability

SDK diagnostics can go to a host-supplied `logger`. Keep stdio stdout reserved for JSON-RPC. Modern clients can request outcome messages via the per-request `io.modelcontextprotocol/logLevel` key. Legacy clients can set their logging level. These messages contain the canonical tool name and success flag.

OpenTelemetry is off by default. To use [SDK tracing and duration metrics](https://ts.sdk.modelcontextprotocol.io/v2/advanced/opentelemetry.html), load a trusted provider before the server starts and pass `openTelemetry: true` or set `AMP_MCP_OTEL=1`. AMP Manager configures no exporter. Review the host's handling of resource URIs, trace context and baggage before enabling export.
