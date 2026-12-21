import { describe, expect, it } from "vitest";
import { AmpClient, boundedFetch } from "../src/index.js";

describe("response contracts and HTTP budgets", () => {
  it.each(["<html>proxy login</html>", "invalid json", '"success"', "{}", "null", ""])("rejects invalid Start response %s", async body => {
    const client = new AmpClient({ baseUrl: "http://fixture.invalid", sessionId: "fixture", fetchImpl: async () => new Response(body) });
    await expect(client.startInstance("test")).rejects.toThrow();
  });
  it("accepts only documented void responses and valid states", async () => {
    const client = new AmpClient({ baseUrl: "http://fixture.invalid", sessionId: "fixture", fetchImpl: async () => new Response(null, { status: 204 }) });
    await expect(client.stopInstance("test")).resolves.toBeUndefined();
    const bad = new AmpClient({ baseUrl: "http://fixture.invalid", sessionId: "fixture", fetchImpl: async () => new Response('{"State":"banana"}') });
    await expect(bad.getStatus("test")).rejects.toThrow(/state/);
  });
  it("rejects malformed directory entries and successful chunk responses without data", async () => {
    const listing = new AmpClient({ baseUrl: "http://fixture.invalid", sessionId: "fixture", fetchImpl: async () => new Response('[{"Filename":"world","IsDirectory":"false"}]') });
    await expect(listing.listDirectory("mods", "test")).rejects.toThrow(/entry fields/);
    const chunk = new AmpClient({ baseUrl: "http://fixture.invalid", sessionId: "fixture", fetchImpl: async () => new Response('{"Status":true}') });
    await expect(chunk.readFileChunk("save", 0, 8, "test")).rejects.toThrow(/chunk payload/);
  });
  it("bounds streaming bodies even without Content-Length", async () => {
    const fetcher = boundedFetch(async () => new Response(new ReadableStream({ start(controller) { controller.enqueue(new Uint8Array(65)); controller.close(); } })), { maxBytes: 64 });
    await expect(fetcher()).rejects.toThrow(/limit/);
  });
  it("deadlines cover a hung transport and a hung response body", async () => {
    const never = boundedFetch(async () => new Promise<Response>(() => {}), { timeoutMs: 20 });
    await expect(never()).rejects.toThrow(/deadline/);
    const body = boundedFetch(async () => new Response(new ReadableStream({ start() {} })), { timeoutMs: 20 });
    await expect(body()).rejects.toThrow(/deadline/);
  });
});
