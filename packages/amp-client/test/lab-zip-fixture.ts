import { crc32 } from "node:zlib";

// Minimal ZIP with stored bytes and a real CRC for the archive parser.
function record(file: string, bytes: Buffer, offset: number) {
  const name = Buffer.from(file);
  const header = Buffer.alloc(30);
  header.writeUInt32LE(0x04034b50);
  header.writeUInt16LE(20, 4);
  header.writeUInt32LE(crc32(bytes), 14);
  header.writeUInt32LE(bytes.length, 18);
  header.writeUInt32LE(bytes.length, 22);
  header.writeUInt16LE(name.length, 26);
  const directory = Buffer.alloc(46);
  directory.writeUInt32LE(0x02014b50);
  directory.writeUInt16LE(20, 4);
  header.copy(directory, 6, 4);
  directory.writeUInt32LE(offset, 42);
  return { data: Buffer.concat([header, name, bytes]), index: Buffer.concat([directory, name]) };
}

export function markerZip(file: string, bytes: Buffer, directory?: string): Buffer {
  const entries = directory ? [record(directory, Buffer.alloc(0), 0)] : [];
  const offset = entries[0]?.data.length ?? 0;
  entries.push(record(file, bytes, offset));
  const data = Buffer.concat(entries.map(entry => entry.data));
  const index = Buffer.concat(entries.map(entry => entry.index));
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(index.length, 12);
  end.writeUInt32LE(data.length, 16);
  return Buffer.concat([data, index, end]);
}
