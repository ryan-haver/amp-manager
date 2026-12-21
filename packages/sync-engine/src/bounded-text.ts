import fs from "node:fs";
import { assertSafeTarget } from "./safety.js";

/** Strips a leading UTF-8 byte-order mark (Windows PowerShell 5.1 and Notepad write one). */
export function stripBom(text: string): string {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

export async function readBoundedText(file: string, tail = false, maxBytes = 8 * 1024 * 1024): Promise<string> {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) throw new Error("Invalid text byte limit");
  const handle = await fs.promises.open(assertSafeTarget(file), "r");
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) throw new Error("Text source must be a regular file");
    if (!tail && stat.size > maxBytes) throw new Error("Text file byte limit exceeded");
    // Read one byte of context for a truncated tail. A newline here means
    // the very first byte in the budget is already the start of a full line.
    const truncated = tail && stat.size > maxBytes;
    const length = truncated ? maxBytes + 1 : stat.size;
    const start = stat.size - length;
    const buffer = Buffer.alloc(length);
    let done = 0;
    while (done < length) {
      const { bytesRead } = await handle.read(buffer, done, length - done, start + done);
      if (!bytesRead) throw new Error("Text source was truncated while reading");
      done += bytesRead;
    }
    if (!truncated) return buffer.toString("utf8");
    const newline = buffer.indexOf(0x0a);
    return newline < 0 ? "" : buffer.toString("utf8", newline + 1);
  } finally { await handle.close(); }
}
