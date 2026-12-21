import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as zlib from "node:zlib";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ModOrPluginMetadata } from "@amp-manager/types";
import { MAX_LEVEL_DAT_BYTES, MinecraftAdapter, ModrinthClient, ModrinthProjectNotFoundError } from "../src/index.js";
import { MiB, gzippedZeros } from "./review-helpers.js";

describe("November review: MinecraftAdapter instance matching, save validation and update checks", () => {
  let tempDir: string;
  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "amp-mc-surface-"));
  });
  afterEach(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  describe("matchesInstance (#23.1)", () => {
    const adapter = new MinecraftAdapter();

    it("does not match names that merely contain a Minecraft server-software word", () => {
      for (const friendlyName of [
        "Ironforge Valheim",
        "CurseForge ARK",
        "Forged Alliance TF2",
        "Paperclip ARK cluster",
        "Fabricators Factorio",
        "Quilted Rust",
        "Spongebob RP",
        "Bedrocks of Enshrouded",
      ]) {
        expect(adapter.matchesInstance({ module: "GenericModule", friendlyName }), friendlyName).toBe(false);
      }
      expect(adapter.matchesInstance({ module: "GenericModule", moduleDisplayName: "Sons Of The Forest" })).toBe(false);
    });

    it("still matches real Minecraft modules, templates and stand-alone software names", () => {
      expect(adapter.matchesInstance({ module: "Minecraft" })).toBe(true);
      expect(adapter.matchesInstance({ module: "Bedrock" })).toBe(true);
      for (const hint of [
        { friendlyName: "AllTheMods9 Forge Server" },
        { friendlyName: "ATM9 NeoForge Server" },
        { templateName: "PaperMC 1.21" },
        { friendlyName: "Paper 1.21.1" },
        { instanceName: "MinecraftServer01" },
        { moduleDisplayName: "Minecraft Bedrock Edition" },
        { applicationName: "Velocity" },
        { friendlyName: "ATM9_Forge" },
        { friendlyName: "fabric-1.20.1" },
        { templateName: "Spigot / CraftBukkit" },
      ]) {
        expect(adapter.matchesInstance({ module: "GenericModule", ...hint }), JSON.stringify(hint)).toBe(true);
      }
    });
  });

  describe("validateSave (#23.4)", () => {
    const adapter = new MinecraftAdapter();

    function world(levelDat: Buffer): string {
      const dir = fs.mkdtempSync(path.join(tempDir, "world-"));
      fs.mkdirSync(path.join(dir, "region"));
      fs.writeFileSync(path.join(dir, "level.dat"), levelDat);
      return dir;
    }

    it("bounds level.dat inflation and reports 'too large to verify' distinctly from corruption", async () => {
      const bomb = await gzippedZeros(256 * MiB);
      expect(bomb.length).toBeLessThan(MiB);

      const before = process.memoryUsage().arrayBuffers;
      const result = await adapter.validateSave(world(bomb));
      const grown = process.memoryUsage().arrayBuffers - before;

      expect(result.valid).toBe(false);
      expect(result.issues).toHaveLength(1);
      expect(result.issues[0]).toMatch(/too large to verify/);
      expect(result.issues[0]).toMatch(/not known to be corrupt/);
      expect(result.issues[0]).not.toMatch(/corrupt GZIP stream/);
      // Never the 256 MiB the stream would inflate to.
      expect(grown).toBeLessThan(MAX_LEVEL_DAT_BYTES + 16 * MiB);
    });

    it("still reports a damaged gzip stream as corrupt and accepts a healthy level.dat", async () => {
      const healthy = zlib.gzipSync(Buffer.from([0x0a, 0x00, 0x00, 0x00]));
      expect(await adapter.validateSave(world(healthy))).toMatchObject({ valid: true, issues: [] });

      const whole = zlib.gzipSync(Buffer.alloc(4096, 3));
      const damaged = whole.subarray(0, whole.length - 10);
      const result = await adapter.validateSave(world(damaged));
      expect(result.valid).toBe(false);
      expect(result.issues[0]).toMatch(/corrupt GZIP stream/);
      expect(result.issues[0]).not.toMatch(/too large/);
    });
  });

  describe("checkModUpdates (#23.5)", () => {
    const base = { sizeBytes: 1, sha256: "x", environment: "both" as const, dependencies: [] };
    const privateMod: ModOrPluginMetadata = {
      ...base,
      id: "private_pack_tweaks",
      name: "Private tweaks",
      version: "1.0.0",
      fileName: "private.jar",
      filePath: "/m/private.jar",
      sha512: "aa",
      loader: "forge",
    };
    const lithium: ModOrPluginMetadata = {
      ...base,
      id: "lithium",
      name: "Lithium",
      version: "0.12.0",
      fileName: "lithium.jar",
      filePath: "/m/lithium.jar",
      sha512: "bb",
      loader: "fabric",
    };
    const flaky: ModOrPluginMetadata = { ...lithium, id: "flaky", sha512: "cc", fileName: "flaky.jar" };

    const fetchStub = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes("/project/lithium/version")) {
        return new Response(
          JSON.stringify([{ version_number: "0.12.1", files: [{ url: "https://example.invalid/l.jar", primary: true }] }]),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      if (url.includes("/cc/") || url.includes("/project/flaky/")) {
        return new Response("upstream exploded", { status: 503 });
      }
      return new Response("Not Found", { status: 404 });
    }) as unknown as typeof fetch;

    it("returns every mod's own outcome: a private mod is `unknown`, the rest of the batch survives", async () => {
      const adapter = new MinecraftAdapter({ fetchImpl: fetchStub });
      for (const batch of [
        [privateMod, lithium, flaky],
        [flaky, lithium, privateMod],
      ]) {
        const updates = await adapter.checkModUpdates(batch, "1.20.1");
        expect(updates).toHaveLength(3);
        const byId = new Map(updates.map((u) => [u.modId, u]));

        expect(byId.get("lithium")).toEqual({
          modId: "lithium",
          currentVersion: "0.12.0",
          latestVersion: "0.12.1",
          updateAvailable: true,
          downloadUrl: "https://example.invalid/l.jar",
          status: "ok",
        });
        expect(byId.get("private_pack_tweaks")).toEqual({
          modId: "private_pack_tweaks",
          currentVersion: "1.0.0",
          latestVersion: "unknown",
          updateAvailable: false,
          status: "unknown",
          error: expect.stringContaining("update status is unknown"),
        });
        expect(byId.get("flaky")).toMatchObject({
          latestVersion: "unknown",
          updateAvailable: false,
          status: "error",
          error: expect.stringContaining("503"),
        });
      }
    });

    it("keeps the single-mod lookup strict so an unknown mod is never mistaken for 'no update'", async () => {
      const client = new ModrinthClient({ fetchImpl: fetchStub });
      await expect(client.checkModUpdate(privateMod)).rejects.toBeInstanceOf(ModrinthProjectNotFoundError);
    });
  });
});
