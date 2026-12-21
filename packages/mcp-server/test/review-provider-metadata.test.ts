import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BepInExAdapter, type FetchLike } from "@amp-manager/adapter-bepinex";
import { SteamUEAdapter } from "@amp-manager/adapter-steam-ue";
import type { IGameAdapter, ModOrPluginMetadata, ModUpdateResult } from "@amp-manager/types";
import { createAmpMcpServer } from "../src/index.js";
import { mk } from "./review-helpers.js";

/**
 * A registry that answers HTTP 200 without the version it was asked for has not said "no update". These
 * fixtures drive the real BepInEx and Steam/UE adapters through check_mod_updates with stubbed provider
 * responses (no network), and then the aggregation on its own with an adapter that breaks the contract.
 */
describe("review (provider metadata): check_mod_updates verifies only answers that carry a registry version", () => {
  type Data = {
    checkedCount: number; verifiedCount: number; updatesAvailableCount: number; upToDateCount: number;
    unknownCount: number; errorCount: number; notCheckedCount: number;
    updates: Array<ModUpdateResult & { status: string }>;
  };
  let root: string;
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "amp-mcp-provider-metadata-"));
    vi.stubEnv("AMP_STATE_DIR", mk(root, "state")); vi.stubEnv("AMP_API_URL", "");
  });
  afterEach(() => { vi.unstubAllEnvs(); fs.rmSync(root, { recursive: true, force: true }); });

  const server = (customAdapters: IGameAdapter[] = []) => createAmpMcpServer({ profilesFilePath: path.join(root, "profiles.json"), mockInstances: [], customAdapters });
  const mod = (id: string, version: string, loader: ModOrPluginMetadata["loader"]): ModOrPluginMetadata => ({
    id, name: id.split("-").pop() as string, version, fileName: id, filePath: `/mods/${id}`, sizeBytes: 1, sha256: "0", loader, environment: "both", dependencies: [],
  });
  /** Every count is a partition of the checked mods: nothing is counted twice and nothing is dropped. */
  const expectPartition = (data: Data) => expect(data.verifiedCount + data.unknownCount + data.errorCount + data.notCheckedCount).toBe(data.checkedCount);

  it("Thunderstore: an empty 200 record is unknown, beside verified, missing and failed lookups", async () => {
    const answers: Record<string, { status: number; body: unknown }> = {
      Empty: { status: 200, body: {} },
      Outdated: { status: 200, body: { latest: { version_number: "2.0.0", download_url: "https://example.invalid/outdated" } } },
      Current: { status: 200, body: { latest: { version_number: "1.0.0" } } },
      Missing: { status: 404, body: {} },
      Flaky: { status: 502, body: {} },
    };
    const requested: string[] = [];
    const fetchImpl: FetchLike = async (input) => {
      const name = String(input).split("/").filter(Boolean).pop() as string;
      requested.push(name);
      const answer = answers[name];
      return { ok: answer.status >= 200 && answer.status < 300, status: answer.status, json: async () => answer.body };
    };
    const mcp = server([new BepInExAdapter({ fetchImpl })]);
    const result = await mcp.callTool<Data>("check_mod_updates", { gameFamily: "bepinex", mods: Object.keys(answers).map((name) => mod(`Author-${name}`, "1.0.0", "bepinex")) });

    expect(result.ok, result.summary).toBe(true);
    expect(requested).toEqual(Object.keys(answers));
    expect(Object.fromEntries(result.data.updates.map((update) => [update.modId, update.status]))).toEqual({
      "Author-Empty": "unknown", "Author-Outdated": "ok", "Author-Current": "ok", "Author-Missing": "unknown", "Author-Flaky": "error",
    });
    expect(result.data.updates[0]).toMatchObject({ modId: "Author-Empty", currentVersion: "1.0.0", latestVersion: "unknown", updateAvailable: false });
    expect(result.data.updates[0].error).toContain("no usable latest version");
    expect(result.data).toMatchObject({ checkedCount: 5, verifiedCount: 2, updatesAvailableCount: 1, upToDateCount: 1, unknownCount: 2, errorCount: 1, notCheckedCount: 0 });
    expectPartition(result.data);
    expect(result.summary).toContain("1 update(s) available, 1 verified up to date, 2 unknown, 1 lookup error(s)");
    expect(result.warnings?.join(" ")).toContain("3 of 5 mod(s) could not be verified"); expect(result.warnings?.join(" ")).toContain("NOT confirmed up to date");
  });

  it("Steam Workshop: a found record without version or update time is unknown, beside verified records", async () => {
    const details = [
      { publishedfileid: "290000001", result: 1 },
      { publishedfileid: "290000002", result: 1, time_updated: 1729000000 },
      { publishedfileid: "290000003", result: 1, time_updated: 1700000000 },
    ];
    const posts: string[] = [];
    const fetchImpl = (async (_url: string | URL | Request, init?: RequestInit) => {
      posts.push(decodeURIComponent(String(init?.body)));
      return { ok: true, status: 200, json: async () => ({ response: { result: 1, resultcount: details.length, publishedfiledetails: details } }) };
    }) as unknown as typeof fetch;
    const mcp = server([new SteamUEAdapter({ fetchImpl })]);
    const result = await mcp.callTool<Data>("check_mod_updates", { gameFamily: "steam-ue", mods: details.map((detail) => mod(detail.publishedfileid, "1700000000", "steam-workshop")) });

    expect(result.ok, result.summary).toBe(true);
    expect(posts).toEqual(["itemcount=3&publishedfileids[0]=290000001&publishedfileids[1]=290000002&publishedfileids[2]=290000003"]);
    expect(result.data.updates.map((update) => [update.modId, update.status, update.latestVersion, update.updateAvailable])).toEqual([
      ["290000001", "unknown", "unknown", false],
      ["290000002", "ok", "1729000000", true],
      ["290000003", "ok", "1700000000", false],
    ]);
    expect(result.data.updates[0].error).toContain("no usable version or update time");
    expect(result.data).toMatchObject({ checkedCount: 3, verifiedCount: 2, updatesAvailableCount: 1, upToDateCount: 1, unknownCount: 1, errorCount: 0, notCheckedCount: 0 });
    expectPartition(result.data);
    expect(result.summary).toContain("1 update(s) available, 1 verified up to date, 1 unknown, 0 lookup error(s)");
    expect(result.warnings?.join(" ")).toContain("1 of 3 mod(s) could not be verified");
  });

  /**
   * A 200 answer that is not a GetPublishedFileDetails structure is a failed lookup. Through the real Steam/UE
   * adapter it has to arrive here as lookup errors (and a failed check when nothing else was verified), not as
   * mods "unknown to the registry". A well-formed answer without records stays unknown and the check succeeds.
   */
  describe("Steam Workshop: a malformed answer is counted as lookup errors, a well-formed empty one as unknown", () => {
    const steamServer = (body: unknown) => {
      const posts: string[] = [];
      const fetchImpl = (async (_url: string | URL | Request, init?: RequestInit) => {
        posts.push(decodeURIComponent(String(init?.body)));
        return { ok: true, status: 200, json: async () => body };
      }) as unknown as typeof fetch;
      return { mcp: server([new SteamUEAdapter({ fetchImpl })]), posts };
    };
    const workshopMods = [mod("290000001", "1700000000", "steam-workshop"), mod("290000002", "1700000000", "steam-workshop")];
    const found = { publishedfileid: "290000001", result: 1, time_updated: 1729000000 };

    it.each([
      ["boolean body", true], ["number body", 42], ["string body", "invalid response"], ["array body", []], ["null body", null],
      ["number envelope", { response: 42 }], ["null envelope", { response: null }], ["array envelope", { response: [found] }],
      ["object list", { response: { publishedfiledetails: { "0": found } } }], ["null list", { response: { publishedfiledetails: null } }],
      ["list with a non-object entry", { response: { publishedfiledetails: [found, 42] } }],
    ] as Array<[string, unknown]>)("%s: every Workshop mod is a lookup error and the check fails", async (_label, body) => {
      const { mcp, posts } = steamServer(body);
      const result = await mcp.callTool<Data>("check_mod_updates", { gameFamily: "steam-ue", mods: workshopMods });

      expect(posts).toEqual(["itemcount=2&publishedfileids[0]=290000001&publishedfileids[1]=290000002"]);
      expect(result.ok).toBe(false); // every lookup failed: the check found out nothing
      expect(result.data.updates.map((update) => [update.modId, update.status, update.latestVersion, update.updateAvailable])).toEqual([
        ["290000001", "error", "unknown", false],
        ["290000002", "error", "unknown", false],
      ]);
      for (const update of result.data.updates) {
        expect(update.error).toContain("malformed response"); expect(update.error).not.toContain("no accessible item");
      }
      expect(result.data).toMatchObject({ checkedCount: 2, verifiedCount: 0, updatesAvailableCount: 0, upToDateCount: 0, unknownCount: 0, errorCount: 2, notCheckedCount: 0 });
      expectPartition(result.data);
      expect(result.summary).toContain("0 update(s) available, 0 verified up to date, 0 unknown, 2 lookup error(s)");
      expect(result.warnings?.join(" ")).toContain("2 of 2 mod(s) could not be verified (0 unknown to the registry, 2 lookup error(s), 0 not checked)");
    });

    it.each([
      ["no envelope", {}], ["empty envelope", { response: {} }], ["empty list", { response: { result: 1, resultcount: 0, publishedfiledetails: [] } }],
      ["inaccessible items", { response: { publishedfiledetails: [{ publishedfileid: "290000001", result: 9 }, { publishedfileid: "290000002", result: 9 }] } }],
      ["found items without metadata", { response: { publishedfiledetails: [{ publishedfileid: "290000001", result: 1 }, { publishedfileid: "290000002", result: 1 }] } }],
    ] as Array<[string, unknown]>)("%s: every Workshop mod is unknown, with no lookup error", async (_label, body) => {
      const { mcp } = steamServer(body);
      const result = await mcp.callTool<Data>("check_mod_updates", { gameFamily: "steam-ue", mods: workshopMods });

      expect(result.ok, result.summary).toBe(true);
      expect(result.data.updates.map((update) => [update.modId, update.status, update.latestVersion, update.updateAvailable])).toEqual([
        ["290000001", "unknown", "unknown", false],
        ["290000002", "unknown", "unknown", false],
      ]);
      for (const update of result.data.updates) expect(update.error).not.toContain("malformed");
      expect(result.data).toMatchObject({ checkedCount: 2, verifiedCount: 0, updatesAvailableCount: 0, upToDateCount: 0, unknownCount: 2, errorCount: 0, notCheckedCount: 0 });
      expectPartition(result.data);
      expect(result.summary).toContain("0 update(s) available, 0 verified up to date, 2 unknown, 0 lookup error(s)");
      expect(result.warnings?.join(" ")).toContain("2 of 2 mod(s) could not be verified (2 unknown to the registry, 0 lookup error(s), 0 not checked)");
    });

    it("keeps a mod that is not a Workshop item apart from a malformed answer, and a verified record apart from an absent one", async () => {
      const loose = mod("PalAnalyzer", "2.0.0", "ue-pak");
      const broken = steamServer({ response: 42 });
      const failed = await broken.mcp.callTool<Data>("check_mod_updates", { gameFamily: "steam-ue", mods: [loose, ...workshopMods] });
      expect(broken.posts).toEqual(["itemcount=2&publishedfileids[0]=290000001&publishedfileids[1]=290000002"]);
      expect(failed.ok).toBe(false);
      expect(failed.data.updates.map((update) => [update.modId, update.status])).toEqual([["PalAnalyzer", "unknown"], ["290000001", "error"], ["290000002", "error"]]);
      expect(failed.data).toMatchObject({ checkedCount: 3, verifiedCount: 0, unknownCount: 1, errorCount: 2, notCheckedCount: 0 });
      expectPartition(failed.data);

      const partial = await steamServer({ response: { publishedfiledetails: [found] } }).mcp.callTool<Data>("check_mod_updates", { gameFamily: "steam-ue", mods: [loose, ...workshopMods] });
      expect(partial.ok, partial.summary).toBe(true);
      expect(partial.data.updates.map((update) => [update.modId, update.status])).toEqual([["PalAnalyzer", "unknown"], ["290000001", "ok"], ["290000002", "unknown"]]);
      expect(partial.data).toMatchObject({ checkedCount: 3, verifiedCount: 1, updatesAvailableCount: 1, upToDateCount: 0, unknownCount: 2, errorCount: 0, notCheckedCount: 0 });
      expectPartition(partial.data);
    });
  });

  it("reports nothing as up to date when every successful response is incomplete", async () => {
    const thunderstore: FetchLike = async () => ({ ok: true, status: 200, json: async () => ({}) });
    const steam = (async (_url: string | URL | Request, init?: RequestInit) => {
      const ids = [...decodeURIComponent(String(init?.body)).matchAll(/publishedfileids\[\d+\]=(\d+)/g)].map((match) => match[1]);
      return { ok: true, status: 200, json: async () => ({ response: { publishedfiledetails: ids.map((publishedfileid) => ({ publishedfileid, result: 1 })) } }) };
    }) as unknown as typeof fetch;
    const mcp = server([new BepInExAdapter({ fetchImpl: thunderstore }), new SteamUEAdapter({ fetchImpl: steam })]);

    for (const [gameFamily, mods] of [
      ["bepinex", [mod("Author-One", "1.0.0", "bepinex"), mod("Author-Two", "2.0.0", "bepinex")]],
      ["steam-ue", [mod("290000001", "1700000000", "steam-workshop"), mod("290000002", "1700000000", "steam-workshop")]],
    ] as const) {
      const result = await mcp.callTool<Data>("check_mod_updates", { gameFamily, mods });
      expect(result.data, gameFamily).toMatchObject({ checkedCount: 2, verifiedCount: 0, updatesAvailableCount: 0, upToDateCount: 0, unknownCount: 2, errorCount: 0 });
      expect(result.data.updates.map((update) => [update.status, update.latestVersion]), gameFamily).toEqual([["unknown", "unknown"], ["unknown", "unknown"]]);
      expect(result.summary, gameFamily).toContain("0 update(s) available, 0 verified up to date, 2 unknown");
      expect(result.warnings?.join(" "), gameFamily).toContain("2 of 2 mod(s) could not be verified");
    }
  });

  it("does not count an adapter's `ok` that carries no registry version, whatever the adapter", async () => {
    const mcp = server();
    const adapter = mcp.dispatcher.adapterRegistry.getAdapter("minecraft");
    // What each mod's result looks like beyond modId and currentVersion. None of these reaches a registry.
    const answers: Record<string, Record<string, unknown>> = {
      legacy: { latestVersion: "1.0.0", updateAvailable: false }, // no status: an adapter that predates the field
      newer: { latestVersion: "2.0.0", updateAvailable: true, status: "ok" },
      blank: { latestVersion: "  ", updateAvailable: false, status: "ok" },
      placeholder: { latestVersion: "unknown", updateAvailable: false, status: "ok" },
      absent: { updateAvailable: false, status: "ok" },
      bare: {}, // no status and nothing else
      mistyped: { latestVersion: 3, updateAvailable: false, status: "ok" },
      verdictless: { latestVersion: "1.0.0", updateAvailable: "false", status: "ok" },
      offContract: { latestVersion: "1.0.0", updateAvailable: false, status: "stale" },
      failed: { latestVersion: "unknown", updateAvailable: false, status: "error", error: "HTTP 503" },
    };
    adapter.checkModUpdates = async (list: ModOrPluginMetadata[]) => list.map((item) => ({ modId: item.id, currentVersion: item.version, ...answers[item.id] }) as unknown as ModUpdateResult);
    const result = await mcp.callTool<Data>("check_mod_updates", { gameFamily: "minecraft", mods: Object.keys(answers).map((id) => mod(id, "1.0.0", "fabric")) });

    expect(result.ok, result.summary).toBe(true);
    expect(Object.fromEntries(result.data.updates.map((update) => [update.modId, update.status]))).toEqual({
      legacy: "ok", newer: "ok", blank: "unknown", placeholder: "unknown", absent: "unknown", bare: "unknown", mistyped: "unknown", verdictless: "unknown", offContract: "unknown", failed: "error",
    });
    for (const update of result.data.updates.filter((item) => item.status === "unknown")) {
      expect(update, update.modId).toMatchObject({ latestVersion: "unknown", updateAvailable: false });
      expect(update.error, update.modId).toContain(update.modId === "offContract" ? "unrecognised update status" : "without a usable latest version");
    }
    expect(result.data).toMatchObject({ checkedCount: 10, verifiedCount: 2, updatesAvailableCount: 1, upToDateCount: 1, unknownCount: 7, errorCount: 1, notCheckedCount: 0 });
    expectPartition(result.data);
    expect(result.warnings?.join(" ")).toContain("8 of 10 mod(s) could not be verified");
  });
});
