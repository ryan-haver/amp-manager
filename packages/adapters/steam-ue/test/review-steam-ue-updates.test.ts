import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ConflictResolutionPolicy, ModOrPluginMetadata } from "@amp-manager/types";
import { SteamUEAdapter } from "../src/index.js";

describe("November review: Steam/UE update checks and duplicate policies", () => {
  let tempDir: string;
  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "amp-steam-ue-review-"));
  });
  afterEach(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  const base = { sizeBytes: 1, sha256: "x", environment: "both" as const, dependencies: [] };
  const workshop = (id: string, version: string): ModOrPluginMetadata => ({
    ...base,
    id,
    name: id,
    version,
    fileName: `${id}.pak`,
    filePath: `/mods/${id}.pak`,
    loader: "steam-workshop",
  });
  const loosePak: ModOrPluginMetadata = {
    ...base,
    id: "PalAnalyzer",
    name: "PalAnalyzer",
    version: "2.0.0",
    fileName: "PalAnalyzer_2.0.0.pak",
    filePath: "/mods/PalAnalyzer_2.0.0.pak",
    loader: "ue-pak",
  };

  it("gives every mod its own outcome: loose paks and missing items are `unknown`, the rest are verified", async () => {
    const bodies: string[] = [];
    const fetchImpl = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      bodies.push(decodeURIComponent(String(init?.body)));
      return {
        ok: true,
        status: 200,
        json: async () => ({
          response: {
            result: 1,
            publishedfiledetails: [
              { publishedfileid: "290111222", result: 1, time_updated: 1729000000 },
              // HTTP 200 with result 9: the item does not exist (or is hidden).
              { publishedfileid: "290999999", result: 9 },
            ],
          },
        }),
      } as unknown as Response;
    }) as unknown as typeof fetch;

    const updates = await new SteamUEAdapter({ fetchImpl }).checkModUpdates([
      loosePak,
      workshop("290999999", "1700000000"),
      workshop("290111222", "1700000000"),
    ]);

    // Only numeric Workshop IDs are sent to Steam.
    expect(bodies).toEqual(["itemcount=2&publishedfileids[0]=290999999&publishedfileids[1]=290111222"]);
    expect(updates).toEqual([
      {
        modId: "PalAnalyzer",
        currentVersion: "2.0.0",
        latestVersion: "unknown",
        updateAvailable: false,
        status: "unknown",
        error: expect.stringContaining("not a numeric Steam Workshop item ID"),
      },
      {
        modId: "290999999",
        currentVersion: "1700000000",
        latestVersion: "unknown",
        updateAvailable: false,
        status: "unknown",
        error: expect.stringContaining("result 9"),
      },
      {
        modId: "290111222",
        currentVersion: "1700000000",
        latestVersion: "1729000000",
        updateAvailable: true,
        downloadUrl: "https://steamcommunity.com/sharedfiles/filedetails/?id=290111222",
        status: "ok",
      },
    ]);
  });

  it("reports a failed Workshop request as `error` per mod instead of throwing, and skips the request when nothing is a Workshop item", async () => {
    const failing = vi.fn(async () => ({ ok: false, status: 503, json: async () => ({}) })) as unknown as typeof fetch;
    const updates = await new SteamUEAdapter({ fetchImpl: failing }).checkModUpdates([
      workshop("290111222", "1700000000"),
      loosePak,
    ]);
    expect(updates.map((u) => [u.modId, u.status, u.updateAvailable])).toEqual([
      ["290111222", "error", false],
      ["PalAnalyzer", "unknown", false],
    ]);
    expect(updates[0].error).toContain("503");

    const untouched = vi.fn() as unknown as typeof fetch;
    const loose = await new SteamUEAdapter({ fetchImpl: untouched }).checkModUpdates([loosePak]);
    expect(loose).toHaveLength(1);
    expect(loose[0].status).toBe("unknown");
    expect(untouched).not.toHaveBeenCalled();
  });

  it("never turns a found Workshop record without usable version metadata into a verified result", async () => {
    // One HTTP 200 answer; each record is keyed by the item it describes.
    const details = [
      { publishedfileid: "290000001", result: 1 },
      { publishedfileid: "290000002", result: 1, time_updated: 0 },
      { publishedfileid: "290000003", result: 1, time_updated: "soon", version: "   " },
      { publishedfileid: "290000004", result: 1, time_updated: -5, version: null, file_url: 7 },
      // Metadata, but no result code: the record does not say the item was found.
      { publishedfileid: "290000005", time_updated: 1729000000 },
      // Usable records.
      { publishedfileid: "290000006", result: 1, time_updated: 1700000000 },
      { publishedfileid: "290000007", result: 1, version: "3.1", file_url: 7 },
      { publishedfileid: "290000008", result: 1, time_updated: "1729000000" },
    ];
    const fetchImpl = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({ response: { result: 1, publishedfiledetails: details } }),
    })) as unknown as typeof fetch;

    const updates = await new SteamUEAdapter({ fetchImpl }).checkModUpdates(
      details.map((detail) => workshop(detail.publishedfileid, detail.publishedfileid === "290000007" ? "3.1" : "1700000000"))
    );
    const byId = Object.fromEntries(updates.map((u) => [u.modId, u]));

    for (const id of ["290000001", "290000002", "290000003", "290000004"]) {
      expect(byId[id], id).toEqual({
        modId: id,
        currentVersion: "1700000000",
        latestVersion: "unknown",
        updateAvailable: false,
        status: "unknown",
        error: `Steam Workshop returned no usable version or update time for item ${id}; update status is unknown`,
      });
    }
    expect(byId["290000005"]).toMatchObject({ latestVersion: "unknown", updateAvailable: false, status: "unknown" });
    expect(byId["290000005"].error).toContain("no accessible item 290000005");

    // The installed version never stands in for an answer Steam did not give.
    expect(updates.filter((u) => u.status === "ok").map((u) => u.modId)).toEqual(["290000006", "290000007", "290000008"]);
    expect(byId["290000006"]).toEqual({
      modId: "290000006",
      currentVersion: "1700000000",
      latestVersion: "1700000000",
      updateAvailable: false,
      downloadUrl: "https://steamcommunity.com/sharedfiles/filedetails/?id=290000006",
      status: "ok",
    });
    expect(byId["290000007"]).toEqual({
      modId: "290000007",
      currentVersion: "3.1",
      latestVersion: "3.1",
      updateAvailable: false,
      downloadUrl: "https://steamcommunity.com/sharedfiles/filedetails/?id=290000007",
      status: "ok",
    });
    expect(byId["290000008"]).toMatchObject({ latestVersion: "1729000000", updateAvailable: true, status: "ok" });
  });

  it("reports an unreadable or empty Workshop body as unverified for every item", async () => {
    const answering = (body: unknown) =>
      vi.fn(async () => ({ ok: true, status: 200, json: async () => body })) as unknown as typeof fetch;
    const mods = [workshop("290111222", "1700000000"), workshop("290333444", "1700000000")];

    const malformed = await new SteamUEAdapter({ fetchImpl: answering(null) }).checkModUpdates(mods);
    expect(malformed.map((u) => [u.status, u.latestVersion, u.updateAvailable])).toEqual([
      ["error", "unknown", false],
      ["error", "unknown", false],
    ]);

    for (const body of [{}, { response: {} }, { response: { publishedfiledetails: [] } }]) {
      const empty = await new SteamUEAdapter({ fetchImpl: answering(body) }).checkModUpdates(mods);
      expect(empty.map((u) => [u.status, u.latestVersion, u.updateAvailable]), JSON.stringify(body)).toEqual([
        ["unknown", "unknown", false],
        ["unknown", "unknown", false],
      ]);
    }
  });

  /**
   * HTTP 200 with JSON that is not a GetPublishedFileDetails answer says nothing about any item. It is a failed
   * lookup (`error`), not "Steam has no such item" (`unknown`). A well-formed answer that simply carries no
   * usable record for an item stays `unknown`. Stubbed responses only; no request leaves the process.
   */
  describe("malformed Workshop answers are lookup errors, well-formed answers without a record are unknown", () => {
    const answering = (body: unknown) =>
      vi.fn(async () => ({ ok: true, status: 200, json: async () => body })) as unknown as typeof fetch;
    const mods = [workshop("290111222", "1700000000"), loosePak, workshop("290333444", "1700000000")];
    const found = { publishedfileid: "290111222", result: 1, time_updated: 1729000000 };

    const malformed: Array<[string, unknown, string]> = [
      ["null body", null, "the body is not a JSON object"],
      ["boolean body", true, "the body is not a JSON object"],
      ["number body", 42, "the body is not a JSON object"],
      ["string body", "invalid response", "the body is not a JSON object"],
      ["array body", [], "the body is not a JSON object"],
      ["array body holding a record", [found], "the body is not a JSON object"],
      ["number envelope", { response: 42 }, "'response' is not an object"],
      ["string envelope", { response: "ok" }, "'response' is not an object"],
      ["boolean envelope", { response: false }, "'response' is not an object"],
      ["null envelope", { response: null }, "'response' is not an object"],
      ["array envelope", { response: [found] }, "'response' is not an object"],
      ["object list", { response: { publishedfiledetails: { "0": found } } }, "'publishedfiledetails' is not a list"],
      ["string list", { response: { publishedfiledetails: "none" } }, "'publishedfiledetails' is not a list"],
      ["number list", { response: { publishedfiledetails: 0 } }, "'publishedfiledetails' is not a list"],
      ["null list", { response: { publishedfiledetails: null } }, "'publishedfiledetails' is not a list"],
      ["list of primitives", { response: { publishedfiledetails: [42, "290111222"] } }, "'publishedfiledetails' holds an entry that is not an object"],
      ["list with a null entry", { response: { publishedfiledetails: [found, null] } }, "'publishedfiledetails' holds an entry that is not an object"],
      ["list with a nested list", { response: { publishedfiledetails: [found, [found]] } }, "'publishedfiledetails' holds an entry that is not an object"],
    ];

    it.each(malformed)("%s: every Workshop item is `error`", async (_label, body, detail) => {
      const fetchImpl = answering(body);
      const updates = await new SteamUEAdapter({ fetchImpl }).checkModUpdates(mods);
      expect(fetchImpl).toHaveBeenCalledTimes(1);
      expect(updates.map((u) => [u.modId, u.status, u.latestVersion, u.updateAvailable])).toEqual([
        ["290111222", "error", "unknown", false],
        // Never sent to Steam, so the malformed answer is not about it.
        ["PalAnalyzer", "unknown", "unknown", false],
        ["290333444", "error", "unknown", false],
      ]);
      for (const update of [updates[0], updates[2]]) {
        expect(update.error).toBe(`Steam Workshop API returned a malformed response (${detail})`);
        expect(update.error).not.toContain("no accessible item");
        expect(update.downloadUrl).toBeUndefined();
      }
    });

    const wellFormed: Array<[string, unknown]> = [
      ["no envelope", {}],
      ["unrelated top-level fields only", { error: "none", result: 1 }],
      ["empty envelope", { response: {} }],
      ["envelope without a list", { response: { result: 1, resultcount: 0 } }],
      ["empty list", { response: { result: 1, resultcount: 0, publishedfiledetails: [] } }],
      ["records for other items only", { response: { publishedfiledetails: [{ publishedfileid: "290555666", result: 1, time_updated: 1729000000 }] } }],
      ["a record that names no item", { response: { publishedfiledetails: [{ result: 1, time_updated: 1729000000 }] } }],
      ["an empty record", { response: { publishedfiledetails: [{}] } }],
      ["inaccessible items", { response: { publishedfiledetails: [{ publishedfileid: "290111222", result: 9 }, { publishedfileid: "290333444", result: 9 }] } }],
    ];

    it.each(wellFormed)("%s: every Workshop item is `unknown`, with no lookup error", async (_label, body) => {
      const updates = await new SteamUEAdapter({ fetchImpl: answering(body) }).checkModUpdates(mods);
      expect(updates.map((u) => [u.modId, u.status, u.latestVersion, u.updateAvailable])).toEqual([
        ["290111222", "unknown", "unknown", false],
        ["PalAnalyzer", "unknown", "unknown", false],
        ["290333444", "unknown", "unknown", false],
      ]);
      for (const update of [updates[0], updates[2]]) {
        expect(update.error).toContain("no accessible item");
        expect(update.error).not.toContain("malformed");
      }
    });

    it("a well-formed answer still gives each item its own outcome: verified, incomplete and absent", async () => {
      const body = { response: { result: 1, resultcount: 2, publishedfiledetails: [found, { publishedfileid: "290333444", result: 1 }] } };
      const updates = await new SteamUEAdapter({ fetchImpl: answering(body) }).checkModUpdates([...mods, workshop("290777888", "1700000000")]);
      expect(updates.map((u) => [u.modId, u.status, u.latestVersion, u.updateAvailable])).toEqual([
        ["290111222", "ok", "1729000000", true],
        ["PalAnalyzer", "unknown", "unknown", false],
        ["290333444", "unknown", "unknown", false],
        ["290777888", "unknown", "unknown", false],
      ]);
      expect(updates[2].error).toContain("no usable version or update time");
      expect(updates[3].error).toContain("no accessible item 290777888");
    });
  });

  it("every duplicate policy keeps exactly one copy, chosen by version rather than scan order", async () => {
    const modsDir = path.join(tempDir, "Paks", "~mods");
    fs.mkdirSync(modsDir, { recursive: true });
    // Scan (name) order is 1.0.0, 10.0.0, 2.0.0 - the newest is in the middle.
    for (const [version, fill] of [["1.0.0", 0x41], ["10.0.0", 0x42], ["2.0.0", 0x43]] as const) {
      fs.writeFileSync(path.join(modsDir, `PalAnalyzer_${version}.pak`), Buffer.alloc(128, fill));
    }
    const adapter = new SteamUEAdapter();
    const report = await adapter.detectConflicts(modsDir);
    expect(report.conflicts.map((c) => c.type)).toEqual(["duplicate_id"]);

    const moved = async (policy: ConflictResolutionPolicy): Promise<string[]> =>
      (await adapter.resolveConflicts(report, policy, { dryRun: true })).movedFiles
        .map((m) => path.basename(m.from))
        .sort();

    expect(await moved("keep_newest")).toEqual(["PalAnalyzer_1.0.0.pak", "PalAnalyzer_2.0.0.pak"]);
    expect(await moved("quarantine_all_conflicting")).toEqual(["PalAnalyzer_1.0.0.pak", "PalAnalyzer_2.0.0.pak"]);
    expect(await moved("keep_oldest")).toEqual(["PalAnalyzer_10.0.0.pak", "PalAnalyzer_2.0.0.pak"]);
  });
});
