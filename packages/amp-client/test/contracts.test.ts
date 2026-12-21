import { describe, expect, it } from "vitest";
import fs from "node:fs";
import { AmpClient } from "../src/index.js";

describe("bundled AMP API contracts", () => {
  const spec = JSON.parse(fs.readFileSync(new URL("../../../config/AMP_API_Spec.json", import.meta.url), "utf8"));
  it("uses declared file read parameters and decodes ActionResult<string>", async () => {
    const client = new AmpClient({ baseUrl: "http://unused.invalid", sessionId: "test", fetchImpl: async (_url, init) => {
      const params = JSON.parse(String(init?.body)); delete params.SESSIONID;
      const allowed = spec.FileManagerPlugin.ReadFileChunk.Parameters.map((p: { Name: string }) => p.Name);
      expect(Object.keys(params).every(k => allowed.includes(k))).toBe(true);
      expect(params.ChunkSize).toBe(5);
      return new Response(JSON.stringify({ Status: true, Result: Buffer.from("hello").toString("base64"), Reason: null }));
    } });
    expect(await client.readFileChunk("save", 0, 5)).toMatchObject({ base64Data: "aGVsbG8=", bytesRead: 5 });
  });
  it("rejects unsuccessful ActionResult even with HTTP 200 without leaking provider reason", async () => {
    const client = new AmpClient({ baseUrl: "http://unused.invalid", sessionId: "test", fetchImpl: async () => new Response(JSON.stringify({ Status: false, Reason: "Access denied" })) });
    const stopErr = await client.stopInstance("fake").catch((e: unknown) => e as Error);
    expect(stopErr.message).toBe("AMP operation failed on Core/Stop");
    expect(stopErr.message).not.toContain("Access denied");
    const writeErr = await client.writeFileChunk("save", "", 0, "fake").catch((e: unknown) => e as Error);
    expect(writeErr.message).toBe("AMP operation failed on FileManagerPlugin/WriteFileChunk");
    expect(writeErr.message).not.toContain("Access denied");
  });
  it("uses the bundled create and sibling-rename directory contracts", async () => {
    const client = new AmpClient({ baseUrl: "http://unused.invalid", sessionId: "test", fetchImpl: async (url, init) => {
      const method = String(url).split("/").at(-1)!; const params = JSON.parse(String(init?.body)); delete params.SESSIONID;
      const expected = spec.FileManagerPlugin[method].Parameters.map((p: { Name: string }) => p.Name).sort();
      expect(Object.keys(params).sort()).toEqual(expected);
      if (method === "RenameDirectory") expect(params.NewDirectoryName).toBe("mods.previous");
      return new Response(JSON.stringify({ Status: true }));
    } });
    await client.createDirectory("server/staged", "test"); await client.renameDirectory("server/mods", "mods.previous", "test");
    await expect(client.renameDirectory("mods", "../outside", "test")).rejects.toThrow(/basename/);
  });
});
