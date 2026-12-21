/**
 * @amp-manager/types
 *
 * Canonical domain models, AMP API contracts, pluggable GameAdapter interfaces,
 * and Agent-First MCP response envelopes for AMP Manager v4.0.
 */

// ============================================================================
// 1. AMP INSTANCE & CONTROL PLANE MODELS
// ============================================================================

export type AmpAppState =
  | "Undefined"
  | "Stopped"
  | "PreStart"
  | "Configuring"
  | "Starting"
  | "Ready"
  | "Restarting"
  | "Stopping"
  | "PreparingForSleep"
  | "Sleeping"
  | "Waiting"
  | "Updating"
  | "Installing"
  | "AwaitingUserInput"
  | "Offline"
  | "Failed"
  | "Suspended"
  | "Maintainence"
  | "Indeterminate";

export type GameFamilyId =
  | "minecraft"
  | "steam-ue"
  | "bepinex"
  | "source-zomboid"
  | "generic-amp";

export interface AmpMetricInfo {
  rawValue: number;
  maxValue: number;
  percent: number;
  units: string;
}

export interface AmpInstance {
  instanceId: string;
  targetId: string;
  instanceName: string;
  friendlyName: string;
  module: string;
  moduleDisplayName?: string;
  applicationName?: string;
  appState: AmpAppState;
  running: boolean;
  ip: string;
  port: number;
  sftpPort?: number;
  version?: string;
  metrics?: {
    cpuUsage?: AmpMetricInfo;
    memoryUsage?: AmpMetricInfo;
    activeUsers?: AmpMetricInfo;
    tpsOrFps?: AmpMetricInfo;
  };
}

export interface AmpConsoleEntry {
  timestamp: string;
  source: string;
  type: string;
  contents: string;
}

export interface AmpConsoleUpdate {
  entries: AmpConsoleEntry[];
  lastTimestamp?: string;
}

export interface AmpBackupItem {
  id: string;
  title: string;
  description: string;
  createdAt: string;
  /** Size of the stored archive when the plugin supplies it. */
  sizeBytes: number;
  /** Uncompressed input size on newer AMP managers. */
  totalSizeBytes?: number;
  compressedSizeBytes?: number;
  storedLocally?: boolean;
  sticky: boolean;
  remote: boolean;
}

const ampLinkFields = ["IsSymlink", "IsSymbolicLink", "IsLink", "LinkTarget",
  "isSymlink", "isSymbolicLink", "isLink", "linkTarget"] as const;

export type AmpFileLinkFields = Partial<Record<typeof ampLinkFields[number], unknown>>;

/** A positive signal in any supported field wins, even if another field says false. */
export function isAmpFileLink(entry: AmpFileLinkFields): boolean {
  return ampLinkFields.some(field => Boolean(entry[field]));
}

export interface AmpFileEntry {
  /** Normalized link hint. The API's link target itself is never copied. */
  IsSymlink?: boolean;
  Filename: string;
  IsDirectory: boolean;
  SizeBytes: number;
  Modified: string;
  VirtualPath: string;
}

export interface AmpScheduleTrigger {
  id: string;
  description: string;
  type: "interval" | "cron" | "event";
  /** Null when the manager supplies no enable flag. */
  enabled: boolean | null;
  tasks: string[];
}

export interface CreateAmpInstanceOptions {
  targetAdsInstance?: string;
  module: string;
  instanceName: string;
  friendlyName: string;
  ipBinding?: string;
  portNumber: number;
  licenceKey?: string;
  adminUsername?: string;
  adminPassword?: string;
  provisionSettings?: Record<string, string>;
  startOnBoot?: boolean;
}

// ============================================================================
// 2. DIAGNOSTICS, LOG ANALYSIS & HEALTH PROBES
// ============================================================================

export type DiagnosticSeverity = "Critical" | "High" | "Medium" | "Low" | "Info";

export type ErrorCategory =
  | "Mixin"
  | "Dependency"
  | "ClassLoading"
  | "Recipe"
  | "Tag"
  | "Config"
  | "Network"
  | "NativeCrash"
  | "SaveCorruption"
  | "OutOfMemory"
  | "PortBinding"
  | "SteamCMD"
  | "HarmonyPatch"
  | "WorkshopSync"
  | "PluginCompile"
  | "Unknown";

export interface ParsedLogEntry {
  timestamp: string;
  thread?: string;
  level: "FATAL" | "ERROR" | "WARN" | "INFO" | "DEBUG";
  source: string;
  message: string;
  stackTrace?: string;
  category: ErrorCategory;
  severity: DiagnosticSeverity;
  lineNumber?: number;
}

export interface RootCauseAnalysis {
  category: ErrorCategory;
  severity: DiagnosticSeverity;
  errorCount: number;
  affectedModsOrPlugins: string[];
  description: string;
  sampleMessages: string[];
  suggestedSolutions: string[];
  priority: number;
}

export interface LogAnalysisReport {
  logPath: string;
  gameFamily: GameFamilyId;
  generatedAt: string;
  totalLines: number;
  entries: ParsedLogEntry[];
  rootCauses: RootCauseAnalysis[];
  summary: {
    totalErrors: number;
    totalWarnings: number;
    criticalIssues: number;
    highPriorityIssues: number;
    mediumPriorityIssues: number;
    requiresImmediateAction: boolean;
  };
}

export interface ServerHealthProbeResult {
  online: boolean;
  protocol: "a2s" | "mineflayer" | "rcon" | "tcp" | "amp-api";
  host: string;
  port: number;
  latencyMs: number;
  serverName?: string;
  map?: string;
  gameMode?: string;
  version?: string;
  playersOnline?: number;
  maxPlayers?: number;
  playerList?: string[];
  rconAuthenticated?: boolean;
  details?: Record<string, unknown>;
  error?: string;
}

// ============================================================================
// 3. MODS, PLUGINS, CONFLICTS & CONFIG ENGINE
// ============================================================================

export type ModEnvironment = "client_only" | "server_only" | "both" | "unknown";

export interface ModOrPluginMetadata {
  id: string;
  name: string;
  version: string;
  fileName: string;
  filePath: string;
  sizeBytes: number;
  sha256: string;
  sha512?: string;
  loader:
    | "forge"
    | "neoforge"
    | "fabric"
    | "quilt"
    | "paper"
    | "bepinex"
    | "oxide"
    | "carbon"
    | "steam-workshop"
    | "ue-pak"
    | "zomboid"
    | "factorio"
    | "generic";
  environment: ModEnvironment;
  dependencies: Array<{
    modId: string;
    versionRange?: string;
    mandatory: boolean;
    /** True when the dependency declares an explicit incompatibility (e.g. NeoForge type="incompatible"). */
    incompatible?: boolean;
    /** Physical side the dependency applies to. Absent means both sides. */
    side?: "client" | "server" | "both";
  }>;
  /**
   * Additional mod IDs this file satisfies besides `id`: declared aliases (`provides`),
   * further mods declared in the same file, and mods bundled as nested archives (Jar-in-Jar).
   * These satisfy dependencies but are never duplicate or quarantine candidates on their own.
   */
  providedMods?: Array<{
    id: string;
    version: string;
    source: "provides" | "bundled_mod" | "nested_jar";
  }>;
  mixins?: string[];
  mixinTargets?: string[];
  authors?: string[];
}

export type ConflictType =
  | "duplicate_id"
  | "version_mismatch"
  | "missing_dependency"
  | "mixin_collision"
  | "client_only_on_server"
  | "harmony_collision"
  | "load_order"
  | "corrupt_archive"
  /** The file could not be inspected (over a resource budget or an unsupported format). Not a defect. */
  | "not_inspected";

export interface ModConflict {
  id: string;
  type: ConflictType;
  severity: DiagnosticSeverity;
  modIds: string[];
  files: string[];
  description: string;
  recommendedAction: "keep_newest" | "keep_oldest" | "remove_client_mod" | "install_dependency" | "update_dependency" | "quarantine" | "reorder" | "none";
  targetFileToQuarantine?: string;
  missingDependencyId?: string;
}

export interface ConflictReport {
  directory: string;
  gameFamily: GameFamilyId;
  scannedAt: string;
  totalScanned: number;
  mods: ModOrPluginMetadata[];
  conflicts: ModConflict[];
  hasBlockingIssues: boolean;
}

export type ConflictResolutionPolicy =
  | "keep_newest"
  | "keep_oldest"
  | "quarantine_all_conflicting"
  | "remove_client_mods";

export interface ConflictResolutionResult {
  sessionId: string;
  policy: ConflictResolutionPolicy;
  dryRun: boolean;
  /**
   * The session directory the files were (or would be) moved into: `<quarantineDir option>/<sessionId>`,
   * or `<modsDir>/CONFLICTS/<sessionId>` by default. It holds the session's recovery journal and is
   * the quarantine root to pass to recovery together with `movedFiles`.
   */
  quarantineDir: string;
  resolvedConflicts: number;
  movedFiles: Array<{
    from: string;
    to: string;
    reason: string;
    /** Capture checksum used for conflict recovery; absent on dry-run/legacy entries. */
    sha256?: string;
  }>;
  remainingConflicts: ModConflict[];
}

export type ConfigFormat = "properties" | "ini" | "toml" | "yaml" | "json" | "xml" | "lua";

export interface ConfigValidationIssue {
  key: string;
  value: unknown;
  severity: DiagnosticSeverity;
  message: string;
  suggestedValue?: unknown;
}

export interface ConfigValidationReport {
  filePath: string;
  format: ConfigFormat;
  valid: boolean;
  parsedData: Record<string, unknown>;
  issues: ConfigValidationIssue[];
}

// ============================================================================
// 4. SAVE / WORLD BACKUPS, DELTA SYNC & SERVER PROFILES
// ============================================================================

export interface SaveBackupManifest {
  archiveFormat?: "tar-gzip-v2" | "tar-gzip-v3";
  directoryPaths?: string[];
  sourceKind?: "file" | "directory";
  backupId: string;
  gameFamily: GameFamilyId;
  worldOrSaveName: string;
  sourcePath: string;
  archivePath: string;
  createdAt: string;
  description: string;
  totalFiles: number;
  uncompressedBytes: number;
  compressedBytes: number;
  fileHashes: Record<string, string>;
  archiveSha256: string;
}

export interface DeltaSyncPlan {
  sourceDir: string;
  targetDir: string;
  toUpload: Array<{ relativePath: string; sizeBytes: number; sha256: string }>;
  toUpdate: Array<{ relativePath: string; sizeBytes: number; sha256: string }>;
  toDelete: string[];
  unchangedCount: number;
  totalTransferBytes: number;
}

export interface DeltaSyncResult {
  plan: DeltaSyncPlan;
  dryRun: boolean;
  uploadedCount: number;
  updatedCount: number;
  deletedCount: number;
  durationMs: number;
  success: boolean;
  errors: string[];
}

export interface ServerProfile {
  /** Runtime fault injection/bisection is restricted to explicitly disposable staging profiles. */
  purpose?: "staging" | "production";
  /** Explicit filesystem selection required for deployment. */
  transport?: "local" | "amp";
  profileName: string;
  displayName: string;
  description?: string;
  gameFamily: GameFamilyId;
  enabled: boolean;
  amp?: {
    apiUrl: string;
    instanceId: string;
    username?: string;
  };
  sftp?: {
    host: string;
    port: number;
    username: string;
  };
  paths: {
    localStagingMods?: string;
    remoteMods?: string;
    remoteSavePath?: string;
    remoteLogsPath?: string;
    localBackupDir?: string;
    configFiles?: string[];
  };
  healthProbe?: {
    host: string;
    port: number;
    protocol?: "a2s" | "mineflayer" | "rcon" | "tcp";
    rconPort?: number;
    /** Environment variable holding the RCON secret; never persist the secret in profiles/history. */
    rconPasswordEnv?: string;
  };
}

// ============================================================================
// 5. PLUGGABLE GAME ADAPTER INTERFACE (IGameAdapter)
// ============================================================================

export interface IGameAdapter {
  readonly id: GameFamilyId;
  readonly displayName: string;
  readonly supportedAmpModules: string[];

  /**
   * Determines whether this adapter handles a given AMP instance or game template.
   */
  matchesInstance(instance: Partial<AmpInstance> & { templateName?: string }): boolean;

  /**
   * Parses raw log content using game-family-specific patterns & stack-trace rules.
   */
  parseLogs(logContent: string, logPath?: string, includeWarnings?: boolean): LogAnalysisReport;

  /**
   * Scans a directory of mods/plugins/paks and returns metadata + conflict analysis.
   */
  detectConflicts(modsDir: string): Promise<ConflictReport>;

  /**
   * Applies a conflict resolution policy to a mods/plugins directory.
   *
   * `options.quarantineDir` is the parent for session directories, never the destination itself:
   * each run quarantines into its own `<quarantineDir>/<sessionId>`. A file that no longer exists
   * is not quarantined and its conflict stays in `remainingConflicts`. Rejects with a
   * `QuarantineError` (`@amp-manager/sync-engine`) when a source is unsafe or a move fails.
   */
  resolveConflicts(
    report: ConflictReport,
    policy: ConflictResolutionPolicy,
    options?: { dryRun?: boolean; quarantineDir?: string }
  ): Promise<ConflictResolutionResult>;

  /**
   * Validates that a save/world directory has intact headers and required files.
   */
  validateSave(savePath: string): Promise<{ valid: boolean; issues: string[]; detectedSaveFormat?: string }>;

  /**
   * Validates a game configuration file against known game-family constraints.
   */
  validateConfig(filePath: string, content: string): Promise<ConfigValidationReport>;

  /**
   * Queries external mod/plugin registries (Modrinth, Thunderstore, Steam Workshop) for updates.
   */
  checkModUpdates?(
    mods: ModOrPluginMetadata[],
    gameVersion?: string
  ): Promise<ModUpdateResult[]>;
}

/**
 * Outcome of one mod's update lookup.
 * - `ok`: the registry answered; `latestVersion` / `updateAvailable` are verified.
 * - `unknown`: the registry has no usable record for this mod (not published there, no usable ID).
 * - `error`: the lookup itself failed (network, HTTP error, malformed response).
 * Absent means `ok` (adapters that predate the field).
 */
export type ModUpdateStatus = "ok" | "unknown" | "error";

export interface ModUpdateResult {
  modId: string;
  currentVersion: string;
  /** Latest version reported by the registry; `"unknown"` when `status` is not `ok`. */
  latestVersion: string;
  /** Only meaningful when `status` is `ok` (or absent). Always `false` otherwise - which is NOT a verified "no update". */
  updateAvailable: boolean;
  downloadUrl?: string;
  status?: ModUpdateStatus;
  /** Why the status is `unknown` or `error`. */
  error?: string;
}

// ============================================================================
// 6. ORCHESTRATOR, ACTION HISTORY & AGENT-FIRST MCP ENVELOPE
// ============================================================================

export type ActionType =
  | "diagnose"
  | "remediate"
  | "deploy"
  | "backup"
  | "restore"
  | "sync"
  | "config_patch"
  | "instance_control"
  | "rollback"
  | "test";

export type ActionStatus = "success" | "failure" | "pending" | "rolled_back";

export interface ActionHistoryEntry {
  actionId: string;
  timestamp: string;
  type: ActionType;
  instanceId?: string;
  gameFamily?: GameFamilyId;
  description: string;
  status: ActionStatus;
  dryRun?: boolean;
  rollbackData?: {
    type: "save_backup" | "conflict_quarantine" | "config_snapshot" | "sync_manifest";
    backupPath?: string;
    targetPath?: string;
    sessionId?: string;
    previousConfigContent?: string;
    previousConfigSnapshotId?: string;
    previousConfigExisted?: boolean;
  };
  details?: Record<string, unknown>;
}

export interface DeploymentPipelineStep {
  stepNumber: number;
  name: string;
  status: "completed" | "skipped" | "failed" | "rolled_back";
  durationMs: number;
  message: string;
  data?: unknown;
}

export interface DeploymentPipelineResult {
  deploymentId: string;
  profileName: string;
  gameFamily: GameFamilyId;
  dryRun: boolean;
  success: boolean;
  rolledBack: boolean;
  /** Set only if a staging drill actually reached its fault injection point. */
  healthFailureInjected?: true;
  steps: DeploymentPipelineStep[];
  backupManifest?: SaveBackupManifest;
  conflictReport?: ConflictReport;
  syncResult?: DeltaSyncResult;
  healthProbe?: ServerHealthProbeResult;
  totalDurationMs: number;
}

export interface McpToolResponse<T = unknown> {
  ok: boolean;
  tool: string;
  timestamp: string;
  actionId?: string;
  dryRun?: boolean;
  summary: string;
  data: T;
  warnings?: string[];
  nextSuggestedActions?: Array<{
    tool: string;
    reason: string;
    suggestedArgs?: Record<string, unknown>;
  }>;
}

export function createMcpResponse<T>(params: {
  ok?: boolean;
  tool: string;
  actionId?: string;
  dryRun?: boolean;
  summary: string;
  data: T;
  warnings?: string[];
  nextSuggestedActions?: Array<{
    tool: string;
    reason: string;
    suggestedArgs?: Record<string, unknown>;
  }>;
}): McpToolResponse<T> {
  return {
    ok: params.ok ?? true,
    tool: params.tool,
    timestamp: new Date().toISOString(),
    actionId: params.actionId,
    dryRun: params.dryRun,
    summary: params.summary,
    data: params.data,
    warnings: params.warnings,
    nextSuggestedActions: params.nextSuggestedActions,
  };
}
