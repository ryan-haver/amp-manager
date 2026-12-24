/**
 * @amp-manager/mcp-server — Schemas, Resource Definitions & Agent Workflow Prompts
 *
 * Defines the MCP tools, 4 MCP resources and 4 MCP prompts
 * for AMP Manager v4.0.
 */
import { AMP_OPERATIONS, AMP_CONTRACT_PROFILES } from "@amp-manager/amp-client";
import type { JSONObject } from "@modelcontextprotocol/server";
import { NATIVE_AREAS } from "./native-policy.js";

/** The SDK's LATEST_PROTOCOL_VERSION identifies the legacy initialize default. */
export const AMP_MCP_DISCOVERY_VERSION = "2026-07-28";

export interface McpToolDefinition {
  name: string;
  description: string;
  category:
    | "fleet-lifecycle"
    | "diagnostics-health"
    | "mods-config"
    | "backup-sync-deploy"
    | "native-amp"
    | "testing-audit";
  inputSchema: {
    type: "object";
    properties: Record<string, JSONObject>;
    required?: string[];
    additionalProperties?: boolean;
  };
}

export interface McpResourceDefinition {
  uri: string;
  name: string;
  description: string;
  mimeType: string;
}

export interface McpPromptArgument {
  name: string;
  description: string;
  required?: boolean;
}

export interface McpPromptDefinition {
  name: string;
  description: string;
  arguments: McpPromptArgument[];
}

export interface McpPromptMessage {
  role: "user" | "assistant";
  content: {
    type: "text";
    text: string;
  };
}

const GAME_FAMILY_ENUM = [
  "minecraft",
  "steam-ue",
  "bepinex",
  "source-zomboid",
  "generic-amp",
];

/**
 * Backwards-compatible v3 tool name aliases mapped to their canonical v4 tool names.
 */
export const V3_TOOL_ALIASES: Record<string, string> = {
  diagnose_error: "analyze_logs",
  apply_remediation: "resolve_conflicts",
  get_history: "get_action_history",
  scan_server_mods: "scan_mods_and_plugins",
  download_server_log: "stream_instance_logs",
  analyze_dual_logs: "analyze_logs",
  stream_logs: "stream_instance_logs",
  test_client_startup: "probe_server_health",
  capture_client_logs: "analyze_logs",
  validate_client_mods: "detect_conflicts",
  batch_test_mods: "bisect_crashing_mods",
  reproduce_crash: "diagnose_instance",
  cross_version_test: "cross_version_check",
  run_ci_pipeline: "deploy_pipeline",
};

/**
 * Canonical MCP tools, including the native AMP catalog and checked invocation below.
 */
export const MCP_TOOL_DEFINITIONS: McpToolDefinition[] = [
  // ==========================================================================
  // A. AMP Fleet & Instance Lifecycle Tools (6)
  // ==========================================================================
  {
    name: "amp_list_instances",
    category: "fleet-lifecycle",
    description:
      "Lists all CubeCoders AMP instances across ADS targets with resolved gameFamily adapter ID and live telemetry metrics.",
    inputSchema: {
      type: "object",
      properties: {
        targetId: {
          type: "string",
          description: "Optional ADS target ID filter.",
        },
        gameFamily: {
          type: "string",
          enum: GAME_FAMILY_ENUM,
          description: "Optional gameFamily filter to return only matching instances.",
        },
        runningOnly: {
          type: "boolean",
          description: "If true, only return currently running AMP instances.",
        },
      },
    },
  },
  {
    name: "amp_instance_status",
    category: "fleet-lifecycle",
    description:
      "Queries detailed status, live metrics (CPU, RAM, Players, TPS/FPS), and the resolved IGameAdapter for an AMP instance.",
    inputSchema: {
      type: "object",
      properties: {
        instanceId: {
          type: "string",
          description: "Target AMP instance ID or instance name.",
        },
      },
      required: ["instanceId"],
    },
  },
  {
    name: "amp_control_instance",
    category: "fleet-lifecycle",
    description:
      "Executes start, stop, restart, kill, or update on any AMP instance (supports dryRun and records action in ActionLedger).",
    inputSchema: {
      type: "object",
      properties: {
        instanceId: {
          type: "string",
          description: "Target AMP instance ID.",
        },
        action: {
          type: "string",
          enum: ["start", "stop", "restart", "kill", "update"],
          description: "Lifecycle operation to perform on the AMP instance.",
        },
        gameFamily: {
          type: "string",
          enum: GAME_FAMILY_ENUM,
          description: "Optional game family hint for audit ledger tracking.",
        },
        dryRun: {
          type: "boolean",
          description: "If true, preview the lifecycle command without executing it on AMP.",
        },
      },
      required: ["instanceId", "action"],
    },
  },
  {
    name: "amp_create_instance",
    category: "fleet-lifecycle",
    description:
      "Provisions a new AMP instance (ADSModule/CreateInstance) for any AMP module or game template.",
    inputSchema: {
      type: "object",
      properties: {
        module: {
          type: "string",
          description: "AMP module name (e.g., Minecraft, GenericModule, srcdsModule).",
        },
        instanceName: {
          type: "string",
          description: "Unique internal instance identifier.",
        },
        friendlyName: {
          type: "string",
          description: "Human-readable display name for the instance.",
        },
        portNumber: {
          type: "number",
          description: "Primary application port number.",
        },
        targetAdsInstance: {
          type: "string",
          description: "Target ADS controller GUID. Resolved automatically when omitted and exactly one target exists; otherwise the call fails asking for the GUID.",
        },
        autoConfigure: {
          type: "boolean",
          description: "If true, AMP chooses the instance name, ports and other settings itself; the requested name and port are then only hints (default false).",
        },
        ipBinding: {
          type: "string",
          description: "IP address binding (defaults to 0.0.0.0).",
        },
        licenceKey: {
          type: "string",
          description: "Ignored: ADSModule/CreateInstance takes no licence key. Accepted only for backwards compatibility; never sent, returned or recorded.",
        },
        adminUsername: {
          type: "string",
          description: "Optional initial admin username.",
        },
        adminPassword: {
          type: "string",
          description: "Optional initial admin password. Sent to AMP only; never returned or recorded.",
        },
        provisionSettings: {
          type: "object",
          description: "Optional key-value map of module provisioning settings. Sent to AMP only; only the setting names are returned or recorded.",
        },
        startOnBoot: {
          type: "boolean",
          description: "Whether the instance should automatically start on boot.",
        },
        dryRun: {
          type: "boolean",
          description: "If true, validate parameters without calling ADSModule/CreateInstance.",
        },
      },
      required: ["module", "instanceName", "friendlyName", "portNumber"],
    },
  },
  {
    name: "amp_console_exec",
    category: "fleet-lifecycle",
    description:
      "Reads recent console log entries and/or sends a console or RCON command to a running AMP instance. The command is sent as given. In the response, the command echo and the console text have recognisable credentials masked: values of name=value pairs with a credential name, Authorization and Cookie headers, URL passwords, bearer and JSON web tokens, chat-service webhook URLs and signed query values. The masking is heuristic; a secret printed in another shape is returned as printed.",
    inputSchema: {
      type: "object",
      properties: {
        instanceId: {
          type: "string",
          description: "Target AMP instance ID.",
        },
        command: {
          type: "string",
          description: "Optional console command to send via Core/SendConsoleMessage.",
        },
        readUpdates: {
          type: "boolean",
          description: "Whether to fetch recent console entries via Core/GetUpdates (default true).",
        },
        limit: {
          type: "number",
          description: "Maximum number of recent console entries to return (default 50).",
        },
      },
      required: ["instanceId"],
    },
  },
  {
    name: "amp_manage_schedules",
    category: "fleet-lifecycle",
    description:
      "Lists scheduled triggers or enables/disables a scheduled trigger on an AMP instance.",
    inputSchema: {
      type: "object",
      properties: {
        instanceId: {
          type: "string",
          description: "Target AMP instance ID.",
        },
        action: {
          type: "string",
          enum: ["list", "enable", "disable"],
          description: "Schedule operation to execute (default 'list').",
        },
        triggerId: {
          type: "string",
          description: "Schedule trigger ID (required when action is 'enable' or 'disable').",
        },
      },
      required: ["instanceId"],
    },
  },

  // ==========================================================================
  // B. Universal Diagnostics, Logs & Health Probe Tools (4)
  // ==========================================================================
  {
    name: "diagnose_instance",
    category: "diagnostics-health",
    description:
      "Runs comprehensive multi-layer diagnosis (log analysis, mod conflicts, save validation, config validation) using the auto-resolved IGameAdapter. Configuration values of secret-bearing keys are redacted. The log is analysed as given; excerpts and recommendations in the response have recognisable credentials masked heuristically, so a secret in an unrecognised shape can still appear.",
    inputSchema: {
      type: "object",
      properties: {
        instanceId: {
          type: "string",
          description: "Optional AMP instance ID to diagnose.",
        },
        profileName: {
          type: "string",
          description: "Optional ServerProfile name to load paths and gameFamily from.",
        },
        gameFamily: {
          type: "string",
          enum: GAME_FAMILY_ENUM,
          description: "Optional explicit game family override.",
        },
        logContent: {
          type: "string",
          description: "Optional raw log text to analyze.",
        },
        logPath: {
          type: "string",
          description: "Optional path to a server log file on disk.",
        },
        modsDir: {
          type: "string",
          description: "Optional path to mods/plugins directory for conflict scanning.",
        },
        savePath: {
          type: "string",
          description: "Optional path to world/save directory for header integrity validation.",
        },
        configPath: {
          type: "string",
          description: "Optional path to server configuration file for validation.",
        },
        includeWarnings: {
          type: "boolean",
          description: "Include warning-level entries in log analysis (default true).",
        },
      },
    },
  },
  {
    name: "analyze_logs",
    category: "diagnostics-health",
    description:
      "Parses single or dual (client + server) logs for any game family (minecraft, steam-ue, bepinex, source-zomboid, generic-amp). The log is analysed as given; excerpts in the report have recognisable credentials masked heuristically, so a secret in an unrecognised shape can still appear.",
    inputSchema: {
      type: "object",
      properties: {
        logContent: {
          type: "string",
          description: "Raw log content to parse (single-log mode or server log in dual mode).",
        },
        logPath: {
          type: "string",
          description: "Path to a log file on disk to parse.",
        },
        clientLogContent: {
          type: "string",
          description: "Client log content for dual client+server correlation.",
        },
        clientLogPath: {
          type: "string",
          description: "Path to client log file on disk for dual client+server correlation.",
        },
        serverLogContent: {
          type: "string",
          description: "Server log content for dual client+server correlation.",
        },
        serverLogPath: {
          type: "string",
          description: "Path to server log file on disk for dual client+server correlation.",
        },
        gameFamily: {
          type: "string",
          enum: GAME_FAMILY_ENUM,
          description: "Optional game family (auto-detected from log signatures if omitted).",
        },
        includeWarnings: {
          type: "boolean",
          description: "Whether to include WARN entries in the report (default true).",
        },
      },
    },
  },
  {
    name: "stream_instance_logs",
    category: "diagnostics-health",
    description:
      "Filters and categorizes tail lines from a local log file or AMP console feed with alert pattern matching. Filtering and alert matching use the raw lines; the lines returned, and the log content of the suggested follow-up, have recognisable credentials masked heuristically, so a secret in an unrecognised shape can still appear.",
    inputSchema: {
      type: "object",
      properties: {
        logPath: {
          type: "string",
          description: "Path to a local log file to tail and filter.",
        },
        logContent: {
          type: "string",
          description: "Raw log text to filter line-by-line.",
        },
        instanceId: {
          type: "string",
          description: "AMP instance ID to pull console entries from if logPath/logContent not provided.",
        },
        gameFamily: {
          type: "string",
          enum: GAME_FAMILY_ENUM,
          description: "Optional game family hint.",
        },
        tailLines: {
          type: "number",
          description: "Maximum number of trailing lines to inspect (default 100).",
        },
        errorsOnly: {
          type: "boolean",
          description: "If true, only return ERROR/FATAL and critical alert lines.",
        },
        includeWarnings: {
          type: "boolean",
          description: "Whether to include WARN lines (default true).",
        },
        alertPatterns: {
          type: "array",
          items: { type: "string", maxLength: 256 },
          maxItems: 32,
          description: "Up to 32 alert patterns, each at most 256 characters. Only the bounded subset without grouping, alternation, or repetition operators is supported.",
        },
      },
    },
  },
  {
    name: "probe_server_health",
    category: "diagnostics-health",
    description:
      "Probes any game server using UniversalHealthProbe (a2s UDP, mineflayer/SLP TCP, Source rcon TCP, or raw tcp).",
    inputSchema: {
      type: "object",
      properties: {
        host: {
          type: "string",
          description: "Server hostname or IP address (default 127.0.0.1).",
        },
        port: {
          type: "number",
          description: "Server query, game, or RCON port.",
        },
        protocol: {
          type: "string",
          enum: ["a2s", "mineflayer", "rcon", "tcp"],
          description: "Health probe protocol to use (default 'tcp').",
        },
        rconPassword: {
          type: "string",
          description: "RCON password when protocol is 'rcon'.",
        },
        command: {
          type: "string",
          description: "Optional RCON command to execute after authentication.",
        },
        timeoutMs: {
          type: "number",
          description: "Probe timeout in milliseconds (default 3000).",
        },
      },
      required: ["port"],
    },
  },

  // ==========================================================================
  // C. Mod, Plugin & Configuration Management Tools (6)
  // ==========================================================================
  {
    name: "scan_mods_and_plugins",
    category: "mods-config",
    description:
      "Scans local and/or remote mod/plugin directories across any game family and compares parity.",
    inputSchema: {
      type: "object",
      properties: {
        modsDir: {
          type: "string",
          description: "Primary or staging directory of mods/plugins to scan.",
        },
        remoteModsDir: {
          type: "string",
          description: "Optional target/remote directory to compare parity against.",
        },
        gameFamily: {
          type: "string",
          enum: GAME_FAMILY_ENUM,
          description: "Optional game family override (auto-detected from directory contents if omitted).",
        },
      },
      required: ["modsDir"],
    },
  },
  {
    name: "detect_conflicts",
    category: "mods-config",
    description:
      "Runs adapter.detectConflicts(modsDir) for any supported game family to detect duplicate IDs, missing dependencies, mixin/harmony collisions, and corrupt archives.",
    inputSchema: {
      type: "object",
      properties: {
        modsDir: {
          type: "string",
          description: "Directory containing mods, plugins, or paks to analyze.",
        },
        gameFamily: {
          type: "string",
          enum: GAME_FAMILY_ENUM,
          description: "Optional game family override (auto-detected if omitted).",
        },
      },
      required: ["modsDir"],
    },
  },
  {
    name: "resolve_conflicts",
    category: "mods-config",
    description:
      "Runs adapter.resolveConflicts(report, policy, { dryRun }) to quarantine conflicting mods/plugins and records rollback data in ActionLedger.",
    inputSchema: {
      type: "object",
      properties: {
        modsDir: {
          type: "string",
          description: "Directory containing conflicting mods/plugins.",
        },
        policy: {
          type: "string",
          enum: [
            "keep_newest",
            "keep_oldest",
            "quarantine_all_conflicting",
            "remove_client_mods",
          ],
          description: "Conflict resolution policy to apply (default 'keep_newest').",
        },
        gameFamily: {
          type: "string",
          enum: GAME_FAMILY_ENUM,
          description: "Optional game family override.",
        },
        dryRun: {
          type: "boolean",
          description: "If true, preview file movements without modifying the filesystem.",
        },
        quarantineDir: {
          type: "string",
          description: "Optional custom quarantine directory. Must not be modsDir or one of its ancestors, and must not overlap a configured profile's directories; it is locked for the duration of the call.",
        },
        instanceId: {
          type: "string",
          description: "Optional AMP instance ID. Takes that instance's operation lock and is recorded in the ledger. Inferred when modsDir belongs to a configured local-transport profile; a contradicting value is rejected.",
        },
      },
      required: ["modsDir"],
    },
  },
  {
    name: "check_mod_updates",
    category: "mods-config",
    description:
      "Checks Modrinth, Thunderstore, uMod, or Steam Workshop for available mod/plugin updates. Every mod is reported with a status (ok, unknown, error); only 'ok' results are verified, and a mod that is unknown to the registry or whose lookup failed is never reported as up to date.",
    inputSchema: {
      type: "object",
      properties: {
        modsDir: {
          type: "string",
          description: "Directory of installed mods/plugins to scan for updates.",
        },
        mods: {
          type: "array",
          items: { type: "object" },
          description: "Optional pre-scanned ModOrPluginMetadata array.",
        },
        gameFamily: {
          type: "string",
          enum: GAME_FAMILY_ENUM,
          description: "Optional game family override.",
        },
        gameVersion: {
          type: "string",
          description: "Optional target game version filter (e.g., '1.20.1').",
        },
      },
    },
  },
  {
    name: "inspect_config",
    category: "mods-config",
    description:
      "Parses and validates any server config file (.properties, .ini, .toml, .yaml, .json, .xml, .lua) via adapter.validateConfig and ConfigEngine. Values of secret-bearing keys (passwords, tokens, keys, and scalar auth, authorization, bearer, cookie, dsn and webhook values) and raw syntax-error excerpts are redacted, and so are recognisable credentials inside other values (URL passwords, bearer and JSON web tokens, chat-service webhook URLs, signed query values, name=value pairs). Redaction goes by key name and value shape: a secret under a neutral key in an unrecognised shape is returned as stored. An object under auth or webhook keeps its ordinary children. valid means no Critical, High or Medium issue.",
    inputSchema: {
      type: "object",
      properties: {
        filePath: {
          type: "string",
          description: "Path to the configuration file on disk (or virtual filename when content is provided).",
        },
        content: {
          type: "string",
          description: "Optional raw configuration content (if omitted, read from filePath).",
        },
        gameFamily: {
          type: "string",
          enum: GAME_FAMILY_ENUM,
          description: "Optional game family for domain-specific validation rules.",
        },
      },
      required: ["filePath"],
    },
  },
  {
    name: "patch_config",
    category: "mods-config",
    description:
      "Patches supported configuration syntax with encrypted rollback snapshots. Persistent snapshots require AMP_CREDENTIALS_SECRET; results contain changed keys and validation, never configuration values.",
    inputSchema: {
      type: "object",
      properties: {
        filePath: {
          type: "string",
          description: "Path to the configuration file to patch.",
        },
        updates: {
          type: "object",
          description: "Key-value pairs to format-awarely patch into the configuration file.",
        },
        format: {
          type: "string",
          enum: ["properties", "ini", "toml", "yaml", "json", "xml", "lua"],
          description: "Optional configuration format override.",
        },
        gameFamily: {
          type: "string",
          enum: GAME_FAMILY_ENUM,
          description: "Optional game family for post-patch validation.",
        },
        dryRun: {
          type: "boolean",
          description: "If true, compute and validate the patched config without writing to disk.",
        },
        instanceId: {
          type: "string",
          description: "Optional AMP instance ID. Takes that instance's operation lock and is recorded in the ledger. Inferred when filePath belongs to a configured local-transport profile; a contradicting value is rejected.",
        },
      },
      required: ["filePath", "updates"],
    },
  },

  // ==========================================================================
  // D. Save Backup, Delta Sync & Transactional Deployment Tools (4)
  // ==========================================================================
  {
    name: "backup_save",
    category: "backup-sync-deploy",
    description:
      "Creates a SHA256-verified archive (.tar.gz + .manifest.json) of any game's save/world directory via SaveBackupManager.",
    inputSchema: {
      type: "object",
      properties: {
        sourcePath: {
          type: "string",
          description: "Path to the world or save directory/file to back up.",
        },
        backupDir: {
          type: "string",
          description: "Optional destination directory for backup archives and manifests.",
        },
        gameFamily: {
          type: "string",
          enum: GAME_FAMILY_ENUM,
          description: "Optional game family (auto-detected from save files if omitted).",
        },
        worldOrSaveName: {
          type: "string",
          description: "Optional world or save name label.",
        },
        description: {
          type: "string",
          description: "Optional human-readable backup description.",
        },
        instanceId: {
          type: "string",
          description: "Optional AMP instance ID. Takes that instance's operation lock and is recorded in the ledger. Inferred when sourcePath belongs to a configured local-transport profile; a contradicting value is rejected.",
        },
      },
      required: ["sourcePath"],
    },
  },
  {
    name: "restore_save",
    category: "backup-sync-deploy",
    description:
      "Restores and verifies cryptographic SHA256 integrity of a save/world backup via SaveBackupManager. targetPath is a local or mounted path: this tool does not restore a directory inside an AMP instance's virtual file system. When an AMP client is configured and targetPath belongs to one or more configured profiles bound to an AMP instance, two conditions apply. First, for a real call and a dry run alike, the amp.apiUrl of every such profile must name the controller the configured client talks to (same scheme, host, port and path; a URL that carries a query or fragment is not usable on either side): on a mismatch or an unusable URL the call fails without querying any instance state and without proposing a stop. Second, once that holds, every owning instance must be Stopped or Failed: a real restore is refused while one is not, and a dry run still verifies the backup and reports the running instance as a warning. With no AMP client configured no instance state can be read, and neither condition is checked.",
    inputSchema: {
      type: "object",
      properties: {
        backupIdOrPath: {
          type: "string",
          description: "Backup ID, .manifest.json path, or .tar.gz archive path to restore.",
        },
        targetPath: {
          type: "string",
          description: "Target save/world directory to extract the backup into.",
        },
        backupDir: {
          type: "string",
          description: "Optional backup directory when resolving by backupId.",
        },
        verifyFirst: {
          type: "boolean",
          description: "Required integrity verification. Only true is supported.",
        },
        cleanTarget: {
          type: "boolean",
          description: "Atomically replace the target after verification. Only true is supported; previous data is retained.",
        },
        dryRun: {
          type: "boolean",
          description: "If true, verify backup integrity without modifying targetPath.",
        },
        instanceId: {
          type: "string",
          description: "Optional AMP instance ID. Takes that instance's operation lock and is recorded in the ledger. Inferred when targetPath belongs to a configured local-transport profile; a contradicting value is rejected.",
        },
      },
      required: ["backupIdOrPath", "targetPath"],
    },
  },
  {
    name: "sync_files",
    category: "backup-sync-deploy",
    description:
      "Computes and executes a SHA256 DeltaSyncPlan between staging and target directories via DeltaSyncEngine.",
    inputSchema: {
      type: "object",
      properties: {
        sourceDir: {
          type: "string",
          description: "Source/staging directory path.",
        },
        targetDir: {
          type: "string",
          description: "Target/remote directory path.",
        },
        dryRun: {
          type: "boolean",
          description: "If true, compute the SHA256 delta plan without copying or deleting files.",
        },
        deleteOrphans: {
          type: "boolean",
          description: "Whether to delete files in targetDir not present in sourceDir (default true).",
        },
        excludePatterns: {
          type: "array",
          items: { type: "string", maxLength: 256 },
          maxItems: 32,
          description: "Up to 32 exclude patterns, each at most 256 characters, matched against the relative path and the file name. Only the bounded regex subset without grouping, alternation, or repetition operators is supported (for example '\\.bak$' or '^cache/').",
        },
        instanceId: {
          type: "string",
          description: "Optional AMP instance ID. Selects the instance for AMP file transport, takes that instance's operation lock and is recorded in the ledger. Inferred when targetDir belongs to a configured local-transport profile; a contradicting value is rejected.",
        },
      },
      required: ["sourceDir", "targetDir"],
    },
  },
  {
    name: "deploy_pipeline",
    category: "backup-sync-deploy",
    description:
      "Runs the 7-stage transactional deployment pipeline (DeploymentPipeline) with automatic rollback on failure. Exactly one call shape is required: (1) profileName of a configured ServerProfile; (2) an inline profile object; (3) ad-hoc transport + stagingModsDir + remoteModsDir, which is unmanaged (no AMP stop, no health probe). The active profile is never used implicitly, and ad-hoc or inline targets that overlap a configured profile are refused.",
    inputSchema: {
      type: "object",
      properties: {
        profileName: {
          type: "string",
          description: "Name of a configured ServerProfile to deploy. Must exist; cannot be combined with profile.",
        },
        profile: {
          type: "object",
          description: "Inline ServerProfile configuration object. Cannot be combined with profileName; paths are used literally (no variable expansion).",
        },
        stagingModsDir: {
          type: "string",
          description: "Local staging mods directory. Required for an ad-hoc call; otherwise overrides the profile's staging directory. Used literally (no variable expansion).",
        },
        remoteModsDir: {
          type: "string",
          description: "Target mods directory. Required for an ad-hoc call. Cannot override a configured profile that is bound to an AMP instance.",
        },
        savePath: {
          type: "string",
          description: "World/save directory to snapshot before deployment. Cannot override a configured profile that is bound to an AMP instance.",
        },
        backupDir: {
          type: "string",
          description: "Optional override for backup archive output directory.",
        },
        gameFamily: {
          type: "string",
          enum: GAME_FAMILY_ENUM,
          description: "Optional game family override.",
        },
        dryRun: {
          type: "boolean",
          description: "If true, execute pipeline in dry-run mode without mutating target files.",
        },
        autoResolveConflicts: {
          type: "boolean",
          description: "If true, automatically resolve detected staging conflicts before syncing.",
        },
        conflictPolicy: {
          type: "string",
          enum: [
            "keep_newest",
            "keep_oldest",
            "quarantine_all_conflicting",
            "remove_client_mods",
          ],
          description: "Conflict resolution policy when autoResolveConflicts is enabled.",
        },
        skipHealthProbe: {
          type: "boolean",
          description: "If true, skip post-deployment network health probing.",
        },
      },
    },
  },

  // ==========================================================================
  // E. Automated Testing, Bisection & Audit Ledger Tools (4)
  // ==========================================================================
  {
    name: "bisect_crashing_mods",
    category: "testing-audit",
    description:
      "Inspects static hints by default. Runtime mode uses an explicit local/mounted staging profile, real AMP lifecycle and health observations, restores saves between trials and restores original files afterward.",
    inputSchema: {
      type: "object",
      properties: {
        modsDir: {
          type: "string",
          description: "Directory containing candidate mods/plugins to bisect.",
        },
        candidateFiles: {
          type: "array",
          items: { type: "string" },
          description: "Optional explicit list of candidate mod/plugin filenames to bisect.",
        },
        crashingModHint: {
          type: "string",
          description: "Optional hint of a suspected crashing mod filename or ID.",
        },
        gameFamily: {
          type: "string",
          enum: GAME_FAMILY_ENUM,
          description: "Optional game family override.",
        },
        suspectMods: {
          type: "array",
          items: { type: "string" },
          description: "Optional suspect mod IDs or filenames. They are resolved to files in modsDir (by filename, then by scanned mod ID) and limit the candidates; entries that match no file are reported as unresolved and used only as a name hint. Ignored when candidateFiles is given.",
        },
        crashingMods: {
          type: "array",
          items: { type: "string" },
          description:
            "Legacy hint alias: only the first filename is used as a static suspicion, never runtime evidence.",
        },
        logPath: {
          type: "string",
          description: "Reserved legacy parameter; runtime mode reads fresh AMP console messages instead of this path.",
        },
        dryRun: {
          type: "boolean",
          description: "If true, preview candidate selection without testing or moving files.",
        },
      },
      required: ["modsDir"],
    },
  },
  {
    name: "cross_version_check",
    category: "testing-audit",
    description:
      "Evaluates declared game-version constraints. Null means unknown; metadata compatibility is not runtime verification.",
    inputSchema: {
      type: "object",
      properties: {
        modsDir: {
          type: "string",
          description: "Directory of installed mods/plugins to evaluate.",
        },
        targetVersions: {
          type: "array",
          items: { type: "string" },
          description: "Target game versions to check compatibility against (e.g., ['1.20.1', '1.21.1']).",
        },
        gameFamily: {
          type: "string",
          enum: GAME_FAMILY_ENUM,
          description: "Optional game family override.",
        },
      },
      required: ["modsDir"],
    },
  },
  {
    name: "get_action_history",
    category: "testing-audit",
    description:
      "Queries the persistent ActionLedger audit history by last, type, status, instanceId, or gameFamily.",
    inputSchema: {
      type: "object",
      properties: {
        last: {
          type: "number",
          description: "Maximum number of recent actions to return (default 20).",
        },
        type: {
          type: "string",
          enum: [
            "diagnose",
            "remediate",
            "deploy",
            "backup",
            "restore",
            "sync",
            "config_patch",
            "instance_control",
            "rollback",
            "test",
          ],
          description: "Optional filter by ActionType.",
        },
        status: {
          type: "string",
          enum: ["success", "failure", "pending", "rolled_back"],
          description: "Optional filter by ActionStatus.",
        },
        instanceId: {
          type: "string",
          description: "Optional filter by AMP instance ID.",
        },
        gameFamily: {
          type: "string",
          enum: GAME_FAMILY_ENUM,
          description: "Optional filter by gameFamily.",
        },
      },
    },
  },
  {
    name: "rollback_action",
    category: "testing-audit",
    description:
      "Rolls back a previous action by actionId (restoring save backups, un-quarantining mods, reverting config patches, or recovering a local or AMP deployment from its own snapshots). For a deployment the scope depends on how it ended: a completed deployment gets only its mods directory back and its save/world is left as it is now, with no option here to restore it; an interrupted or failed deployment gets back every target it had started to change, which can include the save/world, and an AMP rollback that was itself interrupted resumes with its recorded scope. To also return the world of a completed local deployment, use restore_save with the archive recorded in the action; restore_save cannot restore an AMP virtual directory, where returning the world is an operator-led procedure that this server does not automate and that has not been verified against a live controller. A dry run reports whether the action can be rolled back at all and, for a deployment, states that scope. Rolling back a save backup that is still reversible, and whose target path belongs to one or more configured profiles bound to an AMP instance, is subject to the same two conditions as restore_save when an AMP client is configured: for a real call and a dry run alike, the amp.apiUrl of every such profile must name the configured client's controller (a URL that carries a query or fragment is not usable on either side), and on a mismatch or an unusable URL the call fails without querying any instance state and without proposing a stop; once that holds, every owning instance must be Stopped or Failed, which a real rollback enforces by refusing and a dry run reports as a warning. With no AMP client configured neither condition is checked.",
    inputSchema: {
      type: "object",
      properties: {
        actionId: {
          type: "string",
          description: "Unique actionId from ActionLedger to roll back.",
        },
        dryRun: {
          type: "boolean",
          description: "If true, preview the rollback without modifying files; the result is not ok when the action is not reversible (already rolled back, no rollback data). For a deployment the preview states which targets the real call restores.",
        },
      },
      required: ["actionId"],
    },
  },
];

MCP_TOOL_DEFINITIONS.push(
  {
    name: "amp_api_catalog", category: "native-amp",
    description: "Browse the bundled AMP operation catalog offline. Supply an exact operation to get the native parameter names, types, optional fields, enum values, return type, route and execution policy.",
    inputSchema: { type: "object", properties: {
      operation: { type: "string", enum: [...AMP_OPERATIONS], "x-mcp-header": "Operation" },
      contract: { type: "string", enum: [...AMP_CONTRACT_PROFILES], default: "bundled", description: "Select the parameter signatures to inspect." },
      module: { type: "string", enum: [...new Set(AMP_OPERATIONS.map(operation => operation.split('/')[0]))] },
      area: { type: "string", enum: [...NATIVE_AREAS] },
      access: { type: "string", enum: ["read", "restricted", "write", "client"] },
    } },
  },
  {
    name: "amp_api_call", category: "native-amp",
    description: "Validate one declared AMP operation offline by default. Use amp_api_catalog for the parameter contract. To execute, set dryRun to false. Writes need a launcher grant and confirm equal to the exact operation name. Client-only methods cannot execute here. Never supply secrets.",
    inputSchema: { type: "object", properties: {
      operation: { type: "string", enum: [...AMP_OPERATIONS], "x-mcp-header": "Operation" },
      contract: { type: "string", enum: [...AMP_CONTRACT_PROFILES], default: "bundled", description: "Explicit signature selection from the catalog. Does not grant access." },
      parameters: { type: "object", description: "Case-sensitive named parameters declared for this operation. Omit for no-argument methods." },
      instanceId: { type: "string", minLength: 1, maxLength: 256, description: "Optional ADS instance route for supported methods. Omit to address the configured controller." },
      dryRun: { type: "boolean", default: true },
      confirm: { type: "string", description: "Repeat the exact Module/Method name for an authorized write only." },
    }, required: ["operation"] },
  },
);

const profileSchema = MCP_TOOL_DEFINITIONS.find(t => t.name === "deploy_pipeline")!.inputSchema.properties.profile;
profileSchema.required = ["profileName", "gameFamily", "paths"];
profileSchema.properties = {
  profileName: { type: "string", minLength: 1 }, displayName: { type: "string" },
  gameFamily: { type: "string", enum: GAME_FAMILY_ENUM }, enabled: { type: "boolean" },
  transport: { type: "string", enum: ["local", "amp"] },
  purpose: { type: "string", enum: ["staging", "production"] },
  healthProbe: { type: "object", required: ["host", "port"], additionalProperties: false, properties: { host: { type: "string", minLength: 1 }, port: { type: "integer", minimum: 1, maximum: 65535 }, protocol: { type: "string", enum: ["tcp", "mineflayer", "a2s", "rcon"] }, rconPort: { type: "integer", minimum: 1, maximum: 65535 }, rconPasswordEnv: { type: "string", pattern: "^[A-Za-z_][A-Za-z0-9_]*$" } } },
  amp: { type: "object", required: ["instanceId"], properties: { instanceId: { type: "string", minLength: 1 }, apiUrl: { type: "string" } } },
  paths: { type: "object", properties: Object.fromEntries(["localStagingMods", "remoteMods", "remoteSavePath", "remoteLogsPath", "localBackupDir"].map(key => [key, { type: "string", minLength: 1 }])) },
};
for (const field of ["verifyFirst", "cleanTarget"]) MCP_TOOL_DEFINITIONS.find(t => t.name === "restore_save")!.inputSchema.properties[field].const = true;

const bisectSchema = MCP_TOOL_DEFINITIONS.find(t => t.name === "bisect_crashing_mods")!.inputSchema;
Object.assign(bisectSchema.properties, {
  mode: { type: "string", enum: ["static", "runtime"], description: "Runtime mode requires a configured disposable staging profile." },
  profileName: { type: "string", minLength: 1 },
  crashSignature: { type: "string", minLength: 1, maxLength: 500, description: "Literal expected crash text in new AMP console messages; unrelated failures are inconclusive." },
  maxIterations: { type: "integer", minimum: 1, maximum: 64 },
  startupTimeoutMs: { type: "integer", minimum: 1000, maximum: 600000 },
  observationMs: { type: "integer", minimum: 1000, maximum: 120000 },
});

// Transport and numeric constraints are enforced by the runtime dispatcher.
MCP_TOOL_DEFINITIONS.find(t => t.name === "deploy_pipeline")!.inputSchema.properties.transport = { type: "string", enum: ["local", "amp"], description: "Explicit transport. Local/mounted files or AMP verified directory replacement with recovery archives. Required for an ad-hoc call; may not differ from a configured profile's transport." };
MCP_TOOL_DEFINITIONS.find(t => t.name === "sync_files")!.inputSchema.properties.useAmpFileManager = { type: "boolean" };
for (const tool of MCP_TOOL_DEFINITIONS) {
  tool.inputSchema.additionalProperties = false;
  for (const [name, schema] of Object.entries(tool.inputSchema.properties)) {
    if (schema.type === "number" && ["port", "portNumber", "limit", "tailLines", "last", "timeoutMs"].includes(name)) {
      schema.type = "integer"; schema.minimum = 1;
      if (name === "port" || name === "portNumber") schema.maximum = 65535;
    }
    if (schema.type === "array") schema.maxItems ??= 10000;
    if (schema.type === "string" && tool.inputSchema.required?.includes(name)) schema.minLength = 1;
  }
}

/**
 * Canonical 4 MCP Resources exposed by @amp-manager/mcp-server.
 */
export const MCP_RESOURCE_DEFINITIONS: McpResourceDefinition[] = [
  {
    uri: "amp://instances",
    name: "AMP Fleet Instances Inventory",
    description:
      "Live JSON inventory of all CubeCoders AMP instances across targets with resolved IGameAdapter IDs and metrics.",
    mimeType: "application/json",
  },
  {
    uri: "amp://adapters",
    name: "Registered Game Adapters & Capabilities",
    description:
      "Registered IGameAdapter implementations, supported AMP modules, and multi-game diagnostic capabilities.",
    mimeType: "application/json",
  },
  {
    uri: "amp://profiles",
    name: "Configured Server Profiles",
    description:
      "Configured ServerProfile entries with expanded staging, remote, save, backup, and config paths.",
    mimeType: "application/json",
  },
  {
    uri: "amp://history",
    name: "Action Audit Ledger History",
    description:
      "Recent transactional operations recorded in ActionLedger including rollback metadata.",
    mimeType: "application/json",
  },
];

/**
 * Canonical 4 MCP Agent Workflow Prompts exposed by @amp-manager/mcp-server.
 */
export const MCP_PROMPT_DEFINITIONS: McpPromptDefinition[] = [
  {
    name: "triage-crash",
    description:
      "Guided multi-step workflow to diagnose a crashing AMP server instance, isolate root causes, and apply reversible remediation.",
    arguments: [
      {
        name: "instanceId",
        description: "AMP instance ID or name experiencing crashes.",
        required: false,
      },
      {
        name: "gameFamily",
        description: "Game family (minecraft, steam-ue, bepinex, source-zomboid, generic-amp).",
        required: false,
      },
      {
        name: "logPath",
        description: "Optional path to the crash or server log file.",
        required: false,
      },
      {
        name: "modsDir",
        description: "Optional path to the server mods/plugins directory.",
        required: false,
      },
    ],
  },
  {
    name: "safe-mod-upgrade",
    description:
      "Transactional workflow to check mod updates, validate cross-version compatibility, back up the world save, and deploy safely.",
    arguments: [
      {
        name: "profileName",
        description: "Target ServerProfile name.",
        required: false,
      },
      {
        name: "modsDir",
        description: "Directory containing installed mods/plugins.",
        required: false,
      },
      {
        name: "targetVersion",
        description: "Target game version to upgrade to.",
        required: false,
      },
    ],
  },
  {
    name: "clone-staging-to-prod",
    description:
      "Zero-data-loss workflow to verify staging mods/configs, take a verified save snapshot, and run the 7-stage deployment pipeline.",
    arguments: [
      {
        name: "profileName",
        description: "Production ServerProfile name.",
        required: false,
      },
      {
        name: "stagingModsDir",
        description: "Local staging mods directory path.",
        required: false,
      },
      {
        name: "remoteModsDir",
        description: "Production target mods directory path.",
        required: false,
      },
    ],
  },
  {
    name: "tune-server-performance",
    description:
      "Telemetry and configuration workflow to inspect live TPS/FPS/RAM metrics, audit server configuration files, and apply format-aware tuning patches.",
    arguments: [
      {
        name: "instanceId",
        description: "Target AMP instance ID.",
        required: false,
      },
      {
        name: "configPath",
        description: "Path to the server configuration file to inspect and tune.",
        required: false,
      },
      {
        name: "gameFamily",
        description: "Game family (minecraft, steam-ue, bepinex, source-zomboid, generic-amp).",
        required: false,
      },
    ],
  },
];

/**
 * Generates structured MCP prompt messages for the 4 built-in agent workflows.
 */
export function buildWorkflowPromptMessages(
  name: string,
  args: Record<string, string> = {}
): { description: string; messages: McpPromptMessage[] } {
  const def = MCP_PROMPT_DEFINITIONS.find((p) => p.name === name);
  if (!def) {
    throw new Error(`Unknown MCP prompt '${name}'. Available prompts: ${MCP_PROMPT_DEFINITIONS.map((p) => p.name).join(", ")}`);
  }

  switch (name) {
    case "triage-crash": {
      // Only arguments the caller supplied are emitted: a placeholder would be passed to the tool verbatim.
      const supplied = (["instanceId", "gameFamily", "logPath", "modsDir"] as const)
        .filter((key) => typeof args[key] === "string" && args[key].trim().length > 0)
        .map((key) => `${key}="${args[key]}"`);
      const missing = (["instanceId", "logPath", "modsDir"] as const).filter(
        (key) => !(typeof args[key] === "string" && args[key].trim().length > 0)
      );
      return {
        description: def.description,
        messages: [
          {
            role: "user",
            content: {
              type: "text",
              text: [
                args.instanceId
                  ? `Please triage and remediate the server crash on AMP instance '${args.instanceId}'${args.gameFamily ? ` (gameFamily: ${args.gameFamily})` : ""}.`
                  : `Please triage and remediate the server crash${args.gameFamily ? ` (gameFamily: ${args.gameFamily})` : ""}.`,
                `Follow this strict Agent-First workflow:`,
                `1. Call \`diagnose_instance\`${supplied.length > 0 ? ` with ${supplied.join(", ")}` : ""}.${missing.length > 0 ? ` First establish the real ${missing.join(", ")} (for example via \`amp_list_instances\` or the amp://profiles resource) and add what applies; omit gameFamily to let it be detected.` : ""}`,
                `2. If log root causes or mod conflicts are detected, inspect the details via \`analyze_logs\` and \`detect_conflicts\`.`,
                `3. Always preview any remediation first with \`resolve_conflicts\` (dryRun: true) before executing changes.`,
                `4. If the crash culprit remains ambiguous among multiple mods, run \`bisect_crashing_mods\` for O(log N) binary-search isolation.`,
                `5. If any remediation causes regressions, immediately revert using \`rollback_action\` with the returned actionId.`,
              ].join("\n"),
            },
          },
        ],
      };
    }

    case "safe-mod-upgrade": {
      const profile = args.profileName?.trim() || undefined;
      const modsDir = args.modsDir?.trim() || undefined;
      const targetVer = args.targetVersion?.trim() || undefined;
      const modsArg = modsDir ? `modsDir="${modsDir}"` : "the profile's staging mods directory (see the amp://profiles resource)";
      return {
        description: def.description,
        messages: [
          {
            role: "user",
            content: {
              type: "text",
              text: [
                `Execute a safe mod/plugin upgrade workflow${profile ? ` for profile '${profile}'` : ""}${targetVer ? ` targeting game version '${targetVer}'` : ""}:`,
                `1. Call \`check_mod_updates\` and \`cross_version_check\` on ${modsArg}${targetVer ? ` with targetVersions=["${targetVer}"]` : ""}.`,
                `2. Call \`detect_conflicts\` on ${modsArg} to ensure no missing dependencies or duplicate IDs exist.`,
                `3. Create a cryptographic world save backup using \`backup_save\` before applying any updates.`,
                profile
                  ? `4. Run \`deploy_pipeline\` with profileName="${profile}" and dryRun=true. Review the result; repeat with dryRun=false only after the preview succeeded and the operator approved it.`
                  : `4. Choose the target profile explicitly (list them with the amp://profiles resource; never rely on an implicit default), then run \`deploy_pipeline\` with that profileName and dryRun=true. Repeat with dryRun=false only after the preview succeeded and the operator approved it.`,
              ].join("\n"),
            },
          },
        ],
      };
    }

    case "clone-staging-to-prod": {
      const profile = args.profileName?.trim() || undefined;
      const staging = args.stagingModsDir?.trim() || undefined;
      const remote = args.remoteModsDir?.trim() || undefined;
      const dirs = staging && remote ? undefined : "the profile's staging and target mods directories (see the amp://profiles resource)";
      return {
        description: def.description,
        messages: [
          {
            role: "user",
            content: {
              type: "text",
              text: [
                `Clone and synchronize the staging environment to ${profile ? `production profile '${profile}'` : "the production profile"}:`,
                dirs
                  ? `1. Call \`scan_mods_and_plugins\` with ${dirs} as modsDir and remoteModsDir to inspect parity.`
                  : `1. Call \`scan_mods_and_plugins\` with modsDir="${staging}" and remoteModsDir="${remote}" to inspect parity.`,
                dirs
                  ? `2. Call \`sync_files\` with the same sourceDir and targetDir and dryRun=true to review the SHA256 DeltaSyncPlan.`
                  : `2. Call \`sync_files\` with sourceDir="${staging}", targetDir="${remote}", dryRun=true to review the SHA256 DeltaSyncPlan.`,
                profile
                  ? `3. Run \`deploy_pipeline\` with profileName="${profile}" and dryRun=true. Only after the preview succeeded and the operator approved it, repeat with dryRun=false so the world save is backed up, the AMP instance is cleanly stopped, files are delta-synced, and health is probed with automatic rollback on failure.`
                  : `3. Choose the production profile explicitly (list them with the amp://profiles resource; never rely on an implicit default), then run \`deploy_pipeline\` with that profileName and dryRun=true. Only after the preview succeeded and the operator approved it, repeat with dryRun=false.`,
              ].join("\n"),
            },
          },
        ],
      };
    }

    case "tune-server-performance": {
      const instanceId = args.instanceId?.trim() || undefined;
      const configPath = args.configPath?.trim() || undefined;
      const family = args.gameFamily?.trim() || undefined;
      return {
        description: def.description,
        messages: [
          {
            role: "user",
            content: {
              type: "text",
              text: [
                `Audit and tune server performance${instanceId ? ` for AMP instance '${instanceId}'` : ""}${family ? ` (gameFamily: ${family})` : ""}:`,
                instanceId
                  ? `1. Call \`amp_instance_status\` (instanceId="${instanceId}") and \`probe_server_health\` to baseline CPU, RAM, active players, and TPS/FPS.`
                  : `1. Identify the instance with \`amp_list_instances\`, then call \`amp_instance_status\` with its instanceId and \`probe_server_health\` to baseline CPU, RAM, active players, and TPS/FPS.`,
                `2. Call \`inspect_config\` on ${configPath ? `filePath="${configPath}"` : "the instance's configuration file"}${family ? ` (gameFamily="${family}")` : ""} to validate current settings and identify suboptimal parameters.`,
                `3. Call \`patch_config\` with dryRun=true to preview format-aware tuning updates (e.g. view-distance, simulation-distance, tick rate, or net tick rate).`,
                `4. Apply \`patch_config\` with dryRun=false (which automatically snapshots the original file in ActionLedger) and restart via \`amp_control_instance\`.`,
              ].join("\n"),
            },
          },
        ],
      };
    }

    default:
      throw new Error(`Unknown MCP prompt '${name}'.`);
  }
}
