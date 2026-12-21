import * as fs from "node:fs";
import type {
  DiagnosticSeverity,
  ErrorCategory,
  GameFamilyId,
  LogAnalysisReport,
  ParsedLogEntry,
  RootCauseAnalysis,
} from "@amp-manager/types";

export interface LogPatternRule {
  id?: string;
  category: ErrorCategory;
  severity: DiagnosticSeverity;
  pattern: RegExp;
  gameFamilies?: GameFamilyId[];
  description?: string;
  suggestedSolutions?: string[];
  extractAffected?: (match: RegExpExecArray, text: string) => string[];
}

export interface ParseLogsOptions {
  logPath?: string;
  gameFamily?: GameFamilyId;
  includeWarnings?: boolean;
  customRules?: LogPatternRule[];
}

export interface DualLogCorrelation {
  type:
    | "mod_mismatch"
    | "version_mismatch"
    | "connection_drop"
    | "shared_error"
    | "tag_or_recipe_sync"
    | "workshop_mismatch"
    | "authentication_or_timeout";
  severity: DiagnosticSeverity;
  description: string;
  clientEvidence?: string;
  serverEvidence?: string;
  affectedModsOrPlugins: string[];
  suggestedResolution: string;
}

export interface DualLogAnalysisReport {
  gameFamily: GameFamilyId;
  generatedAt: string;
  clientReport: LogAnalysisReport;
  serverReport: LogAnalysisReport;
  correlations: DualLogCorrelation[];
  modMismatches: string[];
  connectionDrops: Array<{
    timestamp?: string;
    clientMessage?: string;
    serverMessage?: string;
    probableCause: string;
  }>;
  sharedCategories: ErrorCategory[];
  summary: string;
  recommendations: string[];
}

export interface FilterLogLineOptions {
  errorsOnly?: boolean;
  includeWarnings?: boolean;
  alertPatterns?: RegExp[];
  gameFamily?: GameFamilyId;
}

export interface FilteredLogLineResult {
  matched: boolean;
  isAlert: boolean;
  entry: ParsedLogEntry | null;
  matchedAlertPatterns: string[];
  category: ErrorCategory;
  severity: DiagnosticSeverity;
  level: "FATAL" | "ERROR" | "WARN" | "INFO" | "DEBUG";
  message: string;
}

interface CategoryCatalogEntry {
  category: ErrorCategory;
  defaultSeverity: DiagnosticSeverity;
  priority: number;
  description: string;
  suggestedSolutions: string[];
  patterns: RegExp[];
}

const SEVERITY_RANK: Record<DiagnosticSeverity, number> = {
  Critical: 5,
  High: 4,
  Medium: 3,
  Low: 2,
  Info: 1,
};

const SEVERITY_PRIORITY: Record<DiagnosticSeverity, number> = {
  Critical: 1,
  High: 2,
  Medium: 3,
  Low: 4,
  Info: 5,
};

export const BUILTIN_CATEGORY_CATALOG: CategoryCatalogEntry[] = [
  {
    category: "OutOfMemory",
    defaultSeverity: "Critical",
    priority: 1,
    description:
      "Server process exhausted available heap, buffer, or system memory (OutOfMemory).",
    suggestedSolutions: [
      "Increase server memory allocation (e.g., JVM -Xmx flag in AMP settings or system RAM allocation).",
      "Reduce view-distance, simulation-distance, or active entity/chunk limits in server configuration.",
      "Inspect recently added mods or plugins for memory leaks and heap retention.",
    ],
    patterns: [
      /OutOfMemoryError/i,
      /Java\s+heap\s+space/i,
      /GC\s+overhead\s+limit\s+exceeded/i,
      /Failed\s+to\s+allocate\s+memory/i,
      /Ran\s+out\s+of\s+memory\s+allocating/i,
      /Cannot\s+allocate\s+memory/i,
      /Out\s+of\s+video\s+memory/i,
    ],
  },
  {
    category: "PortBinding",
    defaultSeverity: "Critical",
    priority: 1,
    description:
      "Server failed to bind to its configured network port because the address/port is already in use.",
    suggestedSolutions: [
      "Check for orphaned or zombie server processes still holding the game, query, or RCON port.",
      "Verify no other AMP instance is assigned to the same port number.",
      "Reconfigure the conflicting port in the AMP instance configuration.",
    ],
    patterns: [
      /FAILED\s+TO\s+BIND\s+TO\s+PORT/i,
      /Address\s+already\s+in\s+use/i,
      /EADDRINUSE/i,
      /WSAEADDRINUSE/i,
      /Could\s+not\s+bind\s+to\s+(?:port|address)/i,
      /Port\s+\d+\s+is\s+already\s+in\s+use/i,
    ],
  },
  {
    category: "SaveCorruption",
    defaultSeverity: "Critical",
    priority: 1,
    description:
      "World save, region chunk, or Level.sav header corruption detected.",
    suggestedSolutions: [
      "Stop the server immediately to avoid overwriting clean backup snapshots.",
      "Validate the world directory and restore from the most recent intact SaveBackupManifest.",
      "If only a specific region or chunk file is corrupt, restore or regenerate that region file.",
    ],
    patterns: [
      /Corrupt\s+(?:region|chunk|save|world)/i,
      /Failed\s+to\s+read\s+Level\.sav/i,
      /World\s+header\s+invalid/i,
      /Chunk\s+\[?-?\d+,\s*-?\d+\]?\s+is\s+corrupt/i,
      /level\.dat.*(?:corrupt|invalid|failed)/i,
      /Save\s+file\s+is\s+corrupted/i,
      /Invalid\s+save\s+header/i,
      /Failed\s+to\s+load\s+world\s+save/i,
    ],
  },
  {
    category: "NativeCrash",
    defaultSeverity: "Critical",
    priority: 1,
    description:
      "Native engine crash (Access Violation, Segmentation Fault, or Fatal Engine Error).",
    suggestedSolutions: [
      "Inspect the native crash dump or call stack for failing native plugins, UE pak files, or engine hooks.",
      "Verify and repair game server files via SteamCMD validation.",
      "Ensure host runtime libraries (Visual C++ Redistributable, glibc, Vulkan/OpenGL drivers) are up to date.",
    ],
    patterns: [
      /EXCEPTION_ACCESS_VIOLATION/i,
      /Fatal\s+error!/i,
      /LowLevelFatalError/i,
      /Segmentation\s+fault/i,
      /\bSIGSEGV\b/i,
      /\bSIGABRT\b/i,
      /Unhandled\s+Exception:\s*EXCEPTION_/i,
      /A\s+fatal\s+error\s+has\s+been\s+detected\s+by\s+the\s+Java\s+Runtime\s+Environment/i,
    ],
  },
  {
    category: "Mixin",
    defaultSeverity: "Critical",
    priority: 1,
    description:
      "Bytecode Mixin injection or transformation failure between mods.",
    suggestedSolutions: [
      "Update the conflicting mod(s) to versions matching the server's exact Minecraft and loader version.",
      "Check the mixin configuration JSON mentioned in the error to identify the incompatible mod.",
      "Quarantine or remove one of the mods targeting the same bytecode method.",
    ],
    patterns: [
      /Mixin\s+failed\s+to\s+apply/i,
      /MixinApplyError/i,
      /MixinTransformerError/i,
      /MixinPrepareError/i,
      /InjectionError/i,
      /InvalidInjectionException/i,
      /Target\s+method\s+not\s+found/i,
      /org\.spongepowered\.asm\.mixin\..*(?:Error|Exception|failure)/i,
      /CRITICAL\s+Injection\s+failure/i,
    ],
  },
  {
    category: "Dependency",
    defaultSeverity: "Critical",
    priority: 1,
    description:
      "Missing mandatory mod/plugin dependency or incompatible dependency version range.",
    suggestedSolutions: [
      "Install the missing mandatory dependency mod, library, or plugin on the server.",
      "Verify that installed dependency versions satisfy the required version range.",
      "Run conflict detection on the mods/plugins folder to list all unsatisfied dependencies.",
    ],
    patterns: [
      /Missing\s+mandatory\s+dependencies/i,
      /Missing\s+(?:required\s+)?dependenc(?:y|ies)/i,
      /requires\s+(?:mod|plugin|version)\s+[\w.:-]+/i,
      /Mod\s+[\w.-]+\s+requires\s+[\w.-]+/i,
      /MissingModException/i,
      /ModResolutionException/i,
      /Unsatisfied\s+dependency/i,
      /Could\s+not\s+find\s+(?:required\s+)?dependency/i,
      /Missing\s+plugin\s+dependency/i,
    ],
  },
  {
    category: "HarmonyPatch",
    defaultSeverity: "High",
    priority: 2,
    description:
      "Harmony runtime method patching failure in BepInEx / Unity plugin.",
    suggestedSolutions: [
      "Update the BepInEx plugin whose Harmony patch failed to a version compatible with the current game build.",
      "Check for multiple BepInEx plugins patching the same game method with incompatible prefixes/transpilers.",
      "Temporarily quarantine the failing plugin DLL in BepInEx/plugins.",
    ],
    patterns: [
      /HarmonyException/i,
      /Patching\s+failed\s+in\s+BepInEx/i,
      /HarmonyLib.*(?:Exception|Error|failed)/i,
      /Failed\s+to\s+patch\s+method/i,
      /Harmony\s+patch\s+(?:error|failed)/i,
    ],
  },
  {
    category: "PluginCompile",
    defaultSeverity: "High",
    priority: 2,
    description:
      "C# plugin compilation failure in Oxide / uMod / Carbon server runtime.",
    suggestedSolutions: [
      "Update the failing .cs plugin to match the latest game server API and hook signatures.",
      "Inspect the C# compiler error code (e.g., CS0246) and line number for missing namespaces or types.",
      "Ensure any required companion plugins or Oxide/Carbon extensions are installed.",
    ],
    patterns: [
      /\berror\s+CS\d{4}\b/i,
      /(?:Oxide|Carbon).*plugin\s+compilation\s+failed/i,
      /Oxide\/Carbon\s+plugin\s+compilation\s+failed/i,
      /Error\s+while\s+compiling:/i,
      /Failed\s+to\s+compile\s+plugin/i,
    ],
  },
  {
    category: "ClassLoading",
    defaultSeverity: "High",
    priority: 2,
    description:
      "Runtime class, method, or .NET type loading failure (often caused by client-only mods on server or API mismatch).",
    suggestedSolutions: [
      "Remove client-only mods (e.g., mods referencing net.minecraft.client or GUI/rendering classes) from the server.",
      "Ensure all installed mods and plugins are built for the exact server version and modloader.",
      "Verify that no library JARs or assembly DLLs are missing or truncated.",
    ],
    patterns: [
      /ClassNotFoundException/i,
      /NoClassDefFoundError/i,
      /TypeLoadException/i,
      /ReflectionTypeLoadException/i,
      /NoSuchMethodError/i,
      /NoSuchFieldError/i,
      /IncompatibleClassChangeError/i,
      /Could\s+not\s+load\s+file\s+or\s+assembly/i,
    ],
  },
  {
    category: "SteamCMD",
    defaultSeverity: "High",
    priority: 2,
    description:
      "SteamCMD application download, update, or installation failure.",
    suggestedSolutions: [
      "Check available disk space on the server volume (App state 0x202 indicates insufficient disk space or write error).",
      "Ensure the game server process is stopped before updating (App state 0x6 indicates locked files).",
      "Clear the steamapps/downloading cache directory and retry the SteamCMD update.",
    ],
    patterns: [
      /Error!\s*App\s+(?:'?\d+'?\s+)?state\s+is\s+0x[0-9a-fA-F]+/i,
      /App\s+state\s+is\s+0x(?:202|6|206|402|602)/i,
      /Failed\s+to\s+install\s+app/i,
      /SteamCMD.*(?:error|failed\s+to\s+update)/i,
    ],
  },
  {
    category: "WorkshopSync",
    defaultSeverity: "High",
    priority: 2,
    description:
      "Steam Workshop item download failure or version mismatch between client and server.",
    suggestedSolutions: [
      "Restart the AMP server instance to force Steam Workshop synchronization.",
      "Delete the cached appworkshop_*.acf file if Workshop items fail to update to the latest revision.",
      "Ask players to verify game files or resubscribe to updated Workshop mods.",
    ],
    patterns: [
      /Workshop\s+item\s+download\s+failed/i,
      /Version\s+mismatch\s+with\s+Workshop/i,
      /Workshop\s+mod\s+\d+\s+(?:failed|mismatch|out\s+of\s+date)/i,
      /DownloadItem\s+failed.*Workshop/i,
      /Client\s+workshop\s+item\s+version\s+does\s+not\s+match/i,
    ],
  },
  {
    category: "Config",
    defaultSeverity: "High",
    priority: 2,
    description:
      "Malformed or invalid server/mod configuration file (INI, TOML, JSON, YAML, or Properties).",
    suggestedSolutions: [
      "Validate and repair syntax errors in the affected configuration file.",
      "Restore the configuration file from a backup or delete it so default values are regenerated.",
      "Use the config validation tool to verify key/value types and ranges.",
    ],
    patterns: [
      /Configuration\s+file\s+(?:[\w./\\-]+\s+)?is\s+not\s+correct/i,
      /Failed\s+to\s+parse\s+(?:INI|TOML|JSON|YAML|XML|config)/i,
      /NightConfig.*ParsingException/i,
      /JsonSyntaxException.*config/i,
      /Invalid\s+configuration\s+file/i,
      /Syntax\s+error\s+in\s+config/i,
    ],
  },
  {
    category: "Network",
    defaultSeverity: "Medium",
    priority: 3,
    description:
      "Network socket error, NetDriver timeout, or connection failure.",
    suggestedSolutions: [
      "Check firewall rules and UDP/TCP port forwarding for the server.",
      "Check server tick rate (TPS/FPS) to ensure heavy lag is not triggering NetDriver or ReadTimeout disconnects.",
      "Verify network interface binding IP in the AMP instance settings.",
    ],
    patterns: [
      /Connection\s+refused/i,
      /NetDriver\s+timeout/i,
      /UNetConnection.*timeout/i,
      /BindException/i,
      /Connection\s+reset\s+by\s+peer/i,
      /ReadTimeoutException/i,
      /Timed\s+out\s+waiting\s+for\s+client/i,
      /SteamSockets.*timeout/i,
    ],
  },
  {
    category: "Recipe",
    defaultSeverity: "Medium",
    priority: 3,
    description:
      "Data pack or mod recipe parsing failure due to unknown item ID or invalid recipe schema.",
    suggestedSolutions: [
      "Check datapacks or recipe scripts (KubeJS/CraftTweaker) for references to missing or renamed item IDs.",
      "Ensure all mods required by custom recipes are present and loaded.",
    ],
    patterns: [
      /Parsing\s+error\s+loading\s+recipe/i,
      /Unknown\s+item\s+in\s+recipe/i,
      /Failed\s+to\s+parse\s+recipe/i,
      /Invalid\s+recipe\s+[\w:./-]+/i,
    ],
  },
  {
    category: "Tag",
    defaultSeverity: "Medium",
    priority: 3,
    description:
      "Registry tag failed to load due to missing item, block, or fluid references.",
    suggestedSolutions: [
      "Remove invalid or missing registry references from datapack tag JSON files.",
      "Verify that mods providing tagged entries are installed on both server and client.",
    ],
    patterns: [
      /Couldn't\s+load\s+tag/i,
      /Failed\s+to\s+load\s+tag/i,
      /missing\s+references\s+in\s+tag/i,
      /Tag\s+#?[\w:./-]+\s+can't\s+be\s+loaded/i,
      /Missing\s+(?:required\s+)?tag\s+references?/i,
      /(?:tag|TagLoader).*missing\s+references/i,
    ],
  },
];

const IGNORED_MOD_NAMES = new Set([
  "main",
  "server",
  "server thread",
  "thread",
  "bepinex",
  "unity",
  "unity log",
  "lognet",
  "logwindows",
  "logtemp",
  "logmemory",
  "loginit",
  "general",
  "oxide",
  "carbon",
  "minecraft",
  "minecraftserver",
  "dedicated server",
  "fml",
  "forge",
  "neoforge",
  "fabric",
  "java",
  "system",
  "unknown",
  "error",
  "warn",
  "warning",
  "info",
  "fatal",
]);

const SOURCE_LINE = /^L\s+(\d{2}\/\d{2}\/\d{4}\s+-\s+\d{2}:\d{2}:\d{2}):\s*(?:\[([^\]]+)\]\s*)?(.*)$/i;
function isSourceGameEvent(line: string): boolean {
  const source = SOURCE_LINE.exec(line.trim());
  return source !== null && /^(?:"|Team\s+"|World\s+triggered\b)/i.test(source[3]);
}

// Keep caller-owned RegExp cursors independent for every line and extraction pass.
function matchPattern(pattern: RegExp, line: string): RegExpExecArray | null {
  return (pattern.global || pattern.sticky ? new RegExp(pattern) : pattern).exec(line);
}

function applicableRules(rules: LogPatternRule[], family: GameFamilyId): LogPatternRule[] {
  return rules.filter(rule => !rule.gameFamilies?.length || rule.gameFamilies.includes(family));
}

interface RawParsedLine {
  timestamp: string;
  thread?: string;
  level: "FATAL" | "ERROR" | "WARN" | "INFO" | "DEBUG";
  source: string;
  message: string;
}

export class UniversalLogAnalyzer {
  private customRules: LogPatternRule[] = [];

  constructor(customRules?: LogPatternRule[]) {
    if (customRules && customRules.length > 0) {
      this.customRules.push(...customRules);
    }
  }

  /**
   * Registers a custom pattern rule for specialized game adapter diagnostics.
   */
  public registerRule(rule: LogPatternRule): void {
    this.customRules.push(rule);
  }

  /**
   * Registers multiple custom pattern rules.
   */
  public registerRules(rules: LogPatternRule[]): void {
    this.customRules.push(...rules);
  }

  /**
   * Returns all registered custom rules.
   */
  public getCustomRules(): LogPatternRule[] {
    return [...this.customRules];
  }

  /**
   * Clears all registered custom rules.
   */
  public clearCustomRules(): void {
    this.customRules = [];
  }

  /**
   * Auto-detects the AMP game family from raw log content.
   */
  public detectGameFamily(logContent: string): GameFamilyId {
    if (
      /\[(Error|Warning|Info|Fatal|Message|Debug)\s*:\s*[^\]]*BepInEx/i.test(logContent) ||
      /HarmonyException|Patching\s+failed\s+in\s+BepInEx|BepInEx\s+\d+\.\d+|LogValheim/i.test(logContent)
    ) {
      return "bepinex";
    }

    if (
      /\[\d{4}\.\d{2}\.\d{2}-\d{2}\.\d{2}\.\d{2}:\d{3}\]\[\s*\d+\]Log[A-Za-z0-9_]+:/i.test(
        logContent
      ) ||
      /LowLevelFatalError|Level\.sav|UNetDriver|LogPal|LogShooterGame/i.test(
        logContent
      )
    ) {
      return "steam-ue";
    }

    if (
      /\[(?:Oxide|Carbon)\]/i.test(logContent) ||
      /\berror\s+CS\d{4}\b/i.test(logContent) ||
      /^(?:ERROR|LOG|WARN)\s*:\s*General\s*,\s*\d+>/m.test(logContent) ||
      /^L\s+\d{2}\/\d{2}\/\d{4}\s+-\s+\d{2}:\d{2}:\d{2}:/m.test(logContent)
    ) {
      return "source-zomboid";
    }

    if (
      /\[\d{2}:\d{2}:\d{2}(?:\.\d+)?\]\s+\[[^\]/]+\/(?:FATAL|ERROR|WARN|INFO|DEBUG)\]/i.test(
        logContent
      ) ||
      /net\.minecraft\.|org\.spongepowered\.asm\.mixin|MixinApplyError|MinecraftServer/i.test(
        logContent
      )
    ) {
      return "minecraft";
    }

    return "generic-amp";
  }

  /**
   * Reads a log file from disk and analyzes it.
   */
  public analyzeFile(
    filePath: string,
    options?: Omit<ParseLogsOptions, "logPath">
  ): LogAnalysisReport {
    const content = fs.existsSync(filePath)
      ? fs.readFileSync(filePath, "utf-8")
      : "";
    return this.parseLogs(content, { ...options, logPath: filePath });
  }

  /**
   * Parses raw log content and produces a structured LogAnalysisReport with root cause analysis.
   */
  public parseLogs(
    logContent: string,
    optionsOrLogPath?: ParseLogsOptions | string,
    includeWarningsPositional?: boolean
  ): LogAnalysisReport {
    const options: ParseLogsOptions =
      typeof optionsOrLogPath === "string"
        ? {
            logPath: optionsOrLogPath,
            includeWarnings: includeWarningsPositional,
          }
        : optionsOrLogPath ?? {};

    const logPath = options.logPath ?? "memory://log";
    const gameFamily = options.gameFamily ?? this.detectGameFamily(logContent);
    const includeWarnings = options.includeWarnings ?? true;
    const activeCustomRules = applicableRules([
      ...this.customRules,
      ...(options.customRules ?? []),
    ], gameFamily);

    if (!logContent || logContent.trim().length === 0) {
      return {
        logPath,
        gameFamily,
        generatedAt: new Date().toISOString(),
        totalLines: 0,
        entries: [],
        rootCauses: [],
        summary: {
          totalErrors: 0,
          totalWarnings: 0,
          criticalIssues: 0,
          highPriorityIssues: 0,
          mediumPriorityIssues: 0,
          requiresImmediateAction: false,
        },
      };
    }

    const lines = logContent.split(/\r?\n/);
    const allParsedEntries: ParsedLogEntry[] = [];
    let currentEntry: ParsedLogEntry | null = null;

    for (let idx = 0; idx < lines.length; idx++) {
      const rawLine = lines[idx];
      const trimmed = rawLine.trim();
      if (!trimmed) continue;
      // A player's name or chat message can contain any diagnostic keyword.
      if (isSourceGameEvent(trimmed)) {
        currentEntry = null;
        continue;
      }

      // Check if this is a stack trace / continuation line for the current entry
      if (currentEntry && this.isStackTraceLine(rawLine)) {
        currentEntry.stackTrace = currentEntry.stackTrace
          ? `${currentEntry.stackTrace}\n${rawLine.trimEnd()}`
          : rawLine.trimEnd();

        // Re-evaluate classification using message + stackTrace in case the root cause is revealed in Caused by / stack trace
        const combinedText = `${currentEntry.message}\n${currentEntry.stackTrace}`;
        const classification = this.classifyText(
          combinedText,
          currentEntry.level,
          activeCustomRules
        );
        if (
          classification.category !== "Unknown" &&
          (currentEntry.category === "Unknown" ||
            SEVERITY_RANK[classification.severity] > SEVERITY_RANK[currentEntry.severity])
        ) {
          currentEntry.category = classification.category;
          currentEntry.severity = classification.severity;
        }
        continue;
      }

      const parsedLine = this.parseSingleLogLine(
        rawLine,
        gameFamily,
        activeCustomRules
      );
      if (!parsedLine) {
        currentEntry = null;
        continue;
      }

      const classification = this.classifyText(
        parsedLine.message,
        parsedLine.level,
        activeCustomRules
      );

      // Promote INFO lines that match a known error category to ERROR/WARN
      let effectiveLevel = parsedLine.level;
      if (
        (effectiveLevel === "INFO" || effectiveLevel === "DEBUG") &&
        classification.category !== "Unknown"
      ) {
        effectiveLevel =
          classification.severity === "Critical" ? "FATAL" : "ERROR";
      }

      // Only track FATAL, ERROR, WARN (or promoted lines)
      if (
        effectiveLevel !== "FATAL" &&
        effectiveLevel !== "ERROR" &&
        effectiveLevel !== "WARN"
      ) {
        currentEntry = null;
        continue;
      }

      const entry: ParsedLogEntry = {
        timestamp: parsedLine.timestamp,
        thread: parsedLine.thread,
        level: effectiveLevel,
        source: parsedLine.source,
        message: parsedLine.message,
        category: classification.category,
        severity: classification.severity,
        lineNumber: idx + 1,
      };

      allParsedEntries.push(entry);
      currentEntry = entry;
    }

    const totalErrors = allParsedEntries.filter(
      (e) => e.level === "ERROR" || e.level === "FATAL"
    ).length;
    const totalWarnings = allParsedEntries.filter(
      (e) => e.level === "WARN"
    ).length;

    const filteredEntries = includeWarnings
      ? allParsedEntries
      : allParsedEntries.filter((e) => e.level !== "WARN");

    const rootCauses = this.buildRootCauses(
      allParsedEntries,
      gameFamily,
      activeCustomRules
    );

    const criticalIssues = allParsedEntries.filter(
      (e) => e.severity === "Critical"
    ).length;
    const highPriorityIssues = allParsedEntries.filter(
      (e) => e.severity === "High"
    ).length;
    const mediumPriorityIssues = allParsedEntries.filter(
      (e) => e.severity === "Medium"
    ).length;

    return {
      logPath,
      gameFamily,
      generatedAt: new Date().toISOString(),
      totalLines: lines.length,
      entries: filteredEntries,
      rootCauses,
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
   * Correlates client and server logs to pinpoint mod mismatches, version discrepancies,
   * tag/recipe sync errors, and connection drops.
   */
  public analyzeDualLogs(
    clientLogContent: string,
    serverLogContent: string,
    options?: {
      gameFamily?: GameFamilyId;
      clientLogPath?: string;
      serverLogPath?: string;
      includeWarnings?: boolean;
    }
  ): DualLogAnalysisReport {
    const gameFamily =
      options?.gameFamily ??
      (this.detectGameFamily(serverLogContent) !== "generic-amp"
        ? this.detectGameFamily(serverLogContent)
        : this.detectGameFamily(clientLogContent));

    const includeWarnings = options?.includeWarnings ?? true;
    const clientReport = this.parseLogs(clientLogContent, {
      logPath: options?.clientLogPath ?? "memory://client.log",
      gameFamily,
      includeWarnings,
    });

    const serverReport = this.parseLogs(serverLogContent, {
      logPath: options?.serverLogPath ?? "memory://server.log",
      gameFamily,
      includeWarnings,
    });

    const correlations: DualLogCorrelation[] = [];
    const modMismatches = new Set<string>();
    const connectionDrops: DualLogAnalysisReport["connectionDrops"] = [];

    // 1. Check explicit mod / channel / registry / workshop mismatch lines in client & server raw text
    const diagnosticLines = (log: string) => log.split(/\r?\n/).filter(line => !isSourceGameEvent(line));
    const clientLines = diagnosticLines(clientLogContent);
    const serverLines = diagnosticLines(serverLogContent);
    const combinedRaw = [...clientLines, ...serverLines].join("\n");
    const mismatchRegexes = [
      /Mod\s+\[?([A-Za-z0-9_.-]+)\]?\s+(?:is\s+missing|version\s+mismatch|requires\s+version|not\s+found\s+on\s+(?:client|server))/gi,
      /Server\s+has\s+additional\s+mods?:\s*([^\r\n]+)/gi,
      /Client\s+is\s+missing\s+mods?:\s*([^\r\n]+)/gi,
      /Channels\s+\[([^\]]+)\]\s+rejected/gi,
      // Only a namespaced registry id on the same line identifies a mod (its namespace);
      // the common "…registry data from server, closing connection" form names none.
      /Failed\s+to\s+synchronize\s+registry\s+data[^\r\n]*?\b(?:for|of|in)\s+\[?([a-z0-9_.-]+):[a-z0-9_./-]+/gi,
      /Workshop\s+(?:item|mod)\s+(\d+).*?(?:mismatch|failed|out\s+of\s+date)/gi,
      /Incompatible\s+(?:mod|version|protocol)\s+([A-Za-z0-9_.-]+)/gi,
    ];

    for (const rx of mismatchRegexes) {
      let match: RegExpExecArray | null;
      while ((match = rx.exec(combinedRaw)) !== null) {
        const items = match[1]
          .split(/[,;\s]+/)
          .map((s) => s.replace(/['"[\]]/g, "").trim())
          .filter((s) => s.length > 1 && !IGNORED_MOD_NAMES.has(s.toLowerCase()));
        for (const item of items) {
          modMismatches.add(item);
        }
      }
    }

    // 2. Shared ErrorCategories between client and server
    const clientCategories = new Set(
      clientReport.rootCauses.map((rc) => rc.category)
    );
    const serverCategories = new Set(
      serverReport.rootCauses.map((rc) => rc.category)
    );
    const sharedCategories = [...clientCategories].filter((cat) =>
      serverCategories.has(cat)
    );

    for (const cat of sharedCategories) {
      const clientRc = clientReport.rootCauses.find((r) => r.category === cat)!;
      const serverRc = serverReport.rootCauses.find((r) => r.category === cat)!;
      const combinedAffected = Array.from(
        new Set([
          ...clientRc.affectedModsOrPlugins,
          ...serverRc.affectedModsOrPlugins,
        ])
      );

      let type: DualLogCorrelation["type"] = "shared_error";
      if (cat === "WorkshopSync") {
        type = "workshop_mismatch";
      } else if (cat === "Tag" || cat === "Recipe") {
        type = "tag_or_recipe_sync";
      } else if (cat === "Dependency") {
        type = "mod_mismatch";
      } else if (cat === "Network") {
        type = "connection_drop";
      }

      correlations.push({
        type,
        severity:
          SEVERITY_RANK[clientRc.severity] >= SEVERITY_RANK[serverRc.severity]
            ? clientRc.severity
            : serverRc.severity,
        description: `Both client and server reported ${cat} issues: ${serverRc.description}`,
        clientEvidence: clientRc.sampleMessages[0],
        serverEvidence: serverRc.sampleMessages[0],
        affectedModsOrPlugins: combinedAffected,
        suggestedResolution:
          serverRc.suggestedSolutions[0] ??
          "Synchronize client and server configurations and mod versions.",
      });
    }

    // 3. Detect Tag/Recipe sync issues where server fails tag/recipe and client disconnects/fails
    if (
      (serverCategories.has("Tag") || serverCategories.has("Recipe")) &&
      !sharedCategories.includes("Tag") &&
      !sharedCategories.includes("Recipe")
    ) {
      const serverTagOrRecipe = serverReport.rootCauses.find(
        (r) => r.category === "Tag" || r.category === "Recipe"
      )!;
      const clientNetOrTag = clientReport.entries[0];
      correlations.push({
        type: "tag_or_recipe_sync",
        severity: "High",
        description:
          "Server reported datapack Tag/Recipe errors that can prevent clients from completing registry/datapack synchronization.",
        clientEvidence: clientNetOrTag?.message,
        serverEvidence: serverTagOrRecipe.sampleMessages[0],
        affectedModsOrPlugins: serverTagOrRecipe.affectedModsOrPlugins,
        suggestedResolution:
          "Fix the broken server datapack tags/recipes or ensure identical mods are installed on client and server.",
      });
    }

    // 4. Detect connection drops / timeouts across client and server
    const clientDropLine = clientLines.find((l) =>
      /Disconnected|Connection\s+lost|Timed\s+out|Connection\s+refused|NetDriver\s+timeout|Connection\s+reset|Failed\s+to\s+connect|rejected|mismatch/i.test(
        l
      )
    );
    const serverDropLine = serverLines.find((l) =>
      /lost\s+connection|disconnected|Timed\s+out|NetDriver\s+timeout|Connection\s+reset|rejected|mismatch|Kicked/i.test(
        l
      )
    );

    if (clientDropLine || serverDropLine) {
      const probableCause =
        modMismatches.size > 0
          ? `Mod or version mismatch (${Array.from(modMismatches).join(", ")})`
          : serverCategories.has("WorkshopSync") ||
              clientCategories.has("WorkshopSync")
            ? "Steam Workshop mod version mismatch between client and server"
            : serverCategories.has("Tag") || serverCategories.has("Recipe")
              ? "Datapack tag or recipe synchronization failure during handshake"
              : "Network timeout, firewall block, or server tick overload";

      connectionDrops.push({
        clientMessage: clientDropLine?.trim(),
        serverMessage: serverDropLine?.trim(),
        probableCause,
      });

      if (!correlations.some((c) => c.type === "connection_drop")) {
        correlations.push({
          type: "connection_drop",
          severity: "High",
          description: `Connection drop correlated between client and server: ${probableCause}`,
          clientEvidence: clientDropLine?.trim(),
          serverEvidence: serverDropLine?.trim(),
          affectedModsOrPlugins: Array.from(modMismatches),
          suggestedResolution:
            "Ensure client and server run matching mod/Workshop versions and verify network/firewall stability.",
        });
      }
    }

    // 5. Explicit mod/version mismatch correlation
    if (modMismatches.size > 0) {
      const mismatchList = Array.from(modMismatches);
      if (
        !correlations.some(
          (c) => c.type === "mod_mismatch" || c.type === "version_mismatch"
        )
      ) {
        correlations.push({
          type: "mod_mismatch",
          severity: "Critical",
          description: `Detected mod/version mismatch between client and server: ${mismatchList.join(", ")}`,
          clientEvidence: clientDropLine?.trim() ?? clientReport.entries[0]?.message,
          serverEvidence: serverDropLine?.trim() ?? serverReport.entries[0]?.message,
          affectedModsOrPlugins: mismatchList,
          suggestedResolution:
            "Synchronize the mod/plugin versions on both client and server so they match.",
        });
      }
    }

    const recommendations = Array.from(
      new Set([
        ...correlations.map((c) => c.suggestedResolution),
        ...serverReport.rootCauses.flatMap((r) => r.suggestedSolutions),
        ...clientReport.rootCauses.flatMap((r) => r.suggestedSolutions),
      ])
    ).slice(0, 8);

    const summary =
      correlations.length > 0
        ? `Found ${correlations.length} correlated issue(s) between client (${clientReport.summary.totalErrors} errors) and server (${serverReport.summary.totalErrors} errors).`
        : `Analyzed client (${clientReport.summary.totalErrors} errors) and server (${serverReport.summary.totalErrors} errors) with no direct cross-log correlations.`;

    return {
      gameFamily,
      generatedAt: new Date().toISOString(),
      clientReport,
      serverReport,
      correlations,
      modMismatches: Array.from(modMismatches),
      connectionDrops,
      sharedCategories,
      summary,
      recommendations,
    };
  }

  /**
   * Real-time single-line log analyzer for streaming logs.
   */
  public filterLogLine(
    line: string,
    options?: FilterLogLineOptions
  ): FilteredLogLineResult {
    const errorsOnly = options?.errorsOnly ?? false;
    const includeWarnings = options?.includeWarnings ?? !errorsOnly;
    const alertPatterns = options?.alertPatterns ?? [];
    const gameFamily = options?.gameFamily ?? this.detectGameFamily(line);

    const matchedAlertPatterns: string[] = [];
    for (const pattern of alertPatterns) {
      if (matchPattern(pattern, line)) {
        matchedAlertPatterns.push(pattern.source);
      }
    }

    const rules = applicableRules(this.customRules, gameFamily);
    const parsedLine = this.parseSingleLogLine(line, gameFamily, rules);

    const fallbackMessage = line.trim();
    const rawLevel = parsedLine?.level ?? "INFO";
    const message = parsedLine?.message ?? fallbackMessage;

    // Explicit alerts may match gameplay events, automatic diagnostics may not.
    const classification = isSourceGameEvent(line)
      ? { severity: "Info" as const, category: "Unknown" as const }
      : this.classifyText(message, rawLevel, rules);

    let effectiveLevel = rawLevel;
    if (
      (effectiveLevel === "INFO" || effectiveLevel === "DEBUG") &&
      classification.category !== "Unknown"
    ) {
      effectiveLevel =
        classification.severity === "Critical" ? "FATAL" : "ERROR";
    }

    const isAlert =
      matchedAlertPatterns.length > 0 ||
      classification.severity === "Critical" ||
      effectiveLevel === "FATAL";

    const matched = isAlert || effectiveLevel === "ERROR" ||
      (effectiveLevel === "WARN" && includeWarnings && !errorsOnly);

    const entry: ParsedLogEntry | null = matched
      ? {
          timestamp: parsedLine?.timestamp ?? new Date().toISOString(),
          thread: parsedLine?.thread,
          level: effectiveLevel,
          source: parsedLine?.source ?? "stream",
          message,
          category: classification.category,
          severity: classification.severity,
        }
      : null;

    return {
      matched,
      isAlert,
      entry,
      matchedAlertPatterns,
      category: classification.category,
      severity: classification.severity,
      level: effectiveLevel,
      message,
    };
  }

  private isStackTraceLine(rawLine: string): boolean {
    if (/^\s+at\s+[\w.$<>[\]/\\-]+/.test(rawLine)) {
      return true;
    }
    if (/^\s*\.\.\.\s+\d+\s+more\b/.test(rawLine)) {
      return true;
    }
    if (/^\s*Caused\s+by:\s+/.test(rawLine)) {
      return true;
    }
    if (/^\s*---\s+End\s+of\s+inner\s+exception/.test(rawLine)) {
      return true;
    }
    if (/^\s*0x[0-9a-fA-F]{4,}\s+/.test(rawLine)) {
      return true;
    }
    if (
      /^\s*(?:[a-zA-Z0-9_$]+\.)+[A-Z][a-zA-Z0-9_$]*(?:Exception|Error|Throwable)\s*:/.test(
        rawLine
      )
    ) {
      return true;
    }
    return false;
  }

  private parseSingleLogLine(
    rawLine: string,
    gameFamily: GameFamilyId,
    customRules: LogPatternRule[]
  ): RawParsedLine | null {
    const trimmed = rawLine.trim();
    if (!trimmed) {
      return null;
    }

    // 1. Minecraft / Log4j format:
    // [12:00:01] [main/ERROR] [source]: message
    // [12:00:01] [Server thread/WARN]: message
    // [14Oct2026 12:00:01.123] [main/FATAL] [net.minecraft.server.MinecraftServer/]: message
    const mcMatch =
      /^\[([^\]]+)\]\s+\[([^\]/]+)\/(FATAL|ERROR|WARN|WARNING|INFO|DEBUG)\](?:\s+\[([^\]]+)\])?:\s*(.*)$/i.exec(
        trimmed
      );
    if (mcMatch) {
      const timestamp = mcMatch[1].trim();
      const thread = mcMatch[2].trim();
      const level = this.normalizeLevel(mcMatch[3]);
      const rawSource = mcMatch[4]
        ? mcMatch[4].replace(/\/+$/, "").trim()
        : thread;
      const message = mcMatch[5].trim();
      return {
        timestamp,
        thread,
        level,
        source: rawSource || thread,
        message,
      };
    }

    // 2. Unreal Engine timestamped format:
    // [2026.10.14-12.00.01:123][  0]LogNet: Error: message
    // [2026.10.14-12.00.01:123][  0]LogWindows: Fatal error: message
    const ueMatch =
      /^\[(\d{4}\.\d{2}\.\d{2}-\d{2}\.\d{2}\.\d{2}:\d{3})\]\[\s*(\d+)\]([A-Za-z0-9_]+):\s*(?:(Fatal\s+error!?|Fatal|Error|Warning|Display|Log|Verbose):?\s*)?(.*)$/i.exec(
        trimmed
      );
    if (ueMatch) {
      const timestamp = ueMatch[1];
      const thread = `frame-${ueMatch[2]}`;
      const source = ueMatch[3];
      const rawLevelStr = ueMatch[4] ?? "INFO";
      const restMessage = ueMatch[5].trim();
      const isFatalText = /Fatal\s+error/i.test(rawLevelStr);
      const level = this.normalizeLevel(rawLevelStr);
      const message = isFatalText
        ? `Fatal error! ${restMessage}`.trim()
        : restMessage;
      return {
        timestamp,
        thread,
        level,
        source,
        message,
      };
    }

    // 2b. Unreal Engine non-timestamped format:
    // LogNet: Error: UNetDriver timeout
    const ueShortMatch =
      /^(Log[A-Za-z0-9_]+):\s*(Fatal\s+error!?|Fatal|Error|Warning|Display|Log):\s*(.*)$/i.exec(
        trimmed
      );
    if (ueShortMatch) {
      const source = ueShortMatch[1];
      const rawLevelStr = ueShortMatch[2];
      const restMessage = ueShortMatch[3].trim();
      const isFatalText = /Fatal\s+error/i.test(rawLevelStr);
      return {
        timestamp: "",
        level: this.normalizeLevel(rawLevelStr),
        source,
        message: isFatalText
          ? `Fatal error! ${restMessage}`.trim()
          : restMessage,
      };
    }

    // 3. BepInEx / Unity format:
    // [Error  :   BepInEx] message
    // [Warning:  HarmonyX] message
    const bepinexMatch =
      /^\[(Fatal|Error|Warning|Warn|Message|Info|Debug)\s*:\s*([^\]]+)\]\s*(.*)$/i.exec(
        trimmed
      );
    if (bepinexMatch) {
      return {
        timestamp: "",
        level: this.normalizeLevel(bepinexMatch[1]),
        source: bepinexMatch[2].trim(),
        message: bepinexMatch[3].trim(),
      };
    }

    // 4. Oxide / Carbon format:
    // (12:00:01) | [Oxide] 12:00 [Error] Error while compiling: GatherManager.cs(12,4): error CS0246
    // [Oxide] 12:00 [Error] message
    const oxideMatch =
      /^(?:\((\d{2}:\d{2}:\d{2})\)\s*\|\s*)?\[(Oxide|Carbon)\]\s*(\d{2}:\d{2}(?::\d{2})?)?\s*\[(Fatal|Error|Warning|Warn|Info|Debug)\]\s*(.*)$/i.exec(
        trimmed
      );
    if (oxideMatch) {
      return {
        timestamp: oxideMatch[1] ?? oxideMatch[3] ?? "",
        level: this.normalizeLevel(oxideMatch[4]),
        source: oxideMatch[2],
        message: oxideMatch[5].trim(),
      };
    }

    // 5. Project Zomboid format:
    // ERROR: General     , 1728900000000> [source] message
    const zomboidMatch =
      /^(FATAL|ERROR|WARN|WARNING|LOG|INFO|DEBUG)\s*:\s*([^,]+),\s*(\d+)>\s*(?:\[([^\]]+)\]\s*)?(.*)$/i.exec(
        trimmed
      );
    if (zomboidMatch) {
      return {
        timestamp: zomboidMatch[3].trim(),
        level: this.normalizeLevel(zomboidMatch[1]),
        source: (zomboidMatch[4] ?? zomboidMatch[2]).trim(),
        message: zomboidMatch[5].trim(),
      };
    }

    // 6. Source Engine format:
    // L 10/14/2026 - 12:00:01: [SM] Error: message
    const sourceMatch = SOURCE_LINE.exec(trimmed);
    if (sourceMatch) {
      const msg = sourceMatch[3].trim();
      const isGameEvent = isSourceGameEvent(trimmed);
      const inferredLevel = isGameEvent
        ? "INFO"
        : /\bfatal\b/i.test(msg)
          ? "FATAL"
          : /\b\w*(?:error|exception)s?\b|\bfail(?:ed|ure|ures)\b/i.test(msg)
            ? "ERROR"
            : /\bwarn(?:ing|ings)?\b/i.test(msg)
              ? "WARN"
              : "INFO";
      return {
        timestamp: sourceMatch[1],
        level: inferredLevel,
        source: sourceMatch[2]?.trim() ?? "Source",
        message: msg,
      };
    }

    // 7. Generic ISO / Timestamped format:
    // 2026-10-14T12:00:01.123Z [ERROR] [source] message
    // [2026-10-14 12:00:01] [ERROR] message
    const genericMatch =
      /^\[?(\d{4}-\d{2}-\d{2}[T\s]\d{2}:\d{2}:\d{2}(?:\.\d+)?Z?|\d{2}:\d{2}:\d{2}(?:\.\d+)?)\]?\s+\[?(FATAL|ERROR|WARN|WARNING|INFO|DEBUG)\]?(?:\s+\[([^\]]+)\])?[:\s-]+(.*)$/i.exec(
        trimmed
      );
    if (genericMatch) {
      return {
        timestamp: genericMatch[1],
        level: this.normalizeLevel(genericMatch[2]),
        source: genericMatch[3]?.trim() ?? "server",
        message: genericMatch[4].trim(),
      };
    }

    // Honor a standalone log level before inferring one from the message.
    if (
      /^(?:Fatal\s+error|Unhandled\s+Exception|Error!|ERROR:|WARNING:|WARN:)/i.test(
        trimmed
      )
    ) {
      const isWarn = /^(?:WARNING:|WARN:)/i.test(trimmed);
      const isFatal = /^Fatal\s+error/i.test(trimmed);
      return {
        timestamp: "",
        level: isFatal ? "FATAL" : isWarn ? "WARN" : "ERROR",
        source: gameFamily,
        message: trimmed,
      };
    }

    const classification = this.classifyText(
      trimmed,
      "ERROR",
      customRules
    );
    if (classification.category !== "Unknown") {
      return {
        timestamp: "",
        level: classification.severity === "Critical" ? "FATAL" : "ERROR",
        source: gameFamily,
        message: trimmed,
      };
    }

    return null;
  }

  private normalizeLevel(
    raw: string
  ): "FATAL" | "ERROR" | "WARN" | "INFO" | "DEBUG" {
    const upper = raw.trim().toUpperCase();
    if (upper.startsWith("FATAL")) {
      return "FATAL";
    }
    if (upper === "ERROR" || upper === "ERR") {
      return "ERROR";
    }
    if (upper === "WARN" || upper === "WARNING") {
      return "WARN";
    }
    if (upper === "DEBUG" || upper === "VERBOSE") {
      return "DEBUG";
    }
    return "INFO";
  }

  private classifyText(
    text: string,
    level: "FATAL" | "ERROR" | "WARN" | "INFO" | "DEBUG",
    customRules: LogPatternRule[]
  ): {
    category: ErrorCategory;
    severity: DiagnosticSeverity;
    matchedRule?: LogPatternRule;
  } {
    // 1. Check custom rules first so adapters can override or extend built-in rules
    for (const rule of customRules) {
      if (matchPattern(rule.pattern, text)) {
        return {
          category: rule.category,
          severity: rule.severity,
          matchedRule: rule,
        };
      }
    }

    // 2. Check built-in catalog covering all 15 ErrorCategory types
    for (const entry of BUILTIN_CATEGORY_CATALOG) {
      for (const pattern of entry.patterns) {
        if (pattern.test(text)) {
          return {
            category: entry.category,
            severity: entry.defaultSeverity,
          };
        }
      }
    }

    // 3. Fallback Unknown category with severity derived from log level
    const fallbackSeverity: DiagnosticSeverity =
      level === "FATAL"
        ? "Critical"
        : level === "ERROR"
          ? "Medium"
          : level === "WARN"
            ? "Low"
            : "Info";

    return {
      category: "Unknown",
      severity: fallbackSeverity,
    };
  }

  private extractAffectedModsOrPlugins(
    entry: ParsedLogEntry,
    customRules: LogPatternRule[]
  ): string[] {
    const found = new Set<string>();
    const combined = entry.stackTrace
      ? `${entry.message}\n${entry.stackTrace}`
      : entry.message;

    // Custom rule extractors
    for (const rule of customRules) {
      if (rule.extractAffected) {
        const match = matchPattern(rule.pattern, combined);
        if (match) {
          for (const item of rule.extractAffected(match, combined)) {
            if (item && !IGNORED_MOD_NAMES.has(item.toLowerCase())) {
              found.add(item);
            }
          }
        }
      }
    }

    // Source field if it's a specific mod/plugin name
    if (
      entry.source &&
      !IGNORED_MOD_NAMES.has(entry.source.toLowerCase()) &&
      !/^frame-\d+$/i.test(entry.source) &&
      !/^Log[A-Z]/.test(entry.source) &&
      !/^modloading-worker/i.test(entry.source) &&
      entry.source.toLowerCase() !== "mixin" &&
      entry.source !== "generic-amp" &&
      entry.source !== "minecraft" &&
      entry.source !== "steam-ue" &&
      entry.source !== "bepinex" &&
      entry.source !== "source-zomboid" &&
      entry.source !== "stream"
    ) {
      found.add(entry.source);
    }

    // Explicit file artifacts: .jar, .dll, .cs, .pak, .mixins.json, mixins.*.json
    const mixinJsonRegex =
      /\b(?:mixins\.([A-Za-z0-9_.-]+)\.json|([A-Za-z0-9_.-]+)\.mixins\.json)\b/gi;
    let match: RegExpExecArray | null;
    while ((match = mixinJsonRegex.exec(combined)) !== null) {
      const modName = match[1] ?? match[2];
      if (modName && !IGNORED_MOD_NAMES.has(modName.toLowerCase())) {
        found.add(modName);
      }
    }

    const fileArtifactRegex =
      /\b([A-Za-z0-9_.-]+)\.(?:jar|dll|cs|pak)\b/gi;
    while ((match = fileArtifactRegex.exec(combined)) !== null) {
      const base = match[1];
      if (base && !IGNORED_MOD_NAMES.has(base.toLowerCase())) {
        found.add(base);
      }
    }

    // Mod / Plugin ID patterns in text
    const modIdPatterns = [
      /\bmod\s+['"]?([A-Za-z0-9_.-]{2,})['"]?\s+(?:requires|failed|is\s+missing|has\s+failed)/gi,
      /\bfrom\s+mod\s+['"]?([A-Za-z0-9_.-]{2,})['"]?/gi,
      /\brequires\s+(?:mod|plugin)\s+['"]?([A-Za-z0-9_.-]{2,})['"]?/gi,
      /\bplugin\s+['"]([A-Za-z0-9_.-]{2,})['"]/gi,
      /\bWorkshop\s+(?:item|mod)\s+(\d{5,})/gi,
      /\b([a-z0-9_]+):[a-z0-9_/.-]+\b/g,
    ];

    for (const rx of modIdPatterns) {
      while ((match = rx.exec(combined)) !== null) {
        const candidate = match[1];
        if (
          candidate &&
          !IGNORED_MOD_NAMES.has(candidate.toLowerCase()) &&
          candidate.toLowerCase() !== "http" &&
          candidate.toLowerCase() !== "https" &&
          candidate.toLowerCase() !== "file" &&
          candidate.toLowerCase() !== "memory"
        ) {
          found.add(candidate);
        }
      }
    }

    return Array.from(found);
  }

  private buildRootCauses(
    entries: ParsedLogEntry[],
    gameFamily: GameFamilyId,
    customRules: LogPatternRule[]
  ): RootCauseAnalysis[] {
    const grouped = new Map<ErrorCategory, ParsedLogEntry[]>();

    for (const entry of entries) {
      // Group all categorized issues and any ERROR/FATAL Unknown entries
      if (
        entry.category === "Unknown" &&
        entry.level !== "ERROR" &&
        entry.level !== "FATAL"
      ) {
        continue;
      }
      const list = grouped.get(entry.category) ?? [];
      list.push(entry);
      grouped.set(entry.category, list);
    }

    const rootCauses: RootCauseAnalysis[] = [];

    for (const [category, catEntries] of grouped.entries()) {
      const catalogItem = BUILTIN_CATEGORY_CATALOG.find(
        (c) => c.category === category
      );

      // Highest severity among entries in this category
      let highestSeverity: DiagnosticSeverity =
        catalogItem?.defaultSeverity ?? "Medium";
      for (const e of catEntries) {
        if (SEVERITY_RANK[e.severity] > SEVERITY_RANK[highestSeverity]) {
          highestSeverity = e.severity;
        }
      }

      const affectedSet = new Set<string>();
      const sampleMessages: string[] = [];
      const customSolutions = new Set<string>();
      let customDescription: string | undefined;

      for (const e of catEntries) {
        for (const mod of this.extractAffectedModsOrPlugins(e, customRules)) {
          affectedSet.add(mod);
        }
        if (
          sampleMessages.length < 5 &&
          !sampleMessages.includes(e.message)
        ) {
          sampleMessages.push(e.message);
        }

        const combined = e.stackTrace
          ? `${e.message}\n${e.stackTrace}`
          : e.message;
        for (const rule of customRules) {
        if (rule.category === category && matchPattern(rule.pattern, combined)) {
            if (rule.description && !customDescription) {
              customDescription = rule.description;
            }
            for (const sol of rule.suggestedSolutions ?? []) {
              customSolutions.add(sol);
            }
          }
        }
      }

      const suggestedSolutions = Array.from(
        new Set([
          ...customSolutions,
          ...(catalogItem?.suggestedSolutions ?? [
            "Inspect the full stack trace in the server console log to isolate the failing component.",
          ]),
        ])
      );

      const description =
        customDescription ??
        catalogItem?.description ??
        `Detected ${catEntries.length} uncategorized error(s) in ${gameFamily} server logs.`;

      const priority =
        catalogItem?.priority ?? SEVERITY_PRIORITY[highestSeverity];

      rootCauses.push({
        category,
        severity: highestSeverity,
        errorCount: catEntries.length,
        affectedModsOrPlugins: Array.from(affectedSet),
        description,
        sampleMessages,
        suggestedSolutions,
        priority,
      });
    }

    rootCauses.sort((a, b) => {
      if (a.priority !== b.priority) {
        return a.priority - b.priority;
      }
      return b.errorCount - a.errorCount;
    });

    return rootCauses;
  }
}
