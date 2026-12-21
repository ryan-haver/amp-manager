import {
  boundedFetch, compareModVersions, ConfigEngine, createDuplicateLookup, installedWorkshopTime, quarantineEntries,
  usableModVersion, withPathOperation, workshopUpdates, type WorkshopUpdate, type QuarantineRequest,
} from "@amp-manager/sync-engine";
import { UniversalLogAnalyzer } from "@amp-manager/diagnostics";
import fs from "node:fs";
import * as path from "node:path";
import * as crypto from "node:crypto";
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
  ModOrPluginMetadata,
} from "@amp-manager/types";
import type {
  UniversalLogAnalyzer as UniversalLogAnalyzerType,
  LogPatternRule,
} from "@amp-manager/diagnostics";
import type { ConfigEngine as ConfigEngineType } from "@amp-manager/sync-engine";

export type { LogPatternRule };

export const STEAM_WORKSHOP_API_URL =
  "https://api.steampowered.com/ISteamRemoteStorage/GetPublishedFileDetails/v1/";

/** Largest mod manifest (`.uplugin`, `manifest.json`, `mod.info`) read into memory. */
export const MAX_MOD_MANIFEST_BYTES = 8 * 1024 * 1024;

export interface SteamPublishedFileDetails {
  publishedfileid: string;
  result?: number;
  title?: string;
  time_created?: number;
  time_updated?: number;
  file_url?: string;
  version?: string;
  tags?: Array<{ tag: string }>;
}

export interface SteamPublishedFileResponse {
  response?: {
    result?: number;
    resultcount?: number;
    publishedfiledetails?: SteamPublishedFileDetails[];
  };
}

/** A JSON object: not null, not an array and not a primitive. */
function isJsonObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** IDs, version labels and dependency ranges may be strings or finite numbers. */
function workshopLabel(value: unknown): string | undefined {
  if (typeof value === "number") return Number.isFinite(value) ? String(value) : undefined;
  if (typeof value !== "string") return undefined;
  const text = value.trim();
  return text.length > 0 ? text : undefined;
}

export interface SteamUEAdapterOptions {
  fetchImpl?: typeof fetch;
  logAnalyzer?: UniversalLogAnalyzerType;
  configEngine?: ConfigEngineType;
}

/**
 * Custom Unreal Engine 4/5 & SteamCMD log pattern rules registered with UniversalLogAnalyzer.
 */
export const STEAM_UE_LOG_RULES: LogPatternRule[] = [
  // 1. UE4/UE5 Fatal error, Access Violation, LowLevelFatalError
  {
    id: "ue-access-violation",
    category: "NativeCrash",
    severity: "Critical",
    gameFamilies: ["steam-ue"],
    pattern:
      /Unhandled\s+Exception:\s*EXCEPTION_ACCESS_VIOLATION|EXCEPTION_ACCESS_VIOLATION|LowLevelFatalError|Fatal\s+error!/i,
    description:
      "Unreal Engine native crash (EXCEPTION_ACCESS_VIOLATION, LowLevelFatalError, or Fatal error!).",
    suggestedSolutions: [
      "Inspect the Unreal Engine crash call stack for failing .pak mods, UE4SS scripts, or native plugins.",
      "Run SteamCMD app_update with validate to repair corrupted server binaries.",
      "Ensure Visual C++ Redistributables and system memory limits are healthy on the host.",
    ],
  },
  // 2. FMemoryWriter save overflow
  {
    id: "ue-fmemorywriter-overflow",
    category: "SaveCorruption",
    severity: "Critical",
    gameFamilies: ["steam-ue"],
    pattern:
      /FMemoryWriter\s+does\s+not\s+support\s+data\s+larger\s+than|FMemoryWriter.*(?:overflow|corrupt|error|archive)|Archive\s+name:.*Level\.sav/i,
    description:
      "Unreal Engine FMemoryWriter save buffer overflow while serializing world save data.",
    suggestedSolutions: [
      "Prune excessive dropped items, inactive guild bases, or entity bloat in the world save.",
      "Restore the most recent intact Level.sav / .ark backup prior to the FMemoryWriter overflow.",
    ],
  },
  // 3. Corrupt Level.sav / WorldSave / .ark save headers
  {
    id: "ue-save-header-corruption",
    category: "SaveCorruption",
    severity: "Critical",
    gameFamilies: ["steam-ue"],
    pattern:
      /(?:Corrupt|Invalid|Truncated|Failed\s+to\s+(?:read|load|parse|deserialize))\s+.*?(?:Level(?:Meta)?\.sav|WorldSave|\.ark\b|GVAS|save\s+header|save\s+file)|(?:Level(?:Meta)?\.sav|WorldSave|\.ark\b).*?(?:is\s+corrupt|corrupted|invalid\s+header|bad\s+version|failed\s+to\s+load|truncated)/i,
    description:
      "Corrupt or truncated Unreal Engine world save header (Level.sav, WorldSave, or .ark map save).",
    suggestedSolutions: [
      "Stop the server immediately so automatic save rotation does not overwrite intact backups.",
      "Validate the save directory with validateSave and restore from the latest clean SaveBackupManifest.",
    ],
  },
  // 4. Pak file signature / mount failures (FPakPlatformFile, Corrupt pak index)
  {
    id: "ue-pak-mount-failure",
    category: "ClassLoading",
    severity: "Critical",
    gameFamilies: ["steam-ue"],
    pattern:
      /FPakPlatformFile|Corrupt\s+pak\s+index|Failed\s+to\s+mount\s+pak|Pak\s+file.*?(?:signature|corrupt|invalid|failed)|LogPakFile:\s*(?:Error|Fatal)/i,
    description:
      "Unreal Engine .pak archive mount failure, corrupt pak index, or pak signature verification error.",
    suggestedSolutions: [
      "Quarantine or re-download the corrupt or incompatible .pak file reported by LogPakFile.",
      "Run detectConflicts on the Content/Paks/~mods directory to isolate 0-byte or duplicate .pak files.",
    ],
    extractAffected: (_match, text) => {
      const results: string[] = [];
      const pakRegex = /([A-Za-z0-9_.-]+)\.pak\b/gi;
      let m: RegExpExecArray | null;
      while ((m = pakRegex.exec(text)) !== null) {
        results.push(m[1]);
      }
      return results;
    },
  },
  // 5. UNetConnection::Tick / NetDriver timeout / EOS authentication failures
  {
    id: "ue-netdriver-eos-failure",
    category: "Network",
    severity: "High",
    gameFamilies: ["steam-ue"],
    pattern:
      /UNetConnection::Tick|UNetDriver::TickFlush|NetDriver\s+timeout|UNetConnection.*timeout|LogEOS[A-Za-z0-9_]*:\s*(?:Error|Warning)|EOS.*?(?:authentication|login|token|connect).*?(?:failed|error|timeout|invalid)|Epic\s+Online\s+Services.*?(?:failed|error|timeout)/i,
    description:
      "Unreal Engine UNetConnection/NetDriver timeout or Epic Online Services (EOS) authentication failure.",
    suggestedSolutions: [
      "Check server tick rate and CPU usage; heavy world save stalls often cause UNetConnection::Tick timeouts.",
      "Verify UDP game and query ports and outbound connectivity to Epic Online Services (EOS) endpoints.",
    ],
  },
  // 6. SteamCMD update errors (0x202 disk full, 0x6 connection error, Workshop download failures)
  {
    id: "steamcmd-disk-full-0x202",
    category: "SteamCMD",
    severity: "Critical",
    gameFamilies: ["steam-ue"],
    pattern:
      /App\s+(?:'?\d+'?\s+)?state\s+is\s+0x202\b|0x202\s+after\s+update\s+job|SteamCMD.*disk\s+full/i,
    description:
      "SteamCMD update failed with state 0x202 (insufficient disk space or filesystem write error).",
    suggestedSolutions: [
      "Free up disk space on the host volume or prune old world backups before retrying the SteamCMD update.",
      "Clear steamapps/downloading cache if partial update files are consuming disk space.",
    ],
  },
  {
    id: "steamcmd-connection-0x6",
    category: "SteamCMD",
    severity: "High",
    gameFamilies: ["steam-ue"],
    pattern:
      /App\s+(?:'?\d+'?\s+)?state\s+is\s+0x(?:6|206|402|602)\b|0x6\s+after\s+update\s+job|SteamCMD.*connection\s+error/i,
    description:
      "SteamCMD update failed with state 0x6 (connection failure or locked game server files).",
    suggestedSolutions: [
      "Ensure the Unreal Engine server process is completely stopped before running SteamCMD updates.",
      "Check network connectivity to Steam content servers and clear steamapps/downloading.",
    ],
  },
  {
    id: "steamcmd-workshop-download-failure",
    category: "WorkshopSync",
    severity: "High",
    gameFamilies: ["steam-ue"],
    pattern:
      /Workshop\s+(?:item|mod)?\s*(?:\d+\s+)?download\s+failed|DownloadItem\s+failed|Failed\s+to\s+download\s+workshop\s+item/i,
    description:
      "SteamCMD Workshop mod download or synchronization failure.",
    suggestedSolutions: [
      "Delete cached appworkshop_*.acf metadata and restart the server to force a fresh Workshop download.",
      "Verify that all configured WorkshopPublishedFileIds still exist and are public on Steam Workshop.",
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
];

const SUPPORTED_GAME_KEYWORDS =
  /\b(?:palworld|palserver|ark|survival\s+ascended|survival\s+evolved|shootergame|satisfactory|factorygame|enshrouded|conan(?:\s+exiles|sandbox)?|soulmask|icarus|unreal(?:\s+engine)?|ue4|ue5|steam-ue)\b/i;

const DIRECT_MODULE_NAMES = new Set([
  "palworld",
  "ark",
  "satisfactory",
  "enshrouded",
  "conanexiles",
  "conan",
  "soulmask",
  "icarus",
  "steam-ue",
]);

/**
 * GameAdapter implementation for SteamCMD & Unreal Engine survival servers hosted in AMP:
 * Palworld, ARK: Survival Ascended / Evolved, Satisfactory, Enshrouded, Conan Exiles, Soulmask, Icarus.
 */
export class SteamUEAdapter implements IGameAdapter {
  public readonly id: GameFamilyId = "steam-ue";
  public readonly displayName =
    "SteamCMD & Unreal Engine Servers (Palworld, ARK, Satisfactory, Enshrouded)";
  public readonly supportedAmpModules: string[] = [
    "GenericModule",
    "Palworld",
    "ARK",
    "Satisfactory",
    "Enshrouded",
  ];

  private readonly fetchImpl: typeof fetch;
  private readonly logAnalyzer: UniversalLogAnalyzerType;
  private readonly configEngine: ConfigEngineType;

  constructor(options?: SteamUEAdapterOptions) {
    this.fetchImpl = options?.fetchImpl ?? globalThis.fetch;
    this.logAnalyzer =
      options?.logAnalyzer ?? new UniversalLogAnalyzer(STEAM_UE_LOG_RULES);
    if (options?.logAnalyzer) {
      this.logAnalyzer.registerRules(STEAM_UE_LOG_RULES);
    }
    this.configEngine = options?.configEngine ?? new ConfigEngine();
  }

  /**
   * Determines whether this adapter handles a given AMP instance or game template.
   */
  public matchesInstance(
    instance: Partial<AmpInstance> & { templateName?: string }
  ): boolean {
    if (instance.module && DIRECT_MODULE_NAMES.has(instance.module.trim().toLowerCase())) {
      return true;
    }

    const candidates = [
      instance.module,
      instance.moduleDisplayName,
      instance.applicationName,
      instance.instanceName,
      instance.friendlyName,
      instance.templateName,
    ].filter((v): v is string => typeof v === "string" && v.trim().length > 0);

    for (const text of candidates) {
      if (SUPPORTED_GAME_KEYWORDS.test(text)) {
        return true;
      }
    }

    return false;
  }

  /**
   * Parses raw Unreal Engine & SteamCMD log content using custom rules registered with UniversalLogAnalyzer.
   */
  public parseLogs(
    logContent: string,
    logPath?: string,
    includeWarnings = true
  ): LogAnalysisReport {
    return this.logAnalyzer.parseLogs(logContent, {
      logPath: logPath ?? "memory://steam-ue.log",
      gameFamily: "steam-ue",
      includeWarnings,
    });
  }

  /**
   * Scans a directory of .pak mods and Workshop mod manifests (mod.info, manifest.json, .uplugin)
   * and returns metadata + conflict analysis.
   */
  public async detectConflicts(modsDir: string): Promise<ConflictReport> {
    const scannedAt = new Date().toISOString();
    if (!fs.existsSync(modsDir)) {
      return {
        directory: modsDir,
        gameFamily: "steam-ue",
        scannedAt,
        totalScanned: 0,
        mods: [],
        conflicts: [],
        hasBlockingIssues: false,
      };
    }

    const allFiles = this.walkDirectory(modsDir);
    const pakFiles = allFiles.filter((f) => f.toLowerCase().endsWith(".pak"));
    const manifestFiles = allFiles.filter((f) => {
      const base = path.basename(f).toLowerCase();
      return (
        base.endsWith(".uplugin") ||
        base === "manifest.json" ||
        base === "mod.info"
      );
    });

    const mods: ModOrPluginMetadata[] = [];
    const conflicts: ModConflict[] = [];
    // Only a one-to-one pairing lets us infer which pak a manifest describes.
    // Giving every shard a common ID would make cleanup remove real data.
    const countByDir = (files: string[]) => {
      const counts = new Map<string, number>();
      for (const file of files) {
        const dir = path.dirname(file);
        counts.set(dir, (counts.get(dir) ?? 0) + 1);
      }
      return counts;
    };
    const pakCounts = countByDir(pakFiles);
    const manifestCounts = countByDir(manifestFiles);
    const companions = new Map<string, ModOrPluginMetadata>();
    const standalone: ModOrPluginMetadata[] = [];
    const damaged = new Set<string>();
    for (const file of manifestFiles) {
      const dir = path.dirname(file);
      const ambiguous = pakCounts.has(dir) && (pakCounts.get(dir) !== 1 || manifestCounts.get(dir) !== 1);
      const metadata = ambiguous ? null : this.parseManifestFile(file);
      if (!metadata) {
        const reason = ambiguous ? "ambiguous pak association" : "invalid, unreadable or oversized manifest";
        conflicts.push({
          id: `not-inspected-${conflicts.length + 1}`, type: "not_inspected", severity: "Low",
          modIds: [], files: [file], recommendedAction: "none",
          description: `Skipped ${path.basename(file)} (${reason}). Mod identity and dependencies are unverified.`,
        });
      } else if (pakCounts.has(dir)) {
        companions.set(dir, metadata);
      } else {
        standalone.push(metadata);
      }
    }

    // Track patch paks (_P.pak) and base paks
    const patchPaks: Array<{ meta: ModOrPluginMetadata; hasExplicitPriorityPrefix: boolean }> = [];

    for (const pakPath of pakFiles) {
      const pakDir = path.dirname(pakPath);
      const { sizeBytes, sha256, isCorrupt } = this.inspectPak(pakPath);
      const fileName = path.basename(pakPath);
      const parsedPak = this.parsePakFileInfo(pakPath);
      const companion = companions.get(pakDir);

      const meta: ModOrPluginMetadata = {
        id: companion?.id ?? parsedPak.id,
        name: companion?.name ?? parsedPak.id,
        version: companion?.version || parsedPak.version,
        fileName, filePath: pakPath, sizeBytes, sha256,
        loader: "ue-pak", environment: "both",
        dependencies: companion?.dependencies ?? [],
        authors: companion?.authors,
      };

      mods.push(meta);

      // 1. Check corrupt or 0-byte .pak files
      if (isCorrupt) {
        damaged.add(pakPath);
        conflicts.push({
          id: `corrupt-pak-${meta.id}-${ conflicts.length + 1 }`,
          type: "corrupt_archive",
          severity: "Critical",
          modIds: [meta.id],
          files: [pakPath],
          description:
            sizeBytes === 0
              ? `Corrupt 0-byte Unreal Engine .pak file detected: ${fileName}`
              : `Corrupt or truncated Unreal Engine .pak header detected: ${fileName} (${sizeBytes} bytes)`,
          recommendedAction: "quarantine",
          targetFileToQuarantine: pakPath,
        });
      }

      if (!isCorrupt && parsedPak.isPatchPak) {
        patchPaks.push({ meta, hasExplicitPriorityPrefix: parsedPak.hasExplicitPriorityPrefix });
      }
    }

    mods.push(...standalone);
    const usable = mods.filter(mod => !damaged.has(mod.filePath));

    // 2. Detect duplicate mod IDs and _P.pak load-order conflicts
    const modsByNormalizedId = new Map<string, ModOrPluginMetadata[]>();
    for (const mod of usable) {
      const key = mod.id.toLowerCase();
      const list = modsByNormalizedId.get(key) ?? [];
      list.push(mod);
      modsByNormalizedId.set(key, list);
    }

    for (const [normId, group] of modsByNormalizedId.entries()) {
      if (group.length < 2) {
        continue;
      }

      const patchEntries = group.filter((m) =>
        /_p\.pak$/i.test(m.fileName)
      );
      const nonPatchEntries = group.filter(
        (m) => !/_p\.pak$/i.test(m.fileName)
      );

      // The base and patch can each have duplicate versions in one installation.
      for (const entries of [nonPatchEntries, patchEntries]) {
        if (entries.length < 2) continue;
        const sorted = [...entries].sort((a, b) => this.compareVersions(a, b));
        const patch = entries === patchEntries;
        const known = sorted.every(mod => mod.version);
        conflicts.push({
          id: `${patch ? "duplicate-patch-id" : "duplicate-id"}-${normId}`,
          type: "duplicate_id", severity: "High",
          modIds: entries.map(m => m.id),
          files: sorted.map(m => m.filePath),
          description: `Duplicate ${patch ? "patch .pak" : "Unreal/Workshop"} mod ID "${entries[0].id}" found across ${entries.length} files (${entries.map(m => m.fileName).join(", ")}).`,
          recommendedAction: known ? "keep_newest" : "none",
          targetFileToQuarantine: known ? sorted[0].filePath : undefined,
        });
      }

      // If a _P.pak patch override coexists with its base .pak without explicit load-order prefixing (or overrides base pak)
      if (patchEntries.length > 0 && nonPatchEntries.length > 0) {
        const allFilesInGroup = [
          ...nonPatchEntries.map((m) => m.filePath),
          ...patchEntries.map((m) => m.filePath),
        ];
        conflicts.push({
          id: `load-order-override-${normId}`,
          type: "load_order",
          severity: "Medium",
          modIds: group.map((m) => m.id),
          files: allFilesInGroup,
          description: `Patch pak override (${patchEntries.map((p) => p.fileName).join(", ")}) overrides base pak (${nonPatchEntries.map((p) => p.fileName).join(", ")}) for mod "${group[0].id}". Verify alphabetical load-order prefix (e.g. z_999_).`,
          recommendedAction: "reorder",
          targetFileToQuarantine: patchEntries[0].filePath,
        });
      }
    }

    // Also check if multiple distinct _P.pak patch files exist without explicit load-order prefixes
    const unprefixedPatchPaks = patchPaks.filter(
      (p) => !p.hasExplicitPriorityPrefix
    );
    if (
      unprefixedPatchPaks.length >= 2 &&
      !conflicts.some((c) => c.type === "load_order")
    ) {
      conflicts.push({
        id: "load-order-unprefixed-patch-paks",
        type: "load_order",
        severity: "Medium",
        modIds: unprefixedPatchPaks.map((p) => p.meta.id),
        files: unprefixedPatchPaks.map((p) => p.meta.filePath),
        description: `Multiple _P.pak patch mods (${unprefixedPatchPaks.map((p) => p.meta.fileName).join(", ")}) lack explicit load-order prefixes (e.g. 001_, 999_, z_).`,
        recommendedAction: "reorder",
        targetFileToQuarantine: unprefixedPatchPaks[0].meta.filePath,
      });
    }

    // 3. Detect missing required base mods / dependencies
    const installedIds = new Set<string>();
    for (const mod of usable) {
      installedIds.add(mod.id.toLowerCase());
      installedIds.add(mod.name.toLowerCase());
    }

    for (const mod of usable) {
      for (const dep of mod.dependencies) {
        if (!dep.mandatory) {
          continue;
        }
        const depKey = dep.modId.toLowerCase();
        if (!installedIds.has(depKey)) {
          conflicts.push({
            id: `missing-dep-${mod.id}-${dep.modId}`,
            type: "missing_dependency",
            severity: "Critical",
            modIds: [mod.id, dep.modId],
            files: [mod.filePath],
            description: `Mod "${mod.name}" (${mod.fileName}) requires missing base mod "${dep.modId}"${dep.versionRange ? ` (${dep.versionRange})` : ""}.`,
            recommendedAction: "install_dependency",
            targetFileToQuarantine: mod.filePath,
            missingDependencyId: dep.modId,
          });
        }
      }
    }

    const hasBlockingIssues = conflicts.some(
      (c) => c.severity === "Critical" || c.severity === "High"
    );

    return {
      directory: modsDir,
      gameFamily: "steam-ue",
      scannedAt,
      totalScanned: mods.length,
      mods,
      conflicts,
      hasBlockingIssues,
    };
  }

  /**
   * Quarantines duplicate/corrupt .pak or Workshop mod files into quarantineDir (CONFLICTS/<sessionId>),
   * supporting dryRun.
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
    const sessionId = `steam-ue-${Date.now()}-${crypto.randomBytes(4).toString("hex")}`;

    // Policy decides what to quarantine; the shared helper decides where it goes and moves it.
    const plan: QuarantineRequest[] = [];
    const remainingConflicts: ModConflict[] = [];
    const planned = new Set<string>();
    let resolvedConflicts = 0;

    const duplicateCopies = createDuplicateLookup(report.mods);
    for (const conflict of report.conflicts) {
      const filesToQuarantine: Array<{ file: string; reason: string }> = [];

      if (conflict.type === "corrupt_archive") {
        const target = conflict.targetFileToQuarantine ?? conflict.files[0];
        if (target) {
          filesToQuarantine.push({
            file: target,
            reason: conflict.description,
          });
        }
      } else if (conflict.type === "duplicate_id") {
        if (policy === "keep_newest" || policy === "keep_oldest" || policy === "quarantine_all_conflicting") {
          const copies = duplicateCopies(conflict.files).sort((a, b) => this.compareVersions(a, b));
          const toRemove = policy === "keep_oldest" ? copies.slice(1) : copies.slice(0, -1);
          for (const mod of toRemove) {
            filesToQuarantine.push({ file: mod.filePath, reason: `Duplicate mod ID (${policy}): ${conflict.description}` });
          }
        }
      } else if (conflict.type === "client_only_on_server") {
        if (
          policy === "remove_client_mods" ||
          policy === "quarantine_all_conflicting" ||
          policy === "keep_newest"
        ) {
          const target = conflict.targetFileToQuarantine ?? conflict.files[0];
          if (target) {
            filesToQuarantine.push({
              file: target,
              reason: conflict.description,
            });
          }
        }
      } else if (
        conflict.type === "load_order" ||
        conflict.type === "missing_dependency"
      ) {
        if (policy === "quarantine_all_conflicting") {
          const target = conflict.targetFileToQuarantine ?? conflict.files[0];
          if (target) {
            filesToQuarantine.push({
              file: target,
              reason: `Quarantined due to ${conflict.type}: ${conflict.description}`,
            });
          }
        }
      }

      if (filesToQuarantine.length === 0) {
        remainingConflicts.push(conflict);
        continue;
      }

      let conflictResolved = false;
      for (const item of filesToQuarantine) {
        const key = path.resolve(item.file);
        if (planned.has(key)) {
          conflictResolved = true;
          continue;
        }
        // A file that is already gone cannot be quarantined. Nothing is journaled for it and
        // the conflict is not counted as resolved by this run.
        if (!fs.existsSync(item.file)) {
          continue;
        }

        planned.add(key);
        plan.push({ from: item.file, reason: item.reason });
        conflictResolved = true;
      }

      if (conflictResolved) {
        resolvedConflicts++;
      } else {
        remainingConflicts.push(conflict);
      }
    }

    // One call for the whole plan: destinations mirror each file's path under the mods
    // directory (two Workshop items may both ship `Mod.pak`), everything is validated and
    // journaled before the first move, and a dry run returns the identical plan.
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
            gameFamily: "steam-ue",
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
   * Detects and validates Palworld (Level.sav / LevelMeta.sav), ARK (.ark map save),
   * Satisfactory (.sav), and Enshrouded (3ad85aea... save files), flagging 0-byte or truncated save files.
   */
  public async validateSave(
    savePath: string
  ): Promise<{ valid: boolean; issues: string[]; detectedSaveFormat?: string }> {
    const issues: string[] = [];

    if (!fs.existsSync(savePath)) {
      return {
        valid: false,
        issues: [`Save path does not exist: ${savePath}`],
      };
    }

    const stat = fs.statSync(savePath);
    const candidateFiles = stat.isDirectory()
      ? this.walkDirectory(savePath)
      : [savePath];

    let detectedSaveFormat: string | undefined;
    let inspectedCount = 0;
    const palWorlds = new Set<string>();
    const palMetadata = new Set<string>();

    for (const filePath of candidateFiles) {
      const baseName = path.basename(filePath);
      const lowerBase = baseName.toLowerCase();

      // 1. Palworld: Level.sav / LevelMeta.sav
      if (lowerBase === "level.sav" || lowerBase === "levelmeta.sav") {
        detectedSaveFormat = "palworld";
        const paths = lowerBase === "level.sav" ? palWorlds : palMetadata;
        paths.add(path.dirname(filePath));
        inspectedCount++;
        this.validateSingleSaveFile(filePath, baseName, "Palworld", 12, issues);
        continue;
      }

      // 2. ARK: .ark map save
      if (lowerBase.endsWith(".ark")) {
        detectedSaveFormat = detectedSaveFormat ?? "ark";
        inspectedCount++;
        this.validateSingleSaveFile(filePath, baseName, "ARK", 16, issues);
        continue;
      }

      // 3. Enshrouded: 3ad85aea... save files
      if (lowerBase.startsWith("3ad85aea")) {
        detectedSaveFormat = detectedSaveFormat ?? "enshrouded";
        inspectedCount++;
        this.validateSingleSaveFile(filePath, baseName, "Enshrouded", 8, issues);
        continue;
      }

      // 4. Satisfactory (or generic UE .sav)
      if (lowerBase.endsWith(".sav")) {
        detectedSaveFormat = detectedSaveFormat ?? "satisfactory";
        inspectedCount++;
        this.validateSingleSaveFile(filePath, baseName, "Satisfactory", 12, issues);
        continue;
      }
    }

    for (const directory of palMetadata) {
      if (!palWorlds.has(directory)) {
        issues.push(`Palworld LevelMeta.sav is missing its Level.sav world data in ${directory}.`);
      }
    }
    if (inspectedCount === 0) {
      issues.push(
        `No recognizable Unreal Engine or Steam survival save files (Level.sav, .ark, .sav, 3ad85aea) found at ${savePath}.`
      );
    }

    return {
      valid: issues.length === 0 && inspectedCount > 0,
      issues,
      detectedSaveFormat,
    };
  }

  /**
   * Validates Unreal Engine .ini files (PalWorldSettings.ini, GameUserSettings.ini, Engine.ini)
   * and enshrouded_server.json, checking for common pitfalls.
   */
  public async validateConfig(
    filePath: string,
    content: string
  ): Promise<ConfigValidationReport> {
    const baseName = path.basename(filePath).toLowerCase();
    const format = this.configEngine.detectFormat(filePath);
    const baseReport = this.configEngine.validate(filePath, content);
    const issues: ConfigValidationIssue[] = [...baseReport.issues];
    const parsedData: Record<string, unknown> = { ...baseReport.parsedData };

    if (!content || content.trim().length === 0) {
      issues.push({
        key: "$content",
        value: "",
        severity: "Critical",
        message: `Configuration file ${path.basename(filePath)} is empty.`,
      });
      return {
        filePath,
        format,
        valid: false,
        parsedData,
        issues,
      };
    }

    // JSON validation for enshrouded_server.json
    if (format === "json") {
      if (issues.length === 0) {
        this.validateEnshroudedJson(parsedData, issues);
      }
      return {
        filePath,
        format: "json",
        valid: !this.hasBlockingConfigIssues(issues),
        parsedData,
        issues,
      };
    }

    // INI validation for PalWorldSettings.ini, GameUserSettings.ini, Engine.ini
    this.validateIniStructure(baseName, content, issues);

    return {
      filePath,
      format,
      valid: !this.hasBlockingConfigIssues(issues),
      parsedData,
      issues,
    };
  }

  /**
   * Queries Steam Web API (ISteamRemoteStorage/GetPublishedFileDetails/v1/) to check if Workshop mods
   * have newer time_updated timestamps or versions.
   */
  public async checkModUpdates(
    mods: ModOrPluginMetadata[],
    _gameVersion?: string,
    customFetchImpl?: typeof fetch
  ): Promise<import("@amp-manager/types").ModUpdateResult[]> {
    type UpdateResult = import("@amp-manager/types").ModUpdateResult;
    if (!mods || mods.length === 0) {
      return [];
    }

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

    // Only numeric IDs are Workshop items. A loose `.pak` named after its file is not on the
    // Workshop, and its name must not be sent to Steam as an item ID.
    const workshopMods = mods.filter((mod) => /^\d+$/.test(mod.id.trim()));
    let detailsById = new Map<string, WorkshopUpdate>();
    let requestError: string | undefined;

    if (workshopMods.length > 0) {
      try {
        const fetchFn = customFetchImpl ?? this.fetchImpl;
        if (typeof fetchFn !== "function") {
          throw new Error(
            "No fetch implementation available for Steam Workshop update checks."
          );
        }

        const formParams = new URLSearchParams();
        formParams.set("itemcount", String(workshopMods.length));
        workshopMods.forEach((mod, idx) => {
          formParams.set(`publishedfileids[${idx}]`, mod.id.trim());
        });

        const response = await boundedFetch(fetchFn)(STEAM_WORKSHOP_API_URL, {
          method: "POST",
          headers: {
            "Content-Type": "application/x-www-form-urlencoded",
          },
          body: formParams.toString(),
        });

        if (!response.ok) {
          throw new Error(
            `Steam Workshop API request failed with HTTP ${response.status}`
          );
        }

        // A malformed answer throws here and takes the request-error path below.
        detailsById = workshopUpdates(await response.json());
      } catch (err) {
        // The one request covers every Workshop mod, so its failure (a malformed answer included)
        // is each one's `error` - never a thrown batch, and never a silent "no update".
        requestError = err instanceof Error ? err.message : String(err);
      }
    }

    return mods.map((mod) => {
      const itemId = mod.id.trim();
      if (!/^\d+$/.test(itemId)) {
        return unresolved(
          mod,
          "unknown",
          `'${mod.id}' is not a numeric Steam Workshop item ID; update status is unknown`
        );
      }
      if (requestError !== undefined) {
        return unresolved(mod, "error", requestError);
      }
      const detail = detailsById.get(itemId);
      // Steam answers HTTP 200 with `result: 9` (file not found) for unknown or hidden items.
      // Only an explicit `result: 1` is a found item; a record without a result proves nothing.
      if (!detail || detail.result !== 1) {
        return unresolved(
          mod,
          "unknown",
          `Steam Workshop has no accessible item ${itemId}${
            detail?.result !== undefined ? ` (result ${String(detail.result)})` : ""
          }; update status is unknown`
        );
      }

      // What the record actually says about the published revision. The installed version is
      // never a stand-in: a found item with neither a version nor an update time is not a
      // verified "no update".
      const publishedVersion = detail.version;
      const publishedAt = detail.time_updated;
      if (publishedVersion === undefined && publishedAt === undefined) {
        return unresolved(
          mod,
          "unknown",
          `Steam Workshop returned no usable version or update time for item ${itemId}; update status is unknown`
        );
      }

      const workshopUrl = detail.file_url || `https://steamcommunity.com/sharedfiles/filedetails/?id=${itemId}`;
      const byVersion = publishedVersion !== undefined;
      const installed = byVersion ? usableModVersion(mod.version) : installedWorkshopTime(mod.version);
      if (installed === undefined) {
        return unresolved(mod, "unknown", `No comparable installed revision for Workshop item ${itemId}`);
      }
      const latestVersion = publishedVersion ?? String(publishedAt);
      const updateAvailable = byVersion
        ? compareModVersions(latestVersion, String(installed)) > 0
        : Number(latestVersion) > Number(installed);

      return {
        modId: mod.id,
        currentVersion: mod.version,
        latestVersion,
        updateAvailable,
        downloadUrl: workshopUrl,
        status: "ok" as const,
      };
    });
  }

  // ==========================================================================
  // PRIVATE HELPERS
  // ==========================================================================

  private walkDirectory(dirPath: string): string[] {
    const results: string[] = [];
    const entries = fs.readdirSync(dirPath, { withFileTypes: true });

    for (const entry of entries) {
      if (entry.name === "CONFLICTS" || entry.name.startsWith(".")) {
        continue;
      }
      const fullPath = path.join(dirPath, entry.name);
      if (entry.isDirectory()) {
        results.push(...this.walkDirectory(fullPath));
      } else if (entry.isFile()) {
        results.push(fullPath);
      }
    }

    return results;
  }

  private inspectPak(filePath: string) {
    // Check exactly the bytes we hash. A read failure must never make an
    // otherwise healthy pak eligible for automatic quarantine.
    const hash = crypto.createHash("sha256");
    const chunk = Buffer.allocUnsafe(1024 * 1024);
    const header = Buffer.alloc(64);
    let sizeBytes = 0;
    const fd = fs.openSync(filePath, "r");
    try {
      let bytesRead: number;
      while ((bytesRead = fs.readSync(fd, chunk, 0, chunk.length, null)) > 0) {
        hash.update(chunk.subarray(0, bytesRead));
        if (sizeBytes < header.length) chunk.copy(header, sizeBytes, 0, bytesRead);
        sizeBytes += bytesRead;
      }
    } finally {
      fs.closeSync(fd);
    }
    const isCorrupt = sizeBytes < 4 || /^\s*(CORRUPT|TRUNCATED)/i.test(header.toString("utf8"));
    return { sha256: hash.digest("hex"), sizeBytes, isCorrupt };
  }

  private parsePakFileInfo(pakPath: string) {
    const fileName = path.basename(pakPath);
    const stem = fileName.replace(/\.pak$/i, "");
    const isPatchPak = /_p$/i.test(stem);
    const hasExplicitPriorityPrefix =
      /^(?:[0-9]{2,}_|z+_[0-9]*|pakchunk\d+-)/i.test(stem);

    // Strip load-order prefix, _P suffix, and version suffix
    let cleaned = stem
      .replace(/^pakchunk\d+-/i, "")
      .replace(/^(?:z+_|\d+_)+/i, "")
      .replace(/_p$/i, "");

    let version = "";
    const versionMatch = /^(.*?)[-_]v?(\d+\.\d+(?:\.\d+)?)$/i.exec(cleaned);
    if (versionMatch && versionMatch[1].trim().length > 0) {
      cleaned = versionMatch[1];
      version = versionMatch[2];
    }

    return { id: cleaned || stem, version, isPatchPak, hasExplicitPriorityPrefix };
  }

  private parseManifestFile(manifestPath: string): ModOrPluginMetadata | null {
    try {
      const fileName = path.basename(manifestPath);
      const folder = path.basename(path.dirname(manifestPath));
      const plugin = /\.uplugin$/i.test(fileName);
      const info = fileName.toLowerCase() === "mod.info";
      const fd = fs.openSync(manifestPath, "r");
      let bytes: Buffer;
      try {
        const size = fs.fstatSync(fd).size;
        if (!size || size > MAX_MOD_MANIFEST_BYTES) return null;
        bytes = Buffer.alloc(size);
        if (fs.readSync(fd, bytes, 0, size, 0) !== size) return null;
      } finally {
        fs.closeSync(fd);
      }

      const text = bytes.toString("utf8").trim();
      const parsed: unknown = info && !text.startsWith("{") ? this.parseWorkshopInfo(text, folder) : JSON.parse(text);
      if (!isJsonObject(parsed)) return null;

      const label = (value: unknown) => typeof value === "string" ? value.trim() : "";
      const fallback = plugin ? fileName.slice(0, -8) : folder;
      const id = workshopLabel(
        parsed.ModId ?? parsed.id ?? parsed.modId ?? (info ? folder : parsed.Name ?? parsed.name ?? fallback)
      );
      if (!id) return null;
      const name = label(parsed.FriendlyName) || label(parsed.name) || label(parsed.Name) || id;
      const version = workshopLabel(
        parsed.VersionName ?? parsed.version_number ?? parsed.version ?? parsed.Version
      ) ?? "";
      const author = label(parsed.CreatedBy) || label(parsed.author);
      const dependencies: ModOrPluginMetadata["dependencies"] = [];

      if (Array.isArray(parsed.Plugins)) {
        for (const entry of parsed.Plugins) {
          if (!isJsonObject(entry) || entry.Enabled === false) continue;
          const modId = label(entry.Name) || label(entry.name);
          if (modId) {
            dependencies.push({
              modId, mandatory: entry.Optional !== true, versionRange: workshopLabel(entry.Version),
            });
          }
        }
      }
      if (Array.isArray(parsed.dependencies)) {
        for (const entry of parsed.dependencies) {
          if (isJsonObject(entry)) {
            const modId = label(entry.modId) || label(entry.id) || label(entry.name);
            if (modId) {
              dependencies.push({
                modId, mandatory: entry.mandatory !== false, versionRange: workshopLabel(entry.versionRange),
              });
            }
          } else if (label(entry)) {
            dependencies.push({ modId: label(entry), mandatory: true });
          }
        }
      }
      return {
        id, name, version, fileName, filePath: manifestPath, sizeBytes: bytes.length,
        sha256: crypto.createHash("sha256").update(bytes).digest("hex"),
        loader: plugin ? "ue-pak" : "steam-workshop", environment: "both", dependencies,
        authors: author ? [author] : undefined,
      };
    } catch {
      return null;
    }
  }

  private parseWorkshopInfo(text: string, folder: string) {
    const values = new Map<string, string>();
    for (const line of text.split(/\r?\n/)) {
      const eq = line.indexOf("=");
      if (eq > 0) values.set(line.slice(0, eq).trim().toLowerCase(), line.slice(eq + 1).trim());
    }
    const name = values.get("name") || values.get("title");
    const id = values.get("modid") || values.get("id");
    if (!id && !name) return null;
    return {
      id: id || folder, name, version: values.get("version"),
      dependencies: (values.get("requiredmods") || values.get("dependencies") || "").split(/[,;|]/),
    };
  }

  private compareVersions(first: ModOrPluginMetadata, second: ModOrPluginMetadata): number {
    return compareModVersions(first.version, second.version) ||
      first.filePath.localeCompare(second.filePath);
  }

  private validateSingleSaveFile(
    filePath: string,
    fileName: string,
    gameLabel: string,
    minBytes: number,
    issues: string[]
  ): void {
    const stat = fs.statSync(filePath);
    if (stat.size === 0) {
      issues.push(
        `${gameLabel} save file "${fileName}" is 0 bytes (corrupt or empty save).`
      );
      return;
    }

    if (stat.size < minBytes) {
      issues.push(
        `${gameLabel} save file "${fileName}" is truncated (${stat.size} bytes, minimum expected ${minBytes} bytes).`
      );
      return;
    }

    const fd = fs.openSync(filePath, "r");
    try {
      const readLen = Math.min(stat.size, 32);
      const buf = Buffer.alloc(readLen);
      fs.readSync(fd, buf, 0, readLen, 0);
      const headerStr = buf.toString("utf-8").trim().toUpperCase();
      if (
        headerStr.startsWith("CORRUPT") ||
        headerStr.startsWith("TRUNCATED") ||
        headerStr.startsWith("INVALID")
      ) {
        issues.push(
          `${gameLabel} save file "${fileName}" has a corrupt header signature.`
        );
      }
    } finally {
      fs.closeSync(fd);
    }
  }

  private validateEnshroudedJson(
    parsedData: Record<string, unknown>,
    issues: ConfigValidationIssue[]
  ): void {
    for (const portKey of ["port", "queryPort"]) {
      const portVal = parsedData[portKey];
      if (portVal !== undefined) {
        if (
          typeof portVal !== "number" ||
          !Number.isInteger(portVal) ||
          portVal < 1 ||
          portVal > 65535
        ) {
          issues.push({
            key: portKey,
            value: portVal,
            severity: "High",
            message: `Invalid ${portKey} (${String(portVal)}) in enshrouded_server.json; must be an integer between 1 and 65535.`,
            suggestedValue: portKey === "queryPort" ? 15637 : 15636,
          });
        }
      }
    }

    if (parsedData.slotCount !== undefined) {
      const slots = parsedData.slotCount;
      if (
        typeof slots !== "number" ||
        !Number.isInteger(slots) ||
        slots < 1 ||
        slots > 64
      ) {
        issues.push({
          key: "slotCount",
          value: slots,
          severity: "High",
          message: `Invalid slotCount (${String(slots)}) in enshrouded_server.json; must be between 1 and 64.`,
          suggestedValue: 16,
        });
      }
    }
  }

  private validateIniStructure(
    baseName: string,
    content: string,
    issues: ConfigValidationIssue[]
  ): void {
    const lines = content.split(/\r?\n/);
    const sections = new Set<string>();

    for (let i = 0; i < lines.length; i++) {
      const rawLine = lines[i];
      const trimmed = rawLine.trim();
      if (!trimmed || trimmed.startsWith(";") || trimmed.startsWith("#")) {
        continue;
      }

      if (trimmed.startsWith("[")) {
        if (!trimmed.endsWith("]")) {
          issues.push({
            key: "$syntax",
            value: trimmed,
            severity: "Critical",
            message: `Malformed INI section header on line ${i + 1}: "${trimmed}"`,
          });
        } else {
          sections.add(trimmed.slice(1, -1).trim());
        }
        continue;
      }

      // Check OptionSettings=(...) lines for balanced parentheses and quotes
      const eqIdx = trimmed.indexOf("=");
      if (eqIdx === -1) {
        continue;
      }

      const key = trimmed.slice(0, eqIdx).trim();
      const val = trimmed.slice(eqIdx + 1).trim();

      if (key.toLowerCase() === "optionsettings" || val.startsWith("(")) {
        const tupleIssue = this.checkUnrealTupleSyntax(val);
        if (tupleIssue) {
          issues.push({
            key: "OptionSettings",
            value: val,
            severity: "Critical",
            message: tupleIssue,
          });
          continue;
        }

        // Also validate individual tuple fields inside OptionSettings=(...)
        const tupleEntries = this.extractTupleKeyValues(val);
        for (const [tKey, tVal] of Object.entries(tupleEntries)) {
          this.validateRateAndPortKey(tKey, tVal, issues);
        }
      } else {
        const coerced = this.coerceNumberOrScalar(val);
        this.validateRateAndPortKey(key, coerced, issues);
      }
    }

    // Check required section headers
    if (
      baseName === "gameusersettings.ini" &&
      !Array.from(sections).some((s) => s.toLowerCase() === "serversettings")
    ) {
      issues.push({
        key: "[ServerSettings]",
        value: null,
        severity: "High",
        message:
          "Missing required [ServerSettings] section header in GameUserSettings.ini.",
        suggestedValue: "[ServerSettings]",
      });
    }

    if (
      baseName === "palworldsettings.ini" &&
      !Array.from(sections).some((s) =>
        s.toLowerCase().includes("palgameworldsettings")
      )
    ) {
      issues.push({
        key: "[/Script/Pal.PalGameWorldSettings]",
        value: null,
        severity: "Medium",
        message:
          "Missing [/Script/Pal.PalGameWorldSettings] section header in PalWorldSettings.ini.",
        suggestedValue: "[/Script/Pal.PalGameWorldSettings]",
      });
    }
  }

  private checkUnrealTupleSyntax(val: string): string | null {
    if (!val.startsWith("(")) {
      return `Malformed OptionSettings tuple: must start with "("`;
    }

    let parenDepth = 0;
    let inQuotes = false;

    for (let i = 0; i < val.length; i++) {
      const ch = val[i];
      if (ch === '"' && val[i - 1] !== "\\") {
        inQuotes = !inQuotes;
      } else if (!inQuotes) {
        if (ch === "(") {
          parenDepth++;
        } else if (ch === ")") {
          parenDepth--;
          if (parenDepth < 0) {
            return "Malformed OptionSettings=(...) tuple: unexpected closing parenthesis ')'";
          }
        }
      }
    }

    if (inQuotes) {
      return "Malformed OptionSettings=(...) tuple: unclosed quotation mark";
    }

    if (parenDepth !== 0 || !val.endsWith(")")) {
      return `Malformed OptionSettings=(...) tuple: unbalanced parentheses (remaining open: ${parenDepth})`;
    }

    return null;
  }

  private extractTupleKeyValues(tupleStr: string): Record<string, unknown> {
    const inner = tupleStr.trim().slice(1, -1).trim();
    const out: Record<string, unknown> = Object.create(null);
    if (!inner) {
      return out;
    }

    const parts: string[] = [];
    let current = "";
    let inQuotes = false;
    let parenDepth = 0;

    for (let i = 0; i < inner.length; i++) {
      const ch = inner[i];
      if (ch === '"' && inner[i - 1] !== "\\") {
        inQuotes = !inQuotes;
      } else if (!inQuotes) {
        if (ch === "(") parenDepth++;
        else if (ch === ")") parenDepth--;
        else if (ch === "," && parenDepth === 0) {
          parts.push(current);
          current = "";
          continue;
        }
      }
      current += ch;
    }
    if (current.trim()) {
      parts.push(current);
    }

    for (const part of parts) {
      const eqIdx = part.indexOf("=");
      if (eqIdx === -1) continue;
      const k = part.slice(0, eqIdx).trim();
      const v = part.slice(eqIdx + 1).trim();
      out[k] = this.coerceNumberOrScalar(v);
    }

    return out;
  }

  private coerceNumberOrScalar(raw: string): unknown {
    const trimmed = raw.trim();
    if (/^-?\d+(?:\.\d+)?$/.test(trimmed)) {
      return Number(trimmed);
    }
    return trimmed;
  }

  private validateRateAndPortKey(
    key: string,
    value: unknown,
    issues: ConfigValidationIssue[]
  ): void {
    // Avoid adding duplicate issue for the same key
    if (issues.some((i) => i.key === key)) {
      return;
    }

    const isPortKey = /^(?:PublicPort|Port|QueryPort|RCONPort|RESTAPIPort|PeerPort|ServerPort|BeaconPort)$/i.test(
      key
    );
    if (isPortKey) {
      if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > 65535) {
        issues.push({
          key,
          value,
          severity: "High",
          message: `Port "${key}" (${value}) is outside valid TCP/UDP range (1-65535).`,
          suggestedValue: 8211,
        });
      }
      return;
    }

    const isRateOrMultiplierKey =
      /(?:Rate|Multiplier|MaxNum|MaxPlayers|Damage|Speed|Stamina|Stomach|DifficultyOffset)$/i.test(
        key
      ) ||
      /^(?:ExpRate|PalCaptureRate|PalSpawnNumRate|WorkSpeedRate|DayTimeSpeedRate|NightTimeSpeedRate|CoopPlayerMaxNum|ServerPlayerMaxNum)$/i.test(
        key
      );

    if (isRateOrMultiplierKey && typeof value === "number") {
      if (value < 0) {
        issues.push({
          key,
          value,
          severity: "High",
          message: `Configuration rate/limit "${key}" cannot be negative (${value}).`,
          suggestedValue: 1.0,
        });
      } else if (
        value === 0 &&
        /^(?:ExpRate|PalCaptureRate|PalSpawnNumRate|WorkSpeedRate|DayTimeSpeedRate|NightTimeSpeedRate|CoopPlayerMaxNum|ServerPlayerMaxNum|MaxPlayers)$/i.test(
          key
        )
      ) {
        issues.push({
          key,
          value,
          severity: "High",
          message: `Configuration rate/player limit "${key}" must be greater than 0 (got ${value}).`,
          suggestedValue: 1.0,
        });
      }
    }
  }

  private hasBlockingConfigIssues(issues: ConfigValidationIssue[]): boolean {
    return issues.some(
      (i) =>
        i.severity === "Critical" ||
        i.severity === "High" ||
        i.severity === "Medium"
    );
  }
}

export default SteamUEAdapter;
