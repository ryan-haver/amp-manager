import { withPathOperation } from "./operation-coordinator.js";
import * as fs from "node:fs";
import * as path from "node:path";
import * as crypto from "node:crypto";
import { computeFileSha256 } from "./delta-sync.js";
import { assertSafeTarget, canonicalLocalPath, safeRelativePath } from "./safety.js";

export interface QuarantineMove { from: string; to: string; sha256?: string }

/** Includes directory structure; refuses links and special files rather than following them. */
export async function hashQuarantineEntry(target: string): Promise<string> {
  const root = assertSafeTarget(target);
  let entries = 0;
  const visit = async (file: string, depth: number): Promise<string> => {
    if (++entries > 100000 || depth > 128) throw new Error("Quarantine entry limit exceeded");
    const stat = await fs.promises.lstat(file);
    if (stat.isSymbolicLink()) throw new Error("Symbolic links are unsupported in quarantine");
    if (stat.isFile()) return computeFileSha256(file);
    if (!stat.isDirectory()) throw new Error("Unsupported quarantine entry type");
    const hash = crypto.createHash("sha256").update("directory\n");
    for (const name of (await fs.promises.readdir(file)).sort()) {
      safeRelativePath(name);
      hash.update(JSON.stringify([name, await visit(path.join(file, name), depth + 1)]) + "\n");
    }
    return `tree:${hash.digest("hex")}`;
  };
  return visit(root, 0);
}

function isChild(parent: string, child: string): boolean {
  const relative = path.relative(parent, child);
  return Boolean(relative) && relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

/** Recover exactly the recorded entries. Quarantine copies remain as evidence for safe retries. */
export async function restoreQuarantineJournal(target: string, quarantine: string, moves: QuarantineMove[]): Promise<number> {
  const targetRoot = canonicalLocalPath(target), quarantineRoot = canonicalLocalPath(quarantine);
  if (targetRoot === quarantineRoot || isChild(quarantineRoot, targetRoot)) throw new Error("Invalid quarantine recovery roots");
  if (!Array.isArray(moves) || !moves.length) throw new Error("Quarantine recovery requires an explicit move journal");
  const destinations = new Set<string>(), sources = new Set<string>();
  const checked = moves.map(move => {
    if (!move || typeof move.from !== "string" || typeof move.to !== "string" || typeof move.sha256 !== "string" || !/^(?:tree:)?[a-f0-9]{64}$/.test(move.sha256)) throw new Error("Quarantine journal requires paths and capture checksums; legacy records need manual recovery");
    const from = canonicalLocalPath(move.from), to = canonicalLocalPath(move.to);
    if (!isChild(targetRoot, from) || !isChild(quarantineRoot, to) || from === quarantineRoot ||
        isChild(quarantineRoot, from) || isChild(from, quarantineRoot)) throw new Error("Quarantine journal path is outside its recorded root");
    if (destinations.has(from) || sources.has(to)) throw new Error("Duplicate quarantine journal path");
    for (const dest of destinations) if (isChild(dest, from) || isChild(from, dest)) throw new Error("Overlapping quarantine destinations");
    for (const source of sources) if (isChild(source, to) || isChild(to, source)) throw new Error("Overlapping quarantine sources");
    destinations.add(from); sources.add(to);
    return { ...move, from: assertSafeTarget(move.from), to: assertSafeTarget(move.to) };
  });
  const [first, second] = [targetRoot, quarantineRoot].sort();
  return withPathOperation(first, () => withPathOperation(second, async () => {
    // Validate every entry before copying any: a late collision must not partially restore others.
    for (const move of checked) {
      if (!fs.existsSync(move.to)) {
        if (!fs.existsSync(move.from) || await hashQuarantineEntry(move.from) !== move.sha256) throw new Error("Missing quarantined content and no verified original");
      } else if (await hashQuarantineEntry(move.to) !== move.sha256) throw new Error("Quarantined content changed since capture");
      if (fs.existsSync(move.from) && await hashQuarantineEntry(move.from) !== move.sha256) throw new Error(`Recovery destination collision: ${move.from}`);
    }
    for (const move of checked) {
      if (!fs.existsSync(move.from)) {
        assertSafeTarget(move.to); assertSafeTarget(move.from);
        const parent = path.dirname(move.from);
        await fs.promises.mkdir(parent, { recursive: true });
        // A partial copy at the final name would block retries with a destination collision.
        const scratch = await fs.promises.mkdtemp(path.join(parent, ".amp-rollback-"));
        try {
          const staged = path.join(scratch, "content");
          await fs.promises.cp(move.to, staged, { recursive: true, force: false, errorOnExist: true });
          if (await hashQuarantineEntry(staged) !== move.sha256) throw new Error("Restored quarantine checksum mismatch; original retained");
          assertSafeTarget(move.from);
          if (fs.existsSync(move.from)) throw new Error(`Recovery destination collision: ${move.from}`);
          await fs.promises.rename(staged, move.from);
        } finally {
          await fs.promises.rm(scratch, { recursive: true, force: true });
        }
      } else if (await hashQuarantineEntry(move.from) !== move.sha256) {
        throw new Error(`Recovery destination changed during restore: ${move.from}`);
      }
    }
    return checked.length;
  }));
}
