import {
  compareModVersions, createDuplicateLookup, withPathOperation,
  ConfigEngine,
  ZIP_MAX_ENTRY_BYTES,
  isZipReadError,
  quarantineEntries,
  tryOpenZipArchive,
  type QuarantineRequest,
  type ZipArchive,
  type ZipFailureReason,
} from "@amp-manager/sync-engine";
import { UniversalLogAnalyzer } from "@amp-manager/diagnostics";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import * as zlib from "node:zlib";
import type {
  AmpInstance,
  ConflictReport,
  ConflictResolutionPolicy,
  ConflictResolutionResult,
  ConfigValidationIssue,
  ConfigValidationReport,
  DiagnosticSeverity,
  GameFamilyId,
  IGameAdapter,
  LogAnalysisReport,
  ModConflict,
  ModEnvironment,
  ModOrPluginMetadata,
  ParsedLogEntry,
} from "@amp-manager/types";
import type { LogPatternRule } from "@amp-manager/diagnostics";
import type { ConfigSchemaRule } from "@amp-manager/sync-engine";

export type SpecializedGenericGame =
  | "factorio"
  | "terraria"
  | "space-engineers"
  | "vintage-story"
  | "beammp"
  | "starbound"
  | "avorion"
  | "eco"
  | "generic";

export interface FactorioModListEntry {
  name: string;
  enabled?: boolean | string;
  version?: string;
}

export interface FactorioModListDocument {
  mods?: FactorioModListEntry[];
}

export interface FactorioInfoJson {
  name?: string;
  version?: string;
  title?: string;
  author?: string | string[];
  factorio_version?: string;
  dependencies?: Array<
    | string
    | {
        modId: string;
        versionRange?: string;
        mandatory?: boolean;
      }
  >;
}

export interface VintageStoryModInfoJson {
  type?: string;
  modid?: string;
  name?: string;
  authors?: string[];
  version?: string;
  side?: string;
  dependencies?: Record<string, string>;
}

const FACTORIO_BUILTIN_MODS = new Set([
  "base",
  "core",
  "elevated-rails",
  "quality",
  "space-age",
]);

const VINTAGE_STORY_BUILTIN_MODS = new Set(["game", "creative", "survival"]);

// Each pattern captures the affected mod or library in its first group.
function affectedNames(text: string, ...patterns: RegExp[]): Set<string> {
  const names = new Set<string>();
  for (const pattern of patterns) {
    for (const match of text.matchAll(pattern)) names.add(match[1]);
  }
  return names;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Specialized and universal daemon log pattern rules for Factorio, Terraria (TShock / tModLoader),
 * Space Engineers (Torch), Vintage Story, BeamMP, Starbound, Avorion, ECO,
 * and all 100+ CubeCoders AMP GenericModule templates.
 */
export const GENERIC_AMP_LOG_RULES: LogPatternRule[] = [
  // ==========================================================================
  // 1. FACTORIO (`factorio-current.log`) RULES
  // ==========================================================================
  {
    id: "factorio-missing-dependency",
    category: "Dependency",
    severity: "Critical",
    pattern:
      /(?:Failed\s+to\s+load\s+mods?:.*?(?:dependency|requires|missing|incompatible)|Mod\s+['"]?[A-Za-z0-9_-]+['"]?\s+requires\s+['"]?[A-Za-z0-9_-]+['"]?|Error\s+ModManager\.cpp:\d+:\s*Failed\s+to\s+load\s+mod\s+['"][^'"]+['"]:\s*Missing\s+dependency)/i,
    description:
      "Factorio ModManager failed to initialize due to a missing, disabled, or incompatible mod dependency.",
    suggestedSolutions: [
      "Enable the required dependency in Factorio's mod-list.json or install its .zip package into the mods/ directory.",
      "Verify that the installed dependency version satisfies the version constraint in info.json.",
      "Run conflict detection on the Factorio mods directory to inspect disabled-yet-required dependencies.",
    ],
    extractAffected: (_match, text) => Array.from(affectedNames(text,
      /Failed\s+to\s+load\s+mod\s+["']([A-Za-z0-9_-]+)["']/gi,
      /__([A-Za-z0-9_-]+)__/g,
      /dependency\s+["']?([A-Za-z0-9_-]+)["']?/gi,
      /requires\s+["']?([A-Za-z0-9_-]+)["']?/gi,
    )),
  },
  {
    id: "factorio-recipe-prototype-error",
    category: "Recipe",
    severity: "High",
    pattern:
      /(?:Error\s+while\s+loading\s+recipe\s+prototype\s+["'][^"']+["']|PrototypeLoader\.cpp:\d+:.*recipe|Error\s+in\s+assignID:\s*recipe\s+with\s+name\s+["'][^"']+["']\s+does\s+not\s+exist)/i,
    description:
      "Factorio recipe prototype failed to load during the data lifecycle stage.",
    suggestedSolutions: [
      "Inspect the mod's data.lua, data-updates.lua, or data-final-fixes.lua for invalid recipe ingredients or missing item prototypes.",
      "Update or quarantine the Factorio mod modifying the broken recipe prototype.",
    ],
    extractAffected: (_match, text) => {
      const mods = affectedNames(text, /__([A-Za-z0-9_-]+)__/g);
      const protoMatch = /prototype\s+["']([^"']+)["']/i.exec(text);
      if (protoMatch?.[1]) mods.add(protoMatch[1]);
      return Array.from(mods);
    },
  },
  {
    id: "factorio-lua-and-prototype-error",
    category: "PluginCompile",
    severity: "High",
    pattern:
      /(?:Error\s+while\s+loading\s+[a-z0-9_-]+\s+prototype\s+["'][^"']+["']|Error\s+in\s+assignID|Error\s+ModManager\.cpp:\d+:\s*Failed\s+to\s+load\s+mod\s+["'][^"']+["']|Error\s+while\s+running\s+event\s+[A-Za-z0-9_-]+::[A-Za-z0-9_-]+|Script\s+@__[A-Za-z0-9_-]+__\/[^\s:]+:\d+:|__[A-Za-z0-9_-]+__\/[^\s:]+\.lua:\d+:)/i,
    description:
      "Factorio mod prototype definition error or runtime Lua script exception.",
    suggestedSolutions: [
      "Check the Factorio mod identified in __mod-name__ for Lua syntax errors, nil indexing, or invalid prototype properties.",
      "Update the failing Factorio mod to a version compatible with the server's Factorio build.",
      "Disable or quarantine the faulty mod in mod-list.json if it blocks server startup.",
    ],
    extractAffected: (_match, text) => Array.from(affectedNames(text,
      /__([A-Za-z0-9_-]+)__/g,
      /Failed\s+to\s+load\s+mod\s+["']([A-Za-z0-9_-]+)["']/gi,
      /Error\s+while\s+running\s+event\s+([A-Za-z0-9_-]+)::/gi,
    )),
  },
  {
    id: "factorio-desync-or-multiplayer",
    category: "Network",
    severity: "High",
    pattern:
      /(?:MultiplayerManager\s+failed|Desync\s+detected|Heavy\s+mode\s+desync|ConnectionRequestReplyConfirm.*failed)/i,
    description:
      "Factorio multiplayer state desynchronization or network handshake failure.",
    suggestedSolutions: [
      "Inspect recently added Factorio control.lua scripts for non-deterministic global state mutations outside on_load/storage.",
      "Verify UDP port forwarding and check the desync report archive in the server folder.",
    ],
  },

  // ==========================================================================
  // 2. SPACE ENGINEERS (`SpaceEngineersDedicated.log` / Torch) RULES
  // ==========================================================================
  {
    id: "space-engineers-world-corruption",
    category: "SaveCorruption",
    severity: "Critical",
    pattern:
      /(?:Sandbox\.sbc.*?(?:corrupt|error|failed|missing|invalid)|SANDBOX_0_0_0_\.sbs.*?(?:corrupt|error|failed|missing)|MySessionLoader.*?(?:Failed|Error|Exception)|Failed\s+to\s+load\s+session|World\s+['"]?[^'"]+['"]?\s+is\s+corrupted)/i,
    description:
      "Space Engineers world checkpoint (Sandbox.sbc) or voxel/sector file (SANDBOX_0_0_0_.sbs) failed to load.",
    suggestedSolutions: [
      "Restore Sandbox.sbc and SANDBOX_0_0_0_.sbs from the Backup subfolder inside the Space Engineers save directory.",
      "Delete SANDBOX_0_0_0_.sbsB5 cached binary voxel cache so the server regenerates it from SANDBOX_0_0_0_.sbs.",
      "Validate the save directory using validateSave before restarting the instance.",
    ],
  },
  {
    id: "space-engineers-workshop-download",
    category: "WorkshopSync",
    severity: "High",
    pattern:
      /(?:MySteamUgc.*?(?:error|failed)|DownloadMods.*?(?:failed|timeout)|Failed\s+to\s+download\s+mod\s+\d+|Cannot\s+download\s+workshop\s+item\s+\d+)/i,
    description:
      "Space Engineers Dedicated Server failed to download or verify Steam Workshop mods.",
    suggestedSolutions: [
      "Check Steam UGC / Workshop connectivity and ensure all Workshop IDs in Sandbox_config.sbc are public and valid.",
      "Clear cached corrupt mod archives in the Space Engineers Content/244850 Workshop cache directory.",
    ],
    extractAffected: (_match, text) => {
      const ids: string[] = [];
      const rx = /\b(\d{6,12})\b/g;
      let m: RegExpExecArray | null;
      while ((m = rx.exec(text)) !== null) {
        ids.push(m[1]);
      }
      return ids;
    },
  },
  {
    id: "space-engineers-script-compile",
    category: "PluginCompile",
    severity: "High",
    pattern:
      /(?:MyScriptCompiler.*?(?:error|failed)|MOD_CRITICAL_ERROR:\s*([^\r\n]+)|Script\s+compilation\s+failed|Torch\.API.*Exception)/i,
    description:
      "Space Engineers Programmable Block / Mod C# script or Torch plugin failed compilation.",
    suggestedSolutions: [
      "Update or remove the broken Space Engineers Workshop mod or Torch plugin referenced in MOD_CRITICAL_ERROR.",
      "Verify Torch plugin versions match the current Space Engineers Dedicated Server version.",
    ],
    extractAffected: (_match, text) => {
      const mods: string[] = [];
      const m = /MOD_CRITICAL_ERROR:\s*([A-Za-z0-9_.-]+)/i.exec(text);
      if (m?.[1]) mods.push(m[1]);
      return mods;
    },
  },

  // ==========================================================================
  // 3. TERRARIA (TShock / tModLoader) & VINTAGE STORY / BEAMMP RULES
  // ==========================================================================
  {
    id: "terraria-world-corruption",
    category: "SaveCorruption",
    severity: "Critical",
    pattern:
      /(?:World\s+file\s+is\s+corrupt|LoadWorld.*?(?:failed|exception|corrupt)|Backup\s+world\s+is\s+also\s+corrupt|Invalid\s+\.wld\s+header|Error\s+loading\s+world\s+[^\r\n]+\.wld)/i,
    description:
      "Terraria world (.wld) save header or tile section is corrupted.",
    suggestedSolutions: [
      "Restore the .wld.bak backup file or restore from an AMP save backup manifest.",
      "Ensure the server is stopped cleanly via the 'exit' command rather than force-killing the process during world save.",
    ],
  },
  {
    id: "terraria-tshock-tmodloader-error",
    category: "PluginCompile",
    severity: "High",
    pattern:
      /(?:tModLoader.*?(?:Error|Exception)|Failed\s+to\s+load\s+[^\s]+\.tmod|ServerApi\.Hooks.*?Exception|\[TShock\].*?(?:Error|Exception)|\[ModSystem\].*?Exception|\[Lua\].*?(?:Error|Exception))/i,
    description:
      "Plugin or mod runtime failure in Terraria (TShock / tModLoader), Vintage Story ModSystem, or BeamMP Lua.",
    suggestedSolutions: [
      "Update the failing .tmod archive, TShock plugin DLL, Vintage Story mod, or BeamMP Lua resource.",
      "Quarantine conflicting or outdated plugin packages from the server mods/ServerPlugins directory.",
    ],
    extractAffected: (_match, text) => Array.from(affectedNames(text, /([A-Za-z0-9_.-]+)\.tmod\b/gi)),
  },

  // ==========================================================================
  // 4. UNIVERSAL LINUX / WINDOWS DAEMON DIAGNOSTIC RULES
  // ==========================================================================
  {
    id: "daemon-missing-shared-library",
    category: "ClassLoading",
    severity: "Critical",
    pattern:
      /(?:error\s+while\s+loading\s+shared\s+libraries:\s*[^\s:]+|cannot\s+open\s+shared\s+object\s+file:\s*No\s+such\s+file\s+or\s+directory|GLIBC_\d+\.\d+(?:\.\d+)?\s+not\s+found|GLIBCXX_\d+\.\d+(?:\.\d+)?\s+not\s+found|DllNotFoundException:\s*[^\s\r\n]+|Unable\s+to\s+load\s+DLL\s+['"][^'"]+['"]|The\s+specified\s+module\s+could\s+not\s+be\s+found.*?\.(?:dll|so))/i,
    description:
      "Missing native shared library (.so / .dll) or incompatible glibc/runtime ABI on the host system.",
    suggestedSolutions: [
      "Install the missing Linux shared object package (e.g., libc6, libstdc++6, libsdl2, steamclient.so) or Windows Visual C++ Redistributable.",
      "Check LD_LIBRARY_PATH or copy steamclient.so / 64-bit runtime libraries into the daemon's working directory.",
    ],
    extractAffected: (_match, text) => Array.from(affectedNames(text,
      /([A-Za-z0-9_.+-]+\.so(?:\.\d+)*)/gi,
      /([A-Za-z0-9_.-]+\.dll)/gi,
    )),
  },
  {
    id: "daemon-oom-killer",
    category: "OutOfMemory",
    severity: "Critical",
    pattern:
      /(?:Out\s+of\s+memory:\s*Killed\s+process|\boom-kill\b|\boom_reaper\b|Memory\s+cgroup\s+out\s+of\s+memory|std::bad_alloc|fatal\s+error:\s*runtime:\s*out\s+of\s+memory|System\.OutOfMemoryException|errno\s+12\s*\(?Cannot\s+allocate\s+memory\)?)/i,
    description:
      "Linux kernel OOM killer or native allocator terminated the server daemon due to memory exhaustion.",
    suggestedSolutions: [
      "Increase the container or AMP instance memory limit or add swap space on the host.",
      "Reduce world size, active entity count, or memory-heavy mods.",
    ],
  },
  {
    id: "daemon-port-binding",
    category: "PortBinding",
    severity: "Critical",
    pattern:
      /(?:bind\(\)\s+failed|SocketException:.*?(?:Only\s+one\s+usage\s+of\s+each\s+socket\s+address|Address\s+already\s+in\s+use)|Failed\s+to\s+bind\s+socket|Port\s+\d+\s+is\s+already\s+allocated|listen\s+(?:tcp|udp).*?bind:\s*address\s+already\s+in\s+use)/i,
    description:
      "Server daemon failed to bind its TCP/UDP socket because the port is already occupied.",
    suggestedSolutions: [
      "Terminate any hung server processes holding the port or change the port assignment in AMP.",
      "Verify that game port, query port, and RCON port do not overlap.",
    ],
  },
  {
    id: "daemon-segfault-crash",
    category: "NativeCrash",
    severity: "Critical",
    pattern:
      /(?:Segmentation\s+fault\s*\(core\s+dumped\)|kernel:.*?segfault\s+at\s+[0-9a-fA-F]+|\bSIGBUS\b|\bSIGILL\b|STATUS_ACCESS_VIOLATION|0xC0000005|Unhandled\s+exception\s+at\s+0x[0-9a-fA-F]+)/i,
    description:
      "Native daemon process crashed with a segmentation fault or memory access violation.",
    suggestedSolutions: [
      "Inspect the core dump or crash stack trace to identify the failing native module or plugin.",
      "Validate game binary integrity via SteamCMD or AMP's update action.",
    ],
  },
  {
    id: "daemon-disk-quota-exceeded",
    category: "SaveCorruption",
    severity: "Critical",
    pattern:
      /(?:No\s+space\s+left\s+on\s+device|\bENOSPC\b|Disk\s+quota\s+exceeded|\bEDQUOT\b|There\s+is\s+not\s+enough\s+space\s+on\s+the\s+disk|I\/O\s+error.*?disk\s+full)/i,
    description:
      "Host filesystem ran out of disk space or exceeded disk quota (ENOSPC / EDQUOT), preventing world saves and log writes.",
    suggestedSolutions: [
      "Free disk space on the host volume or prune old save backups and log archives.",
      "Verify the latest world save integrity before restarting the server.",
    ],
  },
  {
    id: "daemon-ssl-tls-handshake",
    category: "Network",
    severity: "High",
    pattern:
      /(?:SSL\s+handshake\s+failed|TLS\s+handshake\s+error|CERT_HAS_EXPIRED|UNABLE_TO_VERIFY_LEAF_SIGNATURE|x509:\s*certificate\s+signed\s+by\s+unknown\s+authority|AuthenticationException:\s*The\s+remote\s+certificate\s+is\s+invalid|OpenSSL\s+SSL_connect:\s*SSL_ERROR_SYSCALL|schannel:\s*next\s+InitializeSecurityContext\s+failed)/i,
    description:
      "SSL/TLS certificate verification or handshake failure during master server or mod portal communication.",
    suggestedSolutions: [
      "Update the host CA certificate bundle (ca-certificates on Linux or Windows Root Certificates).",
      "Ensure system clock is synchronized via NTP so TLS certificates do not appear expired.",
    ],
  },
];

/**
 * Helper to create a valid ZIP archive buffer from an in-memory map of file paths to contents.
 * Useful for testing and packaging Factorio / Vintage Story / Generic mod archives using only Node.js built-ins.
 */
export function createZipArchiveBuffer(
  files: Record<string, string | Buffer>,
  useDeflate = true
): Buffer {
  const localHeaders: Buffer[] = [];
  const centralHeaders: Buffer[] = [];
  let offset = 0;

  for (const [entryPath, rawContent] of Object.entries(files)) {
    const normalizedName = entryPath.replace(/\\/g, "/");
    const nameBuf = Buffer.from(normalizedName, "utf-8");
    const uncompressedBuf =
      typeof rawContent === "string"
        ? Buffer.from(rawContent, "utf-8")
        : rawContent;
    const crc = computeCrc32(uncompressedBuf);
    const compressedBuf = useDeflate
      ? zlib.deflateRawSync(uncompressedBuf)
      : uncompressedBuf;
    const compressionMethod = useDeflate ? 8 : 0;

    // Local file header (30 bytes + file name)
    const localHeader = Buffer.alloc(30 + nameBuf.length);
    localHeader.writeUInt32LE(0x04034b50, 0); // signature PK\x03\x04
    localHeader.writeUInt16LE(20, 4); // version needed
    localHeader.writeUInt16LE(0, 6); // flags
    localHeader.writeUInt16LE(compressionMethod, 8);
    localHeader.writeUInt16LE(0, 10); // mod time
    localHeader.writeUInt16LE(0, 12); // mod date
    localHeader.writeUInt32LE(crc, 14);
    localHeader.writeUInt32LE(compressedBuf.length, 18);
    localHeader.writeUInt32LE(uncompressedBuf.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28); // extra len
    nameBuf.copy(localHeader, 30);

    localHeaders.push(localHeader, compressedBuf);

    // Central directory header (46 bytes + file name)
    const centralHeader = Buffer.alloc(46 + nameBuf.length);
    centralHeader.writeUInt32LE(0x02014b50, 0); // signature PK\x01\x02
    centralHeader.writeUInt16LE(20, 4); // version made by
    centralHeader.writeUInt16LE(20, 6); // version needed
    centralHeader.writeUInt16LE(0, 8); // flags
    centralHeader.writeUInt16LE(compressionMethod, 10);
    centralHeader.writeUInt16LE(0, 12);
    centralHeader.writeUInt16LE(0, 14);
    centralHeader.writeUInt32LE(crc, 16);
    centralHeader.writeUInt32LE(compressedBuf.length, 20);
    centralHeader.writeUInt32LE(uncompressedBuf.length, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt16LE(0, 30); // extra len
    centralHeader.writeUInt16LE(0, 32); // comment len
    centralHeader.writeUInt16LE(0, 34); // disk number
    centralHeader.writeUInt16LE(0, 36); // internal attrs
    centralHeader.writeUInt32LE(0, 38); // external attrs
    centralHeader.writeUInt32LE(offset, 42); // relative offset of local header
    nameBuf.copy(centralHeader, 46);

    centralHeaders.push(centralHeader);
    offset += localHeader.length + compressedBuf.length;
  }

  const centralDirBuf = Buffer.concat(centralHeaders);
  const eocd = Buffer.alloc(22);
  const entryCount = Object.keys(files).length;
  eocd.writeUInt32LE(0x06054b50, 0); // signature PK\x05\x06
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entryCount, 8);
  eocd.writeUInt16LE(entryCount, 10);
  eocd.writeUInt32LE(centralDirBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localHeaders, centralDirBuf, eocd]);
}

function computeCrc32(buf: Buffer): number {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    crc ^= buf[i];
    for (let j = 0; j < 8; j++) {
      crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

interface ZipInspectionResult {
  valid: boolean;
  error?: string;
  /**
   * Why `valid` is false. Only `corrupt` means damage: `over_budget` and `unsupported` describe
   * a well-formed archive that was not read.
   */
  reason?: ZipFailureReason;
  entries: Map<string, Buffer>;
  /** Entries that exist but were not inflated (over a size budget, encrypted, unsupported codec). */
  skippedEntries?: string[];
}

const FACTORIO_LEVEL_FILE = /^(?:level\.dat0?|level-init\.dat)$/i;

/** Largest single entry `inspectZipBuffer` inflates. */
export const MAX_GENERIC_ZIP_ENTRY_BYTES = ZIP_MAX_ENTRY_BYTES;
/** Total inflated bytes `inspectZipBuffer` holds for one archive. */
export const MAX_GENERIC_ZIP_TOTAL_BYTES = 64 * 1024 * 1024;
/** Largest mod metadata entry (`info.json`, `modinfo.json`) read out of a mod ZIP. */
export const MAX_GENERIC_ZIP_METADATA_BYTES = 4 * 1024 * 1024;
/** Total inflated bytes CRC-checked when verifying a save ZIP; larger entries are listed, not inflated. */
export const MAX_GENERIC_SAVE_VERIFY_BYTES = 256 * 1024 * 1024;

/**
 * Inspects and extracts files from a ZIP archive buffer.
 *
 * Entries are located through the central directory (so streaming archives with data
 * descriptors, archive comments and prepended data all read correctly) and every inflate is
 * bounded: an entry over `MAX_GENERIC_ZIP_ENTRY_BYTES`, or one that would take the total past
 * `MAX_GENERIC_ZIP_TOTAL_BYTES`, is named in `skippedEntries` instead of being inflated.
 */
export function inspectZipBuffer(buffer: Buffer): ZipInspectionResult {
  const entries = new Map<string, Buffer>();
  const opened = tryOpenZipArchive(buffer);
  if (!opened.ok) {
    return { valid: false, error: opened.error, reason: opened.reason, entries };
  }

  const skippedEntries: string[] = [];
  let totalBytes = 0;
  try {
    for (const entry of opened.archive.entries) {
      if (entry.isDirectory) {
        continue;
      }
      if (
        entry.uncompressedSize > MAX_GENERIC_ZIP_ENTRY_BYTES ||
        totalBytes + entry.uncompressedSize > MAX_GENERIC_ZIP_TOTAL_BYTES
      ) {
        skippedEntries.push(entry.name);
        continue;
      }
      try {
        const data = opened.archive.readEntry(entry, {
          maxOutputLength: MAX_GENERIC_ZIP_ENTRY_BYTES,
        });
        totalBytes += data.length;
        entries.set(entry.name, data);
      } catch (err) {
        if (isZipReadError(err) && err.reason !== "corrupt") {
          skippedEntries.push(entry.name);
          continue;
        }
        return {
          valid: false,
          error: errorMessage(err),
          reason: "corrupt",
          entries,
        };
      }
    }
  } finally {
    opened.archive.close();
  }

  return skippedEntries.length > 0
    ? { valid: true, entries, skippedEntries }
    : { valid: true, entries };
}

type ZipModMetadata =
  | { status: "ok"; factorioInfo?: Buffer; vintageStoryInfo?: Buffer }
  /** Damaged archive. */
  | { status: "corrupt"; error: string }
  /** Over a resource budget or an unsupported ZIP feature - not evidence of damage. */
  | { status: "not_inspected"; error: string };

/**
 * Reads the mod metadata files (Factorio `info.json`, Vintage Story `modinfo.json`) out of a
 * mod ZIP on disk. The archive is read with positioned reads through its central directory:
 * it is never loaded whole and nothing but the two metadata entries is inflated.
 */
function readZipModMetadata(zipPath: string): ZipModMetadata {
  const opened = tryOpenZipArchive(zipPath);
  if (!opened.ok) {
    return opened.reason === "corrupt"
      ? { status: "corrupt", error: opened.error }
      : { status: "not_inspected", error: opened.error };
  }

  const archive: ZipArchive = opened.archive;
  try {
    let factorioInfo: Buffer | undefined;
    let vintageStoryInfo: Buffer | undefined;
    for (const entry of archive.entries) {
      if (entry.isDirectory) {
        continue;
      }
      const base = path.posix.basename(entry.name).toLowerCase();
      if (base === "info.json" && !factorioInfo) {
        factorioInfo = archive.readEntry(entry, {
          maxOutputLength: MAX_GENERIC_ZIP_METADATA_BYTES,
        });
      } else if (base === "modinfo.json" && !vintageStoryInfo) {
        vintageStoryInfo = archive.readEntry(entry, {
          maxOutputLength: MAX_GENERIC_ZIP_METADATA_BYTES,
        });
      }
    }
    return { status: "ok", factorioInfo, vintageStoryInfo };
  } catch (err) {
    if (isZipReadError(err)) {
      return err.reason === "corrupt"
        ? { status: "corrupt", error: err.message }
        : { status: "not_inspected", error: err.message };
    }
    throw err;
  } finally {
    archive.close();
  }
}

/** Reads at most `length` bytes from the start of a file. */
function readFileHead(filePath: string, length: number): Buffer {
  const fd = fs.openSync(filePath, "r");
  try {
    const head = Buffer.alloc(length);
    const bytesRead = fs.readSync(fd, head, 0, length, 0);
    return head.subarray(0, bytesRead);
  } finally {
    fs.closeSync(fd);
  }
}

/** Reads at most `length` bytes from the end of a file. */
function readFileTail(filePath: string, length: number): Buffer {
  const fd = fs.openSync(filePath, "r");
  try {
    const size = fs.fstatSync(fd).size;
    const tail = Buffer.alloc(Math.min(length, size));
    const bytesRead = fs.readSync(fd, tail, 0, tail.length, size - tail.length);
    return tail.subarray(0, bytesRead);
  } finally {
    fs.closeSync(fd);
  }
}

// An entry beyond the read budget cannot be classified as corrupt by parsing a prefix.
function readMetadataText(filePath: string, conflicts: ModConflict[]): string | undefined {
  const stat = fs.statSync(filePath);
  if (stat.isFile() && stat.size <= MAX_GENERIC_ZIP_METADATA_BYTES) {
    return readFileHead(filePath, stat.size).toString("utf-8");
  }
  const name = path.basename(filePath);
  const reason = stat.isFile() ? "exceeds the metadata size limit" : "is not a regular file";
  conflicts.push({
    id: `not-inspected-${path.basename(path.dirname(filePath))}-${name}`,
    type: "not_inspected",
    severity: "Low",
    modIds: [name],
    files: [filePath],
    description: `Metadata "${name}" was not inspected because it ${reason}.`,
    recommendedAction: "none",
  });
  return undefined;
}

interface Incompatibility {
  sourceMod: ModOrPluginMetadata;
  modId: string;
  versionRange?: string;
}

/** SHA-256 of a file of any size, computed in fixed-size chunks. */
function hashFileSha256(filePath: string): string {
  const hash = crypto.createHash("sha256");
  const chunk = Buffer.allocUnsafe(1024 * 1024);
  const fd = fs.openSync(filePath, "r");
  try {
    let bytesRead: number;
    while ((bytesRead = fs.readSync(fd, chunk, 0, chunk.length, null)) > 0) {
      hash.update(chunk.subarray(0, bytesRead));
    }
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest("hex");
}

/**
 * Universal AMP GenericModule & Multi-Game Adapter (`@amp-manager/adapter-generic`).
 *
 * Serves as both:
 * 1. Specialized adapter for Factorio, Terraria (TShock / tModLoader), Space Engineers (Torch),
 *    Vintage Story, BeamMP, Starbound, Avorion, and ECO.
 *    (Core Keeper is a Unity/BepInEx game and is handled by the BepInEx adapter.)
 * 2. Universal Fallback Adapter for all 100+ CubeCoders AMP `GenericModule` templates so that
 *    every AMP instance is guaranteed a full `IGameAdapter` implementation.
 */
export class GenericAmpAdapter implements IGameAdapter {
  public readonly id: GameFamilyId = "generic-amp";
  public readonly displayName =
    "Universal AMP GenericModule & Multi-Game Adapter (Factorio, Terraria, Space Engineers, +100 AMP Templates)";
  public readonly supportedAmpModules: string[] = ["*"];

  private readonly logAnalyzer: UniversalLogAnalyzer;
  private readonly configEngine: ConfigEngine;

  constructor() {
    this.logAnalyzer = new UniversalLogAnalyzer(GENERIC_AMP_LOG_RULES);
    this.configEngine = new ConfigEngine();
  }

  /**
   * Detects which specialized game (or `"generic"`) an AMP instance or path belongs to.
   */
  public detectSpecializedGame(
    instance: (Partial<AmpInstance> & { templateName?: string }) | string
  ): SpecializedGenericGame {
    const combined =
      typeof instance === "string"
        ? instance.toLowerCase()
        : [
            instance.module,
            instance.moduleDisplayName,
            instance.applicationName,
            instance.templateName,
            instance.instanceName,
            instance.friendlyName,
          ]
            .filter(Boolean)
            .join(" ")
            .toLowerCase();

    if (/factorio/.test(combined)) return "factorio";
    if (/terraria|tshock|tmodloader/.test(combined)) return "terraria";
    // "Torch" is the Space Engineers server wrapper only as a word of its own: not Torchlight.
    if (/space\s*engineers|spaceengineers|\btorch\b/.test(combined)) {
      return "space-engineers";
    }
    if (/vintage\s*story|vintagestory/.test(combined)) return "vintage-story";
    if (/beammp|beamng/.test(combined)) return "beammp";
    if (/starbound/.test(combined)) return "starbound";
    if (/avorion/.test(combined)) return "avorion";
    if (/\beco\b/.test(combined)) return "eco";
    return "generic";
  }

  /**
   * Returns `true` for any valid AMP instance (used as the universal fallback after specialized
   * adapters are checked, or directly when Factorio, Terraria, SpaceEngineers, VintageStory, BeamMP
   * are detected).
   */
  public matchesInstance(
    instance: Partial<AmpInstance> & { templateName?: string }
  ): boolean {
    if (!instance || typeof instance !== "object" || Array.isArray(instance)) {
      return false;
    }

    // Universal fallback: this adapter accepts every AMP instance, including one that carries
    // no identifying fields at all. The registry only falls back to it after every specialized
    // adapter has declined.
    return true;
  }

  /**
   * Parses raw log content using Factorio, Terraria, Space Engineers, Vintage Story, BeamMP,
   * and universal Linux/Windows daemon rules.
   */
  public parseLogs(
    logContent: string,
    logPath = "memory://generic-amp.log",
    includeWarnings = true
  ): LogAnalysisReport {
    if (!logContent || logContent.trim().length === 0) {
      return this.logAnalyzer.parseLogs("", {
        logPath,
        gameFamily: "generic-amp",
        includeWarnings,
      });
    }

    const { normalizedContent, lineMetadata } =
      this.normalizeSpecialLogFormats(logContent);

    const report = this.logAnalyzer.parseLogs(normalizedContent, {
      logPath,
      gameFamily: "generic-amp",
      includeWarnings,
      customRules: GENERIC_AMP_LOG_RULES,
    });

    // Restore original timestamps, sources and thread names after normalization.
    for (const entry of report.entries) {
      if (entry.lineNumber && lineMetadata.has(entry.lineNumber)) {
        const meta = lineMetadata.get(entry.lineNumber)!;
        if (meta.timestamp) {
          entry.timestamp = meta.timestamp;
        }
        entry.source = meta.source;
        if (meta.thread) {
          entry.thread = meta.thread;
        }
      }
    }

    return report;
  }

  private normalizeSpecialLogFormats(logContent: string): {
    normalizedContent: string;
    lineMetadata: Map<
      number,
      { timestamp?: string; source: string; thread?: string }
    >;
  } {
    const rawLines = logContent.split(/\r?\n/);
    const outLines: string[] = [];
    const lineMetadata = new Map<
      number,
      { timestamp?: string; source: string; thread?: string }
    >();

    for (let i = 0; i < rawLines.length; i++) {
      const line = rawLines[i];
      const trimmed = line.trim();
      const lineNum = i + 1;

      if (!trimmed) {
        outLines.push(line);
        continue;
      }

      // 1. Factorio log format:
      // "   0.123 Error ModManager.cpp:1624: Failed to load mod..."
      // "  12.345 Warning PrototypeLoader.cpp:120: ..."
      const factorioMatch =
        /^(\d+\.\d+)\s+(Fatal|Error|Warning|Info|Verbose)\s+([A-Za-z0-9_.-]+:\d+):\s*(.*)$/i.exec(
          trimmed
        );
      if (factorioMatch) {
        const uptime = factorioMatch[1];
        const rawLevel = factorioMatch[2].toUpperCase();
        const level =
          rawLevel === "WARNING"
            ? "WARN"
            : rawLevel === "VERBOSE"
              ? "DEBUG"
              : rawLevel;
        const cppSource = factorioMatch[3];
        const msg = factorioMatch[4];
        lineMetadata.set(lineNum, {
          timestamp: uptime,
          source: cppSource,
        });
        outLines.push(
          `[00:00:00.000] [${level}] [${cppSource}] ${factorioMatch[2]} ${cppSource}: ${msg}`
        );
        continue;
      }

      // 1b. Factorio standalone Script / Lua error line:
      // "Script @__my-mod__/control.lua:42: attempt to index field 'player' (a nil value)"
      if (
        /^Script\s+@__[A-Za-z0-9_-]+__\//.test(trimmed) ||
        /^Error\s+while\s+running\s+event\s+[A-Za-z0-9_-]+::/i.test(trimmed) ||
        /^Failed\s+to\s+load\s+mods?:/i.test(trimmed)
      ) {
        outLines.push(`[00:00:00.000] [ERROR] [Factorio] ${trimmed}`);
        continue;
      }

      // 1c. Lua stack traceback continuation lines:
      if (
        /^\s*stack\s+traceback:/i.test(line) ||
        /^\s+__[A-Za-z0-9_-]+__\/[^\s:]+\.lua:\d+:/.test(line) ||
        /^\s+\[C\]:\s+in\s+function\b/.test(line)
      ) {
        outLines.push(`    at ${trimmed}`);
        continue;
      }

      // 2. Space Engineers Dedicated log format:
      // "2026-10-14 12:00:01.123 - Thread:   1 ->     ERROR: MySessionLoader: Failed to load world"
      const seMatch =
        /^(\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}:\d{2}(?:\.\d+)?)\s*-\s*Thread:\s*(\d+)\s*->\s*(?:(FATAL|ERROR|WARNING|WARN|INFO)\s*:\s*)?(.*)$/i.exec(
          trimmed
        );
      if (seMatch) {
        const ts = seMatch[1];
        const threadId = `Thread-${seMatch[2]}`;
        const explicitLevel = seMatch[3]?.toUpperCase();
        const body = seMatch[4].trim();
        const inferredLevel =
          explicitLevel === "WARNING"
            ? "WARN"
            : explicitLevel ??
              (/(?:corrupt|error|exception|failed|MOD_CRITICAL_ERROR)/i.test(
                body
              )
                ? "ERROR"
                : "INFO");
        lineMetadata.set(lineNum, {
          timestamp: ts,
          thread: threadId,
          source: "SpaceEngineers",
        });
        outLines.push(`[${ts}] [${inferredLevel}] [SpaceEngineers] ${body}`);
        continue;
      }

      // 3. Vintage Story / BeamMP / Terraria bracketed format without timestamp:
      // "14.10.2026 12:00:01 [Server Error] ..." or "[Error] [ModSystem] ..."
      const vsMatch =
        /^(?:(\d{1,2}\.\d{1,2}\.\d{4}\s+\d{2}:\d{2}:\d{2})\s+)?\[(?:Server\s+)?(Fatal|Error|Warning|Warn|Notification|Info|Debug)\]\s*(?:\[([^\]]+)\]\s*)?(.*)$/i.exec(
          trimmed
        );
      if (vsMatch) {
        const rawLvl = vsMatch[2].toUpperCase();
        const lvl =
          rawLvl === "WARNING"
            ? "WARN"
            : rawLvl === "NOTIFICATION"
              ? "INFO"
              : rawLvl;
        const src = vsMatch[3]?.trim() || "Server";
        const body = vsMatch[4].trim();
        lineMetadata.set(lineNum, { timestamp: vsMatch[1] ?? "", source: src });
        outLines.push(`[00:00:00] [${lvl}] [${src}] ${body}`);
        continue;
      }

      outLines.push(line);
    }

    return {
      normalizedContent: outLines.join("\n"),
      lineMetadata,
    };
  }

  /**
   * Scans a directory of mods/plugins/archives (Factorio `mod-list.json` + `info.json`,
   * Vintage Story `modinfo.json`, Terraria `.tmod`, and generic plugin/archive directories)
   * and returns metadata + conflict analysis.
   */
  public async detectConflicts(modsDir: string): Promise<ConflictReport> {
    const scannedAt = new Date().toISOString();
    const mods: ModOrPluginMetadata[] = [];
    const conflicts: ModConflict[] = [];

    if (!fs.existsSync(modsDir)) {
      return {
        directory: modsDir,
        gameFamily: "generic-amp",
        scannedAt,
        totalScanned: 0,
        mods: [],
        conflicts: [],
        hasBlockingIssues: false,
      };
    }

    // 1. Check for Factorio `mod-list.json` if present
    const modListPath = path.join(modsDir, "mod-list.json");
    const factorioEnabledMap = new Map<string, boolean>();
    const factorioVersionMap = new Map<string, string>();
    const rawModList = fs.existsSync(modListPath) ? readMetadataText(modListPath, conflicts) : undefined;
    if (rawModList !== undefined) {
      try {
        const parsed = JSON.parse(rawModList) as FactorioModListDocument;
        if (Array.isArray(parsed.mods)) {
          for (const entry of parsed.mods) {
            if (entry && typeof entry.name === "string") {
              const id = entry.name.trim().toLowerCase();
              if (entry.enabled !== undefined) {
                factorioEnabledMap.set(id, String(entry.enabled).toLowerCase() === "true");
              }
              if (typeof entry.version === "string" && entry.version.trim()) {
                factorioVersionMap.set(id, entry.version.trim());
              }
            }
          }
        }
      } catch {
        conflicts.push({
          id: `corrupt-mod-list-${Date.now()}`,
          type: "corrupt_archive",
          severity: "High",
          modIds: ["mod-list.json"],
          files: [modListPath],
          description:
            "Factorio mod-list.json contains invalid JSON syntax and cannot be parsed.",
          recommendedAction: "quarantine",
          targetFileToQuarantine: modListPath,
        });
      }
    }

    // 2. Scan entries in modsDir
    const dirEntries = this.listModEntries(modsDir);
    let totalScanned = 0;
    const factorioIncompatibilities: Incompatibility[] = [];

    for (const { entry, fullPath } of dirEntries) {
      if (
        entry.name === "CONFLICTS" ||
        entry.name === "mod-list.json" ||
        entry.name === "mod-settings.dat" ||
        entry.name.startsWith(".")
      ) {
        continue;
      }

      if (entry.isDirectory()) {
        // Check for Factorio `info.json` or Vintage Story `modinfo.json` inside directory
        const factorioInfoPath = path.join(fullPath, "info.json");
        const vsModInfoPath = path.join(fullPath, "modinfo.json");

        const factorio = fs.existsSync(factorioInfoPath);
        if (!factorio && !fs.existsSync(vsModInfoPath)) {
          // BeamMP server plugins are folders with a main.lua entry point.
          const mainLua = path.join(fullPath, "main.lua");
          if (!fs.existsSync(mainLua) || !fs.lstatSync(mainLua).isFile()) continue;
          totalScanned++;
          mods.push({
            id: entry.name.toLowerCase(), name: entry.name, version: "",
            fileName: entry.name, filePath: fullPath, sizeBytes: fs.statSync(mainLua).size,
            sha256: hashFileSha256(mainLua), loader: "generic", environment: "server_only", dependencies: [],
          });
          continue;
        }
        totalScanned++;
        const metadataPath = factorio ? factorioInfoPath : vsModInfoPath;
        const raw = readMetadataText(metadataPath, conflicts);
        if (raw === undefined) continue;
        const size = Buffer.byteLength(raw);
        const parsed = factorio
          ? this.parseFactorioModFromJson(raw, entry.name, fullPath, size, factorioIncompatibilities, conflicts)
          : this.parseVintageStoryModFromJson(raw, entry.name, fullPath, size, conflicts);
        if (parsed) mods.push(parsed);
        continue;
      }

      if (!entry.isFile()) {
        continue;
      }

      const suffix = path.extname(entry.name);
      const ext = suffix.toLowerCase();
      if (
        ![
          ".zip",
          ".tmod",
          ".dll",
          ".jar",
          ".pak",
          ".lua",
          ".cs",
          ".archive",
        ].includes(ext)
      ) {
        continue;
      }

      totalScanned++;
      const stat = fs.statSync(fullPath);

      // Check for 0-byte file
      if (stat.size === 0) {
        conflicts.push({
          id: `corrupt-empty-${entry.name}`,
          type: "corrupt_archive",
          severity: "Critical",
          modIds: [path.basename(entry.name, suffix)],
          files: [fullPath],
          description: `Archive or plugin file "${entry.name}" is 0 bytes (empty/corrupt).`,
          recommendedAction: "quarantine",
          targetFileToQuarantine: fullPath,
        });
        continue;
      }

      // Hashed in bounded chunks and never loaded whole: mod archives and .pak files are
      // routinely hundreds of MiB.
      const sha256 = hashFileSha256(fullPath);

      if (ext === ".zip") {
        const zipMetadata = readZipModMetadata(fullPath);
        if (zipMetadata.status === "corrupt") {
          conflicts.push({
            id: `corrupt-zip-${entry.name}`,
            type: "corrupt_archive",
            severity: "Critical",
            modIds: [path.basename(entry.name, suffix)],
            files: [fullPath],
            description: `Corrupt ZIP archive "${entry.name}": ${zipMetadata.error}`,
            recommendedAction: "quarantine",
            targetFileToQuarantine: fullPath,
          });
          continue;
        }
        if (zipMetadata.status === "not_inspected") {
          // Too large for the inspection budget, or a ZIP feature the reader does not implement.
          // The archive may be perfectly healthy: report it, never offer it for quarantine, and
          // fall through to file-name metadata so it still takes part in duplicate detection.
          conflicts.push({
            id: `not-inspected-zip-${entry.name}`,
            type: "not_inspected",
            severity: "Low",
            modIds: [path.basename(entry.name, suffix)],
            files: [fullPath],
            description: `ZIP archive "${entry.name}" was not inspected: ${zipMetadata.error}. Its metadata and dependencies are unknown.`,
            recommendedAction: "none",
          });
        }

        // Factorio info.json or Vintage Story modinfo.json inside the ZIP
        const factorioInfoBuf =
          zipMetadata.status === "ok" ? zipMetadata.factorioInfo : undefined;
        const vsModInfoBuf =
          zipMetadata.status === "ok" ? zipMetadata.vintageStoryInfo : undefined;

        if (factorioInfoBuf) {
          const parsedMod = this.parseFactorioModFromJson(
            factorioInfoBuf.toString("utf-8"),
            entry.name,
            fullPath,
            stat.size,
            factorioIncompatibilities,
            conflicts,
            sha256
          );
          if (parsedMod) {
            mods.push(parsedMod);
          }
          continue;
        }

        if (vsModInfoBuf) {
          const parsedMod = this.parseVintageStoryModFromJson(
            vsModInfoBuf.toString("utf-8"),
            entry.name,
            fullPath,
            stat.size,
            conflicts,
            sha256
          );
          if (parsedMod) {
            mods.push(parsedMod);
          }
          continue;
        }
      }

      if (ext === ".tmod") {
        // Validate .tmod header if < 4 bytes or explicitly corrupt
        const header = readFileHead(fullPath, 16);
        const headerStr = header.toString("utf-8");
        const isAllZeros = header.every((b) => b === 0);
        if (
          stat.size < 4 ||
          isAllZeros ||
          /^corrupt/i.test(headerStr.trim())
        ) {
          conflicts.push({
            id: `corrupt-tmod-${entry.name}`,
            type: "corrupt_archive",
            severity: "Critical",
            modIds: [path.basename(entry.name, suffix)],
            files: [fullPath],
            description: `Corrupt Terraria tModLoader archive "${entry.name}".`,
            recommendedAction: "quarantine",
            targetFileToQuarantine: fullPath,
          });
          continue;
        }
      }

      // Generic archive / .tmod / .dll / .pak metadata extraction from filename
      const { id, name, version } = this.extractIdAndVersionFromFileName(
        entry.name
      );
      mods.push({
        id,
        name,
        version,
        fileName: entry.name,
        filePath: fullPath,
        sizeBytes: stat.size,
        sha256,
        loader: "generic",
        environment: "both",
        dependencies: [],
      });
    }

    // 3. Detect duplicate mod IDs across scanned mods
    const byId = new Map<string, ModOrPluginMetadata[]>();
    for (const mod of mods) {
      const normalizedId = mod.id.toLowerCase();
      const list = byId.get(normalizedId) ?? [];
      list.push(mod);
      byId.set(normalizedId, list);
    }

    const isModEnabled = (modId: string): boolean => factorioEnabledMap.get(modId.toLowerCase()) ?? true;
    const isSelected = (mod: ModOrPluginMetadata): boolean => {
      if (mod.loader !== "factorio") return true;
      const pinned = factorioVersionMap.get(mod.id.toLowerCase());
      return isModEnabled(mod.id) && (pinned === undefined || mod.version === pinned);
    };

    for (const [, group] of byId.entries()) {
      const active = group.filter(isSelected);
      if (active.length > 1) {
        const sorted = [...active].sort((a, b) =>
          compareModVersions(a.version, b.version)
        );
        const oldest = sorted[0];
        conflicts.push({
          id: `duplicate-${oldest.id}`,
          type: "duplicate_id",
          severity: "High",
          modIds: [oldest.id],
          files: sorted.map((m) => m.filePath),
          description: `Duplicate mod ID "${oldest.id}" found in ${active.length} packages (${sorted
            .map((m) => `${m.fileName} v${m.version}`)
            .join(", ")}).`,
          recommendedAction: sorted.every(mod => mod.version) ? "keep_newest" : "none",
          targetFileToQuarantine: sorted.every(mod => mod.version) ? oldest.filePath : undefined,
        });
      }
    }

    // 4. Detect client-only mods on server (e.g. Vintage Story side="Client")
    for (const mod of mods) {
      if (mod.environment === "client_only") {
        conflicts.push({
          id: `client-only-${mod.id}`,
          type: "client_only_on_server",
          severity: "High",
          modIds: [mod.id],
          files: [mod.filePath],
          description: `Mod "${mod.name}" (${mod.id}) is marked client-only and should not be loaded on a dedicated server.`,
          recommendedAction: "remove_client_mod",
          targetFileToQuarantine: mod.filePath,
        });
      }
    }

    // 5. Detect Factorio disabled-yet-required dependencies, missing dependencies, and version mismatches
    for (const mod of mods) {
      // Skip dependency checks for mods that are themselves disabled in Factorio mod-list.json
      if (!isSelected(mod)) {
        continue;
      }

      for (const dep of mod.dependencies) {
        const depKey = dep.modId.toLowerCase();
        if (
          FACTORIO_BUILTIN_MODS.has(depKey) ||
          VINTAGE_STORY_BUILTIN_MODS.has(depKey)
        ) {
          // Check if built-in Factorio mod was explicitly disabled in mod-list.json
          if (dep.mandatory && !isModEnabled(dep.modId)) {
            conflicts.push({
              id: `disabled-dep-${mod.id}-${dep.modId}`,
              type: "missing_dependency",
              severity: "Critical",
              modIds: [mod.id, dep.modId],
              files: [mod.filePath],
              description: `Mod "${mod.id}" requires "${dep.modId}", which is disabled in Factorio mod-list.json.`,
              recommendedAction: "install_dependency",
              missingDependencyId: dep.modId,
            });
          }
          continue;
        }

        const installedCopies = byId.get(depKey) ?? [];
        const installedMatches = installedCopies.filter(isSelected);
        const explicitlyDisabled = !isModEnabled(dep.modId);

        if (!dep.mandatory && (explicitlyDisabled || installedMatches.length === 0)) continue;

        if (explicitlyDisabled) {
          const relatedFiles =
            installedCopies.length > 0
              ? [mod.filePath, installedCopies[0].filePath]
              : [mod.filePath];
          conflicts.push({
            id: `disabled-dep-${mod.id}-${dep.modId}`,
            type: "missing_dependency",
            severity: "Critical",
            modIds: [mod.id, dep.modId],
            files: relatedFiles,
            description: `Mod "${mod.id}" requires dependency "${dep.modId}"${
              dep.versionRange ? ` (${dep.versionRange})` : ""
            }, which is disabled in Factorio mod-list.json.`,
            recommendedAction: "install_dependency",
            missingDependencyId: dep.modId,
          });
          continue;
        }

        if (installedMatches.length === 0) {
          conflicts.push({
            id: `missing-dep-${mod.id}-${dep.modId}`,
            type: "missing_dependency",
            severity: "Critical",
            modIds: [mod.id],
            files: [mod.filePath],
            description: `Mod "${mod.id}" is missing required dependency "${dep.modId}"${
              dep.versionRange ? ` (${dep.versionRange})` : ""
            }.`,
            recommendedAction: "install_dependency",
            missingDependencyId: dep.modId,
          });
          continue;
        }

        // Check version constraint if specified
        const latestInstalled = [...installedMatches].sort((a, b) =>
          compareModVersions(b.version, a.version)
        )[0];

        if (
          dep.versionRange &&
          !this.satisfiesVersionConstraint(
            latestInstalled.version,
            dep.versionRange
          )
        ) {
          // Factorio enforces version constraints on `?` and `(?)` optional dependencies whenever
          // the target mod is installed and enabled, so mismatches remain blocking.
          conflicts.push({
            id: `version-mismatch-${mod.id}-${dep.modId}`,
            type: "version_mismatch",
            severity: "High",
            modIds: [mod.id, latestInstalled.id],
            files: [mod.filePath, latestInstalled.filePath],
            description: `Mod "${mod.id}" requires "${dep.modId}" ${dep.versionRange}, but version ${latestInstalled.version} is installed.`,
            recommendedAction: "keep_newest",
            targetFileToQuarantine: mod.filePath,
          });
        }
      }
    }

    // 6. Check Factorio `! incompatible-mod` rules
    for (const inc of factorioIncompatibilities) {
      if (!isSelected(inc.sourceMod) || !isModEnabled(inc.modId)) continue;
      const targets = (byId.get(inc.modId.toLowerCase()) ?? []).filter(isSelected);
      for (const targetMod of targets) {
        conflicts.push({
          id: `incompatible-${inc.sourceMod.id}-${targetMod.fileName}`,
          type: "version_mismatch",
          severity: "Critical",
          modIds: [inc.sourceMod.id, targetMod.id],
          files: [inc.sourceMod.filePath, targetMod.filePath],
          description: `Factorio mod "${inc.sourceMod.id}" declares incompatibility ("! ${inc.modId}") with installed mod "${targetMod.id}" ${targetMod.version}.`,
          recommendedAction: "quarantine",
          targetFileToQuarantine: targetMod.filePath,
        });
      }
    }

    const hasBlockingIssues = conflicts.some(
      (c) => c.severity === "Critical" || c.severity === "High"
    );

    return {
      directory: modsDir,
      gameFamily: "generic-amp",
      scannedAt,
      totalScanned,
      mods,
      conflicts,
      hasBlockingIssues,
    };
  }

  /** Descend only through BeamMP resource containers, never arbitrary mod folders or links. */
  private listModEntries(directory: string): Array<{ entry: fs.Dirent; fullPath: string }> {
    const results: Array<{ entry: fs.Dirent; fullPath: string }> = [];
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const fullPath = path.join(directory, entry.name);
      if (entry.isDirectory() && (entry.name.toLowerCase() === "resources" ||
          (path.basename(directory).toLowerCase() === "resources" && /^(server|client)$/i.test(entry.name)))) {
        results.push(...this.listModEntries(fullPath));
      } else {
        results.push({ entry, fullPath });
      }
    }
    return results;
  }

  private parseFactorioModFromJson(
    rawJson: string,
    fileName: string,
    filePath: string,
    sizeBytes: number,
    incompatibilities: Incompatibility[],
    conflicts: ModConflict[],
    precomputedSha256?: string
  ): ModOrPluginMetadata | null {
    try {
      const info = JSON.parse(rawJson) as FactorioInfoJson;
      if (!info || typeof info.name !== "string" || !info.name.trim()) {
        throw new Error("Factorio info.json is missing required 'name' field");
      }

      const dependencies: ModOrPluginMetadata["dependencies"] = [];
      const incompatibleIds: Array<Pick<Incompatibility, "modId" | "versionRange">> = [];

      if (Array.isArray(info.dependencies)) {
        for (const rawDep of info.dependencies) {
          if (typeof rawDep === "string") {
            const parsed = this.parseFactorioDependencyString(rawDep);
            if (!parsed) continue;
            if (parsed.incompatible) {
              incompatibleIds.push({ modId: parsed.modId, versionRange: parsed.versionRange });
            } else {
              dependencies.push({
                modId: parsed.modId,
                versionRange: parsed.versionRange,
                mandatory: parsed.mandatory,
              });
            }
          } else if (
            rawDep && typeof rawDep === "object" && typeof rawDep.modId === "string" && rawDep.modId.trim() &&
            (rawDep.versionRange === undefined || typeof rawDep.versionRange === "string") &&
            (rawDep.mandatory === undefined || typeof rawDep.mandatory === "boolean")
          ) {
            dependencies.push({
              modId: rawDep.modId.trim(),
              versionRange: rawDep.versionRange,
              mandatory: rawDep.mandatory ?? true,
            });
          }
        }
      }

      const sha256 =
        precomputedSha256 ??
        crypto.createHash("sha256").update(rawJson).digest("hex");

      const authors = Array.isArray(info.author)
        ? info.author
        : typeof info.author === "string"
          ? [info.author]
          : undefined;

      const metadata: ModOrPluginMetadata = {
        id: info.name.trim(),
        name: (info.title ?? info.name).trim(),
        version: (info.version ?? "").trim(),
        fileName,
        filePath,
        sizeBytes,
        sha256,
        loader: "factorio",
        environment: "both",
        dependencies,
        authors,
      };

      for (const inc of incompatibleIds) {
        incompatibilities.push({ sourceMod: metadata, ...inc });
      }

      return metadata;
    } catch (err) {
      conflicts.push({
        id: `corrupt-factorio-info-${fileName}`,
        type: "corrupt_archive",
        severity: "Critical",
        modIds: [fileName],
        files: [filePath],
        description: `Invalid Factorio info.json in "${fileName}": ${
          errorMessage(err)
        }`,
        recommendedAction: "quarantine",
        targetFileToQuarantine: filePath,
      });
      return null;
    }
  }

  private parseFactorioDependencyString(raw: string): {
    modId: string;
    versionRange?: string;
    mandatory: boolean;
    incompatible: boolean;
  } | null {
    let working = raw.trim();
    if (!working) return null;

    let mandatory = true;
    let incompatible = false;

    if (working.startsWith("!")) {
      incompatible = true;
      mandatory = false;
      working = working.slice(1).trim();
    } else if (working.startsWith("(?)")) {
      mandatory = false;
      working = working.slice(3).trim();
    } else if (working.startsWith("?")) {
      mandatory = false;
      working = working.slice(1).trim();
    } else if (working.startsWith("~")) {
      mandatory = true;
      working = working.slice(1).trim();
    }

    const match = /^([A-Za-z0-9_.-]+)(?:\s*(<=|>=|==|=|<|>)\s*([0-9A-Za-z_.-]+))?$/.exec(
      working
    );
    if (!match) {
      return null;
    }

    const modId = match[1];
    const op = match[2];
    const ver = match[3];
    const versionRange = op && ver ? `${op} ${ver}` : undefined;

    return {
      modId,
      versionRange,
      mandatory,
      incompatible,
    };
  }

  private parseVintageStoryModFromJson(
    rawJson: string,
    fileName: string,
    filePath: string,
    sizeBytes: number,
    conflicts: ModConflict[],
    precomputedSha256?: string
  ): ModOrPluginMetadata | null {
    try {
      const info = JSON.parse(rawJson) as VintageStoryModInfoJson;
      const modId = (info.modid ?? info.name ?? "").trim();
      if (!modId) {
        throw new Error("Vintage Story modinfo.json is missing 'modid'");
      }

      const dependencies: ModOrPluginMetadata["dependencies"] = [];
      if (info.dependencies && typeof info.dependencies === "object") {
        for (const [depId, minVer] of Object.entries(info.dependencies)) {
          dependencies.push({
            modId: depId,
            versionRange: minVer ? `>= ${minVer}` : undefined,
            mandatory: true,
          });
        }
      }

      const sideLower = (info.side ?? "universal").toLowerCase();
      const environment: ModEnvironment =
        sideLower === "client"
          ? "client_only"
          : sideLower === "server"
            ? "server_only"
            : "both";

      const sha256 =
        precomputedSha256 ??
        crypto.createHash("sha256").update(rawJson).digest("hex");

      return {
        id: modId,
        name: (info.name ?? modId).trim(),
        version: (info.version ?? "").trim(),
        fileName,
        filePath,
        sizeBytes,
        sha256,
        loader: "generic",
        environment,
        dependencies,
        authors: info.authors,
      };
    } catch (err) {
      conflicts.push({
        id: `corrupt-vs-modinfo-${fileName}`,
        type: "corrupt_archive",
        severity: "Critical",
        modIds: [fileName],
        files: [filePath],
        description: `Invalid Vintage Story modinfo.json in "${fileName}": ${
          errorMessage(err)
        }`,
        recommendedAction: "quarantine",
        targetFileToQuarantine: filePath,
      });
      return null;
    }
  }

  private extractIdAndVersionFromFileName(fileName: string): {
    id: string;
    name: string;
    version: string;
  } {
    const ext = path.extname(fileName);
    const base = path.basename(fileName, ext);
    const match = /^(.+?)[_-]v?(\d+\.\d+(?:\.\d+)?(?:-[A-Za-z0-9.]+)?)$/.exec(
      base
    );
    if (match) {
      return {
        id: match[1].toLowerCase(),
        name: match[1],
        version: match[2],
      };
    }
    return {
      id: base.toLowerCase(),
      name: base,
      version: "",
    };
  }



  private satisfiesVersionConstraint(
    installedVersion: string,
    constraint: string
  ): boolean {
    const trimmed = constraint.trim();
    const match = /^(<=|>=|==|=|<|>)\s*([0-9A-Za-z_.-]+)$/.exec(trimmed);
    if (!match) {
      return true;
    }
    const op = match[1];
    const targetVer = match[2];
    const cmp = compareModVersions(installedVersion, targetVer);
    switch (op) {
      case ">=":
        return cmp >= 0;
      case "<=":
        return cmp <= 0;
      case ">":
        return cmp > 0;
      case "<":
        return cmp < 0;
      default: // Both equality operators matched by the expression above.
        return cmp === 0;
    }
  }

  /**
   * Quarantines conflicting/duplicate files into `quarantineDir` (`CONFLICTS/<sessionId>`),
   * supporting `dryRun`.
   */
  public async resolveConflicts(
    report: ConflictReport,
    policy: ConflictResolutionPolicy,
    options?: { dryRun?: boolean; quarantineDir?: string }
  ): Promise<ConflictResolutionResult> {
    return options?.dryRun ? this.resolveConflictsInternal(report, policy, options) : withPathOperation(report.directory, () => this.resolveConflictsInternal(report, policy, options));
  }

  private async resolveConflictsInternal(
    report: ConflictReport,
    policy: ConflictResolutionPolicy,
    options?: { dryRun?: boolean; quarantineDir?: string }
  ): Promise<ConflictResolutionResult> {
    const dryRun = options?.dryRun ?? false;
    const sessionId = `generic-${Date.now()}-${crypto
      .randomBytes(3)
      .toString("hex")}`;

    // Policy decides what to quarantine; the shared helper decides where it goes and moves it.
    const plan: QuarantineRequest[] = [];
    const remainingConflicts: ModConflict[] = [];
    const planned = new Set<string>();
    let resolvedConflicts = 0;

    const duplicateCopies = createDuplicateLookup(report.mods);

    // Plans one file or directory for quarantine. Returns false when it no longer exists:
    // nothing is journaled for it and its conflict is not counted as resolved by this run.
    const quarantineTarget = (filePath: string, reason: string): boolean => {
      if (!filePath) {
        return false;
      }
      const key = path.resolve(filePath);
      if (planned.has(key)) {
        return true;
      }
      if (!fs.existsSync(filePath)) {
        return false;
      }
      planned.add(key);
      plan.push({ from: filePath, reason });
      return true;
    };
    /** Plans every target; the conflict is resolved when at least one of them was planned. */
    const quarantineAll = (
      conflict: ModConflict,
      targets: string[],
      reason: string
    ): void => {
      let plannedAny = false;
      for (const target of targets) {
        plannedAny = quarantineTarget(target, reason) || plannedAny;
      }
      if (plannedAny) {
        resolvedConflicts++;
      } else {
        remainingConflicts.push(conflict);
      }
    };

    for (const conflict of report.conflicts) {
      if (conflict.type === "corrupt_archive") {
        if (policy === "remove_client_mods") {
          remainingConflicts.push(conflict);
          continue;
        }
        const target = conflict.targetFileToQuarantine ?? conflict.files[0];
        if (target && quarantineTarget(target, conflict.description)) {
          resolvedConflicts++;
        } else {
          remainingConflicts.push(conflict);
        }
        continue;
      }

      if (conflict.type === "client_only_on_server") {
        if (
          policy === "remove_client_mods" ||
          policy === "quarantine_all_conflicting"
        ) {
          quarantineAll(conflict, conflict.files, conflict.description);
        } else {
          remainingConflicts.push(conflict);
        }
        continue;
      }

      if (conflict.type === "duplicate_id") {
        const candidates = duplicateCopies(conflict.files);
        if (policy === "remove_client_mods" || !candidates.length) {
          remainingConflicts.push(conflict);
          continue;
        }

        const sortedFiles = candidates.sort((a, b) => compareModVersions(a.version, b.version))
          .map(mod => mod.filePath);

        if (policy === "keep_newest") {
          quarantineAll(
            conflict,
            sortedFiles.slice(0, -1),
            `Duplicate mod "${conflict.modIds[0]}": keeping newest package`
          );
        } else if (policy === "keep_oldest") {
          quarantineAll(
            conflict,
            sortedFiles.slice(1),
            `Duplicate mod "${conflict.modIds[0]}": keeping oldest package`
          );
        } else if (policy === "quarantine_all_conflicting") {
          // Keeps the newest copy: removing every copy would uninstall the mod.
          quarantineAll(conflict, sortedFiles.slice(0, -1), conflict.description);
        } else {
          remainingConflicts.push(conflict);
        }
        continue;
      }

      if (conflict.type === "version_mismatch") {
        if (policy === "quarantine_all_conflicting" && conflict.recommendedAction !== "none") {
          const target = conflict.targetFileToQuarantine ?? conflict.files[0];
          if (target) {
            quarantineAll(conflict, [target], conflict.description);
            continue;
          }
        }
        remainingConflicts.push(conflict);
        continue;
      }

      if (conflict.type === "missing_dependency") {
        if (policy === "quarantine_all_conflicting" && conflict.files[0]) {
          quarantineAll(conflict, [conflict.files[0]], conflict.description);
          continue;
        }
        remainingConflicts.push(conflict);
        continue;
      }

      remainingConflicts.push(conflict);
    }

    // One call for the whole plan: destinations mirror each entry's path under the mods
    // directory, everything is validated and journaled before the first move, and a dry run
    // returns the identical plan. A QuarantineError propagates unchanged so the caller can
    // journal a partial run.
    const quarantineRoot = options?.quarantineDir
      ? path.resolve(options.quarantineDir)
      : path.join(path.resolve(report.directory), "CONFLICTS");
    const outcome =
      plan.length > 0
        ? await quarantineEntries(plan, {
            modsDir: report.directory,
            sessionId,
            quarantineDir: options?.quarantineDir,
            policy,
            gameFamily: "generic-amp",
            dryRun,
          })
        : { quarantineDir: path.join(quarantineRoot, sessionId), movedFiles: [] };

    return {
      sessionId,
      policy,
      dryRun,
      quarantineDir: outcome.quarantineDir,
      resolvedConflicts,
      movedFiles: outcome.movedFiles,
      remainingConflicts,
    };
  }

  /**
   * Validates Factorio save `.zip` archives, Terraria `.wld` files,
   * Space Engineers `Sandbox.sbc` + `SANDBOX_0_0_0_.sbs`, or generic non-empty save directories.
   */
  public async validateSave(savePath: string): Promise<{
    valid: boolean;
    issues: string[];
    detectedSaveFormat?: string;
  }> {
    const issues: string[] = [];

    const stat = fs.statSync(savePath, { throwIfNoEntry: false });
    if (!stat) {
      return {
        valid: false,
        issues: [`Save path does not exist: ${savePath}`],
      };
    }

    if (stat.isFile()) {
      const ext = path.extname(savePath).toLowerCase();
      const baseName = path.basename(savePath).toLowerCase();

      if (ext === ".zip") {
        return this.validateFactorioSaveZip(savePath);
      }

      if (ext === ".wld") {
        return this.validateTerrariaWldFile(savePath);
      }

      if (baseName === "sandbox.sbc") {
        return this.validateSpaceEngineersSaveDir(path.dirname(savePath));
      }

      if (stat.size === 0) {
        return {
          valid: false,
          issues: [`Save file "${path.basename(savePath)}" is 0 bytes`],
          detectedSaveFormat: "generic-file",
        };
      }

      return {
        valid: true,
        issues: [],
        detectedSaveFormat: "generic-file",
      };
    }

    if (stat.isDirectory()) {
      const entries = fs.readdirSync(savePath);
      const lowerEntries = new Set(entries.map((e) => e.toLowerCase()));

      // 1. Space Engineers Save Directory (`Sandbox.sbc` + `SANDBOX_0_0_0_.sbs`)
      if (
        lowerEntries.has("sandbox.sbc") ||
        lowerEntries.has("sandbox_0_0_0_.sbs") ||
        lowerEntries.has("sandbox_0_0_0_.sbsb5") ||
        lowerEntries.has("sandbox_config.sbc")
      ) {
        return this.validateSpaceEngineersSaveDir(savePath);
      }

      // 2. Every present world data file must be usable.
      const levels = entries.filter((file) => FACTORIO_LEVEL_FILE.test(file));
      if (levels.length) {
        for (const name of levels) {
          const level = fs.statSync(path.join(savePath, name));
          if (!level.isFile()) {
            issues.push(`Factorio save entry "${name}" is not a file`);
          } else if (!level.size) {
            issues.push(`Factorio save file "${name}" is 0 bytes`);
          }
        }
        return {
          valid: issues.length === 0,
          issues,
          detectedSaveFormat: "factorio-save",
        };
      }

      // 3. Directory containing Factorio `.zip` save archive(s)
      const zipFiles = entries.filter((e) => e.toLowerCase().endsWith(".zip"));
      if (zipFiles.length > 0) {
        for (const zf of zipFiles) {
          const res = this.validateFactorioSaveZip(path.join(savePath, zf));
          if (!res.valid) {
            issues.push(...res.issues);
          }
        }
        return {
          valid: issues.length === 0,
          issues,
          detectedSaveFormat: "factorio-zip",
        };
      }

      // 4. Directory containing Terraria `.wld` file(s)
      const wldFiles = entries.filter((e) => e.toLowerCase().endsWith(".wld"));
      if (wldFiles.length > 0) {
        for (const wf of wldFiles) {
          const res = this.validateTerrariaWldFile(path.join(savePath, wf));
          if (!res.valid) {
            issues.push(...res.issues);
          }
        }
        return {
          valid: issues.length === 0,
          issues,
          detectedSaveFormat: "terraria-wld",
        };
      }

      // 5. Generic non-empty save directory
      const allFiles = this.collectFilesRecursive(savePath);
      if (allFiles.length === 0) {
        return {
          valid: false,
          issues: ["Save directory is empty (contains no files)"],
          detectedSaveFormat: "generic-directory",
        };
      }

      const nonEmptyFiles = allFiles.filter((f) => fs.statSync(f).size > 0);
      if (nonEmptyFiles.length === 0) {
        return {
          valid: false,
          issues: ["All files in save directory are 0 bytes (corrupt)"],
          detectedSaveFormat: "generic-directory",
        };
      }

      return {
        valid: true,
        issues: [],
        detectedSaveFormat: "generic-directory",
      };
    }

    return {
      valid: false,
      issues: [`Unsupported filesystem entry at ${savePath}`],
    };
  }

  private validateFactorioSaveZip(zipPath: string): {
    valid: boolean;
    issues: string[];
    detectedSaveFormat: string;
  } {
    const issues: string[] = [];
    const stat = fs.statSync(zipPath);
    if (!stat.isFile()) {
      return { valid: false, issues: [`"${path.basename(zipPath)}" is not a file`], detectedSaveFormat: "factorio-zip" };
    }
    if (stat.size < 22) {
      return {
        valid: false,
        issues: [
          `Factorio save archive "${path.basename(zipPath)}" is empty or truncated (< 22 bytes)`,
        ],
        detectedSaveFormat: "factorio-zip",
      };
    }

    // Read through the central directory with positioned reads: the archive is never loaded
    // whole, and listing its entries inflates nothing.
    const opened = tryOpenZipArchive(zipPath);
    if (!opened.ok) {
      return {
        valid: false,
        issues: [
          opened.reason === "corrupt"
            ? `Factorio save archive "${path.basename(zipPath)}" is corrupt: ${opened.error}`
            : // Over a budget or an unimplemented ZIP feature is not evidence of damage.
              `Factorio save archive "${path.basename(zipPath)}" could not be verified (${
                opened.reason === "over_budget"
                  ? "too large to verify"
                  : "unsupported archive format"
              }): ${opened.error}. It was not checked and is not known to be corrupt.`,
        ],
        detectedSaveFormat: "factorio-zip",
      };
    }

    let fileCount = 0;
    let hasLevelDat = false;
    let damagedEntry: string | undefined;
    try {
      // Integrity pass within a fixed budget: each entry small enough is inflated, CRC-checked
      // and dropped. Entries over the budget are only listed, never inflated.
      let verifiedBytes = 0;
      for (const entry of opened.archive.entries) {
        if (entry.isDirectory) continue;
        fileCount++;
        const level = FACTORIO_LEVEL_FILE.test(path.posix.basename(entry.name));
        if (level) {
          hasLevelDat = true;
          if (!entry.uncompressedSize) {
            issues.push(`Factorio save archive "${path.basename(zipPath)}" contains "${entry.name}" with 0 bytes`);
          }
        }
        if (
          entry.uncompressedSize > MAX_GENERIC_ZIP_ENTRY_BYTES ||
          verifiedBytes + entry.uncompressedSize > MAX_GENERIC_SAVE_VERIFY_BYTES
        ) {
          continue;
        }
        try {
          verifiedBytes += opened.archive.readEntry(entry, {
            maxOutputLength: MAX_GENERIC_ZIP_ENTRY_BYTES,
          }).length;
        } catch (err) {
          if (isZipReadError(err) && err.reason !== "corrupt") {
            if (level) {
              issues.push(`World data "${entry.name}" in "${path.basename(zipPath)}" could not be verified: ${err.message}`);
            }
            continue;
          }
          damagedEntry = errorMessage(err);
          break;
        }
      }
    } finally {
      opened.archive.close();
    }
    if (damagedEntry !== undefined) {
      return {
        valid: false,
        issues: [
          `Factorio save archive "${path.basename(zipPath)}" is corrupt: ${damagedEntry}`,
        ],
        detectedSaveFormat: "factorio-zip",
      };
    }

    if (!fileCount) {
      return {
        valid: false,
        issues: [
          `Factorio save archive "${path.basename(zipPath)}" contains no files`,
        ],
        detectedSaveFormat: "factorio-zip",
      };
    }

    if (!hasLevelDat) {
      issues.push(
        `Factorio save archive "${path.basename(zipPath)}" is missing required level.dat / level.dat0 world data`
      );
    }

    return {
      valid: issues.length === 0,
      issues,
      detectedSaveFormat: "factorio-zip",
    };
  }

  private validateTerrariaWldFile(wldPath: string): {
    valid: boolean;
    issues: string[];
    detectedSaveFormat: string;
  } {
    const issues: string[] = [];
    const stat = fs.statSync(wldPath);

    if (!stat.isFile()) {
      return { valid: false, issues: [`"${path.basename(wldPath)}" is not a file`], detectedSaveFormat: "terraria-wld" };
    }
    if (stat.size < 16) {
      return {
        valid: false,
        issues: [
          `Terraria world file "${path.basename(wldPath)}" is empty or truncated (${stat.size} bytes)`,
        ],
        detectedSaveFormat: "terraria-wld",
      };
    }

    // Only the header is examined, so only the header is read (worlds can be very large).
    const buf = readFileHead(wldPath, 64);
    const headerSlice = buf.subarray(0, Math.min(64, buf.length));
    const headerAscii = headerSlice.toString("latin1");
    const isAllZeros = headerSlice.every((b) => b === 0);

    if (isAllZeros) {
      issues.push(
        `Terraria world file "${path.basename(wldPath)}" has an all-zero corrupt header`
      );
    } else if (/corrupt|invalid/i.test(headerAscii)) {
      issues.push(
        `Terraria world file "${path.basename(wldPath)}" contains a corrupt header signature`
      );
    } else {
      // Check standard Terraria 1.2+ "relogic" signature at offset 4 or beginning
      const magicAt4 = buf.subarray(4, 11).toString("ascii").toLowerCase();
      const hasRelogic =
        magicAt4 === "relogic" || headerAscii.toLowerCase().includes("relogic");
      const versionInt = buf.readInt32LE(0);
      if (!hasRelogic && (versionInt <= 0 || versionInt > 100000)) {
        issues.push(
          `Terraria world file "${path.basename(wldPath)}" is missing valid Re-Logic ("relogic") header magic`
        );
      }
    }

    return {
      valid: issues.length === 0,
      issues,
      detectedSaveFormat: "terraria-wld",
    };
  }

  private validateSpaceEngineersSaveDir(dirPath: string): {
    valid: boolean;
    issues: string[];
    detectedSaveFormat: string;
  } {
    const issues: string[] = [];
    const entries = fs.existsSync(dirPath) ? fs.readdirSync(dirPath) : [];
    const entryMap = new Map(entries.map((e) => [e.toLowerCase(), e]));

    const sandboxSbcName = entryMap.get("sandbox.sbc");
    if (!sandboxSbcName) {
      issues.push(
        "Space Engineers save directory is missing required Sandbox.sbc checkpoint file"
      );
    } else {
      const sbcPath = path.join(dirPath, sandboxSbcName);
      const sbcStat = fs.statSync(sbcPath);
      if (!sbcStat.isFile()) {
        issues.push("Space Engineers Sandbox.sbc is not a file");
      } else if (sbcStat.size === 0) {
        issues.push("Space Engineers Sandbox.sbc file is 0 bytes");
      } else {
        // Only the two ends are examined, so only the two ends are read.
        const sbcHead = readFileHead(sbcPath, 256).toString("utf-8").trimStart();
        const sbcTail = readFileTail(sbcPath, 256).toString("utf-8").trimEnd();
        if (!sbcHead.startsWith("<") || !sbcTail.endsWith(">")) {
          issues.push(
            "Space Engineers Sandbox.sbc is not valid XML (corrupt checkpoint)"
          );
        }
      }
    }

    const sectorName =
      entryMap.get("sandbox_0_0_0_.sbs") ??
      entryMap.get("sandbox_0_0_0_.sbsb5");
    if (!sectorName) {
      issues.push(
        "Space Engineers save directory is missing required sector file SANDBOX_0_0_0_.sbs"
      );
    } else {
      const sbsPath = path.join(dirPath, sectorName);
      const sbsStat = fs.statSync(sbsPath);
      if (!sbsStat.isFile()) {
        issues.push(`Space Engineers sector "${sectorName}" is not a file`);
      } else if (sbsStat.size === 0) {
        issues.push(
          `Space Engineers sector file "${sectorName}" is 0 bytes (corrupt)`
        );
      }
    }

    return {
      valid: issues.length === 0,
      issues,
      detectedSaveFormat: "space-engineers",
    };
  }

  private collectFilesRecursive(dir: string): string[] {
    const results: string[] = [];
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        results.push(...this.collectFilesRecursive(fullPath));
      } else if (entry.isFile()) {
        results.push(fullPath);
      }
    }
    return results;
  }

  /**
   * Delegates to `ConfigEngine` from `@amp-manager/sync-engine` to auto-detect and validate
   * `.json`, `.ini`, `.toml`, `.yaml`, `.xml`, `.properties`, or `.lua` config files,
   * plus Factorio `server-settings.json` and Terraria `serverconfig.txt` checks.
   */
  public async validateConfig(
    filePath: string,
    content: string
  ): Promise<ConfigValidationReport> {
    const lowerBase = path.basename(filePath).toLowerCase();
    const schemaRules: ConfigSchemaRule[] = [];

    // 1. Factorio `server-settings.json` schema rules
    if (lowerBase === "server-settings.json") {
      schemaRules.push(
        {
          key: "name",
          required: true,
          type: "string",
          severity: "High",
          message:
            "Factorio server-settings.json requires a non-empty server 'name'.",
          suggestedValue: "Factorio AMP Server",
        },
        {
          key: "max_players",
          type: "number",
          min: 0,
          max: 65535,
          severity: "High",
          message:
            "Factorio 'max_players' must be a number between 0 (unlimited) and 65535.",
          suggestedValue: 0,
        },
        {
          key: "autosave_interval",
          type: "number",
          min: 0,
          severity: "Medium",
          message: "Factorio 'autosave_interval' must be >= 0 minutes.",
          suggestedValue: 10,
        },
        {
          key: "autosave_slots",
          type: "number",
          min: 1,
          severity: "Medium",
          message: "Factorio 'autosave_slots' must be at least 1.",
          suggestedValue: 5,
        }
      );
    }

    // 2. Terraria `serverconfig.txt` schema rules
    if (lowerBase === "serverconfig.txt") {
      schemaRules.push(
        {
          key: "port",
          type: "number",
          min: 1,
          max: 65535,
          severity: "High",
          message: "Terraria 'port' must be between 1 and 65535.",
          suggestedValue: 7777,
        },
        {
          key: "maxplayers",
          type: "number",
          min: 1,
          max: 255,
          severity: "High",
          message: "Terraria 'maxplayers' must be between 1 and 255.",
          suggestedValue: 16,
        },
        {
          key: "difficulty",
          type: "number",
          min: 0,
          max: 3,
          severity: "Medium",
          message:
            "Terraria 'difficulty' must be 0 (Normal), 1 (Expert), 2 (Master), or 3 (Journey).",
          suggestedValue: 0,
        },
        {
          key: "autocreate",
          type: "number",
          min: 1,
          max: 3,
          severity: "Medium",
          message:
            "Terraria 'autocreate' world size must be 1 (Small), 2 (Medium), or 3 (Large).",
          suggestedValue: 2,
        }
      );
    }

    // Normalize .sbc (Space Engineers XML) extension if needed
    const effectivePath = lowerBase.endsWith(".sbc")
      ? `${filePath}.xml`
      : filePath;

    const report = this.configEngine.validate(
      effectivePath,
      content,
      schemaRules
    );
    report.filePath = filePath;

    // 3. Additional syntax & universal port/range checks
    if (!content || content.trim().length === 0) {
      report.issues.push({
        key: "$empty",
        value: "",
        severity: "High",
        message: "Configuration file is empty.",
      });
    }

    if (report.format === "ini") {
      const lines = content.split(/\r?\n/);
      for (let i = 0; i < lines.length; i++) {
        const trimmed = lines[i].trim();
        if (trimmed.startsWith("[") && !trimmed.endsWith("]")) {
          report.issues.push({
            key: "$syntax",
            value: trimmed,
            severity: "Critical",
            message: `Unclosed INI section header on line ${i + 1}: ${trimmed}`,
          });
        }
      }
    }

    // Factorio public visibility check without credentials
    if (lowerBase === "server-settings.json" && report.issues.length === 0) {
      const visibility = report.parsedData.visibility as
        | Record<string, unknown>
        | undefined;
      if (
        visibility &&
        visibility.public === true &&
        !report.parsedData.username &&
        !report.parsedData.token
      ) {
        report.issues.push({
          key: "visibility.public",
          value: true,
          severity: "Medium",
          message:
            "Factorio visibility.public is true, but no Factorio.com 'username' or 'token' is configured.",
          suggestedValue: false,
        });
      }
    }

    // Universal port range validation across any format
    this.validateUniversalPortBounds(report.parsedData, "", report.issues);

    const hasBlocking = report.issues.some(
      (i) =>
        i.severity === "Critical" ||
        i.severity === "High" ||
        i.severity === "Medium"
    );
    report.valid = !hasBlocking;

    return report;
  }

  private validateUniversalPortBounds(
    obj: Record<string, unknown>,
    prefix: string,
    issues: ConfigValidationIssue[]
  ): void {
    for (const [key, value] of Object.entries(obj)) {
      const fullKey = prefix ? `${prefix}.${key}` : key;
      if (
        value !== null &&
        typeof value === "object" &&
        !Array.isArray(value)
      ) {
        this.validateUniversalPortBounds(
          value as Record<string, unknown>,
          fullKey,
          issues
        );
        continue;
      }

      if (
        /^(?:port|server[-_]?port|game[-_]?port|query[-_]?port|rcon[-_]?port|steam[-_]?port)$/i.test(
          key
        )
      ) {
        const alreadyReported = issues.some((i) => i.key === fullKey);
        if (!alreadyReported && (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > 65535)) {
          issues.push({
            key: fullKey,
            value,
            severity: "High",
            message: `Port "${fullKey}" (${value}) must be an integer between 1 and 65535.`,
            suggestedValue: 27015,
          });
        }
      }
    }
  }

  /**
   * Optional mod update checker interface implementation.
   */
  public async checkModUpdates(
    mods: ModOrPluginMetadata[]
  ): Promise<
    Array<{
      modId: string;
      currentVersion: string;
      latestVersion: string;
      updateAvailable: boolean;
      downloadUrl?: string;
    }>
  > {
    if (mods.length) throw new Error("Update checking is unsupported for the generic adapter; installed versions are not evidence that no updates exist.");
    return [];
  }
}

export type {
  AmpInstance,
  ConflictReport,
  ConflictResolutionPolicy,
  ConflictResolutionResult,
  ConfigValidationIssue,
  ConfigValidationReport,
  DiagnosticSeverity,
  GameFamilyId,
  IGameAdapter,
  LogAnalysisReport,
  ModConflict,
  ModOrPluginMetadata,
  ParsedLogEntry,
};
