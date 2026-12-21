import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ConflictResolutionPolicy, ModOrPluginMetadata } from "@amp-manager/types";
import { SourceZomboidAdapter } from "../src/index.js";

describe("November review: Source / Zomboid update checks and policy targets", () => {
  let root: string;
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "amp-sz-review-"));
  });
  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  const json = (body: unknown, status = 200): Response =>
    new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

  /** Steam + uMod double. Records every request so a test can assert what was (not) sent. */
  function registry(items: Record<string, { result: number; time_updated?: number }>) {
    const requests: string[] = [];
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("umod.org")) {
        requests.push(`GET ${url}`);
        if (url.endsWith("/gather-manager.json")) {
          return json({ latest_release_version: "2.2.80" });
        }
        if (url.endsWith("/broken-upstream.json")) {
          return new Response("bad gateway", { status: 502 });
        }
        return new Response("not found", { status: 404 });
      }
      const id = new URLSearchParams(String(init?.body)).get("publishedfileids[0]") ?? "";
      requests.push(`POST workshop ${id}`);
      const item = items[id] ?? { result: 9 };
      // Steam answers HTTP 200 even for unknown items; only `result` says the item is missing.
      return json({ response: { result: 1, resultcount: 1, publishedfiledetails: [{ publishedfileid: id, ...item }] } });
    }) as typeof fetch;
    return { requests, fetchImpl };
  }

  function workshopMod(itemId: string, modId: string, installedAtSeconds: number): string {
    const dir = path.join(root, "steamapps", "workshop", "content", "108600", itemId, "mods", modId);
    fs.mkdirSync(dir, { recursive: true });
    const info = path.join(dir, "mod.info");
    fs.writeFileSync(info, `name=${modId} display\nid=${modId}\n`);
    fs.utimesSync(info, installedAtSeconds, installedAtSeconds);
    return dir;
  }

  const base = { sizeBytes: 1, sha256: "x", environment: "both" as const, dependencies: [] };

  it("derives the Workshop item ID from the install path and compares update time with install time", async () => {
    workshopMod("2200148440", "Brita", 1_700_000_000); // installed before the item's last update
    workshopMod("2392709985", "BritasArmor", 1_740_000_000); // installed after it
    const { requests, fetchImpl } = registry({
      "2200148440": { result: 1, time_updated: 1_731_000_000 },
      "2392709985": { result: 1, time_updated: 1_731_000_000 },
    });
    const adapter = new SourceZomboidAdapter({ fetchImpl });

    const scan = await adapter.detectConflicts(path.join(root, "steamapps", "workshop", "content", "108600"));
    // The scan knows these mods by their mod.info IDs, which are not Workshop IDs.
    expect(scan.mods.map((m) => m.id).sort()).toEqual(["Brita", "BritasArmor"]);

    const updates = await adapter.checkModUpdates(scan.mods);
    const byId = new Map(updates.map((u) => [u.modId, u]));

    expect(requests.sort()).toEqual(["POST workshop 2200148440", "POST workshop 2392709985"]);
    expect(byId.get("Brita")).toEqual({
      modId: "Brita",
      currentVersion: "1.0.0",
      latestVersion: "1731000000",
      updateAvailable: true,
      downloadUrl: "https://steamcommunity.com/sharedfiles/filedetails/?id=2200148440",
      status: "ok",
    });
    // A default "1.0.0" mod.info version against a Unix timestamp used to mean "always outdated".
    expect(byId.get("BritasArmor")).toMatchObject({ updateAvailable: false, status: "ok" });
  });

  it("reads the item ID from workshop.txt, and never posts a non-numeric ID to Steam", async () => {
    const authored = path.join(root, "Workshop", "MyPack");
    const modDir = path.join(authored, "Contents", "mods", "MyPack");
    fs.mkdirSync(modDir, { recursive: true });
    fs.writeFileSync(path.join(authored, "workshop.txt"), "version=1\nid=2900000007\ntitle=My Pack\n");
    fs.writeFileSync(path.join(modDir, "mod.info"), "name=My Pack\nid=MyPack\n");
    fs.utimesSync(path.join(modDir, "mod.info"), 1_700_000_000, 1_700_000_000);

    const loose = path.join(root, "loose", "HandInstalled");
    fs.mkdirSync(loose, { recursive: true });
    fs.writeFileSync(path.join(loose, "mod.info"), "name=Hand installed\nid=HandInstalled\n");

    const { requests, fetchImpl } = registry({ "2900000007": { result: 1, time_updated: 1_731_000_000 } });
    const adapter = new SourceZomboidAdapter({ fetchImpl });
    const updates = await adapter.checkModUpdates([
      { ...base, id: "MyPack", name: "My Pack", version: "1.0.0", fileName: "MyPack", filePath: modDir, loader: "zomboid" },
      { ...base, id: "HandInstalled", name: "Hand installed", version: "1.0.0", fileName: "HandInstalled", filePath: loose, loader: "zomboid" },
    ]);

    expect(requests).toEqual(["POST workshop 2900000007"]);
    expect(updates[0]).toMatchObject({ modId: "MyPack", updateAvailable: true, status: "ok" });
    expect(updates[1]).toEqual({
      modId: "HandInstalled",
      currentVersion: "1.0.0",
      latestVersion: "unknown",
      updateAvailable: false,
      status: "unknown",
      error: expect.stringContaining("No numeric Steam Workshop item ID"),
    });
  });

  it("treats Steam `result: 9` as unknown, not as a verified 'no update'", async () => {
    const dir = workshopMod("2999999999", "Removed", 1_700_000_000);
    const { fetchImpl } = registry({});
    const [update] = await new SourceZomboidAdapter({ fetchImpl }).checkModUpdates([
      { ...base, id: "Removed", name: "Removed", version: "1.0.0", fileName: "Removed", filePath: dir, loader: "zomboid" },
    ]);
    expect(update).toEqual({
      modId: "Removed",
      currentVersion: "1.0.0",
      latestVersion: "unknown",
      updateAvailable: false,
      status: "unknown",
      error: expect.stringContaining("result 9"),
    });
  });

  it("one unresolvable plugin does not abort the batch, and SourceMod plugins never reach the Workshop API", async () => {
    const dir = workshopMod("2200148440", "Brita", 1_700_000_000);
    const { requests, fetchImpl } = registry({ "2200148440": { result: 1, time_updated: 1_731_000_000 } });
    const adapter = new SourceZomboidAdapter({ fetchImpl });

    const mods: ModOrPluginMetadata[] = [
      { ...base, id: "PrivateOxidePlugin", name: "PrivateOxidePlugin", version: "1.0.0", fileName: "PrivateOxidePlugin.cs", filePath: "/o/PrivateOxidePlugin.cs", loader: "oxide" },
      { ...base, id: "BrokenUpstream", name: "BrokenUpstream", version: "1.0.0", fileName: "BrokenUpstream.cs", filePath: "/o/BrokenUpstream.cs", loader: "carbon" },
      { ...base, id: "sm_admin_tools", name: "Admin Tools", version: "1.4", fileName: "admintools.smx", filePath: "/sm/admintools.smx", loader: "generic" },
      { ...base, id: "GatherManager", name: "Gather Manager", version: "2.2.75", fileName: "GatherManager.cs", filePath: "/o/GatherManager.cs", loader: "oxide" },
      { ...base, id: "Brita", name: "Brita", version: "1.0.0", fileName: "Brita", filePath: dir, loader: "zomboid" },
    ];
    const updates = await adapter.checkModUpdates(mods);

    expect(updates.map((u) => [u.modId, u.status, u.updateAvailable])).toEqual([
      ["PrivateOxidePlugin", "unknown", false],
      ["BrokenUpstream", "error", false],
      ["sm_admin_tools", "unknown", false],
      ["GatherManager", "ok", true],
      ["Brita", "ok", true],
    ]);
    expect(updates[1].error).toContain("502");
    expect(updates[2].error).toContain("No update source");
    expect(requests.filter((r) => r.startsWith("POST workshop"))).toEqual(["POST workshop 2200148440"]);
  });

  it("no longer advertises the 7 Days to Die module (owned by the BepInEx adapter)", () => {
    const adapter = new SourceZomboidAdapter();
    expect(adapter.supportedAmpModules).not.toContain("SevenDays");
    expect(adapter.matchesInstance({ module: "SevenDays" })).toBe(false);
  });

  it("does not take 'Carbon' or 'Oxide' as an ordinary word for a Rust server", () => {
    const adapter = new SourceZomboidAdapter();
    expect(adapter.matchesInstance({ module: "GenericModule", friendlyName: "Carbon Copy Terraria" })).toBe(false);
    expect(adapter.matchesInstance({ module: "GenericModule", friendlyName: "Nitrous Oxide Racing" })).toBe(false);
    // Next to "Rust", or spelled as the framework, they still identify one.
    expect(adapter.matchesInstance({ module: "GenericModule", friendlyName: "Rust 2x Vanilla + Oxide" })).toBe(true);
    expect(adapter.matchesInstance({ module: "GenericModule", friendlyName: "Carbon Rust Wipe" })).toBe(true);
    expect(adapter.matchesInstance({ module: "GenericModule", templateName: "Oxide Mod server" })).toBe(true);
    expect(adapter.matchesInstance({ module: "GenericModule", applicationName: "uMod" })).toBe(true);
  });

  it("requires an explicit `result: 1` before trusting a Workshop record", async () => {
    const dir = workshopMod("2200148440", "Brita", 1_700_000_000);
    // A record that carries an update time but no result code proves nothing.
    const fetchImpl = (async () =>
      json({ response: { publishedfiledetails: [{ publishedfileid: "2200148440", time_updated: 1_731_000_000 }] } })) as typeof fetch;
    const [update] = await new SourceZomboidAdapter({ fetchImpl }).checkModUpdates([
      { ...base, id: "Brita", name: "Brita", version: "1.0.0", fileName: "Brita", filePath: dir, loader: "zomboid" },
    ]);
    expect(update).toMatchObject({ modId: "Brita", status: "unknown", updateAvailable: false, latestVersion: "unknown" });
  });

  it("hashes and parses plugin files through bounded reads", async () => {
    const crypto = await import("node:crypto");
    const plugins = path.join(root, "oxide", "plugins");
    fs.mkdirSync(plugins, { recursive: true });
    // Larger than one hashing chunk; the [Info] header is at the start, where the parser looks.
    const source =
      `using Oxide.Core;\nnamespace Oxide.Plugins\n{\n    [Info("Big Plugin", "Author", "1.2.3")]\n    class BigPlugin : RustPlugin\n    {\n    }\n}\n` +
      "// padding\n".repeat(300_000);
    fs.writeFileSync(path.join(plugins, "BigPlugin.cs"), source);

    const report = await new SourceZomboidAdapter().detectConflicts(plugins);
    const mod = report.mods.find((m) => m.fileName === "BigPlugin.cs");
    expect(mod?.version).toBe("1.2.3");
    expect(mod?.sha256).toBe(crypto.createHash("sha256").update(source).digest("hex"));
  });

  it("quarantine_all_conflicting keeps one copy of a duplicated plugin", async () => {
    const plugins = path.join(root, "oxide", "plugins");
    fs.mkdirSync(path.join(plugins, "backup"), { recursive: true });
    const source = (version: string): string =>
      `using Oxide.Core;\nnamespace Oxide.Plugins\n{\n    [Info("Gather Manager", "Mughisi", "${version}")]\n    class GatherManager : RustPlugin\n    {\n    }\n}\n`;
    fs.writeFileSync(path.join(plugins, "GatherManager.cs"), source("2.2.80"));
    fs.writeFileSync(path.join(plugins, "backup", "GatherManager.cs"), source("2.2.75"));

    const adapter = new SourceZomboidAdapter();
    const report = await adapter.detectConflicts(plugins);
    expect(report.conflicts.map((c) => c.type)).toEqual(["duplicate_id"]);

    const moved = async (policy: ConflictResolutionPolicy): Promise<string[]> =>
      (await adapter.resolveConflicts(report, policy, { dryRun: true })).movedFiles.map((m) =>
        path.relative(plugins, m.from).replace(/\\/g, "/")
      );
    expect(await moved("quarantine_all_conflicting")).toEqual(["backup/GatherManager.cs"]);
    expect(await moved("keep_newest")).toEqual(["backup/GatherManager.cs"]);
    expect(await moved("keep_oldest")).toEqual(["GatherManager.cs"]);
  });
});
