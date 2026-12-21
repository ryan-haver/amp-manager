import * as zlib from "node:zlib";

export const MiB = 1024 * 1024;

/** One ZIP entry whose payload is supplied exactly as it is stored in the archive. */
export interface RawZipEntry {
  name: string;
  payload: Buffer;
  /** 0 = stored, 8 = deflate. */
  method: number;
  crc: number;
  /** Size the central directory declares. May be a lie, to model a hostile archive. */
  uncompressedSize: number;
  flags?: number;
}

export function rawEntry(name: string, content: string | Buffer, deflate = true): RawZipEntry {
  const raw = Buffer.isBuffer(content) ? content : Buffer.from(content, "utf8");
  return {
    name,
    payload: deflate ? zlib.deflateRawSync(raw) : raw,
    method: deflate ? 8 : 0,
    crc: zlib.crc32(raw),
    uncompressedSize: raw.length,
  };
}

export interface RawZipOptions {
  /** Streaming mode: general-purpose bit 3, zero sizes in local headers, data descriptors. */
  streaming?: boolean;
  /** "end": ZIP64 end records with sentinel EOCD. "entries": per-entry ZIP64 extra fields too. */
  zip64?: "end" | "entries";
}

/** Builds a ZIP from pre-compressed entries, so a test never has to hold the inflated bytes. */
export function buildRawZip(entries: RawZipEntry[], options: RawZipOptions = {}): Buffer {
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
      const descriptor = Buffer.alloc(16);
      descriptor.writeUInt32LE(0x08074b50, 0);
      descriptor.writeUInt32LE(e.crc, 4);
      descriptor.writeUInt32LE(e.payload.length, 8);
      descriptor.writeUInt32LE(e.uncompressedSize, 12);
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
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(options.zip64 ? 0xffff : entries.length, 8);
  eocd.writeUInt16LE(options.zip64 ? 0xffff : entries.length, 10);
  eocd.writeUInt32LE(options.zip64 ? 0xffffffff : directory.length, 12);
  eocd.writeUInt32LE(options.zip64 ? 0xffffffff : offset, 16);
  tail.push(eocd);

  return Buffer.concat([...locals, directory, ...tail]);
}

async function compressZeros(
  total: number,
  stream: zlib.DeflateRaw | zlib.Gzip
): Promise<{ payload: Buffer; crc: number }> {
  const chunk = Buffer.alloc(MiB);
  const out: Buffer[] = [];
  stream.on("data", (piece: Buffer) => out.push(piece));
  const done = new Promise<void>((resolve, reject) => {
    stream.on("end", resolve);
    stream.on("error", reject);
  });
  let crc = 0;
  for (let written = 0; written < total; written += chunk.length) {
    crc = zlib.crc32(chunk, crc);
    if (!stream.write(chunk)) {
      await new Promise<void>((resolve) => stream.once("drain", resolve));
    }
  }
  stream.end();
  await done;
  return { payload: Buffer.concat(out), crc };
}

/** Raw-deflates `total` zero bytes without ever holding them in memory. */
export function deflatedZeros(total: number): Promise<{ payload: Buffer; crc: number }> {
  return compressZeros(total, zlib.createDeflateRaw({ level: 9 }));
}

/** A gzip file that inflates to `total` zero bytes, built without holding them in memory. */
export async function gzippedZeros(total: number): Promise<Buffer> {
  return (await compressZeros(total, zlib.createGzip({ level: 9 }))).payload;
}

/** A ZIP entry that inflates to `total` zero bytes (a few hundred KB on disk for 256 MiB). */
export async function bombEntry(name: string, total: number): Promise<RawZipEntry> {
  const { payload, crc } = await deflatedZeros(total);
  return { name, payload, method: 8, crc, uncompressedSize: total };
}

/**
 * Runs `work` while sampling process memory, and returns the largest growth of externally
 * allocated buffer memory seen over the starting level. Only meaningful for asynchronous work
 * (the sampler needs the event loop); synchronous work is bounded by its `maxOutputLength`.
 */
export async function peakBufferGrowth<T>(work: () => Promise<T>): Promise<{ result: T; peak: number }> {
  const start = process.memoryUsage().arrayBuffers;
  let peak = 0;
  const timer = setInterval(() => {
    peak = Math.max(peak, process.memoryUsage().arrayBuffers - start);
  }, 1);
  try {
    const result = await work();
    peak = Math.max(peak, process.memoryUsage().arrayBuffers - start);
    return { result, peak };
  } finally {
    clearInterval(timer);
  }
}

export const fabricModJson = (fields: Record<string, unknown>): string =>
  JSON.stringify({ schemaVersion: 1, ...fields });
