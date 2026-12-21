import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ZipReadError,
  isZipReadError,
  listZipEntryNames,
  openZipArchive,
  tryOpenZipArchive,
} from "../src/zip-reader.js";

const MiB = 1024 * 1024;

interface RawEntry {
  name: string;
  /** Compressed (or stored) payload exactly as it goes into the archive. */
  payload: Buffer;
  method: number;
  crc: number;
  uncompressedSize: number;
  flags?: number;
}

interface BuildOptions {
  /** Write local headers in streaming mode: bit 3 set, zero sizes, trailing data descriptor. */
  streaming?: boolean;
  /** Omit the optional data-descriptor signature (both forms are legal). */
  descriptorSignature?: boolean;
  comment?: string;
  prefix?: Buffer;
  /** "end": sentinels in the EOCD + ZIP64 end records. "entries": per-entry sentinels + 0x0001 extra as well. */
  zip64?: "end" | "entries";
}

function entry(name: string, content: string | Buffer, deflate = true): RawEntry {
  const raw = Buffer.isBuffer(content) ? content : Buffer.from(content, "utf8");
  return {
    name,
    payload: deflate ? zlib.deflateRawSync(raw) : raw,
    method: deflate ? 8 : 0,
    crc: zlib.crc32(raw),
    uncompressedSize: raw.length,
  };
}

function buildZip(entries: RawEntry[], options: BuildOptions = {}): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const e of entries) {
    const name = Buffer.from(e.name, "utf8");
    const flags = (e.flags ?? 0) | 0x0800 | (options.streaming ? 0x0008 : 0);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(flags, 6);
    local.writeUInt16LE(e.method, 8);
    if (!options.streaming) {
      local.writeUInt32LE(e.crc, 14);
      local.writeUInt32LE(e.payload.length, 18);
      local.writeUInt32LE(e.uncompressedSize, 22);
    }
    local.writeUInt16LE(name.length, 26);
    const parts = [local, name, e.payload];
    if (options.streaming) {
      const withSig = options.descriptorSignature !== false;
      const descriptor = Buffer.alloc(withSig ? 16 : 12);
      let at = 0;
      if (withSig) {
        descriptor.writeUInt32LE(0x08074b50, 0);
        at = 4;
      }
      descriptor.writeUInt32LE(e.crc, at);
      descriptor.writeUInt32LE(e.payload.length, at + 4);
      descriptor.writeUInt32LE(e.uncompressedSize, at + 8);
      parts.push(descriptor);
    }

    const zip64Entry = options.zip64 === "entries";
    const extra = zip64Entry ? Buffer.alloc(28) : Buffer.alloc(0);
    if (zip64Entry) {
      extra.writeUInt16LE(0x0001, 0);
      extra.writeUInt16LE(24, 2);
      extra.writeBigUInt64LE(BigInt(e.uncompressedSize), 4);
      extra.writeBigUInt64LE(BigInt(e.payload.length), 12);
      extra.writeBigUInt64LE(BigInt(offset), 20);
    }
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(45, 4);
    central.writeUInt16LE(zip64Entry ? 45 : 20, 6);
    central.writeUInt16LE(flags, 8);
    central.writeUInt16LE(e.method, 10);
    central.writeUInt32LE(e.crc, 16);
    central.writeUInt32LE(zip64Entry ? 0xffffffff : e.payload.length, 20);
    central.writeUInt32LE(zip64Entry ? 0xffffffff : e.uncompressedSize, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt16LE(extra.length, 30);
    central.writeUInt32LE(zip64Entry ? 0xffffffff : offset, 42);
    centrals.push(central, name, extra);

    locals.push(...parts);
    offset += parts.reduce((sum, part) => sum + part.length, 0);
  }

  const directory = Buffer.concat(centrals);
  const tail: Buffer[] = [];
  if (options.zip64) {
    const record = Buffer.alloc(56);
    record.writeUInt32LE(0x06064b50, 0);
    record.writeBigUInt64LE(44n, 4);
    record.writeUInt16LE(45, 12);
    record.writeUInt16LE(45, 14);
    record.writeBigUInt64LE(BigInt(entries.length), 24);
    record.writeBigUInt64LE(BigInt(entries.length), 32);
    record.writeBigUInt64LE(BigInt(directory.length), 40);
    record.writeBigUInt64LE(BigInt(offset), 48);
    const locator = Buffer.alloc(20);
    locator.writeUInt32LE(0x07064b50, 0);
    locator.writeBigUInt64LE(BigInt(offset + directory.length), 8);
    locator.writeUInt32LE(1, 16);
    tail.push(record, locator);
  }
  const comment = Buffer.from(options.comment ?? "", "utf8");
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(options.zip64 ? 0xffff : entries.length, 8);
  eocd.writeUInt16LE(options.zip64 ? 0xffff : entries.length, 10);
  eocd.writeUInt32LE(options.zip64 ? 0xffffffff : directory.length, 12);
  eocd.writeUInt32LE(options.zip64 ? 0xffffffff : offset, 16);
  eocd.writeUInt16LE(comment.length, 20);
  tail.push(eocd, comment);

  return Buffer.concat([options.prefix ?? Buffer.alloc(0), ...locals, directory, ...tail]);
}

/** Deflates `total` zero bytes without ever holding them in memory. */
async function deflatedZeros(total: number): Promise<{ payload: Buffer; crc: number }> {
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
  return { payload: Buffer.concat(out), crc };
}

function failure(run: () => unknown): ZipReadError {
  try {
    run();
  } catch (error) {
    if (isZipReadError(error)) return error;
    throw error;
  }
  throw new Error("expected a ZipReadError");
}

describe("November review: shared central-directory ZIP reader", () => {
  let root: string;
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "amp-review-zip-"));
  });
  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  const info = JSON.stringify({ name: "krastorio2", version: "1.3.24" });

  it("reads a streaming (general-purpose bit 3 / data descriptor) archive as valid", () => {
    for (const descriptorSignature of [true, false]) {
      const zip = buildZip(
        [entry("krastorio2_1.3.24/info.json", info), entry("krastorio2_1.3.24/control.lua", "-- lua")],
        { streaming: true, descriptorSignature }
      );
      // The local header really carries no sizes: a local-header walk cannot read this archive.
      expect(zip.readUInt16LE(6) & 0x0008).toBe(0x0008);
      expect(zip.readUInt32LE(18)).toBe(0);

      const archive = openZipArchive(zip);
      expect(archive.fileNames()).toEqual(["krastorio2_1.3.24/info.json", "krastorio2_1.3.24/control.lua"]);
      expect(archive.readEntry("krastorio2_1.3.24/info.json").toString("utf8")).toBe(info);
      expect(archive.find("krastorio2_1.3.24/info.json")?.uncompressedSize).toBe(Buffer.byteLength(info));
      archive.close();
    }
  });

  it("finds the end record behind an archive comment, and skips data prepended to the archive", () => {
    const commented = buildZip([entry("a.txt", "alpha")], { comment: `PK\u0005\u0006${"x".repeat(40)} a comment that itself contains an end-record signature` });
    expect(listZipEntryNames(commented)).toEqual(["a.txt"]);

    const prefixed = buildZip([entry("a.txt", "alpha"), entry("b.txt", "beta", false)], { prefix: Buffer.from("MZ self-extractor stub") });
    const archive = openZipArchive(prefixed);
    expect(archive.readEntry("a.txt").toString()).toBe("alpha");
    expect(archive.readEntry("b.txt").toString()).toBe("beta");
    archive.close();
  });

  it("reads ZIP64 end records and per-entry ZIP64 extra fields", () => {
    for (const zip64 of ["end", "entries"] as const) {
      const archive = openZipArchive(buildZip([entry("fabric.mod.json", '{"id":"z64"}'), entry("data.bin", "payload", false)], { zip64 }));
      expect(archive.isZip64).toBe(true);
      expect(archive.fileNames()).toEqual(["fabric.mod.json", "data.bin"]);
      expect(archive.readEntry("fabric.mod.json").toString()).toBe('{"id":"z64"}');
      expect(archive.readEntry("data.bin").toString()).toBe("payload");
      archive.close();
    }
  });

  it("reads from a file path with positioned reads, and treats an empty archive as valid", () => {
    const file = path.join(root, "mod.zip");
    fs.writeFileSync(file, buildZip([entry("dir/", "", false), entry("dir/info.json", info)], { streaming: true }));
    const archive = openZipArchive(file);
    expect(archive.entries.map((e) => [e.name, e.isDirectory])).toEqual([["dir/", true], ["dir/info.json", false]]);
    expect(archive.fileNames()).toEqual(["dir/info.json"]);
    expect(archive.readEntry("dir/info.json").toString()).toBe(info);
    archive.close();
    archive.close();
    fs.rmSync(file); // the descriptor was released

    expect(listZipEntryNames(buildZip([]))).toEqual([]);
  });

  it("honors ordinary sizes alongside ZIP64 end records and locates a directory before a gap", () => {
    const item = entry("a", "hi", false);
    const zip = buildZip([item]);
    const zip64 = buildZip([item], { zip64: "end" });
    zip.copy(zip64, zip64.length - 22, zip.length - 22);
    expect(openZipArchive(zip64).readEntry("a").toString()).toBe("hi");
    const gap = Buffer.concat([zip.subarray(0, -22), Buffer.alloc(12), zip.subarray(-22)]);
    expect(openZipArchive(gap).readEntry("a").toString()).toBe("hi");
  });

  it("classifies incomplete and multi-volume ZIP64 end records", () => {
    const zip = buildZip([entry("a", "hi")], { zip64: "end" });
    const locator = zip.length - 22 - 20;
    const record = locator - 56;
    const check = (modify: (copy: Buffer) => void, reason: "unsupported" | "corrupt", error: RegExp) => {
      const copy = Buffer.from(zip);
      modify(copy);
      expect(tryOpenZipArchive(copy)).toMatchObject({ ok: false, reason, error: expect.stringMatching(error) });
    };
    check(copy => copy.writeUInt32LE(2, locator + 16), "unsupported", /Multi-disk/);
    check(copy => copy.writeBigUInt64LE(2n ** 55n, locator + 8), "unsupported", /supported range/);
    check(copy => copy.writeBigUInt64LE(BigInt(zip.length), locator + 8), "corrupt", /out of bounds/);
    check(copy => copy.writeUInt32LE(0, record), "corrupt", /signature/);
    check(copy => copy.writeUInt32LE(1, record + 20), "unsupported", /Multi-disk/);
    check(copy => copy.writeBigUInt64LE(0n, record + 24), "unsupported", /Multi-disk/);
  });

  it("reads only the declared ZIP64 fields, including the starting disk after an unrelated field", () => {
    const zip = buildZip([entry("a", "hi", false)], { zip64: "entries" });
    const directory = zip.length - 22 - 20 - 56 - 46 - 1 - 28;
    const extra = directory + 47;
    // Only the disk number needs extending. The first field belongs to another application.
    zip.writeUInt32LE(2, directory + 20);
    zip.writeUInt32LE(2, directory + 24);
    zip.writeUInt32LE(0, directory + 42);
    zip.writeUInt16LE(0xffff, directory + 34);
    zip.writeUInt16LE(0x5455, extra);
    zip.writeUInt16LE(16, extra + 2);
    zip.writeUInt16LE(1, extra + 20);
    zip.writeUInt16LE(4, extra + 22);
    zip.writeUInt32LE(0, extra + 24);
    expect(openZipArchive(zip).readEntry("a").toString()).toBe("hi");
    zip.writeUInt32LE(1, extra + 24);
    expect(tryOpenZipArchive(zip)).toMatchObject({ reason: "unsupported" });
    zip.writeUInt16LE(0, extra + 22);
    expect(tryOpenZipArchive(zip)).toMatchObject({ reason: "corrupt", error: expect.stringMatching(/starting disk/) });
    zip.writeUInt32LE(0xffffffff, directory + 24);
    expect(tryOpenZipArchive(zip)).toMatchObject({ reason: "corrupt", error: expect.stringMatching(/uncompressed size/) });
    zip.writeUInt16LE(5, extra + 22);
    expect(tryOpenZipArchive(zip)).toMatchObject({ reason: "corrupt", error: expect.stringMatching(/no ZIP64/) });
  });

  it("rejects truncated directories, invalid lengths and nonlocal entries before reading content", () => {
    const zip = buildZip([entry("a", "hi")]);
    const end = zip.length - 22;
    const directory = zip.readUInt32LE(end + 16);
    const check = (modify: (copy: Buffer) => void, error: RegExp) => {
      const copy = Buffer.from(zip);
      modify(copy);
      expect(tryOpenZipArchive(copy)).toMatchObject({ ok: false, error: expect.stringMatching(error) });
    };
    check(copy => { copy.writeUInt16LE(2, end + 8); copy.writeUInt16LE(2, end + 10); }, /before all declared/);
    check(copy => copy.writeUInt32LE(0, directory), /Bad central/);
    check(copy => copy.writeUInt16LE(2, directory + 32), /past the end/);
    check(copy => copy.writeUInt16LE(1, directory + 34), /Multi-disk/);
    check(copy => copy.writeUInt32LE(zip.length, end + 12), /exceeds the space/);
    check(copy => copy.writeUInt32LE(directory, directory + 42), /Local header/);
    check(copy => copy.writeUInt32LE(0xffffffff, directory + 20), /no ZIP64/);
  });

  it("checks stored and deflated data lengths independently and refuses to read directory bytes", () => {
    const stored = entry("a", "hi", false);
    const zip = buildZip([stored]);
    const archive = openZipArchive(zip);
    expect(() => archive.readEntry("missing")).toThrow("No entry named");
    const first = archive.find("a")!;
    expect(failure(() => archive.readEntry({ ...first, compressedSize: 2048 }, { maxOutputLength: 5 })).reason).toBe("over_budget");
    expect(() => archive.readEntry({ ...first, localHeaderOffset: -1 })).toThrow("outside");
    expect(() => archive.readEntry({ ...first, localHeaderOffset: 1 })).toThrow("Bad local");
    expect(() => archive.readEntry({ ...first, compressedSize: 3 })).toThrow("past the end");
    expect(() => archive.readEntry({ ...first, compressedSize: 1 })).toThrow("mismatched sizes");
    const deflated = entry("small", "compressed text");
    const compressed = openZipArchive(buildZip([deflated]));
    expect(() => compressed.readEntry({ ...compressed.entries[0], uncompressedSize: 100 })).toThrow("inflated to");
    const incomplete = openZipArchive(buildZip([{ ...deflated, payload: deflated.payload.subarray(0, 1) }]));
    expect(() => incomplete.readEntry("small")).toThrow("Failed to inflate");
    const inflate = vi.spyOn(zlib, "inflateRawSync").mockImplementationOnce(() => { throw "decompression error"; });
    try {
      expect(() => compressed.readEntry("small")).toThrow("decompression error");
    } finally { inflate.mockRestore(); }
  });

  it("closes file descriptors on early failures and distinguishes filesystem errors from archive errors", () => {
    const file = path.join(root, "directory.zip");
    fs.writeFileSync(file, buildZip([entry("a", "hi")]));
    const stat = vi.spyOn(fs, "fstatSync").mockReturnValueOnce(fs.statSync(root));
    try {
      expect(tryOpenZipArchive(file)).toMatchObject({ reason: "unsupported", error: expect.stringMatching(/regular file/) });
    } finally { stat.mockRestore(); }
    const read = vi.spyOn(fs, "readSync");
    try {
      read.mockImplementationOnce(() => { throw new RangeError("directory field"); });
      expect(tryOpenZipArchive(file)).toMatchObject({ reason: "corrupt", error: expect.stringMatching(/Malformed ZIP/) });
      const io = new Error("read interrupted");
      read.mockImplementationOnce(() => { throw io; });
      expect(() => tryOpenZipArchive(file)).toThrow(io);
      read.mockReturnValueOnce(0);
      expect(tryOpenZipArchive(file)).toMatchObject({ reason: "corrupt", error: expect.stringMatching(/truncated/) });
    } finally { read.mockRestore(); }
    const archive = openZipArchive(file);
    expect(() => archive.readEntry({ ...archive.entries[0], localHeaderOffset: -1 })).toThrow("outside");
    archive.close();
    archive.close();
    expect(() => archive.readEntry("a")).toThrow("closed");
    fs.rmSync(file);
  });

  it("reports truncation and damage as corrupt", () => {
    const zip = buildZip([entry("level.dat", "abc"), entry("info.json", info)]);
    const directoryStart = zip.readUInt32LE(zip.length - 22 + 16);

    // Cut off before the central directory: a local-header walk would call this valid.
    expect(failure(() => openZipArchive(zip.subarray(0, directoryStart))).reason).toBe("corrupt");
    // Cut off inside the central directory, keeping a syntactically valid end record.
    const holed = Buffer.concat([zip.subarray(0, directoryStart + 10), zip.subarray(zip.length - 22)]);
    expect(failure(() => openZipArchive(holed)).reason).toBe("corrupt");
    expect(failure(() => openZipArchive(Buffer.from("NOT_A_ZIP_ARCHIVE_AT_ALL_REALLY"))).reason).toBe("corrupt");
    expect(failure(() => openZipArchive(Buffer.alloc(4))).reason).toBe("corrupt");

    // Flipped payload byte: the directory parses, the entry fails its CRC.
    const damaged = Buffer.from(buildZip([entry("level.dat", "abcdefgh", false)]));
    damaged[30 + "level.dat".length] ^= 0xff;
    const archive = openZipArchive(damaged);
    expect(failure(() => archive.readEntry("level.dat")).reason).toBe("corrupt");
    expect(archive.readEntry("level.dat", { verifyCrc: false }).length).toBe(8);
    archive.close();

    // ZIP64 sentinels without the ZIP64 records.
    const sentinel = Buffer.from(zip);
    sentinel.writeUInt32LE(0xffffffff, sentinel.length - 22 + 16);
    expect(failure(() => openZipArchive(sentinel)).reason).toBe("corrupt");
  });

  it("distinguishes unsupported features from corruption", () => {
    const encrypted = openZipArchive(buildZip([{ ...entry("secret.txt", "x"), flags: 0x0001 }]));
    expect(failure(() => encrypted.readEntry("secret.txt")).reason).toBe("unsupported");
    encrypted.close();

    const zstd = openZipArchive(buildZip([{ ...entry("a.bin", "x", false), method: 93 }, entry("info.json", info)]));
    expect(failure(() => zstd.readEntry("a.bin")).reason).toBe("unsupported");
    // An exotic codec on one entry does not stop the entries the caller actually needs.
    expect(zstd.readEntry("info.json").toString()).toBe(info);
    zstd.close();

    const multiDisk = Buffer.from(buildZip([entry("a.txt", "x")]));
    multiDisk.writeUInt16LE(1, multiDisk.length - 22 + 4);
    expect(failure(() => openZipArchive(multiDisk)).reason).toBe("unsupported");
  });

  it("reports budget overruns as over_budget, never corrupt, and exposes the reason without throwing", () => {
    const many = buildZip(Array.from({ length: 12 }, (_, i) => entry(`f${i}.txt`, "x", false)));
    const overEntries = tryOpenZipArchive(many, { maxEntries: 10 });
    expect(overEntries).toMatchObject({ ok: false, reason: "over_budget" });
    const overDirectory = tryOpenZipArchive(many, { maxCentralDirectoryBytes: 64 });
    expect(overDirectory).toMatchObject({ ok: false, reason: "over_budget" });

    const opened = tryOpenZipArchive(many);
    expect(opened.ok).toBe(true);
    if (opened.ok) opened.archive.close();

    const big = openZipArchive(buildZip([entry("big.bin", Buffer.alloc(4096, 7)), entry("info.json", info)]));
    expect(failure(() => big.readEntry("big.bin", { maxOutputLength: 1024 })).reason).toBe("over_budget");
    expect(big.readEntry("big.bin", { maxOutputLength: 4096 }).length).toBe(4096);
    expect(big.readEntry("info.json", { maxOutputLength: 1024 }).toString()).toBe(info);
    big.close();
    expect(tryOpenZipArchive(Buffer.from("garbage that is long enough to scan"))).toMatchObject({ ok: false, reason: "corrupt" });
  });

  it("lists and refuses a 256 MiB-inflating entry without allocating it", async () => {
    const { payload, crc } = await deflatedZeros(256 * MiB);
    expect(payload.length).toBeLessThan(MiB);
    const honest: RawEntry = { name: "level.dat", payload, method: 8, crc, uncompressedSize: 256 * MiB };
    // A directory that lies about the inflated size must not be able to raise the allocation bound.
    const lying: RawEntry = { ...honest, name: "lying.dat", uncompressedSize: 64 };
    const file = path.join(root, "bomb.zip");
    fs.writeFileSync(file, buildZip([honest, lying, entry("info.json", info)], { streaming: true }));

    const before = process.memoryUsage().arrayBuffers;
    const archive = openZipArchive(file);
    expect(archive.fileNames()).toEqual(["level.dat", "lying.dat", "info.json"]);
    expect(failure(() => archive.readEntry("level.dat")).reason).toBe("over_budget");
    expect(failure(() => archive.readEntry("lying.dat")).reason).toBe("corrupt");
    expect(archive.readEntry("info.json").toString()).toBe(info);
    archive.close();
    expect(process.memoryUsage().arrayBuffers - before).toBeLessThan(16 * MiB);
  });
});
