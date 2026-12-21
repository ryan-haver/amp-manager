import {
  boundedFetch, compareModVersions as compareSemver, ConfigEngine, createDuplicateLookup, quarantineEntries, usableModVersion,
  withPathOperation, type QuarantineRequest,
} from "@amp-manager/sync-engine";
import { UniversalLogAnalyzer } from "@amp-manager/diagnostics";
import * as crypto from "node:crypto";
import fs from "node:fs";
import { Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import * as path from "node:path";
import * as zlib from "node:zlib";
import type {
  UniversalLogAnalyzer as UniversalLogAnalyzerClass,
  LogPatternRule,
} from "@amp-manager/diagnostics";
import type {
  AmpInstance,
  ConfigValidationIssue,
  ConfigValidationReport,
  ConflictReport,
  ConflictResolutionPolicy,
  ConflictResolutionResult,
  DiagnosticSeverity,
  GameFamilyId,
  IGameAdapter,
  LogAnalysisReport,
  ModConflict,
  ModEnvironment,
  ModOrPluginMetadata,
} from "@amp-manager/types";

export interface ThunderstoreManifest {
  name?: string;
  author?: string;
  version_number?: string;
  website_url?: string;
  description?: string;
  dependencies?: string[];
  environment?: string;
  client_only?: boolean;
  side?: string;
}

export interface ThunderstorePackageApiResponse {
  namespace?: string;
  name?: string;
  full_name?: string;
  latest?: {
    version_number?: string;
    download_url?: string;
    dependencies?: string[];
  };
  version_number?: string;
  download_url?: string;
}

export type FetchLike = (
  input: string | URL | Request,
  init?: RequestInit
) => Promise<{
  ok: boolean;
  status: number;
  json(): Promise<unknown>;
}>;

export interface BepInExAdapterOptions {
  fetchImpl?: FetchLike;
  thunderstoreBaseUrl?: string;
}

const PORT_KEY = /(?:^|[.\s_]|server|query|rcon|controlpanel|telnet|webdashboard)port$/i;
const INTEGER_TYPES = new Map<string, [bigint, bigint]>([
  ["byte", [0n, 255n]], ["sbyte", [-128n, 127n]],
  ["int16", [-32768n, 32767n]], ["uint16", [0n, 65535n]],
  ["int32", [-2147483648n, 2147483647n]], ["uint32", [0n, 4294967295n]],
  ["int64", [-9223372036854775808n, 9223372036854775807n]], ["uint64", [0n, 18446744073709551615n]],
]);

function inIntegerRange(text: string, [min, max]: [bigint, bigint]): boolean {
  if (!/^[+-]?\d+$/.test(text)) return false;
  const digits = text.replace(/^([+-]?)0+(?=\d)/, "$1");
  if (digits.length > 21) return false;
  const value = BigInt(digits);
  return value >= min && value <= max;
}

function validNumber(value: unknown, min: number, max: number) {
  return typeof value === "number" && Number.isInteger(value) && value >= min && value <= max;
}

/**
 * Specialized log pattern rules for Unity + BepInEx / Harmony servers:
 * Valheim, V Rising, 7 Days to Die, Risk of Rain 2, Lethal Company, Core Keeper, Subnautica Nitrox.
 */
export const BEPINEX_LOG_RULES: LogPatternRule[] = [
  {
    id: "bepinex-missing-plugin-dependency",
    category: "Dependency",
    severity: "Critical",
    gameFamilies: ["bepinex"],
    pattern:
      /Could\s+not\s+load\s+\[([^\]]+)\]\s+because\s+it\s+has\s+missing\s+dependencies\s*:\s*([^\r\n]+)/i,
    description:
      "BepInEx failed to load a plugin because one or more mandatory plugin dependencies are missing.",
    suggestedSolutions: [
      "Install the missing dependency package(s) from Thunderstore into BepInEx/plugins.",
      "Verify that installed dependency versions satisfy the plugin's minimum version requirements.",
      "Check BepInEx/LogOutput.log for earlier load failures in the dependency plugin.",
    ],
    extractAffected: (match) => {
      const names = match[2].split(/[,;]+/).map(dep => dep
        .replace(/\([^)]*\)/g, "")
        .replace(/\bv?\d+\.\d+(?:\.\d+)?\b/gi, "")
        .trim());
      return [match[1].trim(), ...names].filter(Boolean);
    },
  },
  {
    id: "bepinex-incompatible-plugin-dependency",
    category: "Dependency",
    severity: "Critical",
    gameFamilies: ["bepinex"],
    pattern:
      /Could\s+not\s+load\s+\[([^\]]+)\]\s+because\s+it\s+is\s+incompatible\s+with\s*:\s*([^\r\n]+)/i,
    description:
      "BepInEx skipped loading a plugin due to an explicitly declared incompatibility.",
    suggestedSolutions: [
      "Remove or quarantine one of the mutually incompatible BepInEx plugins.",
      "Check Thunderstore documentation for compatibility patches between the listed plugins.",
    ],
    extractAffected: (match) =>
      [match[1].trim(), match[2].trim()].filter(Boolean),
  },
  {
    id: "bepinex-harmony-patch-exception",
    category: "HarmonyPatch",
    severity: "High",
    gameFamilies: ["bepinex"],
    pattern:
      /(?:HarmonyLib\.)?HarmonyException|(?:Failed\s+to\s+patch|Error\s+patching|Patching\s+exception\s+in\s+method)|(?:\b(?:Prefix|Postfix|Transpiler|Finalizer)\b.*(?:failed|exception|error))|\[(?:Error|Fatal)\s*:\s*HarmonyX?\]/i,
    description:
      "Harmony runtime method patching (Prefix/Postfix/Transpiler) failed in a BepInEx plugin.",
    suggestedSolutions: [
      "Update the failing BepInEx plugin to a build compiled against the current game version.",
      "Check if multiple BepInEx plugins patch the same game method with conflicting Harmony prefixes or transpilers.",
      "Quarantine the offending plugin DLL in BepInEx/plugins and restart the server.",
    ],
    extractAffected: (_match, text) => extractDotNetAssembliesFromText(text),
  },
  {
    id: "bepinex-dotnet-missing-method-or-type",
    category: "ClassLoading",
    severity: "High",
    gameFamilies: ["bepinex"],
    pattern:
      /\b(?:System\.)?(?:MissingMethodException|MissingFieldException|TypeLoadException|ReflectionTypeLoadException|BadImageFormatException|FileNotFoundException:\s*Could\s+not\s+load\s+file\s+or\s+assembly)\b/i,
    description:
      ".NET assembly type or method loading error inside a BepInEx / Unity plugin (often caused by game update breaking API signatures).",
    suggestedSolutions: [
      "Update the affected plugin DLL to match the current dedicated server game build.",
      "Ensure all required companion DLLs are present in the plugin folder.",
      "Remove client-only plugins referencing UnityEngine.UI or audio/rendering assemblies from the dedicated server.",
    ],
    extractAffected: (_match, text) => extractDotNetAssembliesFromText(text),
  },
  {
    id: "bepinex-null-reference-exception",
    category: "HarmonyPatch",
    severity: "High",
    gameFamilies: ["bepinex"],
    pattern:
      /\b(?:System\.)?NullReferenceException:\s*Object\s+reference\s+not\s+set\s+to\s+an\s+instance\s+of\s+an\s+object/i,
    description:
      "Unhandled NullReferenceException thrown during Unity lifecycle or Harmony patch execution.",
    suggestedSolutions: [
      "Inspect the stack trace for the plugin namespace or Harmony Prefix/Postfix method that threw the NullReferenceException.",
      "Verify that the plugin is compatible with dedicated/headless server mode (where local player/camera objects are null).",
      "Update or quarantine the plugin assembly shown at the top of the stack trace.",
    ],
    extractAffected: (_match, text) => extractDotNetAssembliesFromText(text),
  },
  {
    id: "valheim-znet-incompatible-version",
    category: "Network",
    severity: "High",
    gameFamilies: ["bepinex"],
    pattern:
      /\b(?:ZNet\b.*incompatible\s+version|Peer\s+[^\r\n]+\s+has\s+incompatible\s+version|Incompatible\s+version\b.*(?:client|server|peer|protocol|valheim)?|Disconnected:\s*Incompatible\s+version|Version\s+mismatch.*ZNet)/i,
    description:
      "Valheim ZNet peer handshake failed due to an incompatible game or mod version between client and server.",
    suggestedSolutions: [
      "Update the Valheim dedicated server via AMP / SteamCMD so its game version and network protocol match the client.",
      "Ensure ValheimPlus or Jotunn versions with version-check enforcement match exactly between client and server.",
      "Verify that server-side mod list enforcement matches the connecting player's Thunderstore profile.",
    ],
    extractAffected: (_match, text) => {
      const mods = extractDotNetAssembliesFromText(text);
      if (/ValheimPlus/i.test(text) && !mods.includes("ValheimPlus")) {
        mods.push("ValheimPlus");
      }
      return mods;
    },
  },
];

const ENGINE_NAMESPACE_PREFIXES = new Set([
  "system",
  "microsoft",
  "unityengine",
  "unity",
  "unityeditor",
  "tmpro",
  "mono",
  "mscorlib",
  "netstandard",
  "bepinex",
  "harmonylib",
  "harmonyx",
  "0harmony",
  "monomod",
  "znet",
  "zdo",
  "zdoman",
  "zroutedrpc",
  "zrpkg",
  "game",
  "fejdstartup",
  // Valheim game classes
  "player",
  "character",
  "humanoid",
  "znetscene",
  "objectdb",
  "zonesystem",
  "inventory",
  // V Rising (IL2CPP) game and interop namespaces
  "projectm",
  "stunlock",
  "il2cppinterop",
  "il2cppsystem",
  // 7 Days to Die game classes
  "gamemanager",
  "world",
  "entityalive",
  "xmlpatcher",
]);

function extractDotNetAssembliesFromText(text: string): string[] {
  const results = new Set<string>();

  // 1. Plugin header inside brackets: [Error  :  ValheimPlus] or [Info : Jotunn]
  const bracketSourceRegex =
    /\[(?:Fatal|Error|Warning|Warn|Info|Message|Debug)\s*:\s*([^\]]+)\]/gi;
  let match: RegExpExecArray | null;
  while ((match = bracketSourceRegex.exec(text)) !== null) {
    const src = match[1].trim();
    if (src && !ENGINE_NAMESPACE_PREFIXES.has(src.toLowerCase()) && src.toLowerCase() !== "unity log") {
      results.add(src);
    }
  }

  // 2. Stack trace frames: "at Namespace.Class.Method" or Unity "Namespace.Class:Method"
  const stackFrameRegex =
    /(?:^\s*at\s+|\b)([A-Za-z_][A-Za-z0-9_]*)\.[A-Za-z_][A-Za-z0-9_.]*(?:\s*\(|:[A-Za-z_])/gm;
  while ((match = stackFrameRegex.exec(text)) !== null) {
    const rootNs = match[1].trim();
    if (
      rootNs.length > 2 &&
      !ENGINE_NAMESPACE_PREFIXES.has(rootNs.toLowerCase())
    ) {
      results.add(rootNs);
    }
  }

  // 3. Explicit assembly or DLL names
  const dllRegex = /\b([A-Za-z0-9_.-]+)\.dll\b/gi;
  while ((match = dllRegex.exec(text)) !== null) {
    const dllName = match[1].trim();
    if (dllName && !ENGINE_NAMESPACE_PREFIXES.has(dllName.toLowerCase())) {
      results.add(dllName);
    }
  }

  // 4. Patch owner IDs: e.g. "patcher: com.author.modname" or "[PluginName 1.2.3]"
  const bracketPluginRegex = /\[([A-Za-z0-9_.-]+)\s+\d+\.\d+(?:\.\d+)?\]/g;
  while ((match = bracketPluginRegex.exec(text)) !== null) {
    const pluginName = match[1].trim();
    if (!ENGINE_NAMESPACE_PREFIXES.has(pluginName.toLowerCase())) {
      results.add(pluginName);
    }
  }

  return Array.from(results);
}

/**
 * Normalizes Unity Player.log stack trace lines so UniversalLogAnalyzer attaches them
 * to the preceding exception entry.
 */
function normalizeUnityLogStackTraces(logContent: string): string {
  const lines = logContent.split(/\r?\n/);
  const out: string[] = [];

  for (const line of lines) {
    // Unity Player.log often prints stack frames without leading "  at ", e.g.:
    // ValheimPlus.HarmonyPatches.ZNet_Patch.Prefix (ZNet __instance) (at <00000000000000000000000000000000>:0)
    if (
      /^\s*[A-Za-z_][A-Za-z0-9_.]+\s*\([^)]*\)\s*\(at\s+<[^>]+>:\d+\)\s*$/.test(
        line
      ) &&
      !/^\s+at\s+/.test(line)
    ) {
      out.push(`  at ${line.trim()}`);
    } else {
      out.push(line);
    }
  }

  return out.join("\n");
}

/**
 * Parses a Thunderstore dependency string such as "ValheimModding-Jotunn-2.20.0"
 * into namespace, name, fullId, and version.
 */
export function parseThunderstoreDependency(rawDep: string): {
  raw: string;
  namespace?: string;
  name: string;
  fullId: string;
  version?: string;
} {
  const trimmed = rawDep.trim();
  const versionMatch =
    /^(.+)-(\d+\.\d+(?:\.\d+)?(?:-[A-Za-z0-9._-]+)?)$/.exec(trimmed);

  const idPart = versionMatch ? versionMatch[1] : trimmed;
  const version = versionMatch ? versionMatch[2] : undefined;

  const dashIdx = idPart.indexOf("-");
  if (dashIdx > 0) {
    const namespace = idPart.slice(0, dashIdx);
    const name = idPart.slice(dashIdx + 1);
    return {
      raw: trimmed,
      namespace,
      name,
      fullId: `${namespace}-${name}`,
      version,
    };
  }

  return {
    raw: trimmed,
    name: idPart,
    fullId: idPart,
    version,
  };
}

export { compareSemver };

/**
 * Upper bound on the inflated bytes streamed through when verifying a `.save.gz`. This only
 * bounds CPU time against a decompression bomb: memory use is constant whatever the size, and
 * real V Rising saves are orders of magnitude smaller.
 */
export const MAX_SAVE_GZ_VERIFY_BYTES = 16 * 1024 * 1024 * 1024;

export type GzipVerification =
  | { status: "ok"; inflatedBytes: number }
  | { status: "corrupt" | "unreadable"; message: string }
  /** The stream was still valid when verification stopped at the byte budget. */
  | { status: "too_large"; inflatedBytes: number };

/**
 * Verifies that a gzip file decompresses cleanly by streaming it through `createGunzip` and
 * discarding the output. Chunks are counted and dropped, so memory stays flat no matter how
 * large the file inflates.
 */
export async function verifyGzipFile(
  filePath: string,
  maxInflatedBytes: number = MAX_SAVE_GZ_VERIFY_BYTES
): Promise<GzipVerification> {
  if (!Number.isSafeInteger(maxInflatedBytes) || maxInflatedBytes < 0) {
    throw new RangeError("Expected a non-negative integer gzip byte budget");
  }
  const chunkSize = Math.max(64, Math.min(256 * 1024, maxInflatedBytes + 1));
  const overBudget = new Error("Inflation budget reached");
  let inflatedBytes = 0;
  try {
    // Wait for both file and decompressor teardown before returning to callers.
    await pipeline(fs.createReadStream(filePath), zlib.createGunzip({ chunkSize }), new Writable({
      write(chunk: Buffer, _encoding, callback) {
        inflatedBytes += chunk.length;
        callback(inflatedBytes > maxInflatedBytes ? overBudget : undefined);
      },
    }));
    return { status: "ok", inflatedBytes };
  } catch (error) {
    if (error === overBudget) return { status: "too_large", inflatedBytes };
    const { code, message } = error as NodeJS.ErrnoException;
    return { status: code?.startsWith("Z_") ? "corrupt" : "unreadable", message };
  }
}

const CLIENT_ONLY_PATTERNS = [
  /\bclient[-_\s]?only\b/i,
  /\bclientside[-_\s]?only\b/i,
  /\bclient[-_\s]?side[-_\s]?only\b/i,
  /\b(?:ui|hud|audio|sound|music|texture|graphics|shader|visual|reskin|emote)[-_]?pack\b/i,
  /\bcustom[-_\s]?(?:audio|music|sounds|textures|hud|crosshair|cursor)\b/i,
  /\bbetter[-_]?ui\b/i,
  /\breshade\b/i,
];

function detectModEnvironment(
  manifest: ThunderstoreManifest | null,
  name: string,
  description: string,
  fileName: string
): ModEnvironment {
  if (manifest) {
    if (manifest.client_only === true) {
      return "client_only";
    }
    const envField = (manifest.environment ?? manifest.side ?? "")
      .trim()
      .toLowerCase();
    if (envField === "client" || envField === "client_only") {
      return "client_only";
    }
    if (envField === "both" || (manifest.client_only === false && !envField)) return "both";
    if (envField === "server" || envField === "server_only") {
      return "server_only";
    }
  }

  const combined = `${name} ${description} ${fileName}`;
  for (const pattern of CLIENT_ONLY_PATTERNS) {
    if (pattern.test(combined)) {
      return "client_only";
    }
  }

  if (/\bserver[-_\s]?only\b|\bdedicated[-_\s]?server[-_\s]?only\b/i.test(combined)) {
    return "server_only";
  }

  return "both";
}

/**
 * Largest plugin descriptor (`manifest.json`, `ModInfo.xml`) read into memory for parsing. Real
 * ones are a few KiB; anything beyond is not read (and then fails to parse).
 */
export const MAX_PLUGIN_MANIFEST_BYTES = 8 * 1024 * 1024;

function readManifest(filePath: string): Buffer {
  const fd = fs.openSync(filePath, "r");
  try {
    const size = fs.fstatSync(fd).size;
    if (size > MAX_PLUGIN_MANIFEST_BYTES) throw new Error("Plugin descriptor exceeds inspection budget");
    const bytes = Buffer.alloc(size);
    if (fs.readSync(fd, bytes, 0, size, 0) !== size) throw new Error("Incomplete plugin descriptor");
    return bytes;
  } finally {
    fs.closeSync(fd);
  }
}

function parseManifest(bytes: Buffer): ThunderstoreManifest {
  const data: unknown = JSON.parse(bytes.toString("utf8").trim());
  if (!data || typeof data !== "object" || Array.isArray(data)) throw new Error("Expected an object");
  const manifest = data as ThunderstoreManifest;
  for (const field of ["name", "author", "version_number", "description", "environment", "side"] as const) {
    const value = manifest[field];
    if (value !== undefined && typeof value !== "string") throw new Error("Invalid manifest field " + field);
  }
  if (manifest.client_only !== undefined && typeof manifest.client_only !== "boolean") {
    throw new Error("Invalid manifest client flag");
  }
  if (manifest.dependencies !== undefined &&
      (!Array.isArray(manifest.dependencies) || !manifest.dependencies.every(value => typeof value === "string"))) {
    throw new Error("Invalid manifest dependencies");
  }
  return manifest;
}

function inspectDll(file: string) {
  const hash = crypto.createHash("sha256");
  const head = Buffer.alloc(32);
  const chunk = Buffer.allocUnsafe(1024 * 1024);
  let sizeBytes = 0;
  const fd = fs.openSync(file, "r");
  try {
    const expected = fs.fstatSync(fd).size;
    let read: number;
    while ((read = fs.readSync(fd, chunk, 0, chunk.length, null)) > 0) {
      if (sizeBytes < head.length) chunk.copy(head, sizeBytes, 0, read);
      sizeBytes += read;
      hash.update(chunk.subarray(0, read));
    }
    if (sizeBytes !== expected) throw new Error("Plugin changed during inspection");
  } finally {
    fs.closeSync(fd);
  }
  return {
    sizeBytes, sha256: hash.digest("hex"),
    corrupt: !sizeBytes || /^corrupt/i.test(head.toString("utf8")),
  };
}

export class BepInExAdapter implements IGameAdapter {
  public readonly id: GameFamilyId = "bepinex";
  public readonly displayName =
    "Unity & BepInEx Servers (Valheim, V Rising, 7DTD, Lethal Company)";
  public readonly supportedAmpModules: string[] = [
    "GenericModule",
    "Valheim",
    "SevenDays",
    "VRising",
  ];

  private readonly logAnalyzer: UniversalLogAnalyzerClass;
  private readonly fetchImpl?: FetchLike;
  private readonly thunderstoreBaseUrl: string;

  constructor(optionsOrFetch?: BepInExAdapterOptions | FetchLike) {
    this.logAnalyzer = new UniversalLogAnalyzer(BEPINEX_LOG_RULES);
    if (typeof optionsOrFetch === "function") {
      this.fetchImpl = optionsOrFetch;
      this.thunderstoreBaseUrl =
        "https://thunderstore.io/api/experimental/package";
    } else {
      this.fetchImpl = optionsOrFetch?.fetchImpl;
      this.thunderstoreBaseUrl = (
        optionsOrFetch?.thunderstoreBaseUrl ??
        "https://thunderstore.io/api/experimental/package"
      ).replace(/\/+$/, "");
    }
  }

  /**
   * Determines whether this adapter handles a given AMP instance or game template.
   * Matches Valheim, V Rising, 7 Days to Die, Risk of Rain 2, Lethal Company,
   * Core Keeper, Subnautica Nitrox, or BepInEx templates.
   */
  public matchesInstance(
    instance: Partial<AmpInstance> & { templateName?: string }
  ): boolean {
    const directModules = new Set([
      "valheim",
      "valheimmodule",
      "sevendays",
      "sevendaysmodule",
      "sevendaystodie",
      "7daystodie",
      "7dtd",
      "vrising",
      "vrisingmodule",
      "lethalcompanymodule",
      "bepinex",
    ]);

    if (
      instance.module &&
      directModules.has(instance.module.trim().toLowerCase())
    ) {
      return true;
    }

    const combinedFields = [
      instance.module,
      instance.moduleDisplayName,
      instance.applicationName,
      instance.instanceName,
      instance.friendlyName,
      instance.templateName,
    ]
      .filter((v): v is string => typeof v === "string" && v.trim().length > 0)
      .join(" ");

    if (!combinedFields) {
      return false;
    }

    // Game names may run straight into an AMP suffix or instance number ("ValheimPlus01",
    // "VRisingServer01", "SevenDaysModule"). Only those suffixes are accepted, so a longer
    // unrelated word ("Valheimer", "VRisingStar") still does not match.
    const tail = String.raw`(?:[\s_-]*(?:plus|server|module|dedicated|ds))*[\s_-]*\d*\b`;
    const game = (name: string) => new RegExp(String.raw`\b${name}${tail}`, "i");
    const matchPatterns = [
      game(String.raw`valheim`),
      game(String.raw`v[\s_-]?rising`),
      game(String.raw`7[\s_-]*days[\s_-]*to[\s_-]*die`),
      game(String.raw`(?:7dtd|sevendays(?:todie)?|7days)`),
      /\brisk\s*of\s*rain\s*2?\b/i,
      /\bror2\b/i,
      game(String.raw`lethal[\s_-]?company`),
      /\bcore[\s_-]?keeper\b/i,
      /\bsubnautica\b/i,
      /\bnitrox\b/i,
      /\bbepinex\b/i,
      /\bthunderstore\b/i,
    ];

    return matchPatterns.some((rx) => rx.test(combinedFields));
  }

  /**
   * Parses BepInEx/LogOutput.log and Unity Player.log content.
   */
  public parseLogs(
    logContent: string,
    logPath = "BepInEx/LogOutput.log",
    includeWarnings = true
  ): LogAnalysisReport {
    const normalizedContent = normalizeUnityLogStackTraces(logContent);
    return this.logAnalyzer.parseLogs(normalizedContent, {
      logPath,
      gameFamily: "bepinex",
      includeWarnings,
      customRules: BEPINEX_LOG_RULES,
    });
  }

  /**
   * Scans BepInEx/plugins (or Mods/ for 7DTD ModInfo.xml) looking at Thunderstore
   * manifest.json files, 7DTD ModInfo.xml files, and .dll plugin files.
   */
  public async detectConflicts(modsDir: string): Promise<ConflictReport> {
    const scannedAt = new Date().toISOString();
    const mods: ModOrPluginMetadata[] = [];
    const conflicts: ModConflict[] = [];

    if (!fs.existsSync(modsDir)) {
      return {
        directory: modsDir,
        gameFamily: "bepinex",
        scannedAt,
        totalScanned: 0,
        mods: [],
        conflicts: [],
        hasBlockingIssues: false,
      };
    }

    // Determine scan roots: if modsDir is a server root containing BepInEx/plugins or Mods, scan those;
    // otherwise scan modsDir directly.
    const scanRoots: string[] = [];
    const bepinexPluginsSubdir = path.join(modsDir, "BepInEx", "plugins");
    const sevenDaysModsSubdir = path.join(modsDir, "Mods");

    if (fs.existsSync(bepinexPluginsSubdir)) {
      scanRoots.push(bepinexPluginsSubdir);
    }
    if (fs.existsSync(sevenDaysModsSubdir)) {
      scanRoots.push(sevenDaysModsSubdir);
    }
    if (scanRoots.length === 0) {
      scanRoots.push(modsDir);
    }

    const ignoredDirs = new Set([
      "conflicts",
      "quarantine",
      ".quarantine",
      "core",
      "patchers",
      "config",
      "cache",
    ]);

    interface DiscoveredPlugin {
      metadata: ModOrPluginMetadata;
      aliases: string[];
      corruptDlls: string[];
    }
    const discovered: DiscoveredPlugin[] = [];
    const uninspected = (file: string) => {
      conflicts.push({
        id: `uninspected-${conflicts.length + 1}`, type: "not_inspected", severity: "Low",
        files: [file], modIds: [], recommendedAction: "none",
        description: `Could not fully inspect '${path.basename(file)}'. Check access, size and descriptor format.`,
      });
    };

    const inspectFolder = (folder: string, descriptor: string): DiscoveredPlugin => {
      const bytes = readManifest(path.join(folder, descriptor));
      const folderName = path.basename(folder);
      const corruptDlls: string[] = [];
      const aliases = new Set([folderName.toLowerCase()]);
      let primaryHash: string | undefined;
      let sizeBytes = 0;
      const collect = (directory: string): void => {
        for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
          const file = path.join(directory, entry.name);
          if (entry.isDirectory()) {
            if (!ignoredDirs.has(entry.name.toLowerCase())) collect(file);
          } else if (entry.isFile()) {
            if (/\.dll$/i.test(entry.name)) {
              const dll = inspectDll(file);
              primaryHash ??= dll.sha256;
              sizeBytes += dll.sizeBytes;
              if (dll.corrupt) corruptDlls.push(file);
              aliases.add(path.parse(entry.name).name.toLowerCase());
            } else {
              sizeBytes += fs.statSync(file).size;
            }
          }
        }
      };

      let manifest: ThunderstoreManifest | null = null;
      // A 7 Days to Die modlet (ModInfo.xml) is loaded by the game itself, not BepInEx, and is
      // never published on Thunderstore: "generic" keeps update checks from querying it there.
      const thunderstore = descriptor.toLowerCase() === "manifest.json";
      let id: string;
      let name: string;
      let author: string | undefined;
      let version: string;
      let description: string;
      const dependencies: ModOrPluginMetadata["dependencies"] = [];
      if (thunderstore) {
        manifest = parseManifest(bytes);
        const parsedFolder = parseThunderstoreDependency(folderName);
        const rawName = manifest.name?.trim() || parsedFolder.name;
        author = manifest.author?.trim() || parsedFolder.namespace || parseThunderstoreDependency(rawName).namespace;
        name = author && rawName.toLowerCase().startsWith(author.toLowerCase() + "-")
          ? rawName.slice(author.length + 1) : rawName;
        id = author ? `${author}-${name}` : name;
        version = manifest.version_number?.trim() || parsedFolder.version || "";
        description = manifest.description ?? "";
        for (const dep of manifest.dependencies ?? []) {
          if (!dep.trim() || /bepinexpack/i.test(dep)) continue;
          const parsed = parseThunderstoreDependency(dep);
          dependencies.push({ modId: parsed.fullId, versionRange: parsed.version, mandatory: true });
        }
      } else {
        const xml = bytes.toString("utf8");
        if (new ConfigEngine().inspectXmlSettings(xml).error) throw new Error("Invalid ModInfo.xml");
        const live = xml.replace(/<!--[\s\S]*?-->|<!\[CDATA\[[\s\S]*?\]\]>/g, "");
        const fields = new Map<string, string>();
        for (const tag of live.matchAll(/<(Name|DisplayName|Version|Author|Description)\s+value\s*=\s*(?:"([^"]*)"|'([^']*)')/gi)) {
          fields.set(tag[1].toLowerCase(), (tag[2] ?? tag[3]).trim());
        }
        name = fields.get("name") || fields.get("displayname") || folderName;
        id = name;
        author = fields.get("author");
        version = fields.get("version") ?? "";
        description = fields.get("description") ?? "";
      }

      collect(folder);
      aliases.add(id.toLowerCase());
      aliases.add(name.toLowerCase());
      return {
        metadata: {
          id, name, version, fileName: folderName, filePath: folder, sizeBytes,
          sha256: primaryHash ?? crypto.createHash("sha256").update(bytes).digest("hex"),
          loader: thunderstore ? "bepinex" : "generic",
          environment: detectModEnvironment(manifest, name, description, folderName),
          authors: author ? [author] : undefined, dependencies,
        },
        aliases: [...aliases], corruptDlls,
      };
    };

    const scanDirectory = (dir: string, isRoot: boolean): void => {
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        uninspected(dir);
        return;
      }
      const descriptor = entries.find(entry => entry.isFile() && /^(?:manifest\.json|modinfo\.xml)$/i.test(entry.name));
      if (!isRoot && descriptor) {
        try {
          discovered.push(inspectFolder(dir, descriptor.name));
        } catch {
          uninspected(dir);
        }
        return;
      }

      for (const entry of entries) {
        const file = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          if (!ignoredDirs.has(entry.name.toLowerCase())) scanDirectory(file, false);
        } else if (entry.isFile() && /\.dll$/i.test(entry.name)) {
          let dll: ReturnType<typeof inspectDll>;
          try {
            dll = inspectDll(file);
          } catch {
            uninspected(file);
            continue;
          }
          const base = path.parse(entry.name).name;
          const match = /^(.+?)[-_]v?(\d+\.\d+(?:\.\d+)?)$/i.exec(base);
          const name = match?.[1] ?? base;
          discovered.push({
            metadata: {
              id: name, name, version: match?.[2] ?? "", fileName: entry.name, filePath: file,
              sizeBytes: dll.sizeBytes, sha256: dll.sha256,
              loader: "bepinex", environment: detectModEnvironment(null, name, "", entry.name), dependencies: [],
            },
            aliases: [name.toLowerCase(), base.toLowerCase()],
            corruptDlls: dll.corrupt ? [file] : [],
          });
        }
      }
    };

    for (const root of scanRoots) {
      scanDirectory(root, true);
    }

    for (const item of discovered) {
      mods.push(item.metadata);
    }

    // 1. Corrupt / 0-byte .dll detection
    for (const item of discovered) {
      for (const corruptFile of item.corruptDlls) {
        conflicts.push({
          id: `corrupt-${item.metadata.id}-${path.basename(corruptFile)}`,
          type: "corrupt_archive",
          severity: "Critical",
          modIds: [item.metadata.id],
          files: [corruptFile],
          description: `Plugin '${item.metadata.name}' contains a corrupt or 0-byte DLL: ${path.basename(corruptFile)}.`,
          recommendedAction: "quarantine",
          targetFileToQuarantine: item.metadata.filePath,
        });
      }
    }

    // Use the full package ID. Different namespaces may publish the same short name.
    const usable = discovered.filter(item => item.corruptDlls.length === 0);
    const byCanonical = new Map<string, DiscoveredPlugin[]>();
    for (const item of usable) {
      const key = item.metadata.id.toLowerCase();
      const list = byCanonical.get(key) ?? [];
      list.push(item);
      byCanonical.set(key, list);
    }

    for (const [key, group] of byCanonical.entries()) {
      if (group.length > 1) {
        const sorted = [...group].sort((a, b) =>
          compareSemver(b.metadata.version, a.metadata.version)
        );
        const oldest = sorted[sorted.length - 1];
        const known = sorted.every(item => item.metadata.version);
        conflicts.push({
          id: `duplicate-${key}`,
          type: "duplicate_id",
          severity: "High",
          modIds: sorted.map((g) => g.metadata.id),
          files: sorted.map((g) => g.metadata.filePath),
          description: `Duplicate BepInEx plugin '${sorted[0].metadata.name}' installed multiple times (${sorted.map((g) => `${g.metadata.fileName}@${g.metadata.version}`).join(", ")}).`,
          recommendedAction: known ? "keep_newest" : "none",
          targetFileToQuarantine: known ? oldest.metadata.filePath : undefined,
        });
      }
    }

    // 3. Missing Thunderstore dependencies & version mismatches
    for (const item of usable) {
      for (const dep of item.metadata.dependencies) {
        const parsedDep = parseThunderstoreDependency(
          dep.versionRange ? `${dep.modId}-${dep.versionRange}` : dep.modId
        );
        const depFullLower = parsedDep.fullId.toLowerCase();
        const depNameLower = parsedDep.name.toLowerCase();

        // Every installed copy that can satisfy the dependency, newest first: one sufficient
        // copy is enough, and the report should name the best one available.
        const providers = usable
          .filter(candidate => candidate.aliases.includes(depFullLower) ||
            (!candidate.metadata.authors && candidate.aliases.includes(depNameLower)))
          .sort((a, b) => compareSemver(b.metadata.version, a.metadata.version));
        const provider = providers[0];

        if (!provider) {
          const fullDepLabel = dep.versionRange
            ? `${dep.modId}-${dep.versionRange}`
            : dep.modId;
          conflicts.push({
            id: `missing-dep-${item.metadata.id}-${dep.modId}`,
            type: "missing_dependency",
            severity: "Critical",
            modIds: [item.metadata.id],
            files: [item.metadata.filePath],
            description: `Plugin '${item.metadata.name}' is missing required Thunderstore dependency '${fullDepLabel}'.`,
            recommendedAction: "install_dependency",
            missingDependencyId: fullDepLabel,
          });
        } else if (dep.versionRange && !usableModVersion(provider.metadata.version)) {
          conflicts.push({
            id: `unverified-version-${item.metadata.id}-${provider.metadata.id}`,
            type: "not_inspected", severity: "Low", recommendedAction: "none",
            modIds: [item.metadata.id, provider.metadata.id], files: [provider.metadata.filePath],
            description: `Cannot verify installed version for dependency '${dep.modId}'.`,
          });
        } else if (
          dep.versionRange &&
          compareSemver(provider.metadata.version, dep.versionRange) < 0
        ) {
          // The cure is a newer dependency, not removing a file: the two plugins are different
          // packages, so "keep the newest" has no meaning here, and the dependency is usually a
          // library other plugins need. If something must be set aside, it is the plugin that
          // cannot run - never the library.
          conflicts.push({
            id: `version-mismatch-${item.metadata.id}-${provider.metadata.id}`,
            type: "version_mismatch",
            severity: "High",
            modIds: [item.metadata.id, provider.metadata.id],
            files: [item.metadata.filePath, provider.metadata.filePath],
            description: `Plugin '${item.metadata.name}' requires '${dep.modId}' >= ${dep.versionRange}, but version ${provider.metadata.version} is installed. Update '${dep.modId}' to ${dep.versionRange} or newer.`,
            recommendedAction: "update_dependency",
            targetFileToQuarantine: item.metadata.filePath,
          });
        }
      }
    }

    // 4. Client-only UI/audio packs installed on a dedicated server
    for (const item of usable) {
      if (item.metadata.environment === "client_only") {
        conflicts.push({
          id: `client-only-${item.metadata.id}`,
          type: "client_only_on_server",
          severity: "Medium",
          modIds: [item.metadata.id],
          files: [item.metadata.filePath],
          description: `Client-only UI/audio plugin '${item.metadata.name}' is installed on a dedicated server and may cause crashes or wasted memory.`,
          recommendedAction: "remove_client_mod",
          targetFileToQuarantine: item.metadata.filePath,
        });
      }
    }

    const hasBlockingIssues = conflicts.some(
      (c) => c.severity === "Critical" || c.severity === "High"
    );

    return {
      directory: modsDir,
      gameFamily: "bepinex",
      scannedAt,
      totalScanned: mods.length,
      mods,
      conflicts,
      hasBlockingIssues,
    };
  }

  /**
   * Quarantines duplicate/conflicting plugin folders or .dll files into
   * quarantineDir (default: CONFLICTS/<sessionId>), supporting dryRun.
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
    const sessionId = `bepinex-${Date.now()}-${crypto.randomBytes(3).toString("hex")}`;

    // Policy decides what to quarantine; the shared helper decides where it goes and moves it.
    const plan: QuarantineRequest[] = [];
    const remainingConflicts: ModConflict[] = [];
    let resolvedConflicts = 0;

    const alreadyMoved = new Set<string>();

    // Plans one plugin folder or file for quarantine. Returns false when it no longer exists:
    // nothing is journaled for it and its conflict is not counted as resolved by this run.
    const quarantineTarget = (targetPath: string, reason: string): boolean => {
      const normalized = path.resolve(targetPath);
      if (alreadyMoved.has(normalized)) {
        return true;
      }
      if (!fs.existsSync(normalized)) {
        return false;
      }

      alreadyMoved.add(normalized);
      plan.push({ from: targetPath, reason });
      return true;
    };

    const duplicateCopies = createDuplicateLookup(report.mods);

    for (const conflict of report.conflicts) {
      if (conflict.type === "missing_dependency" || conflict.type === "not_inspected") {
        remainingConflicts.push(conflict);
        continue;
      }

      if (conflict.type === "corrupt_archive") {
        const target = conflict.targetFileToQuarantine ?? conflict.files[0];
        if (target && quarantineTarget(target, conflict.description)) {
          resolvedConflicts++;
        } else {
          remainingConflicts.push(conflict);
        }
        continue;
      }

      if (conflict.type === "client_only_on_server") {
        // Not under keep_newest / keep_oldest: those choose between copies of one plugin, and
        // "client-only" here is a guess from the package description.
        if (
          policy === "remove_client_mods" ||
          policy === "quarantine_all_conflicting"
        ) {
          const target = conflict.targetFileToQuarantine ?? conflict.files[0];
          if (target && quarantineTarget(target, conflict.description)) {
            resolvedConflicts++;
            continue;
          }
        }
        remainingConflicts.push(conflict);
        continue;
      }

      if (conflict.type === "version_mismatch") {
        // A dependency that is too old is fixed by updating it. keep_newest / keep_oldest
        // compare versions of one plugin; here the files are two different plugins, so their
        // version numbers are unrelated and neither policy applies. Only the explicit
        // "quarantine everything that conflicts" policy acts, and then only on the plugin
        // that cannot run - the dependency stays for the plugins it does satisfy.
        if (
          policy === "quarantine_all_conflicting" &&
          conflict.targetFileToQuarantine &&
          quarantineTarget(conflict.targetFileToQuarantine, conflict.description)
        ) {
          resolvedConflicts++;
        } else {
          remainingConflicts.push(conflict);
        }
        continue;
      }

      if (conflict.type === "duplicate_id") {
        if (
          policy === "keep_newest" ||
          policy === "keep_oldest" ||
          policy === "quarantine_all_conflicting"
        ) {
          // quarantine_all_conflicting keeps the newest copy too: removing every copy would
          // uninstall the plugin.
          const toQuarantine = duplicateCopies(conflict.files)
            .sort((a, b) => policy === "keep_oldest"
              ? compareSemver(a.version, b.version)
              : compareSemver(b.version, a.version))
            .slice(1).map(mod => mod.filePath);

          let movedAny = false;
          for (const target of toQuarantine) {
            if (quarantineTarget(target, conflict.description)) {
              movedAny = true;
            }
          }

          if (movedAny) {
            resolvedConflicts++;
          } else {
            remainingConflicts.push(conflict);
          }
          continue;
        }

        remainingConflicts.push(conflict);
        continue;
      }

      // Any other conflict type
      if (policy === "quarantine_all_conflicting") {
        const targets = conflict.targetFileToQuarantine
          ? [conflict.targetFileToQuarantine]
          : conflict.files;
        let movedAny = false;
        for (const t of targets) {
          if (quarantineTarget(t, conflict.description)) {
            movedAny = true;
          }
        }
        if (movedAny) {
          resolvedConflicts++;
          continue;
        }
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
            gameFamily: "bepinex",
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
   * Validates Valheim worlds (.db + .fwl pair consistency),
   * V Rising (AutoSave_*.save.gz or uncompressed .save), and 7 Days to Die (main.ttw; players.xml optional).
   */
  public async validateSave(
    savePath: string,
    maxInflatedBytes = MAX_SAVE_GZ_VERIFY_BYTES
  ): Promise<{ valid: boolean; issues: string[]; detectedSaveFormat?: string }> {
    if (!fs.existsSync(savePath)) {
      return { valid: false, issues: [`Save path does not exist: ${savePath}`] };
    }
    const issues: string[] = [];
    const formats = new Set<string>();
    const worldFile = /\.(?:db|fwl)$/i;
    const sevenDaysFile = /^(?:main\.ttw|players\.xml)$/i;

    // When given a file, inspect only it and its own required companion.
    const single = fs.statSync(savePath).isFile();
    const target = path.basename(savePath);
    const relevant = (name: string) => {
      if (!single || name === target) return true;
      if (worldFile.test(target)) {
        return worldFile.test(name) && name.replace(worldFile, "") === target.replace(worldFile, "");
      }
      return sevenDaysFile.test(target) && sevenDaysFile.test(name);
    };

    const inspectDirectory = async (dir: string, depth: number): Promise<void> => {
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        issues.push(`Could not read save directory: ${dir}`);
        return;
      }
      const files = entries.filter(e => e.isFile() && relevant(e.name)).map(e => e.name);
      const worlds = new Map<string, Set<string>>();
      const sevenDays = new Set<string>();
      for (const name of files) {
        const file = path.join(dir, name);
        if (worldFile.test(name)) {
          formats.add("valheim");
          const world = name.replace(worldFile, "");
          const pair = worlds.get(world) ?? new Set<string>();
          pair.add(path.extname(name).toLowerCase());
          worlds.set(world, pair);
          if (fs.statSync(file).size === 0) issues.push(`Valheim world file '${name}' is 0 bytes (empty or corrupt).`);
        } else if (sevenDaysFile.test(name)) {
          formats.add("7dtd");
          sevenDays.add(name.toLowerCase());
          if (fs.statSync(file).size === 0) issues.push(`7 Days to Die '${name}' file is 0 bytes (corrupt).`);
        } else if (/\.save(?:\.gz)?$/i.test(name)) {
          formats.add("vrising");
          const compressed = /\.gz$/i.test(name);
          const label = `V Rising save ${compressed ? "archive" : "file"} '${name}'`;
          if (fs.statSync(file).size === 0) {
            issues.push(label + " is 0 bytes (corrupt/empty).");
            continue;
          }
          // Newer V Rising builds write uncompressed .save files; only size can be checked.
          if (!compressed) continue;
          const verification = await verifyGzipFile(file, maxInflatedBytes);
          switch (verification.status) {
            case "unreadable":
              issues.push(label + " could not be read.");
              break;
            case "corrupt":
              issues.push(label + " has a corrupted gzip stream.");
              break;
            case "too_large":
              issues.push(label + ` exceeds the ${maxInflatedBytes} byte inflation budget. Verification is incomplete.`);
              break;
            case "ok":
              if (!verification.inflatedBytes) issues.push(label + " contains no world data.");
              break;
          }
        }
      }

      // Required pairs cannot be assembled from unrelated sibling directories.
      for (const [world, pair] of worlds) {
        for (const ext of [".db", ".fwl"]) {
          if (!pair.has(ext)) issues.push(`Valheim world '${world}' is missing '${world}${ext}' in ${dir}.`);
        }
      }
      // A brand-new 7DTD world has main.ttw before any player joined, so players.xml is optional.
      if (sevenDays.size && !sevenDays.has("main.ttw")) {
        issues.push(`7 Days to Die save is missing required 'main.ttw' in ${dir}.`);
      }
      // Depth 3 reaches V Rising worlds from the server data root: save-data/Saves/v3/<world>/.
      if (!single && depth < 3) {
        for (const entry of entries) {
          if (entry.isDirectory()) await inspectDirectory(path.join(dir, entry.name), depth + 1);
        }
      }
    };

    await inspectDirectory(single ? path.dirname(savePath) : savePath, 0);
    if (!formats.size && !issues.length) {
      issues.push(`No recognized Valheim, V Rising or 7 Days to Die saves found at ${savePath}.`);
    }
    const detectedSaveFormat = formats.size > 1 ? "mixed" : [...formats][0];
    return { valid: !issues.length, issues, detectedSaveFormat };
  }

  /**
   * Validates BepInEx .cfg files, 7 Days to Die serverconfig.xml, and JSON/YAML configs such as
   * V Rising ServerHostSettings.json (checking ports, player limits, world sizes and syntax).
   */
  public async validateConfig(
    filePath: string,
    content: string
  ): Promise<ConfigValidationReport> {
    const lowerPath = filePath.toLowerCase();
    // V Rising ServerHostSettings.json / ServerGameSettings.json and JSON or YAML mod configs
    // are structured documents, not BepInEx `key = value` files.
    const structured = /\.jsonc?$/.test(lowerPath) ? "json" : /\.ya?ml$/.test(lowerPath) ? "yaml" : undefined;
    if (structured) {
      return this.validateStructuredConfig(filePath, content, structured);
    }
    const isXml =
      lowerPath.endsWith(".xml") ||
      content.trimStart().startsWith("<?xml") ||
      /<ServerSettings\b/i.test(content);

    if (isXml) {
      return this.validateSevenDaysXmlConfig(filePath, content);
    }

    return this.validateBepInExCfg(filePath, content);
  }

  /**
   * Queries Thunderstore API (`https://thunderstore.io/api/experimental/package/{namespace}/{name}/`)
   * with injectable `fetchImpl` to detect newer `latest.version_number` and `download_url`.
   */
  public async checkModUpdates(
    mods: ModOrPluginMetadata[],
    gameVersion?: string,
    fetchImplOverride?: FetchLike
  ): Promise<import("@amp-manager/types").ModUpdateResult[]> {
    void gameVersion;
    const fetchFn: FetchLike =
      fetchImplOverride ?? this.fetchImpl ?? (globalThis.fetch as FetchLike);

    const results: import("@amp-manager/types").ModUpdateResult[] = [];

    for (const mod of mods) {
      if (mod.loader === "generic") {
        // 7 Days to Die modlets: no registry exists, so no request is sent for them.
        results.push({
          modId: mod.id,
          currentVersion: mod.version,
          latestVersion: "unknown",
          updateAvailable: false,
          status: "unknown",
          error: `'${mod.name}' is a 7 Days to Die modlet, which is not published on Thunderstore; update status is unknown`,
        });
        continue;
      }
      const { namespace, name } = this.resolveThunderstoreCoordinates(mod);
      const url = `${this.thunderstoreBaseUrl}/${encodeURIComponent(namespace)}/${encodeURIComponent(name)}/`;

      try {
        const response = await boundedFetch(fetchFn)(url, {
          headers: { Accept: "application/json" },
        });

        if (response.status === 404) {
          // Not a Thunderstore package (a hand-installed DLL, a private plugin). That is an
          // answer about this plugin only: it must not abort the rest of the batch, and it is
          // not a verified "no update".
          results.push({
            modId: mod.id,
            currentVersion: mod.version,
            latestVersion: "unknown",
            updateAvailable: false,
            status: "unknown",
            error: `Thunderstore has no package '${namespace}/${name}'; update status is unknown`,
          });
          continue;
        }
        if (!response.ok) throw new Error(`Thunderstore returned HTTP ${response.status}`);

        const body: unknown = await response.json();
        if (body === null || typeof body !== "object" || Array.isArray(body)) {
          throw new Error(
            `Thunderstore returned a malformed package record for '${namespace}/${name}'`
          );
        }
        const payload = body as ThunderstorePackageApiResponse;
        // The installed version is never a stand-in for a missing answer: a record that names no
        // comparable latest version says nothing about updates, and must not read as "up to date".
        const latestVersion =
          usableModVersion(payload.latest?.version_number) ??
          usableModVersion(payload.version_number);
        if (latestVersion === undefined) {
          results.push({
            modId: mod.id,
            currentVersion: mod.version,
            latestVersion: "unknown",
            updateAvailable: false,
            status: "unknown",
            error: `Thunderstore returned no usable latest version for '${namespace}/${name}'; update status is unknown`,
          });
          continue;
        }
        if (!usableModVersion(mod.version)) {
          results.push({
            modId: mod.id, currentVersion: mod.version, latestVersion, updateAvailable: false, status: "unknown",
            error: "Installed version cannot be compared with the Thunderstore release.",
          });
          continue;
        }
        const rawDownloadUrl =
          payload.latest?.download_url ?? payload.download_url;
        const downloadUrl =
          typeof rawDownloadUrl === "string" ? rawDownloadUrl : undefined;
        const updateAvailable = compareSemver(latestVersion, mod.version) > 0;

        results.push({
          modId: mod.id,
          currentVersion: mod.version,
          latestVersion,
          updateAvailable,
          downloadUrl,
          status: "ok",
        });
      } catch (err) {
        results.push({
          modId: mod.id,
          currentVersion: mod.version,
          latestVersion: "unknown",
          updateAvailable: false,
          status: "error",
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    return results;
  }

  private resolveThunderstoreCoordinates(mod: ModOrPluginMetadata): {
    namespace: string;
    name: string;
  } {
    if (mod.id.includes("-")) {
      const idx = mod.id.indexOf("-");
      return {
        namespace: mod.id.slice(0, idx),
        name: mod.id.slice(idx + 1),
      };
    }

    if (mod.authors && mod.authors.length > 0) {
      return {
        namespace: mod.authors[0],
        name: mod.name || mod.id,
      };
    }

    if (mod.name.includes("-")) {
      const idx = mod.name.indexOf("-");
      return {
        namespace: mod.name.slice(0, idx),
        name: mod.name.slice(idx + 1),
      };
    }

    return {
      namespace: mod.id,
      name: mod.name || mod.id,
    };
  }

  private validateBepInExCfg(
    filePath: string,
    content: string
  ): ConfigValidationReport {
    const issues: ConfigValidationIssue[] = [];
    const parsedData: Record<string, unknown> = Object.create(null);
    const sections = new Map<string, Record<string, unknown>>();

    if (!content || content.trim().length === 0) {
      issues.push({
        key: "file",
        value: "",
        severity: "High",
        message: "BepInEx configuration file is empty.",
      });
      return {
        filePath,
        format: "ini",
        valid: false,
        parsedData,
        issues,
      };
    }

    const lines = content.split(/\r?\n/);
    let currentSection: string | null = null;
    let pendingSettingType: string | null = null;

    for (let idx = 0; idx < lines.length; idx++) {
      const rawLine = lines[idx];
      const trimmed = rawLine.trim();
      const lineNum = idx + 1;

      if (!trimmed) {
        pendingSettingType = null;
        continue;
      }

      if (trimmed.startsWith("#") || trimmed.startsWith(";")) {
        const typeMatch = /^#\s*Setting\s+type:\s*(\S+)/i.exec(trimmed);
        if (typeMatch) {
          pendingSettingType = typeMatch[1].trim();
        }
        continue;
      }

      // Section header check
      if (trimmed.startsWith("[")) {
        const sectionMatch = /^\[([^\[\]]+)\]$/.exec(trimmed);
        if (!sectionMatch || !sectionMatch[1].trim()) {
          issues.push({
            key: `line:${lineNum}`,
            value: trimmed,
            severity: "High",
            message: `Malformed CFG section header at line ${lineNum}: '${trimmed}'.`,
          });
          currentSection = null;
        } else {
          currentSection = sectionMatch[1].trim();
          if (!sections.has(currentSection)) sections.set(currentSection, Object.create(null));
        }
        pendingSettingType = null;
        continue;
      }

      // Key = Value line
      const eqIdx = trimmed.indexOf("=");
      if (eqIdx === -1) {
        issues.push({
          key: `line:${lineNum}`,
          value: trimmed,
          severity: "High",
          message: `Malformed CFG entry at line ${lineNum} (missing '='): '${trimmed}'.`,
        });
        pendingSettingType = null;
        continue;
      }

      const key = trimmed.slice(0, eqIdx).trim();
      const rawVal = trimmed.slice(eqIdx + 1).trim();

      if (!key) {
        issues.push({
          key: `line:${lineNum}`,
          value: trimmed,
          severity: "High",
          message: `CFG entry at line ${lineNum} has an empty key name.`,
        });
        pendingSettingType = null;
        continue;
      }

      if (!currentSection) {
        issues.push({
          key,
          value: rawVal,
          severity: "High",
          message: `CFG setting '${key}' at line ${lineNum} appears before any [Section] header.`,
        });
      }

      const fullKey = currentSection ? `${currentSection}.${key}` : key;
      const typedValue = this.coerceCfgValue(rawVal);

      parsedData[fullKey] = typedValue;
      parsedData[key] = typedValue;
      if (currentSection) sections.get(currentSection)![key] = typedValue;

      // Validate against "# Setting type:" metadata if present
      if (pendingSettingType) {
        const range = INTEGER_TYPES.get(pendingSettingType.toLowerCase());
        if (
          /^boolean$/i.test(pendingSettingType) &&
          typeof typedValue !== "boolean"
        ) {
          issues.push({
            key: fullKey,
            value: rawVal,
            severity: "Medium",
            message: `Setting '${fullKey}' expects Boolean ('true' or 'false'), got '${rawVal}'.`,
            suggestedValue: true,
          });
        } else if (range && !inIntegerRange(rawVal, range)) {
          issues.push({
            key: fullKey,
            value: rawVal,
            severity: "Medium",
            message: `Setting '${fullKey}' expects an integer (${pendingSettingType}), got '${rawVal}'.`,
          });
        }
      }

      // Port validation
      if (PORT_KEY.test(key) && !validNumber(typedValue, 1, 65535)) {
        issues.push({
          key: fullKey, value: typedValue, severity: "High",
          message: `Invalid port for '${fullKey}'. Use an integer between 1 and 65535.`,
          suggestedValue: 2456,
        });
      }

      // World size validation
      if (/world\s*size|worldgensize/i.test(key) && !validNumber(typedValue, 1024, 32768)) {
        issues.push({
          key: fullKey, value: typedValue, severity: "High",
          message: `Invalid world size for '${fullKey}'. Use an integer between 1024 and 32768.`,
          suggestedValue: 4096,
        });
      }

      pendingSettingType = null;
    }

    // Section aliases win if a setting has exactly the same name as its section.
    for (const [name, data] of sections) parsedData[name] = data;
    return { filePath, format: "ini", valid: !issues.length, parsedData, issues };
  }

  private validateStructuredConfig(
    filePath: string,
    content: string,
    format: "json" | "yaml"
  ): ConfigValidationReport {
    const issues: ConfigValidationIssue[] = [];
    const label = format.toUpperCase();
    const failed = (issue: ConfigValidationIssue): ConfigValidationReport =>
      ({ filePath, format, valid: false, parsedData: Object.create(null), issues: [issue] });
    if (!content.trim()) {
      return failed({ key: "file", value: "", severity: "High", message: `${label} configuration file is empty.` });
    }
    let parsedData: Record<string, unknown>;
    try {
      // ConfigEngine rejects JSON and YAML documents whose root is not an object/mapping.
      parsedData = new ConfigEngine().parse(content, format);
    } catch (error) {
      return failed({
        key: "$syntax", value: null, severity: "Critical",
        message: `Invalid ${label} configuration: ${(error as Error).message}`,
      });
    }

    // V Rising ServerHostSettings.json: Port, QueryPort, Rcon.Port, MaxConnectedUsers/Admins.
    const visit = (value: unknown, keyPath: string, key: string): void => {
      if (PORT_KEY.test(key) && !validNumber(value, 1, 65535)) {
        issues.push({
          key: keyPath, value, severity: "High",
          message: `Invalid port for '${keyPath}'. Use an integer between 1 and 65535.`, suggestedValue: 9876,
        });
        return;
      }
      const players = /^Max(?:Connected)?(Users|Players|Admins)$/i.exec(key);
      const min = players?.[1].toLowerCase() === "admins" ? 0 : 1;
      if (players && !validNumber(value, min, 128)) {
        issues.push({
          key: keyPath, value, severity: "Medium",
          message: `'${keyPath}' must be an integer between ${min} and 128.`, suggestedValue: min ? 40 : 4,
        });
        return;
      }
      if (value !== null && typeof value === "object") {
        for (const [childKey, child] of Object.entries(value)) {
          visit(child, keyPath ? `${keyPath}.${childKey}` : childKey, childKey);
        }
      }
    };
    visit(parsedData, "", "");
    return { filePath, format, valid: !issues.length, parsedData, issues };
  }

  private validateSevenDaysXmlConfig(
    filePath: string,
    content: string
  ): ConfigValidationReport {
    const issues: ConfigValidationIssue[] = [];
    const parsedData: Record<string, unknown> = Object.create(null);
    const expectedRoot = path.basename(filePath).toLowerCase() === "serverconfig.xml" ? "ServerSettings" : undefined;
    const { error, properties } = new ConfigEngine().inspectXmlSettings(content, expectedRoot);
    if (error) {
      issues.push({ key: expectedRoot ?? "xml", value: null, severity: "Critical", message: error });
    }
    for (const { name, value } of properties) {
      if (!name || value === undefined) {
        issues.push({
          key: name || "property", value: null, severity: "High",
          message: name ? `Missing value for property '${name}'.` : "Missing property name.",
        });
        continue;
      }
      const coerced = this.coerceCfgValue(value);
      parsedData[name] = coerced;
      if (PORT_KEY.test(name) && !validNumber(coerced, 1, 65535)) {
        issues.push({
          key: name, value: coerced, severity: "High",
          message: `Invalid port for '${name}'. Use an integer between 1 and 65535.`, suggestedValue: 26900,
        });
      }
      if (/^World(?:Gen)?Size$/i.test(name) && !validNumber(coerced, 2048, 16384)) {
        issues.push({
          key: name, value: coerced, severity: "High",
          message: "7 Days to Die world size must be an integer between 2048 and 16384.", suggestedValue: 6144,
        });
      }
      if (/^ServerMaxPlayerCount$/i.test(name) && !validNumber(coerced, 1, 250)) {
        issues.push({
          key: name, value: coerced, severity: "Medium",
          message: "ServerMaxPlayerCount must be an integer between 1 and 250.", suggestedValue: 8,
        });
      }
    }
    return { filePath, format: "xml", valid: !issues.length, parsedData, issues };
  }

  private coerceCfgValue(raw: string): unknown {
    if (/^true$/i.test(raw)) return true;
    if (/^false$/i.test(raw)) return false;
    if (/^[+-]?\d+$/.test(raw)) {
      const value = Number(raw);
      // Large Int64 and UInt64 settings cannot round-trip through Number.
      return Number.isSafeInteger(value) ? value : raw;
    }
    if (/^-?\d+\.\d+$/.test(raw)) return Number.parseFloat(raw);
    return raw;
  }
}
