import { expect, it, vi } from "vitest";
import * as contracts from "../src/response-contract.js";
import { AmpClient, boundedFetch } from "../src/index.js";
import { json, stubClient } from "./review-helpers.js";

it("preserves action results with extra fields and explains a failure without a reason", async () => {
  const good = stubClient(() => json({ Status: true, Result: { fixture: 1 }, Message: "done" }));
  expect(await good.client.startInstance()).toEqual({ fixture: 1 });
  const bad = stubClient(() => json({ Status: false }));
  await expect(bad.client.startInstance()).rejects.toThrow("AMP operation failed on Core/Start");
});

it("keeps the original endpoint on a non-Error decoder exception", async () => {
  const decoder = vi.spyOn(contracts, "validateAmpResponse").mockImplementationOnce(() => { throw "fixture failure"; });
  try {
    const { client } = stubClient(() => json({ State: 0 }));
    await expect(client.getStatus()).rejects.toMatchObject({ message: "fixture failure", endpoint: "Core/GetStatus" });
  } finally { decoder.mockRestore(); }
});

it("rejects an invalid service URL and an incomplete response from an embedded client", async () => {
  const options = { username: "local", serviceLoginToken: "11111111-2222-4333-8444-555555555555",
    fetchImpl: async () => { throw new Error("unexpected connection"); } };
  expect(() => new AmpClient({ ...options, baseUrl: "invalid" })).toThrow("verified HTTPS");
  const client = new AmpClient({ ...options, baseUrl: "https://example.invalid" });
  const call = vi.spyOn(client, "executeOperation").mockResolvedValueOnce({ success: true });
  await expect(client.login()).rejects.toMatchObject({ message: "AMP service login failed", endpoint: "Core/Login" });
  expect(client.getSessionId()).toBeUndefined();
  expect(call).toHaveBeenCalledTimes(1);
});

it.each([
  { result: { success: true, sessionID: "local" } },
  { result: { sessionId: "local" } },
  { SessionID: "local" },
])("reads legacy session envelopes returned by a local fixture", async body => {
  const client = new AmpClient({ baseUrl: "http://fixture.invalid", fetchImpl: async () => json(body) });
  expect(await client.login()).toBe("local");
  expect(client.getSessionId()).toBe("local");
});

it.each([
  { status: 503, data: {}, message: "HTTP error", label: "HTTP error" },
  { status: 200, data: { success: false, Message: "test disabled" }, message: "AMP login failed", label: "provider refusal" },
  { status: 200, data: { result: {} }, message: "AMP login failed", label: "missing sessionID" },
])("leaves the fixture signed out after $label", async ({ data, status, message }) => {
  const client = new AmpClient({ baseUrl: "http://fixture.invalid", fetchImpl: async () => json(data, status) });
  const err = await client.login().catch(e => e);
  expect(err).toMatchObject({ message: expect.stringContaining(message), statusCode: status });
  expect(err.message).not.toContain("test disabled");
  expect(err.details).toBeUndefined();
  expect(client.getSessionId()).toBeUndefined();
});

it("uses the status of an embedded JSON-only transport and enforces its byte budget", async () => {
  const response = async () => ({ json: async () => ({ ok: true }) });
  expect(await (await boundedFetch(response)()).json()).toEqual({ ok: true });
  await expect(boundedFetch(response, { maxBytes: 3 })()).rejects.toThrow("response byte limit");
  const failed = await boundedFetch(async () => ({ ok: false, text: async () => "unavailable" }))() as unknown as Response;
  expect(failed.status).toBe(500);
  expect(await failed.text()).toBe("unavailable");
});

it.each([3, 100])("keeps the original result after a transport refuses cancellation (limit %d)", async maxBytes => {
  let read = false, cancellations = 0;
  const transport = async () => ({
    status: 200,
    body: { getReader: () => ({
      read: async () => {
        if (read) return { done: true };
        read = true;
        return { done: false, value: new Uint8Array([1, 2, 3, 4]) };
      },
      cancel: async () => { cancellations++; throw new Error("closed"); },
    }) },
  });
  const pending = boundedFetch(transport, { maxBytes })() as unknown as Promise<Response>;
  if (maxBytes < 4) await expect(pending).rejects.toThrow("response byte limit");
  else expect(new Uint8Array(await (await pending).arrayBuffer())).toEqual(new Uint8Array([1, 2, 3, 4]));
  expect(cancellations).toBeGreaterThan(0);
});
