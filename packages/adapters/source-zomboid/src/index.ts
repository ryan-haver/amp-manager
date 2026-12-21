import {
  boundedFetch, compareModVersions, ConfigEngine, createDuplicateLookup, installedWorkshopTime, quarantineEntries,
  stripBom, usableModVersion, withPathOperation, workshopUpdates, type QuarantineRequest,
} from "@amp-manager/sync-engine";
import { UniversalLogAnalyzer } from "@amp-manager/diagnostics";
import * as crypto from "node:crypto";
import fs from "node:fs";
import * as path from "node:path";
import type {
  UniversalLogAnalyzer as UniversalLogAnalyzerClass,
  LogPatternRule,
} from "@amp-manager/diagnostics";
import type { ConfigEngine as ConfigEngineClass } from "@amp-manager/sync-engine";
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
  ModOrPluginMetadata,
} from "@amp-manager/types";

function hasBlockingConfigIssue(issues: ConfigValidationIssue[]) {
  return issues.some(issue => ["Critical", "High", "Medium"].includes(issue.severity));
}

function requireInteger(value: unknown) {
  return Number.isInteger(value) ? undefined : "Expected a whole number.";
}

export interface SourceZomboidAdapterOptions {
  fetchImpl?: typeof fetch;
  steamWebApiKey?: string;
}

export interface ZomboidModInfo {
  id: string;
  name: string;
  version: string;
  description?: string;
  poster?: string;
  requires: string[];
  packs: string[];
  tiledefs: Array<{ name: string; fileNumber: number; raw: string }>;
  filePath: string;
  modDir: string;
}

export interface OxidePluginInfo {
  id: string;
  name: string;
  author: string;
  version: string;
  description?: string;
  resourceId?: number;
  loader: "oxide" | "carbon";
  requires: string[];
  hasValidInfoAttribute: boolean;
  hasBalancedBraces: boolean;
  hasPluginClass: boolean;
  syntaxIssues: string[];
  filePath: string;
}

/**
 * Custom log pattern rules for Project Zomboid, Rust (Oxide/uMod/Carbon),
 * and Source Engine (CS2, Garry's Mod, TF2, DayZ, Arma 3, SourceMod/MetaMod).
 */
export const SOURCE_ZOMBOID_LOG_RULES: LogPatternRule[] = [
  // -------------------------------------------------------------------------
  // 1. Project Zomboid Rules (DebugLog-server.txt / coop-console.txt)
  // -------------------------------------------------------------------------
  {
    id: "pz-workshop-version-mismatch",
    category: "WorkshopSync",
    severity: "Critical",
    gameFamilies: ["source-zomboid"],
    pattern:
      /(?:Server\s+WorkshopItem\s+version\s*!=\s*Client|WorkshopItem\s+version\s*!=\s*Client|GetItemState\(\)\s*=\s*(?:NeedsUpdate|DownloadPending)|Workshop\s+item\s+version\s+does\s+not\s+match|znet:\s*Server\s+WorkshopItem)/i,
    description:
      "Project Zomboid Steam Workshop item version mismatch between server and connecting client.",
    suggestedSolutions: [
      "Restart the Project Zomboid AMP instance so the server downloads the latest Steam Workshop item revision.",
      "Delete steamapps/workshop/appworkshop_108600.acf if Workshop items are stuck on an older manifest.",
      "Verify that WorkshopItems= in servertest.ini lists the exact numeric Steam Workshop IDs.",
    ],
    extractAffected: (_match, text) => {
      const results: string[] = [];
      const idRx = /\b(\d{7,12})\b/g;
      let m: RegExpExecArray | null;
      while ((m = idRx.exec(text)) !== null) {
        results.push(m[1]);
      }
      return results;
    },
  },
  {
    id: "pz-missing-required-mod",
    category: "Dependency",
    severity: "Critical",
    gameFamilies: ["source-zomboid"],
    pattern:
      /(?:require\s*=\s*[\\A-Za-z0-9_.,;-]+.*(?:not\s+found|missing)|required\s+mod\s+['"]?([A-Za-z0-9_.-]+)['"]?\s+(?:not\s+found|is\s+missing)|Mod\s+['"]?([A-Za-z0-9_.-]+)['"]?\s+requires\s+['"]?([A-Za-z0-9_.-]+)['"]?|Missing\s+required\s+Zomboid\s+mod\s*[:=]?\s*([A-Za-z0-9_.-]+)|ERROR:\s*require=([A-Za-z0-9_.-]+))/i,
    description:
      "Project Zomboid mod is missing a mandatory dependency declared via require= in mod.info.",
    suggestedSolutions: [
      "Add the missing dependency mod ID to Mods= and its Workshop ID to WorkshopItems= in servertest.ini.",
      "Ensure the required mod is placed before the dependent mod in the servertest.ini load order.",
    ],
    extractAffected: (_match, text) => {
      const found = new Set<string>();
      const reqRx = /require\s*=\s*\\?([A-Za-z0-9_.-]+)/gi;
      let m: RegExpExecArray | null;
      while ((m = reqRx.exec(text)) !== null) {
        found.add(m[1]);
      }
      const modRx =
        /(?:required\s+mod|Mod|requires)\s+['"]?\\?([A-Za-z0-9_.-]{2,})['"]?/gi;
      while ((m = modRx.exec(text)) !== null) {
        const candidate = m[1];
        if (!["not", "found", "is", "missing", "mod"].includes(candidate.toLowerCase())) {
          found.add(candidate);
        }
      }
      return Array.from(found);
    },
  },
  {
    id: "pz-kahlua-lua-stacktrace",
    category: "ClassLoading",
    severity: "High",
    gameFamilies: ["source-zomboid"],
    pattern:
      /(?:KahluaThread|KahluaException|se\.krka\.kahlua|attempted\s+index:\s+[\w_]+\s+of\s+non-table|function:\s+[\w_]+\s+--\s+file:\s+[\w_.-]+\.lua\s+line\s+#\s*\d+|Object\s+tried\s+to\s+call\s+nil\s+in)/i,
    description:
      "Project Zomboid Lua (KahluaThread) runtime exception thrown by a mod script.",
    suggestedSolutions: [
      "Check the Lua stack trace ('file: ... line # ... | MOD: ...') to identify the broken Project Zomboid mod.",
      "Verify that all required dependencies and shared libraries (e.g., Tsar's Common Library, ModOptions) are loaded.",
      "Disable or update the offending Zomboid mod if it is incompatible with the current Build 41/42 server version.",
    ],
    extractAffected: (_match, text) => {
      const found = new Set<string>();
      const modTagRx = /\|\s*MOD:\s*([^\r\n|]+)/gi;
      let m: RegExpExecArray | null;
      while ((m = modTagRx.exec(text)) !== null) {
        const mod = m[1].trim();
        if (mod) found.add(mod);
      }
      const luaFileRx = /\bfile:\s*([A-Za-z0-9_.-]+)\.lua\b/gi;
      while ((m = luaFileRx.exec(text)) !== null) {
        found.add(m[1]);
      }
      return Array.from(found);
    },
  },
  {
    id: "pz-map-lots-chunk-conflict",
    category: "SaveCorruption",
    severity: "High",
    gameFamilies: ["source-zomboid"],
    pattern:
      /(?:\blots_[A-Za-z0-9_-]+|\bchunkdata_\d+_\d+\.bin\b|overlapping\s+lots|map_meta\.bin.*(?:corrupt|error|failed)|map_t\.bin.*(?:corrupt|error|failed)|IsoChunk.*(?:corrupt|error|failed)|WorldDictionary.*(?:error|exception|corrupt))/i,
    description:
      "Project Zomboid map chunk (lots_ / chunkdata) conflict or world dictionary/save corruption.",
    suggestedSolutions: [
      "Check Map= in servertest.ini to ensure custom map directories are listed before 'Muldraugh, KY'.",
      "Verify no two map mods overwrite the same lots_ cell coordinates or tiledef IDs.",
      "Restore map_meta.bin, map_t.bin, and WorldDictionary.bin from the latest save backup if corrupted.",
    ],
    extractAffected: (_match, text) => {
      const found = new Set<string>();
      const lotsRx = /\b(lots_[A-Za-z0-9_.-]+)\b/gi;
      let m: RegExpExecArray | null;
      while ((m = lotsRx.exec(text)) !== null) {
        found.add(m[1]);
      }
      return Array.from(found);
    },
  },

  // -------------------------------------------------------------------------
  // 2. Rust (Oxide / uMod / Carbon) Rules
  // -------------------------------------------------------------------------
  {
    id: "rust-oxide-compile-error",
    category: "PluginCompile",
    severity: "High",
    gameFamilies: ["source-zomboid"],
    pattern:
      /(?:Error\s+while\s+compiling:|error\s+CS\d{4}\b|(?:Oxide|Carbon).*plugin\s+compilation\s+failed|Failed\s+to\s+compile\s+[A-Za-z0-9_.-]+\.cs)/i,
    description:
      "Rust Oxide / uMod / Carbon C# plugin compilation failure (CS error).",
    suggestedSolutions: [
      "Update the failing .cs plugin from uMod or Codefling to match the latest Rust dedicated server update.",
      "Check the CS error code (e.g., CS0246, CS1061) and line/column number for deprecated Rust Facepunch API calls.",
      "Quarantine the broken .cs file in oxide/plugins or carbon/plugins so remaining plugins can load cleanly.",
    ],
    extractAffected: (_match, text) => {
      const found = new Set<string>();
      const csRx = /\b([A-Za-z0-9_.-]+)\.cs\b/gi;
      let m: RegExpExecArray | null;
      while ((m = csRx.exec(text)) !== null) {
        found.add(m[1]);
      }
      return Array.from(found);
    },
  },
  {
    id: "rust-oxide-hook-time-warning",
    category: "PluginCompile",
    severity: "Medium",
    gameFamilies: ["source-zomboid"],
    pattern:
      /Calling\s+hook\s+['"]?([A-Za-z0-9_]+)['"]?(?:\s+on\s+plugin\s+['"]?([A-Za-z0-9_.\s-]+?)['"]?)?\s+took\s+(\d+)\s*ms/i,
    description:
      "Rust Oxide / Carbon plugin hook execution exceeded server frame time budget.",
    suggestedSolutions: [
      "Profile or optimize the plugin causing slow hook execution to prevent server rubberbanding and FPS drops.",
      "Reduce entity counts or increase hook intervals in the plugin's JSON configuration inside oxide/config.",
    ],
    extractAffected: (match) => {
      const plugin = match[2]?.replace(/\s+v?\d+(?:\.\d+)*$/i, "").trim();
      return [plugin || match[1]];
    },
  },
  {
    id: "rust-steamauth-eac-failure",
    category: "Network",
    severity: "High",
    gameFamilies: ["source-zomboid"],
    pattern:
      /(?:SteamAuth\s+(?:Failed|Timeout|Error)|EAC\s*:\s*(?:Disconnect|Kick|Error|Authentication\s+failed)|EasyAntiCheat.*(?:error|failed|kick)|AuthTicketCanceled|k_EBeginAuthSessionResult|SteamServerConnectFailure)/i,
    description:
      "Rust SteamAuth or EasyAntiCheat (EAC) authentication/session validation failure.",
    suggestedSolutions: [
      "Verify UDP ports for Game, Query, and Steam communication are open and reachable to Valve/EAC servers.",
      "Ensure server system clock (NTP) is synchronized and SteamCMD binaries are up to date.",
    ],
  },

  // -------------------------------------------------------------------------
  // 3. Source Engine (srcds / CS2 / GMod / TF2 / SourceMod / MetaMod) Rules
  // -------------------------------------------------------------------------
  {
    id: "source-metamod-sourcemod-extension-failure",
    category: "ClassLoading",
    severity: "High",
    gameFamilies: ["source-zomboid"],
    pattern:
      /(?:Unable\s+to\s+load\s+extension|Unable\s+to\s+load\s+plugin|\[SM\]\s*Unable\s+to\s+load|\[META\]\s*Failed\s+to\s+load|Native\s+["'][A-Za-z0-9_]+["']\s+was\s+not\s+found|\[SM\]\s*Exception\s+reported:)/i,
    description:
      "SourceMod / MetaMod:Source extension or plugin (.smx / .ext) failed to load.",
    suggestedSolutions: [
      "Update SourceMod and MetaMod:Source gamedata files after a Source engine / CS2 / TF2 game update.",
      "Verify that required C++ extensions (.ext.so / .ext.dll) and dependencies exist in addons/sourcemod/extensions.",
      "Recompile the .sp plugin against the server's installed SourceMod scripting includes.",
    ],
    extractAffected: (_match, text) => {
      const found = new Set<string>();
      const extRx = /\b([A-Za-z0-9_.-]+)\.(?:smx|sp|ext(?:\.[A-Za-z0-9.]+)?)\b/gi;
      let m: RegExpExecArray | null;
      while ((m = extRx.exec(text)) !== null) {
        found.add(m[1]);
      }
      return Array.from(found);
    },
  },
  {
    id: "source-missing-vpk-or-map",
    category: "Config",
    severity: "High",
    gameFamilies: ["source-zomboid"],
    pattern:
      /(?:CModelLoader::Map_IsValid:\s*No\s+such\s+map|Host_Error:\s*Map\s+.*not\s+found|Missing\s+map\s+maps\/|Failed\s+to\s+load\s+VPK|corrupt\s+VPK|pak\d+_dir\.vpk.*(?:missing|failed|corrupt)|invalid\s+map\s+['"]?[A-Za-z0-9_]+['"]?)/i,
    description:
      "Source Engine server failed to load a map (.bsp) or VPK archive.",
    suggestedSolutions: [
      "Verify the startup +map parameter and mapcycle.txt / gamemodes_server.txt reference an existing .bsp file in maps/.",
      "Run a SteamCMD app_update validate check to repair missing or corrupted .vpk archives.",
    ],
    extractAffected: (_match, text) => {
      const found = new Set<string>();
      const mapRx = /\bmaps[\\/]([A-Za-z0-9_.-]+)\.bsp\b/gi;
      let m: RegExpExecArray | null;
      while ((m = mapRx.exec(text)) !== null) {
        found.add(m[1]);
      }
      const vpkRx = /\b([A-Za-z0-9_.-]+)\.vpk\b/gi;
      while ((m = vpkRx.exec(text)) !== null) {
        found.add(m[1]);
      }
      return Array.from(found);
    },
  },
  {
    id: "gmod-lua-error",
    category: "ClassLoading",
    severity: "High",
    gameFamilies: ["source-zomboid"],
    pattern:
      /(?:\[ERROR\]\s*(?:addons|gamemodes|lua)\/[^\r\n]+\.lua:\d+:|Lua\s+Error:\s*[^\r\n]+|Hook\s+['"][A-Za-z0-9_]+['"]\s+Failed:\s*[^\r\n]+|attempt\s+to\s+(?:index|call)\s+(?:global|field|local|upvalue|a\s+nil\s+value))/i,
    description:
      "Garry's Mod (GLua) addon or gamemode runtime script error.",
    suggestedSolutions: [
      "Inspect the addon path in 'addons/<addon>/lua/...' and update or remove the conflicting Workshop addon.",
      "Verify that server Workshop collection items (+host_workshop_collection) finished mounting before players join.",
    ],
    extractAffected: (_match, text) => {
      const found = new Set<string>();
      const addonRx = /\baddons[\\/]([A-Za-z0-9_.-]+)[\\/]/gi;
      let m: RegExpExecArray | null;
      while ((m = addonRx.exec(text)) !== null) {
        found.add(m[1]);
      }
      const luaRx = /\b([A-Za-z0-9_.-]+)\.lua:\d+/gi;
      while ((m = luaRx.exec(text)) !== null) {
        found.add(m[1]);
      }
      return Array.from(found);
    },
  },
];

/**
 * Largest slice of a plugin or mod descriptor (`mod.info`, Oxide `.cs`, SourceMod `.smx` / `.sp`)
 * read into memory for parsing. Real ones are far smaller; anything beyond is not read.
 */
export const MAX_PLUGIN_SOURCE_BYTES = 8 * 1024 * 1024;

/** First 16 bytes of every SQLite 3 database file (DayZ and Project Zomboid `players.db`). */
const SQLITE_HEADER = Buffer.from("SQLite format 3\0", "latin1");

/** Read a bounded prefix only for save signatures. Never parse partial plugin metadata. */
function readSource(filePath: string, headerOnly = false): Buffer {
  const fd = fs.openSync(filePath, "r");
  try {
    const size = fs.fstatSync(fd).size;
    if (!headerOnly && size > MAX_PLUGIN_SOURCE_BYTES) throw new Error("Plugin inspection budget exceeded");
    const bytes = Buffer.alloc(headerOnly ? Math.min(size, 256) : size);
    if (fs.readSync(fd, bytes, 0, bytes.length, 0) !== bytes.length) throw new Error("Incomplete file read");
    return bytes;
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * GameAdapter implementation for Source Engine (`srcds`), Project Zomboid,
 * Rust (Oxide / uMod / Carbon), CS2, Garry's Mod, TF2, DayZ, and Arma 3.
 */
export class SourceZomboidAdapter implements IGameAdapter {
  public readonly id: GameFamilyId = "source-zomboid";
  public readonly displayName =
    "Source, Project Zomboid & Rust (Oxide/uMod/Workshop) Servers";
  public readonly supportedAmpModules: string[] = [
    "srcdsModule",
    "GenericModule",
    "Rust",
    "ProjectZomboid",
  ];

  private readonly logAnalyzer: UniversalLogAnalyzerClass;
  private readonly configEngine: ConfigEngineClass;
  private readonly fetchImpl: typeof fetch;
  private readonly steamWebApiKey?: string;

  constructor(options?: SourceZomboidAdapterOptions) {
    this.logAnalyzer = new UniversalLogAnalyzer(SOURCE_ZOMBOID_LOG_RULES);
    this.configEngine = new ConfigEngine();
    this.fetchImpl = options?.fetchImpl ?? globalThis.fetch;
    this.steamWebApiKey = options?.steamWebApiKey;
  }

  /**
   * Determines whether this adapter handles a given AMP instance or game template.
   * Matches Project Zomboid, Rust, CS2, Counter-Strike, Garry's Mod, DayZ, Arma 3, TF2, or `srcds`.
   */
  public matchesInstance(
    instance: Partial<AmpInstance> & { templateName?: string }
  ): boolean {
    const directModules = new Set([
      "srcdsmodule",
      "rust",
      "rustmodule",
      "projectzomboid",
      "projectzomboidmodule",
      "dayzmodule",
      "cs2module",
      "gmodmodule",
    ]);

    const rawModule = (instance.module ?? "").trim().toLowerCase();
    if (directModules.has(rawModule)) {
      return true;
    }

    const searchCorpus = [
      instance.module,
      instance.moduleDisplayName,
      instance.applicationName,
      instance.instanceName,
      instance.friendlyName,
      instance.templateName,
    ]
      .filter((v): v is string => typeof v === "string" && v.trim().length > 0)
      .join(" ")
      .toLowerCase();

    if (!searchCorpus) {
      return false;
    }

    // Game names may run straight into an AMP suffix or instance number ("CS2Server01",
    // "DayZ01", "ProjectZomboidModule"). Only those suffixes are accepted, so a longer
    // unrelated word ("Rusty", "DayZero") still does not match.
    const tail = String.raw`(?:[\s_-]*(?:server|module|dedicated|ds))*[\s_-]*\d*\b`;
    const game = (name: string) => new RegExp(String.raw`\b${name}${tail}`, "i");
    const matchPatterns: RegExp[] = [
      game(String.raw`(?:project[\s_-]*)?zomboid`),
      /\bpzserver\b/i,
      game("rust"),
      /\brustdedicated\b/i,
      // "Oxide" and "Carbon" are ordinary words ("Carbon Copy Terraria", "Nitrous Oxide
      // Racing"): on their own they say nothing. They identify a Rust server next to "Rust"
      // (matched above) or spelled as the framework ("Oxide Mod", "Carbon.Rust").
      /\b(?:oxide|carbon)[\s._-]*(?:mod|rust)\b/i,
      /\bumod\b/i,
      /\bcounter[\s-]*strike\b/i,
      game("cs2"),
      /\bcsgo\b/i,
      /\bcs:go\b/i,
      /\bgarry'?s\s*mod\b/i,
      /\bgarrysmod\b/i,
      game("gmod"),
      /\bteam\s*fortress(?:\s*2)?\b/i,
      /\btf2\b/i,
      game("dayz"),
      /\bdayzserver\b/i,
      /\barma\s*3\b/i,
      /\barma3\b/i,
      /\bsrcds\b/i,
      /\bsrcdsmodule\b/i,
      /\bsourcemod\b/i,
      /\bmetamod\b/i,
      /\bleft\s*4\s*dead\b/i,
      /\bl4d2?\b/i,
    ];

    return matchPatterns.some((rx) => rx.test(searchCorpus));
  }

  /**
   * Parses raw log content using Project Zomboid, Rust Oxide/Carbon, and Source Engine rules.
   */
  public parseLogs(
    logContent: string,
    logPath = "memory://source-zomboid.log",
    includeWarnings = true
  ): LogAnalysisReport {
    const baseReport = this.logAnalyzer.parseLogs(logContent, {
      logPath,
      gameFamily: "source-zomboid",
      includeWarnings: true,
    });

    // Post-process entries:
    // 1. Ensure Rust Hook time warnings are treated as WARN level if promoted from INFO/unstructured
    // 2. Attach Project Zomboid Kahlua Lua continuation lines ("function: ... -- file: ... line # ...") to stackTrace
    const rawLines = logContent.split(/\r?\n/);
    const hookWarnRegex =
      /Calling\s+hook\s+['"]?[A-Za-z0-9_]+['"]?(?:\s+on\s+plugin\s+['"]?[A-Za-z0-9_.\s-]+?['"]?)?\s+took\s+\d+\s*ms/i;

    for (const entry of baseReport.entries) {
      if (hookWarnRegex.test(entry.message) && entry.level === "ERROR") {
        entry.level = "WARN";
        entry.severity = "Medium";
      }

      if (
        entry.lineNumber !== undefined &&
        /KahluaThread|KahluaException|STACK\s+TRACE|attempted\s+index/i.test(
          entry.message
        )
      ) {
        const trace = entry.stackTrace ? entry.stackTrace.split("\n") : [];
        const attached = trace.length;
        let frame = 0;
        const cause = baseReport.rootCauses.find(r => r.category === entry.category);
        for (let i = entry.lineNumber; i < Math.min(rawLines.length, entry.lineNumber + 15); i++) {
          const line = rawLines[i].trim();
          if (!line) continue;
          if (!/function:\s+\w+\s+--\s+file:|STACK\s+TRACE|----+|^at\s+(?:se\.krka\.kahlua|zombie\.Lua)/i.test(line)) {
            // Do not attach stack frames belonging to a later log entry.
            break;
          }
          // The common parser already attached leading stack frames. Keep
          // repeated frames from the source when recursion is involved.
          if (frame < attached && trace[frame].trim() === line) {
            frame++;
          } else {
            trace.push(line);
          }
          const mod = /\|\s*MOD:\s*([^\r\n|]+)/i.exec(line)?.[1].trim();
          if (mod && cause && !cause.affectedModsOrPlugins.includes(mod)) {
            cause.affectedModsOrPlugins.push(mod);
          }
        }
        if (trace.length) entry.stackTrace = trace.join("\n");
      }
    }

    const totalErrors = baseReport.entries.filter(
      (e) => e.level === "ERROR" || e.level === "FATAL"
    ).length;
    const totalWarnings = baseReport.entries.filter(
      (e) => e.level === "WARN"
    ).length;
    const criticalIssues = baseReport.entries.filter(
      (e) => e.severity === "Critical"
    ).length;
    const highPriorityIssues = baseReport.entries.filter(
      (e) => e.severity === "High"
    ).length;
    const mediumPriorityIssues = baseReport.entries.filter(
      (e) => e.severity === "Medium"
    ).length;

    const filteredEntries = includeWarnings
      ? baseReport.entries
      : baseReport.entries.filter((e) => e.level !== "WARN");

    return {
      ...baseReport,
      gameFamily: "source-zomboid",
      entries: filteredEntries,
      summary: {
        totalErrors,
        totalWarnings,
        criticalIssues,
        highPriorityIssues,
        mediumPriorityIssues,
        requiresImmediateAction: criticalIssues > 0 || highPriorityIssues > 0,
      },
    };
  }

  /**
   * Scans a directory of Project Zomboid `mod.info` files, Rust Oxide/Carbon `.cs` plugins,
   * and SourceMod `.smx`/`.sp` plugins to return metadata and conflict analysis.
   */
  public async detectConflicts(modsDir: string): Promise<ConflictReport> {
    const resolvedDir = path.resolve(modsDir);
    const scannedAt = new Date().toISOString();

    if (!fs.existsSync(resolvedDir)) {
      return {
        directory: resolvedDir,
        gameFamily: "source-zomboid",
        scannedAt,
        totalScanned: 0,
        mods: [],
        conflicts: [],
        hasBlockingIssues: false,
      };
    }

    const discoveredFiles = this.walkDirectory(resolvedDir);
    const mods: ModOrPluginMetadata[] = [];
    const conflicts: ModConflict[] = [];

    const zomboidMods: ZomboidModInfo[] = [];
    const oxidePlugins: OxidePluginInfo[] = [];
    const damaged = new Set<string>();
    const pendingZomboid: Array<{ parsed: ZomboidModInfo; sizeBytes: number; sha256: string }> = [];
    const pzIdsByModDir = new Map<string, Set<string>>();
    const pzVariants = new Map<string, { info: ZomboidModInfo; metadata: ModOrPluginMetadata }>();
    const modTarget = (mod: ZomboidModInfo) => path.resolve(mod.modDir) === resolvedDir ? mod.filePath : mod.modDir;

    for (const filePath of discoveredFiles) {
      const baseName = path.basename(filePath);
      const lowerBase = baseName.toLowerCase();
      const ext = path.extname(lowerBase);
      if (lowerBase !== "mod.info" && ![".cs", ".sp", ".smx"].includes(ext)) continue;
      let bytes: Buffer;
      try {
        bytes = readSource(filePath);
      } catch {
        conflicts.push({
          id: `uninspected-${conflicts.length + 1}`, type: "not_inspected", severity: "Low",
          modIds: [], files: [filePath], recommendedAction: "none",
          description: `Could not read "${baseName}" completely within the inspection budget.`,
        });
        continue;
      }
      const content = bytes.toString("utf8");
      const hash = crypto.createHash("sha256").update(bytes).digest("hex");
      if (lowerBase === "mod.info") {
        const parsed = this.zomboidMetadata(content, filePath, resolvedDir);
        const dirKey = path.resolve(parsed.modDir);
        const ids = pzIdsByModDir.get(dirKey) ?? new Set<string>();
        ids.add(parsed.id.toLowerCase());
        pzIdsByModDir.set(dirKey, ids);
        pendingZomboid.push({ parsed, sizeBytes: bytes.length, sha256: hash });
      } else if (ext === ".cs") {
        const parsedOxide = this.oxideMetadata(content, filePath);
        if (!parsedOxide.hasPluginClass) {
          // A helper .cs file is not necessarily a standalone Oxide plugin.
          conflicts.push({
            id: `unknown-cs-${conflicts.length + 1}`, type: "not_inspected", severity: "Low",
            modIds: [], files: [filePath], recommendedAction: "none",
            description: `No recognized plugin class in "${baseName}".`,
          });
          continue;
        }
        if (parsedOxide.syntaxIssues.length) damaged.add(filePath);
        else oxidePlugins.push(parsedOxide);

        mods.push({
          id: parsedOxide.id,
          name: parsedOxide.name,
          version: parsedOxide.version,
          fileName: baseName,
          filePath,
          sizeBytes: bytes.length,
          sha256: hash,
          loader: parsedOxide.loader,
          environment: "server_only",
          dependencies: parsedOxide.requires.map((reqId) => ({
            modId: reqId,
            mandatory: true,
          })),
          authors: parsedOxide.author === "Unknown" ? undefined : [parsedOxide.author],
        });

        // Check for C# syntax / [Info(...)] header issues in Oxide plugins
        if (parsedOxide.syntaxIssues.length > 0) {
          conflicts.push({
            id: `oxide-syntax-${parsedOxide.id}-${conflicts.length + 1}`,
            type: "corrupt_archive",
            severity: "High",
            modIds: [parsedOxide.id],
            files: [filePath],
            description: `Oxide/Carbon C# plugin "${baseName}" has syntax/header issues: ${parsedOxide.syntaxIssues.join("; ")}`,
            recommendedAction: "quarantine",
            targetFileToQuarantine: filePath,
          });
        }
      } else {
        const parsedSm = this.parseSourceModPlugin(filePath, content);

        mods.push({
          id: parsedSm.id,
          name: parsedSm.name,
          version: parsedSm.version,
          fileName: baseName,
          filePath,
          sizeBytes: bytes.length,
          sha256: hash,
          loader: "generic",
          environment: "server_only",
          dependencies: [],
          authors: parsedSm.author ? [parsedSm.author] : undefined,
        });

        if (parsedSm.corruptReason) {
          damaged.add(filePath);
          conflicts.push({
            id: `sourcemod-corrupt-${parsedSm.id}-${conflicts.length + 1}`,
            type: "corrupt_archive",
            severity: "High",
            modIds: [parsedSm.id],
            files: [filePath],
            description: `SourceMod plugin "${baseName}" is corrupt: ${parsedSm.corruptReason}`,
            recommendedAction: "quarantine",
            targetFileToQuarantine: filePath,
          });
        }
      }
    }

    for (const { parsed: parsedPz, sizeBytes, sha256 } of pendingZomboid) {
      // Only promote <Mod>/<build>/mod.info to <Mod> when every mod.info under <Mod> belongs
      // to the same mod ID. A parent folder containing distinct mod IDs keeps each build
      // subfolder isolated so quarantining one duplicate never moves another mod's only copy.
      const promotedKey = path.resolve(parsedPz.modDir);
      const sharedMultiIdParent = pzIdsByModDir.get(promotedKey)!.size > 1;
      if (sharedMultiIdParent) {
        parsedPz.modDir = path.dirname(parsedPz.filePath);
      }
      const variantKey = `${path.resolve(parsedPz.modDir)}\0${parsedPz.id.toLowerCase()}`;
      const first = pzVariants.get(variantKey);
      if (first) {
        for (const req of parsedPz.requires) {
          if (first.info.requires.some(known => known.toLowerCase() === req.toLowerCase())) continue;
          first.info.requires.push(req);
          first.metadata.dependencies.push({ modId: req, mandatory: true });
        }
        first.info.tiledefs.push(...parsedPz.tiledefs);
        continue;
      }
      zomboidMods.push(parsedPz);
      const targetPath =
        sharedMultiIdParent && path.resolve(parsedPz.modDir) === promotedKey
          ? parsedPz.filePath
          : modTarget(parsedPz);

      const metadata: ModOrPluginMetadata = {
        id: parsedPz.id,
        name: parsedPz.name,
        version: parsedPz.version,
        fileName: path.basename(targetPath),
        filePath: targetPath,
        sizeBytes,
        sha256,
        loader: "zomboid",
        environment: "both",
        dependencies: parsedPz.requires.map((reqId) => ({
          modId: reqId,
          mandatory: true,
        })),
      };
      pzVariants.set(variantKey, { info: parsedPz, metadata });
      mods.push(metadata);
    }

    // 1. Detect Duplicate Mod/Plugin IDs across all scanned mods/plugins
    const byId = new Map<string, ModOrPluginMetadata[]>();
    for (const mod of mods) {
      if (damaged.has(mod.filePath)) continue;
      // Oxide and Carbon load the same Rust plugins: one copy in each folder is a duplicate.
      const family = mod.loader === "carbon" ? "oxide" : mod.loader;
      const key = `${family}:${mod.id.toLowerCase()}`;
      const list = byId.get(key) ?? [];
      list.push(mod);
      byId.set(key, list);
    }

    for (const [, group] of byId.entries()) {
      if (group.length > 1) {
        const sortedByVersionAsc = [...group].sort((a, b) =>
          compareModVersions(a.version, b.version)
        );
        const oldest = sortedByVersionAsc[0];
        const versioned = group.every(mod => mod.version.trim());
        conflicts.push({
          id: `duplicate-id-${group[0].id.toLowerCase()}`,
          type: "duplicate_id",
          severity: "High",
          modIds: group.map((m) => m.id),
          files: group.map((m) => m.filePath),
          description: `Duplicate mod/plugin ID "${group[0].id}" found in ${group.length} files (${group.map((m) => `${m.fileName}@${m.version}`).join(", ")}).`,
          recommendedAction: versioned ? "keep_newest" : "none",
          targetFileToQuarantine: versioned ? oldest.filePath : undefined,
        });
      }
    }

    // 2. Detect Missing Project Zomboid `require=` Dependencies
    const installedZomboidIds = new Set(
      zomboidMods.map((m) => m.id.toLowerCase())
    );
    for (const pzMod of zomboidMods) {
      for (const reqId of pzMod.requires) {
        if (!installedZomboidIds.has(reqId.toLowerCase())) {
          const targetPath = modTarget(pzMod);
          conflicts.push({
            id: `missing-dep-${pzMod.id}-${reqId}`,
            type: "missing_dependency",
            severity: "Critical",
            modIds: [pzMod.id],
            files: [targetPath],
            description: `Project Zomboid mod "${pzMod.name}" (${pzMod.id}) requires missing dependency "${reqId}" (require=${reqId}).`,
            recommendedAction: "install_dependency",
            missingDependencyId: reqId,
            targetFileToQuarantine: targetPath,
          });
        }
      }
    }

    // 3. Detect Missing Rust Oxide `// Requires:` Dependencies
    const installedOxideIds = new Set(
      oxidePlugins.map((p) => p.id.toLowerCase())
    );
    for (const plugin of oxidePlugins) {
      for (const reqId of plugin.requires) {
        if (!installedOxideIds.has(reqId.toLowerCase())) {
          conflicts.push({
            id: `missing-oxide-dep-${plugin.id}-${reqId}`,
            type: "missing_dependency",
            severity: "High",
            modIds: [plugin.id],
            files: [plugin.filePath],
            description: `Oxide plugin "${plugin.name}" (${plugin.id}) requires missing plugin "${reqId}".`,
            recommendedAction: "install_dependency",
            missingDependencyId: reqId,
            targetFileToQuarantine: plugin.filePath,
          });
        }
      }
    }

    // 4. Detect Overlapping Project Zomboid `tiledef=` ID numbers
    const byTiledefNumber = new Map<
      number,
      Array<{ mod: ZomboidModInfo; tiledefName: string }>
    >();
    for (const pzMod of zomboidMods) {
      for (const td of pzMod.tiledefs) {
        const entries = byTiledefNumber.get(td.fileNumber) ?? [];
        if (!entries.some(e => e.mod.id.toLowerCase() === pzMod.id.toLowerCase())) {
          entries.push({ mod: pzMod, tiledefName: td.name });
          byTiledefNumber.set(td.fileNumber, entries);
        }
      }
    }

    for (const [fileNumber, entries] of byTiledefNumber.entries()) {
      if (entries.length > 1) {
        const modFiles = entries.map(entry => modTarget(entry.mod));
        conflicts.push({
          id: `tiledef-collision-${fileNumber}`,
          type: "mixin_collision",
          severity: "High",
          modIds: entries.map((e) => e.mod.id),
          files: modFiles,
          description: `Overlapping Project Zomboid tiledef=${fileNumber} ID number between mods: ${entries.map((e) => `${e.mod.id} (${e.tiledefName})`).join(", ")}.`,
          recommendedAction: "quarantine",
          targetFileToQuarantine: modFiles[modFiles.length - 1],
        });
      }
    }

    const hasBlockingIssues = conflicts.some(
      (c) => c.severity === "Critical" || c.severity === "High"
    );

    return {
      directory: resolvedDir,
      gameFamily: "source-zomboid",
      scannedAt,
      totalScanned: mods.length,
      mods,
      conflicts,
      hasBlockingIssues,
    };
  }

  /**
   * Quarantines conflicting/duplicate plugins or mod folders into `quarantineDir` (`CONFLICTS/<sessionId>`),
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
    const sessionId = `sz-${Date.now()}-${crypto.randomBytes(3).toString("hex")}`;

    // Policy decides what to quarantine; the shared helper decides where it goes and moves it.
    const plan: QuarantineRequest[] = [];
    const remainingConflicts: ModConflict[] = [];
    const alreadyQuarantined = new Set<string>();
    const duplicateCopies = createDuplicateLookup(report.mods);
    let resolvedConflicts = 0;

    // Plans one file or directory for quarantine. Returns false when it no longer exists:
    // nothing is journaled for it and its conflict is not counted as resolved by this run.
    const moveTarget = (sourcePath: string, reason: string): boolean => {
      const normalizedSource = path.resolve(sourcePath);
      if (alreadyQuarantined.has(normalizedSource)) {
        return true;
      }
      if (!fs.existsSync(normalizedSource)) {
        return false;
      }

      alreadyQuarantined.add(normalizedSource);
      plan.push({ from: normalizedSource, reason });
      return true;
    };

    for (const conflict of report.conflicts) {
      if (conflict.type === "not_inspected") {
        remainingConflicts.push(conflict);
        continue;
      }
      if (policy === "remove_client_mods") {
        if (
          conflict.type === "client_only_on_server" &&
          conflict.targetFileToQuarantine
        ) {
          if (moveTarget(conflict.targetFileToQuarantine, conflict.description)) {
            resolvedConflicts++;
          } else {
            remainingConflicts.push(conflict);
          }
        } else {
          remainingConflicts.push(conflict);
        }
        continue;
      }

      if (
        policy === "quarantine_all_conflicting" &&
        conflict.type !== "duplicate_id"
      ) {
        // The file the conflict blames; every listed file only when it blames none.
        // (Duplicates fall through below and keep their newest copy.)
        const targets = conflict.targetFileToQuarantine
          ? [conflict.targetFileToQuarantine]
          : conflict.files;
        let movedAny = false;
        for (const target of targets) {
          if (moveTarget(target, conflict.description)) {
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

      // Policy is "keep_newest" or "keep_oldest" - or "quarantine_all_conflicting" on a
      // duplicate, which also keeps the newest copy: removing every copy would uninstall the mod.
      // These policies choose between copies of one mod and act on nothing else: a tiledef
      // collision is two different maps, and a "corrupt" Oxide plugin is a source heuristic, so
      // both stay for an explicit quarantine_all_conflicting decision.
      if (conflict.type === "duplicate_id") {
        const candidateMods = duplicateCopies(conflict.files);

        if (candidateMods.length > 1) {
          const sorted = [...candidateMods].sort((a, b) =>
            compareModVersions(a.version, b.version)
          );
          const toKeep =
            policy === "keep_oldest" ? sorted[0] : sorted[sorted.length - 1];
          const toQuarantine = sorted.filter(
            (m) => path.resolve(m.filePath) !== path.resolve(toKeep.filePath)
          );

          let movedAny = false;
          for (const item of toQuarantine) {
            if (
              moveTarget(
                item.filePath,
                `${conflict.description} (Policy: ${policy}, kept ${toKeep.fileName}@${toKeep.version})`
              )
            ) {
              movedAny = true;
            }
          }
          if (movedAny) {
            resolvedConflicts++;
            continue;
          }
        }
      }

      remainingConflicts.push(conflict);
    }

    // One call for the whole plan: destinations mirror each entry's path under the mods
    // directory (several Workshop items may ship a mod folder of the same name), everything is
    // validated and journaled before the first move, and a dry run returns the identical plan.
    // A QuarantineError propagates unchanged so the caller can journal a partial run.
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
            gameFamily: "source-zomboid",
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
   * Validates Project Zomboid multiplayer saves (`map_meta.bin`, `map_t.bin`, `players.db`),
   * Rust procedural map saves (`.sav` + `.map`), and DayZ persistence storage.
   */
  public async validateSave(
    savePath: string
  ): Promise<{
    valid: boolean;
    issues: string[];
    detectedSaveFormat?: string;
  }> {
    const resolvedPath = path.resolve(savePath);
    const issues: string[] = [];

    if (!fs.existsSync(resolvedPath)) {
      return {
        valid: false,
        issues: [`Save path does not exist: ${resolvedPath}`],
      };
    }

    const result = (detectedSaveFormat: string) => ({ valid: issues.length === 0, issues, detectedSaveFormat });
    const check = (file: string, label: string, sqlite = false) => {
      if (!fs.statSync(file).size) {
        issues.push(`${label} is empty (0 bytes).`);
      } else if (sqlite && !readSource(file, true).subarray(0, SQLITE_HEADER.length).equals(SQLITE_HEADER)) {
        issues.push(`${label} is not a SQLite database (missing 'SQLite format 3' header).`);
      } else if (this.isFileMarkedCorrupt(file)) {
        issues.push(`${label} has a corrupt header.`);
      }
    };

    if (fs.statSync(resolvedPath).isFile()) {
      const rust = /\.(?:sav|map)$/i.test(resolvedPath);
      check(resolvedPath, `${rust ? "Rust save" : "Save"} file "${path.basename(resolvedPath)}"`);
      return result(rust ? "rust" : "generic-file");
    }

    // Include only regular files. A directory named types.bin or players.db
    // cannot satisfy a persistence requirement.
    const entries = fs.readdirSync(resolvedPath, { withFileTypes: true });
    const names = entries.filter(entry => entry.isFile()).map(entry => entry.name);
    const saves = names.filter(name => /\.sav$/i.test(name));
    const maps = names.filter(name => /\.map$/i.test(name));
    if (saves.length || maps.length) {
      if (!saves.length) issues.push("Rust save directory contains .map files but is missing a procedural world .sav file.");
      for (const name of saves) check(path.join(resolvedPath, name), `Rust save file "${name}"`);
      for (const name of maps) check(path.join(resolvedPath, name), `Rust map file "${name}"`);
      return result("rust");
    }

    const dayzMarker = /^(?:types|events|vehicles)\.bin$/i;
    const data = entries.find(entry => entry.isDirectory() && entry.name.toLowerCase() === "data");
    const nested = data ? fs.readdirSync(path.join(resolvedPath, data.name), { withFileTypes: true })
      .filter(entry => entry.isFile()).map(entry => entry.name) : [];
    const nestedDayZ = nested.some(name => dayzMarker.test(name));
    if (nestedDayZ || names.some(name => dayzMarker.test(name))) {
      const directory = nestedDayZ ? path.join(resolvedPath, data!.name) : resolvedPath;
      const files = nestedDayZ ? nested : names;
      if (!files.some(name => name.toLowerCase() === "types.bin")) {
        issues.push("DayZ persistence directory is missing required types.bin file.");
      }
      for (const name of files) {
        if (dayzMarker.test(name)) check(path.join(directory, name), `DayZ persistence file "${name}"`);
      }
      // storage_1/players.db sits beside storage_1/data/, not inside it.
      const databases: Array<[string, string[]]> = [[resolvedPath, names]];
      if (nestedDayZ) databases.push([directory, nested]);
      for (const [dir, list] of databases) {
        for (const name of list) {
          if (name.toLowerCase() === "players.db") check(path.join(dir, name), `DayZ player database "${name}"`, true);
        }
      }
      return result("dayz");
    }

    const present = new Set(names.map(name => name.toLowerCase()));
    if (!present.has("map_meta.bin")) {
      issues.push("Project Zomboid save is missing required world metadata file: map_meta.bin");
    }
    if (!present.has("players.db")) {
      issues.push("Project Zomboid save is missing required player database file: players.db");
    }
    for (const name of names) {
      if (/^(?:map_(?:meta|t)\.bin|(?:players|vehicles)\.db)$/i.test(name)) {
        check(path.join(resolvedPath, name), "Project Zomboid " + name);
      }
    }
    return result("project-zomboid");
  }

  /**
   * Validates Project Zomboid `servertest.ini` (`Mods=` & `WorkshopItems=` semicolon lists),
   * `SandboxVars.lua`, DayZ `serverDZ.cfg`, and Source Engine `server.cfg`.
   */
  public async validateConfig(
    filePath: string,
    content: string
  ): Promise<ConfigValidationReport> {
    const baseName = path.basename(filePath).toLowerCase();
    const ext = path.extname(baseName);

    // 1. Project Zomboid SandboxVars.lua (or any .lua config)
    if (ext === ".lua" || baseName.includes("sandboxvars")) {
      const report = this.configEngine.validate(filePath, content, [
        {
          key: "Zombies",
          type: "number",
          validate: requireInteger,
          min: 1,
          max: 6,
          severity: "High",
          message: "SandboxVars.Zombies must be a number between 1 and 6.",
          suggestedValue: 4,
        },
        {
          key: "DayLength",
          type: "number",
          validate: requireInteger,
          min: 1,
          max: 28,
          severity: "Medium",
          message: "SandboxVars.DayLength must be between 1 and 28.",
          suggestedValue: 3,
        },
        {
          key: "StartMonth",
          type: "number",
          validate: requireInteger,
          min: 1,
          max: 12,
          severity: "Medium",
          message: "SandboxVars.StartMonth must be between 1 (January) and 12 (December).",
          suggestedValue: 7,
        },
      ]);

      // Additional Lua structural checks for SandboxVars.lua
      if (!content.trim()) {
        report.issues.push({
          key: "$syntax",
          value: "",
          severity: "Critical",
          message: "SandboxVars.lua configuration content is empty.",
        });
      } else if (
        baseName.includes("sandboxvars") &&
        !/\bSandboxVars\s*=\s*\{/.test(content)
      ) {
        report.issues.push({
          key: "SandboxVars",
          value: null,
          severity: "Critical",
          message:
            "SandboxVars.lua must define a top-level 'SandboxVars = { ... }' table.",
        });
      }

      // Check for malformed empty assignment like `Zombies = ,` or `Zombies = ;`
      const emptyAssignMatch = /^\s*([A-Za-z0-9_]+)\s*=\s*[,;]/m.exec(content);
      if (emptyAssignMatch) {
        report.issues.push({
          key: emptyAssignMatch[1],
          value: null,
          severity: "Critical",
          message: `Malformed Lua assignment for key "${emptyAssignMatch[1]}" (missing value before delimiter).`,
        });
      }

      report.valid = !hasBlockingConfigIssue(report.issues);
      return report;
    }

    // 2. DayZ serverDZ.cfg (`key = value;` and class blocks), then Source Engine server.cfg
    if (ext === ".cfg" && (baseName.startsWith("serverdz") || /^\s*class\s+Missions\b/m.test(content))) {
      return this.validateDayZServerCfg(filePath, content);
    }
    if (ext === ".cfg") {
      return this.validateSourceServerCfg(filePath, content);
    }

    // 3. Project Zomboid servertest.ini (or .ini files)
    const report = this.configEngine.validate(filePath, content, [
      {
        key: "MaxPlayers",
        type: "number",
        validate: requireInteger,
        min: 1,
        max: 100,
        severity: "High",
        message: "MaxPlayers in Project Zomboid server.ini must be between 1 and 100.",
        suggestedValue: 32,
      },
      {
        key: "DefaultPort",
        type: "number",
        validate: requireInteger,
        min: 1024,
        max: 65535,
        severity: "High",
        message: "DefaultPort must be a valid UDP port between 1024 and 65535.",
        suggestedValue: 16261,
      },
      {
        key: "UDPPort",
        type: "number",
        validate: requireInteger,
        min: 1024,
        max: 65535,
        severity: "High",
        message: "UDPPort must be a valid UDP port between 1024 and 65535.",
        suggestedValue: 16262,
      },
    ]);

    // Check every assignment, including later overrides and a leading UTF-8 BOM.
    for (const match of stripBom(content).matchAll(/^[ \t]*(Mods|WorkshopItems)[ \t]*=(.*)$/gim)) {
      const workshop = match[1].toLowerCase() === "workshopitems";
      const key = workshop ? "WorkshopItems" : "Mods";
      const value = match[2].trim();
      if (!value) continue;
      const problems: string[] = [];
      if (value.startsWith(";") || value.endsWith(";")) problems.push("leading or trailing delimiter");
      if (/;\s*;/.test(value)) problems.push("empty entry");
      if (value.includes(",")) problems.push("use semicolons instead of commas");

      // A suggested replacement must itself be valid. Preserve the spelling
      // of the first valid occurrence when removing case-insensitive duplicates.
      // Mod IDs may contain spaces ("Authentic Z - Current"); only the delimiter ends one. Build 42
      // writes them as "\ModId": that is kept (and only noted), never dropped from the suggestion.
      const valid = new Map<string, string>();
      const malformed = new Set<string>();
      const duplicates = new Set<string>();
      const prefixed = new Set<string>();
      for (const part of value.split(/[;,]/)) {
        const token = part.trim();
        if (!token) continue;
        const id = token.replace(/^\\+/, "").toLowerCase();
        if (!workshop && id !== token.toLowerCase()) prefixed.add(token);
        if (workshop && !/^\d+$/.test(token)) {
          malformed.add(token);
        } else if (valid.has(id)) {
          duplicates.add(token);
        } else {
          valid.set(id, token);
        }
      }
      if (malformed.size) problems.push("malformed IDs (" + [...malformed].join(", ") + ")");
      if (duplicates.size) problems.push("duplicate IDs (" + [...duplicates].join(", ") + ")");
      if (problems.length) {
        report.issues.push({
          key, value, severity: "High",
          message: `Invalid Project Zomboid ${key}= list: ${problems.join("; ")}.`,
          suggestedValue: [...valid.values()].join(";"),
        });
      }
      if (prefixed.size) {
        report.issues.push({
          key, value: [...prefixed], severity: "Low",
          message: `Mods= entries ${[...prefixed].join(", ")} use the Build 42 '\\' prefix. Build 41 servers expect plain mod IDs.`,
        });
      }
    }

    report.valid = !hasBlockingConfigIssue(report.issues);
    return report;
  }

  /**
   * Queries uMod (`https://umod.org/plugins/{slug}.json`) for Oxide/Carbon plugins and the Steam
   * Workshop API for Project Zomboid / Workshop mods.
   *
   * Every mod gets exactly one entry. `status` tells whether the answer is verified (`ok`), the
   * registry has no usable record (`unknown`) or the lookup failed (`error`); one mod that cannot
   * be looked up never discards the others, and only `ok` entries carry a meaningful
   * `updateAvailable`.
   */
  public async checkModUpdates(
    mods: ModOrPluginMetadata[],
    _gameVersion?: string
  ): Promise<import("@amp-manager/types").ModUpdateResult[]> {
    type UpdateResult = import("@amp-manager/types").ModUpdateResult;
    const results: UpdateResult[] = [];

    const unresolved = (
      mod: ModOrPluginMetadata,
      status: "unknown" | "error",
      error: string
    ): UpdateResult => ({
      modId: mod.id,
      currentVersion: mod.version,
      latestVersion: "unknown",
      updateAvailable: false,
      status,
      error,
    });

    for (const mod of mods) {
      try {
        if (mod.loader === "oxide" || mod.loader === "carbon") {
          results.push(await this.checkUmodUpdate(mod, unresolved));
        } else if (mod.loader === "zomboid" || mod.loader === "steam-workshop") {
          results.push(await this.checkWorkshopUpdate(mod, unresolved));
        } else {
          // SourceMod `.smx` / `.sp` plugins and other loose files have no registry here.
          results.push(
            unresolved(
              mod,
              "unknown",
              `No update source is known for '${mod.fileName}' (loader '${mod.loader}'); update status is unknown`
            )
          );
        }
      } catch (err) {
        results.push(
          unresolved(mod, "error", err instanceof Error ? err.message : String(err))
        );
      }
    }

    return results;
  }

  private async checkUmodUpdate(
    mod: ModOrPluginMetadata,
    unresolved: (
      mod: ModOrPluginMetadata,
      status: "unknown" | "error",
      error: string
    ) => import("@amp-manager/types").ModUpdateResult
  ): Promise<import("@amp-manager/types").ModUpdateResult> {
    const slug = this.toUmodSlug(mod.name || mod.id);
    const url = `https://umod.org/plugins/${slug}.json`;
    const response = await boundedFetch(this.fetchImpl)(url);
    if (response.status === 404) {
      return unresolved(
        mod,
        "unknown",
        `uMod has no plugin '${slug}'; update status is unknown`
      );
    }
    if (!response.ok) {
      throw new Error(`uMod returned HTTP ${response.status} for '${slug}'`);
    }

    const data = (await response.json()) as Record<string, unknown>;
    if (!data || typeof data !== "object" || Array.isArray(data)) throw new Error("uMod returned a malformed response");
    const latestVersion = usableModVersion(data.latest_release_version ?? data.version ?? data.latestVersion);
    if (!latestVersion || !usableModVersion(mod.version)) {
      return unresolved(mod, "unknown", `No comparable uMod version for '${slug}'; update status is unknown`);
    }
    return {
      modId: mod.id,
      currentVersion: mod.version,
      latestVersion,
      updateAvailable: compareModVersions(latestVersion, mod.version) > 0,
      downloadUrl:
        typeof data.download_url === "string" && data.download_url.trim()
          ? data.download_url.trim()
          : `https://umod.org/plugins/${slug}.cs`,
      status: "ok",
    };
  }

  private async checkWorkshopUpdate(
    mod: ModOrPluginMetadata,
    unresolved: (
      mod: ModOrPluginMetadata,
      status: "unknown" | "error",
      error: string
    ) => import("@amp-manager/types").ModUpdateResult
  ): Promise<import("@amp-manager/types").ModUpdateResult> {
    // A `mod.info` ID such as "Brita" is not a Workshop item ID; never send one to Steam.
    const workshopId = this.resolveWorkshopItemId(mod);
    if (!workshopId) {
      return unresolved(
        mod,
        "unknown",
        `No numeric Steam Workshop item ID could be determined for '${mod.id}' (not installed under workshop/content/<app>/<item>/ and no workshop.txt); update status is unknown`
      );
    }

    const body = new URLSearchParams({
      itemcount: "1",
      "publishedfileids[0]": workshopId,
    });
    if (this.steamWebApiKey) {
      body.set("key", this.steamWebApiKey);
    }
    const response = await boundedFetch(this.fetchImpl)(
      "https://api.steampowered.com/ISteamRemoteStorage/GetPublishedFileDetails/v1/",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
        },
        body: body.toString(),
      }
    );
    if (!response.ok) {
      throw new Error(`Steam Workshop API returned HTTP ${response.status}`);
    }

    const details = workshopUpdates(await response.json()).get(workshopId);
    // Steam answers HTTP 200 with `result: 9` (file not found) for unknown or hidden items.
    // Only an explicit `result: 1` is a found item; a record without a result proves nothing.
    if (!details || details.result !== 1) {
      return unresolved(
        mod,
        "unknown",
        `Steam Workshop has no accessible item ${workshopId}${
          details?.result !== undefined ? ` (result ${details.result})` : ""
        }; update status is unknown`
      );
    }
    const timeUpdated = details.time_updated;
    if (timeUpdated === undefined) {
      return unresolved(
        mod,
        "unknown",
        `Steam Workshop returned no update time for item ${workshopId}; update status is unknown`
      );
    }

    // Workshop items carry no version, only the time they were last updated. That is
    // comparable with when the local copy was written, never with a `mod.info` version string.
    const installedAt = this.resolveInstalledAtSeconds(mod);
    if (installedAt === undefined) {
      return {
        ...unresolved(
          mod,
          "unknown",
          `Workshop item ${workshopId} was last updated at ${new Date(
            timeUpdated * 1000
          ).toISOString()}, but the install time of '${mod.id}' could not be read; update status is unknown`
        ),
        latestVersion: String(timeUpdated),
      };
    }

    return {
      modId: mod.id,
      currentVersion: mod.version,
      latestVersion: String(timeUpdated),
      updateAvailable: timeUpdated > installedAt,
      downloadUrl: details.file_url || `https://steamcommunity.com/sharedfiles/filedetails/?id=${workshopId}`,
      status: "ok",
    };
  }

  /**
   * Finds the numeric Steam Workshop item ID a mod was installed from: the mod's own ID when
   * it already is one, the `.../workshop/content/<appid>/<itemid>/...` directory SteamCMD
   * installs into, or the `id=` line of a `workshop.txt` beside or above the mod.
   */
  private resolveWorkshopItemId(mod: ModOrPluginMetadata): string | undefined {
    const ownId = mod.id.trim();
    if (/^\d+$/.test(ownId)) {
      return ownId;
    }
    const fromPath = /\/workshop\/content\/\d+\/(\d+)(?:\/|$)/i.exec(
      mod.filePath.replace(/\\/g, "/")
    );
    if (fromPath) {
      return fromPath[1];
    }

    let dir = path.resolve(mod.filePath);
    try {
      if (!fs.statSync(dir).isDirectory()) {
        dir = path.dirname(dir);
      }
    } catch {
      return undefined;
    }
    for (let depth = 0; depth < 4; depth++) {
      const candidate = path.join(dir, "workshop.txt");
      try {
        const stat = fs.lstatSync(candidate);
        if (stat.isFile() && stat.size <= 64 * 1024) {
          const match = /^[ \t]*id[ \t]*=[ \t]*(\d+)[ \t]*$/im.exec(
            stripBom(fs.readFileSync(candidate, "utf-8"))
          );
          if (match) {
            return match[1];
          }
        }
      } catch {
        // no workshop.txt at this level
      }
      const parent = path.dirname(dir);
      if (parent === path.parse(parent).root) break;
      dir = parent;
    }
    return undefined;
  }

  /**
   * When the local copy of a Workshop mod was written, in Unix seconds: the modification time
   * of its `mod.info` (or of the file itself). A purely numeric `version` is accepted as an
   * already-recorded Workshop timestamp.
   */
  private resolveInstalledAtSeconds(mod: ModOrPluginMetadata): number | undefined {
    for (const candidate of [path.join(mod.filePath, "mod.info"), mod.filePath]) {
      try {
        const stat = fs.statSync(candidate);
        if (stat.isFile()) {
          return Math.floor(stat.mtimeMs / 1000);
        }
      } catch {
        // try the next candidate
      }
    }
    return installedWorkshopTime(mod.version);
  }

  // ==========================================================================
  // PRIVATE PARSERS & HELPERS
  // ==========================================================================

  private walkDirectory(dir: string): string[] {
    const results: string[] = [];
    const entries = fs.readdirSync(dir, { withFileTypes: true });

    for (const entry of entries) {
      if (
        entry.name === "CONFLICTS" ||
        entry.name === ".quarantine" ||
        entry.name === "node_modules"
      ) {
        continue;
      }
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        results.push(...this.walkDirectory(fullPath));
      } else if (entry.isFile()) {
        results.push(fullPath);
      }
    }

    return results;
  }

  public parseZomboidModInfo(
    filePath: string,
    rootModsDir?: string
  ): ZomboidModInfo {
    return this.zomboidMetadata(readSource(filePath).toString("utf8"), filePath, rootModsDir);
  }

  private zomboidMetadata(content: string, filePath: string, rootModsDir?: string): ZomboidModInfo {
    // Build 42 layout: <Mod>/<build>/mod.info (e.g. Foo/42/mod.info) and <Mod>/common/ belong to <Mod>.
    const infoDir = path.dirname(filePath);
    const buildFolder = /^(?:\d{1,3}(?:\.\d+)*|common)$/i.test(path.basename(infoDir)) &&
      (!rootModsDir || path.resolve(infoDir) !== path.resolve(rootModsDir));
    const modDir = buildFolder ? path.dirname(infoDir) : infoDir;
    const fallbackId =
      rootModsDir && path.resolve(modDir) !== path.resolve(rootModsDir)
        ? path.basename(modDir)
        : "unknown-zomboid-mod";

    let id = fallbackId;
    let name = fallbackId;
    // No invented version: unversioned copies must not look comparable to keep_newest.
    let version = "";
    let description: string | undefined;
    let poster: string | undefined;
    const requires: string[] = [];
    const packs: string[] = [];
    const tiledefs: Array<{ name: string; fileNumber: number; raw: string }> =
      [];

    const lines = content.split(/\r?\n/);
    for (const rawLine of lines) {
      const trimmed = rawLine.trim();
      if (!trimmed || trimmed.startsWith("#") || trimmed.startsWith("//")) {
        continue;
      }
      const eqIdx = trimmed.indexOf("=");
      if (eqIdx === -1) {
        continue;
      }

      const key = trimmed.slice(0, eqIdx).trim().toLowerCase();
      const val = trimmed.slice(eqIdx + 1).trim();

      if (key === "id" && val) {
        id = val;
      } else if (key === "name" && val) {
        name = val;
      } else if ((key === "modversion" || key === "version") && val) {
        version = val;
      } else if (key === "description") {
        description = val;
      } else if (key === "poster") {
        poster = val;
      } else if (key === "require" && val) {
        const reqTokens = val
          .split(/[,;]+/)
          .map(t => t.trim().replace(/^\\+/, "").trim())
          .filter((t) => t.length > 0);
        for (const req of reqTokens) {
          if (!requires.includes(req)) {
            requires.push(req);
          }
        }
      } else if (key === "pack" && val) {
        packs.push(val);
      } else if (key === "tiledef" && val) {
        // Format: tiledef=packName 1234 or semicolon-separated tiledefs
        const segments = val
          .split(";")
          .map((s) => s.trim())
          .filter(Boolean);
        for (const seg of segments) {
          const match = /^(?:(.+?)\s+)?(\d+)$/.exec(seg);
          if (!match) continue;
          const fileNumber = Number(match[2]);
          if (Number.isSafeInteger(fileNumber)) {
            tiledefs.push({ name: match[1] ?? "", fileNumber, raw: seg });
          }
        }
      }
    }

    // A bare number names the mod even if its id= field follows tiledef=.
    for (const tile of tiledefs) if (!tile.name) tile.name = id;
    return {
      id,
      name,
      version,
      description,
      poster,
      requires,
      packs,
      tiledefs,
      filePath,
      modDir,
    };
  }

  public parseOxidePlugin(filePath: string): OxidePluginInfo {
    return this.oxideMetadata(readSource(filePath).toString("utf8"), filePath);
  }

  private oxideMetadata(content: string, filePath: string): OxidePluginInfo {
    const fileStem = path.basename(filePath, path.extname(filePath));
    const syntaxIssues: string[] = [];

    const infoMatch =
      /\[\s*Info\s*\(\s*"([^"]+)"\s*,\s*"([^"]*)"\s*,\s*"([^"]+)"(?:\s*,\s*ResourceId\s*=\s*(\d+))?\s*\)\s*\]/.exec(
        content
      );

    const hasValidInfoAttribute = Boolean(infoMatch);
    if (!hasValidInfoAttribute) {
      syntaxIssues.push(
        'Missing or malformed [Info("Title", "Author", "Version")] attribute header'
      );
    }

    const descMatch = /\[\s*Description\s*\(\s*"([^"]*)"\s*\)\s*\]/.exec(
      content
    );
    const classMatch =
      /\bclass\s+([A-Za-z_][A-Za-z0-9_]*)\s*:\s*(?:RustPlugin|CovalencePlugin|CarbonPlugin|Plugin|CSPlugin)\b/.exec(
        content
      );
    const hasPluginClass = Boolean(classMatch);
    if (!hasPluginClass) {
      syntaxIssues.push(
        "Missing plugin class declaration inheriting from RustPlugin, CovalencePlugin, or CarbonPlugin"
      );
    }

    const hasBalancedBraces = this.checkCSharpBalancedBraces(content);
    if (!hasBalancedBraces) {
      syntaxIssues.push("Unbalanced curly braces '{' and '}' in C# source");
    }

    const requires: string[] = [];
    const reqCommentRx = /^[ \t]*\/\/[ \t]*Requires:[ \t]*([A-Za-z0-9_., \t-]+)/gim;
    let m: RegExpExecArray | null;
    while ((m = reqCommentRx.exec(content)) !== null) {
      const items = m[1]
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      for (const item of items) {
        if (!requires.includes(item)) {
          requires.push(item);
        }
      }
    }

    const title = infoMatch?.[1]?.trim() || fileStem;
    const author = infoMatch?.[2]?.trim() || "Unknown";
    const version = infoMatch?.[3]?.trim() || "0.0.0";
    const resourceId = infoMatch?.[4] ? Number(infoMatch[4]) : undefined;

    // Canonical ID is the C# class name if matched, or normalized Title without spaces
    const canonicalId = classMatch?.[1] ?? title.replace(/\s+/g, "");

    const isCarbon =
      /namespace\s+Carbon\.Plugins/i.test(content) ||
      /:?\s*CarbonPlugin\b/.test(content) ||
      filePath.toLowerCase().includes("carbon");

    return {
      id: canonicalId,
      name: title,
      author,
      version,
      description: descMatch?.[1],
      resourceId,
      loader: isCarbon ? "carbon" : "oxide",
      requires,
      hasValidInfoAttribute,
      hasBalancedBraces,
      hasPluginClass,
      syntaxIssues,
      filePath,
    };
  }

  private parseSourceModPlugin(filePath: string, text: string): {
    id: string;
    name: string;
    version: string;
    author?: string;
    corruptReason?: string;
  } {
    const stem = path.basename(filePath, path.extname(filePath));

    if (!text.length) {
      return {
        id: stem,
        name: stem,
        version: "0.0.0",
        corruptReason: "Plugin file is empty (0 bytes)",
      };
    }

    if (/^\s*CORRUPT(?:_HEADER)?\b/i.test(text)) {
      return {
        id: stem,
        name: stem,
        version: "0.0.0",
        corruptReason: "Corrupt SourceMod plugin binary header",
      };
    }

    const nameMatch = /name\s*=\s*"([^"]+)"/i.exec(text);
    const authorMatch = /author\s*=\s*"([^"]+)"/i.exec(text);
    const versionMatch = /version\s*=\s*"([^"]+)"/i.exec(text);

    return {
      id: stem,
      name: nameMatch?.[1] ?? stem,
      version: versionMatch?.[1] ?? "",
      author: authorMatch?.[1],
    };
  }

  private validateSourceServerCfg(
    filePath: string,
    content: string
  ): ConfigValidationReport {
    const issues: ConfigValidationIssue[] = [];
    const parsedData: Record<string, unknown> = Object.create(null);
    const lines = content.split(/\r?\n/);

    for (let i = 0; i < lines.length; i++) {
      const rawLine = lines[i].trim();
      if (!rawLine || rawLine.startsWith("#")) {
        continue;
      }

      // Strip inline // comment outside quotes
      let lineWithoutComment = "";
      let inQuotes = false;
      for (let c = 0; c < rawLine.length; c++) {
        if (inQuotes && rawLine[c] === "\\" && /["\\]/.test(rawLine[c + 1])) {
          lineWithoutComment += rawLine[++c];
          continue;
        }
        if (rawLine[c] === '"') inQuotes = !inQuotes;
        if (
          !inQuotes &&
          rawLine[c] === "/" &&
          rawLine[c + 1] === "/"
        ) {
          break;
        }
        lineWithoutComment += rawLine[c];
      }

      if (inQuotes) {
        issues.push({
          key: "$syntax",
          value: null,
          severity: "Critical",
          message: `Unclosed quote on line ${i + 1} in Source server.cfg.`,
        });
        continue;
      }

      const cleaned = lineWithoutComment.trim();
      if (!cleaned) continue;

      const eqMatch = /^([A-Za-z0-9_.-]+)\s*=\s*(.*)$/.exec(cleaned);
      const spaceMatch = /^([A-Za-z0-9_.-]+)\s+(.*)$/.exec(cleaned);
      const match = eqMatch ?? spaceMatch;
      if (match) {
        const key = match[1];
        let rawVal = match[2].trim();
        if (rawVal.startsWith('"') && rawVal.endsWith('"')) {
          rawVal = rawVal.slice(1, -1);
        }
        const numVal = Number(rawVal);
        parsedData[key] = rawVal.trim() && Number.isFinite(numVal) ? numVal : rawVal;
      }
    }

    if (
      parsedData.sv_lan !== undefined &&
      parsedData.sv_lan !== 0 &&
      parsedData.sv_lan !== 1
    ) {
      issues.push({
        key: "sv_lan",
        value: parsedData.sv_lan,
        severity: "Medium",
        message: "sv_lan in Source server.cfg must be 0 or 1.",
        suggestedValue: 0,
      });
    }

    return {
      filePath,
      format: "ini",
      valid: !hasBlockingConfigIssue(issues),
      parsedData,
      issues,
    };
  }

  private validateDayZServerCfg(filePath: string, content: string): ConfigValidationReport {
    const issues: ConfigValidationIssue[] = [];
    const parsedData: Record<string, unknown> = Object.create(null);
    const syntax = (message: string) => {
      issues.push({ key: "$syntax", value: null, severity: "Critical", message });
    };
    const classes: string[] = [];
    let statement = "";
    let quoted = false;
    let arrays = 0;
    const finish = () => {
      const text = statement.trim();
      statement = "";
      if (!text) return;
      const match = /^([A-Za-z_]\w*(?:\[\])?)\s*=\s*([\s\S]+)$/.exec(text);
      if (!match || /\n\s*[A-Za-z_]\w*(?:\[\])?\s*=/.test(match[2])) {
        syntax(`Malformed serverDZ.cfg statement '${text}' (expected 'key = value;' with a closing ';').`);
        return;
      }
      const raw = match[2].trim();
      parsedData[[...classes, match[1]].join(".")] = /^"[^"]*"$/.test(raw)
        ? raw.slice(1, -1)
        : /^[+-]?\d+(?:\.\d+)?$/.test(raw) ? Number(raw) : raw;
    };

    for (let i = 0; i < content.length; i++) {
      const ch = content[i];
      if (quoted || ch === '"') {
        quoted = quoted ? ch !== '"' : true;
        statement += ch;
        continue;
      }
      if (ch === "/" && (content[i + 1] === "/" || content[i + 1] === "*")) {
        const end = content.indexOf(content[i + 1] === "/" ? "\n" : "*/", i + 2);
        i = end === -1 ? content.length : end + (content[i + 1] === "/" ? 0 : 1);
        continue;
      }
      if (ch === "{") {
        const header = /^class\s+([A-Za-z_]\w*)(?:\s*:\s*[A-Za-z_]\w*)?$/.exec(statement.trim());
        if (header) {
          classes.push(header[1]);
          statement = "";
          continue;
        }
        arrays++;
      } else if (ch === "}" && !arrays) {
        if (statement.trim()) syntax(`Missing ';' after '${statement.trim()}' in serverDZ.cfg.`);
        statement = "";
        if (!classes.pop()) syntax("Unbalanced '}' in serverDZ.cfg.");
        continue;
      } else if (ch === "}") {
        arrays--;
      } else if (ch === ";" && !arrays) {
        finish();
        continue;
      }
      statement += ch;
    }
    if (quoted) syntax("Unclosed quote in serverDZ.cfg.");
    else if (statement.trim()) syntax(`Missing ';' after '${statement.trim()}' in serverDZ.cfg.`);
    if (classes.length) syntax(`Unclosed class block '${classes.join(".")}' in serverDZ.cfg.`);

    const integer = (value: unknown, min: number, max: number) =>
      Number.isInteger(value) && (value as number) >= min && (value as number) <= max;
    for (const [key, value] of Object.entries(parsedData)) {
      const name = key.slice(key.lastIndexOf(".") + 1);
      if (/port$/i.test(name) && !integer(value, 1, 65535)) {
        issues.push({
          key, value, severity: "High", suggestedValue: 27016,
          message: `DayZ ${key} must be a port number between 1 and 65535.`,
        });
      }
      if (/^maxPlayers$/i.test(name) && !integer(value, 1, 255)) {
        issues.push({
          key, value, severity: "Medium", suggestedValue: 60,
          message: "DayZ maxPlayers must be a whole number between 1 and 255.",
        });
      }
    }
    return { filePath, format: "ini", valid: !hasBlockingConfigIssue(issues), parsedData, issues };
  }

  private checkCSharpBalancedBraces(content: string): boolean {
    let depth = 0;
    // '"' or "'" for a regular literal, "@" for a verbatim string (no escapes, "" is a quote).
    let quote = "";
    let inLineComment = false;
    let inBlockComment = false;
    let lineStart = true;
    // `#if CARBON` / `#else` / `#endif` carry one class header per loader: only the braces of
    // the first branch count, and the depth it reached is restored at `#endif`.
    const conditionals: Array<{ start: number; end?: number }> = [];

    for (let i = 0; i < content.length; i++) {
      const ch = content[i];
      const next = content[i + 1];

      if (inLineComment) {
        if (ch === "\n") {
          inLineComment = false;
          lineStart = true;
        }
        continue;
      }
      if (inBlockComment) {
        if (ch === "*" && next === "/") {
          inBlockComment = false;
          i++;
        }
        continue;
      }
      if (quote === "@") {
        if (ch === '"') {
          if (next === '"') i++;
          else quote = "";
        }
        continue;
      }
      if (quote) {
        if (ch === "\\" && next) {
          i++;
          continue;
        }
        if (ch === quote) quote = "";
        continue;
      }

      const atLineStart = lineStart;
      lineStart = ch === "\n" || (lineStart && /\s/.test(ch));
      if (atLineStart && ch === "#") {
        const directive = /^#[ \t]*(if|elif|else|endif)\b/.exec(content.slice(i, i + 12))?.[1];
        const open = conditionals[conditionals.length - 1];
        if (directive === "if") {
          conditionals.push({ start: depth });
        } else if (directive === "endif") {
          conditionals.pop();
          if (open?.end !== undefined) depth = open.end;
        } else if (directive && open) {
          open.end ??= depth;
          depth = open.start;
        }
        // The rest of any directive line (#region, #pragma ...) holds no code.
        inLineComment = true;
        continue;
      }
      if (ch === "@" && (next === '"' || (next === "$" && content[i + 2] === '"'))) {
        quote = "@";
        i += next === '"' ? 1 : 2;
        continue;
      }

      if (ch === "/" && next === "/") {
        inLineComment = true;
        i++;
        continue;
      }
      if (ch === "/" && next === "*") {
        inBlockComment = true;
        i++;
        continue;
      }
      if (ch === '"' || ch === "'") {
        quote = ch;
        continue;
      }
      if (ch === "{") depth++;
      if (ch === "}") {
        depth--;
        if (depth < 0) return false;
      }
    }

    return depth === 0 && !quote && !inBlockComment;
  }

  private isFileMarkedCorrupt(filePath: string): boolean {
    // Only the first bytes are examined, so only they are read (world files run to GiB).
    const buf = readSource(filePath, true);
    const head = buf.toString("utf8");
    return head.includes("CORRUPT_HEADER") || head === "CORRUPT";
  }

  private toUmodSlug(nameOrId: string): string {
    return nameOrId
      .replace(/([a-z0-9])([A-Z])/g, "$1-$2")
      .replace(/[\s_]+/g, "-")
      .replace(/[^a-zA-Z0-9-]/g, "")
      .toLowerCase();
  }
}

export default SourceZomboidAdapter;
