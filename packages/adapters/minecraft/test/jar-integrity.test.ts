import { describe, expect, it, vi } from "vitest";
import {
  CorruptJarError, inspectJarBuffer, JarNotInspectedError, openJarArchive, readZipEntries,
  MAX_JAR_ENTRIES, MAX_JAR_TOTAL_INFLATED_BYTES,
} from "../src/jar-inspector.js";
import { buildRawZip, MiB, rawEntry } from "./review-helpers.js";

const descriptor = "fabric.mod.json";
const metadata = '{"id":"example","version":"1.0"}';

describe("lazy JAR integrity checks", () => {
  it.each([true, false])("checks the CRC of requested metadata (deflate=%s)", (deflate) => {
    const entry = rawEntry(descriptor, metadata, deflate);
    const bytes = buildRawZip([{ ...entry, crc: (entry.crc + 1) >>> 0 }]);
    expect(() => inspectJarBuffer(bytes, "bad-checksum.jar")).toThrow(CorruptJarError);
    expect(() => inspectJarBuffer(bytes)).toThrow(/CRC-32/);
  });

  it("checks the actual inflated length even when the CRC matches", () => {
    const entry = rawEntry(descriptor, metadata);
    const bytes = buildRawZip([{ ...entry, uncompressedSize: entry.uncompressedSize + 1 }]);
    expect(() => inspectJarBuffer(bytes)).toThrow(CorruptJarError);
  });

  it("does not inflate unrelated files during inspection, but verifies them in an eager read", () => {
    const data = rawEntry("assets/item.txt", "some data");
    const bytes = buildRawZip([rawEntry(descriptor, metadata), { ...data, crc: (data.crc + 1) >>> 0 }]);
    expect(inspectJarBuffer(bytes).id).toBe("example");
    expect(() => readZipEntries(bytes)).toThrow(CorruptJarError);
  });

  it("refuses unsupported data without calling it corrupt", () => {
    const bytes = buildRawZip([{ ...rawEntry(descriptor, metadata), flags: 1 }]);
    const archive = openJarArchive(bytes);
    expect(() => archive.read(descriptor)).toThrow(JarNotInspectedError);
    expect(archive.inflatedBytes).toBe(0);
    const split = buildRawZip([rawEntry(descriptor, metadata)]);
    split.writeUInt16LE(1, split.length - 22 + 4);
    expect(() => openJarArchive(split)).toThrow(JarNotInspectedError);
  });

  it("retains the stricter JAR entry budget on ZIP64 archives", () => {
    const input = buildRawZip([rawEntry("one", "data")], { zip64: "end" });
    const record = input.length - 22 - 20 - 56;
    input.writeBigUInt64LE(BigInt(MAX_JAR_ENTRIES + 1), record + 24);
    input.writeBigUInt64LE(BigInt(MAX_JAR_ENTRIES + 1), record + 32);
    expect(() => openJarArchive(input)).toThrow(expect.objectContaining({ reason: "over_budget" }));
  });

  it("propagates a backing buffer read failure instead of blaming the archive", () => {
    const bytes = buildRawZip([rawEntry(descriptor, metadata)]);
    const archive = openJarArchive(bytes);
    const failure = new Error("source became unavailable");
    const read = vi.spyOn(bytes, "subarray").mockImplementationOnce(() => { throw failure; });
    try {
      expect(() => archive.read(descriptor)).toThrow(failure);
      expect(archive.inflatedBytes).toBe(0);
    } finally {
      read.mockRestore();
    }
  });

  it("skips directories and returns independent buffers for stored entries", () => {
    const entry = rawEntry("meta/file.txt", "abc", false);
    const archive = openJarArchive(buildRawZip([rawEntry("meta/", "", false), entry]), "plain.jar");
    expect(archive.entryNames).toEqual(["meta/file.txt"]);
    expect(archive.entry("meta/")).toBeUndefined();
    expect(archive.entry("meta/file.txt")).toMatchObject({ fileName: "meta/file.txt", compressionMethod: 0, crc32: entry.crc });
    archive.read("meta/file.txt")!.fill(0);
    expect(archive.read("meta/file.txt")?.toString()).toBe("abc");
    expect(archive.inflatedBytes).toBe(6);
  });

  it("shares a bounded read budget across repeated entry requests", () => {
    const archive = openJarArchive(buildRawZip([rawEntry("bytes", Buffer.alloc(MiB, 7))]));
    for (let total = 0; total < MAX_JAR_TOTAL_INFLATED_BYTES; total += MiB) archive.read("bytes");
    expect(archive.inflatedBytes).toBe(MAX_JAR_TOTAL_INFLATED_BYTES);
    expect(() => archive.read("bytes")).toThrow(/total inflate limit/i);
    expect(archive.inflatedBytes).toBe(MAX_JAR_TOTAL_INFLATED_BYTES);
  });

  it("preserves JAR-specific errors for bad headers and missing central directory records", () => {
    for (const bytes of [Buffer.alloc(0), Buffer.alloc(28), buildRawZip([rawEntry("a", "b")]).subarray(0, -10)]) {
      expect(() => openJarArchive(bytes, "damaged.jar")).toThrow(CorruptJarError);
    }
  });
});
