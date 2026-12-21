import * as fs from "node:fs";
import * as path from "node:path";
import * as crypto from "node:crypto";
import * as zlib from "node:zlib";
import { parseDocument } from "yaml";
import { isZipReadError, openZipArchive, type ZipEntryInfo } from "@amp-manager/sync-engine";
import type { ModEnvironment, ModOrPluginMetadata } from "@amp-manager/types";

/**
 * Error thrown when a .jar / .zip archive is unreadable, truncated, or has invalid headers.
 */
export class CorruptJarError extends Error {
  public readonly filePath?: string;

  constructor(message: string, filePath?: string) {
    super(message);
    this.name = "CorruptJarError";
    this.filePath = filePath;
  }
}

/** Why a well-formed archive was not inspected. None of these are evidence of damage. */
export type JarNotInspectedReason =
  /** Larger than one of the `MAX_JAR_*` budgets. */
  | "over_budget"
  /** Uses an unsupported ZIP feature or a descriptor the reader cannot interpret reliably. */
  | "unsupported_format"
  /** Two different entries share the name of a metadata file, so the metadata is ambiguous. */
  | "ambiguous_entry";

/**
 * Thrown when an archive is readable as far as it was examined but could not be inspected
 * (over a resource budget, or an unsupported ZIP feature). Callers must not treat this as
 * corruption: the file is reported as "not inspected" and is never a quarantine candidate.
 */
export class JarNotInspectedError extends Error {
  public readonly reason: JarNotInspectedReason;
  public readonly filePath?: string;

  constructor(reason: JarNotInspectedReason, message: string, filePath?: string) {
    super(message);
    this.name = "JarNotInspectedError";
    this.reason = reason;
    this.filePath = filePath;
  }
}

// ============================================================================
// Resource budgets
// ============================================================================

/** Largest JAR file read into memory for inspection. */
export const MAX_JAR_FILE_BYTES = 128 * 1024 * 1024;
/** Most central-directory entries accepted. */
export const MAX_JAR_ENTRIES = 100_000;
/** Largest single entry inflated (metadata, mixin config, class file or nested JAR). */
export const MAX_JAR_ENTRY_INFLATED_BYTES = 16 * 1024 * 1024;
/** Most bytes inflated from one archive over its whole inspection. */
export const MAX_JAR_TOTAL_INFLATED_BYTES = 128 * 1024 * 1024;
/** Most class bytes inflated by the client-only content heuristic before it gives up. */
export const MAX_JAR_CLASS_SCAN_BYTES = 32 * 1024 * 1024;
/** Deepest Jar-in-Jar nesting followed when collecting bundled mods. */
export const MAX_NESTED_JAR_DEPTH = 3;
/** Most nested-JAR bytes inflated per top-level archive, shared across all nesting levels. */
export const MAX_NESTED_JAR_TOTAL_BYTES = 64 * 1024 * 1024;
/** Most nested JARs examined per top-level archive. */
export const MAX_NESTED_JARS = 512;

/**
 * Known client-only Minecraft mod IDs (rendering, shaders, HUD, keybinds, audio, culling).
 *
 * Only consulted when the mod's own metadata does not declare an environment. Mods with a real
 * server component (Jade, AppleSkin, Xaero's Minimap / World Map) are deliberately absent:
 * they are routinely and correctly installed on dedicated servers.
 */
export const KNOWN_CLIENT_ONLY_MOD_IDS: ReadonlySet<string> = new Set([
  "oculus",
  "iris",
  "sodium",
  "rubidium",
  "embeddium",
  "optifine",
  "optifabric",
  "controlling",
  "mousetweaks",
  "jei_client",
  "entityculling",
  "sound_physics_remastered",
  "soundphysics",
  "modmenu",
  "catalogue",
  "configured",
  "reeses_sodium_options",
  "reeses-sodium-options",
  "sodium_extra",
  "sodium-extra",
  "embeddium_extra",
  "textrues_embeddium_options",
  "irisflw",
  "immediatelyfast",
  "entity_model_features",
  "entity_texture_features",
  "notenoughanimations",
  "skinlayers3d",
  "visuality",
  "fallingleaves",
  "ambientsounds",
  "presencefootsteps",
  "drippyloadingscreen",
  "fancymenu",
  "auudio",
  "searchables",
  "legendarytooltips",
  "betterf3",
  "bobby",
  "toastcontrol",
  "ebe",
  "enhancedblockentities",
  "lambdynlights",
  "dynamiclights",
  "zoomify",
  "okzoomer",
  "chat_heads",
  "blur",
  "eatinganimation",
  "effective",
  "particular",
  "continuity",
  "indium",
  "nvidium",
  "voxy",
  "Bobby",
]);

/**
 * Strictly client-only mods that cannot run on a dedicated server even if metadata omits environment.
 */
const STRICT_CLIENT_ONLY_MOD_IDS: ReadonlySet<string> = new Set([
  "oculus",
  "iris",
  "sodium",
  "rubidium",
  "embeddium",
  "optifine",
  "optifabric",
  "controlling",
  "mousetweaks",
  "entityculling",
  "sound_physics_remastered",
  "modmenu",
  "reeses_sodium_options",
  "reeses-sodium-options",
  "sodium_extra",
  "sodium-extra",
  "irisflw",
  "immediatelyfast",
  "notenoughanimations",
  "skinlayers3d",
  "betterf3",
  "toastcontrol",
  "ebe",
  "enhancedblockentities",
  "lambdynlights",
  "zoomify",
  "okzoomer",
  "chat_heads",
  "continuity",
  "indium",
  "nvidium",
]);

// ============================================================================
// CRC-32 Lookup Table for Pure Node.js ZIP Generation
// ============================================================================

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

export function computeCrc32(buf: Buffer): number {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    crc = CRC32_TABLE[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

// ============================================================================
// Pure Node.js Mock JAR / ZIP Builder
// ============================================================================

export interface CreateMockJarOptions {
  /**
   * Whether to deflate entries with raw DEFLATE (method 8). Defaults to true.
   */
  compress?: boolean;
}

/**
 * Creates a valid in-memory ZIP / JAR archive Buffer from a map of file paths to contents.
 * Uses pure Node.js `zlib.deflateRawSync` and writes standard Local File Headers,
 * Central Directory Headers, and End of Central Directory Record.
 */
export function createMockJarBuffer(
  entries: Record<string, string | Buffer>,
  options?: CreateMockJarOptions
): Buffer {
  const compress = options?.compress ?? true;
  const localFileChunks: Buffer[] = [];
  const centralDirChunks: Buffer[] = [];
  let currentOffset = 0;
  let entryCount = 0;

  for (const [rawName, rawContent] of Object.entries(entries)) {
    const normalizedName = rawName.replace(/\\/g, "/").replace(/^\/+/, "");
    const nameBuf = Buffer.from(normalizedName, "utf8");
    const uncompressedBuf =
      typeof rawContent === "string"
        ? Buffer.from(rawContent, "utf8")
        : Buffer.from(rawContent);

    const crc = computeCrc32(uncompressedBuf);
    const useDeflate = compress && uncompressedBuf.length > 0;
    const method = useDeflate ? 8 : 0;
    const compressedBuf = useDeflate
      ? zlib.deflateRawSync(uncompressedBuf)
      : uncompressedBuf;

    // Local File Header (30 bytes + filename)
    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0); // signature PK\x03\x04
    localHeader.writeUInt16LE(20, 4); // version needed to extract (2.0)
    localHeader.writeUInt16LE(0x0800, 6); // general purpose bit flag (UTF-8)
    localHeader.writeUInt16LE(method, 8); // compression method (0 = store, 8 = deflate)
    localHeader.writeUInt16LE(0, 10); // last mod file time
    localHeader.writeUInt16LE(0, 12); // last mod file date
    localHeader.writeUInt32LE(crc, 14); // crc-32
    localHeader.writeUInt32LE(compressedBuf.length, 18); // compressed size
    localHeader.writeUInt32LE(uncompressedBuf.length, 22); // uncompressed size
    localHeader.writeUInt16LE(nameBuf.length, 26); // file name length
    localHeader.writeUInt16LE(0, 28); // extra field length

    localFileChunks.push(localHeader, nameBuf, compressedBuf);

    // Central Directory File Header (46 bytes + filename)
    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0); // signature PK\x01\x02
    centralHeader.writeUInt16LE(20, 4); // version made by
    centralHeader.writeUInt16LE(20, 6); // version needed to extract
    centralHeader.writeUInt16LE(0x0800, 8); // general purpose bit flag (UTF-8)
    centralHeader.writeUInt16LE(method, 10); // compression method
    centralHeader.writeUInt16LE(0, 12); // last mod file time
    centralHeader.writeUInt16LE(0, 14); // last mod file date
    centralHeader.writeUInt32LE(crc, 16); // crc-32
    centralHeader.writeUInt32LE(compressedBuf.length, 20); // compressed size
    centralHeader.writeUInt32LE(uncompressedBuf.length, 24); // uncompressed size
    centralHeader.writeUInt16LE(nameBuf.length, 28); // file name length
    centralHeader.writeUInt16LE(0, 30); // extra field length
    centralHeader.writeUInt16LE(0, 32); // file comment length
    centralHeader.writeUInt16LE(0, 34); // disk number start
    centralHeader.writeUInt16LE(0, 36); // internal file attributes
    centralHeader.writeUInt32LE(0, 38); // external file attributes
    centralHeader.writeUInt32LE(currentOffset, 42); // relative offset of local header

    centralDirChunks.push(centralHeader, nameBuf);

    currentOffset += localHeader.length + nameBuf.length + compressedBuf.length;
    entryCount++;
  }

  const centralDirBuf = Buffer.concat(centralDirChunks);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0); // End of Central Directory signature PK\x05\x06
  eocd.writeUInt16LE(0, 4); // number of this disk
  eocd.writeUInt16LE(0, 6); // disk where central directory starts
  eocd.writeUInt16LE(entryCount, 8); // total entries on this disk
  eocd.writeUInt16LE(entryCount, 10); // total entries in central directory
  eocd.writeUInt32LE(centralDirBuf.length, 12); // size of central directory
  eocd.writeUInt32LE(currentOffset, 16); // offset of start of central directory
  eocd.writeUInt16LE(0, 20); // comment length

  return Buffer.concat([...localFileChunks, centralDirBuf, eocd]);
}

// ============================================================================
// Pure Node.js ZIP / JAR Reader
// ============================================================================

export interface ZipEntryMetadata {
  fileName: string;
  compressionMethod: number;
  /** General-purpose bit flags (bit 0 = encrypted, bit 3 = sizes in a data descriptor). */
  flags: number;
  compressedSize: number;
  uncompressedSize: number;
  crc32: number;
  localHeaderOffset: number;
}

/**
 * A JAR whose central directory has been parsed. Entries are inflated one at a time, on demand,
 * so inspecting a mod never costs more memory than the handful of files actually examined.
 */
export interface JarArchive {
  readonly filePath?: string;
  /** Names of all file (non-directory) entries in directory order, without duplicates. */
  readonly entryNames: readonly string[];
  /** Bytes inflated from this archive so far. */
  readonly inflatedBytes: number;
  has(name: string): boolean;
  /** Central-directory record of an entry (the first one when the name is duplicated). */
  entry(name: string): ZipEntryMetadata | undefined;
  /**
   * Inflates one entry; `undefined` when the archive has no such entry.
   * Throws `CorruptJarError` for damaged data and `JarNotInspectedError` for budget / format limits.
   */
  read(name: string): Buffer | undefined;
}

/**
 * Keep JAR-specific limits, duplicate handling and error types on top of the shared
 * ZIP reader. A buffer source owns no open file handles. Only requested entries
 * are inflated and checked against their declared length and CRC.
 */
export function openJarArchive(buffer: Buffer, filePath?: string): JarArchive {
  if (!Buffer.isBuffer(buffer) || buffer.length < 22) {
    throw new CorruptJarError("Archive is too small or not a JAR/ZIP buffer.", filePath);
  }
  assertInspectableSize(buffer.length, filePath);
  const signature = buffer.readUInt32LE(0);
  if (signature !== 0x04034b50 && signature !== 0x06054b50) {
    throw new CorruptJarError(`Invalid ZIP magic header (0x${signature.toString(16)}) in archive.`, filePath);
  }

  function readZip<T>(operation: () => T): T {
    try {
      return operation();
    } catch (error) {
      if (!isZipReadError(error)) throw error;
      if (error.reason === "corrupt") throw new CorruptJarError(error.message, filePath);
      const reason = error.reason === "over_budget" ? "over_budget" : "unsupported_format";
      throw new JarNotInspectedError(reason, error.message, filePath);
    }
  }

  const zip = readZip(() => openZipArchive(buffer, {
    maxEntries: MAX_JAR_ENTRIES,
    maxEntryBytes: MAX_JAR_ENTRY_INFLATED_BYTES,
    maxCentralDirectoryBytes: MAX_JAR_FILE_BYTES,
  }));
  const byName = new Map<string, ZipEntryInfo[]>();
  for (const item of zip.entries) {
    if (item.isDirectory) continue;
    const group = byName.get(item.name);
    if (group) group.push(item);
    else byName.set(item.name, [item]);
  }

  let inflatedBytes = 0;
  function read(item: ZipEntryInfo): Buffer {
    if (item.uncompressedSize > MAX_JAR_ENTRY_INFLATED_BYTES) {
      throw new JarNotInspectedError(
        "over_budget",
        `JAR entry '${item.name}' exceeds the per-entry inflate limit (${item.uncompressedSize} > ${MAX_JAR_ENTRY_INFLATED_BYTES} bytes).`,
        filePath
      );
    }
    if (inflatedBytes + item.uncompressedSize > MAX_JAR_TOTAL_INFLATED_BYTES) {
      throw new JarNotInspectedError(
        "over_budget",
        `Reading JAR entry '${item.name}' would exceed the total inflate limit (${MAX_JAR_TOTAL_INFLATED_BYTES} bytes).`,
        filePath
      );
    }
    const data = readZip(() => zip.readEntry(item));
    inflatedBytes += data.length;
    // Stored (uncompressed) entries are views of the source buffer.
    return item.compressionMethod === 0 ? Buffer.from(data) : data;
  }

  return {
    filePath,
    entryNames: [...byName.keys()],
    get inflatedBytes() { return inflatedBytes; },
    has: (name) => byName.has(name),
    entry(name) {
      const item = byName.get(name)?.[0];
      if (!item) return undefined;
      const { name: fileName, isDirectory: _directory, ...metadata } = item;
      return { fileName, ...metadata };
    },
    read(name) {
      const candidates = byName.get(name);
      if (!candidates) return undefined;
      const first = read(candidates[0]);
      // Shaded JARs can contain duplicate names. They are only ambiguous when their contents differ.
      for (let i = 1; i < candidates.length; i++) {
        if (!read(candidates[i]).equals(first)) {
          throw new JarNotInspectedError(
            "ambiguous_entry",
            `JAR contains ${candidates.length} different entries named '${name}'.`,
            filePath
          );
        }
      }
      return first;
    },
  };
}

/**
 * Inflates every entry of a ZIP/JAR buffer into memory.
 *
 * Prefer {@link openJarArchive}, which inflates only what is asked for. This eager variant
 * exists for callers that genuinely need the whole archive; it throws `JarNotInspectedError`
 * (not `CorruptJarError`) when the archive is merely larger than the `MAX_JAR_*` budgets.
 */
export function readZipEntries(buffer: Buffer, filePath?: string): Map<string, Buffer> {
  const archive = openJarArchive(buffer, filePath);
  const entries = new Map<string, Buffer>();
  for (const name of archive.entryNames) {
    entries.set(name, archive.read(name)!);
  }
  return entries;
}

// ============================================================================
// Metadata Parsers: TOML (mods.toml / neoforge.mods.toml), YAML (plugin.yml),
// JSON (fabric.mod.json / quilt.mod.json / *.mixins.json), MANIFEST.MF
// ============================================================================

/**
 * Parses `META-INF/MANIFEST.MF` key-value attributes (handling line continuations).
 */
export function parseManifestMf(content: string): Record<string, string> {
  const result: Record<string, string> = {};
  const unfolded = content.replace(/\r?\n /g, "");
  for (const line of unfolded.split(/\r?\n/)) {
    const colonIdx = line.indexOf(":");
    if (colonIdx > 0) {
      const key = line.slice(0, colonIdx).trim();
      const value = line.slice(colonIdx + 1).trim();
      result[key] = value;
    }
  }
  return result;
}

interface ParsedForgeToml {
  loaderVersion?: string;
  clientSideOnly?: boolean;
  serverSideOnly?: boolean;
  mods: Array<{
    modId: string;
    version: string;
    displayName: string;
    authors?: string[];
    clientSideOnly?: boolean;
    serverSideOnly?: boolean;
  }>;
  dependencies: Array<{
    ownerModId?: string;
    modId: string;
    mandatory: boolean;
    incompatible?: boolean;
    versionRange?: string;
    side?: string;
  }>;
  mixins: string[];
}

/**
 * Lightweight, fault-tolerant TOML parser tailored for `META-INF/mods.toml` and `META-INF/neoforge.mods.toml`.
 */
export function parseModsToml(tomlContent: string): ParsedForgeToml {
  const result: ParsedForgeToml = {
    mods: [],
    dependencies: [],
    mixins: [],
  };

  // Strip multiline triple-quoted strings cleanly so inner brackets don't confuse section headers
  const cleaned = tomlContent.replace(/'''[\s\S]*?'''|"""[\s\S]*?"""/g, '""');
  const lines = cleaned.split(/\r?\n/);

  type SectionType = "root" | "mods" | "dependencies" | "mixins" | "other";
  let currentSection: SectionType = "root";
  let currentMod: Record<string, string> | null = null;
  let currentDep: Record<string, string> | null = null;
  let currentDepOwner: string | undefined;
  let currentMixin: Record<string, string> | null = null;

  const flushMod = () => {
    if (currentMod && currentMod.modId) {
      const authorsStr = currentMod.authors;
      const authors = authorsStr
        ? authorsStr
            .split(",")
            .map((a) => a.trim())
            .filter(Boolean)
        : undefined;
      result.mods.push({
        modId: currentMod.modId,
        version: currentMod.version || "0.0.0",
        displayName: currentMod.displayName || currentMod.modId,
        authors,
        clientSideOnly: currentMod.clientSideOnly === "true" || undefined,
        serverSideOnly: currentMod.serverSideOnly === "true" || undefined,
      });
    }
    currentMod = null;
  };

  const flushDep = () => {
    if (currentDep && currentDep.modId) {
      const mandatoryRaw = (currentDep.mandatory ?? "").toLowerCase();
      const typeRaw = (currentDep.type ?? "").toLowerCase();
      if (typeRaw === "discouraged") {
        currentDep = null;
        return;
      }
      const incompatible = typeRaw === "incompatible";
      const mandatory = !incompatible && (mandatoryRaw === "true" || typeRaw === "required");
      result.dependencies.push({
        ownerModId: currentDepOwner,
        modId: currentDep.modId,
        mandatory,
        ...(incompatible ? { incompatible: true } : {}),
        versionRange: currentDep.versionRange || undefined,
        side: currentDep.side ? currentDep.side.toUpperCase() : undefined,
      });
    }
    currentDep = null;
  };

  const flushMixin = () => {
    if (currentMixin && currentMixin.config) {
      result.mixins.push(currentMixin.config);
    }
    currentMixin = null;
  };

  for (const rawLine of lines) {
    // Strip comments (outside quotes)
    const commentFree = stripTomlComment(rawLine).trim();
    if (!commentFree) {
      continue;
    }

    // Array of tables: [[...]]
    const arrayTableMatch = /^\[\[\s*([^\]]+?)\s*\]\]$/.exec(commentFree);
    if (arrayTableMatch) {
      flushMod();
      flushDep();
      flushMixin();

      const header = arrayTableMatch[1].trim();
      if (header === "mods") {
        currentSection = "mods";
        currentMod = {};
      } else if (header.startsWith("dependencies")) {
        currentSection = "dependencies";
        const dotIdx = header.indexOf(".");
        currentDepOwner =
          dotIdx !== -1
            ? header
                .slice(dotIdx + 1)
                .trim()
                .replace(/^["']|["']$/g, "")
            : undefined;
        currentDep = {};
      } else if (header === "mixins") {
        currentSection = "mixins";
        currentMixin = {};
      } else {
        currentSection = "other";
      }
      continue;
    }

    // Standard table: [...]
    const stdTableMatch = /^\[\s*([^\]]+?)\s*\]$/.exec(commentFree);
    if (stdTableMatch) {
      flushMod();
      flushDep();
      flushMixin();
      currentSection = "other";
      continue;
    }

    // Key = Value
    const eqIdx = commentFree.indexOf("=");
    if (eqIdx === -1) {
      continue;
    }

    const key = commentFree.slice(0, eqIdx).trim();
    const rawVal = commentFree.slice(eqIdx + 1).trim();
    const val = unquoteTomlValue(rawVal);

    if (currentSection === "root") {
      if (key === "clientSideOnly" && val.toLowerCase() === "true") result.clientSideOnly = true;
      if (key === "serverSideOnly" && val.toLowerCase() === "true") result.serverSideOnly = true;
      if (key === "loaderVersion") result.loaderVersion = val;
    }
    if (currentMod) currentMod[key] = val;
    if (currentDep) currentDep[key] = val;
    if (currentMixin) currentMixin[key] = val;
  }

  flushMod();
  flushDep();
  flushMixin();

  return result;
}

function stripTomlComment(line: string): string {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
    } else if (ch === '"' && !inSingle && line[i - 1] !== "\\") {
      inDouble = !inDouble;
    } else if (ch === "#" && !inSingle && !inDouble) {
      return line.slice(0, i);
    }
  }
  return line;
}

function unquoteTomlValue(val: string): string {
  if (
    (val.startsWith('"') && val.endsWith('"')) ||
    (val.startsWith("'") && val.endsWith("'"))
  ) {
    return val.slice(1, -1).trim();
  }
  return val.trim();
}

export interface ParsedPluginYml {
  id: string;
  name: string;
  version: string;
  main?: string;
  authors: string[];
  /** Plugin names this plugin also answers to (Bukkit `provides`). */
  provides: string[];
  dependencies: Array<{
    modId: string;
    versionRange?: string;
    mandatory: boolean;
  }>;
}

/** The failsafe schema keeps plugin versions like 1.10 and IDs like "true" as strings. */
export function parsePluginYml(yamlContent: string): ParsedPluginYml {
  let data: unknown;
  try {
    const document = parseDocument(yamlContent, { schema: "failsafe", prettyErrors: false });
    if (document.errors.length || document.warnings.length) throw new Error("Invalid descriptor");
    data = document.toJS({ mapAsMap: true, maxAliasCount: 100 });
  } catch {
    throw new JarNotInspectedError("unsupported_format", "Plugin descriptor could not be read as unambiguous YAML.");
  }
  const text = (value: unknown) => typeof value === "string" ? value.trim() : "";
  const names = (value: unknown): string[] =>
    (Array.isArray(value) ? value : [value]).map(text).filter(Boolean);
  if (!(data instanceof Map) || !text(data.get("name"))) {
    throw new JarNotInspectedError("unsupported_format", "Plugin descriptor has no usable name.");
  }

  const name = text(data.get("name"));
  const required = new Map<string, boolean>();
  const add = (id: string, mandatory: boolean) => {
    if (id) required.set(id, mandatory || required.get(id) === true);
  };
  for (const id of names(data.get("depend"))) add(id, true);
  for (const id of names(data.get("softdepend"))) add(id, false);

  // A plugin needed at either Paper phase stays mandatory even if the other phase lists it as optional.
  const paper = data.get("dependencies");
  if (paper instanceof Map) {
    for (const phase of ["bootstrap", "server"]) {
      const declarations = paper.get(phase);
      if (!(declarations instanceof Map)) continue;
      for (const [id, options] of declarations) {
        const optional = options instanceof Map && text(options.get("required")).toLowerCase() === "false";
        add(text(id), !optional);
      }
    }
  }
  return {
    id: name,
    name,
    version: text(data.get("version")) || "1.0.0",
    main: text(data.get("main")) || undefined,
    authors: [...names(data.get("author")), ...names(data.get("authors"))],
    provides: names(data.get("provides")),
    dependencies: Array.from(required, ([modId, mandatory]) => ({ modId, mandatory })),
  };
}

// ============================================================================
// Mixin Extraction & Bytecode / Config Inspection
// ============================================================================

export interface ExtractedMixinInfo {
  mixinConfigs: string[];
  mixinTargets: string[];
  hasClientMixins: boolean;
  hasCommonOrServerMixins: boolean;
}

/**
 * Anything whose entries can be enumerated and read: a lazy {@link JarArchive} or a map of
 * already-inflated entries.
 */
export type JarEntrySource =
  | Map<string, Buffer>
  | Pick<JarArchive, "entryNames" | "has" | "read">;

/** A mixin config as declared by mod metadata, optionally restricted to one physical side. */
export interface DeclaredMixinConfig {
  config: string;
  environment?: "client" | "server" | "*";
}

interface EntryAccessor {
  names: readonly string[];
  has(name: string): boolean;
  read(name: string): Buffer | undefined;
}

function toEntryAccessor(source: JarEntrySource): EntryAccessor {
  if (source instanceof Map) {
    return {
      names: Array.from(source.keys()),
      has: (name) => source.has(name),
      read: (name) => source.get(name),
    };
  }
  return {
    names: source.entryNames,
    has: (name) => source.has(name),
    read: (name) => source.read(name),
  };
}

function stripJsonBom(text: string): string {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

function stringArray(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((v): v is string => typeof v === "string" && v.trim().length > 0)
    : [];
}

/**
 * Extracts Mixin configuration filenames and the classes they really target.
 *
 * Targets come only from the `@Mixin` annotation of each mixin class listed in a config
 * (see {@link parseMixinTargetsFromClass}). A mixin whose class is absent or unreadable
 * contributes no target - the mixin's own name is not a target.
 */
export function extractMixinsFromEntries(
  entries: JarEntrySource,
  declaredMixinConfigs: Array<string | DeclaredMixinConfig> = []
): ExtractedMixinInfo {
  const accessor = toEntryAccessor(entries);
  const configEnvironments = new Map<string, "client" | "server" | "*">();
  const mixinTargetsSet = new Set<string>();
  let hasClientMixins = false;
  let hasCommonOrServerMixins = false;

  for (const declared of declaredMixinConfigs) {
    const name = (typeof declared === "string" ? declared : declared.config)?.trim();
    if (!name) {
      continue;
    }
    const environment =
      typeof declared === "string" ? "*" : declared.environment ?? "*";
    const existing = configEnvironments.get(name);
    if (existing === undefined || existing === "*") {
      configEnvironments.set(name, environment);
    }
  }

  const resolveConfigEntry = (configPath: string): string | undefined => {
    if (accessor.has(configPath)) {
      return configPath;
    }
    const base = path.posix.basename(configPath);
    return accessor.names.find((k) => path.posix.basename(k) === base);
  };

  const declaredEntries = new Set<string>();
  for (const name of configEnvironments.keys()) {
    const resolved = resolveConfigEntry(name);
    if (resolved) {
      declaredEntries.add(resolved);
    }
  }

  for (const fileName of accessor.names) {
    const base = path.posix.basename(fileName);
    if (
      (/^[^/]+\.mixins\.json$/i.test(base) || /^mixins\.[^/]+\.json$/i.test(base)) &&
      !declaredEntries.has(fileName) &&
      !configEnvironments.has(fileName)
    ) {
      configEnvironments.set(fileName, "*");
    }
  }

  let classBudgetExhausted = false;

  for (const [configPath, environment] of configEnvironments.entries()) {
    const resolved = resolveConfigEntry(configPath);
    let parsed: Record<string, unknown> | null = null;
    if (resolved) {
      const buf = accessor.read(resolved);
      try {
        const value: unknown = buf
          ? JSON.parse(stripJsonBom(buf.toString("utf8")))
          : null;
        parsed =
          value && typeof value === "object" && !Array.isArray(value)
            ? (value as Record<string, unknown>)
            : null;
      } catch {
        // Malformed mixin JSON: keep the config listed, read no targets from it.
        parsed = null;
      }
    }

    const commonMixins = stringArray(parsed?.mixins);
    const clientMixins = stringArray(parsed?.client);
    const serverMixins = stringArray(parsed?.server);

    if (environment === "client") {
      // The whole config is only applied on the client, whatever arrays it uses.
      hasClientMixins = true;
    } else if (!parsed) {
      // Declared but unreadable: a config without a client restriction is common-side.
      hasCommonOrServerMixins = true;
    } else {
      if (clientMixins.length > 0) {
        hasClientMixins = true;
      }
      if (commonMixins.length > 0 || serverMixins.length > 0) {
        hasCommonOrServerMixins = true;
      }
    }

    if (!parsed || classBudgetExhausted) {
      continue;
    }

    const pkg = typeof parsed.package === "string" ? parsed.package.trim() : "";
    for (const item of [...commonMixins, ...clientMixins, ...serverMixins]) {
      const classRelPath = `${pkg ? `${pkg.replace(/\./g, "/")}/` : ""}${item
        .trim()
        .replace(/\./g, "/")}.class`;
      if (!accessor.has(classRelPath)) {
        continue;
      }
      let classBuf: Buffer | undefined;
      try {
        classBuf = accessor.read(classRelPath);
      } catch (err) {
        if (err instanceof JarNotInspectedError) {
          // Targets are informational; running out of budget just ends target collection.
          classBudgetExhausted = true;
          break;
        }
        throw err;
      }
      if (!classBuf) {
        continue;
      }
      for (const target of parseMixinTargetsFromClass(classBuf)) {
        const normalized = normalizeMixinTarget(target);
        if (normalized) {
          mixinTargetsSet.add(normalized);
        }
      }
    }
  }

  return {
    mixinConfigs: Array.from(configEnvironments.keys()),
    mixinTargets: Array.from(mixinTargetsSet),
    hasClientMixins,
    hasCommonOrServerMixins,
  };
}

function normalizeMixinTarget(target: string): string {
  return target
    .trim()
    .replace(/^L(.+);$/, "$1")
    .replace(/\//g, ".");
}

const MIXIN_ANNOTATION_DESCRIPTOR = "Lorg/spongepowered/asm/mixin/Mixin;";
const MAX_ANNOTATION_DEPTH = 16;

/**
 * Reads the targets of a mixin class from its `@Mixin` annotation.
 *
 * `@Mixin(Foo.class)` is stored in the class file's `RuntimeInvisibleAnnotations` attribute as
 * an annotation of type `Lorg/spongepowered/asm/mixin/Mixin;` whose `value` element is an
 * array of class constants and whose `targets` element is an array of strings. This walks
 * exactly that structure (constant pool -> skip fields and methods -> class attributes), so
 * field, method and local-variable types that merely mention Minecraft classes are not targets.
 *
 * Returns internal or dotted class names as written. Any malformed or truncated class yields
 * an empty list; this never throws.
 */
export function parseMixinTargetsFromClass(classBuf: Buffer): string[] {
  try {
    if (classBuf.length < 10 || classBuf.readUInt32BE(0) !== 0xcafebabe) {
      return [];
    }
    let p = 8;
    const poolCount = classBuf.readUInt16BE(p);
    p += 2;
    const utf8 = new Map<number, string>();
    for (let i = 1; i < poolCount; i++) {
      const tag = classBuf.readUInt8(p);
      switch (tag) {
        case 1: {
          const len = classBuf.readUInt16BE(p + 1);
          if (p + 3 + len > classBuf.length) {
            return [];
          }
          utf8.set(i, classBuf.toString("utf8", p + 3, p + 3 + len));
          p += 3 + len;
          break;
        }
        case 3:
        case 4:
        case 9:
        case 10:
        case 11:
        case 12:
        case 17:
        case 18:
          p += 5;
          break;
        case 5:
        case 6:
          p += 9;
          i++; // long and double occupy two constant-pool slots
          break;
        case 7:
        case 8:
        case 16:
        case 19:
        case 20:
          p += 3;
          break;
        case 15:
          p += 4;
          break;
        default:
          return [];
      }
    }

    p += 6; // access_flags, this_class, super_class
    p += 2 + 2 * classBuf.readUInt16BE(p); // interfaces

    const skipMembers = (): void => {
      const count = classBuf.readUInt16BE(p);
      p += 2;
      for (let m = 0; m < count; m++) {
        p += 6; // access_flags, name_index, descriptor_index
        const attributeCount = classBuf.readUInt16BE(p);
        p += 2;
        for (let a = 0; a < attributeCount; a++) {
          p += 6 + classBuf.readUInt32BE(p + 2);
        }
      }
    };
    skipMembers(); // fields
    skipMembers(); // methods

    const targets: string[] = [];

    const readElementValue = (collect: boolean, depth: number): void => {
      if (depth > MAX_ANNOTATION_DEPTH) {
        throw new RangeError("annotation nesting too deep");
      }
      const tag = String.fromCharCode(classBuf.readUInt8(p));
      p += 1;
      if (tag === "c" || tag === "s") {
        const value = utf8.get(classBuf.readUInt16BE(p));
        p += 2;
        if (collect && value) {
          targets.push(value);
        }
      } else if (tag === "e") {
        p += 4;
      } else if (tag === "@") {
        readAnnotation(false, depth + 1);
      } else if (tag === "[") {
        const count = classBuf.readUInt16BE(p);
        p += 2;
        for (let v = 0; v < count; v++) {
          readElementValue(collect, depth + 1);
        }
      } else {
        p += 2; // primitive constant
      }
    };

    const readAnnotation = (topLevel: boolean, depth: number): void => {
      const type = utf8.get(classBuf.readUInt16BE(p));
      p += 2;
      const pairCount = classBuf.readUInt16BE(p);
      p += 2;
      const isMixin = topLevel && type === MIXIN_ANNOTATION_DESCRIPTOR;
      for (let n = 0; n < pairCount; n++) {
        const name = utf8.get(classBuf.readUInt16BE(p));
        p += 2;
        readElementValue(isMixin && (name === "value" || name === "targets"), depth);
      }
    };

    const attributeCount = classBuf.readUInt16BE(p);
    p += 2;
    for (let a = 0; a < attributeCount; a++) {
      const name = utf8.get(classBuf.readUInt16BE(p));
      const length = classBuf.readUInt32BE(p + 2);
      const end = p + 6 + length;
      if (end > classBuf.length) {
        return [];
      }
      p += 6;
      if (
        name === "RuntimeInvisibleAnnotations" ||
        name === "RuntimeVisibleAnnotations"
      ) {
        const annotationCount = classBuf.readUInt16BE(p);
        p += 2;
        for (let n = 0; n < annotationCount; n++) {
          readAnnotation(true, 0);
        }
      }
      p = end;
    }
    return targets;
  } catch {
    // Out-of-bounds reads on a truncated or hostile class file land here.
    return [];
  }
}

export interface CreateMockMixinClassOptions {
  /** Internal or dotted name of the mixin class itself. */
  className: string;
  /** `@Mixin(X.class)` class-literal targets (internal or dotted names). */
  targets?: string[];
  /** `@Mixin(targets = "...")` string targets, written verbatim. */
  stringTargets?: string[];
  /** Field descriptors (e.g. `Lnet/minecraft/server/MinecraftServer;`) that are NOT mixin targets. */
  fieldDescriptors?: string[];
}

/**
 * Builds a minimal but structurally real Java class file carrying an `@Mixin` annotation,
 * for tests and fixtures (companion to {@link createMockJarBuffer}).
 */
export function createMockMixinClassBuffer(options: CreateMockMixinClassOptions): Buffer {
  const pool: Buffer[] = [];
  const addUtf8 = (text: string): number => {
    const bytes = Buffer.from(text, "utf8");
    const entry = Buffer.alloc(3 + bytes.length);
    entry.writeUInt8(1, 0);
    entry.writeUInt16BE(bytes.length, 1);
    bytes.copy(entry, 3);
    pool.push(entry);
    return pool.length;
  };
  const addClass = (nameIndex: number): number => {
    const entry = Buffer.alloc(3);
    entry.writeUInt8(7, 0);
    entry.writeUInt16BE(nameIndex, 1);
    pool.push(entry);
    return pool.length;
  };
  const u2 = (value: number): Buffer => {
    const b = Buffer.alloc(2);
    b.writeUInt16BE(value, 0);
    return b;
  };
  const u4 = (value: number): Buffer => {
    const b = Buffer.alloc(4);
    b.writeUInt32BE(value, 0);
    return b;
  };
  const internal = (name: string): string => name.replace(/\./g, "/");

  const thisClass = addClass(addUtf8(internal(options.className)));
  const superClass = addClass(addUtf8("java/lang/Object"));
  const attributeName = addUtf8("RuntimeInvisibleAnnotations");
  const mixinType = addUtf8(MIXIN_ANNOTATION_DESCRIPTOR);
  const valueName = addUtf8("value");
  const targetsName = addUtf8("targets");
  const classTargets = (options.targets ?? []).map((t) => addUtf8(`L${internal(t)};`));
  const stringTargets = (options.stringTargets ?? []).map((t) => addUtf8(t));
  const fields = (options.fieldDescriptors ?? []).map(
    (descriptor, i) => [addUtf8(`shadow$${i}`), addUtf8(descriptor)] as const
  );

  const pairs: Buffer[] = [];
  if (classTargets.length > 0) {
    pairs.push(
      Buffer.concat([
        u2(valueName),
        Buffer.from("["),
        u2(classTargets.length),
        ...classTargets.map((index) => Buffer.concat([Buffer.from("c"), u2(index)])),
      ])
    );
  }
  if (stringTargets.length > 0) {
    pairs.push(
      Buffer.concat([
        u2(targetsName),
        Buffer.from("["),
        u2(stringTargets.length),
        ...stringTargets.map((index) => Buffer.concat([Buffer.from("s"), u2(index)])),
      ])
    );
  }
  const annotations = Buffer.concat([u2(1), u2(mixinType), u2(pairs.length), ...pairs]);

  return Buffer.concat([
    Buffer.from([0xca, 0xfe, 0xba, 0xbe]),
    u2(0),
    u2(52),
    u2(pool.length + 1),
    ...pool,
    u2(0x0421), // public abstract super
    u2(thisClass),
    u2(superClass),
    u2(0), // interfaces
    u2(fields.length),
    ...fields.map(([name, descriptor]) =>
      Buffer.concat([u2(0x0002), u2(name), u2(descriptor), u2(0)])
    ),
    u2(0), // methods
    u2(1), // class attributes
    u2(attributeName),
    u4(annotations.length),
    annotations,
  ]);
}

// ============================================================================
// Environment Classification
// ============================================================================

/**
 * Decides which physical side a mod belongs on.
 *
 * Order of authority:
 * 1. What the mod's own metadata declares (`explicitEnvironment`) - always wins.
 * 2. The curated client-only ID lists, for mods that declare nothing.
 * 3. Structural evidence: a Fabric/Quilt mod with no common entrypoint whose only code hooks
 *    are client-side; or a mod every one of whose classes references client-only Minecraft
 *    packages. A `client` path segment alone is not evidence, and a common ("main")
 *    entrypoint rules client-only out.
 */
export function classifyModEnvironment(params: {
  modId: string;
  explicitEnvironment?: ModEnvironment;
  entries: JarEntrySource;
  mixinInfo: ExtractedMixinInfo;
  loader: ModOrPluginMetadata["loader"];
  /** Fabric `main`/`server` or Quilt `init`/`server_init` entrypoint present. */
  hasCommonEntrypoint?: boolean;
  /** Fabric `client` or Quilt `client_init` entrypoint present. */
  hasClientEntrypoint?: boolean;
}): ModEnvironment {
  const normalizedId = params.modId.toLowerCase().trim();

  if (params.explicitEnvironment && params.explicitEnvironment !== "unknown") {
    return params.explicitEnvironment;
  }

  if (
    STRICT_CLIENT_ONLY_MOD_IDS.has(normalizedId) ||
    KNOWN_CLIENT_ONLY_MOD_IDS.has(normalizedId)
  ) {
    return "client_only";
  }

  if (params.loader === "paper") {
    return "server_only";
  }

  if (params.hasCommonEntrypoint) {
    return params.loader === "generic" ? "unknown" : "both";
  }

  // Fabric/Quilt declare their hooks: only client hooks and no common ones means client-only.
  // Forge always has a common @Mod entry class, so mixin sides say nothing there.
  if (
    (params.loader === "fabric" || params.loader === "quilt") &&
    !params.mixinInfo.hasCommonOrServerMixins &&
    (params.hasClientEntrypoint || params.mixinInfo.hasClientMixins)
  ) {
    return "client_only";
  }

  // Content heuristic: every class references client-only Minecraft packages. Stops at the
  // first class that does not, so ordinary two-sided mods cost one or two small inflates.
  const accessor = toEntryAccessor(params.entries);
  let scannedClasses = 0;
  let scannedBytes = 0;
  let everyClassIsClient = true;
  let conclusive = true;

  for (const entryPath of accessor.names) {
    if (!entryPath.toLowerCase().endsWith(".class")) {
      continue;
    }
    let entryBuf: Buffer | undefined;
    try {
      entryBuf = accessor.read(entryPath);
    } catch (err) {
      if (err instanceof JarNotInspectedError) {
        conclusive = false;
        break;
      }
      throw err;
    }
    if (!entryBuf) {
      // A missing class prevents us from claiming that every class is client-only.
      conclusive = false;
      break;
    }
    scannedClasses++;
    scannedBytes += entryBuf.length;
    const contentLatin1 = entryBuf.toString("latin1");
    if (
      !contentLatin1.includes("net/minecraft/client/") &&
      !contentLatin1.includes("com/mojang/blaze3d/")
    ) {
      everyClassIsClient = false;
      break;
    }
    if (scannedBytes > MAX_JAR_CLASS_SCAN_BYTES) {
      conclusive = false;
      break;
    }
  }

  if (scannedClasses > 0 && everyClassIsClient && conclusive) {
    return "client_only";
  }

  if (
    params.loader === "forge" ||
    params.loader === "neoforge" ||
    params.loader === "fabric" ||
    params.loader === "quilt"
  ) {
    return "both";
  }

  return "unknown";
}

// ============================================================================
// Aliases, bundled mods and Jar-in-Jar
// ============================================================================

type ProvidedMod = NonNullable<ModOrPluginMetadata["providedMods"]>[number];

interface NestedJarBudget {
  remainingBytes: number;
  remainingJars: number;
}

function isNonEmpty(value: unknown): boolean {
  return Array.isArray(value) ? value.length > 0 : Boolean(value);
}

function addProvidedMod(
  out: ProvidedMod[],
  primaryId: string,
  id: string,
  version: string,
  source: ProvidedMod["source"]
): void {
  const trimmed = id.trim();
  if (!trimmed || trimmed.toLowerCase() === primaryId.toLowerCase()) {
    return;
  }
  if (
    out.some(
      (p) => p.id.toLowerCase() === trimmed.toLowerCase() && p.version === version
    )
  ) {
    return;
  }
  out.push({ id: trimmed, version, source });
}

function resolveForgeVersion(
  rawVersion: string | undefined,
  manifestAttrs: Record<string, string>,
  fileName: string
): string {
  let version = rawVersion || "1.0.0";
  if (version.includes("${file.jarVersion}")) {
    version =
      manifestAttrs["Implementation-Version"] ||
      inferVersionFromFileName(fileName) ||
      "1.0.0";
  }
  return version;
}

function readManifestAttributes(archive: JarArchive): Record<string, string> {
  const manifestBuf = archive.read("META-INF/MANIFEST.MF");
  return manifestBuf ? parseManifestMf(manifestBuf.toString("utf8")) : {};
}

/** Fabric `provides: ["id", ...]`. */
function fabricProvidedIds(fabricJson: Record<string, unknown>): string[] {
  return stringArray(fabricJson.provides);
}

/** Fabric `jars: [{ "file": "META-INF/jars/x.jar" }]`. */
function fabricNestedJarPaths(fabricJson: Record<string, unknown>): string[] {
  if (!Array.isArray(fabricJson.jars)) {
    return [];
  }
  const paths: string[] = [];
  for (const jar of fabricJson.jars) {
    if (typeof jar === "string") {
      paths.push(jar);
    } else if (jar && typeof jar === "object" && typeof (jar as { file?: unknown }).file === "string") {
      paths.push((jar as { file: string }).file);
    }
  }
  return paths;
}

/** Quilt `quilt_loader.provides: ["id" | { "id": "...", "version": "..." }]`. */
/** Translate Quilt's nested any/all version expressions to the union syntax used by the resolver.
 * https://github.com/QuiltMC/rfcs/blob/main/specification/0002-quilt.mod.json.md
 * Stop on unknown syntax or excessive expansion rather than enforcing a partial constraint.
 */
function quiltAlternatives(value: unknown, depth = 0): string[] | undefined {
  if (depth > 12) return undefined;
  if (typeof value === "string") {
    const token = value.trim();
    if (!token || token.includes("||") || token.length > 1024) return undefined;
    return [/^\d+(?:\.\d+)*$/.test(token) ? "^" + token : token];
  }
  if (!value || typeof value !== "object") return undefined;
  const keys = Object.keys(value);
  const mode = Array.isArray(value) ? "any" : keys.length === 1 ? keys[0] : "";
  if (mode !== "all" && mode !== "any") return undefined;
  const items = Array.isArray(value) ? value : (value as Record<string, unknown>)[mode];
  if (!Array.isArray(items) || !items.length || items.length > 128) return undefined;
  let alternatives: string[] = mode === "any" ? [] : [""];
  for (const item of items) {
    const nested = quiltAlternatives(item, depth + 1);
    if (!nested) return undefined;
    if (mode === "any") {
      alternatives.push(...nested);
    } else {
      if (alternatives.length * nested.length > 128) return undefined;
      alternatives = alternatives.flatMap((prefix) => nested.map((next) => (prefix + " " + next).trim()));
    }
    if (alternatives.length > 128 || alternatives.join(" || ").length > 16384) return undefined;
  }
  return alternatives;
}

function quiltProvided(qLoader: Record<string, unknown>): Array<{ id: string; version?: string }> {
  if (!Array.isArray(qLoader.provides)) {
    return [];
  }
  const out: Array<{ id: string; version?: string }> = [];
  for (const item of qLoader.provides) {
    if (typeof item === "string") {
      out.push({ id: item });
    } else if (item && typeof item === "object" && typeof (item as { id?: unknown }).id === "string") {
      const version = (item as { version?: unknown }).version;
      out.push({
        id: (item as { id: string }).id,
        version: typeof version === "string" ? version : undefined,
      });
    }
  }
  return out;
}

/** Forge / NeoForge Jar-in-Jar manifest: `META-INF/jarjar/metadata.json` -> `jars[].path`. */
function forgeNestedJarPaths(archive: JarArchive): string[] {
  const buf = archive.read("META-INF/jarjar/metadata.json");
  if (!buf) {
    return [];
  }
  try {
    const parsed = JSON.parse(stripJsonBom(buf.toString("utf8"))) as { jars?: unknown };
    if (!Array.isArray(parsed.jars)) {
      return [];
    }
    return parsed.jars
      .map((jar) => (jar && typeof jar === "object" ? (jar as { path?: unknown }).path : undefined))
      .filter((p): p is string => typeof p === "string" && p.trim().length > 0);
  } catch {
    return [];
  }
}

function parseJsonObject(buf: Buffer): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(stripJsonBom(buf.toString("utf8")));
    return value && typeof value === "object" && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

/**
 * Reads just enough of a nested JAR to know which mod IDs it contributes and which further
 * JARs it nests. A nested library without mod metadata contributes nothing.
 */
function readNestedModIdentity(
  archive: JarArchive,
  fileName: string
): { mods: Array<{ id: string; version: string }>; nestedPaths: string[] } {
  const mods: Array<{ id: string; version: string }> = [];
  const nestedPaths: string[] = [];

  const tomlBuf =
    archive.read("META-INF/neoforge.mods.toml") ?? archive.read("META-INF/mods.toml");
  if (tomlBuf) {
    const manifestAttrs = readManifestAttributes(archive);
    for (const mod of parseModsToml(tomlBuf.toString("utf8")).mods) {
      mods.push({
        id: mod.modId,
        version: resolveForgeVersion(mod.version, manifestAttrs, fileName),
      });
    }
    nestedPaths.push(...forgeNestedJarPaths(archive));
    return { mods, nestedPaths };
  }

  const fabricBuf = archive.read("fabric.mod.json");
  const fabricJson = fabricBuf ? parseJsonObject(fabricBuf) : null;
  if (fabricJson && typeof fabricJson.id === "string" && fabricJson.id.trim()) {
    const version =
      typeof fabricJson.version === "string" && fabricJson.version.trim()
        ? fabricJson.version.trim()
        : "1.0.0";
    mods.push({ id: fabricJson.id.trim(), version });
    for (const alias of fabricProvidedIds(fabricJson)) {
      mods.push({ id: alias, version });
    }
    nestedPaths.push(...fabricNestedJarPaths(fabricJson));
    return { mods, nestedPaths };
  }

  const quiltBuf = archive.read("quilt.mod.json");
  const quiltJson = quiltBuf ? parseJsonObject(quiltBuf) : null;
  const qLoader =
    quiltJson?.quilt_loader && typeof quiltJson.quilt_loader === "object"
      ? (quiltJson.quilt_loader as Record<string, unknown>)
      : null;
  if (qLoader && typeof qLoader.id === "string" && qLoader.id.trim()) {
    const version =
      typeof qLoader.version === "string" && qLoader.version.trim()
        ? qLoader.version.trim()
        : "1.0.0";
    mods.push({ id: qLoader.id.trim(), version });
    for (const alias of quiltProvided(qLoader)) {
      mods.push({ id: alias.id, version: alias.version ?? version });
    }
    nestedPaths.push(...stringArray(qLoader.jars));
  }
  return { mods, nestedPaths };
}

/**
 * Registers the mods bundled inside `archive` (Jar-in-Jar) as provided by the top-level file.
 * Bounded by {@link MAX_NESTED_JAR_DEPTH}, {@link MAX_NESTED_JARS} and a byte budget shared by
 * every nesting level. A nested JAR that is unreadable, oversized or not a mod is skipped: it
 * can never fail, or be blamed on, its parent.
 */
function collectNestedMods(
  archive: JarArchive,
  nestedPaths: string[],
  depth: number,
  budget: NestedJarBudget,
  primaryId: string,
  out: ProvidedMod[]
): void {
  if (depth > MAX_NESTED_JAR_DEPTH) {
    return;
  }
  for (const rawPath of nestedPaths) {
    if (budget.remainingJars <= 0) {
      return;
    }
    const nestedPath = rawPath.replace(/\\/g, "/").replace(/^\/+/, "");
    const meta = archive.entry(nestedPath);
    if (!meta || meta.uncompressedSize > budget.remainingBytes) {
      continue;
    }
    budget.remainingJars--;
    try {
      // The immutable central-directory index already confirmed this entry above.
      const bytes = archive.read(nestedPath)!;
      budget.remainingBytes -= bytes.length;
      const nested = openJarArchive(
        bytes,
        `${archive.filePath || "archive"}!/${nestedPath}`
      );
      const identity = readNestedModIdentity(nested, path.posix.basename(nestedPath));
      for (const mod of identity.mods) {
        addProvidedMod(out, primaryId, mod.id, mod.version, "nested_jar");
      }
      collectNestedMods(nested, identity.nestedPaths, depth + 1, budget, primaryId, out);
    } catch (err) {
      if (err instanceof JarNotInspectedError || err instanceof CorruptJarError) {
        continue;
      }
      throw err;
    }
  }
}

function newNestedJarBudget(): NestedJarBudget {
  return {
    remainingBytes: MAX_NESTED_JAR_TOTAL_BYTES,
    remainingJars: MAX_NESTED_JARS,
  };
}

// ============================================================================
// Main JAR Inspector
// ============================================================================

/**
 * Inspects an in-memory JAR Buffer and extracts full ModOrPluginMetadata.
 *
 * Only the central directory is parsed up front; metadata files, mixin configs, the mixin
 * classes they list and bundled JARs are inflated on demand. Assets are never inflated.
 *
 * Throws `CorruptJarError` for a damaged archive and `JarNotInspectedError` when the archive
 * is merely over a `MAX_JAR_*` budget or uses an unsupported ZIP feature.
 */
export function inspectJarBuffer(
  buffer: Buffer,
  filePath: string = "mock-mod.jar"
): ModOrPluginMetadata {
  const archive = openJarArchive(buffer, filePath);

  const sha256 = crypto.createHash("sha256").update(buffer).digest("hex");
  const sha512 = crypto.createHash("sha512").update(buffer).digest("hex");
  const fileName = path.basename(filePath);
  const sizeBytes = buffer.length;

  const manifestAttrs = readManifestAttributes(archive);
  const manifestMixins = manifestAttrs["MixinConfigs"]
    ? manifestAttrs["MixinConfigs"]
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean)
    : [];

  const provided: ProvidedMod[] = [];
  const providedOrUndefined = (): ProvidedMod[] | undefined =>
    provided.length > 0 ? provided : undefined;

  // 1. Check NeoForge (`META-INF/neoforge.mods.toml`) or Forge (`META-INF/mods.toml`)
  const neoforgeTomlBuf = archive.read("META-INF/neoforge.mods.toml");
  const forgeTomlBuf = neoforgeTomlBuf ? undefined : archive.read("META-INF/mods.toml");

  if (neoforgeTomlBuf || forgeTomlBuf) {
    const isNeoForge = Boolean(neoforgeTomlBuf);
    const tomlText = (neoforgeTomlBuf ?? forgeTomlBuf)!.toString("utf8");
    const parsedToml = parseModsToml(tomlText);
    const primaryMod = parsedToml.mods[0];
    const modId = primaryMod?.modId || inferIdFromFileName(fileName);
    const version = resolveForgeVersion(primaryMod?.version, manifestAttrs, fileName);

    const name = primaryMod?.displayName || modId;
    const authors = primaryMod?.authors;

    // Detect if mods.toml actually targets neoforge via dependencies
    const dependsOnNeoForge = parsedToml.dependencies.some(
      (d) => d.modId.toLowerCase() === "neoforge"
    );
    const loader: ModOrPluginMetadata["loader"] =
      isNeoForge || dependsOnNeoForge ? "neoforge" : "forge";

    const mixinInfo = extractMixinsFromEntries(archive, [
      ...manifestMixins,
      ...parsedToml.mixins,
    ]);

    // Only the primary mod's own declaration or a root-level declaration counts. A secondary
    // bundled [[mods]] entry with clientSideOnly=true must not taint the whole JAR.
    let explicitEnv: ModEnvironment | undefined;
    if (primaryMod?.clientSideOnly ?? parsedToml.clientSideOnly) {
      explicitEnv = "client_only";
    } else if (primaryMod?.serverSideOnly ?? parsedToml.serverSideOnly) {
      explicitEnv = "server_only";
    }

    const environment = classifyModEnvironment({
      modId,
      explicitEnvironment: explicitEnv,
      entries: archive,
      mixinInfo,
      loader,
    });

    const dependencies: ModOrPluginMetadata["dependencies"] = parsedToml.dependencies.map(
      (d) => ({
        modId: d.modId,
        versionRange: d.versionRange,
        mandatory: d.mandatory,
        ...(d.incompatible ? { incompatible: true } : {}),
        ...(d.side === "CLIENT"
          ? { side: "client" as const }
          : d.side === "SERVER"
            ? { side: "server" as const }
            : {}),
      })
    );

    // Every further [[mods]] entry is a mod this same file supplies.
    for (const extra of parsedToml.mods.slice(1)) {
      addProvidedMod(
        provided,
        modId,
        extra.modId,
        resolveForgeVersion(extra.version, manifestAttrs, fileName),
        "bundled_mod"
      );
    }
    collectNestedMods(archive, forgeNestedJarPaths(archive), 1, newNestedJarBudget(), modId, provided);

    return {
      id: modId,
      name,
      version,
      fileName,
      filePath,
      sizeBytes,
      sha256,
      sha512,
      loader,
      environment,
      dependencies,
      providedMods: providedOrUndefined(),
      mixins: mixinInfo.mixinConfigs,
      mixinTargets: mixinInfo.mixinTargets,
      authors,
    };
  }

  // 2. Check Fabric (`fabric.mod.json`)
  const fabricBuf = archive.read("fabric.mod.json");
  if (fabricBuf) {
    const fabricJson = parseJsonObject(fabricBuf);
    if (!fabricJson) throw new CorruptJarError("Invalid JSON object in fabric.mod.json", filePath);

    const modId =
      typeof fabricJson.id === "string" && fabricJson.id.trim()
        ? fabricJson.id.trim()
        : inferIdFromFileName(fileName);
    const name =
      typeof fabricJson.name === "string" && fabricJson.name.trim()
        ? fabricJson.name.trim()
        : modId;
    const version =
      typeof fabricJson.version === "string" && fabricJson.version.trim()
        ? fabricJson.version.trim()
        : "1.0.0";

    // A bare string is a common (both-sides) config; only `{ "environment": "client" }`
    // restricts a config to the client.
    const declaredMixins: Array<string | DeclaredMixinConfig> = [...manifestMixins];
    if (Array.isArray(fabricJson.mixins)) {
      for (const m of fabricJson.mixins) {
        if (typeof m === "string") {
          declaredMixins.push(m);
        } else if (m && typeof m === "object") {
          const mObj = m as Record<string, unknown>;
          if (typeof mObj.config === "string") {
            declaredMixins.push({
              config: mObj.config,
              environment:
                mObj.environment === "client"
                  ? "client"
                  : mObj.environment === "server"
                    ? "server"
                    : "*",
            });
          }
        }
      }
    }

    const entrypoints =
      fabricJson.entrypoints && typeof fabricJson.entrypoints === "object"
        ? (fabricJson.entrypoints as Record<string, unknown>)
        : {};

    // An omitted `environment` means "*" in the Fabric schema, but only a written-out value
    // counts as the mod's own declaration.
    let explicitEnv: ModEnvironment | undefined;
    if (fabricJson.environment === "client") {
      explicitEnv = "client_only";
    } else if (fabricJson.environment === "server") {
      explicitEnv = "server_only";
    } else if (fabricJson.environment === "*") {
      explicitEnv = "both";
    }

    const mixinInfo = extractMixinsFromEntries(archive, declaredMixins);
    const environment = classifyModEnvironment({
      modId,
      explicitEnvironment: explicitEnv,
      entries: archive,
      mixinInfo,
      loader: "fabric",
      hasCommonEntrypoint: isNonEmpty(entrypoints.main) || isNonEmpty(entrypoints.server),
      hasClientEntrypoint: isNonEmpty(entrypoints.client),
    });

    const dependencies: ModOrPluginMetadata["dependencies"] = [];
    if (fabricJson.depends && typeof fabricJson.depends === "object") {
      for (const [depId, rangeVal] of Object.entries(
        fabricJson.depends as Record<string, unknown>
      )) {
        const versionRange = Array.isArray(rangeVal)
          ? rangeVal.join(" || ")
          : typeof rangeVal === "string"
            ? rangeVal
            : undefined;
        dependencies.push({
          modId: depId,
          versionRange,
          mandatory: true,
        });
      }
    }
    if (fabricJson.recommends && typeof fabricJson.recommends === "object") {
      for (const [depId, rangeVal] of Object.entries(
        fabricJson.recommends as Record<string, unknown>
      )) {
        const versionRange = Array.isArray(rangeVal)
          ? rangeVal.join(" || ")
          : typeof rangeVal === "string"
            ? rangeVal
            : undefined;
        dependencies.push({
          modId: depId,
          versionRange,
          mandatory: false,
        });
      }
    }

    const authors: string[] = [];
    if (Array.isArray(fabricJson.authors)) {
      for (const a of fabricJson.authors) {
        if (typeof a === "string") {
          authors.push(a);
        } else if (a && typeof a === "object" && typeof (a as { name?: unknown }).name === "string") {
          authors.push((a as { name: string }).name);
        }
      }
    }

    for (const alias of fabricProvidedIds(fabricJson)) {
      addProvidedMod(provided, modId, alias, version, "provides");
    }
    collectNestedMods(archive, fabricNestedJarPaths(fabricJson), 1, newNestedJarBudget(), modId, provided);

    return {
      id: modId,
      name,
      version,
      fileName,
      filePath,
      sizeBytes,
      sha256,
      sha512,
      loader: "fabric",
      environment,
      dependencies,
      providedMods: providedOrUndefined(),
      mixins: mixinInfo.mixinConfigs,
      mixinTargets: mixinInfo.mixinTargets,
      authors: authors.length > 0 ? authors : undefined,
    };
  }

  // 3. Check Quilt (`quilt.mod.json`)
  const quiltBuf = archive.read("quilt.mod.json");
  if (quiltBuf) {
    const quiltJson = parseJsonObject(quiltBuf);
    if (!quiltJson) throw new CorruptJarError("Invalid JSON object in quilt.mod.json", filePath);

    const qLoader =
      quiltJson.quilt_loader && typeof quiltJson.quilt_loader === "object"
        ? (quiltJson.quilt_loader as Record<string, unknown>)
        : {};
    const qMeta =
      qLoader.metadata && typeof qLoader.metadata === "object"
        ? (qLoader.metadata as Record<string, unknown>)
        : {};

    const modId =
      typeof qLoader.id === "string" && qLoader.id.trim()
        ? qLoader.id.trim()
        : inferIdFromFileName(fileName);
    const name =
      typeof qMeta.name === "string" && qMeta.name.trim()
        ? qMeta.name.trim()
        : modId;
    const version =
      typeof qLoader.version === "string" && qLoader.version.trim()
        ? qLoader.version.trim()
        : "1.0.0";

    const declaredMixins: Array<string | DeclaredMixinConfig> = [...manifestMixins];
    if (typeof quiltJson.mixin === "string") {
      declaredMixins.push(quiltJson.mixin);
    } else if (Array.isArray(quiltJson.mixin)) {
      for (const m of quiltJson.mixin) {
        if (typeof m === "string") {
          declaredMixins.push(m);
        } else if (m && typeof m === "object" && typeof (m as { config?: unknown }).config === "string") {
          const env = (m as { environment?: unknown }).environment;
          declaredMixins.push({
            config: (m as { config: string }).config,
            environment:
              env === "client"
                ? "client"
                : env === "dedicated_server" || env === "server"
                  ? "server"
                  : "*",
          });
        }
      }
    }

    const mcBlock =
      quiltJson.minecraft && typeof quiltJson.minecraft === "object"
        ? (quiltJson.minecraft as Record<string, unknown>)
        : {};
    let explicitEnv: ModEnvironment | undefined;
    if (mcBlock.environment === "client") {
      explicitEnv = "client_only";
    } else if (
      mcBlock.environment === "dedicated_server" ||
      mcBlock.environment === "server"
    ) {
      explicitEnv = "server_only";
    } else if (mcBlock.environment === "*") {
      explicitEnv = "both";
    }

    const qEntrypoints =
      qLoader.entrypoints && typeof qLoader.entrypoints === "object"
        ? (qLoader.entrypoints as Record<string, unknown>)
        : {};

    const mixinInfo = extractMixinsFromEntries(archive, declaredMixins);
    const environment = classifyModEnvironment({
      modId,
      explicitEnvironment: explicitEnv,
      entries: archive,
      mixinInfo,
      loader: "quilt",
      hasCommonEntrypoint:
        isNonEmpty(qEntrypoints.init) ||
        isNonEmpty(qEntrypoints.main) ||
        isNonEmpty(qEntrypoints.server_init) ||
        isNonEmpty(qEntrypoints.server),
      hasClientEntrypoint:
        isNonEmpty(qEntrypoints.client_init) || isNonEmpty(qEntrypoints.client),
    });

    const dependencies: ModOrPluginMetadata["dependencies"] = [];
    if (Array.isArray(qLoader.depends)) {
      for (const dep of qLoader.depends) {
        if (typeof dep === "string") {
          dependencies.push({ modId: dep, mandatory: true });
        } else if (dep && typeof dep === "object") {
          const dObj = dep as Record<string, unknown>;
          if (typeof dObj.id === "string") {
            dependencies.push({
              modId: dObj.id,
              versionRange: quiltAlternatives(dObj.versions)?.join(" || "),
              mandatory: dObj.optional !== true,
            });
          }
        }
      }
    }

    const authors =
      qMeta.contributors && typeof qMeta.contributors === "object"
        ? Object.keys(qMeta.contributors as Record<string, unknown>)
        : undefined;

    for (const alias of quiltProvided(qLoader)) {
      addProvidedMod(provided, modId, alias.id, alias.version ?? version, "provides");
    }
    collectNestedMods(archive, stringArray(qLoader.jars), 1, newNestedJarBudget(), modId, provided);

    return {
      id: modId,
      name,
      version,
      fileName,
      filePath,
      sizeBytes,
      sha256,
      sha512,
      loader: "quilt",
      environment,
      dependencies,
      providedMods: providedOrUndefined(),
      mixins: mixinInfo.mixinConfigs,
      mixinTargets: mixinInfo.mixinTargets,
      authors,
    };
  }

  // 4. Check Paper / Spigot (`paper-plugin.yml` or `plugin.yml`)
  const paperPluginBuf =
    archive.read("paper-plugin.yml") ?? archive.read("plugin.yml");
  if (paperPluginBuf) {
    const parsedYml = parsePluginYml(paperPluginBuf.toString("utf8"));
    const mixinInfo = extractMixinsFromEntries(archive, manifestMixins);

    for (const alias of parsedYml.provides) {
      addProvidedMod(provided, parsedYml.id, alias, parsedYml.version, "provides");
    }

    return {
      id: parsedYml.id,
      name: parsedYml.name,
      version: parsedYml.version,
      fileName,
      filePath,
      sizeBytes,
      sha256,
      sha512,
      loader: "paper",
      environment: "server_only",
      dependencies: parsedYml.dependencies,
      providedMods: providedOrUndefined(),
      mixins: mixinInfo.mixinConfigs,
      mixinTargets: mixinInfo.mixinTargets,
      authors: parsedYml.authors.length > 0 ? parsedYml.authors : undefined,
    };
  }

  // 5. Fallback generic JAR (may still contain `*.mixins.json` or `MANIFEST.MF`)
  const fallbackId = inferIdFromFileName(fileName);
  const fallbackVersion =
    manifestAttrs["Implementation-Version"] ||
    inferVersionFromFileName(fileName) ||
    "1.0.0";
  const mixinInfo = extractMixinsFromEntries(archive, manifestMixins);
  const environment = classifyModEnvironment({
    modId: fallbackId,
    entries: archive,
    mixinInfo,
    loader: "generic",
  });

  return {
    id: fallbackId,
    name: manifestAttrs["Specification-Title"] || fallbackId,
    version: fallbackVersion,
    fileName,
    filePath,
    sizeBytes,
    sha256,
    sha512,
    loader: "generic",
    environment,
    dependencies: [],
    mixins: mixinInfo.mixinConfigs,
    mixinTargets: mixinInfo.mixinTargets,
  };
}

function assertInspectableSize(sizeBytes: number, filePath?: string): void {
  if (sizeBytes > MAX_JAR_FILE_BYTES) {
    throw new JarNotInspectedError(
      "over_budget",
      `JAR is ${sizeBytes} bytes; the inspection limit is ${MAX_JAR_FILE_BYTES} bytes.`,
      filePath
    );
  }
}

/**
 * Inspects a `.jar` file on disk (or an in-memory Buffer) and returns `ModOrPluginMetadata`.
 */
export async function inspectJarFile(
  filePathOrBuffer: string | Buffer,
  fileNameHint?: string
): Promise<ModOrPluginMetadata> {
  if (Buffer.isBuffer(filePathOrBuffer)) {
    return inspectJarBuffer(filePathOrBuffer, fileNameHint ?? "mock-mod.jar");
  }
  assertInspectableSize((await fs.promises.stat(filePathOrBuffer)).size, filePathOrBuffer);
  const buf = await fs.promises.readFile(filePathOrBuffer);
  return inspectJarBuffer(buf, filePathOrBuffer);
}

/**
 * Synchronous variant of `inspectJarFile`.
 */
export function inspectJarFileSync(filePath: string): ModOrPluginMetadata {
  assertInspectableSize(fs.statSync(filePath).size, filePath);
  const buf = fs.readFileSync(filePath);
  return inspectJarBuffer(buf, filePath);
}

/**
 * Derives a mod ID from a JAR file name (`create-1.20.1-0.5.1.f.jar` -> `create`). Used when an
 * archive carries no metadata, and to name archives that could not be inspected.
 */
export function inferIdFromFileName(fileName: string): string {
  const withoutExt = fileName.replace(/\.jar$/i, "");
  const match = /^([A-Za-z0-9_]+?)(?:-\d|\+mc|_v?\d)/i.exec(withoutExt);
  return (match ? match[1] : withoutExt).toLowerCase();
}

function inferVersionFromFileName(fileName: string): string | undefined {
  const withoutExt = fileName.replace(/\.jar$/i, "");
  const match = /-(\d+\.\d+(?:\.\d+)?(?:-[A-Za-z0-9.+]+)?)$/.exec(withoutExt);
  return match ? match[1] : undefined;
}

// ============================================================================
// Version comparison & Maven / Fabric / SemVer range helpers
// ============================================================================

export interface ParsedSemver {
  major: number;
  minor: number;
  patch: number;
  prerelease: string;
}

/**
 * How mod versions are read:
 *
 * - `+build` metadata is dropped (`0.92.0+1.20.1` is `0.92.0`).
 * - The dotted core contributes any number of numeric segments; missing ones are zero
 *   (`15.2.0.27` > `15.2.0`, `1.2` == `1.2.0`).
 * - A non-numeric tail on the core is a revision suffix that sorts ABOVE the bare version
 *   (`0.5.1.f` > `0.5.1`, `1.7.10a` > `1.7.10`).
 * - Only a `-x` qualifier can be a pre-release, and only when it is recognisably one
 *   (`-beta.2`, `-rc1`, `-SNAPSHOT`). Platform tags (`-forge`, `-fabric`, `-mc1.20.1`) are
 *   ignored. Anything else - above all the `1.20.1-11.6.3` "game version - mod version" shape -
 *   has no defined ordering against a plain version and is reported as not comparable.
 */
interface ParsedVersion {
  digits: string[];
  segments: number[];
  suffix: string;
  qualifier: string;
  qualifierKind: "none" | "prerelease" | "ignored" | "opaque";
  /** False when the string cannot be ordered against a plain version with confidence. */
  comparable: boolean;
}

const PRERELEASE_WORD =
  /^(?:alpha|beta|rc|cr|pre|snapshot|dev|nightly|preview|canary|milestone|experimental)(?![a-z])/i;
const PRERELEASE_QUALIFIER =
  /^(?:alpha|beta|rc|cr|pre|snapshot|dev|nightly|preview|canary|milestone|experimental|a|b|m)(?![a-z])/i;
const PLATFORM_QUALIFIER =
  /^(?:forge|neoforge|fabric|quilt|paper|spigot|bukkit|release|final|ga|stable|universal|all|common|server|client|build)(?![a-z])(.*)$/i;
const GAME_VERSION_QUALIFIER = /^(?:mc|minecraft)[-_.]?\d+(?:\.\d+)*[a-z]?$/i;

function parseVersion(raw: string): ParsedVersion {
  let text = raw.trim().replace(/^[vV](?=\d)/, "");
  const plus = text.indexOf("+");
  if (plus !== -1) {
    text = text.slice(0, plus);
  }
  const dash = text.indexOf("-");
  const core = dash === -1 ? text : text.slice(0, dash);
  let qualifier = dash === -1 ? "" : text.slice(dash + 1);

  const digits: string[] = [];
  let suffix = "";
  const tokens = core.split(".");
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (/^\d+$/.test(token)) {
      digits.push(token);
      continue;
    }
    const mixed = /^(\d+)(.+)$/.exec(token);
    if (mixed) {
      digits.push(mixed[1]);
      suffix = [mixed[2], ...tokens.slice(i + 1)].join(".");
    } else {
      suffix = tokens.slice(i).join(".");
    }
    break;
  }

  // `1.0.0.beta2` / `1.0rc1`: a pre-release word glued to the core is still a pre-release.
  if (suffix && !qualifier && PRERELEASE_WORD.test(suffix.replace(/^[._]/, ""))) {
    qualifier = suffix.replace(/^[._]/, "");
    suffix = "";
  }

  let qualifierKind: ParsedVersion["qualifierKind"] = "none";
  if (qualifier) {
    const platform = PLATFORM_QUALIFIER.exec(qualifier);
    if (PRERELEASE_QUALIFIER.test(qualifier)) {
      qualifierKind = "prerelease";
    } else if (
      GAME_VERSION_QUALIFIER.test(qualifier) ||
      (platform && !/\d+\.\d+/.test(platform[1]))
    ) {
      qualifierKind = "ignored";
    } else {
      qualifierKind = "opaque";
    }
  }

  const segments = digits.map(Number);
  return {
    digits,
    segments,
    suffix,
    qualifier,
    qualifierKind,
    comparable: segments.length > 0 && qualifierKind !== "opaque" && segments.every(Number.isSafeInteger),
  };
}

// Compare decimal text exactly even beyond the range of JavaScript's safe integers.
function compareDigits(a: string, b: string): number {
  const left = a.replace(/^0+/, "");
  const right = b.replace(/^0+/, "");
  if (left.length !== right.length) return left.length < right.length ? -1 : 1;
  if (left === right) return 0;
  return left < right ? -1 : 1;
}

function compareIdentifiers(a: string, b: string): number {
  const partsA = a.toLowerCase().split(/[.\-_]/);
  const partsB = b.toLowerCase().split(/[.\-_]/);
  const len = Math.max(partsA.length, partsB.length);
  for (let i = 0; i < len; i++) {
    const xa = partsA[i];
    const xb = partsB[i];
    if (xa === undefined) return -1;
    if (xb === undefined) return 1;
    const numA = /^\d+$/.test(xa);
    const numB = /^\d+$/.test(xb);
    if (numA && numB) {
      const cmp = compareDigits(xa, xb);
      if (cmp !== 0) return cmp;
    } else if (numA !== numB) {
      return numA ? -1 : 1;
    } else {
      const cmp = xa.localeCompare(xb, undefined, { numeric: true });
      if (cmp !== 0) return cmp < 0 ? -1 : 1;
    }
  }
  return 0;
}

const QUALIFIER_RANK: Record<ParsedVersion["qualifierKind"], number> = {
  prerelease: -1,
  none: 0,
  ignored: 0,
  opaque: 1,
};

function compareParsedVersions(a: ParsedVersion, b: ParsedVersion): number {
  const len = Math.max(a.segments.length, b.segments.length);
  for (let i = 0; i < len; i++) {
    const diff = compareDigits(a.digits[i] ?? "0", b.digits[i] ?? "0");
    if (diff !== 0) return diff;
  }
  if (a.suffix !== b.suffix) {
    if (!a.suffix) return -1;
    if (!b.suffix) return 1;
    const cmp = compareIdentifiers(a.suffix, b.suffix);
    if (cmp !== 0) return cmp;
  }
  const rank = QUALIFIER_RANK[a.qualifierKind] - QUALIFIER_RANK[b.qualifierKind];
  if (rank !== 0) return rank < 0 ? -1 : 1;
  if (a.qualifierKind === "prerelease" || a.qualifierKind === "opaque") {
    return compareIdentifiers(a.qualifier, b.qualifier);
  }
  return 0;
}

export function parseSemver(versionStr: string): ParsedSemver {
  const parsed = parseVersion(versionStr);
  return {
    major: parsed.segments[0] ?? 0,
    minor: parsed.segments[1] ?? 0,
    patch: parsed.segments[2] ?? 0,
    prerelease: parsed.qualifierKind === "prerelease" ? parsed.qualifier : "",
  };
}

/**
 * Compares two version strings. Returns 1 if a > b, -1 if a < b, 0 if equal.
 *
 * Always yields a total order (used to sort duplicate JARs). For a yes/no dependency check use
 * {@link evaluateVersionRange}, which knows when two strings are not meaningfully comparable.
 */
export function compareSemver(a: string, b: string): number {
  if (a.trim() === b.trim()) {
    return 0;
  }
  const pa = parseVersion(a);
  const pb = parseVersion(b);
  if (pa.segments.length === 0 || pb.segments.length === 0) {
    if (pa.segments.length !== pb.segments.length) {
      return pa.segments.length === 0 ? -1 : 1;
    }
    const cmp = a.trim().localeCompare(b.trim(), undefined, { numeric: true });
    return cmp < 0 ? -1 : cmp > 0 ? 1 : 0;
  }
  return compareParsedVersions(pa, pb);
}

/** A registry lookup must not use the arbitrary ordering of unrecognised JAR labels. */
export function compareUpdateVersions(latest: string, installed: string): number | null {
  const a = parseVersion(latest);
  const b = parseVersion(installed);
  if (!a.comparable || !b.comparable) return null;
  return compareParsedVersions(a, b);
}

/**
 * - `satisfied` / `unsatisfied`: both sides were comparable and the answer is definite.
 * - `unknown`: the installed version or a bound cannot be ordered with confidence
 *   (e.g. `1.20.1-11.6.3` against `[11.6,)`). Callers must not flag `unknown` as a mismatch.
 */
export type VersionRangeVerdict = "satisfied" | "unsatisfied" | "unknown";

export interface VersionRangeOptions {
  /**
   * Meaning of a range that is just a version (`"1.2.3"`). Fabric/SemVer treat it as an exact
   * match (default). Maven - and therefore Forge / NeoForge `versionRange` - treats it as a
   * soft recommendation that any version satisfies.
   */
  bareVersion?: "exact" | "any";
}

function combineAny(verdicts: VersionRangeVerdict[]): VersionRangeVerdict {
  if (verdicts.includes("satisfied")) return "satisfied";
  if (verdicts.includes("unknown")) return "unknown";
  return "unsatisfied";
}

function combineAll(verdicts: VersionRangeVerdict[]): VersionRangeVerdict {
  if (verdicts.includes("unsatisfied")) return "unsatisfied";
  if (verdicts.includes("unknown")) return "unknown";
  return "satisfied";
}

/** Orders `version` against `bound`, or `null` when either is not comparable. */
function compareToBound(version: ParsedVersion, bound: string): number | null {
  const parsedBound = parseVersion(bound);
  if (!version.comparable || !parsedBound.comparable) {
    return null;
  }
  return compareParsedVersions(version, parsedBound);
}

function verdictOf(cmp: number | null, accept: (cmp: number) => boolean): VersionRangeVerdict {
  if (cmp === null) return "unknown";
  return accept(cmp) ? "satisfied" : "unsatisfied";
}

/** `^` / `~`: at least the base, and identical to it on every segment up to `lockedIndex`. */
function evaluatePinnedRange(
  version: ParsedVersion,
  baseText: string,
  lockedIndex: (base: ParsedVersion) => number
): VersionRangeVerdict {
  const base = parseVersion(baseText);
  if (!version.comparable || !base.comparable) {
    return "unknown";
  }
  if (compareParsedVersions(version, base) < 0) {
    return "unsatisfied";
  }
  const last = lockedIndex(base);
  for (let i = 0; i <= last; i++) {
    if ((version.segments[i] ?? 0) !== base.segments[i]) {
      return "unsatisfied";
    }
  }
  return "satisfied";
}

/**
 * Evaluates whether `version` satisfies a Maven interval range (e.g. `[1.20.1,1.21)`)
 * or a Fabric/SemVer range (e.g. `>=0.80.0 <0.90.0`, `^1.2.0`, `~1.2.3`, `1.20.x`, `*`),
 * including `||` unions.
 */
export function evaluateVersionRange(
  version: string,
  rangeStr?: string,
  options?: VersionRangeOptions
): VersionRangeVerdict {
  if (!rangeStr) return "satisfied";
  const trimmed = rangeStr.trim();
  if (!trimmed || trimmed === "*" || trimmed === "any") {
    return "satisfied";
  }

  // Handle OR unions (`||`)
  if (trimmed.includes("||")) {
    return combineAny(
      trimmed
        .split("||")
        .map((part) => evaluateVersionRange(version, part.trim(), options))
    );
  }

  const parsedVersion = parseVersion(version);

  // Handle Maven interval syntax: `[min,max)`, `(min,max]`, `[exact]`, `[min,)`
  if (
    (trimmed.startsWith("[") || trimmed.startsWith("(")) &&
    (trimmed.endsWith("]") || trimmed.endsWith(")"))
  ) {
    // Multiple comma-separated intervals e.g. `(,1.0],[1.2,)`
    const intervalRegex = /([[(])\s*([^,\]()]*)\s*(?:,\s*([^,\]()]*)\s*)?([\])])/g;
    let match: RegExpExecArray | null;
    const intervals: VersionRangeVerdict[] = [];

    while ((match = intervalRegex.exec(trimmed)) !== null) {
      const lowerInclusive = match[1] === "[";
      const minVer = match[2].trim();
      const hasComma = match[0].includes(",");
      const maxVer = match[3]?.trim() ?? "";
      const upperInclusive = match[4] === "]";

      if (!hasComma && minVer) {
        // Exact match `[1.0.0]`
        intervals.push(verdictOf(compareToBound(parsedVersion, minVer), (c) => c === 0));
        continue;
      }

      const bounds: VersionRangeVerdict[] = [];
      if (minVer) {
        bounds.push(
          verdictOf(compareToBound(parsedVersion, minVer), (c) =>
            lowerInclusive ? c >= 0 : c > 0
          )
        );
      }
      if (maxVer) {
        bounds.push(
          verdictOf(compareToBound(parsedVersion, maxVer), (c) =>
            upperInclusive ? c <= 0 : c < 0
          )
        );
      }
      intervals.push(combineAll(bounds));
    }

    if (intervals.length > 0) {
      return combineAny(intervals);
    }
  }

  // Handle space-separated comparator tokens: `>=1.0.0 <2.0.0`, `^1.2.3`, `~1.2.3`
  const tokens = trimmed
    .replace(/(>=|<=|>|<|=|\^|~)\s+/g, "$1")
    .split(/\s+/)
    .filter(Boolean);
  const verdicts: VersionRangeVerdict[] = [];
  for (const token of tokens) {
    if (token === "*" || token === "x" || token === "X") continue;

    if (token.startsWith(">=")) {
      verdicts.push(verdictOf(compareToBound(parsedVersion, token.slice(2)), (c) => c >= 0));
    } else if (token.startsWith("<=")) {
      verdicts.push(verdictOf(compareToBound(parsedVersion, token.slice(2)), (c) => c <= 0));
    } else if (token.startsWith(">")) {
      verdicts.push(verdictOf(compareToBound(parsedVersion, token.slice(1)), (c) => c > 0));
    } else if (token.startsWith("<")) {
      verdicts.push(verdictOf(compareToBound(parsedVersion, token.slice(1)), (c) => c < 0));
    } else if (token.startsWith("^")) {
      // ^1.2.3 := <2.0.0, ^0.2.3 := <0.3.0, ^0.0.3 := <0.0.4: everything up to and including
      // the first non-zero segment is fixed.
      verdicts.push(
        evaluatePinnedRange(parsedVersion, token.slice(1), (base) => {
          const firstNonZero = base.segments.findIndex((s) => s !== 0);
          return firstNonZero === -1 ? base.segments.length - 1 : firstNonZero;
        })
      );
    } else if (token.startsWith("~")) {
      // ~1.2.3 and ~1.2 fix major.minor; ~1 fixes major.
      verdicts.push(
        evaluatePinnedRange(parsedVersion, token.slice(1), (base) =>
          base.segments.length >= 2 ? 1 : 0
        )
      );
    } else if (token.startsWith("=")) {
      verdicts.push(verdictOf(compareToBound(parsedVersion, token.slice(1)), (c) => c === 0));
    } else if (/^\d+(?:\.\d+)*(?:\.[xX*])+$/.test(token)) {
      const prefix = parseVersion(token.replace(/(?:\.[xX*])+$/, ""));
      if (!parsedVersion.comparable || !prefix.comparable) {
        verdicts.push("unknown");
      } else {
        verdicts.push(
          prefix.segments.every((s, i) => (parsedVersion.segments[i] ?? 0) === s)
            ? "satisfied"
            : "unsatisfied"
        );
      }
    } else if (options?.bareVersion === "any") {
      continue;
    } else {
      verdicts.push(verdictOf(compareToBound(parsedVersion, token), (c) => c === 0));
    }
  }

  return combineAll(verdicts);
}

/**
 * Boolean form of {@link evaluateVersionRange}: `false` only when the range is definitely not
 * met. A version that cannot be compared with the range is given the benefit of the doubt.
 */
export function satisfiesVersionRange(
  version: string,
  rangeStr?: string,
  options?: VersionRangeOptions
): boolean {
  return evaluateVersionRange(version, rangeStr, options) !== "unsatisfied";
}
