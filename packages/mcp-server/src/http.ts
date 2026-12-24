import {
  buildOAuthProtectedResourceMetadata, createMcpHandler, getOAuthProtectedResourceMetadataUrl,
  oauthMetadataResponse, requireBearerAuth, validateHostHeader, validateOriginHeader,
  type AuthMetadataOptions, type OAuthTokenVerifier,
} from "@modelcontextprotocol/server";
import type { AmpMcpDispatcher, AmpMcpServerOptions } from "./index.js";
import { createProtocolHost } from "./protocol.js";
import { AmpReadTasks } from "./read-tasks.js";
import { workflowCodec } from "./workflows.js";

export interface AmpMcpHttpOptions extends AmpMcpServerOptions {
  /** Absolute HTTPS MCP endpoint, without a query or fragment. */
  resourceServerUrl: URL;
  oauthMetadata: AuthMetadataOptions["oauthMetadata"];
  /** Host-owned verifier. Return the verified subject in extra.sub and audience in resource. */
  verifier: OAuthTokenVerifier;
  /** One trusted operator per handler, including its tasks, events and prompt continuations. */
  subject: string;
}

/** Web-standard adapter. The embedding application owns TLS, its issuer and the listener. */
export function bindHttp(createDispatcher: () => AmpMcpDispatcher, options: AmpMcpHttpOptions) {
  const url = new URL(options.resourceServerUrl);
  const { subject, verifier } = options;
  if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash) {
    throw new TypeError("AMP MCP requires an HTTPS resource URL without credentials, query or fragment");
  }
  if (!subject?.trim() || typeof verifier?.verifyAccessToken !== "function") {
    throw new TypeError("AMP MCP requires an operator subject and an OAuth token verifier");
  }
  const metadata = {
    resourceServerUrl: url, oauthMetadata: options.oauthMetadata,
    resourceName: options.name ?? "AMP Manager", scopesSupported: ["amp:manage", "amp:write"],
  };
  buildOAuthProtectedResourceMetadata(metadata); // Fail on an invalid issuer before serving traffic.
  const authorize = requireBearerAuth({
    verifier, expectedResource: url, requiredScopes: ["amp:manage"],
    resourceMetadataUrl: getOAuthProtectedResourceMetadataUrl(url),
  });
  const dispatcher = createDispatcher();
  const codec = workflowCodec();
  const tasks = new AmpReadTasks();
  const handler = createMcpHandler(() => createProtocolHost(dispatcher, options, {
    codec, tasks, publish: uri => handler.notify.resourceUpdated(uri),
  }), { legacy: "reject", responseMode: "auto", maxSubscriptions: 32, logger: options.logger });
  let closed = false;
  return {
    async fetch(request: Request): Promise<Response> {
      if (closed) return new Response(null, { status: 503 });
      const target = new URL(request.url);
      const host = request.headers.get("host") ?? target.host;
      const origin = request.headers.get("origin");
      if (target.origin !== url.origin || host.toLowerCase() !== url.host ||
          !validateHostHeader(host, [url.hostname]).ok || !validateOriginHeader(origin, [url.hostname]).ok ||
          (origin !== null && origin !== url.origin)) return new Response(null, { status: 403 });
      const discovery = oauthMetadataResponse(request, metadata);
      if (discovery) return discovery;
      if (target.pathname !== url.pathname || target.search) return new Response(null, { status: 404 });
      const authInfo = await authorize(request);
      if (authInfo instanceof Response) return authInfo;
      if (authInfo.extra?.sub !== subject) return new Response(null, { status: 403 });
      if (closed) return new Response(null, { status: 503 });
      return handler.fetch(request, { authInfo });
    },
    async close(): Promise<void> {
      if (closed) return;
      closed = true;
      tasks.close();
      await handler.close();
    },
  };
}
