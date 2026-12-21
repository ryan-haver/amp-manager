import * as fs from "node:fs";
import * as path from "node:path";
import * as zlib from "node:zlib";
import type {
  AmpInstance,
  ConfigValidationReport,
  ConflictReport,
  ConflictResolutionPolicy,
  ConflictResolutionResult,
  GameFamilyId,
  IGameAdapter,
  LogAnalysisReport,
  ModOrPluginMetadata,
} from "@amp-manager/types";
import type { UniversalLogAnalyzer as UniversalLogAnalyzerType } from "@amp-manager/diagnostics";
import { UniversalLogAnalyzer } from "@amp-manager/diagnostics";
import { ConfigEngine } from "@amp-manager/sync-engine";
import { detectConflicts } from "./conflict-detector.js";
import { resolveConflicts } from "./conflict-resolver.js";
import { ModrinthClient, type ModUpdateInfo } from "./modrinth-client.js";
import { MineflayerBridge } from "./bot-bridge.js";

export * from "./jar-inspector.js";
export * from "./conflict-detector.js";
export * from "./conflict-resolver.js";
export * from "./modrinth-client.js";
export * from "./bot-bridge.js";
export { UniversalLogAnalyzer };

export interface MinecraftAdapterOptions {
  fetchImpl?: typeof fetch;
  modrinthClient?: ModrinthClient;
  logAnalyzer?: UniversalLogAnalyzerType;
  botBridge?: MineflayerBridge;
}

/**
 * Tokens that only ever mean Minecraft, matched anywhere (`MinecraftServer01`, `PaperMC 1.21`).
 */
const MINECRAFT_DISTINCTIVE_TOKENS =
  /minecraft|neoforge|papermc|spigot|purpur|bukkit|bungeecord|geysermc|mohist|arclight|fabricmc|quiltmc|spongeforge|spongevanilla/i;

/**
 * Server-software names that are also ordinary English words. These must stand alone: `Forge`
 * matches, but `Ironforge`, `CurseForge`, `Forged`, `Paperclip` and `Fabricators` do not.
 */
const MINECRAFT_WORD_TOKENS =
  /(?<![a-z])(?:forge|fabric|quilt|paper|bedrock|geyser|velocity|waterfall|folia|sponge)(?![a-z])/i;

/** Largest `level.dat` read for verification, compressed and inflated. Real ones are far smaller. */
export const MAX_LEVEL_DAT_BYTES = 64 * 1024 * 1024;

function propertyInteger(value: unknown): number {
  if (typeof value === "number") return value;
  // The properties parser preserves e.g. leading zeroes as text. Booleans,
  // null and nondecimal notation must not become integers via Number().
  return typeof value === "string" && /^[+-]?\d+$/.test(value) ? Number(value) : NaN;
}

/**
 * GameAdapter implementation for Minecraft (Java Edition: Forge, NeoForge, Fabric, Quilt, Paper/Spigot & Bedrock Edition).
 */
export class MinecraftAdapter implements IGameAdapter {
  public readonly id: GameFamilyId = "minecraft";
  public readonly displayName = "Minecraft (Java & Bedrock)";
  public readonly supportedAmpModules = [
    "Minecraft",
    "MinecraftModule",
    "Bedrock",
  ];

  public readonly logAnalyzer: UniversalLogAnalyzerType;
  public readonly modrinthClient: ModrinthClient;
  public readonly botBridge: MineflayerBridge;

  constructor(options?: MinecraftAdapterOptions) {
    this.logAnalyzer = options?.logAnalyzer ?? new UniversalLogAnalyzer();
    this.modrinthClient =
      options?.modrinthClient ??
      new ModrinthClient({ fetchImpl: options?.fetchImpl });
    this.botBridge = options?.botBridge ?? new MineflayerBridge();
  }

  /**
   * Determines whether this adapter handles a given AMP instance or game template.
   */
  public matchesInstance(
    instance: Partial<AmpInstance> & { templateName?: string }
  ): boolean {
    const candidateFields = [
      instance.module,
      instance.moduleDisplayName,
      instance.applicationName,
      instance.templateName,
      instance.friendlyName,
      instance.instanceName,
    ].filter((v): v is string => typeof v === "string" && v.trim().length > 0);

    for (const field of candidateFields) {
      const normalized = field.trim().toLowerCase();
      if (
        this.supportedAmpModules.some(
          (mod) => mod.toLowerCase() === normalized
        )
      ) {
        return true;
      }
      if (
        MINECRAFT_DISTINCTIVE_TOKENS.test(normalized) ||
        MINECRAFT_WORD_TOKENS.test(normalized)
      ) {
        return true;
      }
    }

    return false;
  }

  /**
   * Parses raw Minecraft server/client log content using `UniversalLogAnalyzer`.
   */
  public parseLogs(
    logContent: string,
    logPath: string = "logs/latest.log",
    includeWarnings: boolean = true
  ): LogAnalysisReport {
    return this.logAnalyzer.parseLogs(logContent, {
      logPath,
      gameFamily: "minecraft",
      includeWarnings,
    });
  }

  /**
   * Scans a directory of `.jar` mods/plugins and returns metadata + conflict analysis.
   */
  public async detectConflicts(modsDir: string): Promise<ConflictReport> {
    return detectConflicts(modsDir);
  }

  /**
   * Applies a conflict resolution policy to a `ConflictReport`.
   */
  public async resolveConflicts(
    report: ConflictReport,
    policy: ConflictResolutionPolicy,
    options?: { dryRun?: boolean; quarantineDir?: string }
  ): Promise<ConflictResolutionResult> {
    return resolveConflicts(report, policy, options);
  }

  /**
   * Validates that a Minecraft world save directory has an intact `level.dat` and `region/` (or Bedrock `db/`).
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
        issues: [`World directory does not exist: ${resolvedPath}`],
      };
    }

    const dirStat = await fs.promises.stat(resolvedPath);
    if (!dirStat.isDirectory()) {
      return {
        valid: false,
        issues: [`Save path is not a directory: ${resolvedPath}`],
      };
    }

    const levelDatPath = path.join(resolvedPath, "level.dat");
    const regionDirPath = path.join(resolvedPath, "region");
    const bedrockDbPath = path.join(resolvedPath, "db");

    const hasLevelDat = fs.existsSync(levelDatPath);
    const hasRegionDir =
      fs.existsSync(regionDirPath) &&
      (await fs.promises.stat(regionDirPath)).isDirectory();
    const hasBedrockDb =
      fs.existsSync(bedrockDbPath) &&
      (await fs.promises.stat(bedrockDbPath)).isDirectory();

    if (!hasLevelDat) {
      issues.push(
        `Missing 'level.dat' world header file in '${resolvedPath}'.`
      );
    } else {
      const levelStat = await fs.promises.stat(levelDatPath);
      if (!levelStat.isFile()) {
        issues.push("'level.dat' must be a regular file.");
      } else if (levelStat.size === 0) {
        issues.push(`'level.dat' is empty (0 bytes) and corrupt.`);
      } else if (levelStat.size > MAX_LEVEL_DAT_BYTES) {
        // Not read at all: "too large to verify" is a different finding from "corrupt".
        issues.push(
          `'level.dat' is too large to verify (${levelStat.size} bytes; limit ${MAX_LEVEL_DAT_BYTES}). It was not checked and is not known to be corrupt.`
        );
      } else {
        const buf = await fs.promises.readFile(levelDatPath);
        // If it starts with GZIP magic header (0x1f 0x8b), verify it can be decompressed
        if (buf.length >= 2 && buf[0] === 0x1f && buf[1] === 0x8b) {
          try {
            const decompressed = zlib.gunzipSync(buf, {
              maxOutputLength: MAX_LEVEL_DAT_BYTES,
            });
            if (decompressed.length === 0) {
              issues.push(
                `'level.dat' GZIP stream decompressed to 0 bytes (corrupt NBT).`
              );
            }
          } catch (err) {
            if ((err as NodeJS.ErrnoException)?.code === "ERR_BUFFER_TOO_LARGE") {
              issues.push(
                `'level.dat' is too large to verify (inflates beyond ${MAX_LEVEL_DAT_BYTES} bytes). It was not fully checked and is not known to be corrupt.`
              );
            } else {
            issues.push(`'level.dat' has corrupt GZIP stream: ${String(err)}`);
            }
          }
        }
      }
    }

    if (!hasRegionDir && !hasBedrockDb) {
      issues.push(
        `Missing 'region/' directory (Java Edition Anvil) or 'db/' directory (Bedrock Edition) in '${resolvedPath}'.`
      );
    } else if (hasRegionDir) {
      const regionFiles = await fs.promises.readdir(regionDirPath);
      for (const file of regionFiles) {
        if (/\.mc[ar]$/i.test(file)) {
          const regionFilePath = path.join(regionDirPath, file);
          const stat = await fs.promises.stat(regionFilePath);
          if (!stat.isFile()) {
            issues.push(`Region entry '${file}' must be a regular file.`);
          } else if (stat.size === 0) {
            issues.push(`Region file '${file}' is empty (0 bytes) and corrupt.`);
          }
        }
      }
    }

    const detectedSaveFormat = hasRegionDir
      ? "anvil"
      : hasBedrockDb
        ? "bedrock-leveldb"
        : hasLevelDat
          ? "minecraft-nbt"
          : undefined;

    return {
      valid: issues.length === 0,
      issues,
      detectedSaveFormat,
    };
  }

  /**
   * Validates a Minecraft configuration file (e.g. `server.properties`) against known constraints.
   */
  public async validateConfig(
    filePath: string,
    content: string
  ): Promise<ConfigValidationReport> {
    // Keep structured plugin and loader files nested. The server.properties
    // constraints below only apply to the flat Java properties format.
    const report = new ConfigEngine().validate(filePath, content);
    if (!report.valid || report.format !== "properties") return report;
    const { format, parsedData, issues } = report;
    const gamePort = propertyInteger(parsedData["server-port"] ?? parsedData.port);
    const consolePort = propertyInteger(parsedData["rcon.port"]);
    const consoleEnabled = parsedData["enable-rcon"] === true;
    const suggestedConsolePort = gamePort === 25575 ? 25576 : 25575;
    const suggestedGamePort = consoleEnabled && consolePort === 25565 ? 25566 : 25565;
    for (const portKey of ["server-port", "port", "query.port", "rcon.port"]) {
      if (portKey in parsedData) {
        const val = parsedData[portKey];
        const num = propertyInteger(val);
        if (!Number.isSafeInteger(num) || num < 1 || num > 65535) {
          issues.push({
            key: portKey,
            value: val,
            severity: "Critical",
            message: `Invalid ${portKey} '${String(
              val
            )}': port must be an integer between 1 and 65535.`,
            suggestedValue: portKey === "rcon.port" ? suggestedConsolePort : suggestedGamePort,
          });
        }
      }
    }

    // Ignore invalid values already reported by the range checks.
    if (consoleEnabled && consolePort === gamePort && Number.isInteger(gamePort) && gamePort >= 1 && gamePort <= 65535) {
      issues.push({
        key: "rcon.port",
        value: parsedData["rcon.port"],
        severity: "Critical",
        message: `'rcon.port' (${String(
          parsedData["rcon.port"]
        )}) cannot be identical to 'server-port' when RCON is enabled.`,
        suggestedValue: suggestedConsolePort,
      });
    }

    // Validate `max-tick-time`
    if ("max-tick-time" in parsedData) {
      const val = parsedData["max-tick-time"];
      const num = propertyInteger(val);
      if (!Number.isSafeInteger(num) || num < -1 || num === 0) {
        issues.push({
          key: "max-tick-time",
          value: val,
          severity: "Critical",
          message: `Invalid max-tick-time '${String(
            val
          )}': must be -1 (disabled) or a positive integer >= 1000 ms.`,
          suggestedValue: 60000,
        });
      } else if (num > 0 && num < 1000) {
        issues.push({
          key: "max-tick-time",
          value: val,
          severity: "High",
          message: `max-tick-time '${num}ms' is dangerously low (< 1000ms) and will cause the server watchdog to crash during normal ticks.`,
          suggestedValue: 60000,
        });
      }
    }

    // Validate `view-distance`
    if ("view-distance" in parsedData) {
      const val = parsedData["view-distance"];
      const num = propertyInteger(val);
      if (!Number.isSafeInteger(num) || num < 2 || num > 32) {
        issues.push({
          key: "view-distance",
          value: val,
          severity: "High",
          message: `Invalid view-distance '${String(
            val
          )}': Minecraft requires a value between 2 and 32 chunks.`,
          suggestedValue: 10,
        });
      }
    }

    // Validate `simulation-distance`
    if ("simulation-distance" in parsedData) {
      const val = parsedData["simulation-distance"];
      const num = propertyInteger(val);
      if (!Number.isSafeInteger(num) || num < 2 || num > 32) {
        issues.push({
          key: "simulation-distance",
          value: val,
          severity: "High",
          message: `Invalid simulation-distance '${String(
            val
          )}': Minecraft requires a value between 2 and 32 chunks.`,
          suggestedValue: 10,
        });
      }
    }

    // Validate `max-players`
    if ("max-players" in parsedData) {
      const val = parsedData["max-players"];
      const num = propertyInteger(val);
      if (!Number.isSafeInteger(num) || num < 1) {
        issues.push({
          key: "max-players",
          value: val,
          severity: "Medium",
          message: `Invalid max-players '${String(
            val
          )}': must be a positive integer >= 1.`,
          suggestedValue: 20,
        });
      }
    }

    return {
      filePath,
      format,
      valid: issues.length === 0,
      parsedData,
      issues,
    };
  }

  /**
   * Queries Modrinth for available mod/plugin updates by SHA-512 hash or project slug.
   */
  public async checkModUpdates(
    mods: ModOrPluginMetadata[],
    gameVersion?: string
  ): Promise<ModUpdateInfo[]> {
    return this.modrinthClient.checkModUpdates(mods, gameVersion);
  }
}
