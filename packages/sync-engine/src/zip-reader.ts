import fs from "node:fs";
import zlib from "node:zlib";

/**
 * Shared, bounded ZIP reader.
 *
 * Reads the archive the way every real unzip tool does: locate the End of Central Directory
 * record by scanning backwards (an archive comment may follow it), follow the optional ZIP64
 * locator, and take every entry's name, sizes and offset from the central directory. Local file
 * headers are only consulted to find where an entry's payload starts, so archives written in
 * streaming mode (general-purpose bit 3, sizes in a trailing data descriptor) read correctly.
 *
 * Nothing is inflated until an entry is asked for, and every inflate is bounded. A caller that
 * only needs entry names never decompresses anything.
 */

/** Why an archive (or one of its entries) could not be read. */
export type ZipFailureReason =
  /** The bytes are not a well-formed ZIP: missing/truncated structures, bad signatures, bad CRC. */
  | "corrupt"
  /** Well-formed as far as inspected, but larger than a configured budget. Not evidence of damage. */
  | "over_budget"
  /** Well-formed, but uses a feature this reader does not implement (encryption, multi-disk, other codecs). */
  | "unsupported";

export class ZipReadError extends Error {
  public readonly reason: ZipFailureReason;

  constructor(reason: ZipFailureReason, message: string) {
    super(message);
    this.name = "ZipReadError";
    this.reason = reason;
  }
}

export function isZipReadError(error: unknown): error is ZipReadError {
  return error instanceof ZipReadError;
}

/** Default cap on central-directory entries (names are held in memory). */
export const ZIP_MAX_ENTRIES = 200_000;
/** Default cap on the central directory itself. */
export const ZIP_MAX_CENTRAL_DIRECTORY_BYTES = 64 * 1024 * 1024;
/** Default cap on one entry's inflated size. */
export const ZIP_MAX_ENTRY_BYTES = 16 * 1024 * 1024;

export interface ZipReaderLimits {
  /** Maximum number of central-directory entries. Default {@link ZIP_MAX_ENTRIES}. */
  maxEntries?: number;
  /** Maximum central-directory size in bytes. Default {@link ZIP_MAX_CENTRAL_DIRECTORY_BYTES}. */
  maxCentralDirectoryBytes?: number;
  /** Default per-entry inflated-size bound for `readEntry`. Default {@link ZIP_MAX_ENTRY_BYTES}. */
  maxEntryBytes?: number;
}

export interface ZipEntryInfo {
  /** Entry path with forward slashes. */
  name: string;
  isDirectory: boolean;
  compressionMethod: number;
  /** General-purpose bit flags (bit 0 = encrypted, bit 3 = data descriptor). */
  flags: number;
  crc32: number;
  compressedSize: number;
  uncompressedSize: number;
  /** Offset of the entry's local file header from the start of the ZIP data. */
  localHeaderOffset: number;
}

export interface ZipReadEntryOptions {
  /** Bound on the inflated size of this entry. Defaults to the archive's `maxEntryBytes`. */
  maxOutputLength?: number;
  /** Verify the entry's CRC-32 after reading. Default true. */
  verifyCrc?: boolean;
}

export interface ZipArchive {
  /** Total size of the underlying file or buffer in bytes. */
  readonly size: number;
  /** True when the archive carries ZIP64 structures that were needed to read it. */
  readonly isZip64: boolean;
  /** Every central-directory entry, in directory order (directories included). */
  readonly entries: readonly ZipEntryInfo[];
  /** Names of all file (non-directory) entries. Decompresses nothing. */
  fileNames(): string[];
  /** First file entry with exactly this name. */
  find(name: string): ZipEntryInfo | undefined;
  /** Reads and (if needed) inflates one entry. Throws {@link ZipReadError}. */
  readEntry(entry: ZipEntryInfo | string, options?: ZipReadEntryOptions): Buffer;
  /** Releases the file descriptor (no-op for buffer sources). Safe to call twice. */
  close(): void;
}

export type ZipOpenResult =
  | { ok: true; archive: ZipArchive }
  | { ok: false; reason: ZipFailureReason; error: string };

const SIG_LOCAL = 0x04034b50;
const SIG_CENTRAL = 0x02014b50;
const SIG_EOCD = 0x06054b50;
const SIG_ZIP64_EOCD = 0x06064b50;
const SIG_ZIP64_LOCATOR = 0x07064b50;
const EOCD_MIN = 22;
const EOCD_MAX_COMMENT = 0xffff;
const U16_MAX = 0xffff;
const U32_MAX = 0xffffffff;

interface ByteSource {
  readonly size: number;
  read(offset: number, length: number): Buffer;
  close(): void;
}

function bufferSource(buffer: Buffer): ByteSource {
  return {
    size: buffer.length,
    read: (offset, length) => {
      if (offset < 0 || length < 0 || offset + length > buffer.length) {
        throw new ZipReadError("corrupt", "Archive structure points outside the archive");
      }
      return buffer.subarray(offset, offset + length);
    },
    close: () => {},
  };
}

function fileSource(filePath: string): ByteSource {
  const fd = fs.openSync(filePath, "r");
  let closed = false;
  let size: number;
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) throw new ZipReadError("unsupported", "ZIP source must be a regular file");
    size = stat.size;
  } catch (error) {
    fs.closeSync(fd);
    throw error;
  }
  return {
    size,
    read: (offset, length) => {
      if (closed) throw new Error("ZIP archive is closed");
      if (offset < 0 || length < 0 || offset + length > size) {
        throw new ZipReadError("corrupt", "Archive structure points outside the archive");
      }
      const out = Buffer.allocUnsafe(length);
      let done = 0;
      while (done < length) {
        const n = fs.readSync(fd, out, done, length - done, offset + done);
        if (n === 0) throw new ZipReadError("corrupt", "Archive ended while reading (file changed or truncated)");
        done += n;
      }
      return out;
    },
    close: () => {
      if (!closed) {
        closed = true;
        fs.closeSync(fd);
      }
    },
  };
}

function toSafeNumber(value: bigint, what: string): number {
  if (value > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new ZipReadError("unsupported", `ZIP64 ${what} is beyond the supported range`);
  }
  return Number(value);
}

let crcTable: Uint32Array | undefined;
function crc32(buffer: Buffer): number {
  if (!crcTable) {
    crcTable = new Uint32Array(256);
    for (let i = 0; i < 256; i++) {
      let c = i;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      crcTable[i] = c >>> 0;
    }
  }
  let crc = 0xffffffff;
  for (let i = 0; i < buffer.length; i++) crc = crcTable[(crc ^ buffer[i]) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

interface DirectoryLocation {
  totalEntries: number;
  size: number;
  offset: number;
  /** Position of the record that immediately follows the central directory. */
  endOfDirectory: number;
  isZip64: boolean;
}

function locateCentralDirectory(source: ByteSource): DirectoryLocation {
  if (source.size < EOCD_MIN) {
    throw new ZipReadError("corrupt", `Archive is too small (${source.size} bytes) to be a ZIP`);
  }
  const tailLength = Math.min(source.size, EOCD_MIN + EOCD_MAX_COMMENT);
  const tailStart = source.size - tailLength;
  const tail = source.read(tailStart, tailLength);

  let eocdInTail = -1;
  for (let i = tail.length - EOCD_MIN; i >= 0; i--) {
    if (tail.readUInt32LE(i) === SIG_EOCD && i + EOCD_MIN + tail.readUInt16LE(i + 20) <= tail.length) {
      eocdInTail = i;
      break;
    }
  }
  if (eocdInTail === -1) {
    throw new ZipReadError("corrupt", "Missing End of Central Directory record (not a ZIP, or truncated)");
  }
  const eocdOffset = tailStart + eocdInTail;

  const diskNumber = tail.readUInt16LE(eocdInTail + 4);
  const directoryDisk = tail.readUInt16LE(eocdInTail + 6);
  const entriesOnDisk = tail.readUInt16LE(eocdInTail + 8);
  let totalEntries = tail.readUInt16LE(eocdInTail + 10);
  let size = tail.readUInt32LE(eocdInTail + 12);
  let offset = tail.readUInt32LE(eocdInTail + 16);
  let endOfDirectory = eocdOffset;
  let isZip64 = false;

  const needsZip64 =
    totalEntries === U16_MAX || entriesOnDisk === U16_MAX || size === U32_MAX || offset === U32_MAX ||
    diskNumber === U16_MAX || directoryDisk === U16_MAX;

  if (eocdOffset >= 20) {
    const locator = source.read(eocdOffset - 20, 20);
    if (locator.readUInt32LE(0) === SIG_ZIP64_LOCATOR) {
      if (locator.readUInt32LE(4) !== 0 || locator.readUInt32LE(16) !== 1) {
        throw new ZipReadError("unsupported", "Multi-disk ZIP64 archives are not supported");
      }
      const recordOffset = toSafeNumber(locator.readBigUInt64LE(8), "end-of-directory offset");
      if (recordOffset + 56 > source.size) {
        throw new ZipReadError("corrupt", "ZIP64 End of Central Directory record is out of bounds");
      }
      const record = source.read(recordOffset, 56);
      if (record.readUInt32LE(0) !== SIG_ZIP64_EOCD) {
        throw new ZipReadError("corrupt", "ZIP64 End of Central Directory record has a bad signature");
      }
      if (record.readUInt32LE(16) !== 0 || record.readUInt32LE(20) !== 0 ||
          record.readBigUInt64LE(24) !== record.readBigUInt64LE(32)) {
        throw new ZipReadError("unsupported", "Multi-disk ZIP64 archives are not supported");
      }
      if (totalEntries === U16_MAX) totalEntries = toSafeNumber(record.readBigUInt64LE(32), "entry count");
      if (size === U32_MAX) size = toSafeNumber(record.readBigUInt64LE(40), "central directory size");
      if (offset === U32_MAX) offset = toSafeNumber(record.readBigUInt64LE(48), "central directory offset");
      endOfDirectory = recordOffset;
      isZip64 = true;
    }
  }
  if (!isZip64) {
    if (needsZip64) {
      throw new ZipReadError("corrupt", "Archive declares ZIP64 sizes but has no ZIP64 End of Central Directory record");
    }
    if (diskNumber !== 0 || directoryDisk !== 0 || entriesOnDisk !== totalEntries) {
      throw new ZipReadError("unsupported", "Multi-disk ZIP archives are not supported");
    }
  }
  return { totalEntries, size, offset, endOfDirectory, isZip64 };
}

function parseCentralDirectory(directory: Buffer, totalEntries: number, usedZip64: { value: boolean }): ZipEntryInfo[] {
  const entries: ZipEntryInfo[] = [];
  let cursor = 0;
  for (let i = 0; i < totalEntries; i++) {
    if (cursor + 46 > directory.length) {
      throw new ZipReadError("corrupt", "Central directory ends before all declared entries");
    }
    if (directory.readUInt32LE(cursor) !== SIG_CENTRAL) {
      throw new ZipReadError("corrupt", `Bad central directory entry signature at entry ${i}`);
    }
    const flags = directory.readUInt16LE(cursor + 8);
    const compressionMethod = directory.readUInt16LE(cursor + 10);
    const crc = directory.readUInt32LE(cursor + 16);
    let compressedSize = directory.readUInt32LE(cursor + 20);
    let uncompressedSize = directory.readUInt32LE(cursor + 24);
    const nameLength = directory.readUInt16LE(cursor + 28);
    const extraLength = directory.readUInt16LE(cursor + 30);
    const commentLength = directory.readUInt16LE(cursor + 32);
    let diskStart = directory.readUInt16LE(cursor + 34);
    let localHeaderOffset = directory.readUInt32LE(cursor + 42);
    const nameStart = cursor + 46;
    const extraStart = nameStart + nameLength;
    const next = extraStart + extraLength + commentLength;
    if (next > directory.length) {
      throw new ZipReadError("corrupt", "Central directory entry runs past the end of the directory");
    }

    if (compressedSize === U32_MAX || uncompressedSize === U32_MAX || localHeaderOffset === U32_MAX || diskStart === U16_MAX) {
      // ZIP64 extended information: only the fields that hold a sentinel are present, in this order.
      let field = extraStart;
      const extraEnd = extraStart + extraLength;
      let found = false;
      while (field + 4 <= extraEnd) {
        const id = directory.readUInt16LE(field);
        const length = directory.readUInt16LE(field + 2);
        const dataStart = field + 4;
        if (dataStart + length > extraEnd) break;
        if (id === 0x0001) {
          let at = dataStart;
          const take = (what: string): number => {
            if (at + 8 > dataStart + length) {
              throw new ZipReadError("corrupt", `ZIP64 extra field is missing the ${what}`);
            }
            const value = toSafeNumber(directory.readBigUInt64LE(at), what);
            at += 8;
            return value;
          };
          if (uncompressedSize === U32_MAX) uncompressedSize = take("uncompressed size");
          if (compressedSize === U32_MAX) compressedSize = take("compressed size");
          if (localHeaderOffset === U32_MAX) localHeaderOffset = take("local header offset");
          // The last optional ZIP64 member is a 32-bit starting disk number.
          if (diskStart === U16_MAX) {
            if (at + 4 > dataStart + length) throw new ZipReadError("corrupt", "ZIP64 extra field is missing the starting disk");
            diskStart = directory.readUInt32LE(at);
          }
          found = true;
          usedZip64.value = true;
          break;
        }
        field = dataStart + length;
      }
      if (!found) {
        throw new ZipReadError("corrupt", "Entry declares ZIP64 sizes but has no ZIP64 extra field");
      }
    }
    if (diskStart !== 0) {
      throw new ZipReadError("unsupported", "Multi-disk ZIP archives are not supported");
    }

    const name = directory.subarray(nameStart, extraStart).toString("utf8").replace(/\\/g, "/");
    entries.push({
      name,
      isDirectory: name.endsWith("/"),
      compressionMethod,
      flags,
      crc32: crc,
      compressedSize,
      uncompressedSize,
      localHeaderOffset,
    });
    cursor = next;
  }
  return entries;
}

/**
 * Opens a ZIP archive from a Buffer or a file path and parses its central directory.
 * A path is read with positioned reads only - the file is never loaded whole.
 * Throws {@link ZipReadError}; the caller must `close()` the returned archive.
 */
export function openZipArchive(input: Buffer | string, limits?: ZipReaderLimits): ZipArchive {
  const maxEntries = limits?.maxEntries ?? ZIP_MAX_ENTRIES;
  const maxDirectoryBytes = limits?.maxCentralDirectoryBytes ?? ZIP_MAX_CENTRAL_DIRECTORY_BYTES;
  const defaultMaxEntryBytes = limits?.maxEntryBytes ?? ZIP_MAX_ENTRY_BYTES;

  const source = typeof input === "string" ? fileSource(input) : bufferSource(input);
  try {
    const location = locateCentralDirectory(source);
    if (location.totalEntries > maxEntries) {
      throw new ZipReadError("over_budget", `Archive declares ${location.totalEntries} entries (limit ${maxEntries})`);
    }
    if (location.size > maxDirectoryBytes) {
      throw new ZipReadError("over_budget", `Central directory is ${location.size} bytes (limit ${maxDirectoryBytes})`);
    }
    // Data prepended to the archive (self-extractor stub) shifts every stored offset by the same amount.
    const actualStart = location.endOfDirectory - location.size;
    if (actualStart < 0) {
      throw new ZipReadError("corrupt", "Central directory size exceeds the space before the end record");
    }
    let delta = actualStart - location.offset;
    if (delta !== 0) {
      const declaredLooksRight =
        location.totalEntries > 0 &&
        location.offset + 4 <= source.size &&
        source.read(location.offset, 4).readUInt32LE(0) === SIG_CENTRAL;
      const shiftedLooksRight =
        delta > 0 &&
        (location.totalEntries === 0 || source.read(actualStart, 4).readUInt32LE(0) === SIG_CENTRAL);
      if (shiftedLooksRight) {
        // keep delta
      } else if (declaredLooksRight && location.offset + location.size <= location.endOfDirectory) {
        delta = 0;
      } else {
        throw new ZipReadError("corrupt", "Central directory is not where the end record says it is (truncated?)");
      }
    }
    const directoryStart = location.offset + delta;
    const directory = location.size > 0 ? source.read(directoryStart, location.size) : Buffer.alloc(0);
    const usedZip64 = { value: location.isZip64 };
    const entries = parseCentralDirectory(directory, location.totalEntries, usedZip64);
    for (const entry of entries) {
      if (entry.localHeaderOffset + delta + 30 > directoryStart) {
        throw new ZipReadError("corrupt", `Local header of '${entry.name}' is outside the archive data`);
      }
    }

    const byName = new Map<string, ZipEntryInfo>();
    for (const entry of entries) {
      if (!entry.isDirectory && !byName.has(entry.name)) byName.set(entry.name, entry);
    }

    const readEntry = (target: ZipEntryInfo | string, options?: ZipReadEntryOptions): Buffer => {
      const entry = typeof target === "string" ? byName.get(target) : target;
      if (!entry) throw new ZipReadError("corrupt", `No entry named '${String(target)}' in the archive`);
      const maxOutput = options?.maxOutputLength ?? defaultMaxEntryBytes;
      if (entry.flags & 0x1) {
        throw new ZipReadError("unsupported", `Entry '${entry.name}' is encrypted`);
      }
      if (entry.compressionMethod !== 0 && entry.compressionMethod !== 8) {
        throw new ZipReadError("unsupported", `Entry '${entry.name}' uses unsupported compression method ${entry.compressionMethod}`);
      }
      if (entry.uncompressedSize > maxOutput) {
        throw new ZipReadError("over_budget", `Entry '${entry.name}' inflates to ${entry.uncompressedSize} bytes (limit ${maxOutput})`);
      }
      // Deflate never expands incompressible data by more than a few bytes per 64 KiB block.
      if (entry.compressedSize > maxOutput + Math.ceil(maxOutput / 1000) + 1024) {
        throw new ZipReadError("over_budget", `Entry '${entry.name}' has ${entry.compressedSize} compressed bytes (limit ${maxOutput} inflated)`);
      }
      const headerOffset = entry.localHeaderOffset + delta;
      const header = source.read(headerOffset, 30);
      if (header.readUInt32LE(0) !== SIG_LOCAL) {
        throw new ZipReadError("corrupt", `Bad local file header signature for '${entry.name}'`);
      }
      const dataStart = headerOffset + 30 + header.readUInt16LE(26) + header.readUInt16LE(28);
    if (dataStart + entry.compressedSize > directoryStart) {
      throw new ZipReadError("corrupt", `Payload of '${entry.name}' runs past the end of the archive data`);
      }
      const payload = source.read(dataStart, entry.compressedSize);
      let data: Buffer;
      if (entry.compressionMethod === 0) {
        if (entry.compressedSize !== entry.uncompressedSize) {
          throw new ZipReadError("corrupt", `Stored entry '${entry.name}' has mismatched sizes`);
        }
        data = payload;
      } else {
        // Never allocate more than the directory promised, even when the caller's budget is larger.
        const inflateLimit = Math.max(1, Math.min(maxOutput, entry.uncompressedSize));
        try {
          data = zlib.inflateRawSync(payload, { maxOutputLength: inflateLimit });
        } catch (error) {
          if ((error as NodeJS.ErrnoException)?.code === "ERR_BUFFER_TOO_LARGE") {
            throw new ZipReadError("corrupt", `Entry '${entry.name}' inflates beyond the ${entry.uncompressedSize} bytes its directory record declares`);
          }
          throw new ZipReadError("corrupt", `Failed to inflate '${entry.name}': ${error instanceof Error ? error.message : String(error)}`);
        }
        if (data.length !== entry.uncompressedSize) {
          throw new ZipReadError("corrupt", `Entry '${entry.name}' inflated to ${data.length} bytes, directory says ${entry.uncompressedSize}`);
        }
      }
      if (options?.verifyCrc !== false && crc32(data) !== entry.crc32) {
        throw new ZipReadError("corrupt", `CRC-32 mismatch for '${entry.name}'`);
      }
      return data;
    };

    return {
      size: source.size,
      isZip64: usedZip64.value,
      entries,
      fileNames: () => entries.filter((entry) => !entry.isDirectory).map((entry) => entry.name),
      find: (name) => byName.get(name),
      readEntry,
      close: () => source.close(),
    };
  } catch (error) {
    source.close();
    if (error instanceof ZipReadError) throw error;
    if (error instanceof RangeError) {
      throw new ZipReadError("corrupt", `Malformed ZIP structure: ${error.message}`);
    }
    throw error;
  }
}

/** Non-throwing variant of {@link openZipArchive} for callers that branch on the failure reason. */
export function tryOpenZipArchive(input: Buffer | string, limits?: ZipReaderLimits): ZipOpenResult {
  try {
    return { ok: true, archive: openZipArchive(input, limits) };
  } catch (error) {
    if (error instanceof ZipReadError) return { ok: false, reason: error.reason, error: error.message };
    throw error;
  }
}

/**
 * Lists the file entries of a ZIP without decompressing anything.
 * Throws {@link ZipReadError}.
 */
export function listZipEntryNames(input: Buffer | string, limits?: ZipReaderLimits): string[] {
  const archive = openZipArchive(input, limits);
  try {
    return archive.fileNames();
  } finally {
    archive.close();
  }
}
