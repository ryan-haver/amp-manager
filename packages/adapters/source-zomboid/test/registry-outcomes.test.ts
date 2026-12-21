import fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ModOrPluginMetadata } from "@amp-manager/types";
import { SourceZomboidAdapter } from "../src/index.js";

describe("Source adapter registry outcomes", () => {
  let root: string;
  beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), "amp-registry-")); });
  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(root, { recursive: true, force: true });
  });

  function sample(id: string, version = "1.0", filePath = path.join(root, "absent")): ModOrPluginMetadata {
    return {
      id, name: "", version, fileName: path.basename(filePath), filePath, dependencies: [], loader: "zomboid",
      environment: "both", sizeBytes: 0, sha256: "",
    };
  }
  function revision(time: unknown = "1800000000") {
    return Response.json({ response: { publishedfiledetails: [{ publishedfileid: "123456", result: 1, time_updated: time }] } });
  }

  it("uses the known installed time, never an unrelated folder modification time", async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockImplementation(async () => revision());
    const adapter = new SourceZomboidAdapter({ fetchImpl, steamWebApiKey: "test-only" });
    const updates = await adapter.checkModUpdates([
      sample("123456", "1700000000"), sample("123456", "1.0", root), sample("123456", "0"),
      sample("123456", "9999999999999999"), sample("123456", "1900000000"),
    ]);
    expect(updates.map(u => [u.status, u.updateAvailable])).toEqual([
      ["ok", true], ["unknown", false], ["unknown", false], ["unknown", false], ["ok", false],
    ]);
    expect(updates[1].latestVersion).toBe("1800000000");
    expect(new URLSearchParams(String(fetchImpl.mock.calls[0][1]?.body)).get("key")).toBe("test-only");
  });

  it("keeps malformed dates, missing records and request errors distinct", async () => {
    const fetchImpl = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response("unavailable", { status: 503 }))
      .mockRejectedValueOnce("offline")
      .mockResolvedValueOnce(Response.json({ response: {} }))
      .mockResolvedValueOnce(Response.json({ response: { publishedfiledetails: {} } }))
      .mockResolvedValueOnce(revision(true))
      .mockResolvedValueOnce(revision(1.5))
      .mockResolvedValueOnce(revision(1e20));
    const updates = await new SourceZomboidAdapter({ fetchImpl }).checkModUpdates(Array(7).fill(sample("123456", "1700000000")));
    expect(updates.map(u => u.status)).toEqual(["error", "error", "unknown", "error", "unknown", "unknown", "unknown"]);
    expect(updates[0].error).toContain("HTTP 503");
    expect(updates[1].error).toBe("offline");
    expect(updates.every(u => !u.updateAvailable)).toBe(true);
  });

  it("reads a BOM-prefixed workshop.txt beside a plugin and uses that file's modification time", async () => {
    const local = path.join(root, "plugin.bin");
    fs.writeFileSync(local, "file");
    fs.utimesSync(local, 1_700_000_000, 1_700_000_000);
    fs.writeFileSync(path.join(root, "workshop.txt"), "\uFEFFid=123456\r\n");
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValueOnce(revision());
    const updates = await new SourceZomboidAdapter({ fetchImpl }).checkModUpdates([sample("Plugin", "1", local)]);
    expect(updates).toMatchObject([{ status: "ok", updateAvailable: true }]);
  });

  it("skips invalid paths, unrelated descriptors and oversized workshop metadata", async () => {
    const local = path.join(root, "pack", "other", "mod");
    fs.mkdirSync(path.join(local, "workshop.txt"), { recursive: true });
    fs.writeFileSync(path.join(root, "pack", "other", "workshop.txt"), "id=nope");
    fs.writeFileSync(path.join(root, "pack", "workshop.txt"), "id=123456\n" + "x".repeat(65536));
    const fetchImpl = vi.fn<typeof fetch>();
    const result = await new SourceZomboidAdapter({ fetchImpl }).checkModUpdates([sample("NoSuchFile"), sample("Pack", "1", local)]);
    expect(result.map(u => u.status)).toEqual(["unknown", "unknown"]);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("ends the ancestor search before checking a drive root", async () => {
    const fail = vi.spyOn(fs, "lstatSync").mockImplementation(() => { throw new Error("no descriptor"); });
    vi.spyOn(fs, "statSync").mockReturnValueOnce(fs.statSync(root));
    const fetchImpl = vi.fn<typeof fetch>();
    const sampleDir = path.join(path.parse(root).root, "fixture");
    const result = await new SourceZomboidAdapter({ fetchImpl }).checkModUpdates([sample("local", "1", sampleDir)]);
    expect(result[0].status).toBe("unknown");
    expect(fail).toHaveBeenCalledTimes(1);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("requires a comparable uMod version even for a successful HTTP response", async () => {
    const fetchImpl = vi.fn<typeof fetch>();
    for (const data of [null, [], "bad", {}, { version: [] }, { latestVersion: "2.0" },
      { version: " 2.0 ", download_url: " https://example.invalid/demo " }, { version: "1.0" }]) {
      fetchImpl.mockResolvedValueOnce(Response.json(data));
    }
    const plugin = { ...sample("SamplePlugin"), loader: "carbon" as const };
    const result = await new SourceZomboidAdapter({ fetchImpl }).checkModUpdates([
      ...Array(5).fill(plugin), { ...plugin, version: "unknown" }, plugin, { ...plugin, version: "1.0.1" },
    ]);
    expect(result.map(u => u.status)).toEqual(["error", "error", "error", "unknown", "unknown", "unknown", "ok", "ok"]);
    expect(result[6]).toMatchObject({ latestVersion: "2.0", downloadUrl: "https://example.invalid/demo", updateAvailable: true });
    expect(result[7].updateAvailable).toBe(false);
  });
});
