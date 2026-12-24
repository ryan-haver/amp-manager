import { randomBytes, randomUUID } from "node:crypto";
import { isAmpFileLink } from "@amp-manager/types";
import { isRunningAppState, normalizeAppState } from "./amp-state.js";
export { isRunningAppState, normalizeAppState } from "./amp-state.js";
import { boundedFetch } from "./http-budget.js";
import { ampResponsePayload, validateAmpResponse } from "./response-contract.js";
import { AMP_CONTRACT_PROFILES, ampOperationInfo, bindAmpApi, isPreloginOperation,
  type AmpApi, type AmpContractProfile, type AmpOperationInfo, type AmpResult } from "./operations.js";
import { prepareAmpOperation } from "./native-request.js";
import { decodeAmpOperation } from "./native-response.js";
import { creationFailure } from "./creation-failure.js";
import { classifyLoginFailure } from "./login-failure.js";
export { classifyLoginFailure };
export { AMP_OPERATIONS, AMP_OPERATION_ENUMS, AMP_CONTRACT_PROFILES, AMP_REVISED_OPERATIONS,
  AMP_CONTROLLER_OPERATIONS, AMP_CONTROLLER_REVISIONS, AMP_MINECRAFT_OPERATIONS, AMP_MINECRAFT_REVISIONS,
  ampOperationInfo, type AmpApi, type AmpContractProfile, type AmpModule, type AmpOperation,
  type AmpFolderUploadFile, type AmpOperationInfo, type AmpParameters, type AmpResult } from "./operations.js";
export { prepareAmpOperation, type PreparedAmpOperation } from "./native-request.js";
export { ampParameterSchema } from "./parameter-schema.js";
export { boundedFetch, withHttpReadSignal } from "./http-budget.js";
import type {
  AmpAppState,
  AmpBackupItem,
  AmpConsoleEntry,
  AmpConsoleUpdate,
  AmpFileEntry,
  AmpInstance,
  AmpMetricInfo,
  AmpScheduleTrigger,
  CreateAmpInstanceOptions,
} from "@amp-manager/types";

export interface AmpClientConfig {
  baseUrl: string;
  /** Bind login, logout and every operation on this client to one running
   * manager through ADS. An explicit native login is required. */
  managedInstanceId?: string;
  username?: string;
  password?: string;
  /** AMP service login token alone, with username and without a password. */
  serviceLoginToken?: string;
  sessionId?: string;
  /** Use legacy-body only for controllers that predate AMP's bearer-header API. */
  sessionTransport?: "bearer" | "legacy-body";
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

export interface AmpStatusResult {
  appState: AmpAppState;
  running: boolean;
  uptime?: string;
  metrics?: AmpInstance["metrics"];
  raw: Record<string, unknown>;
}

export interface AmpFileChunkResult {
  base64Data: string;
  bytesRead: number;
  totalBytes?: number;
  raw?: unknown;
}

export interface TakeBackupOptions {
  title: string;
  description: string;
  sticky?: boolean;
  /** Additional options for managers advertising the 2026-12-13 backup signature. */
  local?: boolean;
  s3?: boolean;
  dirtyOnly?: boolean;
  backupWhileRunning?: boolean | null;
  instanceId?: string;
}

/**
 * Options for `AmpClient.createInstance`. Extends the shared `CreateAmpInstanceOptions`:
 * - `targetAdsInstance`: target ADS instance GUID. When omitted, empty or `"Local"`, it is resolved from
 *   `ADSModule/GetInstances`, which only succeeds when exactly one target is listed.
 * - `licenceKey`: accepted for backward compatibility but ignored; `ADSModule/CreateInstance` declares no such parameter.
 */
export interface CreateInstanceOptions extends CreateAmpInstanceOptions {
  /** For ADS-managed instances, omit both administrator fields to generate
   * fresh bootstrap credentials. They are never returned or stored by the client.
   * Supply both fields explicitly when local access must be retained. */
  adminUsername?: string;
  adminPassword?: string;
  /** GUID sent as `NewInstanceId`. Defaults to a freshly generated UUID. */
  newInstanceId?: string;
  /**
   * Sent as `AutoConfigure` (default `false`). When `true`, AMP ignores every setting other than the
   * module, target and friendly name and generates its own values.
   */
  autoConfigure?: boolean;
}

export type CreateInstanceResult = Record<string, unknown> & {
  /** GUID sent as `NewInstanceId`. */
  instanceId: string;
  /** GUID sent as `TargetADSInstance`. */
  targetAdsInstance: string;
  /** Value sent as `AutoConfigure`. */
  autoConfigure: boolean;
  /** AMP's `ActionResult` exactly as returned. */
  result: unknown;
};

export class AmpApiError extends Error {
  public readonly endpoint: string;
  public readonly statusCode?: number;
  public readonly details?: unknown;
  public readonly safePublicMessage: boolean;

  constructor(
    message: string,
    endpoint: string,
    statusCode?: number,
    details?: unknown,
    safePublicMessage = false
  ) {
    super(message);
    this.name = "AmpApiError";
    this.endpoint = endpoint;
    this.statusCode = statusCode;
    this.details = details;
    this.safePublicMessage = safePublicMessage;
  }
}

const KNOWN_CREATION_FAILURES = new Set([
  "creation-admin-username", "creation-admin-password", "creation-permission",
  "creation-instance-limit", "creation-license-missing", "creation-license-rejected",
  "creation-activation-failed", "creation-address", "creation-port",
  "creation-administrator", "creation-storage", "creation-name",
  "creation-license-reference", "creation-configuration", "creation-target",
  "creation-declined", "creation-response-unconfirmed",
]);

export function formatPublicAmpError(error: AmpApiError): string {
  if (error.safePublicMessage) return error.message;
  const status = Number.isInteger(error.statusCode) ? ` (HTTP ${error.statusCode})` : "";
  const endpoint = /^[A-Za-z0-9_]+\/[A-Za-z0-9_]+$/.test(error.endpoint) ? ` on ${error.endpoint}` : "";
  const rawCode = error.details && typeof error.details === "object"
    ? (error.details as { creationFailure?: unknown }).creationFailure
    : undefined;
  const code = typeof rawCode === "string" && KNOWN_CREATION_FAILURES.has(rawCode) ? ` (${rawCode})` : "";
  return `AMP request failed${status}${endpoint}${code}. Check controller status and permissions before retrying.`;
}

export function publicErrorMessage(error: unknown): string {
  return error instanceof AmpApiError
    ? formatPublicAmpError(error)
    : error instanceof Error
      ? error.message
      : String(error);
}

/** Some managers omit the enable flag even for a populated trigger.
 * A missing inventory is a contract error. Only a list can prove emptiness. */
export function normalizeAmpSchedules(value: unknown): AmpScheduleTrigger[] {
  const fail = (): never => { throw new AmpApiError("Invalid schedule inventory", "Core/GetScheduleData"); };
  const record = (entry: unknown): entry is Record<string, unknown> =>
    Boolean(entry && typeof entry === "object" && !Array.isArray(entry));
  const rows = Array.isArray(value) ? value : record(value)
    ? value.PopulatedTriggers ?? value.Triggers ?? value.triggers : undefined;
  if (!Array.isArray(rows)) return fail();
  const ids = new Set<string>();
  const enabled = (flag: unknown): boolean | null => {
    if (flag == null) return null;
    if (typeof flag === "boolean") return flag;
    if (flag === 1 || typeof flag === "string" && /^true$/i.test(flag)) return true;
    if (flag === 0 || typeof flag === "string" && /^false$/i.test(flag)) return false;
    return fail();
  };
  return rows.map((row): AmpScheduleTrigger => {
    if (!record(row)) return fail();
    const id = row.Id ?? row.TriggerId ?? row.id;
    if (typeof id !== "string" || !id.trim() || ids.has(id.toLowerCase())) return fail();
    ids.add(id.toLowerCase());
    const flags = [row.Enabled, row.enabled, row.IsEnabled].map(enabled).filter(flag => flag !== null);
    // The 2.8.0.10 manager returned 0, 1, 0 for disable, enable, disable.
    // Other enum values have no verified boolean meaning.
    if (row.EnabledState === 0 || row.EnabledState === 1) flags.push(row.EnabledState === 1);
    if (new Set(flags).size > 1) return fail();
    const rawType = String(row.TriggerType ?? row.Type ?? row.type ?? "interval").toLowerCase();
    const type = rawType.includes("event") ? "event" :
      rawType.includes("cron") || rawType.includes("time") ? "cron" : "interval";
    const tasks = row.Tasks ?? row.tasks ?? [];
    if (!Array.isArray(tasks)) return fail();
    return {
      id, description: String(row.Description ?? row.description ?? ""), type,
      enabled: flags[0] ?? null,
      tasks: tasks.map(task => {
        if (typeof task === "string") return task;
        if (!record(task)) return fail();
        const name = task.TaskMethodName ?? task.Name ?? task.Description ?? "";
        return typeof name === "string" ? name : fail();
      }),
    };
  });
}

/** Normalize legacy backup records and Minecraft 2.8.0.10 archive metadata. */
export function normalizeAmpBackup(row: Record<string, unknown>): AmpBackupItem {
  const bytes = (value: unknown): number | undefined => {
    const n = typeof value === "number" ? value : typeof value === "string" && /^\d+$/.test(value) ? Number(value) : NaN;
    return Number.isSafeInteger(n) && n >= 0 ? n : undefined;
  };
  const compressedSizeBytes = bytes(row.CompressedSizeBytes);
  const totalSizeBytes = bytes(row.TotalSizeBytes);
  return {
    id: String(row.Id ?? row.BackupId ?? row.BackupID ?? row.ID ?? row.id ?? ""),
    title: String(row.Title ?? row.Name ?? row.title ?? ""),
    description: String(row.Description ?? row.description ?? ""),
    createdAt: String(row.CreatedAt ?? row.DateCreated ?? row.Timestamp ?? row.createdAt ?? ""),
    sizeBytes: compressedSizeBytes ?? bytes(row.SizeBytes ?? row.FileSize ?? row.Size ?? row.sizeBytes) ?? totalSizeBytes ?? 0,
    ...(compressedSizeBytes !== undefined ? { compressedSizeBytes } : {}),
    ...(totalSizeBytes !== undefined ? { totalSizeBytes } : {}),
    ...(typeof row.StoredLocally === "boolean" ? { storedLocally: row.StoredLocally } : {}),
    sticky: (row.Sticky ?? row.sticky) === true,
    remote: (row.StoredRemotely ?? row.Remote ?? row.remote) === true,
  };
}

function toMetricInfo(raw: unknown, defaultUnits = ""): AmpMetricInfo | undefined {
  if (!raw || typeof raw !== "object") {
    return undefined;
  }
  const obj = raw as Record<string, unknown>;
  const rawValue = Number(obj.RawValue ?? obj.rawValue ?? obj.Value ?? obj.value ?? 0);
  const maxValue = Number(obj.MaxValue ?? obj.maxValue ?? obj.Max ?? obj.max ?? 0);
  const explicitPercent = obj.Percent ?? obj.percent;
  const percent =
    explicitPercent !== undefined
      ? Number(explicitPercent)
      : maxValue > 0
        ? Math.round((rawValue / maxValue) * 10000) / 100
        : 0;
  const units = String(obj.Units ?? obj.units ?? defaultUnits);

  return {
    rawValue: Number.isFinite(rawValue) ? rawValue : 0,
    maxValue: Number.isFinite(maxValue) ? maxValue : 0,
    percent: Number.isFinite(percent) ? percent : 0,
    units,
  };
}

/**
 * Normalizes AMP's Metrics dictionary into `AmpInstance["metrics"]`.
 */
export function normalizeMetrics(rawMetrics: unknown): AmpInstance["metrics"] | undefined {
  if (!rawMetrics || typeof rawMetrics !== "object") {
    return undefined;
  }

  const m = rawMetrics as Record<string, unknown>;
  const cpuUsage = toMetricInfo(m["CPU Usage"] ?? m.cpuUsage ?? m.CPU, "%");
  const memoryUsage = toMetricInfo(m["Memory Usage"] ?? m.memoryUsage ?? m.Memory, "MB");
  const activeUsers = toMetricInfo(m["Active Users"] ?? m.activeUsers ?? m.Users ?? m.Players, "Players");
  const tpsOrFps = toMetricInfo(
    m["TPS"] ?? m["FPS"] ?? m["Server FPS"] ?? m.tpsOrFps ?? m.tps ?? m.fps,
    "TPS"
  );

  if (!cpuUsage && !memoryUsage && !activeUsers && !tpsOrFps) {
    return undefined;
  }

  return {
    ...(cpuUsage ? { cpuUsage } : {}),
    ...(memoryUsage ? { memoryUsage } : {}),
    ...(activeUsers ? { activeUsers } : {}),
    ...(tpsOrFps ? { tpsOrFps } : {}),
  };
}

export function normalizeAmpInstance(
  raw: Record<string, unknown>,
  targetDefaults?: { targetId?: string; ip?: string }
): AmpInstance {
  return normalizeInstanceObject(raw, targetDefaults);
}

function normalizeInstanceObject(
  raw: Record<string, unknown>,
  targetDefaults?: { targetId?: string; ip?: string }
): AmpInstance {
  const instanceId = String(raw.InstanceID ?? raw.InstanceId ?? raw.instanceId ?? raw.Id ?? raw.id ?? "");
  const targetId = String(
    raw.TargetID ?? raw.TargetId ?? raw.targetId ?? targetDefaults?.targetId ?? "local"
  );
  const instanceName = String(
    raw.InstanceName ?? raw.instanceName ?? raw.Name ?? raw.name ?? instanceId
  );
  const friendlyName = String(
    raw.FriendlyName ?? raw.friendlyName ?? instanceName
  );
  const moduleName = String(raw.Module ?? raw.module ?? "GenericModule");

  const deploymentArgsStr =
    typeof raw.DeploymentArgs === "string" ? raw.DeploymentArgs : "";
  const deployDisplayMatch = deploymentArgsStr.match(
    /GenericModule\.(?:Meta|App)\.DisplayName=([^;\}]+)/i
  );

  const rawModDisplay = raw.ModuleDisplayName ?? raw.moduleDisplayName;
  const moduleDisplayName =
    rawModDisplay !== undefined && rawModDisplay !== null
      ? String(rawModDisplay)
      : deployDisplayMatch?.[1]?.trim();

  const rawAppName = raw.ApplicationName ?? raw.applicationName;
  const applicationName =
    rawAppName !== undefined && rawAppName !== null
      ? String(rawAppName)
      : moduleDisplayName;

  const rawRunning =
    typeof raw.Running === "boolean"
      ? raw.Running
      : typeof raw.running === "boolean"
        ? raw.running
        : undefined;

  const appState = normalizeAppState(
    raw.AppState ?? raw.appState ?? raw.State ?? raw.state,
    rawRunning
  );
  // `Running` on an instance row describes the AMP instance process, not the application, so it is
  // only a fallback for a missing state (see normalizeAppState); the application state decides.
  const running = isRunningAppState(appState);

  const endpoints = Array.isArray(raw.ApplicationEndpoints)
    ? (raw.ApplicationEndpoints as Array<Record<string, unknown>>)
    : [];
  const firstEndpointPort = endpoints[0]?.Port ?? endpoints[0]?.port;

  const ip = String(
    raw.IP ?? raw.ip ?? targetDefaults?.ip ?? "127.0.0.1"
  );
  const port = Number(raw.Port ?? raw.port ?? firstEndpointPort ?? 0);

  const sftpFromDeploy = deploymentArgsStr.match(
    /FileManagerPlugin\.SFTP\.SFTPPortNumber=(\d+)/i
  );
  const rawSftpPort =
    raw.SFTPPort ??
    raw.sftpPort ??
    (sftpFromDeploy ? Number(sftpFromDeploy[1]) : undefined);
  const sftpPort =
    rawSftpPort !== undefined && rawSftpPort !== null && Number(rawSftpPort) > 0
      ? Number(rawSftpPort)
      : undefined;

  const rawVersion = raw.Version ?? raw.version ?? raw.AMPVersion;
  const version = rawVersion !== undefined && rawVersion !== null ? String(rawVersion) : undefined;

  const metrics = normalizeMetrics(raw.Metrics ?? raw.metrics);

  return {
    instanceId,
    targetId,
    instanceName,
    friendlyName,
    module: moduleName,
    ...(moduleDisplayName ? { moduleDisplayName } : {}),
    ...(applicationName ? { applicationName } : {}),
    appState,
    running,
    ip,
    port: Number.isFinite(port) ? port : 0,
    ...(sftpPort !== undefined ? { sftpPort } : {}),
    ...(version !== undefined ? { version } : {}),
    ...(metrics ? { metrics } : {}),
  };
}

const GUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function isGuid(value: unknown): boolean {
  return typeof value === "string" && GUID_PATTERN.test(value.trim());
}

const SESSION_EXPIRED_PHRASES = ["unauthorized access", "session expired", "invalid session", "not logged in"];

/**
 * True for an AMP error envelope (`{ Title, Message, ... }`) that names an
 * unauthorized or expired session. A result object (boolean `Status`, a `Result`/`result` payload or an
 * explicit success flag) is never an expiry, whatever text it carries: replaying it would repeat a mutation.
 */
function isSessionExpiredEnvelope(body: unknown): boolean {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return false;
  }
  const obj = body as Record<string, unknown>;
  if (
    typeof obj.Status === "boolean" ||
    "Result" in obj ||
    "result" in obj ||
    obj.Success === true ||
    obj.success === true
  ) {
    return false;
  }
  const title = String(obj.Title ?? obj.title ?? obj.Error ?? obj.error ?? "").toLowerCase();
  const message = String(obj.Message ?? obj.message ?? "").toLowerCase();

  return SESSION_EXPIRED_PHRASES.some((phrase) => title.includes(phrase) || message.includes(phrase));
}

/** Unwraps exactly one lower-case, single-key `{ result: X }` transport envelope. */
function unwrapResultEnvelope(payload: unknown): unknown {
  if (payload && typeof payload === "object" && !Array.isArray(payload)) {
    const obj = payload as Record<string, unknown>;
    if (Object.keys(obj).length === 1 && obj.result !== undefined && obj.result !== null) {
      return obj.result;
    }
  }
  return payload;
}

/** Returns the object when it is an unsuccessful ActionResult-style result. */
function asFailedResult(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  const obj = value as Record<string, unknown>;
  return obj.Status === false || obj.Success === false || obj.success === false ? obj : undefined;
}

function unwrapResult<T>(payload: unknown): T {
  if (payload && typeof payload === "object") {
    const obj = payload as Record<string, unknown>;
    if ("result" in obj && obj.result !== undefined && Object.keys(obj).length <= 2) {
      return obj.result as T;
    }
    if ("Result" in obj && obj.Result !== undefined && (Object.keys(obj).length <= 2 || "Status" in obj)) {
      return obj.Result as T;
    }
  }
  return payload as T;
}

/**
 * CubeCoders AMP REST API Client for AMP Manager v4.0.
 * Supports ADSModule fleet management, instance routing, Core lifecycle & console,
 * LocalFileBackupPlugin, and FileManagerPlugin operations.
 */
export class AmpClient {
  private nativeApi?: AmpApi;
  private readonly baseUrl: string;
  private readonly managedInstanceId?: string;
  private readonly username: string;
  private readonly password: string;
  readonly #serviceLoginToken?: string;
  #pendingServiceLogin?: Promise<string>;
  private sessionId?: string;
  private readonly sessionTransport: "bearer" | "legacy-body";
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;

  constructor(config: AmpClientConfig) {
    this.baseUrl = config.baseUrl.replace(/\/+$/, "");
    if (config.serviceLoginToken !== undefined) {
      if (typeof config.serviceLoginToken !== "string" || !GUID_PATTERN.test(config.serviceLoginToken)
          || typeof config.username !== "string" || !/^[^\s:\p{Cc}]+$/u.test(config.username)
          || config.password || config.sessionId || config.managedInstanceId !== undefined) {
        throw new Error("Use one AMP username and service token without a password or prior session");
      }
      const url = URL.canParse(config.baseUrl) ? new URL(config.baseUrl) : undefined;
      if (!url || url.username || url.password || /[\\?#\s\p{Cc}]/u.test(config.baseUrl)
          || (url.protocol !== "https:" && !(url.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)))
          || process.env.NODE_TLS_REJECT_UNAUTHORIZED === "0") {
        throw new Error("An AMP service login requires verified HTTPS or a loopback fixture");
      }
      this.#serviceLoginToken = config.serviceLoginToken;
    }
    if (config.managedInstanceId !== undefined) {
      if (typeof config.managedInstanceId !== "string" || !GUID_PATTERN.test(config.managedInstanceId)
          || config.username || config.password || config.sessionId) {
        throw new Error("A managed AMP client needs one instance GUID and a separate login");
      }
      this.managedInstanceId = config.managedInstanceId;
    }
    this.username = config.username ?? "";
    this.password = config.password ?? "";
    this.sessionId = config.sessionId;
    const transport = config.sessionTransport ?? process.env.AMP_SESSION_TRANSPORT ?? "bearer";
    if (transport !== "bearer" && transport !== "legacy-body") throw new Error("Invalid AMP session transport");
    this.sessionTransport = transport;
    this.timeoutMs = config.timeoutMs ?? 15_000;
    this.fetchImpl = boundedFetch(config.fetchImpl ?? globalThis.fetch, { timeoutMs: this.timeoutMs, maxBytes: 32 * 1024 * 1024 });
  }

  /**
   * Returns the currently cached AMP session ID, if authenticated.
   */
  public getSessionId(): string | undefined {
    return this.sessionId;
  }

  public getApiUrl(): string { return this.baseUrl; }

  /** Exact native names, for example client.api.Core.GetTasks({}, instanceId). */
  public get api(): AmpApi {
    return this.nativeApi ??= bindAmpApi((operation, params, instance) => this.executeOperation(operation, params, instance));
  }

  /** Bind a known contract explicitly without changing the default API or logging in. */
  public apiFor<C extends AmpContractProfile>(contract: C): AmpApi<C> {
    if (!AMP_CONTRACT_PROFILES.includes(contract)) throw new Error("Unknown AMP contract profile");
    return bindAmpApi<C>((operation, params, instance) => this.executeOperation(operation, params, instance, contract));
  }

  /** Explicit anonymous metadata query. The returned catalog can be much smaller than the signed-in catalog. */
  public async readPublic<K extends "Core/GetAPISpec" | "Core/GetModuleInfo">(operation: K): Promise<AmpResult<K>> {
    if (operation !== "Core/GetAPISpec" && operation !== "Core/GetModuleInfo") {
      throw new Error("Only public controller metadata can be read anonymously");
    }
    return this.executeApiRequest(operation, {}, undefined, false, { info: ampOperationInfo(operation), prelogin: true });
  }

  /** Dynamic equivalent of api.Module.Method. Only known operations and declared parameters are accepted. */
  public async executeOperation(operation: string, params: unknown = {}, instanceId?: string,
      contract: AmpContractProfile = "bundled"): Promise<unknown> {
    const { info, parameters } = prepareAmpOperation(operation, params, instanceId, contract);
    const prelogin = isPreloginOperation(info.operation);
    if (!prelogin && !this.sessionId) {
      if (operation === "Core/Logout") throw new AmpApiError("No AMP session to log out", operation);
      if (!this.username && !this.password) throw new AmpApiError("No AMP credentials or session configured", operation);
      await this.login();
    }
    // A native operation can change controller state. Never replay it on an ambiguous response.
    const requestSession = this.sessionId;
    // AMP 2.8.0.8 rejects both empty strings and JSON null on manual creation.
    // Resolve the explicit null pair only at dispatch, never in a preview or ledger.
    const wire = operation === "ADSModule/CreateInstance" && parameters.AdminUsername === null
      ? { ...parameters, AdminUsername: "amp" + randomBytes(6).toString("hex"), AdminPassword: randomBytes(24).toString("base64url") + "!aA1" }
      : parameters;
    const result = await this.executeApiRequest<unknown>(operation, wire, instanceId, false, { info, prelogin });
    // The native decoder has validated the ActionResult. A success message
    // can echo input, so return just the status for generated credentials.
    if (wire !== parameters) return { Status: (result as AmpResult<"ADSModule/CreateInstance">).Status };
    if (operation === "Core/Login" || operation === "Core/OIDCLogin") {
      const data = result as Record<string, unknown>;
      const session = data.sessionID ?? data.sessionId ?? data.SessionID;
      if (typeof session === "string" && session) this.sessionId = session;
    }
    if (operation === "Core/Logout" && this.sessionId === requestSession) this.sessionId = undefined;
    return result;
  }

  private async loginWithServiceToken(token: string): Promise<string> {
    try {
      await this.api.Core.Login({ username: this.username, password: "", token, rememberMe: false });
      if (!this.sessionId) throw new Error("No AMP session");
      return this.sessionId;
    } catch (error) {
      // The provider can echo its inputs in the response or the reason.
      throw new AmpApiError("AMP service login failed", "Core/Login", error instanceof AmpApiError ? error.statusCode : undefined);
    }
  }

  /** Authenticates against `/API/Core/Login` and caches the returned session. */
  public async login(): Promise<string> {
    if (this.managedInstanceId) throw new AmpApiError("A managed AMP client requires its own login", "Core/Login");
    if (this.#serviceLoginToken) {
      // Several independent tools can make their first request concurrently.
      this.#pendingServiceLogin ??= this.loginWithServiceToken(this.#serviceLoginToken)
        .finally(() => { this.#pendingServiceLogin = undefined; });
      return this.#pendingServiceLogin;
    }
    const url = `${this.baseUrl}/API/Core/Login`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error("HTTP request deadline exceeded")), this.timeoutMs);

    try {
      const response = await this.fetchImpl(url, {
        method: "POST",
        redirect: "error",
        headers: {
          Accept: "application/json",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          username: this.username,
          password: this.password,
          token: "",
          rememberMe: true,
        }),
        signal: controller.signal,
      });

      if (!response.ok) {
        throw new AmpApiError(
          `AMP login HTTP error (${response.status})`,
          "Core/Login",
          response.status
        );
      }

      const rawText = await response.text();
      let parsed: unknown;
      try {
        parsed = JSON.parse(rawText);
      } catch {
        throw new AmpApiError("Invalid JSON response on Core/Login", "Core/Login", response.status);
      }
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new AmpApiError("AMP login failed", "Core/Login", response.status);
      }
      const data = parsed as Record<string, unknown>;
      const nested =
        data.result && typeof data.result === "object"
          ? (data.result as Record<string, unknown>)
          : undefined;

      const sessionId = String(
        data.sessionID ??
          data.sessionId ??
          data.SessionID ??
          nested?.sessionID ??
          nested?.sessionId ??
          ""
      );
      const success = data.success ?? nested?.success ?? Boolean(sessionId);

      if (!success || !sessionId) {
        throw new AmpApiError(
          "AMP login failed",
          "Core/Login",
          response.status
        );
      }

      this.sessionId = sessionId;
      return sessionId;
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Calls an AMP API endpoint.
   * Automatically routes to `/API/${endpoint}` or `/API/ADSModule/Servers/${instanceId}/API/${endpoint}`,
   * sends the current session, and retries only in the traditional password flow.
   */
  public async callApi<T = unknown>(
    endpoint: string,
    params: Record<string, unknown> = {},
    instanceId?: string
  ): Promise<T> {
    if (Object.keys(params).some(name => name.toLowerCase() === "sessionid")) {
      throw new AmpApiError("The AMP client manages the session field", endpoint);
    }
    if (!this.sessionId) {
      await this.login();
    }

    return this.executeApiRequest<T>(endpoint, params, instanceId, !this.#serviceLoginToken);
  }

  private async executeApiRequest<T>(
    endpoint: string,
    params: Record<string, unknown>,
    instanceId: string | undefined,
    allowRetry: boolean,
    native?: { info: AmpOperationInfo; prelogin: boolean }
  ): Promise<T> {
    const cleanEndpoint = endpoint.replace(/^\/?(?:API\/)?/i, "");
    if (this.managedInstanceId) {
      if ((instanceId !== undefined && instanceId.toLowerCase() !== this.managedInstanceId.toLowerCase())
          || !/^[a-zA-Z0-9_]+\/[a-zA-Z0-9_]+$/.test(cleanEndpoint) || /^ADSModule\//i.test(cleanEndpoint)) {
        throw new AmpApiError("Operation does not belong to this AMP manager", cleanEndpoint);
      }
      instanceId = this.managedInstanceId;
      allowRetry = false;
    }
    const creating = cleanEndpoint === "ADSModule/CreateInstance" || cleanEndpoint === "ADSModule/CreateInstanceFromSpec";
    const path = instanceId
      ? `/API/ADSModule/Servers/${encodeURIComponent(instanceId)}/API/${cleanEndpoint}`
      : `/API/${cleanEndpoint}`;
    const url = `${this.baseUrl}${path}`;
    const requestSession = this.sessionId;
    const headers: Record<string, string> = { Accept: "application/json", "Content-Type": "application/json" };
    let bodyParameters = params;
    if (!native?.prelogin && requestSession) {
      // Choose one wire format in advance. A refused operation must never be
      // replayed solely to try a different session format.
      if (this.sessionTransport === "legacy-body") bodyParameters = { ...params, SESSIONID: requestSession };
      else {
        if (!/^[\x21-\x7e]+$/.test(requestSession)) throw new AmpApiError("Invalid AMP session format", cleanEndpoint);
        headers.Authorization = "Bearer " + requestSession;
      }
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error("HTTP request deadline exceeded")), this.timeoutMs);

    try {
      const response = await this.fetchImpl(url, {
        method: "POST",
        redirect: "error",
        headers,
        body: JSON.stringify(bodyParameters),
        signal: controller.signal,
      });

      let body: unknown = undefined;
      const text = await response.text();
      if (text && text.trim().length > 0) {
        try {
          body = JSON.parse(text);
        } catch {
          // A non-JSON error page still carries a meaningful HTTP status; only a 2xx must be JSON.
          if (response.ok) throw new AmpApiError(`Invalid JSON response on ${cleanEndpoint}`, cleanEndpoint, response.status);
        }
      }
      // For native dictionaries a key named "result" can be legitimate data.
      if (!native || !/^I?Dictionary</.test(native.info.returns)) body = unwrapResultEnvelope(body);

      // Expiry invalidates the session for the next request. Never repeat the native command
      // or clear a more recent login. A plain 403 can mean a missing role permission.
      const expired = response.status === 401 || isSessionExpiredEnvelope(body);
      if ((native || this.managedInstanceId || this.#serviceLoginToken) && !native?.prelogin && requestSession === this.sessionId && expired) {
        this.sessionId = undefined;
      }

      if (creating && (!response.ok || expired)) {
        const status = expired ? 401 : response.status;
        throw new AmpApiError("AMP creation request refused on " + cleanEndpoint, cleanEndpoint, status,
          { creationFailure: creationFailure(status, body, "http-" + status) });
      }
      if (allowRetry && (expired || response.status === 403)) {
        if (!this.username && !this.password) {
          // Session-only client: never post an empty-credential login.
          throw new AmpApiError(
            `AMP session expired or unauthorized on ${cleanEndpoint}; no credentials are configured to re-authenticate`,
            cleanEndpoint,
            401
          );
        }
        this.sessionId = undefined;
        await this.login();
        return this.executeApiRequest<T>(endpoint, params, instanceId, false);
      }

      if (!response.ok) {
        throw new AmpApiError(
          `AMP API error (${response.status}) on ${cleanEndpoint}`,
          cleanEndpoint,
          response.status
        );
      }

      if (expired) {
        throw new AmpApiError(
          `AMP session unauthorized on ${cleanEndpoint}`,
          cleanEndpoint,
          401
        );
      }

      if (body && typeof body === "object") {
        const outer = body as Record<string, unknown>;
        // `Result` is only a wrapper when the outer object has no status of its own (ActionResult<T> keeps its payload there).
        const result = asFailedResult(outer) ?? (typeof outer.Status !== "boolean" ? asFailedResult(outer.Result) : undefined);
        if (result) {
          if (creating) throw new AmpApiError("AMP operation failed on " + cleanEndpoint, cleanEndpoint, response.status,
            { creationFailure: creationFailure(response.status, body, "creation-declined") });
          const details = cleanEndpoint === "Core/Login"
            ? { loginFailure: classifyLoginFailure(response.status, result.Reason ?? result.Message ?? result.resultReason) }
            : undefined;
          throw new AmpApiError(`AMP operation failed on ${cleanEndpoint}`, cleanEndpoint, response.status, details);
        }
      }
      try {
        if (native) return decodeAmpOperation(native.info, body) as T;
        validateAmpResponse(cleanEndpoint, body);
      } catch (error) {
        throw new AmpApiError(error instanceof Error ? error.message : String(error), cleanEndpoint, response.status,
          creating ? { creationFailure: creationFailure(response.status, body, "creation-response-unconfirmed") } : undefined);
      }
      return body as T;
    } finally {
      clearTimeout(timer);
    }
  }

  // ============================================================================
  // ADSModule — Fleet & Instance Management
  // ============================================================================

  /** Raw `ADSModule/GetInstances` rows: ADS targets (with nested instances) or flat instance records. */
  private async fetchRawInstanceList(): Promise<unknown[]> {
    const rawResponse = await this.callApi<unknown>("ADSModule/GetInstances");
    // callApi has verified an array of target or flat instance rows.
    return ampResponsePayload<unknown[]>(rawResponse);
  }

  /**
   * Resolves the `TargetADSInstance` GUID for `createInstance`. An explicit GUID is used as given;
   * nothing, `""` or `"Local"` resolves only when `ADSModule/GetInstances` lists exactly one target.
   */
  private async resolveTargetAdsInstance(requested: string | undefined): Promise<string> {
    const endpoint = "ADSModule/CreateInstance";
    const wanted = (requested ?? "").trim();
    if (isGuid(wanted)) {
      return wanted;
    }
    if (wanted && wanted.toLowerCase() !== "local") {
      throw new AmpApiError(
        `targetAdsInstance '${wanted}' is not a GUID; pass the target ADS instance GUID (the target's InstanceID from ADSModule/GetInstances)`,
        endpoint,
        undefined,
        undefined,
        true
      );
    }

    const idKeys = ["InstanceID", "InstanceId", "instanceId", "TargetID", "TargetId", "targetId", "Id", "id"];
    const targetKeys = ["TargetID", "TargetId", "targetId"];
    const firstGuid = (record: Record<string, unknown>, keys: string[]): string | undefined => {
      const value = keys.map((key) => record[key]).find(isGuid);
      return typeof value === "string" ? value.trim() : undefined;
    };

    const targets = new Map<string, string>();
    let unidentified = 0;
    for (const item of await this.fetchRawInstanceList()) {
      if (!item || typeof item !== "object") {
        continue;
      }
      const record = item as Record<string, unknown>;
      const nested =
        (Array.isArray(record.AvailableInstances) ? record.AvailableInstances : undefined) ??
        (Array.isArray(record.Instances) ? record.Instances : undefined);
      // A target row carries its own GUID; otherwise fall back to the TargetID its instances report.
      const guid = nested
        ? firstGuid(record, idKeys) ??
          nested
            .filter((inst): inst is Record<string, unknown> => Boolean(inst && typeof inst === "object"))
            .map((inst) => firstGuid(inst, targetKeys))
            .find((value) => value !== undefined)
        : firstGuid(record, targetKeys);
      if (guid) {
        targets.set(guid.toLowerCase(), guid);
      } else if (nested) {
        unidentified += 1;
      }
    }

    if (targets.size === 1 && unidentified === 0) {
      return [...targets.values()][0];
    }
    const found = targets.size + unidentified;
    throw new AmpApiError(
      found === 0
        ? "Could not resolve the target ADS instance: ADSModule/GetInstances listed no target with a GUID. Pass targetAdsInstance as the target ADS instance GUID."
        : found === 1
          ? "Could not resolve the target ADS instance: the only target listed by ADSModule/GetInstances has no GUID. Pass targetAdsInstance as the target ADS instance GUID."
          : `Could not resolve the target ADS instance: ADSModule/GetInstances listed ${found} targets. Pass targetAdsInstance as the target ADS instance GUID (candidates: ${[...targets.values()].join(", ") || "none with a GUID"}).`,
      endpoint,
      undefined,
      { candidates: [...targets.values()] },
      true
    );
  }

  /**
   * Lists all AMP instances across all ADS targets and normalizes them into `AmpInstance[]`.
   */
  public async listInstances(): Promise<AmpInstance[]> {
    const list = await this.fetchRawInstanceList();

    const instances: AmpInstance[] = [];

    for (const item of list) {
      if (!item || typeof item !== "object") {
        continue;
      }
      const record = item as Record<string, unknown>;
      const nestedInstances =
        (Array.isArray(record.AvailableInstances) ? record.AvailableInstances : undefined) ??
        (Array.isArray(record.Instances) ? record.Instances : undefined);

      if (nestedInstances) {
        const targetId = String(
          record.InstanceID ?? record.InstanceId ?? record.instanceId ?? record.TargetID ?? record.TargetId ??
            record.targetId ?? record.Id ?? record.id ?? "local"
        );
        const targetIp =
          record.IP !== undefined || record.ip !== undefined
            ? String(record.IP ?? record.ip)
            : undefined;

        for (const rawInst of nestedInstances) {
          if (rawInst && typeof rawInst === "object") {
            instances.push(
              normalizeInstanceObject(rawInst as Record<string, unknown>, {
                targetId,
                ip: targetIp,
              })
            );
          }
        }
      } else {
        instances.push(normalizeInstanceObject(record));
      }
    }

    return instances;
  }

  /**
   * Returns a single normalized `AmpInstance` by its ID, or `null` if not found.
   */
  public async getInstance(instanceId: string): Promise<AmpInstance | null> {
    const instances = await this.listInstances();
    return (
      instances.find(
        (inst) => inst.instanceId === instanceId || inst.instanceName === instanceId
      ) ?? null
    );
  }

  /**
   * Creates a new AMP instance via `ADSModule/CreateInstance`.
   * Sends only the parameters that endpoint declares; see `CreateInstanceOptions` for target resolution,
   * `newInstanceId` and `autoConfigure`. Resolves to the identifiers that were sent plus AMP's `ActionResult`.
   */
  public async createInstance(
    options: CreateInstanceOptions
  ): Promise<CreateInstanceResult> {
    const requestedId = options.newInstanceId?.trim();
    if (requestedId && !isGuid(requestedId)) {
      throw new AmpApiError(`newInstanceId '${requestedId}' is not a GUID`, "ADSModule/CreateInstance", undefined, undefined, true);
    }
    const instanceId = requestedId || randomUUID();
    const targetAdsInstance = await this.resolveTargetAdsInstance(options.targetAdsInstance);
    const autoConfigure = options.autoConfigure ?? false;

    const res = await this.executeOperation("ADSModule/CreateInstance", {
      TargetADSInstance: targetAdsInstance,
      NewInstanceId: instanceId,
      Module: options.module,
      InstanceName: options.instanceName,
      FriendlyName: options.friendlyName,
      IPBinding: options.ipBinding ?? "0.0.0.0",
      PortNumber: options.portNumber,
      AdminUsername: options.adminUsername ?? null,
      AdminPassword: options.adminPassword ?? null,
      ProvisionSettings: options.provisionSettings ?? {},
      AutoConfigure: autoConfigure,
      StartOnBoot: options.startOnBoot ?? false,
    });
    return { instanceId, targetAdsInstance, autoConfigure, result: res };
  }

  /**
   * Deletes an existing AMP instance via `ADSModule/DeleteInstance`.
   */
  public async deleteInstance(instanceName: string): Promise<Record<string, unknown>> {
    const res = await this.callApi<Record<string, unknown>>("ADSModule/DeleteInstance", {
      InstanceName: instanceName,
    });
    return unwrapResult<Record<string, unknown>>(res);
  }

  /**
   * Starts an AMP instance by routing `Core/Start` to the target instance.
   */
  public async startInstance(instanceId?: string): Promise<Record<string, unknown>> {
    const res = await this.callApi<Record<string, unknown>>("Core/Start", {}, instanceId);
    return unwrapResult<Record<string, unknown>>(res);
  }

  /**
   * Stops an AMP instance by routing `Core/Stop` to the target instance.
   */
  public async stopInstance(instanceId?: string): Promise<Record<string, unknown>> {
    const res = await this.callApi<Record<string, unknown>>("Core/Stop", {}, instanceId);
    return unwrapResult<Record<string, unknown>>(res);
  }

  /**
   * Restarts an AMP instance by routing `Core/Restart` to the target instance.
   */
  public async restartInstance(instanceId?: string): Promise<Record<string, unknown>> {
    const res = await this.callApi<Record<string, unknown>>("Core/Restart", {}, instanceId);
    return unwrapResult<Record<string, unknown>>(res);
  }

  /**
   * Force-kills an AMP instance by routing `Core/Kill` to the target instance.
   */
  public async killInstance(instanceId?: string): Promise<Record<string, unknown>> {
    const res = await this.callApi<Record<string, unknown>>("Core/Kill", {}, instanceId);
    return unwrapResult<Record<string, unknown>>(res);
  }

  // ============================================================================
  // Instance Core Operations
  // ============================================================================

  /**
   * Queries `Core/GetStatus` and normalizes `State` and `Metrics`.
   */
  public async getStatus(instanceId?: string): Promise<AmpStatusResult> {
    const rawResponse = await this.callApi<Record<string, unknown>>(
      "Core/GetStatus",
      {},
      instanceId
    );
    const raw = ampResponsePayload<Record<string, unknown>>(rawResponse);

    const rawRunning =
      typeof raw.Running === "boolean"
        ? raw.Running
        : typeof raw.running === "boolean"
          ? raw.running
          : undefined;
    const appState = normalizeAppState(
      raw.State ?? raw.state ?? raw.AppState ?? raw.appState,
      rawRunning
    );
    const running = isRunningAppState(appState);
    const metrics = normalizeMetrics(raw.Metrics ?? raw.metrics);
    const uptime =
      raw.Uptime !== undefined || raw.uptime !== undefined
        ? String(raw.Uptime ?? raw.uptime)
        : undefined;

    return {
      appState,
      running,
      ...(uptime !== undefined ? { uptime } : {}),
      ...(metrics ? { metrics } : {}),
      raw,
    };
  }

  /**
   * Triggers an application update on the target instance via `Core/UpdateApplication`.
   */
  public async updateApplication(instanceId?: string): Promise<Record<string, unknown>> {
    const res = await this.callApi<Record<string, unknown>>(
      "Core/UpdateApplication",
      {},
      instanceId
    );
    return unwrapResult<Record<string, unknown>>(res);
  }

  /**
   * Retrieves recent console log entries via `Core/GetUpdates`.
   */
  public async getConsoleUpdates(instanceId?: string): Promise<AmpConsoleUpdate> {
    const rawResponse = await this.callApi<Record<string, unknown>>(
      "Core/GetUpdates",
      {},
      instanceId
    );
    const raw = unwrapResult<Record<string, unknown>>(rawResponse) ?? {};
    const rawEntries = Array.isArray(raw.ConsoleEntries)
      ? raw.ConsoleEntries
      : Array.isArray(raw.entries)
        ? raw.entries
        : [];

    const entries: AmpConsoleEntry[] = rawEntries
      .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === "object"))
      .map((item) => ({
        timestamp: String(item.Timestamp ?? item.timestamp ?? ""),
        source: String(item.Source ?? item.source ?? "Server"),
        type: String(item.Type ?? item.type ?? "Info"),
        contents: String(item.Contents ?? item.contents ?? ""),
      }));

    const lastTimestamp = entries.length > 0 ? entries[entries.length - 1].timestamp : undefined;

    return {
      entries,
      ...(lastTimestamp ? { lastTimestamp } : {}),
    };
  }

  /**
   * Sends a console command/message to the running application via `Core/SendConsoleMessage`.
   */
  public async sendConsoleMessage(
    message: string,
    instanceId?: string
  ): Promise<Record<string, unknown>> {
    const res = await this.callApi<Record<string, unknown>>(
      "Core/SendConsoleMessage",
      { message },
      instanceId
    );
    return unwrapResult<Record<string, unknown>>(res);
  }

  /**
   * Retrieves configuration node values via `Core/GetConfigs`.
   */
  public async getConfigs(
    nodes: string[],
    instanceId?: string
  ): Promise<Record<string, unknown>[]> {
    const rawResponse = await this.callApi<unknown>(
      "Core/GetConfigs",
      { nodes },
      instanceId
    );
    const unwrapped = unwrapResult<unknown>(rawResponse);
    return Array.isArray(unwrapped) ? (unwrapped as Record<string, unknown>[]) : [];
  }

  /**
   * Sets multiple configuration node values via `Core/SetConfigs`.
   */
  public async setConfigs(
    values: Record<string, unknown>,
    instanceId?: string
  ): Promise<Record<string, unknown>> {
    const res = await this.callApi<Record<string, unknown>>(
      "Core/SetConfigs",
      { data: values },
      instanceId
    );
    return unwrapResult<Record<string, unknown>>(res);
  }

  /**
   * Lists scheduled triggers via `Core/GetScheduleData`.
   */
  public async getSchedules(instanceId?: string): Promise<AmpScheduleTrigger[]> {
    const rawResponse = await this.callApi<unknown>(
      "Core/GetScheduleData",
      {},
      instanceId
    );
    const unwrapped = unwrapResult<unknown>(rawResponse);

    return normalizeAmpSchedules(unwrapped);
  }

  /**
   * Enables or disables a schedule trigger via `Core/SetTriggerEnabled`.
   */
  public async setTriggerEnabled(
    triggerId: string,
    enabled: boolean,
    instanceId?: string
  ): Promise<Record<string, unknown>> {
    const res = await this.callApi<Record<string, unknown>>(
      "Core/SetTriggerEnabled",
      { Id: triggerId, Enabled: enabled },
      instanceId
    );
    return unwrapResult<Record<string, unknown>>(res);
  }

  // ============================================================================
  // LocalFileBackupPlugin Operations
  // ============================================================================

  /**
   * Lists existing backups via `LocalFileBackupPlugin/GetBackups`.
   */
  public async listBackups(instanceId?: string): Promise<AmpBackupItem[]> {
    const rawResponse = await this.callApi<unknown>(
      "LocalFileBackupPlugin/GetBackups",
      {},
      instanceId
    );
    const unwrapped = unwrapResult<unknown>(rawResponse);
    if (!Array.isArray(unwrapped)) throw new AmpApiError("Invalid backup listing response", "LocalFileBackupPlugin/GetBackups");
    const list = unwrapped;

    return list
      .filter((b): b is Record<string, unknown> => Boolean(b && typeof b === "object"))
      .map(normalizeAmpBackup);
  }

  /**
   * Initiates a new backup via `LocalFileBackupPlugin/TakeBackup`.
   */
  public async takeBackup(opts: TakeBackupOptions): Promise<Record<string, unknown>> {
    const res = await this.callApi<Record<string, unknown>>(
      "LocalFileBackupPlugin/TakeBackup",
      {
        Title: opts.title,
        Description: opts.description,
        Sticky: opts.sticky ?? false,
        ...(opts.local !== undefined ? { Local: opts.local } : {}),
        ...(opts.s3 !== undefined ? { S3: opts.s3 } : {}),
        ...(opts.dirtyOnly !== undefined ? { DirtyOnly: opts.dirtyOnly } : {}),
        ...(opts.backupWhileRunning !== undefined ? { BackupWhileRunning: opts.backupWhileRunning } : {}),
      },
      opts.instanceId
    );
    return unwrapResult<Record<string, unknown>>(res);
  }

  /**
   * Restores a backup by ID via `LocalFileBackupPlugin/RestoreBackup`.
   */
  public async restoreBackup(
    backupId: string,
    instanceId?: string
  ): Promise<Record<string, unknown>> {
    const res = await this.callApi<Record<string, unknown>>(
      "LocalFileBackupPlugin/RestoreBackup",
      { BackupId: backupId },
      instanceId
    );
    return unwrapResult<Record<string, unknown>>(res);
  }

  /**
   * Deletes a backup by ID via `LocalFileBackupPlugin/DeleteBackup`.
   */
  public async deleteBackup(
    backupId: string,
    instanceId?: string
  ): Promise<Record<string, unknown>> {
    const res = await this.callApi<Record<string, unknown>>(
      "LocalFileBackupPlugin/DeleteBackup",
      { BackupId: backupId },
      instanceId
    );
    return unwrapResult<Record<string, unknown>>(res);
  }

  // ============================================================================
  // FileManagerPlugin Operations
  // ============================================================================

  /**
   * Lists directory contents on the remote AMP instance via `FileManagerPlugin/GetDirectoryListing`.
   */
  public async listDirectory(dir: string, instanceId?: string): Promise<AmpFileEntry[]> {
    const rawResponse = await this.callApi<unknown>(
      "FileManagerPlugin/GetDirectoryListing",
      { Dir: dir },
      instanceId
    );
    const entries = ampResponsePayload<Record<string, unknown>[]>(rawResponse);
    const cleanDir = dir.replace(/\/+$/, "");
    return entries.map(entry => {
      const filename = String(entry.Filename ?? entry.filename ?? entry.Name);
      const defaultVirtualPath = cleanDir ? `${cleanDir}/${filename}` : filename;
      return {
        Filename: filename,
        ...(isAmpFileLink(entry) ? { IsSymlink: true } : {}),
        IsDirectory: Boolean(entry.IsDirectory ?? entry.isDirectory),
        SizeBytes: Number(entry.SizeBytes ?? entry.sizeBytes ?? entry.Size ?? 0),
        Modified: String(entry.Modified ?? entry.modified ?? ""),
        VirtualPath: String(entry.VirtualPath ?? entry.virtualPath ?? defaultVirtualPath),
      };
    });
  }

  /**
   * Reads a file chunk (base64-encoded) via `FileManagerPlugin/ReadFileChunk`.
   */
  public async readFileChunk(
    filePath: string,
    offset = 0,
    length = 262_144,
    instanceId?: string
  ): Promise<AmpFileChunkResult> {
    const rawResponse = await this.callApi<Record<string, unknown>>(
      "FileManagerPlugin/ReadFileChunk",
      {
        Filename: filePath,
        Offset: offset,
        ChunkSize: length,
      },
      instanceId
    );
    const raw = ampResponsePayload<Record<string, unknown>>(rawResponse);
    const base64Data = typeof raw === "string" ? raw : String(raw.Base64Data ?? raw.Data ?? raw.base64Data);
    const bytesRead = Number(
      raw.BytesRead ?? raw.bytesRead ?? Buffer.from(base64Data, "base64").byteLength
    );
    const totalBytes =
      raw.TotalBytes !== undefined || raw.totalBytes !== undefined
        ? Number(raw.TotalBytes ?? raw.totalBytes)
        : undefined;

    return {
      base64Data,
      bytesRead,
      ...(totalBytes !== undefined ? { totalBytes } : {}),
      raw,
    };
  }

  /**
   * Writes a base64-encoded chunk to a remote file via `FileManagerPlugin/WriteFileChunk`.
   */
  public async writeFileChunk(
    filePath: string,
    base64Data: string,
    offset = 0,
    instanceId?: string,
    finalChunk = true
  ): Promise<Record<string, unknown>> {
    const res = await this.callApi<Record<string, unknown>>(
      "FileManagerPlugin/WriteFileChunk",
      {
        Filename: filePath,
        Data: base64Data,
        Offset: offset,
        FinalChunk: finalChunk,
      },
      instanceId
    );
    return unwrapResult<Record<string, unknown>>(res);
  }

  /**
   * Moves a remote file or directory to trash via `FileManagerPlugin/TrashFile`.
   */
  public async deleteRemotePath(
    filePath: string,
    instanceId?: string
  ): Promise<Record<string, unknown>> {
    const res = await this.callApi<Record<string, unknown>>(
      "FileManagerPlugin/TrashFile",
      {
        Filename: filePath,
      },
      instanceId
    );
    return unwrapResult<Record<string, unknown>>(res);
  }

  /** Renames a file in place via `FileManagerPlugin/RenameFile`; the new name is a sibling basename, not a path. */
  public async renameFile(filePath: string, newFilename: string, instanceId?: string): Promise<unknown> {
    if (!newFilename || /[\\/]/.test(newFilename) || [".", ".."].includes(newFilename)) throw new Error("New file name must be a sibling basename");
    return this.callApi("FileManagerPlugin/RenameFile", { Filename: filePath, NewFilename: newFilename }, instanceId);
  }

  public async createDirectory(newPath: string, instanceId?: string): Promise<unknown> {
    return this.callApi("FileManagerPlugin/CreateDirectory", { NewPath: newPath }, instanceId);
  }

  /** Moves only the named directory to AMP trash; never empties unrelated trash bins. */
  public async trashDirectory(directoryName: string, instanceId?: string): Promise<unknown> {
    return this.callApi("FileManagerPlugin/TrashDirectory", { DirectoryName: directoryName }, instanceId);
  }

  /** AMP accepts a sibling name, not a destination path. */
  public async renameDirectory(oldDirectory: string, newDirectoryName: string, instanceId?: string): Promise<unknown> {
    if (!newDirectoryName || /[\\/]/.test(newDirectoryName) || [".", ".."].includes(newDirectoryName)) throw new Error("New directory name must be a sibling basename");
    return this.callApi("FileManagerPlugin/RenameDirectory", { oldDirectory, NewDirectoryName: newDirectoryName }, instanceId);
  }

  /**
   * Extracts an archive on the remote instance via `FileManagerPlugin/ExtractArchive`.
   */
  public async extractArchive(
    archivePath: string,
    targetDir = "",
    instanceId?: string
  ): Promise<Record<string, unknown>> {
    const res = await this.callApi<Record<string, unknown>>(
      "FileManagerPlugin/ExtractArchive",
      {
        ArchivePath: archivePath,
        DestinationPath: targetDir,
      },
      instanceId
    );
    return unwrapResult<Record<string, unknown>>(res);
  }
}
