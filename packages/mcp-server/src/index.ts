#!/usr/bin/env node
/**
 * @amp-manager/mcp-server
 *
 * Pure TypeScript, Agent-First Model Context Protocol (MCP) Server for CubeCoders AMP v4.0.
 * Exposes the AMP Manager MCP tools, 4 MCP resources,
 * and 4 MCP Workflow Prompts with structured McpToolResponse envelopes and nextSuggestedActions.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import { Ajv } from "ajv";
import { nativeGrants } from "./native-policy.js";
import { executeNativeOperation, listNativeOperations, planNativeOperation } from "./native-tools.js";
import { fileURLToPath } from "node:url";
import type { SdkLogger, Server } from "@modelcontextprotocol/server";
import { createProtocolHost } from "./protocol.js";
import { bindHttp, type AmpMcpHttpOptions } from "./http.js";
import { describeTool, type DescribedTool } from "./tool-metadata.js";
import { serveStdio, StdioServerTransport, type StdioServerHandle } from "@modelcontextprotocol/server/stdio";
import type {
  ActionHistoryEntry,
  ActionStatus,
  ActionType,
  AmpConsoleEntry,
  AmpInstance,
  AmpScheduleTrigger,
  ConfigFormat,
  ConfigValidationIssue,
  ConfigValidationReport,
  ConflictReport,
  ConflictResolutionPolicy,
  ConflictResolutionResult,
  CreateAmpInstanceOptions,
  DeltaSyncResult,
  DeploymentPipelineResult,
  GameFamilyId,
  IGameAdapter,
  LogAnalysisReport,
  McpToolResponse,
  ModOrPluginMetadata,
  ModUpdateResult,
  ModUpdateStatus,
  SaveBackupManifest,
  ServerHealthProbeResult,
  ServerProfile,
} from "@amp-manager/types";
import type {
  AmpClient as AmpClientType,
  AmpClientConfig,
} from "@amp-manager/amp-client";
import type {
  ConfigEngine as ConfigEngineType,
  DeltaSyncEngine as DeltaSyncEngineType,
  ProfileManager as ProfileManagerType,
  SaveBackupManager as SaveBackupManagerType,
} from "@amp-manager/sync-engine";
import type {
  UniversalHealthProbe as UniversalHealthProbeType,
  UniversalLogAnalyzer as UniversalLogAnalyzerType,
  DualLogAnalysisReport,
} from "@amp-manager/diagnostics";
import type {
  ActionLedger as ActionLedgerType,
  AdapterRegistry as AdapterRegistryType,
  BinarySearchTester as BinarySearchTesterType,
  DeploymentPipeline as DeploymentPipelineType,
} from "@amp-manager/orchestrator";
import {
  ampClientMod,
  diagnosticsMod,
  orchestratorMod,
  syncEngineMod,
  typesMod,
} from "./workspace-loader.js";
import {
  AMP_MCP_DISCOVERY_VERSION,
  buildWorkflowPromptMessages,
  MCP_PROMPT_DEFINITIONS,
  MCP_RESOURCE_DEFINITIONS,
  MCP_TOOL_DEFINITIONS,
  V3_TOOL_ALIASES,
  type McpPromptDefinition,
  type McpPromptMessage,
  type McpResourceDefinition,
} from "./schemas.js";

const ajv = new Ajv({ allErrors: true, strict: false });
const TOOL_VALIDATORS = new Map(MCP_TOOL_DEFINITIONS.map(tool => [tool.name, ajv.compile(tool.inputSchema)]));
const REQUIRED_TEXT = new Map(MCP_TOOL_DEFINITIONS.map(({ name, inputSchema }) => [
  name, (inputSchema.required ?? []).filter(field => inputSchema.properties[field].type === "string"),
]));
const MUTATING_TOOLS = new Set(["amp_control_instance", "amp_create_instance", "amp_console_exec", "amp_manage_schedules", "resolve_conflicts", "patch_config", "backup_save", "restore_save", "sync_files", "deploy_pipeline", "rollback_action"]);
/** Argument that names the local path a mutating tool works on; used to infer the owning AMP instance. */
const INSTANCE_PATH_ARGUMENT: Record<string, string> = { patch_config: "filePath", resolve_conflicts: "modsDir", backup_save: "sourcePath", restore_save: "targetPath", sync_files: "targetDir" };
/** Ledger marker written while a mutating tool call is in flight. */
const TOOL_REQUEST_KIND = "tool-request";
const REDACTED = "[REDACTED]";
/** Configuration keys whose values are secrets. Matched against every segment of a dotted key. */
const SENSITIVE_CONFIG_KEY = /(?<!by)pass(?!ive|enger|through|able)|pwd|secret|token|credential|licen[cs]e|api[-_]?key|private[-_]?key|key$/i;
/**
 * Last words of a key that hold a credential when the value is a scalar (`auth: "s3cret"`, `discord_webhook`,
 * `sentry.dsn`, `webhook.url`). Unlike the keys above they do not make an object's children secret, so
 * `auth: { mode: "offline" }` keeps its mode and each child is judged by its own key.
 */
const SCALAR_SECRET_KEY_WORDS = new Set(["auth", "authorization", "bearer", "cookie", "dsn", "webhook"]);
/** Names in `Name=Value` / `Name: Value` text (tuple-style settings, console and log lines) whose value is a credential. */
const SECRET_PAIR_NAME = /pass|pwd|secret|token|credential|key/i;
/** Header-style names whose whole remaining line is the credential (`Authorization: Bearer ...`, `Cookie: a=b; c=d`). */
const SECRET_HEADER_NAME = /(?:authorization|cookie)$/i;
/** Incoming-webhook URLs of the common chat services: everything after the service prefix is the credential. */
const WEBHOOK_URL = /(https?:\/\/(?:(?:[a-z0-9-]+\.)?discord(?:app)?\.com\/api\/(?:v\d{1,3}\/)?webhooks|hooks\.slack\.com\/(?:services|workflows|triggers)|[a-z0-9.-]+\.webhook\.office\.com)\/)[^\s"'<>]+/gi;
/** Three base64url segments starting with a JSON header. The lookbehind allows one attempt per run, which keeps the scan linear. */
const JSON_WEB_TOKEN = /(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]*/g;
const BEARER_TOKEN = /\b(Bearer[ \t]+)[A-Za-z0-9._~+/=-]{16,}/gi;
const SIGNED_QUERY_VALUE = /([?&](?:sig|signature)=)[^\s&#"']+/gi;
/** Variable syntax that is expanded for operator-authored profiles but must never be expanded for caller-supplied paths. */
const PATH_VARIABLE_TOKEN = /%[A-Za-z_][A-Za-z0-9_]*%|\$\{[^}]*\}|\$env:|\$SCRIPTROOT/i;
/** Regex operators that allow backtracking blow-ups; caller-supplied patterns may not contain them. */
const UNBOUNDED_PATTERN_OPERATOR = /[()*+?{}|]/;
const BLOCKING_CONFIG_SEVERITIES = new Set(["Critical", "High", "Medium"]);
/** ConfigEngine refusals that name keys or shapes only; anything else may quote file content and stays withheld. */
const ACTIONABLE_CONFIG_REFUSAL = /^(?:Ambiguous ini key |Unsupported (?:ini|xml|lua|properties|patch|config format|configuration value)\b|Unsafe or unsupported (?:ini|xml|lua|properties|json|yaml|toml) (?:key|value)\b|Unsafe configuration property name|Configuration byte limit exceeded)/;

const { createMcpResponse } = typesMod;
const { AmpClient, normalizeAmpInstance } = ampClientMod;
const {
  AmpFileManagerTransport,
  ConfigEngine,
  DeltaSyncEngine,
  ProfileManager,
  SaveBackupManager,
} = syncEngineMod;
const { UniversalHealthProbe, UniversalLogAnalyzer } = diagnosticsMod;
const {
  ActionLedger,
  AdapterRegistry,
  BinarySearchTester,
  DeploymentPipeline,
} = orchestratorMod;

export type { AmpMcpHttpOptions } from "./http.js";
export { MCP_OUTPUT_SCHEMA } from "./tool-metadata.js";
export {
  AMP_MCP_DISCOVERY_VERSION,
  buildWorkflowPromptMessages,
  MCP_PROMPT_DEFINITIONS,
  MCP_RESOURCE_DEFINITIONS,
  MCP_TOOL_DEFINITIONS,
  V3_TOOL_ALIASES,
  type McpPromptArgument,
  type McpPromptDefinition,
  type McpPromptMessage,
  type McpResourceDefinition,
  type McpToolDefinition,
} from "./schemas.js";

export interface AmpMcpServerOptions {
  /** Explicit simulation for tests/demos. Never activated by an API failure. */
  demoMode?: boolean;
  name?: string;
  version?: string;
  /** Use a host-provided OpenTelemetry provider. No exporter is configured here. */
  openTelemetry?: boolean;
  /** Optional local sink for SDK diagnostics. Stdio hosts must keep stdout reserved for MCP. */
  logger?: SdkLogger;
  ampClient?: AmpClientType;
  ampConfig?: AmpClientConfig;
  /** Exact extra AMP operations enabled for this server. An empty list overrides launcher grants. */
  nativeOperations?: readonly string[];
  adapterRegistry?: AdapterRegistryType;
  actionLedger?: ActionLedgerType;
  historyFilePath?: string;
  profileManager?: ProfileManagerType;
  profilesFilePath?: string;
  saveBackupManager?: SaveBackupManagerType;
  defaultBackupDir?: string;
  deltaSyncEngine?: DeltaSyncEngineType;
  configEngine?: ConfigEngineType;
  logAnalyzer?: UniversalLogAnalyzerType;
  healthProbe?: UniversalHealthProbeType;
  deploymentPipeline?: DeploymentPipelineType;
  binarySearchTester?: BinarySearchTesterType;
  customAdapters?: IGameAdapter[];
  mockInstances?: AmpInstance[];
}

export interface EnrichedAmpInstance extends AmpInstance {
  gameFamily: GameFamilyId;
  adapterDisplayName: string;
}

export interface ReadResourceResponse<T = unknown> {
  uri: string;
  mimeType: string;
  text: string;
  data: T;
  contents: Array<{
    uri: string;
    mimeType: string;
    text: string;
  }>;
}

export interface GetPromptResponse {
  name: string;
  description: string;
  messages: McpPromptMessage[];
}

export type ToolListResult = DescribedTool[] & {
  tools: DescribedTool[];
};

export type ResourceListResult = McpResourceDefinition[] & {
  resources: McpResourceDefinition[];
};

export type PromptListResult = McpPromptDefinition[] & {
  prompts: McpPromptDefinition[];
};

export type McpCallToolEnvelope<T = unknown> = McpToolResponse<T> & {
  content: Array<{ type: "text"; text: string }>;
  readonly structuredContent: McpToolResponse<T>;
  isError: boolean;
};

/** Request-local hooks. A cancelled read stops at the next safe boundary. */
export interface AmpToolExecution {
  signal?: AbortSignal;
  progress?: (percent: number, message: string) => Promise<void>;
  onInstanceMutation?: () => void;
}

async function checkpoint(execution: AmpToolExecution, percent: number, message: string) {
  execution.signal?.throwIfAborted();
  await execution.progress?.(percent, message);
  execution.signal?.throwIfAborted();
}

const DEFAULT_FALLBACK_INSTANCES: AmpInstance[] = [
  {
    instanceId: "mc-forge-01",
    targetId: "local-ads-01",
    instanceName: "MinecraftForge01",
    friendlyName: "Prominence II RPG (Forge 1.20.1)",
    module: "Minecraft",
    moduleDisplayName: "Minecraft Java Edition",
    applicationName: "Minecraft",
    appState: "Ready",
    running: true,
    ip: "127.0.0.1",
    port: 25565,
    sftpPort: 2224,
    version: "1.20.1",
    metrics: {
      cpuUsage: { rawValue: 28.5, maxValue: 100, percent: 28.5, units: "%" },
      memoryUsage: { rawValue: 6144, maxValue: 12288, percent: 50, units: "MB" },
      activeUsers: { rawValue: 4, maxValue: 20, percent: 20, units: "Players" },
      tpsOrFps: { rawValue: 20, maxValue: 20, percent: 100, units: "TPS" },
    },
  },
  {
    instanceId: "palworld-01",
    targetId: "local-ads-01",
    instanceName: "PalworldServer01",
    friendlyName: "Palworld Dedicated Server",
    module: "GenericModule",
    moduleDisplayName: "Palworld",
    applicationName: "PalServer",
    appState: "Ready",
    running: true,
    ip: "127.0.0.1",
    port: 8211,
    sftpPort: 2225,
    version: "0.3.8",
    metrics: {
      cpuUsage: { rawValue: 34.0, maxValue: 100, percent: 34, units: "%" },
      memoryUsage: { rawValue: 8192, maxValue: 16384, percent: 50, units: "MB" },
      activeUsers: { rawValue: 6, maxValue: 32, percent: 18.75, units: "Players" },
      tpsOrFps: { rawValue: 60, maxValue: 60, percent: 100, units: "FPS" },
    },
  },
  {
    instanceId: "valheim-bepinex-01",
    targetId: "local-ads-01",
    instanceName: "ValheimPlus01",
    friendlyName: "Valheim BepInEx Dedicated",
    module: "GenericModule",
    moduleDisplayName: "Valheim",
    applicationName: "Valheim",
    appState: "Stopped",
    running: false,
    ip: "127.0.0.1",
    port: 2456,
    sftpPort: 2226,
    version: "0.218.15",
    metrics: {
      cpuUsage: { rawValue: 0, maxValue: 100, percent: 0, units: "%" },
      memoryUsage: { rawValue: 0, maxValue: 8192, percent: 0, units: "MB" },
      activeUsers: { rawValue: 0, maxValue: 10, percent: 0, units: "Players" },
    },
  },
  {
    instanceId: "zomboid-coop-01",
    targetId: "local-ads-01",
    instanceName: "ProjectZomboid01",
    friendlyName: "Project Zomboid Build 41 Server",
    module: "ProjectZomboid",
    moduleDisplayName: "Project Zomboid",
    applicationName: "Project Zomboid",
    appState: "Ready",
    running: true,
    ip: "127.0.0.1",
    port: 16261,
    sftpPort: 2227,
    version: "41.78.16",
    metrics: {
      cpuUsage: { rawValue: 19.2, maxValue: 100, percent: 19.2, units: "%" },
      memoryUsage: { rawValue: 4096, maxValue: 8192, percent: 50, units: "MB" },
      activeUsers: { rawValue: 3, maxValue: 16, percent: 18.75, units: "Players" },
    },
  },
  {
    instanceId: "factorio-space-01",
    targetId: "local-ads-01",
    instanceName: "FactorioServer01",
    friendlyName: "Factorio Space Age Server",
    module: "GenericModule",
    moduleDisplayName: "Factorio",
    applicationName: "Factorio",
    appState: "Ready",
    running: true,
    ip: "127.0.0.1",
    port: 34197,
    sftpPort: 2228,
    version: "2.0.15",
    metrics: {
      cpuUsage: { rawValue: 12.4, maxValue: 100, percent: 12.4, units: "%" },
      memoryUsage: { rawValue: 2048, maxValue: 8192, percent: 25, units: "MB" },
      activeUsers: { rawValue: 2, maxValue: 32, percent: 6.25, units: "Players" },
      tpsOrFps: { rawValue: 60, maxValue: 60, percent: 100, units: "UPS" },
    },
  },
];

export function loadDiscoveredAmpInstancesFromDisk(
  customPath?: string,
  /** Read `customPath` only; a missing or malformed file then yields nothing instead of another file's content. */
  customPathOnly = false
): AmpInstance[] {
  const repoRoot = path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    "../../.."
  );
  const candidates = (customPathOnly && customPath ? [customPath] : [
    customPath,
    path.resolve(process.cwd(), "config", "AMP_Instances.json"),
    path.resolve(repoRoot, "config", "AMP_Instances.json"),
  ]).filter((p): p is string => Boolean(p));

  for (const candidate of candidates) {
    if (!fs.existsSync(candidate)) continue;
    try {
      const raw = JSON.parse(syncEngineMod.stripBom(fs.readFileSync(candidate, "utf8"))) as Record<
        string,
        unknown
      >;
      const targetId = typeof raw.InstanceId === "string" ? raw.InstanceId : undefined;
      const instances: AmpInstance[] = [];
      // A controller export can wrap several targets. Preserve each target's identity unless
      // the instance itself supplies a more specific one.
      const targets = Array.isArray(raw.AvailableInstances) ? [raw] : Array.isArray(raw.result) ? raw.result : [];
      for (const target of targets) {
        if (!target || typeof target !== "object" || !Array.isArray(target.AvailableInstances)) continue;
        const owner = target.InstanceId ?? target.InstanceID ?? targetId;
        for (const entry of target.AvailableInstances) {
          if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
          const instance = normalizeAmpInstance(entry, { targetId: typeof owner === "string" ? owner : targetId });
          if (instance.instanceId) instances.push(instance);
        }
      }
      return instances;
    } catch {
      // Ignore malformed JSON and continue
    }
  }
  return [];
}

function groupMods(mods: ModOrPluginMetadata[], identify: (mod: ModOrPluginMetadata) => string) {
  const groups = new Map<string, ModOrPluginMetadata[]>();
  for (const mod of mods) {
    const key = identify(mod);
    const group = groups.get(key);
    if (group) group.push(mod);
    else groups.set(key, [mod]);
  }
  return groups;
}

/** Match exact copies first so repeated IDs and a different scan order cannot hide an extra file. */
function compareModInventories(local: ModOrPluginMetadata[], remote: ModOrPluginMetadata[], remoteModsDir: string) {
  const identity = (mod: ModOrPluginMetadata) => mod.id.toLowerCase();
  const fingerprint = (mod: ModOrPluginMetadata) => JSON.stringify([identity(mod), mod.version, mod.sha256]);
  const file = (mod: ModOrPluginMetadata) => JSON.stringify([fingerprint(mod), mod.fileName]);
  const files = groupMods(remote, file);
  const renamed = local.filter(mod => !files.get(file(mod))?.pop());
  const copies = groupMods([...files.values()].flat(), fingerprint);
  const unmatched = renamed.filter(mod => !copies.get(fingerprint(mod))?.pop());
  const remaining = groupMods([...copies.values()].flat(), identity);
  const onlyInLocal: string[] = [];
  const versionMismatches: Array<{ id: string; localVersion: string; remoteVersion: string }> = [];
  for (const mod of unmatched) {
    const other = remaining.get(identity(mod))?.pop();
    if (other) versionMismatches.push({ id: mod.id, localVersion: mod.version, remoteVersion: other.version });
    else onlyInLocal.push(mod.fileName);
  }
  const onlyInRemote = [...remaining.values()].flat().map(mod => mod.fileName);
  return {
    remoteModsDir, onlyInLocal, onlyInRemote, versionMismatches,
    inSyncCount: local.length - unmatched.length,
    inSync: unmatched.length === 0 && onlyInRemote.length === 0,
  };
}

/** True when either canonical path is the other or lies inside it. */
function localPathsOverlap(first: string, second: string): boolean {
  const inside = (parent: string, child: string) => {
    const relative = path.relative(parent, child);
    return relative === "" || (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
  };
  return inside(first, second) || inside(second, first);
}

function isSensitiveConfigKey(key: string): boolean {
  return key.split(/[./[\]]+/).some((segment) => SENSITIVE_CONFIG_KEY.test(segment));
}

/** True when the last words of a key path (camelCase, snake_case or dotted) name a scalar credential. Only the tail is read. */
function isScalarSecretKey(key: string): boolean {
  const words = key.slice(-128).replace(/([a-z0-9])([A-Z])/g, "$1 $2").replace(/([A-Z])([A-Z][a-z])/g, "$1 $2").toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
  const last = words[words.length - 1], previous = words[words.length - 2];
  return last !== undefined && (SCALAR_SECRET_KEY_WORDS.has(last) || ((last === "url" || last === "uri") && previous === "webhook"));
}

/**
 * Masks the value of every `Name=Value` / `Name: Value` pair whose name contains a credential word, and the
 * rest of the line after an Authorization or Cookie header. One pass over the name runs: each character is
 * read a bounded number of times whatever the input, and a value is masked whole however long it is.
 */
function scrubSecretPairs(text: string): string {
  const names = /[A-Za-z0-9_.-]+/g, gap = /\s*/y, inlineGap = /[ \t]*/y, bareValue = /[^\s,;)&]+/y, restOfLine = /[^\r\n]+/y;
  const skip = (pattern: RegExp, from: number): number => { pattern.lastIndex = from; pattern.exec(text); return Math.max(from, pattern.lastIndex); };
  let scrubbed = "", copied = 0;
  for (let run = names.exec(text); run; run = names.exec(text)) {
    const name = run[0], header = SECRET_HEADER_NAME.test(name);
    if (!header && !SECRET_PAIR_NAME.test(name)) continue;
    // A quoted name (`"password": "..."`) closes its quote before the separator.
    const afterName = run.index + name.length;
    let start = skip(header ? inlineGap : gap, text[afterName] === '"' || text[afterName] === "'" ? afterName + 1 : afterName);
    if (text[start] !== "=" && text[start] !== ":") continue;
    start = skip(header ? inlineGap : gap, start + 1);
    let end = start;
    if (text[start] === '"' || text[start] === "'") { const close = text.indexOf(text[start], start + 1); if (close !== -1) end = close + 1; }
    if (end === start) end = skip(header ? restOfLine : bareValue, start);
    if (end === start) continue;
    scrubbed += text.slice(copied, start) + REDACTED;
    copied = end; names.lastIndex = end;
  }
  return copied === 0 ? text : scrubbed + text.slice(copied);
}

function boundedLog(text: string): string {
  if (Buffer.byteLength(text, "utf8") > 8 * 1024 * 1024) throw new Error("Log content byte limit exceeded");
  return text;
}

/**
 * Masks credentials embedded in an otherwise harmless string: chat-service webhook URLs, URL user info, JSON
 * web tokens, `Bearer` tokens, signed query values, and `Name=Value` pairs or headers with a credential name.
 * These are heuristics for recognisable shapes: a secret in an unrecognised shape under a neutral name is
 * not detected. Every pattern is anchored so that it does linear work, and none caps the length of what it masks.
 */

function scrubEmbeddedSecrets(text: string): string {
  return scrubSecretPairs(text
    .replace(WEBHOOK_URL, `$1${REDACTED}`)
    .replace(/(:\/\/[^\s/:@]+:)[^\s/@]+@/g, `$1${REDACTED}@`)
    .replace(JSON_WEB_TOKEN, REDACTED)
    .replace(BEARER_TOKEN, `$1${REDACTED}`)
    .replace(SIGNED_QUERY_VALUE, `$1${REDACTED}`));
}

/**
 * Applies `scrubEmbeddedSecrets` to every string of console text, log excerpts, reports and suggestions that
 * is about to leave the server. Analysis runs on the raw text first; only the outward copy is scrubbed.
 */
function scrubOutward<T>(value: T, depth = 0): T {
  if (typeof value === "string") return scrubEmbeddedSecrets(value) as T;
  if (!value || typeof value !== "object") return value;
  if (depth > 64) return REDACTED as T;
  if (Array.isArray(value)) return value.map((item) => scrubOutward(item, depth + 1)) as T;
  if (value instanceof Date) return value;
  // Adapters can return class instances. Apply the same filtering to their enumerable data fields.
  return Object.fromEntries(Object.entries(value).map(([key, child]) => [key, scrubOutward(child, depth + 1)])) as T;
}

/**
 * `sensitive` is true below a secret-bearing key (inherited by everything under it) and "scalar" below a
 * scalar-only key such as `auth`, where scalars are masked and objects start again from their own keys.
 */
function redactConfigValue(value: unknown, sensitive: boolean | "scalar", depth = 0, parentKey = ""): unknown {
  if (depth > 64) return REDACTED;
  if (Array.isArray(value)) return value.map((item) => redactConfigValue(item, sensitive, depth + 1, parentKey));
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    // `{ name: "ServerPassword", value: "..." }` shapes carry the key in a sibling field.
    const labels = [record.name, record.key, record.Name, record.Key].filter((label): label is string => typeof label === "string");
    const named = labels.some(isSensitiveConfigKey), namedScalar = labels.some(isScalarSecretKey);
    return Object.fromEntries(Object.entries(record).map(([key, child]) => {
      const isValue = /^value$/i.test(key);
      const childSensitive = sensitive === true || isSensitiveConfigKey(key) || (named && isValue) ? true
        : isScalarSecretKey(parentKey ? `${parentKey}.${key}` : key) || (namedScalar && isValue) ? "scalar" : false;
      return [key, redactConfigValue(child, childSensitive, depth + 1, key)];
    }));
  }
  // An unset secret (empty, null, boolean) is diagnostic information, not a secret.
  if (sensitive) return value === null || value === undefined || value === "" || typeof value === "boolean" ? value : REDACTED;
  return typeof value === "string" ? scrubEmbeddedSecrets(value) : value;
}

function redactConfigIssue(issue: ConfigValidationIssue): ConfigValidationIssue {
  if (issue.key.startsWith("$")) {
    // Whole-file findings ($syntax, $root, $content) quote the file; keep only where the problem is.
    const position = [...new Set([...issue.message.matchAll(/\b(line|column|position)\s+(\d+)/gi)].map((match) => `${match[1].toLowerCase()} ${match[2]}`))];
    const message = /\bempty\b/i.test(issue.message) && position.length === 0
      ? "The configuration is empty."
      : `Syntax or structure problem${position.length > 0 ? ` near ${position.join(", ")}` : ""}; details are withheld because they can quote file content. Inspect the file locally.`;
    return { key: issue.key, value: null, severity: issue.severity, message };
  }
  const scalarSecret = isScalarSecretKey(issue.key);
  // A suggestion is part of the outward report too, and inspect_config offers it back as a patch. One that
  // redaction would alter is dropped, not masked: a masked suggestion would propose writing the mask.
  const suggestion = (secret: boolean): { suggestedValue?: unknown } => {
    if (issue.suggestedValue === undefined) return {};
    const shown = redactConfigValue(issue.suggestedValue, secret);
    return { suggestedValue: JSON.stringify(shown) === JSON.stringify(issue.suggestedValue) ? shown : undefined };
  };
  if (isSensitiveConfigKey(issue.key) || (scalarSecret && (typeof issue.value === "string" || typeof issue.value === "number"))) {
    return { ...issue, value: redactConfigValue(issue.value, true), message: `Validation issue for secret-bearing key "${issue.key}"; its value is withheld.`, ...suggestion(true) };
  }
  return { ...issue, value: redactConfigValue(issue.value, scalarSecret ? "scalar" : false), message: scrubEmbeddedSecrets(issue.message), ...suggestion(false) };
}

/**
 * The only form in which a parsed configuration leaves the server: values of secret-bearing keys and
 * raw syntax excerpts are removed, and `valid` means "no Critical, High or Medium issue" as in ConfigEngine.
 */
function redactConfigReport(report: ConfigValidationReport): ConfigValidationReport {
  const issues = report.issues.map(redactConfigIssue);
  return {
    ...report,
    valid: issues.length === 0 ? report.valid : !issues.some((issue) => BLOCKING_CONFIG_SEVERITIES.has(issue.severity)),
    parsedData: redactConfigValue(report.parsedData ?? {}, false) as Record<string, unknown>,
    issues,
  };
}

type RecoveryRow = { role?: unknown; mutated?: unknown; target?: unknown; swapIntent?: unknown } | null;
function recordedTargets(details: Record<string, unknown>): RecoveryRow[] {
  return Array.isArray(details.recovery) ? details.recovery : [];
}

function localRecoveryPlan(action: ActionHistoryEntry, details: Record<string, unknown>) {
  const recovery = recordedTargets(details);
  const resumed = details.rollback as { completed?: boolean; restoreSave?: boolean } | undefined;
  const completed = resumed?.completed ?? (action.status === "success");
  const targets = recovery.filter(item => completed
    ? item?.role === "mods" || (resumed?.restoreSave && item?.role === "save")
    : item?.mutated === true);
  return { recovery, targets, completed, resumed };
}

/** Describe exactly what the dispatcher will send to a rollback, including a previously recorded plan. */
function describeDeploymentRollbackScope(action: ActionHistoryEntry): string | undefined {
  const details = action.details ?? {};
  const listed = (names: string[]): string => names.length > 0 ? names.join(", ") : "none recorded";
  if (details.kind === "acceptance") return undefined;
  if (orchestratorMod.isLocalDeploymentAction(action)) {
    const { recovery, targets, completed, resumed } = localRecoveryPlan(action, details);
    if (completed && resumed) {
      const save = targets.some(item => item?.role === "save");
      return save
        ? "The interrupted rollback will resume the recorded restore of both mods and the save/world. Progress since the backup will be replaced."
        : "The interrupted rollback will resume its recorded mods-only restore. The save/world will stay as it is.";
    }
    if (completed) {
      return recovery.some((item) => item?.role === "save")
        ? "Scope: this deployment completed, so only its mods directory is restored. The save/world is left as it is now, and rollback_action has no option to restore it. To return the world to its pre-deployment state as well, stop the instance and call restore_save with the save archive recorded in this action's recovery list (dryRun first); everything played since the deployment is then gone from the live world."
        : "Scope: this deployment completed, so only its mods directory is restored.";
    }
    const roles = [...new Set(targets.map(item => String(item?.role)))];
    return `Scope: this deployment did not complete, so every target it had started to change is returned to its pre-deployment state (${listed(roles)})${roles.includes("save") ? "; that includes the save/world" : ""}.`;
  }
  if (details.transport !== "amp") return undefined;
  const journal = details as { rollback?: { scope?: unknown; completed?: unknown }; recovery?: unknown; stagingRecovery?: unknown; profile?: { paths?: { remoteMods?: unknown } } };
  const recovery = recordedTargets(details);
  const resumed = journal.rollback !== undefined && journal.rollback !== null;
  const completed = typeof journal.rollback?.completed === "boolean" ? journal.rollback.completed : action.status === "success" || journal.rollback?.scope === "mods";
  const scope = journal.rollback?.scope === "mods" || journal.rollback?.scope === "all" ? journal.rollback.scope : completed ? "mods" : "all";
  const remoteMods = typeof journal.profile?.paths?.remoteMods === "string" ? journal.profile.paths.remoteMods.replace(/^\//, "").replace(/\/$/, "") : "";
  const mods = remoteMods || String(recovery[0]?.target ?? "");
  const targets = recovery.filter((item) => item?.swapIntent === true && (scope === "all" || item.target === mods)).map((item) => String(item?.target));
  const prefix = resumed ? "Scope: a rollback of this AMP deployment was already started and a retry keeps its recorded scope. " : "Scope: ";
  if (scope === "mods") {
    return `${prefix}${resumed ? "Only" : "this AMP deployment completed, so only"} its mods directory is put back from the retained sibling (${listed(targets)}). Save/world directories are left as they are now, and rollback_action has no option to restore them. restore_save works on local or mounted paths only and cannot restore an AMP virtual directory: returning a remote world to its pre-deployment state is an operator-led procedure with the instance stopped, from the retained remote sibling or the local archive recorded in this action. It is not automated here and has not been verified against a live controller.`;
  }
  return `${prefix}${resumed ? "Every" : "this AMP deployment did not complete, so every"} directory whose swap had started is put back from its retained sibling (${listed(targets)}); that includes save/world directories when they are among them${!completed && journal.stagingRecovery ? ", and local staging is restored from its snapshot" : ""}.`;
}

/**
 * An adapter's update result as check_mod_updates may count it. `ok` (or no status, from an adapter that
 * predates the field) stands only when the result carries the registry version it was compared against and a
 * boolean verdict. An `ok` without them is the adapter's claim, not a verified answer: it is reported as
 * `unknown`, and so is a status outside the contract. `unknown` and `error` pass through unchanged.
 */
function verifiedUpdateResult(result: ModUpdateResult, adapterId: string): ModUpdateResult & { status: ModUpdateStatus } {
  const status: unknown = result?.status ?? "ok";
  if (status === "unknown" || status === "error") return { ...result, status };
  const latest = typeof result?.latestVersion === "string" ? result.latestVersion.trim() : "";
  if (status === "ok" && latest !== "" && latest.toLowerCase() !== "unknown" && typeof result.updateAvailable === "boolean") return { ...result, status: "ok" };
  return {
    ...result, latestVersion: "unknown", updateAvailable: false, status: "unknown",
    error: status === "ok"
      ? `The ${adapterId} adapter reported 'ok' without a usable latest version; update status is unknown`
      : `The ${adapterId} adapter reported an unrecognised update status; update status is unknown`,
  };
}

/**
 * The identity of an AMP controller endpoint, for deciding whether two URLs name the same controller: scheme,
 * host and port as the URL parser normalises them (case, default port, IP spelling, one trailing dot of a
 * fully qualified name), plus the path without trailing slashes, since a controller can be published under a
 * path prefix. Credentials are not identity and are never part of the result. Returns undefined for anything
 * that is not an absolute HTTP(S) URL, and for a URL that carries a query or a fragment, even an empty one: the
 * AMP client appends its API path to the URL as written, so the path would land inside that query or fragment
 * and the request would go to another target than the one compared here (a query can also select another
 * controller behind a proxy). Such a URL establishes no identity; dropping the component would compare an
 * endpoint that is not the one queried. The deployment preflight rejects the same forms. Two different names
 * for one host (a DNS name and its address) compare as different controllers: the comparison errs towards refusing.
 */
function canonicalControllerIdentity(apiUrl: unknown): string | undefined {
  if (typeof apiUrl !== "string" || !apiUrl.trim()) return undefined;
  const written = apiUrl.trim();
  // In an absolute HTTP(S) URL a literal '?' or '#' can only open a query or a fragment.
  if (/[?#]/.test(written)) return undefined;
  let url: URL;
  try { url = new URL(written); } catch { return undefined; }
  if (url.protocol !== "http:" && url.protocol !== "https:") return undefined;
  // The literal delimiter check above also covers empty queries and fragments.
  const host = url.hostname.replace(/\.$/, "");
  if (!host) return undefined;
  return `${url.protocol}//${host}${url.port ? `:${url.port}` : ""}${url.pathname.replace(/\/+$/, "")}`;
}

function processIsAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; }
  catch (error) { return (error as NodeJS.ErrnoException).code === "EPERM"; }
}

export interface UnresolvedToolRequest {
  actionId: string;
  tool: string;
  timestamp: string;
  pid: number | null;
  hostname: string | null;
  /** Why the marker was left pending instead of being closed as orphaned. */
  reason: "owns-recovery-artifacts" | "process-still-running" | "other-host" | "untagged";
}

function attachMcpContent<T>(response: McpToolResponse<T>): McpCallToolEnvelope<T> {
  const serialized = JSON.stringify(response, null, 2);
  const envelope = response as McpCallToolEnvelope<T>;
  // Use the exact same JSON projection for both views, including any redactions.
  Object.defineProperty(envelope, "structuredContent", {
    get: () => JSON.parse(serialized),
    enumerable: false,
  });
  Object.defineProperty(envelope, "content", {
    value: [{ type: "text" as const, text: serialized }],
    enumerable: false,
    configurable: true,
  });
  Object.defineProperty(envelope, "isError", {
    value: !response.ok,
    enumerable: false,
    configurable: true,
  });
  return envelope;
}

/**
 * Dispatcher for the MCP tools, resources and prompts.
 * Can be invoked directly in tests or bound to an MCP protocol server.
 */
export class AmpMcpDispatcher {
  public readonly adapterRegistry: AdapterRegistryType;
  public readonly actionLedger: ActionLedgerType;
  public readonly profileManager: ProfileManagerType;
  public readonly saveBackupManager: SaveBackupManagerType;
  public readonly deltaSyncEngine: DeltaSyncEngineType;
  public readonly configEngine: ConfigEngineType;
  public readonly logAnalyzer: UniversalLogAnalyzerType;
  public readonly healthProbe: UniversalHealthProbeType;
  public readonly deploymentPipeline: DeploymentPipelineType;
  public readonly binarySearchTester: BinarySearchTesterType;
  public readonly ampClient?: AmpClientType;

  private readonly demoMode: boolean;
  private readonly nativeOperations: ReturnType<typeof nativeGrants>;
  private readonly fallbackInstances: Map<string, AmpInstance> = new Map();
  private readonly fallbackConsoleLogs: Map<string, AmpConsoleEntry[]> = new Map();
  private readonly fallbackSchedules: Map<string, AmpScheduleTrigger[]> = new Map();

  constructor(options?: AmpMcpServerOptions) {
    this.demoMode = options?.demoMode === true;
    this.nativeOperations = nativeGrants(options?.nativeOperations);
    this.adapterRegistry =
      options?.adapterRegistry ?? new AdapterRegistry(options?.customAdapters);
    this.actionLedger =
      options?.actionLedger ?? new ActionLedger(options?.historyFilePath ?? path.join(syncEngineMod.operationStateDir(), "action-history.json"));
    this.profileManager =
      options?.profileManager ??
      new ProfileManager(
        options?.profilesFilePath
          ? { configFilePath: options.profilesFilePath }
          : undefined
      );
    this.saveBackupManager =
      options?.saveBackupManager ??
      new SaveBackupManager(options?.defaultBackupDir);
    this.deltaSyncEngine = options?.deltaSyncEngine ?? new DeltaSyncEngine();
    this.configEngine = options?.configEngine ?? new ConfigEngine();
    this.logAnalyzer = options?.logAnalyzer ?? new UniversalLogAnalyzer();
    this.healthProbe = options?.healthProbe ?? new UniversalHealthProbe();

    if (options?.ampClient) {
      this.ampClient = options.ampClient;
    } else if (options?.ampConfig) {
      this.ampClient = new AmpClient(options.ampConfig);
    } else if (process.env.AMP_API_URL) {
      this.ampClient = new AmpClient({
        baseUrl: process.env.AMP_API_URL,
        username: process.env.AMP_USERNAME,
        password: process.env.AMP_PASSWORD,
        serviceLoginToken: process.env.AMP_SERVICE_LOGIN_TOKEN || undefined,
      });
    }

    this.deploymentPipeline =
      options?.deploymentPipeline ??
      new DeploymentPipeline({
        registry: this.adapterRegistry,
        ledger: this.actionLedger,
        saveManager: this.saveBackupManager,
        deltaSync: this.deltaSyncEngine,
        healthProbe: this.healthProbe,
        ampClient: this.ampClient,
      });

    this.binarySearchTester =
      options?.binarySearchTester ??
      new BinarySearchTester({
        registry: this.adapterRegistry,
        ledger: this.actionLedger,
      });

    // Local instance snapshots are explicit discovery input, never demo or startup data.
    const seedInstances = options?.mockInstances ?? (this.demoMode ? DEFAULT_FALLBACK_INSTANCES : []);
    for (const inst of seedInstances) {
      this.fallbackInstances.set(inst.instanceId, structuredClone(inst));
      this.fallbackConsoleLogs.set(inst.instanceId, [
        {
          timestamp: new Date().toISOString(),
          source: "AMP",
          type: "Info",
          contents: `Instance ${inst.friendlyName} (${inst.instanceId}) initialized in state ${inst.appState}.`,
        },
      ]);
      this.fallbackSchedules.set(inst.instanceId, [
        {
          id: `sched-backup-${inst.instanceId}`,
          description: "Automated Daily Save Backup",
          type: "interval",
          enabled: true,
          tasks: ["TakeBackup"],
        },
      ]);
    }

    // Housekeeping must never stop the server from starting; anything left over is reported by listUnresolvedToolRequests().
    try { this.reconcileOrphanedToolRequests(); } catch { /* reported on demand */ }
  }

  /**
   * Lists canonical MCP tool definitions with their JSON schemas.
   */
  public listTools(): ToolListResult {
    const cloned = structuredClone(MCP_TOOL_DEFINITIONS.map(describeTool));
    const result = cloned as ToolListResult;
    Object.defineProperty(result, "tools", {
      value: cloned,
      enumerable: false,
    });
    return result;
  }

  /**
   * Lists all 4 canonical MCP resource definitions.
   */
  public listResources(): ResourceListResult {
    const cloned = MCP_RESOURCE_DEFINITIONS.map((r) => structuredClone(r));
    const result = cloned as ResourceListResult;
    Object.defineProperty(result, "resources", {
      value: cloned,
      enumerable: false,
    });
    return result;
  }

  /**
   * Reads a specific MCP resource by URI (`amp://instances`, `amp://adapters`, `amp://profiles`, `amp://history`).
   */
  public async readResource(uri: string): Promise<ReadResourceResponse> {
    const normalizedUri = uri.trim();

    switch (normalizedUri) {
      case "amp://instances": {
        const instances = await this.fetchEnrichedInstances();
        const payload = {
          uri: normalizedUri,
          generatedAt: new Date().toISOString(),
          totalInstances: instances.length,
          instances,
        };
        const text = JSON.stringify(payload, null, 2);
        return {
          uri: normalizedUri,
          mimeType: "application/json",
          text,
          data: payload,
          contents: [{ uri: normalizedUri, mimeType: "application/json", text }],
        };
      }

      case "amp://adapters": {
        const adapters = this.adapterRegistry.listAdapters().map((adapter) => ({
          id: adapter.id,
          displayName: adapter.displayName,
          supportedAmpModules: adapter.supportedAmpModules,
          capabilities: {
            parseLogs: true,
            detectConflicts: true,
            resolveConflicts: true,
            validateSave: true,
            validateConfig: true,
            checkModUpdates: adapter.id !== "generic-amp" && typeof adapter.checkModUpdates === "function",
          },
        }));
        const payload = {
          uri: normalizedUri,
          generatedAt: new Date().toISOString(),
          totalAdapters: adapters.length,
          adapters,
        };
        const text = JSON.stringify(payload, null, 2);
        return {
          uri: normalizedUri,
          mimeType: "application/json",
          text,
          data: payload,
          contents: [{ uri: normalizedUri, mimeType: "application/json", text }],
        };
      }

      case "amp://profiles": {
        const profiles = this.profileManager.listProfiles({ expandPaths: true });
        const activeProfile = this.profileManager.getActiveProfile(true);
        const payload = {
          uri: normalizedUri,
          generatedAt: new Date().toISOString(),
          activeProfile: activeProfile?.profileName ?? null,
          totalProfiles: profiles.length,
          profiles,
        };
        const text = JSON.stringify(payload, null, 2);
        return {
          uri: normalizedUri,
          mimeType: "application/json",
          text,
          data: payload,
          contents: [{ uri: normalizedUri, mimeType: "application/json", text }],
        };
      }

      case "amp://history": {
        const entries = this.actionLedger.getHistory({ last: 50 });
        const payload = {
          uri: normalizedUri,
          generatedAt: new Date().toISOString(),
          totalEntries: entries.length,
          entries,
        };
        const text = JSON.stringify(payload, null, 2);
        return {
          uri: normalizedUri,
          mimeType: "application/json",
          text,
          data: payload,
          contents: [{ uri: normalizedUri, mimeType: "application/json", text }],
        };
      }

      default:
        throw new Error(
          `Unknown MCP resource URI '${normalizedUri}'. Supported URIs: ${MCP_RESOURCE_DEFINITIONS.map((r) => r.uri).join(", ")}`
        );
    }
  }

  /**
   * Lists all 4 canonical MCP agent workflow prompts.
   */
  public listPrompts(): PromptListResult {
    const cloned = MCP_PROMPT_DEFINITIONS.map((p) => structuredClone(p));
    const result = cloned as PromptListResult;
    Object.defineProperty(result, "prompts", {
      value: cloned,
      enumerable: false,
    });
    return result;
  }

  /**
   * Retrieves a specific MCP prompt with formatted workflow messages.
   */
  public getPrompt(
    name: string,
    args: Record<string, string> = {}
  ): GetPromptResponse {
    const built = buildWorkflowPromptMessages(name, args);
    return {
      name,
      description: built.description,
      messages: built.messages,
    };
  }

  /**
   * Executes an MCP tool (or backwards-compatible v3 alias) and returns a structured `McpToolResponse`.
   */
  public async callTool<T = unknown>(
    name: string,
    args: Record<string, unknown> = {},
    execution: AmpToolExecution = {}
  ): Promise<McpCallToolEnvelope<T>> {
    execution.signal?.throwIfAborted();
    return syncEngineMod.withOperationContext(() => this.dispatchTool<T>(name, args, execution));
  }

  private async dispatchTool<T = unknown>(
    name: string,
    args: Record<string, unknown>,
    execution: AmpToolExecution
  ): Promise<McpCallToolEnvelope<T>> {
    const canonicalName = Object.hasOwn(V3_TOOL_ALIASES, name) ? V3_TOOL_ALIASES[name] : name;
    let operationId: string | undefined;
    const releases: Array<() => void> = [];
    try {
      const validate = TOOL_VALIDATORS.get(canonicalName);
      const nativeTool = canonicalName === "amp_api_catalog" || canonicalName === "amp_api_call";
      if (validate && !validate(args)) throw new Error(nativeTool ? "Invalid AMP tool arguments. Check the operation catalog." : `Invalid tool arguments: ${JSON.stringify(validate.errors)}`);
      try { syncEngineMod.assertSafeObject(args); }
      catch (error) { if (nativeTool) throw new Error("Unsafe AMP tool arguments"); throw error; }
      const native = canonicalName === "amp_api_call"
        ? planNativeOperation(args, this.nativeOperations, Boolean(this.ampClient) && !this.demoMode) : undefined;
      // Mutability is decided per call: a console poll or a schedule listing takes no lock and writes no ledger row.
      const mutating = native ? native.write && !native.preview : this.isMutatingCall(canonicalName, args);
      if (execution.progress) await checkpoint(execution, 10, "Validated request");
      execution.signal?.throwIfAborted();
      if (native && mutating) {
        // A controller operation may address instances by name, GUID, group or datastore.
        // The parent lease excludes all instance mutations, including deployments and recovery.
        releases.push(syncEngineMod.acquireOperationLock(path.join(syncEngineMod.operationStateDir(), "instance-locks")));
      }
      // Schema validation establishes the required types. Normalize the strings once, before
      // deciding ownership and taking locks, so the handler operates on that same target.
      if (!nativeTool) {
        args = { ...args };
        for (const field of REQUIRED_TEXT.get(canonicalName) ?? []) {
          const value = String(args[field]).trim();
          if (!value) throw new Error(`${field} is required for ${canonicalName}.`);
          args[field] = value;
        }
        if (typeof args.instanceId === "string") {
          args.instanceId = args.instanceId.trim();
          if (!args.instanceId) throw new Error("An instance ID cannot be blank");
        }
      }
      // Validated for previews too, so a dry run cannot approve a destination the real run would refuse.
      const quarantineLockTarget = canonicalName === "resolve_conflicts" ? this.checkQuarantineDir(args) : undefined;
      if (canonicalName === "patch_config" && args.dryRun !== true && typeof args.filePath === "string") releases.push(syncEngineMod.acquireOperationLock(args.filePath));
      const rollbackTarget = canonicalName === "rollback_action" && typeof args.actionId === "string" ? this.actionLedger.getAction(args.actionId) : undefined;
      const selfManagedRollback = rollbackTarget?.details?.kind === "acceptance" || rollbackTarget?.details?.transport === "amp" || orchestratorMod.isLocalDeploymentAction(rollbackTarget);
      // A path inside a configured local-transport profile belongs to that profile's AMP instance whether or not the caller names it.
      // Resolved for previews as well, so a dry run cannot accept an instanceId the real call would reject.
      const owners = MUTATING_TOOLS.has(canonicalName) && canonicalName !== "deploy_pipeline" && !selfManagedRollback ? this.inferInstanceOwners(canonicalName, args) : [];
      if (typeof args.instanceId === "string" && owners.length > 0 && !owners.some(owner => owner.instanceId === args.instanceId)) {
        throw new Error(`instanceId '${args.instanceId}' contradicts profile '${owners[0].profileName}', whose AMP instance '${owners[0].instanceId}' owns the target path. Omit instanceId or pass the owning instance.`);
      }
      if (mutating && MUTATING_TOOLS.has(canonicalName) && canonicalName !== "deploy_pipeline" && !selfManagedRollback) {
        const instanceId = typeof args.instanceId === "string" ? args.instanceId : canonicalName === "rollback_action" && typeof args.actionId === "string" ? this.actionLedger.getAction(args.actionId)?.instanceId : undefined;
        if (instanceId && this.ampClient) {
          const apiUrl = typeof this.ampClient.getApiUrl === "function" ? this.ampClient.getApiUrl() : process.env.AMP_API_URL || this.profileManager.listProfiles().find(p => p.amp?.instanceId === instanceId)?.amp?.apiUrl || "http://unconfigured.invalid";
          releases.push(syncEngineMod.acquireInstanceOperation(apiUrl, instanceId));
        }
        // Keyed on the profile's own API URL, exactly as deployments lock it, so it holds even with no AMP client configured.
        for (const owner of owners) releases.push(syncEngineMod.acquireInstanceOperation(owner.apiUrl, owner.instanceId));
        if (args.instanceId === undefined && owners.length === 1 && canonicalName in INSTANCE_PATH_ARGUMENT) args = { ...args, instanceId: owners[0].instanceId };
        if (canonicalName === "resolve_conflicts" && typeof args.modsDir === "string") releases.push(syncEngineMod.acquireOperationLock(args.modsDir));
        if (quarantineLockTarget) releases.push(syncEngineMod.acquireOperationLock(quarantineLockTarget));
      }
      if (mutating) {
        // Tagged with its process so a later start can tell an abandoned request from one still running elsewhere.
        operationId = this.actionLedger.recordAction({ type: "test", instanceId: typeof args.instanceId === "string" ? args.instanceId : undefined,
          description: `Requested ${native?.info.operation ?? canonicalName}`, status: "pending",
          details: { tool: canonicalName, kind: TOOL_REQUEST_KIND, pid: process.pid, hostname: os.hostname(),
            ...(native ? { operation: native.info.operation, contract: native.contract } : {}) } }).actionId;
        // From this point a write may have reached AMP. Finish the transaction
        // and its recovery records even if the caller disconnects.
        if (native || canonicalName.startsWith("amp_") || ["deploy_pipeline", "rollback_action", "bisect_crashing_mods"].includes(canonicalName)) {
          execution.onInstanceMutation?.();
        }
      }
      let response: McpToolResponse<unknown>;

      switch (canonicalName) {
        case "amp_api_catalog":
          response = listNativeOperations(args, this.nativeOperations);
          break;
        case "amp_api_call":
          response = await executeNativeOperation(native!, this.ampClient, value => redactConfigValue(value, false), operationId);
          break;
        // A. AMP Fleet & Instance Lifecycle Tools (6)
        case "amp_list_instances":
          response = await this.handleAmpListInstances(args);
          break;
        case "amp_instance_status":
          response = await this.handleAmpInstanceStatus(args);
          break;
        case "amp_control_instance":
          response = await this.handleAmpControlInstance(args);
          break;
        case "amp_create_instance":
          response = await this.handleAmpCreateInstance(args);
          break;
        case "amp_console_exec":
          response = await this.handleAmpConsoleExec(args);
          break;
        case "amp_manage_schedules":
          response = await this.handleAmpManageSchedules(args);
          break;

        // B. Universal Diagnostics, Logs & Health Probe Tools (4)
        case "diagnose_instance":
          response = await this.handleDiagnoseInstance(args, execution);
          break;
        case "analyze_logs":
          response = await this.handleAnalyzeLogs(args);
          break;
        case "stream_instance_logs":
          response = await this.handleStreamInstanceLogs(args);
          break;
        case "probe_server_health":
          response = await this.handleProbeServerHealth(args);
          break;

        // C. Mod, Plugin & Configuration Management Tools (6)
        case "scan_mods_and_plugins":
          response = await this.handleScanModsAndPlugins(args, execution);
          break;
        case "detect_conflicts":
          response = await this.handleDetectConflicts(args);
          break;
        case "resolve_conflicts":
          response = await this.handleResolveConflicts(args);
          break;
        case "check_mod_updates":
          response = await this.handleCheckModUpdates(args, execution);
          break;
        case "inspect_config":
          response = await this.handleInspectConfig(args);
          break;
        case "patch_config":
          response = await this.handlePatchConfig(args);
          break;

        // D. Save Backup, Delta Sync & Transactional Deployment Tools (4)
        case "backup_save":
          response = await this.handleBackupSave(args);
          break;
        case "restore_save":
          response = await this.handleRestoreSave(args);
          break;
        case "sync_files":
          response = await this.handleSyncFiles(args);
          break;
        case "deploy_pipeline":
          response = await this.handleDeployPipeline(args);
          break;

        // E. Automated Testing, Bisection & Audit Ledger Tools (4)
        case "bisect_crashing_mods":
          response = await this.handleBisectCrashingMods(args);
          break;
        case "cross_version_check":
          response = await this.handleCrossVersionCheck(args, execution);
          break;
        case "get_action_history":
          response = await this.handleGetActionHistory(args);
          break;
        case "rollback_action":
          response = await this.handleRollbackAction(args);
          break;

        default:
          response = createMcpResponse({
            ok: false,
            tool: name,
            summary: `Unknown MCP tool '${name}'.`,
            data: {
              requestedTool: name,
              availableTools: MCP_TOOL_DEFINITIONS.map((t) => t.name),
            },
            warnings: [`Tool '${name}' is not registered.`],
            nextSuggestedActions: [
              {
                tool: "amp_list_instances",
                reason: "List available AMP instances across your fleet.",
              },
            ],
          });
          break;
      }

      if (this.demoMode) response.warnings = [...(response.warnings ?? []), "DEMO MODE: instance operations may be simulated; no live state is implied."];
      if (operationId) this.actionLedger.updateActionStatus(operationId, response.ok ? "success" : "failure");
      return attachMcpContent(response as McpToolResponse<T>);
    } catch (err) {
      if (operationId) this.actionLedger.updateActionStatus(operationId, "failure");
      else execution.signal?.throwIfAborted();
      const errorMsg = ampClientMod.publicErrorMessage(err);
      const errorResponse = createMcpResponse<unknown>({
        ok: false,
        tool: canonicalName,
        summary: `Tool '${canonicalName}' failed: ${errorMsg}`,
        data: {
          error: errorMsg,
          // Never echo raw tool inputs: they can contain passwords or configuration secrets.
        },
        warnings: [errorMsg],
        nextSuggestedActions: [
          {
            tool: "get_action_history",
            reason: "Check recent action history and audit status.",
            suggestedArgs: { last: 10 },
          },
        ],
      });
      return attachMcpContent(errorResponse as McpToolResponse<T>);
    } finally { for (const release of releases.reverse()) release(); }
  }

  // ==========================================================================
  // Internal Helpers
  // ==========================================================================

  private requireAmpOrDemo(): void {
    if (!this.ampClient && !this.demoMode) throw new Error("AMP is not configured. Set AMP_API_URL and credentials; demoMode must be explicitly enabled for simulation.");
  }

  /** Whether this particular invocation changes state. Read-only uses of dual-purpose tools are not mutations. */
  private isMutatingCall(canonicalName: string, args: Record<string, unknown>): boolean {
    if (args.dryRun === true) return false;
    if (canonicalName === "amp_console_exec") return typeof args.command === "string" && args.command.trim().length > 0;
    if (canonicalName === "amp_manage_schedules") return ["enable", "disable"].includes(String(args.action ?? "list").toLowerCase());
    if (canonicalName === "bisect_crashing_mods") return args.mode === "runtime";
    return MUTATING_TOOLS.has(canonicalName);
  }

  private unknownProfileError(profileName: string): Error {
    const names = this.profileManager.listProfiles().map((p) => p.profileName);
    return new Error(`Unknown profile '${profileName}'. ${names.length > 0 ? `Configured profiles: ${names.join(", ")}.` : "No profiles are configured."}`);
  }

  /**
   * Configured profiles whose directories overlap `target`. Only local-transport profiles are compared for
   * instance-owned paths (an AMP-transport profile's paths are virtual and would resolve to unrelated local
   * directories); staging directories are local for every transport.
   */
  private profilesOverlapping(target: string, includeStaging = false): Array<{ profile: ServerProfile; path: string }> {
    // An unresolvable target cannot be treated as an unowned path.
    const canonical = syncEngineMod.canonicalLocalPath(target);
    const hits: Array<{ profile: ServerProfile; path: string }> = [];
    for (const profile of this.profileManager.listProfiles({ expandPaths: true })) {
      const owned: Array<string | undefined> = profile.transport === "local"
        ? [profile.paths?.remoteMods, profile.paths?.remoteSavePath, ...(profile.paths?.configFiles ?? [])]
        : [];
      if (includeStaging) owned.push(profile.paths?.localStagingMods);
      for (const candidate of owned) {
        if (typeof candidate !== "string" || !candidate) continue;
        let resolved: string;
        try { resolved = syncEngineMod.canonicalLocalPath(candidate); } catch { continue; }
        if (localPathsOverlap(resolved, canonical)) { hits.push({ profile, path: candidate }); break; }
      }
    }
    return hits;
  }

  /** AMP instances of configured local-transport profiles that own the path a mutating tool is about to touch. */
  private inferInstanceOwners(canonicalName: string, args: Record<string, unknown>): Array<{ profileName: string; apiUrl: string; instanceId: string }> {
    // A ledger rollback writes to the path its action recorded.
    const target = canonicalName === "rollback_action"
      ? this.actionLedger.getAction(String(args.actionId))?.rollbackData?.targetPath
      : args[INSTANCE_PATH_ARGUMENT[canonicalName] ?? ""];
    // With AMP file transport the target is a path inside the instance, not a local directory.
    if (typeof target !== "string" || !target.trim() || (canonicalName === "sync_files" && args.useAmpFileManager === true)) return [];
    const owners = new Map<string, { profileName: string; apiUrl: string; instanceId: string }>();
    for (const { profile } of this.profilesOverlapping(target)) {
      if (!profile.amp?.instanceId) continue;
      this.verifyOwnerController(profile, target, canonicalName === "restore_save" || canonicalName === "rollback_action");
      owners.set(`${profile.amp.apiUrl}\n${profile.amp.instanceId}`, { profileName: profile.profileName, apiUrl: profile.amp.apiUrl, instanceId: profile.amp.instanceId });
    }
    return [...owners.values()];
  }

  /**
   * Validates a caller-supplied quarantine directory (for previews as well) and returns the path to lock when it
   * lies outside modsDir, where the modsDir lock does not cover it.
   */
  private checkQuarantineDir(args: Record<string, unknown>): string | undefined {
    if (typeof args.quarantineDir !== "string" || typeof args.modsDir !== "string" || !args.modsDir.trim()) return undefined;
    if (!args.quarantineDir.trim()) throw new Error("quarantineDir must not be empty.");
    const quarantine = syncEngineMod.assertSafeTarget(args.quarantineDir);
    const canonicalQuarantine = syncEngineMod.canonicalLocalPath(quarantine);
    const canonicalMods = syncEngineMod.canonicalLocalPath(args.modsDir);
    const fromMods = path.relative(canonicalMods, canonicalQuarantine);
    const fromQuarantine = path.relative(canonicalQuarantine, canonicalMods);
    if (fromQuarantine === "" || (fromQuarantine !== ".." && !fromQuarantine.startsWith(`..${path.sep}`) && !path.isAbsolute(fromQuarantine))) {
      throw new Error("quarantineDir must not be modsDir or one of its ancestors.");
    }
    if (fromMods !== ".." && !fromMods.startsWith(`..${path.sep}`) && !path.isAbsolute(fromMods)) return undefined;
    const hit = this.profilesOverlapping(quarantine, true)[0];
    if (hit) throw new Error(`quarantineDir overlaps '${hit.path}' of configured profile '${hit.profile.profileName}'; quarantined files must not land in a managed directory.`);
    return quarantine;
  }

  /** The single configured profile whose `field` path is exactly `target`; undefined when none or several match. */
  private profileByPath(field: "localStagingMods" | "remoteMods" | "remoteSavePath", target: string | undefined): ServerProfile | undefined {
    if (!target) return undefined;
    let canonical: string;
    try { canonical = syncEngineMod.canonicalLocalPath(target); } catch { return undefined; }
    const matches = this.profileManager.listProfiles({ expandPaths: true }).filter((profile) => {
      const candidate = profile.paths?.[field];
      if (typeof candidate !== "string" || !candidate || (field !== "localStagingMods" && profile.transport !== "local")) return false;
      try { return syncEngineMod.canonicalLocalPath(candidate) === canonical; } catch { return false; }
    });
    return matches.length === 1 ? matches[0] : undefined;
  }

  // Even previews must establish the owner for the instance lock. Before a save
  // replacement, ensure the configured client can actually query that owner.
  private verifyOwnerController(profile: ServerProfile, targetPath: string, checkClient: boolean): void {
    const { apiUrl, instanceId } = profile.amp!;
    const refused = (reason: string): Error => new Error(`${reason}, so the state of AMP instance '${instanceId}' of profile '${profile.profileName}' cannot be verified and '${targetPath}' is not replaced. No instance was queried or stopped. Run this server against the controller that profile names, or correct the profile's amp.apiUrl.`);
    const usable = "an absolute HTTP(S) URL without a query or fragment";
    const profileController = canonicalControllerIdentity(apiUrl);
    const clientController = checkClient && this.ampClient ? canonicalControllerIdentity(this.ampClient.getApiUrl?.()) : undefined;
    if (checkClient && this.ampClient && !clientController) throw refused(`The configured AMP client does not report a usable controller URL (${usable})`);
    if (!profileController) throw refused(`Profile '${profile.profileName}' does not name a usable AMP controller URL (${usable})`);
    if (clientController && profileController !== clientController) throw refused(`Profile '${profile.profileName}' is bound to a different AMP controller than the configured AMP client`);
  }

  /**
   * A running server can overwrite a restored save. Verify every owner before
   * reading any state so a bad binding never proposes stopping a different server.
   * With no client the local file workflow cannot check the running state.
   */
  private async runningSaveOwner(targetPath: string): Promise<{ instanceId: string; message: string } | undefined> {
    if (!this.ampClient) return undefined;
    const owners = this.profilesOverlapping(targetPath).filter(({ profile }) => Boolean(profile.amp?.instanceId));
    for (const { profile } of owners) this.verifyOwnerController(profile, targetPath, true);
    for (const { profile } of owners) {
      const instanceId = profile.amp!.instanceId;
      const appState = (await this.ampClient.getStatus(instanceId)).appState;
      if (appState !== "Stopped" && appState !== "Failed") {
        return { instanceId, message: `AMP instance '${instanceId}' of profile '${profile.profileName}' is ${appState}; it must be Stopped (or Failed) before '${targetPath}' is restored.` };
      }
    }
    return undefined;
  }

  /** True while a recovery artifact registered under `owner` may still exist. Unreadable records count as owned. */
  private ownerHasRecoveryArtifacts(owner: string): boolean {
    const directory = path.join(syncEngineMod.operationStateDir(), "recovery-artifacts");
    if (!fs.existsSync(directory)) return false;
    for (const name of fs.readdirSync(directory)) {
      if (!name.endsWith(".json")) continue;
      let record: { owner?: unknown; artifactPath?: unknown };
      try { record = JSON.parse(fs.readFileSync(path.join(directory, name), "utf8")) as typeof record; } catch { return true; }
      if (record?.owner !== owner) continue;
      // Gone for good only when its parent is reachable; an unmounted volume keeps the artifact.
      if (typeof record.artifactPath !== "string" || fs.existsSync(record.artifactPath) || !fs.existsSync(path.dirname(record.artifactPath))) return true;
    }
    return false;
  }

  /**
   * Closes in-flight markers whose process died on this host and that own no recovery artifact. Markers that
   * own artifacts stay pending (and pinned) for the operator; markers of live or foreign processes are never touched.
   */
  private reconcileOrphanedToolRequests(): void {
    for (const entry of this.actionLedger.getHistory({ type: "test", status: "pending" })) {
      const details = entry.details ?? {};
      if (details.kind !== TOOL_REQUEST_KIND || details.hostname !== os.hostname() || typeof details.pid !== "number") continue;
      if (details.pid === process.pid || processIsAlive(details.pid)) continue;
      if (this.ownerHasRecoveryArtifacts(String(details.operationOwner ?? ""))) continue;
      this.actionLedger.updateActionStatus(entry.actionId, "failure", {
        orphaned: true,
        orphanedAt: new Date().toISOString(),
        orphanReason: `Process ${details.pid} exited before '${String(details.tool ?? "the tool")}' completed; it registered no recovery artifacts.`,
      });
    }
  }

  /** In-flight markers that could not be closed automatically and need an operator's attention. */
  public listUnresolvedToolRequests(): UnresolvedToolRequest[] {
    // A process can die after this server started; apply the same rule again so the listing is never stale.
    try { this.reconcileOrphanedToolRequests(); } catch { /* the entries are listed below either way */ }
    const unresolved: UnresolvedToolRequest[] = [];
    for (const entry of this.actionLedger.getHistory({ type: "test", status: "pending" })) {
      const details = entry.details ?? {};
      const tagged = details.kind === TOOL_REQUEST_KIND;
      if (!tagged && !(typeof details.tool === "string" && entry.description === `Requested ${details.tool}`)) continue;
      const pid = typeof details.pid === "number" ? details.pid : null;
      const hostname = typeof details.hostname === "string" ? details.hostname : null;
      let reason: UnresolvedToolRequest["reason"];
      if (!tagged || pid === null || hostname === null) reason = "untagged";
      else if (hostname !== os.hostname()) reason = "other-host";
      else if (pid === process.pid) continue;
      else if (processIsAlive(pid)) reason = "process-still-running";
      else reason = "owns-recovery-artifacts";
      unresolved.push({ actionId: entry.actionId, tool: String(details.tool ?? "unknown"), timestamp: entry.timestamp, pid, hostname, reason });
    }
    return unresolved;
  }

  private async fetchRawInstances(): Promise<AmpInstance[]> {
    this.requireAmpOrDemo();
    if (this.ampClient) return this.ampClient.listInstances();
    return Array.from(this.fallbackInstances.values()).map(inst => structuredClone(inst));
  }

  private async fetchEnrichedInstances(): Promise<EnrichedAmpInstance[]> {
    const raw = await this.fetchRawInstances();
    return raw.map((inst) => {
      const adapter = this.adapterRegistry.resolveAdapter(inst);
      return {
        ...inst,
        gameFamily: adapter.id,
        adapterDisplayName: adapter.displayName,
      };
    });
  }

  private inferGameFamilyFromDirectory(dirPath: string | undefined): GameFamilyId | undefined {
    if (!dirPath || !fs.existsSync(dirPath)) {
      return undefined;
    }

    try {
      const stat = fs.statSync(dirPath);
      const lowerDir = dirPath.toLowerCase();
      const files = stat.isDirectory()
        ? fs.readdirSync(dirPath)
        : [path.basename(dirPath)];
      const lowerFiles = files.map((f) => f.toLowerCase());

      if (lowerFiles.some((f) => f.endsWith(".jar"))) {
        return "minecraft";
      }
      if (
        lowerFiles.some(
          (f) => f.endsWith(".pak") || f.endsWith(".uplugin") || f === "palworldsettings.ini"
        )
      ) {
        return "steam-ue";
      }
      if (
        lowerFiles.some(
          (f) =>
            f === "mod.info" ||
            f.endsWith(".cs") ||
            f.endsWith(".smx") ||
            f.endsWith(".sp")
        )
      ) {
        return "source-zomboid";
      }
      if (
        lowerDir.includes("bepinex") ||
        lowerFiles.some((f) => f === "bepinex" || f === "modinfo.xml")
      ) {
        return "bepinex";
      }
      // Probe one level deeper for real-world mod folder layouts (r2modman BepInEx/plugins/<Author-Mod>/,
      // 7DTD Mods/<Mod>/ModInfo.xml, Project Zomboid mods/<Mod>/mod.info, Satisfactory Mods/<Mod>/*.uplugin,
      // BeamMP Resources/Server/<Plugin>/main.lua).
      if (stat.isDirectory()) {
        for (const entry of fs.readdirSync(dirPath, { withFileTypes: true }).slice(0, 64)) {
          if (!entry.isDirectory()) continue;
          const nested = fs.readdirSync(path.join(dirPath, entry.name)).map((f) => f.toLowerCase());
          if (nested.some((f) => f.endsWith(".uplugin") || f.endsWith(".pak"))) return "steam-ue";
          if (nested.includes("modinfo.xml") || (nested.includes("manifest.json") && nested.some((f) => f.endsWith(".dll")))) return "bepinex";
          if (nested.includes("mod.info") || nested.includes("addon.json") || nested.includes("meta.cpp")) return "source-zomboid";
          if (nested.includes("info.json") || nested.includes("main.lua")) return "generic-amp";
        }
      }
      // Fall back to loose .dll -> bepinex only when no Steam/Source/CS2/generic runtime markers exist.
      if (
        lowerFiles.some((f) => f.endsWith(".dll")) &&
        !lowerDir.includes("counterstrikesharp") &&
        !lowerFiles.some((f) => f === "steam_api64.dll" || f === "tier0.dll")
      ) {
        return "bepinex";
      }
      if (
        lowerFiles.some(
          (f) =>
            f === "mod-list.json" ||
            f === "modinfo.json" ||
            f.endsWith(".tmod") ||
            f.endsWith(".zip")
        )
      ) {
        return "generic-amp";
      }
    } catch {
      // Ignore directory read errors
    }

    return undefined;
  }

  private inferGameFamilyFromConfigPath(filePath: string, content?: string): GameFamilyId {
    const lower = filePath.toLowerCase();
    if (
      lower.endsWith(".properties") ||
      lower.includes("server.properties") ||
      lower.includes("spigot") ||
      lower.includes("paper") ||
      lower.includes("forge") ||
      lower.includes("fabric")
    ) {
      return "minecraft";
    }
    const baseName = path.posix.basename(lower.replace(/\\/g, "/"));
    if (
      lower.includes("palworld") ||
      lower.includes("gameusersettings.ini") ||
      baseName === "game.ini" ||
      lower.includes("engine.ini") ||
      lower.includes("enshrouded")
    ) {
      return "steam-ue";
    }
    if (
      lower.includes("bepinex") ||
      lower.includes("valheim") ||
      lower.includes("vrising") ||
      lower.endsWith("serverconfig.xml") ||
      lower.endsWith("modinfo.xml")
    ) {
      return "bepinex";
    }
    if (
      lower.includes("servertest.ini") ||
      lower.includes("sandboxvars.lua") ||
      lower.includes("zomboid") ||
      lower.includes("oxide") ||
      lower.includes("server.cfg") ||
      lower.includes("serverdz.cfg")
    ) {
      return "source-zomboid";
    }
    if (content && /OptionSettings\s*=\s*\(/i.test(content)) {
      return "steam-ue";
    }
    if (content && /SandboxVars\s*=/i.test(content)) {
      return "source-zomboid";
    }
    return "generic-amp";
  }

  private resolveAdapterForContext(context: {
    gameFamily?: GameFamilyId;
    instance?: Partial<AmpInstance> & { templateName?: string };
    modsDir?: string;
    savePath?: string;
    configPath?: string;
    logContent?: string;
  }): IGameAdapter {
    if (context.gameFamily) {
      return this.adapterRegistry.getAdapter(context.gameFamily);
    }
    let nameMatched: IGameAdapter | undefined;
    if (context.instance) {
      // What AMP's module/template says the instance runs is decisive, also when it says "generic" (Factorio,
      // Terraria); a match on the operator's display name alone is a hint that directory, save and log evidence outrank.
      const resolved = this.adapterRegistry.resolveAdapterWithEvidence(context.instance);
      if (resolved.evidence === "explicit" || resolved.evidence === "identity") {
        return resolved.adapter;
      }
      if (resolved.evidence === "name" && resolved.adapter.id !== "generic-amp") {
        nameMatched = resolved.adapter;
      }
    }
    if (context.modsDir) {
      const fromMods = this.inferGameFamilyFromDirectory(context.modsDir);
      if (fromMods) {
        return this.adapterRegistry.getAdapter(fromMods);
      }
    }
    if (context.savePath) {
      const fromSave = this.saveBackupManager.detectGameFamilyFromSave(context.savePath);
      if (fromSave !== "generic-amp") {
        return this.adapterRegistry.getAdapter(fromSave);
      }
    }
    if (context.logContent) {
      const fromLog = this.logAnalyzer.detectGameFamily(context.logContent);
      if (fromLog !== "generic-amp") {
        return this.adapterRegistry.getAdapter(fromLog);
      }
    }
    if (nameMatched) {
      return nameMatched;
    }
    if (context.configPath) {
      const fromCfg = this.inferGameFamilyFromConfigPath(context.configPath);
      return this.adapterRegistry.getAdapter(fromCfg);
    }
    return this.adapterRegistry.getAdapter("generic-amp");
  }

  // ==========================================================================
  // Category A Handlers: AMP Fleet & Instance Lifecycle Tools (1-6)
  // ==========================================================================

  private async handleAmpListInstances(
    args: Record<string, unknown>
  ): Promise<McpToolResponse> {
    const targetId = typeof args.targetId === "string" ? args.targetId : undefined;
    const gameFamily =
      typeof args.gameFamily === "string"
        ? (args.gameFamily as GameFamilyId)
        : undefined;
    const runningOnly = Boolean(args.runningOnly ?? false);

    let instances = await this.fetchEnrichedInstances();
    if (targetId) {
      instances = instances.filter((i) => i.targetId === targetId);
    }
    if (gameFamily) {
      instances = instances.filter((i) => i.gameFamily === gameFamily);
    }
    if (runningOnly) {
      instances = instances.filter((i) => i.running);
    }

    // Suggestions name only instances that exist; an empty fleet yields none.
    const firstInstanceId = instances[0]?.instanceId;
    const stoppedInstance = instances.find((i) => !i.running);

    return createMcpResponse({
      ok: true,
      tool: "amp_list_instances",
      summary: `Discovered ${instances.length} AMP instance(s) across fleet (${instances.filter((i) => i.running).length} running).`,
      data: {
        totalCount: instances.length,
        runningCount: instances.filter((i) => i.running).length,
        instances,
      },
      nextSuggestedActions: firstInstanceId === undefined ? [] : [
        {
          tool: "amp_instance_status",
          reason: `Inspect live metrics and status for instance '${firstInstanceId}'.`,
          suggestedArgs: { instanceId: firstInstanceId },
        },
        ...(stoppedInstance
          ? [
              {
                tool: "diagnose_instance",
                reason: `Diagnose stopped instance '${stoppedInstance.instanceId}' (${stoppedInstance.friendlyName}).`,
                suggestedArgs: {
                  instanceId: stoppedInstance.instanceId,
                  gameFamily: stoppedInstance.gameFamily,
                },
              },
            ]
          : [
              {
                tool: "diagnose_instance",
                reason: `Run multi-layer health diagnosis on '${firstInstanceId}'.`,
                suggestedArgs: { instanceId: firstInstanceId },
              },
            ]),
      ],
    });
  }

  private async handleAmpInstanceStatus(
    args: Record<string, unknown>
  ): Promise<McpToolResponse> {
    this.requireAmpOrDemo();
    const requested = String(args.instanceId);
    const allInstances = await this.fetchEnrichedInstances();
    const matched = allInstances.find(item => item.instanceId === requested)
      ?? allInstances.find(item => item.instanceName === requested);
    const instanceId = matched?.instanceId ?? requested;
    let liveStatus: {
      appState: AmpInstance["appState"];
      running: boolean;
      uptime?: string;
      metrics?: AmpInstance["metrics"];
    };
    if (this.ampClient) {
      const status = await this.ampClient.getStatus(instanceId);
      liveStatus = {
        appState: status.appState,
        running: status.running,
        uptime: status.uptime,
        metrics: status.metrics ?? matched?.metrics,
      };
    } else {
      if (!matched) throw new Error(`Unknown demo instance '${requested}'`);
      liveStatus = { appState: matched.appState, running: matched.running, metrics: matched.metrics };
    }

    const adapter = this.adapterRegistry.resolveAdapter(
      matched ?? { instanceId, instanceName: instanceId }
    );

    return createMcpResponse({
      ok: true,
      tool: "amp_instance_status",
      summary: `Instance '${instanceId}' is ${liveStatus.appState} (running: ${liveStatus.running}, adapter: ${adapter.id}).`,
      data: {
        instanceId,
        gameFamily: adapter.id,
        adapterDisplayName: adapter.displayName,
        appState: liveStatus.appState,
        running: liveStatus.running,
        uptime: liveStatus.uptime,
        metrics: liveStatus.metrics,
        instance: matched ?? null,
      },
      nextSuggestedActions: liveStatus.running
        ? [
            // Only with the instance's real endpoint; a guessed port would probe some other server.
            ...(matched?.port
              ? [
                  {
                    tool: "probe_server_health",
                    reason: "Probe network protocol latency and player status.",
                    suggestedArgs: {
                      host: matched.ip && matched.ip !== "0.0.0.0" ? matched.ip : "127.0.0.1",
                      port: matched.port,
                    },
                  },
                ]
              : []),
            {
              tool: "amp_console_exec",
              reason: "Read recent live console entries from the running instance.",
              suggestedArgs: { instanceId, readUpdates: true },
            },
          ]
        : [
            {
              tool: "diagnose_instance",
              reason: "Diagnose logs and configuration before starting the stopped instance.",
              suggestedArgs: { instanceId, gameFamily: adapter.id },
            },
            {
              tool: "amp_control_instance",
              reason: "Start the stopped AMP instance.",
              suggestedArgs: { instanceId, action: "start" },
            },
          ],
    });
  }

  private async handleAmpControlInstance(
    args: Record<string, unknown>
  ): Promise<McpToolResponse> {
    this.requireAmpOrDemo();
    const instanceId = String(args.instanceId);
    const action = args.action as
      | "start"
      | "stop"
      | "restart"
      | "kill"
      | "update";
    const dryRun = Boolean(args.dryRun ?? false);

    const existing = this.fallbackInstances.get(instanceId);
    const adapter = this.adapterRegistry.resolveAdapter({
      ...(existing ?? {}),
      instanceId,
      gameFamily:
        typeof args.gameFamily === "string"
          ? (args.gameFamily as GameFamilyId)
          : undefined,
    });

    let apiResult: Record<string, unknown> = { status: "simulated", dryRun };

    if (!dryRun) {
      if (this.ampClient) {
        const method = {
          start: "startInstance", stop: "stopInstance", restart: "restartInstance",
          kill: "killInstance", update: "updateApplication",
        } as const;
        apiResult = await this.ampClient[method[action]](instanceId);
      } else {
        if (!existing) throw new Error(`Unknown demo instance '${instanceId}'`);
        if (action === "update") {
          existing.appState = "Updating";
          existing.running = false;
        } else {
          existing.running = action === "start" || action === "restart";
          existing.appState = existing.running ? "Ready" : "Stopped";
        }
      }
    }

    const ledgerEntry = this.actionLedger.recordAction({
      type: "instance_control",
      instanceId,
      gameFamily: adapter.id,
      description: `${dryRun ? "[DRY-RUN] " : ""}Executed '${action}' on AMP instance '${instanceId}'.`,
      status: "success",
      dryRun,
      details: { action, apiResult },
    });

    return createMcpResponse({
      ok: true,
      tool: "amp_control_instance",
      actionId: ledgerEntry.actionId,
      dryRun,
      summary: `${dryRun ? "[Dry Run] Would execute" : "Executed"} '${action}' on AMP instance '${instanceId}'.`,
      data: {
        instanceId,
        action,
        gameFamily: adapter.id,
        dryRun,
        result: apiResult,
      },
      nextSuggestedActions: [
        {
          tool: "amp_instance_status",
          reason: `Verify updated state of instance '${instanceId}'.`,
          suggestedArgs: { instanceId },
        },
        {
          tool: "stream_instance_logs",
          reason: `Tail console logs for '${instanceId}' after '${action}'.`,
          suggestedArgs: { instanceId },
        },
      ],
    });
  }

  private async handleAmpCreateInstance(
    args: Record<string, unknown>
  ): Promise<McpToolResponse> {
    this.requireAmpOrDemo();
    const createOpts = {
      // No default: the client resolves the only ADS target itself, or fails asking for its GUID.
      targetAdsInstance:
        typeof args.targetAdsInstance === "string" && args.targetAdsInstance.trim()
          ? args.targetAdsInstance
          : undefined,
      module: String(args.module),
      instanceName: String(args.instanceName),
      friendlyName: String(args.friendlyName),
      ipBinding: typeof args.ipBinding === "string" ? args.ipBinding : "0.0.0.0",
      portNumber: Number(args.portNumber),
      // licenceKey is accepted for compatibility only: CreateInstance has no such parameter.
      adminUsername:
        typeof args.adminUsername === "string" ? args.adminUsername : undefined,
      adminPassword:
        typeof args.adminPassword === "string" ? args.adminPassword : undefined,
      provisionSettings:
        args.provisionSettings && typeof args.provisionSettings === "object"
          ? (args.provisionSettings as Record<string, string>)
          : undefined,
      startOnBoot: Boolean(args.startOnBoot ?? false),
    } satisfies CreateAmpInstanceOptions;
    const dryRun = Boolean(args.dryRun ?? false);

    const adapter = this.adapterRegistry.resolveAdapter({
      module: createOpts.module,
      instanceName: createOpts.instanceName,
      friendlyName: createOpts.friendlyName,
    });

    const autoConfigure = args.autoConfigure === true;
    // Demo mode keeps the requested name as the identifier; a real AMP instance is identified by the GUID that was sent.
    let createdInstanceId: string | null = this.ampClient ? null : createOpts.instanceName;
    let createdTarget: string | null = createOpts.targetAdsInstance ?? null;
    let apiResult: unknown = { status: dryRun ? "dry-run" : "created" };

    if (!dryRun) {
      if (this.ampClient) {
        const created = await this.ampClient.createInstance({ ...createOpts, autoConfigure });
        createdInstanceId = created.instanceId;
        createdTarget = created.targetAdsInstance;
        apiResult = created.result;
      } else {
        const newInst: AmpInstance = {
          instanceId: createOpts.instanceName,
          targetId: createOpts.targetAdsInstance ?? "local-ads-01",
          instanceName: createOpts.instanceName,
          friendlyName: createOpts.friendlyName,
          module: createOpts.module,
          appState: createOpts.startOnBoot ? "Ready" : "Stopped",
          running: Boolean(createOpts.startOnBoot),
          ip: createOpts.ipBinding,
          port: createOpts.portNumber,
        };
        this.fallbackInstances.set(newInst.instanceId, newInst);
      }
    }

    // What is returned and journaled: never the admin password, a licence key or provisioning values.
    const requested = {
      targetAdsInstance: createOpts.targetAdsInstance ?? null,
      module: createOpts.module,
      instanceName: createOpts.instanceName,
      friendlyName: createOpts.friendlyName,
      ipBinding: createOpts.ipBinding,
      portNumber: createOpts.portNumber,
      adminUsername: createOpts.adminUsername ?? null,
      provisionSettingNames: Object.keys(createOpts.provisionSettings ?? {}),
      startOnBoot: createOpts.startOnBoot,
      autoConfigure,
    };
    // With autoConfigure AMP picks the name and ports itself, so the requested ones are hints, not facts.
    const outcome = autoConfigure
      ? `AMP instance (${createOpts.module}) with autoConfigure; AMP chooses its name and ports, the requested '${createOpts.friendlyName}' / port ${createOpts.portNumber} are hints only`
      : `AMP instance '${createOpts.friendlyName}' (${createOpts.module}) on port ${createOpts.portNumber}`;
    const warnings = [
      ...(typeof args.licenceKey === "string" ? ["licenceKey was ignored: ADSModule/CreateInstance takes no licence key."] : []),
      ...(autoConfigure && !dryRun ? ["autoConfigure is on: confirm the actual instance name and ports with amp_list_instances before using them."] : []),
    ];

    const ledgerEntry = this.actionLedger.recordAction({
      type: "instance_control",
      instanceId: createdInstanceId ?? undefined,
      gameFamily: adapter.id,
      description: `${dryRun ? "[DRY-RUN] Validated provisioning of" : "Requested provisioning of"} ${outcome}.`,
      status: "success",
      dryRun,
      details: { requested, targetAdsInstance: createdTarget, apiResult },
    });

    return createMcpResponse({
      ok: true,
      tool: "amp_create_instance",
      actionId: ledgerEntry.actionId,
      dryRun,
      summary: `${dryRun ? "[Dry Run] Validated provisioning of" : "Requested provisioning of"} ${outcome} (${adapter.id})${createdInstanceId && !dryRun ? `; instanceId '${createdInstanceId}'` : ""}.`,
      data: {
        // null on a dry run against AMP: the identifier exists only once the instance was requested.
        instanceId: createdInstanceId,
        targetAdsInstance: createdTarget,
        autoConfigure,
        gameFamily: adapter.id,
        adapterDisplayName: adapter.displayName,
        options: requested,
        result: apiResult,
      },
      warnings: warnings.length > 0 ? warnings : undefined,
      nextSuggestedActions: createdInstanceId && !dryRun
        ? [
            {
              tool: "amp_instance_status",
              reason: `Check provisioning status of '${createdInstanceId}'.`,
              suggestedArgs: { instanceId: createdInstanceId },
            },
            {
              tool: "amp_control_instance",
              reason: `Preview starting the newly provisioned instance '${createdInstanceId}'.`,
              suggestedArgs: { instanceId: createdInstanceId, action: "start", dryRun: true },
            },
          ]
        : [
            {
              tool: "amp_list_instances",
              reason: "Review the existing fleet before provisioning.",
            },
          ],
    });
  }

  private async handleAmpConsoleExec(
    args: Record<string, unknown>
  ): Promise<McpToolResponse> {
    this.requireAmpOrDemo();
    const instanceId = String(args.instanceId);
    const command =
      typeof args.command === "string" && args.command.trim().length > 0
        ? args.command.trim()
        : undefined;
    const readUpdates = args.readUpdates !== false;
    const limit = typeof args.limit === "number" && args.limit > 0 ? args.limit : 50;

    let sendResult: Record<string, unknown> | undefined;
    if (command) {
      if (this.ampClient) {
        sendResult = await this.ampClient.sendConsoleMessage(command, instanceId);
      } else {
        const logs = this.fallbackConsoleLogs.get(instanceId) ?? [];
        logs.push({
          timestamp: new Date().toISOString(),
          source: "ConsoleCommand",
          type: "Input",
          contents: `> ${scrubEmbeddedSecrets(command)}`,
        });
        this.fallbackConsoleLogs.set(instanceId, logs);
      }
    }

    let entries: AmpConsoleEntry[] = [];
    if (readUpdates) {
      const updates = this.ampClient
        ? (await this.ampClient.getConsoleUpdates(instanceId)).entries
        : this.fallbackConsoleLogs.get(instanceId) ?? [];
      entries = updates.slice(-limit);
    }

    // Console text is returned as the instance printed it, minus recognisable credentials; the command echo too.
    const shownCommand = command === undefined ? undefined : scrubEmbeddedSecrets(command);
    const shownEntries = scrubOutward(entries);
    return createMcpResponse({
      ok: true,
      tool: "amp_console_exec",
      summary: shownCommand !== undefined
        ? `Sent console command '${shownCommand}' to '${instanceId}' and retrieved ${entries.length} console entry(s).`
        : `Retrieved ${entries.length} recent console entry(s) from '${instanceId}'.`,
      data: {
        instanceId,
        commandSent: shownCommand ?? null,
        sendResult: scrubOutward(sendResult),
        entriesCount: entries.length,
        entries: shownEntries,
      },
      nextSuggestedActions: [
        {
          tool: "analyze_logs",
          reason: "Analyze the retrieved console output for root causes or warnings.",
          suggestedArgs: {
            logContent: shownEntries.map((e) => e.contents).join("\n"),
          },
        },
        {
          tool: "amp_instance_status",
          reason: "Inspect live server telemetry metrics.",
          suggestedArgs: { instanceId },
        },
      ],
    });
  }

  private async handleAmpManageSchedules(
    args: Record<string, unknown>
  ): Promise<McpToolResponse> {
    this.requireAmpOrDemo();
    const instanceId = String(args.instanceId);
    const action = String(args.action ?? "list");
    const triggerId = typeof args.triggerId === "string" ? args.triggerId.trim() : undefined;
    const enabledFlag = action === "enable";
    if (action !== "list") {
      if (!triggerId) throw new Error(`triggerId is required when amp_manage_schedules action is '${action}'.`);
      if (this.ampClient) {
        await this.ampClient.setTriggerEnabled(triggerId, enabledFlag, instanceId);
      } else {
        const trigger = this.fallbackSchedules.get(instanceId)?.find(item => item.id === triggerId);
        if (!trigger) throw new Error(`Unknown demo trigger '${triggerId}'`);
        trigger.enabled = enabledFlag;
      }
    }

    const triggers = this.ampClient
      ? await this.ampClient.getSchedules(instanceId)
      : this.fallbackSchedules.get(instanceId) ?? [];

    return createMcpResponse({
      ok: true,
      tool: "amp_manage_schedules",
      summary:
        action === "list"
          ? `Listed ${triggers.length} scheduled trigger(s) on instance '${instanceId}'.`
          : `Set schedule trigger '${triggerId}' to enabled=${enabledFlag} on instance '${instanceId}'.`,
      data: {
        instanceId,
        action,
        triggerId: triggerId ?? null,
        triggers,
      },
      nextSuggestedActions: [
        {
          tool: "amp_instance_status",
          reason: `Check status of instance '${instanceId}'.`,
          suggestedArgs: { instanceId },
        },
      ],
    });
  }

  // ==========================================================================
  // Category B Handlers: Universal Diagnostics, Logs & Health Probe Tools (7-10)
  // ==========================================================================

  private async handleDiagnoseInstance(
    args: Record<string, unknown>, execution: AmpToolExecution
  ): Promise<McpToolResponse> {
    const instanceId =
      typeof args.instanceId === "string" ? args.instanceId : undefined;
    const profileName =
      typeof args.profileName === "string" ? args.profileName : undefined;
    const profile = profileName
      ? this.profileManager.getProfile(profileName, true)
      : undefined;
    // A mistyped name must not turn into an empty, "nothing wrong" diagnosis.
    if (profileName && !profile) throw this.unknownProfileError(profileName);

    const explicitFamily =
      typeof args.gameFamily === "string"
        ? (args.gameFamily as GameFamilyId)
        : profile?.gameFamily;

    // Virtual AMP paths describe a different filesystem. Only explicit local inputs or mounted
    // profile locations can be read by the filesystem-backed validators.
    const local = profile?.transport === "amp" ? undefined : profile?.paths;
    const logPath = typeof args.logPath === "string" ? args.logPath : local?.remoteLogsPath;
    const rawLogContent =
      typeof args.logContent === "string"
        ? boundedLog(args.logContent)
        : logPath && fs.existsSync(logPath) && fs.statSync(logPath).isFile()
          ? await syncEngineMod.readBoundedText(logPath, true)
          : undefined;

    const modsDir =
      typeof args.modsDir === "string"
        ? args.modsDir
        : profile?.paths.localStagingMods ?? local?.remoteMods;
    const savePath =
      typeof args.savePath === "string"
        ? args.savePath
        : local?.remoteSavePath;
    const configPath =
      typeof args.configPath === "string"
        ? args.configPath
        : local?.configFiles?.[0];
    const includeWarnings = args.includeWarnings !== false;

    const matchedInstance = instanceId
      ? (await this.fetchRawInstances()).find(
          (i) => i.instanceId === instanceId || i.instanceName === instanceId
        )
      : undefined;

    const adapter = this.resolveAdapterForContext({
      gameFamily: explicitFamily,
      instance: matchedInstance,
      modsDir,
      savePath,
      configPath,
      logContent: rawLogContent,
    });

    await checkpoint(execution, 30, "Selected game adapter");
    const logReport: LogAnalysisReport | null =
      rawLogContent !== undefined
        ? adapter.parseLogs(
            rawLogContent,
            logPath ?? `memory://${adapter.id}.log`,
            includeWarnings
          )
        : null;

    await checkpoint(execution, 45, "Checking mod conflicts");
    const conflictReport: ConflictReport | null =
      modsDir && fs.existsSync(modsDir)
        ? await adapter.detectConflicts(modsDir)
        : null;

    await checkpoint(execution, 65, "Checking saves and configuration");
    const saveValidation: {
      valid: boolean;
      issues: string[];
      detectedSaveFormat?: string;
    } | null = savePath ? await adapter.validateSave(savePath) : null;

    let configValidation: ConfigValidationReport | null = null;
    if (configPath && fs.existsSync(configPath) && fs.statSync(configPath).isFile()) {
      const cfgContent = await syncEngineMod.readBoundedText(configPath);
      // Redacted before anything (report, recommendations, suggestions) is derived from it.
      configValidation = redactConfigReport(await adapter.validateConfig(configPath, cfgContent));
    }

    const logErrors = logReport?.summary.totalErrors ?? 0;
    const conflictCount = conflictReport?.conflicts.length ?? 0;
    const saveIssuesCount = saveValidation ? saveValidation.issues.length : 0;
    const configIssuesCount = configValidation ? configValidation.issues.length : 0;

    const checkedLayers = [logReport, conflictReport, saveValidation, configValidation].filter(Boolean).length;
    const healthy = checkedLayers === 0 ? null :
      (logReport ? !logReport.summary.requiresImmediateAction : true) &&
      (conflictReport ? !conflictReport.conflicts.some(orchestratorMod.isBlockingConflict) : true) &&
      (saveValidation ? saveValidation.valid : true) &&
      (configValidation ? configValidation.valid : true);

    const recommendations: string[] = [];
    if (logReport) {
      for (const rc of logReport.rootCauses) {
        recommendations.push(...rc.suggestedSolutions);
      }
    }
    if (conflictReport && conflictReport.conflicts.length > 0) {
      recommendations.push(
        `Detected ${conflictReport.conflicts.length} mod/plugin conflict(s) in '${modsDir}'. Run resolve_conflicts to quarantine conflicting files.`
      );
    }
    if (saveValidation && !saveValidation.valid) {
      recommendations.push(...saveValidation.issues);
    }
    if (configValidation && !configValidation.valid) {
      for (const issue of configValidation.issues) {
        recommendations.push(`Config [${issue.key}]: ${issue.message}`);
      }
    }

    await checkpoint(execution, 90, "Recording diagnosis");
    const ledgerEntry = this.actionLedger.recordAction({
      type: "diagnose",
      instanceId: instanceId ?? profile?.amp?.instanceId,
      gameFamily: adapter.id,
      description: `Diagnosed ${adapter.id} instance (healthy=${healthy}, logErrors=${logErrors}, conflicts=${conflictCount}, saveIssues=${saveIssuesCount}, configIssues=${configIssuesCount}).`,
      status: "success",
      details: {
        healthy,
        logErrors,
        conflictCount,
        saveIssuesCount,
        configIssuesCount,
      },
    });

    const nextSuggestedActions: McpToolResponse["nextSuggestedActions"] = [];
    if (conflictReport && conflictReport.conflicts.length > 0 && modsDir) {
      nextSuggestedActions.push({
        tool: "resolve_conflicts",
        reason: `Preview resolution for ${conflictReport.conflicts.length} detected mod/plugin conflict(s).`,
        suggestedArgs: {
          modsDir,
          gameFamily: adapter.id,
          policy: "keep_newest",
          dryRun: true,
        },
      });
    }
    if (saveValidation && !saveValidation.valid && savePath) {
      // restore_save needs a concrete backup; point at the ledger instead of suggesting an incomplete call.
      nextSuggestedActions.push({
        tool: "get_action_history",
        reason: `Save validation reported corruption in '${savePath}'; find a verified backup to pass to restore_save (dryRun first).`,
        suggestedArgs: { type: "backup", last: 20 },
      });
    }
    if (configValidation && !configValidation.valid && configPath) {
      nextSuggestedActions.push({
        tool: "inspect_config",
        reason: `Review the ${configValidation.issues.length} validation issue(s) in '${configPath}' and their suggested values before patching with patch_config (dryRun first).`,
        suggestedArgs: { filePath: configPath, gameFamily: adapter.id },
      });
    }
    if (logReport && logReport.summary.requiresImmediateAction && modsDir) {
      nextSuggestedActions.push({
        tool: "bisect_crashing_mods",
        reason: "Inspect static crash hints; runtime verification requires an isolated test runner.",
        suggestedArgs: { modsDir, gameFamily: adapter.id },
      });
    }
    if (nextSuggestedActions.length === 0) {
      nextSuggestedActions.push({
        tool: "get_action_history",
        reason: "Review the diagnostic ledger history.",
        suggestedArgs: { last: 10 },
      });
    }

    return createMcpResponse({
      ok: true,
      tool: "diagnose_instance",
      actionId: ledgerEntry.actionId,
      summary: `Multi-layer diagnosis for ${adapter.displayName} (${adapter.id}): healthy=${healthy}, logErrors=${logErrors}, conflicts=${conflictCount}, saveIssues=${saveIssuesCount}, configIssues=${configIssuesCount}.`,
      data: {
        instanceId: instanceId ?? null,
        profileName: profileName ?? null,
        gameFamily: adapter.id,
        adapterDisplayName: adapter.displayName,
        healthy,
        // Everything above was derived from the raw log; excerpts and messages are scrubbed only on the way out.
        logReport: scrubOutward(logReport),
        conflictReport,
        saveValidation: scrubOutward(saveValidation),
        configValidation,
        recommendations: Array.from(new Set(recommendations.map(scrubEmbeddedSecrets))),
      },
      nextSuggestedActions,
    });
  }

  private async handleAnalyzeLogs(
    args: Record<string, unknown>
  ): Promise<McpToolResponse> {
    const logPath =
      typeof args.logPath === "string"
        ? args.logPath
        : typeof args.serverLogPath === "string"
          ? args.serverLogPath
          : undefined;
    const clientLogPath =
      typeof args.clientLogPath === "string" ? args.clientLogPath : undefined;

    const serverLogContent =
      typeof args.logContent === "string"
        ? boundedLog(args.logContent)
        : typeof args.serverLogContent === "string"
        ? boundedLog(args.serverLogContent)
          : logPath && fs.existsSync(logPath)
            ? await syncEngineMod.readBoundedText(logPath, true)
            : "";

    const clientLogContent =
      typeof args.clientLogContent === "string"
        ? boundedLog(args.clientLogContent)
        : clientLogPath && fs.existsSync(clientLogPath)
          ? await syncEngineMod.readBoundedText(clientLogPath, true)
          : undefined;

    const explicitFamily =
      typeof args.gameFamily === "string"
        ? (args.gameFamily as GameFamilyId)
        : undefined;
    const includeWarnings = args.includeWarnings !== false;

    if (clientLogContent !== undefined) {
      const dualReport: DualLogAnalysisReport = this.logAnalyzer.analyzeDualLogs(
        clientLogContent,
        serverLogContent,
        {
          gameFamily: explicitFamily,
          clientLogPath,
          serverLogPath: logPath,
          includeWarnings,
        }
      );

      // Analysed raw; excerpts are scrubbed only in the copy that is returned.
      const shownDualReport = scrubOutward(dualReport);
      return createMcpResponse({
        ok: true,
        tool: "analyze_logs",
        summary: shownDualReport.summary,
        data: {
          mode: "dual",
          gameFamily: dualReport.gameFamily,
          dualReport: shownDualReport,
          report: shownDualReport.serverReport,
        },
        // The mods directories are unknown here, so no directory-bound tool can be suggested with complete arguments.
        nextSuggestedActions: [
          {
            tool: "diagnose_instance",
            reason: "Add modsDir (and savePath/configPath) to scan the server's mod directory for mismatched or conflicting files.",
            suggestedArgs: { gameFamily: dualReport.gameFamily, ...(logPath ? { logPath } : {}) },
          },
        ],
      });
    }

    const detectedFamily =
      explicitFamily ?? this.logAnalyzer.detectGameFamily(serverLogContent);
    const adapter = this.adapterRegistry.getAdapter(detectedFamily);
    const report = adapter.parseLogs(
      serverLogContent,
      logPath ?? `memory://${adapter.id}.log`,
      includeWarnings
    );

    const topCause = report.rootCauses[0];
    const suspects = (topCause?.affectedModsOrPlugins ?? []).slice(0, 10);

    return createMcpResponse({
      ok: true,
      tool: "analyze_logs",
      summary: topCause
        ? `Analyzed ${report.totalLines} line(s) (${adapter.id}): ${report.summary.totalErrors} error(s), top root cause: ${topCause.category} (${topCause.severity}).`
        : `Analyzed ${report.totalLines} line(s) (${adapter.id}): 0 root causes detected.`,
      data: {
        mode: "single",
        gameFamily: adapter.id,
        // Analysed raw; excerpts are scrubbed only in the copy that is returned.
        report: scrubOutward(report),
      },
      nextSuggestedActions:
        topCause
          ? [
              // detect_conflicts and bisect_crashing_mods need a modsDir this tool was never given; suggesting them
              // with log-derived mod IDs alone produced calls that fail validation.
              {
                tool: "diagnose_instance",
              reason: scrubEmbeddedSecrets(`Add modsDir to scan the ${adapter.id} mods/plugins directory and isolate ${topCause.category} issues${suspects.length ? ` (log suspects: ${suspects.join(", ")})` : ""}.`),
                suggestedArgs: { gameFamily: adapter.id, ...(logPath ? { logPath } : {}) },
              },
            ]
          : [
              {
                tool: "amp_list_instances",
                reason: "No root cause found in the log; check the live state of the fleet.",
              },
            ],
    });
  }

  private async handleStreamInstanceLogs(
    args: Record<string, unknown>
  ): Promise<McpToolResponse> {
    const logPath = typeof args.logPath === "string" ? args.logPath : undefined;
    const instanceId =
      typeof args.instanceId === "string" ? args.instanceId : undefined;
    const tailLines =
      typeof args.tailLines === "number" && args.tailLines > 0
        ? args.tailLines
        : 100;
    const errorsOnly = Boolean(args.errorsOnly ?? false);
    const includeWarnings = args.includeWarnings !== false;
    const gameFamily =
      typeof args.gameFamily === "string"
        ? (args.gameFamily as GameFamilyId)
        : undefined;
    const rawAlertPatterns = Array.isArray(args.alertPatterns)
      ? (args.alertPatterns as string[])
      : [];
    if (rawAlertPatterns.length > 32 || rawAlertPatterns.some(p => p.length > 256 || /[()*+?{}|]/.test(p))) throw new Error("Alert expressions are limited to 32 patterns of 256 characters without repetitions, groups or alternation");
    const compiledAlerts = rawAlertPatterns.map((p) => new RegExp(p, "i"));

    let lines: string[] = [];
    if (typeof args.logContent === "string") {
      lines = boundedLog(args.logContent).split(/\r?\n/);
    } else if (logPath && fs.existsSync(logPath)) {
      const content = await syncEngineMod.readBoundedText(logPath, true);
      lines = content.split(/\r?\n/);
    } else if (instanceId) {
      this.requireAmpOrDemo();
      const entries = this.ampClient
        ? (await this.ampClient.getConsoleUpdates(instanceId)).entries
        : this.fallbackConsoleLogs.get(instanceId) ?? [];
      lines = entries.map(entry => entry.contents);
    }

    // The separator after a complete final line does not consume one of the requested lines.
    if (lines.at(-1) === "") lines.pop();
    const sliced = lines.slice(-tailLines);
    const filteredResults = sliced
      .filter((l) => l.trim().length > 0)
      .map((line) =>
        this.logAnalyzer.filterLogLine(line, {
          errorsOnly,
          includeWarnings,
          alertPatterns: compiledAlerts,
          gameFamily,
        })
      );

    const matchedEntries = filteredResults.filter((r) => r.matched);
    const alerts = filteredResults.filter((r) => r.isAlert);

    return createMcpResponse({
      ok: true,
      tool: "stream_instance_logs",
      summary: `Streamed ${sliced.length} log line(s): ${matchedEntries.length} matched filter, ${alerts.length} alert(s) triggered.`,
      data: {
        inspectedLines: sliced.length,
        matchedCount: matchedEntries.length,
        alertCount: alerts.length,
        // Filtering and alert matching ran on the raw lines; only the returned copies are scrubbed.
        matches: scrubOutward(matchedEntries),
        alerts: scrubOutward(alerts),
      },
      nextSuggestedActions:
        alerts.length > 0
          ? [
              {
                tool: "analyze_logs",
                reason: "Run full root-cause analysis on the log stream.",
                suggestedArgs: {
                  logContent: scrubEmbeddedSecrets(sliced.join("\n")),
                  gameFamily,
                },
              },
            ]
          : instanceId
            ? [
                {
                  tool: "amp_instance_status",
                  reason: "Check live instance status and metrics.",
                  suggestedArgs: { instanceId },
                },
              ]
            : [],
    });
  }

  private async handleProbeServerHealth(
    args: Record<string, unknown>
  ): Promise<McpToolResponse<ServerHealthProbeResult>> {
    const host = typeof args.host === "string" ? args.host : "127.0.0.1";
    const port = Number(args.port);
    const protocol = (typeof args.protocol === "string"
      ? args.protocol
      : "tcp") as "a2s" | "mineflayer" | "rcon" | "tcp";
    const rconPassword =
      typeof args.rconPassword === "string" ? args.rconPassword : "";
    const command = typeof args.command === "string" ? args.command : undefined;
    const timeoutMs =
      typeof args.timeoutMs === "number" && args.timeoutMs > 0
        ? args.timeoutMs
        : 3000;

    const probeResult = await this.healthProbe.probe({
      host,
      port,
      protocol,
      rconPassword,
      command,
      timeoutMs,
    });

    return createMcpResponse({
      ok: true,
      tool: "probe_server_health",
      summary: probeResult.online
        ? `Server ${host}:${port} (${protocol}) is ONLINE (${probeResult.latencyMs}ms latency).`
        : `Server ${host}:${port} (${protocol}) is OFFLINE (${probeResult.error ?? "unreachable"}).`,
      data: probeResult,
      nextSuggestedActions: probeResult.online
        ? [
            {
              tool: "amp_list_instances",
              reason: "View fleet-wide instance telemetry.",
            },
          ]
        : [
            {
              tool: "diagnose_instance",
              reason: "Server probe failed; run multi-layer diagnostics.",
            },
            {
              tool: "amp_list_instances",
              reason: "Identify the AMP instance behind this endpoint before starting or restarting it.",
            },
          ],
    });
  }

  // ==========================================================================
  // Category C Handlers: Mod, Plugin & Configuration Management Tools (11-16)
  // ==========================================================================

  private async handleScanModsAndPlugins(
    args: Record<string, unknown>, execution: AmpToolExecution
  ): Promise<McpToolResponse> {
    const modsDir = String(args.modsDir);
    const remoteModsDir =
      typeof args.remoteModsDir === "string" && args.remoteModsDir.trim().length > 0
        ? args.remoteModsDir.trim()
        : undefined;
    const explicitFamily =
      typeof args.gameFamily === "string"
        ? (args.gameFamily as GameFamilyId)
        : undefined;

    const adapter = this.resolveAdapterForContext({
      gameFamily: explicitFamily,
      modsDir,
    });

    await checkpoint(execution, 25, "Scanning local mods");
    const localReport = await adapter.detectConflicts(modsDir);
    await checkpoint(execution, 55, "Scanned local mods");
    let parity: ReturnType<typeof compareModInventories> | null = null;

    if (remoteModsDir) {
      const remoteReport = await adapter.detectConflicts(remoteModsDir);
      await checkpoint(execution, 80, "Comparing inventories");
      parity = compareModInventories(localReport.mods, remoteReport.mods, remoteModsDir);
    }

    return createMcpResponse({
      ok: true,
      tool: "scan_mods_and_plugins",
      summary: parity
        ? `Scanned ${localReport.mods.length} mod(s) in '${modsDir}' (${adapter.id}); parity with '${remoteModsDir}': inSync=${parity.inSync}.`
        : `Scanned ${localReport.mods.length} mod(s)/plugin(s) in '${modsDir}' (${adapter.id}).`,
      data: {
        gameFamily: adapter.id,
        modsDir,
        totalMods: localReport.mods.length,
        mods: localReport.mods,
        conflictsCount: localReport.conflicts.length,
        parity,
      },
      nextSuggestedActions: [
        ...(localReport.conflicts.length > 0
          ? [
              {
                tool: "detect_conflicts",
                reason: `Inspect ${localReport.conflicts.length} detected mod conflict(s).`,
                suggestedArgs: { modsDir, gameFamily: adapter.id },
              },
            ]
          : []),
        ...(parity && !parity.inSync
          ? [
              {
                tool: "sync_files",
                reason: "Synchronize staging directory to remote directory.",
                suggestedArgs: {
                  sourceDir: modsDir,
                  targetDir: remoteModsDir,
                  dryRun: true,
                },
              },
            ]
          : [
              {
                tool: "check_mod_updates",
                reason: "Check external registries for available mod/plugin updates.",
                suggestedArgs: { modsDir, gameFamily: adapter.id },
              },
            ]),
      ],
    });
  }

  private async handleDetectConflicts(
    args: Record<string, unknown>
  ): Promise<McpToolResponse<ConflictReport>> {
    const modsDir = String(args.modsDir);

    const explicitFamily =
      typeof args.gameFamily === "string"
        ? (args.gameFamily as GameFamilyId)
        : undefined;
    const adapter = this.resolveAdapterForContext({
      gameFamily: explicitFamily,
      modsDir,
    });

    const scanned = await adapter.detectConflicts(modsDir);
    // "Blocking" is what the deployment pipeline refuses to deploy (Critical/High), whatever the adapter flagged.
    const report: ConflictReport = { ...scanned, hasBlockingIssues: scanned.conflicts.some(orchestratorMod.isBlockingConflict) };

    const ledgerEntry = this.actionLedger.recordAction({
      type: "diagnose",
      gameFamily: adapter.id,
      description: `Scanned '${modsDir}' (${adapter.id}): ${report.totalScanned} mod(s), ${report.conflicts.length} conflict(s).`,
      status: "success",
      details: {
        directory: modsDir,
        totalScanned: report.totalScanned,
        conflictsCount: report.conflicts.length,
        hasBlockingIssues: report.hasBlockingIssues,
      },
    });

    return createMcpResponse({
      ok: true,
      tool: "detect_conflicts",
      actionId: ledgerEntry.actionId,
      summary: `Scanned ${report.totalScanned} mod(s) in '${modsDir}' (${adapter.id}): found ${report.conflicts.length} conflict(s) (blocking=${report.hasBlockingIssues}).`,
      data: report,
      nextSuggestedActions:
        report.conflicts.length > 0
          ? [
              {
                tool: "resolve_conflicts",
                reason: `Preview conflict resolution for ${report.conflicts.length} conflict(s) in dryRun mode.`,
                suggestedArgs: {
                  modsDir,
                  gameFamily: adapter.id,
                  policy: "keep_newest",
                  dryRun: true,
                },
              },
            ]
          : this.deploySuggestionFor(this.profileByPath("localStagingMods", modsDir), "No blocking conflicts found; preview the deployment of this staging directory")
            ?? [
              {
                tool: "cross_version_check",
                reason: "No blocking conflicts found; check declared game-version compatibility before deploying.",
                suggestedArgs: { modsDir, gameFamily: adapter.id },
              },
            ],
    });
  }

  /**
   * A deploy_pipeline suggestion is only ever a dry run of a known, configured profile. Without one there is
   * nothing safe to suggest: partial arguments used to fall through to the active profile.
   */
  private deploySuggestionFor(profile: ServerProfile | undefined, reason: string): NonNullable<McpToolResponse["nextSuggestedActions"]> | undefined {
    return profile
      ? [{ tool: "deploy_pipeline", reason: `${reason} (profile '${profile.profileName}', dry run).`, suggestedArgs: { profileName: profile.profileName, dryRun: true } }]
      : undefined;
  }

  private async handleResolveConflicts(
    args: Record<string, unknown>
  ): Promise<
    McpToolResponse<{
      report: ConflictReport;
      /** null when the run failed part-way; `partial` then lists what did and did not move. */
      resolution: ConflictResolutionResult | null;
      partial?: {
        sessionId: string;
        quarantineDir: string;
        movedFiles: ConflictResolutionResult["movedFiles"];
        pendingFiles: ConflictResolutionResult["movedFiles"];
      };
    }>
  > {
    const modsDir = String(args.modsDir);

    const policy = (typeof args.policy === "string"
      ? args.policy
      : "keep_newest") as ConflictResolutionPolicy;
    const dryRun = Boolean(args.dryRun ?? false);
    const quarantineDir =
      typeof args.quarantineDir === "string" ? args.quarantineDir : undefined;
    const instanceId =
      typeof args.instanceId === "string" ? args.instanceId : undefined;
    const explicitFamily =
      typeof args.gameFamily === "string"
        ? (args.gameFamily as GameFamilyId)
        : undefined;

    const adapter = this.resolveAdapterForContext({
      gameFamily: explicitFamily,
      modsDir,
    });

    const report = await adapter.detectConflicts(modsDir);
    let resolution: ConflictResolutionResult;
    try {
      resolution = await adapter.resolveConflicts(report, policy, {
        dryRun,
        quarantineDir,
      });
    } catch (err) {
      // A run that failed after moving some files is journaled with rollback data, so those moves stay recoverable.
      if (!dryRun && syncEngineMod.isQuarantineError(err) && err.movedFiles.length > 0) {
        const failedEntry = this.actionLedger.recordAction({
          type: "remediate",
          instanceId,
          gameFamily: adapter.id,
          description: `Conflict resolution in '${modsDir}' using policy '${policy}' failed after quarantining ${err.movedFiles.length} file(s).`,
          status: "failure",
          rollbackData: {
            type: "conflict_quarantine",
            backupPath: err.quarantineDir,
            targetPath: path.resolve(modsDir),
            sessionId: err.sessionId,
          },
          details: {
            policy,
            partial: true,
            quarantineDir: err.quarantineDir,
            movedFiles: err.movedFiles,
            pendingFiles: err.pendingFiles,
            error: err.message,
          },
        });
        return createMcpResponse({
          ok: false,
          tool: "resolve_conflicts",
          actionId: failedEntry.actionId,
          dryRun,
          summary: `Conflict resolution failed after ${err.movedFiles.length} file(s) were moved to '${err.quarantineDir}' (${err.pendingFiles.length} not moved): ${err.message}`,
          data: {
            report,
            resolution: null,
            partial: {
              sessionId: err.sessionId,
              quarantineDir: err.quarantineDir,
              movedFiles: err.movedFiles,
              pendingFiles: err.pendingFiles,
            },
          },
          warnings: [err.message, `Partial quarantine recorded as action '${failedEntry.actionId}'; roll it back or finish the resolution before deploying.`],
          nextSuggestedActions: [
            {
              tool: "rollback_action",
              reason: `Preview returning the ${err.movedFiles.length} quarantined file(s) to '${modsDir}'.`,
              suggestedArgs: { actionId: failedEntry.actionId, dryRun: true },
            },
            {
              tool: "detect_conflicts",
              reason: "Re-scan the directory to see which conflicts remain.",
              suggestedArgs: { modsDir, gameFamily: adapter.id },
            },
          ],
        });
      }
      throw err;
    }

    const ledgerEntry = this.actionLedger.recordAction({
      type: "remediate",
      instanceId,
      gameFamily: adapter.id,
      description: `${dryRun ? "[DRY-RUN] " : ""}Resolved ${resolution.resolvedConflicts} conflict(s) in '${modsDir}' using policy '${policy}' (${resolution.movedFiles.length} file(s) quarantined).`,
      status: "success",
      dryRun,
      // A preview moved nothing: recording rollback data would pin a directory that does not exist and keep the row forever.
      rollbackData: dryRun
        ? undefined
        : {
            type: "conflict_quarantine",
            backupPath: resolution.quarantineDir,
            targetPath: path.resolve(modsDir),
            sessionId: resolution.sessionId,
          },
      details: {
        policy,
        quarantineDir: resolution.quarantineDir,
        resolvedConflicts: resolution.resolvedConflicts,
        movedFiles: resolution.movedFiles,
      },
    });

    return createMcpResponse({
      ok: true,
      tool: "resolve_conflicts",
      actionId: ledgerEntry.actionId,
      dryRun,
      summary: `${dryRun ? "[Dry Run] Would resolve" : "Resolved"} ${resolution.resolvedConflicts} conflict(s) (${resolution.movedFiles.length} file(s) moved to '${resolution.quarantineDir}').`,
      data: {
        report,
        resolution,
      },
      nextSuggestedActions: dryRun
        ? [
            {
              tool: "resolve_conflicts",
              reason: "Apply the previewed conflict resolution on disk.",
              // Every argument that shaped the preview is repeated, so applying it executes the same plan.
              suggestedArgs: {
                modsDir,
                gameFamily: adapter.id,
                policy,
                ...(quarantineDir !== undefined ? { quarantineDir } : {}),
                ...(instanceId !== undefined ? { instanceId } : {}),
                dryRun: false,
              },
            },
          ]
        : [
            {
              tool: "detect_conflicts",
              reason: "Verify that all blocking conflicts have been resolved.",
              suggestedArgs: { modsDir, gameFamily: adapter.id },
            },
            {
              tool: "rollback_action",
              reason: "Roll back quarantined files if needed.",
              suggestedArgs: { actionId: ledgerEntry.actionId },
            },
          ],
    });
  }

  private async handleCheckModUpdates(
    args: Record<string, unknown>, execution: AmpToolExecution
  ): Promise<McpToolResponse> {
    const modsDir =
      typeof args.modsDir === "string" ? args.modsDir.trim() : undefined;
    const gameVersion =
      typeof args.gameVersion === "string" ? args.gameVersion : undefined;
    const explicitFamily =
      typeof args.gameFamily === "string"
        ? (args.gameFamily as GameFamilyId)
        : undefined;

    const adapter = this.resolveAdapterForContext({
      gameFamily: explicitFamily,
      modsDir,
    });

    await checkpoint(execution, 25, "Collecting mod metadata");
    let modsList: ModOrPluginMetadata[] = [];
    if (Array.isArray(args.mods)) {
      modsList = args.mods as ModOrPluginMetadata[];
    } else if (modsDir && fs.existsSync(modsDir)) {
      const scanReport = await adapter.detectConflicts(modsDir);
      modsList = scanReport.mods;
    }

    let updates: Array<ModUpdateResult & { status: ModUpdateStatus }> = [];

    await checkpoint(execution, 50, "Checking update availability");
    const lookupSupported = (adapter.id !== "generic-amp" || Object.hasOwn(adapter, "checkModUpdates")) && typeof adapter.checkModUpdates === "function";
    if (lookupSupported && modsList.length > 0) {
      const check = adapter.checkModUpdates!.bind(adapter);
      const results = await ampClientMod.withHttpReadSignal(execution.signal, () => check(modsList, gameVersion));
      updates = results.map(u => verifiedUpdateResult(u, adapter.id));
    }

    // Only an answered lookup says anything about updates: "unknown", "error" and mods without a result are
    // unverified, never "no update".
    await checkpoint(execution, 90, "Verifying update results");
    const verified = updates.filter((u) => u.status === "ok");
    const availableCount = verified.filter((u) => u.updateAvailable).length;
    const unknownCount = updates.filter((u) => u.status === "unknown").length;
    const errorCount = updates.filter((u) => u.status === "error").length;
    const notCheckedCount = Math.max(0, modsList.length - updates.length);
    const unverifiedCount = unknownCount + errorCount + notCheckedCount;
    const updateWarnings = [
      ...(!lookupSupported && modsList.length > 0 ? [`The ${adapter.id} adapter has no update registry; none of the ${modsList.length} mod(s) was checked.`] : []),
      ...(lookupSupported && unverifiedCount > 0 ? [`${unverifiedCount} of ${modsList.length} mod(s) could not be verified (${unknownCount} unknown to the registry, ${errorCount} lookup error(s), ${notCheckedCount} not checked); they are NOT confirmed up to date.`] : []),
    ];

    return createMcpResponse({
      // A check in which every lookup failed found out nothing.
      ok: !(errorCount > 0 && verified.length === 0),
      tool: "check_mod_updates",
      summary: `Checked ${modsList.length} mod(s)/plugin(s) (${adapter.id}): ${availableCount} update(s) available, ${verified.length - availableCount} verified up to date, ${unknownCount} unknown, ${errorCount} lookup error(s)${notCheckedCount > 0 ? `, ${notCheckedCount} not checked` : ""}.`,
      data: {
        gameFamily: adapter.id,
        gameVersion: gameVersion ?? null,
        checkedCount: modsList.length,
        verifiedCount: verified.length,
        updatesAvailableCount: availableCount,
        upToDateCount: verified.length - availableCount,
        unknownCount,
        errorCount,
        notCheckedCount,
        updates,
      },
      warnings: updateWarnings.length > 0 ? updateWarnings : undefined,
      nextSuggestedActions: [
        ...this.backupSuggestionFor(this.profileByPath("localStagingMods", modsDir), "Create a world save backup before upgrading mods"),
        ...(modsDir
          ? [
              {
                tool: "cross_version_check",
                reason: "Check cross-version compatibility across target versions.",
                suggestedArgs: {
                  modsDir,
                  gameFamily: adapter.id,
                },
              },
            ]
          : []),
      ],
    });
  }

  /** backup_save needs a real save path; it is suggested only for a local-transport profile that declares one. */
  private backupSuggestionFor(profile: ServerProfile | undefined, reason: string): NonNullable<McpToolResponse["nextSuggestedActions"]> {
    const savePath = profile?.transport === "local" ? profile.paths?.remoteSavePath : undefined;
    return savePath
      ? [{ tool: "backup_save", reason: `${reason} (profile '${profile!.profileName}').`, suggestedArgs: { sourcePath: savePath, ...(profile!.paths.localBackupDir ? { backupDir: profile!.paths.localBackupDir } : {}) } }]
      : [];
  }

  private async handleInspectConfig(
    args: Record<string, unknown>
  ): Promise<McpToolResponse<ConfigValidationReport>> {
    const filePath = String(args.filePath);

    // A missing file used to be validated as empty text and reported as a valid configuration.
    if (typeof args.content !== "string" && !(fs.existsSync(filePath) && fs.statSync(filePath).isFile())) {
      throw new Error(`Configuration file not found: '${filePath}'. Pass content to validate text that is not on disk.`);
    }
    const rawContent =
      typeof args.content === "string"
        ? args.content
        : await syncEngineMod.readBoundedText(filePath);

    const explicitFamily =
      typeof args.gameFamily === "string"
        ? (args.gameFamily as GameFamilyId)
        : undefined;
    const resolvedFamily =
      explicitFamily ?? this.inferGameFamilyFromConfigPath(filePath, rawContent);
    const adapter = this.adapterRegistry.getAdapter(resolvedFamily);

    const adapterReport = await adapter.validateConfig(filePath, rawContent);
    const engineReport = this.configEngine.validate(filePath, rawContent);

    // Combine parsedData and deduplicate validation issues
    const mergedIssues: ConfigValidationIssue[] = [...adapterReport.issues];
    for (const issue of engineReport.issues) {
      if (
        !mergedIssues.some(
          (existing) =>
            existing.key === issue.key && existing.message === issue.message
        )
      ) {
        mergedIssues.push(issue);
      }
    }

    const mergedData =
      Object.keys(adapterReport.parsedData).length > 0
        ? adapterReport.parsedData
        : engineReport.parsedData;

    // Redaction also settles `valid`: only Critical, High and Medium issues make a configuration invalid.
    const finalReport: ConfigValidationReport = redactConfigReport({
      filePath,
      format: adapterReport.format ?? engineReport.format,
      valid: adapterReport.valid && engineReport.valid,
      parsedData: mergedData,
      issues: mergedIssues,
    });
    const blockingIssues = finalReport.issues.filter((issue) => BLOCKING_CONFIG_SEVERITIES.has(issue.severity));
    const advisoryCount = finalReport.issues.length - blockingIssues.length;

    const suggestedUpdates: Record<string, unknown> = {};
    for (const issue of finalReport.issues) {
      if (issue.suggestedValue !== undefined && !issue.key.startsWith("$")) {
        suggestedUpdates[issue.key] = issue.suggestedValue;
      }
    }

    return createMcpResponse({
      ok: true,
      tool: "inspect_config",
      summary: finalReport.valid
        ? `Configuration '${path.basename(filePath)}' (${finalReport.format}) is valid (${Object.keys(mergedData).length} key(s)${advisoryCount > 0 ? `, ${advisoryCount} advisory note(s)` : ""}).`
        : blockingIssues.length
          ? `Configuration '${path.basename(filePath)}' (${finalReport.format}) has ${blockingIssues.length} validation issue(s).`
          : `Configuration '${path.basename(filePath)}' failed validation without an individual setting diagnosis.`,
      data: finalReport,
      nextSuggestedActions: !finalReport.valid && blockingIssues.length === 0 ? [] : !finalReport.valid
        ? [
            {
              tool: "patch_config",
              reason: `Patch ${blockingIssues.length} invalid configuration setting(s) in '${filePath}'.`,
              suggestedArgs: {
                filePath,
                updates: suggestedUpdates,
                gameFamily: adapter.id,
                dryRun: true,
              },
            },
          ]
        : [
            {
              tool: "patch_config",
              reason: `Apply lossless tuning updates to '${filePath}' if desired.`,
              suggestedArgs: {
                filePath,
                updates: {},
                gameFamily: adapter.id,
                dryRun: true,
              },
            },
          ],
    });
  }

  private async handlePatchConfig(
    args: Record<string, unknown>
  ): Promise<McpToolResponse> {
    const filePath = String(args.filePath);

    const updates = args.updates as Record<string, unknown>;
    const dryRun = Boolean(args.dryRun ?? false);
    const instanceId =
      typeof args.instanceId === "string" ? args.instanceId : undefined;
    const explicitFormat =
      typeof args.format === "string"
        ? (args.format as ConfigFormat)
        : undefined;
    const explicitFamily =
      typeof args.gameFamily === "string"
        ? (args.gameFamily as GameFamilyId)
        : undefined;

    const resolvedPath = path.resolve(filePath);
    const originalExisted = fs.existsSync(resolvedPath);
    const originalContent = originalExisted
      ? await syncEngineMod.readBoundedText(resolvedPath)
      : "";

    const format = explicitFormat ?? this.configEngine.detectFormat(resolvedPath);
    let patchedContent: string;
    // Start a new JSON document with an object. An existing empty or damaged
    // document must still fail parsing and be left untouched.
    const startingContent = !originalExisted && format === "json" ? "{}\n" : originalContent;
    try { patchedContent = this.configEngine.patch(startingContent, format, updates); }
    catch (err) {
      // Refusals that only name keys or value shapes tell the caller how to fix the request; parser output can quote the file and stays withheld.
      const reason = err instanceof Error ? err.message : "";
      if (ACTIONABLE_CONFIG_REFUSAL.test(reason)) throw new Error(`Configuration patch rejected: ${reason}`);
      throw new Error("Configuration patch rejected; check the supported syntax and values locally. Parser details are withheld because they may contain secrets.");
    }

    const resolvedFamily = explicitFamily ?? this.inferGameFamilyFromConfigPath(resolvedPath, patchedContent);
    const adapter = this.adapterRegistry.getAdapter(resolvedFamily);
    let validation: Awaited<ReturnType<typeof adapter.validateConfig>>;
    try { validation = await adapter.validateConfig(resolvedPath, patchedContent); }
    catch { throw new Error("Configuration validation failed; inspect the file locally. Details are withheld because they may contain secrets."); }
    if (!validation.valid) throw new Error("Patched configuration failed validation; inspect the supported format and constraints locally.");

    // The game or an editor may have saved the file while the adapter was validating it.
    // Refuse before creating a rollback record for a version that is no longer current.
    if (!dryRun && (fs.existsSync(resolvedPath) !== originalExisted
        || (originalExisted && await syncEngineMod.readBoundedText(resolvedPath) !== originalContent))) {
      throw new Error("Configuration changed during validation. Inspect the current file before retrying.");
    }

    const ledgerEntry = this.actionLedger.recordAction({
      type: "config_patch",
      instanceId,
      gameFamily: adapter.id,
      description: `${dryRun ? "[DRY-RUN] " : ""}Patched ${Object.keys(updates).length} key(s) in '${resolvedPath}' (${format}).`,
      status: dryRun ? "success" : "pending",
      dryRun,
      rollbackData: {
        type: "config_snapshot",
        targetPath: resolvedPath,
        previousConfigContent: originalContent,
        previousConfigExisted: originalExisted,
      },
      details: {
        filePath: resolvedPath,
        format,
        updates,
        validAfterPatch: validation.valid,
      },
    });

    if (!dryRun) {
      try { syncEngineMod.atomicWriteFile(resolvedPath, patchedContent); }
      catch (err) { this.actionLedger.updateActionStatus(ledgerEntry.actionId, "failure", { applied: false }); throw err; }
      this.actionLedger.updateActionStatus(ledgerEntry.actionId, "success");
    }

    return createMcpResponse({
      ok: true,
      tool: "patch_config",
      actionId: ledgerEntry.actionId,
      dryRun,
      summary: `${dryRun ? "[Dry Run] Previewed patch of" : "Patched"} ${Object.keys(updates).length} key(s) in '${path.basename(resolvedPath)}' (${format}, valid=${validation.valid}).${dryRun ? " To apply it, resubmit the same updates with dryRun=false; values are never echoed back." : ""}`,
      data: {
        filePath: resolvedPath, format, updatedKeys: Object.keys(updates),
        validation: { valid: validation.valid, issues: validation.issues.map(issue => ({ key: issue.key, severity: issue.severity, message: "Inspect this validation issue locally; values are withheld." })) },
      },
      nextSuggestedActions: dryRun
        ? [
            // Applying needs the caller's own `updates`, which are never echoed; an incomplete patch_config call is not suggested.
            ...(originalExisted
              ? [
                  {
                    tool: "inspect_config",
                    reason: "Review the current (redacted) configuration before resubmitting the updates with dryRun=false.",
                    suggestedArgs: { filePath: resolvedPath, gameFamily: adapter.id },
                  },
                ]
              : []),
          ]
        : [
            {
              tool: "inspect_config",
              reason: "Verify the updated configuration file.",
              suggestedArgs: { filePath: resolvedPath, gameFamily: adapter.id },
            },
            {
              tool: "rollback_action",
              reason: "Revert configuration file to pre-patch snapshot if needed.",
              suggestedArgs: { actionId: ledgerEntry.actionId },
            },
          ],
    });
  }

  // ==========================================================================
  // Category D Handlers: Save Backup, Delta Sync & Deployment Tools (17-20)
  // ==========================================================================

  private async handleBackupSave(
    args: Record<string, unknown>
  ): Promise<McpToolResponse<{ manifest: SaveBackupManifest }>> {
    const sourcePath = String(args.sourcePath);

    const backupDir =
      typeof args.backupDir === "string" ? args.backupDir : undefined;
    const gameFamily =
      typeof args.gameFamily === "string"
        ? (args.gameFamily as GameFamilyId)
        : undefined;
    const worldOrSaveName =
      typeof args.worldOrSaveName === "string"
        ? args.worldOrSaveName
        : undefined;
    const description =
      typeof args.description === "string" ? args.description : undefined;
    const instanceId =
      typeof args.instanceId === "string" ? args.instanceId : undefined;

    const manifest = await this.saveBackupManager.createBackup({
      sourcePath,
      backupDir,
      gameFamily,
      worldOrSaveName,
      description,
    });

    const ledgerEntry = this.actionLedger.recordAction({
      type: "backup",
      instanceId,
      gameFamily: manifest.gameFamily,
      description: `Created save backup '${manifest.backupId}' (${manifest.totalFiles} files, ${manifest.compressedBytes} bytes) from '${manifest.sourcePath}'.`,
      status: "success",
      rollbackData: {
        type: "save_backup",
        backupPath: manifest.archivePath,
        targetPath: manifest.sourcePath,
      },
      details: {
        backupId: manifest.backupId,
        archivePath: manifest.archivePath,
        archiveSha256: manifest.archiveSha256,
        sourceKind: manifest.sourceKind,
        totalFiles: manifest.totalFiles,
      },
    });

    return createMcpResponse({
      ok: true,
      tool: "backup_save",
      actionId: ledgerEntry.actionId,
      summary: `Created SHA256-verified save backup '${manifest.backupId}' (${manifest.totalFiles} files, archive SHA256: ${manifest.archiveSha256.slice(0, 12)}...).`,
      data: {
        manifest,
      },
      nextSuggestedActions: [
        {
          tool: "restore_save",
          reason: `Restore or verify backup '${manifest.backupId}'.`,
          suggestedArgs: {
            backupIdOrPath: manifest.archivePath,
            targetPath: manifest.sourcePath,
            dryRun: true,
          },
        },
        // Only for the profile that owns this save, and only as a dry run. A bare { savePath } used to deploy the
        // active profile for real while snapshotting this save instead of its own.
        ...(this.deploySuggestionFor(this.profileByPath("remoteSavePath", manifest.sourcePath), "The save is backed up; preview the mod deployment") ?? []),
      ],
    });
  }

  private async handleRestoreSave(
    args: Record<string, unknown>
  ): Promise<McpToolResponse> {
    const backupIdOrPath = String(args.backupIdOrPath);
    const targetPath = String(args.targetPath);
    const backupDir =
      typeof args.backupDir === "string" ? args.backupDir : undefined;
    const verifyFirst = args.verifyFirst !== false;
    const cleanTarget = args.cleanTarget !== false;
    const dryRun = Boolean(args.dryRun ?? false);
    const instanceId =
      typeof args.instanceId === "string" ? args.instanceId : undefined;

    const integrity = await this.saveBackupManager.verifyBackupIntegrity(
      backupIdOrPath,
      backupDir
    );
    if (!integrity.valid || !integrity.manifest) {
      throw new Error(`Save backup integrity verification failed: ${integrity.errors.join("; ")}`);
    }

    syncEngineMod.assertRestoreTarget(targetPath, integrity);
    // Checked for the preview too, where it is reported instead of refused: verifying a backup is harmless.
    const runningOwner = await this.runningSaveOwner(targetPath);
    if (runningOwner && !dryRun) throw new Error(`${runningOwner.message} Stop it with amp_control_instance first.`);

    let restoreResult = null;
    if (!dryRun) {
      restoreResult = await this.saveBackupManager.restoreBackup({
        backupIdOrPath,
        expectedManifest: integrity.manifest,
        targetPath,
        backupDir,
        verifyFirst,
        cleanTarget,
      });
    }

    const gameFamily = integrity.manifest.gameFamily;
    const restoredFiles = restoreResult?.restoredFiles ?? 0;
    const ledgerEntry = this.actionLedger.recordAction({
      type: "restore",
      instanceId,
      gameFamily,
      description: `${dryRun ? "[DRY-RUN] Verified" : "Restored"} save backup '${integrity.backupId}' to '${path.resolve(targetPath)}'.`,
      status: "success",
      dryRun,
      details: {
        backupId: integrity.backupId,
        targetPath: path.resolve(targetPath),
        verifiedFiles: integrity.verifiedFiles,
        restoredFiles,
      },
    });

    return createMcpResponse({
      ok: true,
      tool: "restore_save",
      actionId: ledgerEntry.actionId,
      dryRun,
      summary: dryRun
        ? `[Dry Run] Verified backup '${integrity.backupId}' (${integrity.verifiedFiles} files intact) for target '${targetPath}'.`
        : `Restored backup '${integrity.backupId}' (${restoredFiles} files) to '${path.resolve(targetPath)}'.`,
      data: {
        integrity,
        restoreResult,
      },
      warnings: runningOwner ? [`${runningOwner.message} The restore itself will be refused until then.`] : undefined,
      nextSuggestedActions: [
        ...(runningOwner
          ? [
              {
                tool: "amp_control_instance",
                reason: "Preview stopping the instance that owns this save; a restore is refused while it runs.",
                suggestedArgs: { instanceId: runningOwner.instanceId, action: "stop", dryRun: true },
              },
            ]
          : []),
        {
          tool: "diagnose_instance",
          reason: "Validate restored world save headers and server state.",
          suggestedArgs: { savePath: path.resolve(targetPath), gameFamily },
        },
        ...(instanceId && !dryRun
          ? [
              {
                tool: "amp_control_instance",
                reason: "Start the server instance after save restoration.",
                suggestedArgs: {
                  instanceId,
                  action: "start",
                },
              },
            ]
          : []),
      ],
    });
  }

  private async handleSyncFiles(
    args: Record<string, unknown>
  ): Promise<McpToolResponse<DeltaSyncResult>> {
    const sourceDir = String(args.sourceDir);
    const targetDir = String(args.targetDir);
    const dryRun = Boolean(args.dryRun ?? false);
    const deleteOrphans = args.deleteOrphans !== false;
    const rawExcludes = Array.isArray(args.excludePatterns)
      ? (args.excludePatterns as string[])
      : [];
    // Same bounded subset as alertPatterns: without repetition, grouping or alternation a pattern cannot backtrack
    // exponentially and stall the event loop on an unlucky file name.
    if (rawExcludes.length > 32 || rawExcludes.some((p) => typeof p !== "string" || p.length > 256 || UNBOUNDED_PATTERN_OPERATOR.test(p))) {
      throw new Error("Exclude expressions are limited to 32 patterns of 256 characters without repetitions, groups or alternation");
    }
    const excludePatterns = rawExcludes.map((p) => new RegExp(p));
    const instanceId =
      typeof args.instanceId === "string" ? args.instanceId : undefined;
    const useAmpFileManager = Boolean(args.useAmpFileManager ?? false);

    if (useAmpFileManager && !this.ampClient) throw new Error("AMP file transport requested but no AMP client is configured");
    if (useAmpFileManager && !instanceId) throw new Error("AMP file transport requires instanceId");
    const syncEngine =
      useAmpFileManager && this.ampClient
        ? new DeltaSyncEngine(
            new AmpFileManagerTransport({
              client: this.ampClient,
              instanceId,
            })
          )
        : this.deltaSyncEngine;

    const syncResult = await syncEngine.syncDirectories(
      sourceDir,
      targetDir,
      {
        dryRun,
        deleteOrphans,
        excludePatterns,
      }
    );

    const outcome = dryRun ? "Preview of file sync" : syncResult.success ? "Synchronized files" : "Sync failed";
    const counts = dryRun
      ? `${syncResult.plan.toUpload.length} to upload, ${syncResult.plan.toUpdate.length} to update, ${syncResult.plan.toDelete.length} to delete`
      : `${syncResult.uploadedCount} uploaded, ${syncResult.updatedCount} updated, ${syncResult.deletedCount} deleted`;
    const describeSync = (source: string, target: string) =>
      `${outcome} from '${source}' to '${target}' (${counts}, ${syncResult.plan.unchangedCount} unchanged).`;
    const ledgerEntry = this.actionLedger.recordAction({
      type: "sync",
      instanceId,
      description: describeSync(sourceDir, targetDir),
      status: syncResult.success ? "success" : "failure",
      dryRun,
      details: {
        sourceDir,
        targetDir,
        uploadedCount: syncResult.uploadedCount,
        updatedCount: syncResult.updatedCount,
        deletedCount: syncResult.deletedCount,
        unchangedCount: syncResult.plan.unchangedCount,
      },
    });

    // Case-only renames left in place and similar non-fatal findings; failures are repeated here so they are not buried in data.
    const syncWarnings = [...(syncResult.warnings ?? []), ...(syncResult.success ? [] : syncResult.errors)];

    return createMcpResponse({
      ok: syncResult.success,
      tool: "sync_files",
      actionId: ledgerEntry.actionId,
      dryRun,
      summary: describeSync(path.basename(sourceDir), path.basename(targetDir)) +
        (syncWarnings.length ? ` ${syncWarnings.length} warning(s).` : ""),
      data: syncResult,
      warnings: syncWarnings.length > 0 ? syncWarnings : undefined,
      nextSuggestedActions: dryRun && syncResult.success
        ? [
            {
              tool: "sync_files",
              reason: "Execute the previewed SHA256 delta synchronization.",
              // Every argument that shaped the preview is repeated; dropping the excludes or the transport would run a different plan.
              suggestedArgs: {
                sourceDir,
                targetDir,
                deleteOrphans,
                ...(rawExcludes.length > 0 ? { excludePatterns: rawExcludes } : {}),
                ...(instanceId !== undefined ? { instanceId } : {}),
                ...(useAmpFileManager ? { useAmpFileManager: true } : {}),
                dryRun: false,
              },
            },
          ]
        : useAmpFileManager || !syncResult.success
          ? []
          : [
              {
                tool: "detect_conflicts",
                reason: "Verify mod/plugin integrity in the synchronized target directory.",
                suggestedArgs: { modsDir: targetDir },
              },
            ],
    });
  }

  /** Caller-supplied paths are literal. Expanding %VAR% / $env:VAR here would let a tool call read the server's environment back through error messages. */
  private assertLiteralPath(label: string, value: string): void {
    if (PATH_VARIABLE_TOKEN.test(value)) {
      throw new Error(`${label} contains a variable reference (%VAR%, $env:VAR, \${VAR} or $SCRIPTROOT). Paths passed to a tool are used literally; pass the resolved path, or put the variable in a configured profile.`);
    }
  }

  private async handleDeployPipeline(
    args: Record<string, unknown>
  ): Promise<McpToolResponse<DeploymentPipelineResult>> {
    const dryRun = Boolean(args.dryRun ?? false);
    const autoResolveConflicts =
      typeof args.autoResolveConflicts === "boolean"
        ? args.autoResolveConflicts
        : true;
    const conflictPolicy = (typeof args.conflictPolicy === "string"
      ? args.conflictPolicy
      : "keep_newest") as ConflictResolutionPolicy;
    const skipHealthProbe = Boolean(args.skipHealthProbe ?? false);

    const override = (name: "stagingModsDir" | "remoteModsDir" | "savePath" | "backupDir"): string | undefined => {
      const value = args[name];
      if (typeof value !== "string" || !value.trim()) return undefined;
      this.assertLiteralPath(name, value);
      return value;
    };
    const stagingOverride = override("stagingModsDir");
    const remoteOverride = override("remoteModsDir");
    const saveOverride = override("savePath");
    const backupOverride = override("backupDir");
    const requestedTransport = typeof args.transport === "string" ? (args.transport as "local" | "amp") : undefined;
    const inlineProfile = args.profile && typeof args.profile === "object" ? (args.profile as ServerProfile) : undefined;

    // Exactly one of three shapes. There is deliberately no fallback to the active profile: an ad-hoc folder
    // sync must never stop, lock or snapshot whatever instance happens to be active.
    let shape: "profile" | "inline" | "ad-hoc";
    let profile: ServerProfile | undefined;
    if (typeof args.profileName === "string") {
      if (inlineProfile) throw new Error("Pass either profileName (a configured profile) or profile (an inline profile), not both.");
      const stored = this.profileManager.getProfile(args.profileName, true);
      // A mistyped name used to be synthesised into an unmanaged profile that could overwrite a live instance's files.
      if (!stored) throw this.unknownProfileError(args.profileName);
      if (requestedTransport && stored.transport && requestedTransport !== stored.transport) {
        throw new Error(`transport '${requestedTransport}' contradicts profile '${stored.profileName}', which is configured for '${stored.transport}'.`);
      }
      if (stored.amp && (remoteOverride !== undefined || saveOverride !== undefined)) {
        throw new Error(`Profile '${stored.profileName}' is bound to AMP instance '${stored.amp.instanceId}'; remoteModsDir and savePath cannot be overridden for it, because the instance that is stopped and the save that is snapshotted would no longer match the files being replaced.`);
      }
      shape = "profile";
      profile = stored;
    } else if (inlineProfile) {
      for (const [key, value] of Object.entries(inlineProfile.paths)) {
        for (const item of Array.isArray(value) ? value : [value]) {
          if (typeof item !== "string") throw new Error(`profile.paths.${key} must contain only paths`);
          this.assertLiteralPath(`profile.paths.${key}`, item);
        }
      }
      shape = "inline";
      profile = inlineProfile;
    } else {
      if (!requestedTransport || !stagingOverride || !remoteOverride) {
        throw new Error("deploy_pipeline needs exactly one of: profileName (a configured profile), profile (an inline profile object), or an ad-hoc call with transport, stagingModsDir and remoteModsDir. The active profile is never used implicitly.");
      }
      shape = "ad-hoc";
    }

    const stagingModsDir = stagingOverride ?? profile?.paths?.localStagingMods;
    const remoteModsDir = remoteOverride ?? profile?.paths?.remoteMods;
    const savePath = saveOverride ?? profile?.paths?.remoteSavePath;
    const backupDir = backupOverride ?? profile?.paths?.localBackupDir;
    const gameFamily =
      (typeof args.gameFamily === "string"
        ? (args.gameFamily as GameFamilyId)
        : undefined) ??
      profile?.gameFamily ??
      this.inferGameFamilyFromDirectory(stagingModsDir) ??
      "minecraft";

    // An ad-hoc deployment carries no AMP binding, probe or purpose: nothing is inherited from any stored profile.
    const effectiveProfile: ServerProfile = {
      profileName: profile?.profileName ?? "ad-hoc",
      displayName: profile?.displayName ?? "Ad-hoc deployment (unmanaged)",
      gameFamily,
      enabled: profile?.enabled ?? true,
      purpose: profile?.purpose,
      transport: requestedTransport ?? profile?.transport,
      amp: profile?.amp,
      sftp: profile?.sftp,
      paths: {
        ...profile?.paths,
        ...(stagingModsDir ? { localStagingMods: stagingModsDir } : {}),
        ...(remoteModsDir ? { remoteMods: remoteModsDir } : {}),
        ...(savePath ? { remoteSavePath: savePath } : {}),
        ...(backupDir ? { localBackupDir: backupDir } : {}),
      },
      healthProbe: profile?.healthProbe,
    };

    // Folder overrides on an unmanaged stored profile must respect the same ownership
    // checks as ad-hoc requests. The caller cannot borrow another profile's server path.
    if (effectiveProfile.transport === "local") {
      const destinations = shape === "profile"
        ? [["remoteModsDir", remoteOverride], ["savePath", saveOverride]] as const
        : [["remoteModsDir", effectiveProfile.paths.remoteMods], ["savePath", effectiveProfile.paths.remoteSavePath]] as const;
      for (const [label, target] of destinations) {
        if (!target) continue;
        const hit = this.profilesOverlapping(target).find(({ profile: owner }) => shape !== "profile" || owner.profileName !== effectiveProfile.profileName);
        if (hit) throw new Error(`${label} overlaps '${hit.path}' of configured profile '${hit.profile.profileName}'. Deploy it with profileName='${hit.profile.profileName}' so that profile's safeguards apply.`);
      }
    }
    if (shape !== "profile") {
      const instanceId = effectiveProfile.amp?.instanceId;
      const sameController = (a?: string, b?: string) => {
        const first = canonicalControllerIdentity(a), second = canonicalControllerIdentity(b);
        return !first || !second || first === second;
      };
      const owner = instanceId
        ? this.profileManager.listProfiles().find((p) => p.amp?.instanceId === instanceId && sameController(p.amp?.apiUrl, effectiveProfile.amp?.apiUrl))
        : undefined;
      if (owner) throw new Error(`AMP instance '${instanceId}' belongs to configured profile '${owner.profileName}'. Deploy it with profileName='${owner.profileName}' so that profile's safeguards apply.`);
    }

    const result = await this.deploymentPipeline.run({
      profile: effectiveProfile,
      dryRun,
      autoResolveConflicts,
      conflictPolicy,
      skipHealthProbe,
    });

    return createMcpResponse({
      ok: result.success,
      tool: "deploy_pipeline",
      // The pipeline journals under its deployment id; that entry is the one to inspect or roll back.
      actionId: result.deploymentId,
      dryRun,
      summary: `${dryRun ? "[Dry Run] " : ""}Deployment pipeline '${result.deploymentId}' for '${effectiveProfile.profileName}' (${result.gameFamily}): success=${result.success}, rolledBack=${result.rolledBack}, steps=${result.steps.length}.`,
      data: result,
      warnings: shape === "ad-hoc" && !effectiveProfile.amp
        ? ["Ad-hoc deployment is unmanaged: no AMP instance is stopped or locked and no health probe runs. The caller must ensure nothing else is writing to the target."]
        : undefined,
      nextSuggestedActions: result.success
        ? [
            {
              tool: "get_action_history",
              reason: "Inspect deployment audit trail in ActionLedger.",
              suggestedArgs: { last: 5 },
            },
          ]
        : [
            {
              tool: "diagnose_instance",
              reason: "Pipeline failed or rolled back; diagnose the root cause.",
              suggestedArgs: {
                gameFamily: result.gameFamily,
                ...(stagingModsDir ? { modsDir: stagingModsDir } : {}),
              },
            },
          ],
    });
  }

  // ==========================================================================
  // Category E Handlers: Automated Testing, Bisection & Audit Ledger (21-24)
  // ==========================================================================

  /**
   * Turns suspect mod IDs or filenames into candidate filenames in modsDir: a direct child is taken as is,
   * anything else is looked up by mod ID in the adapter's scan. What matches nothing is returned as unresolved.
   */
  private async resolveSuspectMods(adapter: IGameAdapter, modsDir: string, suspects: string[]): Promise<{ files: string[]; unresolved: string[] }> {
    const files = new Set<string>();
    const unresolved: string[] = [];
    const root = path.resolve(modsDir);
    let scanned: ModOrPluginMetadata[] | undefined;
    for (const suspect of suspects) {
      const name = suspect.trim();
      if (!/[\\/]/.test(name) && name !== "." && name !== ".." && fs.existsSync(path.join(root, name))) { files.add(name); continue; }
      if (scanned === undefined) {
        try { scanned = (await adapter.detectConflicts(modsDir)).mods; } catch { scanned = []; }
      }
      const wanted = name.toLowerCase();
      const matches = scanned
        .filter((mod) => mod.id?.toLowerCase() === wanted || (mod as { providedMods?: Array<{ id: string }> }).providedMods?.some((provided) => provided.id.toLowerCase() === wanted))
        .filter((mod) => typeof mod.filePath === "string" && path.relative(root, path.dirname(path.resolve(mod.filePath))) === "")
        .map((mod) => path.basename(mod.filePath));
      if (matches.length > 0) for (const match of matches) files.add(match);
      else unresolved.push(name);
    }
    return { files: [...files], unresolved };
  }

  private async handleBisectCrashingMods(
    args: Record<string, unknown>
  ): Promise<McpToolResponse> {
    const modsDir = String(args.modsDir);

    const explicitFamily =
      typeof args.gameFamily === "string"
        ? (args.gameFamily as GameFamilyId)
        : undefined;
    const adapter = this.resolveAdapterForContext({
      gameFamily: explicitFamily,
      modsDir,
    });

    // suspectMods may hold mod IDs taken from a log. Used directly as filenames they named files that do not
    // exist, so the real mods were never inspected.
    const suspects = !Array.isArray(args.candidateFiles) && Array.isArray(args.suspectMods)
      ? (args.suspectMods as unknown[]).filter((item): item is string => typeof item === "string" && item.trim().length > 0)
      : [];
    const resolvedSuspects = suspects.length > 0 ? await this.resolveSuspectMods(adapter, modsDir, suspects) : { files: [], unresolved: [] };
    const candidateFiles = Array.isArray(args.candidateFiles)
      ? (args.candidateFiles as string[])
      : resolvedSuspects.files.length > 0
        ? resolvedSuspects.files
        : undefined;
    const crashingMods = Array.isArray(args.crashingMods)
      ? (args.crashingMods as string[])
      : [];
    // An unresolved suspect is at most a name hint; prefer one that actually occurs in a file name.
    let entryNames: string[] = [];
    if (resolvedSuspects.unresolved.length > 0) {
      try { entryNames = fs.readdirSync(modsDir).map((entry) => entry.toLowerCase()); } catch { /* no hint ranking without a listing */ }
    }
    const suspectHint = resolvedSuspects.unresolved.find((suspect) => entryNames.some((entry) => entry.includes(suspect.toLowerCase()))) ?? resolvedSuspects.unresolved[0];
    const crashingModHint =
      typeof args.crashingModHint === "string"
        ? args.crashingModHint
        : crashingMods[0] ?? suspectHint;
    const dryRun = Boolean(args.dryRun ?? false);

    const runtimeProfile = args.mode === "runtime" && typeof args.profileName === "string" ? this.profileManager.getProfile(args.profileName, true) : null;
    if (args.mode === "runtime" && !runtimeProfile) throw new Error("Runtime bisection requires an existing configured staging profileName");
    const bisectionResult = runtimeProfile
      ? await new orchestratorMod.AmpRuntimeBisector(this.deploymentPipeline).run({
          profile: runtimeProfile, modsDir, candidateFiles, dryRun, crashSignature: String(args.crashSignature ?? ""),
          maxIterations: args.maxIterations as number | undefined,
          startupTimeoutMs: args.startupTimeoutMs as number | undefined,
          observationMs: args.observationMs as number | undefined,
        })
      : await this.binarySearchTester.bisectMods({ modsDir, candidateFiles, crashingModHint, dryRun });

    // Only an entry this very call journaled is its action: static inspection and previews write none, and
    // "the latest test entry" belonged to whichever tool ran before.
    const operationOwner = syncEngineMod.operationToken();
    const ownAction = this.actionLedger
      .getHistory({ type: "test" })
      .filter((entry) => entry.details?.operationOwner === operationOwner && entry.details?.kind !== TOOL_REQUEST_KIND)
      .pop();

    return createMcpResponse({
      ok: true,
      tool: "bisect_crashing_mods",
      actionId: ownAction?.actionId,
      dryRun,
      summary: `${bisectionResult.evidence}: inspected ${bisectionResult.totalTested} candidates; ${bisectionResult.suspectedFiles?.length ?? 0} static suspects, ${bisectionResult.culpritFiles.length} verified culprits.`,
      data: {
        ...bisectionResult,
        gameFamily: adapter.id,
        isolatedCulprits: bisectionResult.culpritFiles,
        stepsTaken: bisectionResult.iterations,
        totalCandidates: bisectionResult.totalTested,
        unresolvedSuspects: resolvedSuspects.unresolved,
      },
      warnings: resolvedSuspects.unresolved.length > 0
        ? [`Suspect(s) not found in modsDir as a file or a scanned mod ID: ${resolvedSuspects.unresolved.join(", ")}. ${resolvedSuspects.files.length > 0 ? "They were ignored." : "All candidates were inspected instead; the first is used only as a name hint."}`]
        : undefined,
      nextSuggestedActions:
        bisectionResult.culpritFiles.length > 0
          ? [
              {
                tool: "resolve_conflicts",
                reason: `Quarantine isolated crashing mod(s): ${bisectionResult.culpritFiles.join(", ")}.`,
                suggestedArgs: {
                  modsDir,
                  gameFamily: adapter.id,
                  policy: "quarantine_all_conflicting",
                  dryRun: true,
                },
              },
            ]
          : [
              {
                tool: "analyze_logs",
                reason: "Inspect server logs for non-mod configuration or world save issues.",
                suggestedArgs: { gameFamily: adapter.id },
              },
            ],
    });
  }

  private async handleCrossVersionCheck(
    args: Record<string, unknown>, execution: AmpToolExecution
  ): Promise<McpToolResponse> {
    const modsDir = String(args.modsDir);

    const targetVersions = Array.isArray(args.targetVersions)
      ? (args.targetVersions as string[])
      : ["1.20.1", "1.20.4", "1.21.1"];
    const explicitFamily =
      typeof args.gameFamily === "string"
        ? (args.gameFamily as GameFamilyId)
        : undefined;

    await checkpoint(execution, 25, "Checking version compatibility");
    const checkResult = await this.binarySearchTester.crossVersionCheck({
      modsDir,
      gameFamily: explicitFamily,
      targetVersions,
    });

    await checkpoint(execution, 85, "Preparing compatibility report");
    const stagingOwner = this.profileByPath("localStagingMods", modsDir);
    const followUps = [
      ...this.backupSuggestionFor(stagingOwner, "Create a save backup before upgrading server version"),
      ...(this.deploySuggestionFor(stagingOwner, "Preview deploying the validated mods via the transactional pipeline") ?? []),
    ];

    return createMcpResponse({
      ok: true,
      tool: "cross_version_check",
      summary: `Evaluated ${checkResult.modsScanned} mod(s) in '${modsDir}' (${checkResult.gameFamily}) across ${targetVersions.length} target version(s): ${targetVersions.join(", ")}.`,
      data: {
        ...checkResult,
        modsDir,
        totalMods: checkResult.modsScanned,
        targetVersions,
      },
      // Both follow-ups need a profile: backup_save a real save path, deploy_pipeline a configured target.
      nextSuggestedActions: followUps.length > 0
        ? followUps
        : [
            {
              tool: "detect_conflicts",
              reason: "Check the directory for duplicate, missing or conflicting mods before deploying it.",
              suggestedArgs: { modsDir, gameFamily: checkResult.gameFamily },
            },
          ],
    });
  }

  /**
   * Whether rollback_action can act on a ledger entry, by the rules the real rollback applies. Shared by the
   * dry run and by get_action_history so neither advertises a rollback that would be refused.
   */
  private rollbackEligibility(action: ActionHistoryEntry): { eligible: boolean; route: "acceptance" | "amp" | "local-deployment" | "ledger"; reason: string } {
    const details = action.details ?? {};
    const route = details.kind === "acceptance" ? "acceptance" : details.transport === "amp" ? "amp" : orchestratorMod.isLocalDeploymentAction(action) ? "local-deployment" : "ledger";
    const refuse = (reason: string) => ({ eligible: false, route, reason } as const);
    if (action.dryRun) return refuse("Dry-run actions have no changes to roll back");
    if (action.status === "rolled_back") return refuse(`Action '${action.actionId}' has already been rolled back.`);
    if (route === "acceptance") {
      if (action.status !== "pending" || action.type !== "test" || details.captureComplete !== true || details.touched !== true
          || !Array.isArray(details.recovery) || details.recovery.length !== 3 || !["Ready", "Stopped", "Failed"].includes(String(details.initial))) {
        return refuse("No captured acceptance entry state available");
      }
      if (!this.ampClient) return refuse("AMP client required for recovery");
      return { eligible: true, route, reason: "" };
    }
    if (route === "amp") {
      if (!this.ampClient) return refuse("AMP client required for recovery");
      if (!Array.isArray(details.recovery) || details.recovery.length === 0) return refuse("No remote recovery snapshots recorded");
      return { eligible: true, route, reason: "" };
    }
    if (route === "local-deployment") {
      if (!localRecoveryPlan(action, details).targets.length) return refuse("The deployment recorded no changed target to restore");
      if ((details.profile as ServerProfile | undefined)?.amp?.instanceId && !this.ampClient) return refuse("Profile requires an AMP client; refusing unmanaged recovery");
      return { eligible: true, route, reason: "" };
    }
    const rb = action.rollbackData;
    if (!rb) return refuse(`Action '${action.actionId}' does not have rollbackData attached.`);
    if (rb.type === "save_backup") {
      if (!rb.backupPath || !rb.targetPath) return refuse("save_backup rollback requires both backupPath and targetPath.");
    } else if (rb.type === "conflict_quarantine") {
      if (!rb.targetPath || !rb.backupPath || !rb.sessionId || !Array.isArray(details.movedFiles)) return refuse("Quarantine recovery requires recorded roots, session and move journal; manual recovery required");
    } else if (rb.type === "config_snapshot") {
      if (details.applied === false) return refuse("This configuration patch was never installed");
      if (!rb.targetPath) return refuse("config_snapshot rollback requires targetPath.");
      if (rb.previousConfigExisted !== false && !rb.previousConfigSnapshotId && !(rb.backupPath && fs.existsSync(rb.backupPath))) {
        return refuse(rb.previousConfigContent !== undefined
          ? "Legacy plaintext snapshot requires migration with AMP_CREDENTIALS_SECRET before recovery"
          : `No config snapshot available for '${action.actionId}'`);
      }
    } else if (rb.type === "sync_manifest") {
      if (!rb.backupPath || !rb.targetPath) return refuse("sync_manifest rollback requires both backupPath and targetPath.");
      if (!fs.existsSync(path.resolve(rb.backupPath))) return refuse(`Sync backup does not exist: ${path.resolve(rb.backupPath)}`);
    } else {
      return refuse(`Unsupported rollbackData type '${String((rb as { type?: unknown }).type)}'.`);
    }
    return { eligible: true, route, reason: "" };
  }

  private async handleGetActionHistory(
    args: Record<string, unknown>
  ): Promise<
    McpToolResponse<{
      entries: ActionHistoryEntry[];
      totalMatched: number;
      /** Interrupted tool requests that could not be closed automatically (present only when there are any). */
      unresolvedRequests?: UnresolvedToolRequest[];
    }>
  > {
    const last =
      typeof args.last === "number" && args.last > 0 ? args.last : 20;
    const type =
      typeof args.type === "string" ? (args.type as ActionType) : undefined;
    const status =
      typeof args.status === "string"
        ? (args.status as ActionStatus)
        : undefined;
    const instanceId =
      typeof args.instanceId === "string" ? args.instanceId : undefined;
    const gameFamily =
      typeof args.gameFamily === "string"
        ? (args.gameFamily as GameFamilyId)
        : undefined;

    // First, so the entries below already show markers that were just closed as orphaned.
    const unresolvedRequests = this.listUnresolvedToolRequests();

    const entries = this.actionLedger.getHistory({
      last,
      type,
      status,
      instanceId,
      gameFamily,
    });

    // Ledger snapshots need a completed action (or a journaled partial quarantine); AMP deployments and acceptance
    // runs are recoverable from their journal even when they were interrupted.
    const reversibleEntry = [...entries]
      .reverse()
      .find((e) => {
        const eligibility = this.rollbackEligibility(e);
        if (!eligibility.eligible) return false;
        return eligibility.route !== "ledger" || e.status === "success" || (e.status === "failure" && e.details?.partial === true);
      });

    return createMcpResponse({
      ok: true,
      tool: "get_action_history",
      summary: `Retrieved ${entries.length} action ledger entry(s).${unresolvedRequests.length > 0 ? ` ${unresolvedRequests.length} interrupted tool request(s) need attention.` : ""}`,
      data: {
        totalMatched: entries.length,
        entries,
        ...(unresolvedRequests.length > 0 ? { unresolvedRequests } : {}),
      },
      warnings: unresolvedRequests.length > 0
        ? [`${unresolvedRequests.length} tool request(s) never completed and are still pending (${unresolvedRequests.map((r) => `${r.tool} ${r.actionId}: ${r.reason}`).join("; ")}). Their recovery artifacts stay pinned; verify the owning process is gone and review the artifacts and any stale operation locks before releasing them.`]
        : undefined,
      nextSuggestedActions: reversibleEntry
        ? [
            {
              tool: "rollback_action",
              reason: `Preview rolling back reversible action '${reversibleEntry.actionId}' (${reversibleEntry.type}).`,
              suggestedArgs: { actionId: reversibleEntry.actionId, dryRun: true },
            },
          ]
        : [
            {
              tool: "amp_list_instances",
              reason: "View current AMP instance fleet status.",
            },
          ],
    });
  }

  private async handleRollbackAction(
    args: Record<string, unknown>
  ): Promise<McpToolResponse> {
    const actionId = String(args.actionId);
    const dryRun = Boolean(args.dryRun ?? false);

    const targetAction = this.actionLedger.getAction(actionId);
    if (!targetAction) {
      return createMcpResponse({
        ok: false,
        tool: "rollback_action",
        dryRun,
        summary: `Action '${actionId}' was not found in ActionLedger.`,
        data: {
          success: false,
          actionId,
          message: `Action '${actionId}' was not found in the ledger.`,
        },
        warnings: [`Action '${actionId}' not found.`],
        nextSuggestedActions: [
          {
            tool: "get_action_history",
            reason: "List valid actionIds available in the ledger.",
            suggestedArgs: { last: 20 },
          },
        ],
      });
    }

    // Rolling back a save backup replaces the save: the same "server must be down" rule as restore_save applies.
    const saveRollbackTarget = targetAction.rollbackData?.type === "save_backup" && !orchestratorMod.isLocalDeploymentAction(targetAction)
      && targetAction.details?.kind !== "acceptance" && targetAction.details?.transport !== "amp" ? targetAction.rollbackData.targetPath : undefined;
    const runningOwner = saveRollbackTarget && !targetAction.dryRun && targetAction.status !== "rolled_back" ? await this.runningSaveOwner(saveRollbackTarget) : undefined;
    if (runningOwner && !dryRun) throw new Error(`${runningOwner.message} Stop it with amp_control_instance first.`);

    if (dryRun) {
      // A preview answers the question the real call would: can this action be rolled back at all?
      const eligibility = this.rollbackEligibility(targetAction);
      if (eligibility.eligible && saveRollbackTarget) {
        try { await this.actionLedger.verifySaveRollback(targetAction, this.saveBackupManager); }
        catch (error) {
          eligibility.eligible = false;
          eligibility.reason = error instanceof Error ? error.message : "Unable to verify the recorded save snapshot";
        }
      }
      if (!eligibility.eligible) {
        return createMcpResponse({
          ok: false,
          tool: "rollback_action",
          actionId,
          dryRun: true,
          summary: `[Dry Run] Action '${actionId}' cannot be rolled back: ${eligibility.reason}`,
          data: {
            success: false,
            actionId,
            dryRun: true,
            targetAction: this.actionLedger.publicAction(targetAction),
            message: eligibility.reason,
          },
          warnings: [eligibility.reason],
          nextSuggestedActions: [
            {
              tool: "get_action_history",
              reason: "List actions and find one that is still reversible.",
              suggestedArgs: { last: 20 },
            },
          ],
        });
      }
      // For a deployment the preview also says what the real call restores: it differs with how the deployment ended.
      const scope = describeDeploymentRollbackScope(targetAction);
      return createMcpResponse({
        ok: true,
        tool: "rollback_action",
        actionId,
        dryRun: true,
        summary: `[Dry Run] Would roll back action '${actionId}' (${targetAction.type}: ${eligibility.route === "ledger" ? targetAction.rollbackData?.type : `${eligibility.route} recovery journal`}).${scope ? ` ${scope}` : ""}`,
        data: {
          success: true,
          actionId,
          dryRun: true,
          targetAction: this.actionLedger.publicAction(targetAction),
          message: `[Dry Run] Validated rollback for action '${actionId}'.${scope ? ` ${scope}` : ""}`,
        },
        warnings: runningOwner ? [`${runningOwner.message} The rollback itself will be refused until then.`] : undefined,
        nextSuggestedActions: runningOwner
          ? [
              {
                tool: "amp_control_instance",
                reason: "Preview stopping the instance that owns this save; the rollback is refused while it runs.",
                suggestedArgs: { instanceId: runningOwner.instanceId, action: "stop", dryRun: true },
              },
            ]
          : [
          {
            tool: "rollback_action",
            reason: `Execute rollback for action '${actionId}'.`,
            suggestedArgs: { actionId, dryRun: false },
          },
        ],
      });
    }

    const recoveryProfile = () => this.profileManager.getProfile(String((targetAction.details?.profile as ServerProfile | undefined)?.profileName ?? ""), true) ?? undefined;
    const rollbackResult = targetAction.details?.kind === "acceptance"
      ? await new orchestratorMod.AcceptanceRunner(this.deploymentPipeline).recover(actionId, recoveryProfile()).then(() => ({ success: true, actionId, message: "Acceptance entry state recovered" }))
      : targetAction.details?.transport === "amp"
      ? await new orchestratorMod.RemoteDeployment(this.deploymentPipeline).recover(actionId, recoveryProfile())
      // A local deployment carries no rollbackData: it is restored from its own snapshots, under the deployment's own locks.
      : orchestratorMod.isLocalDeploymentAction(targetAction)
      ? await this.deploymentPipeline.recover(actionId)
      : await this.actionLedger.rollbackAction(actionId, { saveManager: this.saveBackupManager });

    // The rollback entry this call wrote, not merely the newest one in a ledger other processes share.
    const operationOwner = syncEngineMod.operationToken();
    const latestRollbackEntry = this.actionLedger
      .getHistory({ type: "rollback" })
      .filter((entry) => entry.details?.operationOwner === operationOwner)
      .pop();

    return createMcpResponse({
      ok: rollbackResult.success,
      tool: "rollback_action",
      actionId: latestRollbackEntry?.actionId ?? actionId,
      dryRun: false,
      summary: rollbackResult.message,
      data: rollbackResult,
      // A restore that completed while the ledger could not be updated is a success with a warning, not a failed restore.
      warnings: !rollbackResult.success || (rollbackResult as { ledgerUpdated?: boolean }).ledgerUpdated === false ? [rollbackResult.message] : undefined,
      nextSuggestedActions: [
        {
          tool: "get_action_history",
          reason: "Verify updated action status in ActionLedger.",
          suggestedArgs: { last: 10 },
        },
        {
          tool: "diagnose_instance",
          reason: "Run post-rollback diagnostics to confirm clean state.",
        },
      ],
    });
  }
}

export type AmpMcpServerInstance = Server & {
  server: Server;
  dispatcher: AmpMcpDispatcher;
  callTool: AmpMcpDispatcher["callTool"];
  listTools: AmpMcpDispatcher["listTools"];
  listResources: AmpMcpDispatcher["listResources"];
  readResource: AmpMcpDispatcher["readResource"];
  listPrompts: AmpMcpDispatcher["listPrompts"];
  getPrompt: AmpMcpDispatcher["getPrompt"];
  startStdio: () => Promise<StdioServerTransport>;
};

/** Embed authenticated modern Streamable HTTP without opening a network listener. */
export function createAmpMcpHttpHandler(options: AmpMcpHttpOptions) {
  return bindHttp(() => new AmpMcpDispatcher(options), options);
}

/** Create the protocol server and expose its dispatcher for programmatic use. */
export function createAmpMcpServer(
  options?: AmpMcpServerOptions
): AmpMcpServerInstance {
  const dispatcher = new AmpMcpDispatcher(options);
  const server = createProtocolHost(dispatcher, options).server;
  const enhanced = server as AmpMcpServerInstance;
  enhanced.server = server;
  enhanced.dispatcher = dispatcher;
  enhanced.callTool = dispatcher.callTool.bind(dispatcher);
  enhanced.listTools = dispatcher.listTools.bind(dispatcher);
  enhanced.listResources = dispatcher.listResources.bind(dispatcher);
  enhanced.readResource = dispatcher.readResource.bind(dispatcher);
  enhanced.listPrompts = dispatcher.listPrompts.bind(dispatcher);
  enhanced.getPrompt = dispatcher.getPrompt.bind(dispatcher);
  let stdio: StdioServerHandle | undefined;
  const close = server.close.bind(server);
  // Before the opening message the SDK owns the pipe but hasn't connected a server yet.
  enhanced.close = () => server.transport || !stdio ? close() : stdio.close();
  enhanced.startStdio = async () => {
    if (stdio || server.transport) throw new Error("AMP MCP server already started");
    const transport = new StdioServerTransport();
    let first = true;
    stdio = serveStdio(() => {
      // A client can probe with server/discover and then switch to initialize on
      // the same pipe. Give the fallback a fresh protocol instance, sharing AMP state.
      if (!first) enhanced.server = createProtocolHost(dispatcher, options).server;
      first = false;
      return enhanced.server;
    }, { transport });
    return transport;
  };

  return enhanced;
}

/**
 * Serve modern discovery and legacy initialization over the same stdio entry point.
 */
export async function startStdioServer(
  options?: AmpMcpServerOptions
): Promise<AmpMcpServerInstance> {
  const mcpServer = createAmpMcpServer(options);
  await mcpServer.startStdio();
  return mcpServer;
}

export interface ProfileDiscoveryReport {
  ok: true;
  dryRun: boolean;
  /** Where the instance list came from. */
  source: "live" | "instances-file";
  /** True when profiles were written to the profile store. */
  saved: boolean;
  discoveredInstancesCount: number;
  /** Proposed changes only. Existing fields still describe the committed store. */
  planned?: { create: string[]; update: string[] };
  /** Profiles created as disabled skeletons: each needs a transport, purpose and paths before it can be used. */
  createdProfiles: string[];
  /** Existing profiles whose AMP binding was refreshed; their own settings were kept. */
  updatedProfiles: string[];
  totalProfilesCount: number;
  activeProfile: string | null;
  profiles: Array<{ profileName: string; displayName: string; gameFamily: GameFamilyId; enabled: boolean; transport?: string; instanceId?: string; sftpPort?: number }>;
}

/**
 * `--discover`: upserts profiles from the controller's live instance list and saves them. The local
 * AMP_Instances.json snapshot is used only when asked for (`--instances-file[=path]`), never as a silent
 * fallback, and a failed live listing is an error instead of an empty discovery.
 */
export async function runProfileDiscovery(
  dispatcher: AmpMcpDispatcher,
  options: { dryRun?: boolean; instancesFile?: boolean | string } = {}
): Promise<ProfileDiscoveryReport> {
  const dryRun = options.dryRun === true;
  const fromFile = options.instancesFile !== undefined && options.instancesFile !== false;
  let instances: Array<AmpInstance & { gameFamily?: GameFamilyId }>;
  if (fromFile) {
    const explicitPath = typeof options.instancesFile === "string" ? options.instancesFile : undefined;
    if (explicitPath !== undefined && !explicitPath.trim()) throw new Error("--instances-file requires a nonempty path when a value is supplied");
    instances = loadDiscoveredAmpInstancesFromDisk(explicitPath, explicitPath !== undefined).map((inst) => ({
      ...inst,
      gameFamily: dispatcher.adapterRegistry.resolveAdapter(inst).id,
    }));
    if (instances.length === 0) {
      throw new Error(`--instances-file was given, but no AMP instances could be read from ${explicitPath ? `'${explicitPath}'` : "config/AMP_Instances.json"}.`);
    }
  } else {
    const listed = await dispatcher.callTool<{ instances?: EnrichedAmpInstance[] }>("amp_list_instances", {});
    if (!listed.ok || !Array.isArray(listed.data?.instances)) {
      throw new Error(`Live instance discovery failed: ${listed.summary} Fix the AMP connection (AMP_API_URL and credentials), or pass --instances-file to use the local AMP_Instances.json snapshot explicitly.`);
    }
    instances = listed.data.instances;
  }

  const profileManager = dispatcher.profileManager;
  const before = new Set(profileManager.listProfiles().map((p) => p.profileName));
  let discovered: ServerProfile[] = [];
  if (instances.length > 0) {
    const activeProfile = profileManager.getActiveProfile();
    const liveApiUrl = !fromFile && dispatcher.ampClient && typeof dispatcher.ampClient.getApiUrl === "function" ? dispatcher.ampClient.getApiUrl() : undefined;
    // Throws, before anything is stored, when an instance has no resolvable API URL; the store is saved only after that.
    discovered = profileManager.discoverProfilesFromAmpInstances(instances, {
      apiUrl: liveApiUrl || process.env.AMP_API_URL || undefined,
      username: process.env.AMP_USERNAME || activeProfile?.amp?.username || undefined,
      sftpHostname: activeProfile?.sftp?.host || undefined,
      dryRun, save: !dryRun,
    });
  }

  const profiles = profileManager.listProfiles();
  const create = discovered.filter(p => !before.has(p.profileName)).map(p => p.profileName);
  const update = discovered.filter(p => before.has(p.profileName)).map(p => p.profileName);
  return {
    ok: true,
    dryRun,
    source: fromFile ? "instances-file" : "live",
    saved: !dryRun && discovered.length > 0,
    discoveredInstancesCount: instances.length,
    ...(dryRun ? { planned: { create, update } } : {}),
    createdProfiles: dryRun ? [] : create,
    updatedProfiles: dryRun ? [] : update,
    totalProfilesCount: profiles.length,
    activeProfile: profileManager.getActiveProfile()?.profileName ?? null,
    profiles: profiles.map((p) => ({
      profileName: p.profileName,
      displayName: p.displayName,
      gameFamily: p.gameFamily,
      enabled: p.enabled,
      transport: p.transport,
      instanceId: p.amp?.instanceId,
      sftpPort: p.sftp?.port,
    })),
  };
}

// Imported servers (including "node -e") must never start a transport.
const isMainModule = (() => {
  if (!process.argv[1]) return false;
  try {
    // Unix package managers invoke the CLI through a node_modules/.bin symlink.
    return fs.realpathSync.native(process.argv[1]) === fs.realpathSync.native(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
})();

type StartupOptions = { mode: "stdio" | "health" } | { mode: "discover"; dryRun: boolean; instancesFile?: true | string };

function startupOptions(args: string[]): StartupOptions {
  if (!args.length || (args.length === 1 && args[0] === "--stdio")) return { mode: "stdio" };
  if (args.length === 1 && args[0] === "--health") return { mode: "health" };
  // Reject typos and conflicting modes before creating any dispatcher. In
  // particular, a misspelt --dry-run must never turn a preview into a save.
  const invalid = () => {
    throw new Error("Expected stdio (no arguments), --health, or --discover [--dry-run] [--instances-file[=path]]. Each option may be supplied once.");
  };
  let discover = false, dryRun = false, instancesFile: string | true | undefined;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--discover" && !discover) discover = true;
    else if (arg === "--dry-run" && !dryRun) dryRun = true;
    else if (instancesFile === undefined && (arg === "--instances-file" || arg.startsWith("--instances-file="))) {
      if (arg.includes("=")) instancesFile = arg.slice(arg.indexOf("=") + 1);
      else instancesFile = i + 1 < args.length && !args[i + 1].startsWith("-") ? args[++i] : true;
      if (typeof instancesFile === "string" && (!instancesFile.trim() || instancesFile.trimStart().startsWith("--"))) invalid();
    } else invalid();
  }
  if (!discover) invalid();
  return { mode: "discover", dryRun, instancesFile };
}

// Only the standalone CLI owns its login. Embedded callers may share their
// client across transports and remain responsible for closing that session.
async function closeCliSession(client?: AmpClientType): Promise<void> {
  if (!client?.getSessionId()) return;
  try {
    await client.api.Core.Logout();
  } catch {
    // The command may already have completed a write. Never replay it or
    // include the provider response in a diagnostic about cleanup.
    process.stderr.write("[@amp-manager/mcp-server] AMP logout could not be confirmed.\n");
  }
}

async function runCli(args: string[]): Promise<void> {
  const cli = startupOptions(args);
  if (cli.mode === "health") {
    const mcp = createAmpMcpServer();
    const tools = mcp.listTools();
    const resources = mcp.listResources();
    const prompts = mcp.listPrompts();
    const profiles = mcp.dispatcher.profileManager.listProfiles();
    const discovered = loadDiscoveredAmpInstancesFromDisk();
    // Interrupted tool requests that still pin recovery artifacts; orphans without artifacts were closed at startup.
    const unresolvedToolRequests = mcp.dispatcher.listUnresolvedToolRequests();
    process.stdout.write(
      JSON.stringify(
        {
          ok: true,
          server: "@amp-manager/mcp-server",
          version: "4.0.0",
          mcp: {
            transport: "stdio",
            discoveryVersion: AMP_MCP_DISCOVERY_VERSION,
            legacyInitialize: true,
            capabilities: mcp.getCapabilities(),
            openTelemetry: process.env.AMP_MCP_OTEL === "1",
          },
          toolsCount: tools.length,
          resourcesCount: resources.length,
          promptsCount: prompts.length,
          adapters: mcp.dispatcher.adapterRegistry.listAdapters().map((a) => a.id),
          configuredProfilesCount: profiles.length,
          activeProfile:
            mcp.dispatcher.profileManager.getActiveProfile()?.profileName ?? null,
          unresolvedToolRequestsCount: unresolvedToolRequests.length,
          unresolvedToolRequests,
          discoveredAmpInstancesCount: discovered.length,
          discoveredInstances: discovered.map((i) => ({
            instanceId: i.instanceId,
            instanceName: i.instanceName,
            friendlyName: i.friendlyName,
            module: i.module,
            moduleDisplayName: i.moduleDisplayName,
            running: i.running,
            port: i.port,
            sftpPort: i.sftpPort,
          })),
        },
        null,
        2
      ) + "\n"
    );
  } else if (cli.mode === "discover") {
    const mcp = createAmpMcpServer({ actionLedger: new ActionLedger() });
    try {
      const report = await runProfileDiscovery(mcp.dispatcher, {
        dryRun: cli.dryRun,
        instancesFile: cli.instancesFile,
      });
      process.stdout.write(JSON.stringify(report, null, 2) + "\n");
    } finally {
      await closeCliSession(mcp.dispatcher.ampClient);
    }
  } else {
    const server = await startStdioServer();
    // EOF may arrive while a request is still using AMP. Let all pending
    // work drain before issuing the one final request on a normal exit.
    process.once("beforeExit", () => { void closeCliSession(server.dispatcher.ampClient); });
  }
}

if (isMainModule) {
  const args = process.argv.slice(2);
  // Let Node flush the entire report and diagnostic to the caller's pipes.
  // process.exit() can truncate a large health or discovery report.
  void runCli(args).catch((err: unknown) => {
    const label = args.includes("--discover") ? "Discovery error" : "Fatal startup error";
    const reason = err instanceof Error ? ampClientMod.publicErrorMessage(err) : "Unexpected failure";
    process.stderr.write(`[@amp-manager/mcp-server] ${label}: ${reason}\n`);
    process.exitCode = 1;
  });
}
