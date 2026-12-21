import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as zlib from "node:zlib";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ConflictReport, ConflictResolutionPolicy, ModOrPluginMetadata } from "@amp-manager/types";
import { BepInExAdapter, compareSemver, verifyGzipFile, type FetchLike } from "../src/bepinex-adapter.js";

const MiB = 1024 * 1024;

/** A gzip file inflating to `total` zero bytes, written without holding them in memory. */
async function writeGzipBomb(file: string, total: number): Promise<void> {
  // The fixture is a single run of zeros. Spend the test budget on verification.
  const gzip = zlib.createGzip({ level: 9, strategy: zlib.constants.Z_RLE });
  const out = fs.createWriteStream(file);
  const done = new Promise<void>((resolve, reject) => {
    out.on("finish", resolve);
    out.on("error", reject);
  });
  gzip.pipe(out);
  const chunk = Buffer.alloc(MiB);
  for (let written = 0; written < total; written += chunk.length) {
    if (!gzip.write(chunk)) await new Promise<void>((resolve) => gzip.once("drain", resolve));
  }
  gzip.end();
  await done;
}

describe("November review: BepInEx conflict policies, save verification and update checks", () => {
  let root: string;
  const adapter = new BepInExAdapter();

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "amp-bepinex-review-"));
  });
  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  function plugin(folder: string, manifest: Record<string, unknown>): string {
    const dir = path.join(root, "BepInEx", "plugins", folder);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "manifest.json"), JSON.stringify(manifest));
    fs.writeFileSync(path.join(dir, `${String(manifest.name)}.dll`), `MZ-valid-dll-${folder}`);
    return dir;
  }

  async function wouldQuarantine(report: ConflictReport, policy: ConflictResolutionPolicy): Promise<string[]> {
    const result = await adapter.resolveConflicts(report, policy, { dryRun: true });
    return result.movedFiles.map((m) => path.basename(m.from)).sort();
  }

  describe("version_mismatch (#23.3a)", () => {
    const jotunn = { name: "Jotunn", author: "ValheimModding", version_number: "2.15.0", description: "lib", dependencies: [] };

    it("is never 'resolved' by comparing the version numbers of two different plugins", async () => {
      // Whichever of the dependent plugin and the library has the larger version number, the
      // outcome must be the same: neither keep_* policy removes anything.
      for (const [folder, name, version] of [
        ["Author-PluginA-3.0.0", "PluginA", "3.0.0"],
        ["RandyKnapp-EpicLoot-0.9.5", "EpicLoot", "0.9.5"],
      ] as const) {
        fs.rmSync(path.join(root, "BepInEx"), { recursive: true, force: true });
        plugin("ValheimModding-Jotunn-2.15.0", jotunn);
        plugin(folder, { name, author: folder.split("-")[0], version_number: version, description: "x", dependencies: ["ValheimModding-Jotunn-2.20.0"] });
        plugin("Other-Innocent-1.0.0", { name: "Innocent", author: "Other", version_number: "1.0.0", description: "x", dependencies: ["ValheimModding-Jotunn-2.10.0"] });

        const report = await adapter.detectConflicts(root);
        expect(report.conflicts).toHaveLength(1);
        expect(report.conflicts[0]).toMatchObject({
          type: "version_mismatch",
          severity: "High",
          recommendedAction: "update_dependency",
        });
        expect(report.conflicts[0].description).toMatch(/Update 'ValheimModding-Jotunn' to 2\.20\.0 or newer/);
        // If anything is blamed it is the plugin that cannot run, never the shared library.
        expect(path.basename(report.conflicts[0].targetFileToQuarantine!)).toBe(folder);

        expect(await wouldQuarantine(report, "keep_newest")).toEqual([]);
        expect(await wouldQuarantine(report, "keep_oldest")).toEqual([]);
        expect(await wouldQuarantine(report, "remove_client_mods")).toEqual([]);
        expect(await wouldQuarantine(report, "quarantine_all_conflicting")).toEqual([folder]);

        const kept = await adapter.resolveConflicts(report, "keep_newest", { dryRun: true });
        expect(kept.resolvedConflicts).toBe(0);
        expect(kept.remainingConflicts.map((c) => c.type)).toEqual(["version_mismatch"]);
      }
    });

    it("accepts the dependency when any installed copy is new enough", async () => {
      plugin("ValheimModding-Jotunn-2.10.0", { ...jotunn, version_number: "2.10.0" });
      plugin("ValheimModding-Jotunn-2.21.0", { ...jotunn, version_number: "2.21.0" });
      plugin("Author-PluginA-3.0.0", { name: "PluginA", author: "Author", version_number: "3.0.0", description: "x", dependencies: ["ValheimModding-Jotunn-2.20.0"] });

      const report = await adapter.detectConflicts(root);
      expect(report.conflicts.map((c) => c.type)).toEqual(["duplicate_id"]);
      // Duplicates: every policy that acts keeps exactly one copy.
      expect(await wouldQuarantine(report, "keep_newest")).toEqual(["ValheimModding-Jotunn-2.10.0"]);
      expect(await wouldQuarantine(report, "quarantine_all_conflicting")).toEqual(["ValheimModding-Jotunn-2.10.0"]);
      expect(await wouldQuarantine(report, "keep_oldest")).toEqual(["ValheimModding-Jotunn-2.21.0"]);
    });
  });

  it("keep_newest / keep_oldest do not quarantine a plugin guessed to be client-only", async () => {
    plugin("Azu-AzuHUD-1.0.0", { name: "BetterUI_HUD", author: "Azu", version_number: "1.0.0", description: "Client-only HUD reskin", dependencies: [] });
    const report = await adapter.detectConflicts(root);
    expect(report.conflicts.map((c) => `${c.severity} ${c.type}`)).toEqual(["Medium client_only_on_server"]);

    expect(await wouldQuarantine(report, "keep_newest")).toEqual([]);
    expect(await wouldQuarantine(report, "keep_oldest")).toEqual([]);
    // The policies that are about client mods still act.
    expect(await wouldQuarantine(report, "remove_client_mods")).toEqual(["Azu-AzuHUD-1.0.0"]);
    expect(await wouldQuarantine(report, "quarantine_all_conflicting")).toEqual(["Azu-AzuHUD-1.0.0"]);
  });

  it("orders a pre-release below its release", () => {
    expect(compareSemver("2.20.0-beta1", "2.20.0")).toBe(-1);
    expect(compareSemver("2.20.0", "2.20.0-beta1")).toBe(1);
    expect(compareSemver("2.20.0-beta2", "2.20.0-beta10")).toBe(-1);
    expect(compareSemver("2.20.0-rc1", "2.19.9")).toBe(1);
    expect(compareSemver("2.20.0+build5", "2.20.0")).toBe(0);
    expect(compareSemver("v2.20.0", "2.20")).toBe(0);
    expect(compareSemver("2.20.0", "2.15.1")).toBe(1);
  });

  describe("V Rising save verification (#23.4)", () => {
    it("streams a 256 MiB-inflating save with flat memory and accepts it", async () => {
      const dir = path.join(root, "vrising");
      fs.mkdirSync(dir);
      const save = path.join(dir, "AutoSave_1.save.gz");
      await writeGzipBomb(save, 256 * MiB);
      expect(fs.statSync(save).size).toBeLessThan(MiB);

      const start = process.memoryUsage().arrayBuffers;
      let peak = 0;
      const sampler = setInterval(() => {
        peak = Math.max(peak, process.memoryUsage().arrayBuffers - start);
      }, 1);
      let result: Awaited<ReturnType<BepInExAdapter["validateSave"]>>;
      try {
        result = await adapter.validateSave(dir);
      } finally {
        clearInterval(sampler);
      }

      // A large save is legitimate: it is verified, not rejected.
      expect(result).toEqual({ valid: true, issues: [], detectedSaveFormat: "vrising" });
      // Sampled buffer memory includes discarded chunks the collector has not reclaimed yet,
      // so it is not literally flat - but it must stay far below the 256 MiB that buffering
      // the inflated stream would need.
      expect(peak).toBeLessThan(128 * MiB);
      expect(await verifyGzipFile(save)).toEqual({ status: "ok", inflatedBytes: 256 * MiB });
    });

    it("counts concatenated gzip members through the exact byte limit and verifies the final trailer", async () => {
      const save = path.join(root, "multiple.save.gz");
      const first = zlib.gzipSync(Buffer.alloc(MiB, 1));
      const last = zlib.gzipSync(Buffer.alloc(257, 2));
      fs.writeFileSync(save, Buffer.concat([first, last]));
      const total = MiB + 257;

      expect(await verifyGzipFile(save, total)).toEqual({ status: "ok", inflatedBytes: total });
      expect(await verifyGzipFile(save, total - 1)).toEqual({ status: "too_large", inflatedBytes: total });
      expect(await verifyGzipFile(save, 99)).toEqual({ status: "too_large", inflatedBytes: 100 });

      last.writeUInt32LE(0, last.length - 4);
      fs.writeFileSync(save, Buffer.concat([first, last]));
      expect((await verifyGzipFile(save, total)).status).toBe("corrupt");
    });

    it("reports the byte budget as 'too large', and real damage as corrupt", async () => {
      const big = path.join(root, "big.save.gz");
      await writeGzipBomb(big, 8 * MiB);
      const tooLarge = await verifyGzipFile(big, 2 * MiB);
      expect(tooLarge.status).toBe("too_large");

      const dir = path.join(root, "damaged");
      fs.mkdirSync(dir);
      const whole = zlib.gzipSync(Buffer.alloc(64 * 1024, 5));
      fs.writeFileSync(path.join(dir, "AutoSave_2.save.gz"), whole.subarray(0, whole.length - 12));
      fs.writeFileSync(path.join(dir, "AutoSave_3.save.gz"), zlib.gzipSync(Buffer.from("v-rising-world-state")));
      expect((await verifyGzipFile(path.join(dir, "AutoSave_2.save.gz"))).status).toBe("corrupt");

      const result = await adapter.validateSave(dir);
      expect(result.valid).toBe(false);
      expect(result.issues).toEqual(["V Rising save archive 'AutoSave_2.save.gz' has a corrupted gzip stream."]);
    });
  });

  describe("checkModUpdates (#23.5)", () => {
    const base = { sizeBytes: 1, sha256: "0", loader: "bepinex" as const, environment: "both" as const, dependencies: [] };
    const localOnly: ModOrPluginMetadata = { ...base, id: "LocalOnlyPlugin", name: "LocalOnlyPlugin", version: "1.0.0", fileName: "LocalOnlyPlugin.dll", filePath: "/x/LocalOnlyPlugin.dll" };
    const jotunn: ModOrPluginMetadata = { ...base, id: "ValheimModding-Jotunn", name: "Jotunn", version: "2.20.0", fileName: "ValheimModding-Jotunn", filePath: "/x/ValheimModding-Jotunn", authors: ["ValheimModding"] };
    const flaky: ModOrPluginMetadata = { ...base, id: "Author-Flaky", name: "Flaky", version: "1.0.0", fileName: "Author-Flaky", filePath: "/x/Author-Flaky", authors: ["Author"] };

    it("does not claim an update for an unversioned installation", async () => {
      const fetchImpl = vi.fn(async () => Response.json({ version_number: "2.23.1" }));
      const updates = await new BepInExAdapter({ fetchImpl }).checkModUpdates([{ ...jotunn, version: "unspecified" }]);
      expect(updates).toMatchObject([{ status: "unknown", latestVersion: "2.23.1", updateAvailable: false }]);
    });

    it("a plugin Thunderstore does not know is `unknown` and does not abort the batch", async () => {
      const calls: string[] = [];
      const fetchStub = vi.fn(async (input: string | URL | Request) => {
        const url = String(input);
        calls.push(url);
        if (url.includes("/ValheimModding/Jotunn/")) {
          return { ok: true, status: 200, json: async () => ({ latest: { version_number: "2.21.0", download_url: "https://example.invalid/jotunn" } }) };
        }
        if (url.includes("/Author/Flaky/")) {
          return { ok: false, status: 502, json: async () => ({}) };
        }
        return { ok: false, status: 404, json: async () => ({}) };
      }) as unknown as FetchLike;

      const updates = await new BepInExAdapter({ fetchImpl: fetchStub }).checkModUpdates([localOnly, jotunn, flaky]);

      expect(calls).toHaveLength(3);
      expect(updates).toEqual([
        {
          modId: "LocalOnlyPlugin",
          currentVersion: "1.0.0",
          latestVersion: "unknown",
          updateAvailable: false,
          status: "unknown",
          error: expect.stringContaining("update status is unknown"),
        },
        {
          modId: "ValheimModding-Jotunn",
          currentVersion: "2.20.0",
          latestVersion: "2.21.0",
          updateAvailable: true,
          downloadUrl: "https://example.invalid/jotunn",
          status: "ok",
        },
        {
          modId: "Author-Flaky",
          currentVersion: "1.0.0",
          latestVersion: "unknown",
          updateAvailable: false,
          status: "error",
          error: expect.stringContaining("502"),
        },
      ]);
    });
  });
});
