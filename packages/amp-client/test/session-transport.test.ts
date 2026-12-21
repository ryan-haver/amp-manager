import { afterEach, expect, it, vi } from "vitest";
import { AmpClient } from "../src/index.js";
import { json } from "./review-helpers.js";

const baseUrl = "https://fixture.invalid";
const sessionId = "fixture-only";
afterEach(() => vi.unstubAllEnvs());

it("respects a launcher selecting the old controller format and an explicit SDK override", async () => {
  vi.stubEnv("AMP_SESSION_TRANSPORT", "legacy-body");
  const requests: { authorization: string | null; sent: unknown }[] = [];
  const fetchImpl: typeof fetch = async (_, init) => {
    requests.push({ authorization: new Headers(init?.headers).get("authorization"), sent: JSON.parse(String(init?.body)) });
    return json({ State: "Stopped" });
  };
  const old = new AmpClient({ baseUrl, sessionId, fetchImpl });
  const current = new AmpClient({ baseUrl, sessionId, fetchImpl, sessionTransport: "bearer" });
  await old.getStatus("test");
  await current.getStatus("test");
  expect(requests).toEqual([
    { authorization: null, sent: { SESSIONID: sessionId } },
    { authorization: "Bearer " + sessionId, sent: {} },
  ]);
});

it("rejects unknown transports before dispatch without including the input in errors", () => {
  vi.stubEnv("AMP_SESSION_TRANSPORT", "invalid-fixture");
  expect(() => new AmpClient({ baseUrl })).toThrow(/^Invalid AMP session transport$/);
});

it.each(["bearer", "legacy-body"] as const)("does not resend a rejected %s native write in a second format", async sessionTransport => {
  const fetchImpl = vi.fn(async () => new Response(null, { status: 403 }));
  const client = new AmpClient({ baseUrl, sessionId, sessionTransport, fetchImpl });
  await expect(client.api.Core.Start({}, "test")).rejects.toMatchObject({ statusCode: 403 });
  expect(fetchImpl).toHaveBeenCalledTimes(1);
  expect(client.getSessionId()).toBe(sessionId);
});

it("rejects a caller-supplied session on a general request before login", async () => {
  const fetchImpl = vi.fn(async () => json({}));
  const client = new AmpClient({ baseUrl, username: "test", password: "fixture", fetchImpl });
  for (const field of ["SESSIONID", "sessionId", "SessionID"]) {
    await expect(client.callApi("Core/GetStatus", { [field]: "unused" })).rejects.toThrow("manages the session");
  }
  expect(fetchImpl).not.toHaveBeenCalled();
});

it("rejects an invalid header value without echoing the session", async () => {
  const fetchImpl = vi.fn(async () => json({}));
  const client = new AmpClient({ baseUrl, sessionId: "private\nvalue", fetchImpl });
  await expect(client.api.Core.GetTasks()).rejects.toThrow(/^Invalid AMP session format$/);
  expect(fetchImpl).not.toHaveBeenCalled();
});

it("declines redirects for sign-in and authenticated calls in the SDK", async () => {
  const modes: RequestInit["redirect"][] = [];
  const client = new AmpClient({ baseUrl, username: "test", password: "fixture", fetchImpl: async (input, init) => {
    modes.push(init?.redirect);
    return json(String(input).endsWith("/Login") ? { success: true, sessionID: sessionId } : { State: 0 });
  } });
  await client.getStatus();
  expect(modes).toEqual(["error", "error"]);
});
