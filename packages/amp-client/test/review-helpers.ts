import { AmpClient, type AmpClientConfig } from "../src/index.js";

export interface RecordedCall {
  /** Endpoint without host, `/API/` prefix or instance routing, e.g. `Core/Start`. */
  endpoint: string;
  url: string;
  authorization: string | null;
  body: Record<string, unknown>;
}

export function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

export function text(body: string | null, status = 200): Response {
  return new Response(body, { status, headers: { "Content-Type": "text/plain" } });
}

/**
 * Builds an AmpClient over an in-memory fetch stub (no network). `Core/Login` always succeeds with
 * session "fresh"; every other request is answered by `respond`.
 */
export function stubClient(
  respond: (call: RecordedCall, calls: RecordedCall[]) => Response | Promise<Response>,
  config: Partial<AmpClientConfig> = {}
) {
  const calls: RecordedCall[] = [];
  const fetchImpl = (async (input: unknown, init?: RequestInit) => {
    const url = String(input);
    const call: RecordedCall = {
      endpoint: url.replace(/^.*\/API\//, ""),
      url,
      authorization: new Headers(init?.headers).get("authorization"),
      body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>,
    };
    calls.push(call);
    if (call.endpoint === "Core/Login") return json({ success: true, sessionID: "fresh" });
    return respond(call, calls);
  }) as unknown as typeof fetch;
  const client = new AmpClient({
    baseUrl: "http://amp.invalid",
    username: "admin",
    password: "secret",
    sessionId: "stale",
    ...config,
    fetchImpl,
  });
  const count = (endpoint: string) => calls.filter((call) => call.endpoint === endpoint).length;
  return { client, calls, count, logins: () => count("Core/Login") };
}

/** Request parameters without the injected session id. */
export function params(call: RecordedCall): Record<string, unknown> {
  const { SESSIONID: _session, ...rest } = call.body;
  return rest;
}
