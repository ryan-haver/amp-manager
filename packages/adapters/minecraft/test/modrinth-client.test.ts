import { describe, expect, it, vi } from "vitest";
import type { ModOrPluginMetadata } from "@amp-manager/types";
import { ModrinthClient } from "../src/modrinth-client.js";

const mod: ModOrPluginMetadata = {
  id: "example", name: "Example", version: "1.2.3", fileName: "example.jar",
  filePath: "/mods/example.jar", sizeBytes: 1, sha256: "a".repeat(64),
  sha512: "b".repeat(128), loader: "fabric", environment: "both", dependencies: [],
};

describe("Modrinth v2 version lookup", () => {
  it("selects SHA-512 in the single-file query and sends compatibility filters in the body", async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(Response.json({
      version_number: "1.2.4", files: [{ url: "other" }, { url: "main", primary: true }],
    }));
    const client = new ModrinthClient({ baseUrl: "https://fixture.invalid/v2/", fetchImpl });
    const result = await client.checkModUpdate(mod, "1.21.1");
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [url, init] = fetchImpl.mock.calls[0];
    expect(String(url)).toBe(`https://fixture.invalid/v2/version_file/${mod.sha512}/update?algorithm=sha512`);
    expect(init?.method).toBe("POST");
    expect(JSON.parse(String(init?.body))).toEqual({ loaders: ["fabric"], game_versions: ["1.21.1"] });
    expect(result).toMatchObject({ status: "ok", latestVersion: "1.2.4", updateAvailable: true, downloadUrl: "main" });
  });

  it("falls back only for an absent hash, with the same filters and without changelog text", async () => {
    const fetchImpl = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(null, { status: 404 }))
      .mockResolvedValueOnce(Response.json([{ version_number: "1.2.3" }]));
    const result = await new ModrinthClient(fetchImpl).checkModUpdate(mod, "1.21.1");
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    const [url, init] = fetchImpl.mock.calls[1];
    expect(init?.method).toBe("GET");
    const request = new URL(String(url));
    expect(request.pathname).toBe("/v2/project/example/version");
    expect(Object.fromEntries(request.searchParams)).toEqual({
      include_changelog: "false", loaders: '["fabric"]', game_versions: '["1.21.1"]',
    });
    expect(result).toMatchObject({ status: "ok", updateAvailable: false });
  });

  it.each([null, [], "text", 1])("reports malformed hash responses as errors without a slug retry (%j)", async body => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json(body));
    const [result] = await new ModrinthClient(fetchImpl).checkModUpdates([mod]);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({ status: "error", updateAvailable: false });
  });

  it.each([undefined, " ", 2, "latest", "1.21-3.0.0"])("does not treat incomplete or incomparable version %j as current", async version_number => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json({ version_number }));
    const [result] = await new ModrinthClient(fetchImpl).checkModUpdates([mod]);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({ status: "unknown", updateAvailable: false, latestVersion: "unknown" });
  });

  it("omits generic loader filters and distinguishes HTTP failures from unknown projects", async () => {
    const fetchImpl = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(null, { status: 404 }))
      .mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockRejectedValueOnce("offline")
      .mockResolvedValueOnce(Response.json({ version_number: "2.0" }));
    const generic = { ...mod, loader: "generic" as const };
    const results = await new ModrinthClient(fetchImpl).checkModUpdates([generic, generic, generic]);
    expect(JSON.parse(String(fetchImpl.mock.calls[0][1]?.body))).toEqual({ loaders: [], game_versions: [] });
    expect(Object.fromEntries(new URL(String(fetchImpl.mock.calls[1][0])).searchParams)).toEqual({ include_changelog: "false" });
    expect(results).toMatchObject([
      { status: "error", error: "Modrinth returned HTTP 503", updateAvailable: false },
      { status: "error", error: "offline", updateAvailable: false },
      { status: "ok", latestVersion: "2.0", updateAvailable: true },
    ]);
  });

  it("keeps invalid project answers and unverified installed versions separate from verified results", async () => {
    const fetchImpl = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ version_number: "1.2.3" }))
      .mockResolvedValueOnce(Response.json([]))
      .mockResolvedValueOnce(Response.json([{ version_number: "2" }]))
      .mockResolvedValueOnce(Response.json([{ version_number: "1.2.4", files: [{ url: 123 }] }]))
      .mockResolvedValueOnce(Response.json([{ version_number: "1.2.2" }]));
    const noHash = { ...mod, sha512: undefined };
    const results = await new ModrinthClient(fetchImpl).checkModUpdates([
      noHash, noHash, { ...noHash, version: "unknown" }, noHash, noHash,
    ]);
    expect(results.map(r => r.status)).toEqual(["error", "unknown", "unknown", "ok", "ok"]);
    expect(results[3].downloadUrl).toBeUndefined();
    expect(results.map(r => r.updateAvailable)).toEqual([false, false, false, true, false]);
  });

  it("short-circuits exact SHA-512 matches, prefers release over alpha, and includes Spigot/Paper loaders", async () => {
    const fetchImpl = vi.fn<typeof fetch>()
      // 1. Exact SHA-512 match on MC-prefixed version string -> ok, updateAvailable: false
      .mockResolvedValueOnce(Response.json({
        version_number: "mc1.20.1-0.5.8",
        files: [{ primary: true, url: "https://cdn.modrinth.com/sodium.jar", hashes: { sha512: "AABBCC" } }],
      }))
      // 2. Paper plugin fallback to project versions prefers release over alpha
      .mockResolvedValueOnce(new Response(null, { status: 404 }))
      .mockResolvedValueOnce(Response.json([
        { version_number: "2.0.0-alpha.1", version_type: "alpha", files: [{ url: "https://cdn.modrinth.com/alpha.jar" }] },
        { version_number: "1.5.0", version_type: "release", files: [{ url: "https://cdn.modrinth.com/release.jar" }] },
      ]));
    const client = new ModrinthClient(fetchImpl);
    const results = await client.checkModUpdates([
      { ...mod, id: "sodium", version: "mc1.20.1-0.5.8", sha512: "aabbcc" },
      { ...mod, id: "essentials", loader: "paper", version: "1.0.0", sha512: "deadbeef" },
    ], "1.20.1");
    expect(results[0]).toMatchObject({ status: "ok", latestVersion: "mc1.20.1-0.5.8", updateAvailable: false });
    expect(results[1]).toMatchObject({ status: "ok", latestVersion: "1.5.0", updateAvailable: true });
    expect(JSON.parse(String(fetchImpl.mock.calls[1][1]?.body))).toEqual({
      loaders: ["paper", "spigot", "bukkit", "purpur"],
      game_versions: ["1.20.1"],
    });
  });
});
