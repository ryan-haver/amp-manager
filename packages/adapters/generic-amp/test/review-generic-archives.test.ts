import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as zlib from "node:zlib";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ConflictResolutionPolicy } from "@amp-manager/types";
import {
  GenericAmpAdapter,
  MAX_GENERIC_ZIP_ENTRY_BYTES,
  MAX_GENERIC_ZIP_METADATA_BYTES,
  createZipArchiveBuffer,
  inspectZipBuffer,
} from "../src/index.js";

const MiB = 1024 * 1024;

interface RawEntry {
  name: string;
  /** Compressed payload exactly as it goes into the archive. */
  payload: Buffer;
  crc: number;
  uncompressedSize: number;
  flags?: number;
}

function deflated(name: string, content: string | Buffer): RawEntry {
  const raw = Buffer.isBuffer(content) ? content : Buffer.from(content, "utf8");
  return { name, payload: zlib.deflateRawSync(raw), crc: zlib.crc32(raw), uncompressedSize: raw.length };
}

/** Deflates `total` zero bytes without ever holding them in memory. */
async function deflatedZeros(name: string, total: number): Promise<RawEntry> {
  const chunk = Buffer.alloc(MiB);
  const deflater = zlib.createDeflateRaw({ level: 9 });
  const out: Buffer[] = [];
  deflater.on("data", (piece: Buffer) => out.push(piece));
  const done = new Promise<void>((resolve, reject) => {
    deflater.on("end", resolve);
    deflater.on("error", reject);
  });
  let crc = 0;
  for (let written = 0; written < total; written += chunk.length) {
    crc = zlib.crc32(chunk, crc);
    if (!deflater.write(chunk)) await new Promise<void>((resolve) => deflater.once("drain", resolve));
  }
  deflater.end();
  await done;
  return { name, payload: Buffer.concat(out), crc, uncompressedSize: total };
}

/**
 * ZIP writer for the shapes real tools produce and the adapter's own builder does not:
 * streaming mode (general-purpose bit 3: zero sizes in the local header, a data descriptor after
 * the payload - what java.util.zip and Go's archive/zip write), an archive comment, prepended data.
 */
function buildZip(
  entries: RawEntry[],
  options: { streaming?: boolean; descriptorSignature?: boolean; comment?: string; prefix?: Buffer } = {}
): Buffer {
  const prefix = options.prefix ?? Buffer.alloc(0);
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const e of entries) {
    const name = Buffer.from(e.name, "utf8");
    const flags = (e.flags ?? 0) | (options.streaming ? 0x0008 : 0);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(flags, 6);
    local.writeUInt16LE(8, 8);
    if (!options.streaming) {
      local.writeUInt32LE(e.crc, 14);
      local.writeUInt32LE(e.payload.length, 18);
      local.writeUInt32LE(e.uncompressedSize, 22);
    }
    local.writeUInt16LE(name.length, 26);
    const parts = [local, name, e.payload];
    if (options.streaming) {
      const withSignature = options.descriptorSignature !== false;
      const descriptor = Buffer.alloc(withSignature ? 16 : 12);
      const at = withSignature ? 4 : 0;
      if (withSignature) descriptor.writeUInt32LE(0x08074b50, 0);
      descriptor.writeUInt32LE(e.crc, at);
      descriptor.writeUInt32LE(e.payload.length, at + 4);
      descriptor.writeUInt32LE(e.uncompressedSize, at + 8);
      parts.push(descriptor);
    }
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(flags, 8);
    central.writeUInt16LE(8, 10);
    central.writeUInt32LE(e.crc, 16);
    central.writeUInt32LE(e.payload.length, 20);
    central.writeUInt32LE(e.uncompressedSize, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, name);
    locals.push(...parts);
    offset += parts.reduce((sum, part) => sum + part.length, 0);
  }
  const directory = Buffer.concat(centrals);
  const comment = Buffer.from(options.comment ?? "", "utf8");
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(directory.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(comment.length, 20);
  return Buffer.concat([prefix, ...locals, directory, eocd, comment]);
}

/** A well-formed, empty ZIP64 archive whose end record declares `entryCount` entries. */
function zip64DeclaringEntries(entryCount: number): Buffer {
  const record = Buffer.alloc(56);
  record.writeUInt32LE(0x06064b50, 0);
  record.writeBigUInt64LE(44n, 4);
  record.writeUInt16LE(45, 12);
  record.writeUInt16LE(45, 14);
  record.writeBigUInt64LE(BigInt(entryCount), 24);
  record.writeBigUInt64LE(BigInt(entryCount), 32);
  const locator = Buffer.alloc(20);
  locator.writeUInt32LE(0x07064b50, 0);
  locator.writeUInt32LE(1, 16);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0xffff, 8);
  eocd.writeUInt16LE(0xffff, 10);
  eocd.writeUInt32LE(0xffffffff, 12);
  eocd.writeUInt32LE(0xffffffff, 16);
  return Buffer.concat([record, locator, eocd]);
}

const POLICIES: ConflictResolutionPolicy[] = ["keep_newest", "keep_oldest", "remove_client_mods", "quarantine_all_conflicting"];

/**
 * Review findings #23.3b and #23.4: the generic adapter read ZIPs by walking local file headers
 * and inflated every entry without a bound. A valid streaming archive was reported as a Critical
 * corrupt archive (and quarantined), a truncated one as valid, and a small archive could inflate
 * to any size in memory.
 */
describe("November review: generic adapter archives and bounded reads", () => {
  let root: string;
  const adapter = new GenericAmpAdapter();
  const factorioInfo = JSON.stringify({ name: "krastorio2", version: "1.3.24", title: "Krastorio 2", author: "x", factorio_version: "1.1", dependencies: ["base >= 1.1"] });

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "amp-generic-review-"));
  });
  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  function modsDirWith(files: Record<string, Buffer>): string {
    const dir = path.join(root, `mods-${Object.keys(files).length}-${Math.random().toString(36).slice(2, 8)}`);
    fs.mkdirSync(dir, { recursive: true });
    for (const [name, content] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), content);
    return dir;
  }

  describe("streaming and otherwise unusual but valid archives (#23.3b)", () => {
    it("reads a streaming mod ZIP, with either data-descriptor form, as a healthy mod", async () => {
      for (const descriptorSignature of [true, false]) {
        const zip = buildZip(
          [deflated("krastorio2_1.3.24/info.json", factorioInfo), deflated("krastorio2_1.3.24/control.lua", "-- lua")],
          { streaming: true, descriptorSignature }
        );
        expect(inspectZipBuffer(zip)).toMatchObject({ valid: true });
        expect(inspectZipBuffer(zip).entries.get("krastorio2_1.3.24/info.json")?.toString()).toBe(factorioInfo);

        const dir = modsDirWith({ "krastorio2_1.3.24.zip": zip });
        const report = await adapter.detectConflicts(dir);
        expect(report.conflicts).toEqual([]);
        expect(report.hasBlockingIssues).toBe(false);
        expect(report.mods.map((m) => `${m.id}@${m.version}`)).toEqual(["krastorio2@1.3.24"]);
        for (const policy of POLICIES) {
          expect((await adapter.resolveConflicts(report, policy, { dryRun: true })).movedFiles).toEqual([]);
        }
      }
    });

    it("validates a streaming save ZIP", async () => {
      const save = path.join(root, "nauvis.zip");
      fs.writeFileSync(save, buildZip([deflated("nauvis/level.dat0", "data"), deflated("nauvis/info.json", "{}")], { streaming: true }));
      expect(await adapter.validateSave(save)).toEqual({ valid: true, issues: [], detectedSaveFormat: "factorio-zip" });
    });

    it("finds the directory behind an archive comment and behind prepended data", () => {
      const withComment = buildZip([deflated("a/info.json", factorioInfo)], { comment: "PK\u0005\u0006 not the real end record ".repeat(40) });
      expect(inspectZipBuffer(withComment).entries.get("a/info.json")?.toString()).toBe(factorioInfo);

      const prefixed = Buffer.concat([Buffer.from("MZ\0\0 self-extractor stub"), createZipArchiveBuffer({ "a.txt": "x" })]);
      expect(inspectZipBuffer(prefixed)).toMatchObject({ valid: true });
      expect(inspectZipBuffer(prefixed).entries.get("a.txt")?.toString()).toBe("x");

      // The adapter's own writer still round-trips, stored and deflated, and an empty archive is valid.
      expect(inspectZipBuffer(createZipArchiveBuffer({ "hello.txt": "world" }, false)).entries.get("hello.txt")?.toString()).toBe("world");
      expect(inspectZipBuffer(createZipArchiveBuffer({}))).toEqual({ valid: true, entries: new Map() });
    });
  });

  describe("damage is still damage", () => {
    it("reports an archive truncated before its central directory as corrupt", async () => {
      const full = createZipArchiveBuffer({ "level.dat": "abc", "info.json": "{}" });
      const directoryStart = full.readUInt32LE(full.length - 22 + 16);
      const truncated = full.subarray(0, directoryStart);

      expect(inspectZipBuffer(truncated)).toMatchObject({ valid: false, reason: "corrupt" });
      expect(inspectZipBuffer(Buffer.from("NOT_A_VALID_ZIP_HEADER"))).toMatchObject({ valid: false, reason: "corrupt" });
      expect(inspectZipBuffer(Buffer.alloc(2))).toMatchObject({ valid: false, reason: "corrupt" });

      const save = path.join(root, "truncated.zip");
      fs.writeFileSync(save, truncated);
      const saveResult = await adapter.validateSave(save);
      expect(saveResult.valid).toBe(false);
      expect(saveResult.issues).toHaveLength(1);
      expect(saveResult.issues[0]).toMatch(/^Factorio save archive "truncated\.zip" is corrupt: /);

      const dir = modsDirWith({ "broken_1.0.0.zip": truncated });
      const report = await adapter.detectConflicts(dir);
      expect(report.conflicts).toHaveLength(1);
      expect(report.conflicts[0]).toMatchObject({
        type: "corrupt_archive",
        severity: "Critical",
        recommendedAction: "quarantine",
        targetFileToQuarantine: path.join(dir, "broken_1.0.0.zip"),
      });
      expect(report.hasBlockingIssues).toBe(true);
    });

    it("detects a damaged entry inside a save whose directory is intact", async () => {
      const zip = buildZip([deflated("nauvis/level.dat0", Buffer.alloc(4096, 7)), deflated("nauvis/info.json", "{}")]);
      // Flip a byte of the first entry's stored CRC in both headers: the data no longer matches.
      const damaged = Buffer.from(zip);
      damaged[14] ^= 0xff;
      const centralCrc = damaged.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02])) + 16;
      damaged[centralCrc] ^= 0xff;
      const save = path.join(root, "bitrot.zip");
      fs.writeFileSync(save, damaged);

      const result = await adapter.validateSave(save);
      expect(result.valid).toBe(false);
      expect(result.issues[0]).toMatch(/is corrupt: .*CRC-32 mismatch.*level\.dat0/);
    });
  });

  describe("over budget or unsupported is 'not inspected', never corrupt (#23.3b / #23.4)", () => {
    it("reports a mod ZIP whose metadata cannot be read as Low not_inspected and never quarantines it", async () => {
      const hugeInfo = JSON.stringify({ name: "bigmeta", version: "1.0.0", padding: "x".repeat(MAX_GENERIC_ZIP_METADATA_BYTES + 1024) });
      const encrypted: RawEntry = { ...deflated("locked_1.0.0/info.json", factorioInfo), flags: 0x0001 };
      const dir = modsDirWith({
        "bigmeta_1.0.0.zip": buildZip([deflated("bigmeta_1.0.0/info.json", hugeInfo)]),
        "locked_1.0.0.zip": buildZip([encrypted]),
        "manyentries_1.0.0.zip": zip64DeclaringEntries(5_000_000),
      });

      const report = await adapter.detectConflicts(dir);
      expect(report.conflicts.map((c) => `${c.severity} ${c.type} ${path.basename(c.files[0])}`).sort()).toEqual([
        "Low not_inspected bigmeta_1.0.0.zip",
        "Low not_inspected locked_1.0.0.zip",
        "Low not_inspected manyentries_1.0.0.zip",
      ]);
      for (const conflict of report.conflicts) {
        expect(conflict.recommendedAction).toBe("none");
        expect(conflict.targetFileToQuarantine).toBeUndefined();
        expect(conflict.description).toMatch(/was not inspected/);
      }
      expect(report.hasBlockingIssues).toBe(false);

      for (const policy of POLICIES) {
        const result = await adapter.resolveConflicts(report, policy, { dryRun: false });
        expect(result.movedFiles).toEqual([]);
        expect(result.resolvedConflicts).toBe(0);
        expect(result.remainingConflicts).toHaveLength(3);
      }
      expect(fs.readdirSync(dir).sort()).toEqual(["bigmeta_1.0.0.zip", "locked_1.0.0.zip", "manyentries_1.0.0.zip"]);
    });

    it("says a save over the reader's budget could not be verified, not that it is corrupt", async () => {
      const save = path.join(root, "enormous.zip");
      fs.writeFileSync(save, zip64DeclaringEntries(5_000_000));
      const result = await adapter.validateSave(save);
      expect(result.detectedSaveFormat).toBe("factorio-zip");
      expect(result.issues).toHaveLength(1);
      expect(result.issues[0]).toMatch(/could not be verified \(too large to verify\)/);
      expect(result.issues[0]).toMatch(/not known to be corrupt/);
      expect(result.issues[0]).not.toMatch(/is corrupt/);
      expect(inspectZipBuffer(zip64DeclaringEntries(5_000_000))).toMatchObject({ valid: false, reason: "over_budget" });
    });

    it("names an oversized entry instead of inflating it", () => {
      const big = Buffer.alloc(MAX_GENERIC_ZIP_ENTRY_BYTES + 1);
      const inspected = inspectZipBuffer(buildZip([deflated("assets/music.ogg", big), deflated("info.json", factorioInfo)]));
      expect(inspected.valid).toBe(true);
      expect(inspected.skippedEntries).toEqual(["assets/music.ogg"]);
      expect([...inspected.entries.keys()]).toEqual(["info.json"]);
    });
  });

  describe("decompression bombs (#23.4)", () => {
    it("handles a ~260 KB ZIP that inflates to 256 MiB in validateSave and detectConflicts without inflating it", async () => {
      const bomb = buildZip([await deflatedZeros("nauvis/level.dat0", 256 * MiB), deflated("nauvis/info.json", factorioInfo)], { streaming: true });
      expect(bomb.length).toBeLessThan(MiB);
      const save = path.join(root, "bomb.zip");
      fs.writeFileSync(save, bomb);
      const dir = modsDirWith({ "krastorio2_1.3.24.zip": bomb });

      const before = process.memoryUsage().arrayBuffers;
      const saveResult = await adapter.validateSave(save);
      const report = await adapter.detectConflicts(dir);
      const grown = process.memoryUsage().arrayBuffers - before;

      // A large entry is legitimate: the save is listed and accepted, the mod is read normally.
      expect(saveResult).toEqual({ valid: true, issues: [], detectedSaveFormat: "factorio-zip" });
      expect(report.conflicts).toEqual([]);
      expect(report.mods.map((m) => m.id)).toEqual(["krastorio2"]);
      // Nothing of the 256 MiB was ever allocated (the old reader inflated all of it, twice).
      expect(grown).toBeLessThan(32 * MiB);
    });
  });

  describe("bounded reads of plain files (#23.4)", () => {
    it("checks only the two ends of a large Space Engineers checkpoint", async () => {
      const dir = path.join(root, "se-save");
      fs.mkdirSync(dir);
      const body = "<Value>1</Value>\n".repeat(200_000); // ~3.4 MiB
      fs.writeFileSync(path.join(dir, "Sandbox.sbc"), `﻿<?xml version="1.0"?>\n<MyObjectBuilder_Checkpoint>\n${body}</MyObjectBuilder_Checkpoint>\n\n`);
      fs.writeFileSync(path.join(dir, "SANDBOX_0_0_0_.sbs"), "<MyObjectBuilder_Sector></MyObjectBuilder_Sector>");
      expect((await adapter.validateSave(dir)).issues.filter((issue) => /Sandbox\.sbc/.test(issue))).toEqual([]);

      fs.writeFileSync(path.join(dir, "Sandbox.sbc"), `<MyObjectBuilder_Checkpoint>\n${body}</MyObjectBuilder_Chec`);
      expect((await adapter.validateSave(dir)).issues).toContain("Space Engineers Sandbox.sbc is not valid XML (corrupt checkpoint)");
    });

    it("hashes a file larger than one read chunk correctly", async () => {
      const crypto = await import("node:crypto");
      const content = Buffer.alloc(3 * MiB + 17);
      for (let i = 0; i < content.length; i += 4099) content[i] = i % 251;
      const dir = modsDirWith({ "bigplugin.dll": content });
      const report = await adapter.detectConflicts(dir);
      expect(report.mods).toHaveLength(1);
      expect(report.mods[0].sha256).toBe(crypto.createHash("sha256").update(content).digest("hex"));
    });
  });

  describe("instance matching (#23.1)", () => {
    it("accepts every instance as the fallback, without the old tautology", () => {
      expect(adapter.matchesInstance({})).toBe(true);
      expect(adapter.matchesInstance({ module: "GenericModule", templateName: "CustomUnlistedIndieGameServer" })).toBe(true);
      expect(adapter.matchesInstance([] as unknown as Record<string, never>)).toBe(false);
      expect(adapter.matchesInstance(null as unknown as Record<string, never>)).toBe(false);
    });

    it("treats Torch as Space Engineers only as a word of its own, and leaves Core Keeper to BepInEx", () => {
      expect(adapter.detectSpecializedGame({ moduleDisplayName: "Space Engineers (Torch)" })).toBe("space-engineers");
      expect(adapter.detectSpecializedGame({ friendlyName: "Torch SE cluster" })).toBe("space-engineers");
      expect(adapter.detectSpecializedGame({ moduleDisplayName: "Torchlight Server" })).toBe("generic");
      expect(adapter.detectSpecializedGame({ friendlyName: "Blowtorch Rust" })).toBe("generic");
      expect(adapter.detectSpecializedGame({ moduleDisplayName: "Core Keeper", applicationName: "Core Keeper" })).toBe("generic");
    });
  });
});
