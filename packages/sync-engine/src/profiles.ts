import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createHash } from "node:crypto";
import type { ServerProfile } from "@amp-manager/types";
import { stripBom } from "./bounded-text.js";
import { controllerEndpoint } from "./profile-preflight.js";
import { acquireOperationLock, atomicWriteFile } from "./safety.js";

const digest = (content: string) => createHash("sha256").update(content).digest("hex");

function addProfile(profiles: Map<string, ServerProfile>, profile: ServerProfile): void {
  const name = profile.profileName;
  if (typeof name !== "string" || !name.trim()) throw new Error("ServerProfile.profileName is required");
  if (profiles.has(name)) throw new Error(`Duplicate server profile "${name}"`);
  profiles.set(name, profile);
}

function chooseActive(profiles: Map<string, ServerProfile>, requested?: string): string | undefined {
  if (requested && profiles.has(requested)) return requested;
  return [...profiles.values()].find(profile => profile.enabled)?.profileName ?? profiles.keys().next().value;
}

export interface ProfileStoreDocument {
  version: string;
  activeProfile?: string;
  profiles: Record<string, ServerProfile>;
}

export interface ProfileManagerOptions {
  /**
   * Path to the JSON file storing server profiles (or directory containing `server-profiles.json`).
   */
  configFilePath?: string;
  /**
   * Value to substitute for `$SCRIPTROOT` and `%SCRIPTROOT%`.
   * Defaults to `process.cwd()`.
   */
  scriptRoot?: string;
  /**
   * Environment map used for `$env:VAR` and `%VAR%` expansion.
   * Defaults to `process.env`.
   */
  env?: Record<string, string | undefined>;
}

/**
 * Manages multi-server `ServerProfile` configurations stored in JSON with cross-platform environment variable expansion.
 */
export class ProfileManager {
  private readonly configFilePath: string;
  private readonly scriptRoot: string;
  private readonly env: Record<string, string | undefined>;
  private profilesMap: Map<string, ServerProfile> = new Map();
  private activeProfileName: string | undefined;
  private loaded = false;
  private storedDigest: string | undefined;

  constructor(options?: ProfileManagerOptions | string) {
    const resolved: ProfileManagerOptions =
      typeof options === "string" ? { configFilePath: options } : options ?? {};

    const workspaceConfigCandidate = path.join(
      resolved.scriptRoot ?? process.cwd(),
      "config",
      "server_profiles.json"
    );

    const rawPath =
      resolved.configFilePath ??
      process.env.AMP_PROFILES_PATH ??
      (fs.existsSync(workspaceConfigCandidate)
        ? workspaceConfigCandidate
        : path.join(os.homedir(), ".amp-manager", "server-profiles.json"));

    this.configFilePath = rawPath.toLowerCase().endsWith(".json")
      ? rawPath
      : path.join(rawPath, "server-profiles.json");

    this.scriptRoot = resolved.scriptRoot ?? process.cwd();
    this.env = resolved.env ?? process.env;

    if (fs.existsSync(this.configFilePath)) {
      this.loadProfiles();
    }
  }

  public getConfigFilePath(): string {
    return this.configFilePath;
  }

  /**
   * Normalizes either a v4 `ServerProfile` or a legacy v3 `server_profiles.json` object into a valid `ServerProfile`.
   */
  public normalizeRawProfile(key: string, rawProfile: Record<string, unknown>): ServerProfile {
    if (!rawProfile || typeof rawProfile !== "object" || Array.isArray(rawProfile)) throw new Error("Invalid server profile record");
    const cloned = structuredClone(rawProfile) as Record<string, unknown>;
    const profileName =
      typeof cloned.profileName === "string" && cloned.profileName.trim()
        ? cloned.profileName
        : key;

    const legacyServer =
      cloned.server && typeof cloned.server === "object"
        ? (cloned.server as Record<string, unknown>)
        : undefined;
    const legacyCreds =
      cloned.credentials && typeof cloned.credentials === "object"
        ? (cloned.credentials as Record<string, unknown>)
        : undefined;
    const legacyPaths =
      cloned.paths && typeof cloned.paths === "object"
        ? (cloned.paths as Record<string, unknown>)
        : {};
    const legacyClient =
      cloned.client && typeof cloned.client === "object"
        ? (cloned.client as Record<string, unknown>)
        : undefined;

    const existingAmp =
      cloned.amp && typeof cloned.amp === "object"
        ? (cloned.amp as ServerProfile["amp"])
        : legacyServer?.ampApiUrl || legacyServer?.ampInstanceId
        ? {
            apiUrl: String(legacyServer.ampApiUrl ?? "http://localhost:8080"),
            instanceId: String(legacyServer.ampInstanceId ?? legacyServer.instanceName ?? profileName),
            username:
              typeof legacyCreds?.ampUsername === "string"
                ? legacyCreds.ampUsername
                : typeof legacyCreds?.username === "string"
                ? legacyCreds.username
                : undefined,
          }
        : undefined;

    // Legacy v3 profiles spell the SFTP host `hostname`; carry it into the typed `host` field.
    const rawSftp =
      cloned.sftp && typeof cloned.sftp === "object"
        ? (cloned.sftp as Record<string, unknown>)
        : undefined;
    if (rawSftp && typeof rawSftp.hostname === "string") {
      if (typeof rawSftp.host !== "string" || !rawSftp.host) rawSftp.host = rawSftp.hostname;
      delete rawSftp.hostname;
    }

    const existingSftp =
      cloned.sftp && typeof cloned.sftp === "object"
        ? (cloned.sftp as ServerProfile["sftp"])
        : legacyServer?.host
        ? {
            host: String(legacyServer.host),
            port: Number(legacyServer.sftpPort ?? legacyServer.sshPort ?? 22),
            username: String(legacyCreds?.username ?? "admin"),
          }
        : undefined;

    let probeHost = existingSftp?.host ?? "localhost";
    let probePort = 25565;
    if (typeof legacyClient?.serverAddress === "string") {
      // Only split a bare host:port or a bracketed IPv6 address. An unbracketed
      // IPv6 address can end in digits that are part of the host.
      const address = legacyClient.serverAddress.trim();
      const parts = /^\[([^\]]+)\](?::(.*))?$|^([^:]*):([^:]*)$/.exec(address);
      const host = parts ? parts[1] ?? parts[3] : address;
      const port = parts?.[2] ?? parts?.[4];
      if (host) probeHost = host;
      if (port && /^\d+$/.test(port)) probePort = Number(port);
    }

    const existingProbe =
      cloned.healthProbe && typeof cloned.healthProbe === "object"
        ? (cloned.healthProbe as ServerProfile["healthProbe"])
        : legacyServer?.host || legacyClient?.serverAddress
        ? {
            host: probeHost,
            port: probePort,
            protocol: "mineflayer" as const,
          }
        : undefined;

    return {
      ...(cloned as unknown as ServerProfile),
      profileName,
      displayName:
        typeof cloned.displayName === "string" ? cloned.displayName : profileName,
      description:
        typeof cloned.description === "string" ? cloned.description : undefined,
      gameFamily:
        typeof cloned.gameFamily === "string"
          ? (cloned.gameFamily as ServerProfile["gameFamily"])
          : "minecraft",
      enabled: typeof cloned.enabled === "boolean" ? cloned.enabled : true,
      amp: existingAmp,
      sftp: existingSftp,
      paths: {
        localStagingMods:
          typeof legacyPaths.localStagingMods === "string"
            ? legacyPaths.localStagingMods
            : typeof legacyPaths.localDeployPath === "string"
            ? legacyPaths.localDeployPath
            : typeof legacyPaths.localClientMods === "string"
            ? legacyPaths.localClientMods
            : undefined,
        remoteMods:
          typeof legacyPaths.remoteMods === "string"
            ? legacyPaths.remoteMods
            : typeof legacyPaths.serverModsPath === "string"
            ? legacyPaths.serverModsPath
            : undefined,
        remoteSavePath:
          typeof legacyPaths.remoteSavePath === "string"
            ? legacyPaths.remoteSavePath
            : typeof legacyPaths.worldPath === "string"
            ? legacyPaths.worldPath
            : typeof legacyPaths.remoteWorld === "string"
            ? legacyPaths.remoteWorld
            : undefined,
        remoteLogsPath:
          typeof legacyPaths.remoteLogsPath === "string"
            ? legacyPaths.remoteLogsPath
            : typeof legacyPaths.serverLogsPath === "string"
            ? legacyPaths.serverLogsPath
            : undefined,
        localBackupDir:
          typeof legacyPaths.localBackupDir === "string"
            ? legacyPaths.localBackupDir
            : typeof legacyPaths.localBackupPath === "string"
            ? legacyPaths.localBackupPath
            : undefined,
        configFiles: Array.isArray(legacyPaths.configFiles)
          ? (legacyPaths.configFiles as string[])
          : undefined,
      },
      healthProbe: existingProbe,
    };
  }

  /**
   * Auto-discovers and upserts `ServerProfile` definitions from a list of AMP instances.
   *
   * An instance that already has a profile is merged onto it: everything the operator configured (transport,
   * purpose, paths, health probe, enabled, and any AMP/SFTP value already set) is kept, and only the instance ID,
   * the live SFTP port and values that were missing are filled in. An instance without a profile becomes a
   * disabled skeleton with no transport and no paths, which must be completed before it can be used.
   * Throws, before any profile is changed or saved, when no AMP API URL can be resolved for an instance.
   */
  public discoverProfilesFromAmpInstances(
    instances: Array<{
      instanceId: string;
      instanceName: string;
      friendlyName: string;
      module: string;
      moduleDisplayName?: string;
      ip: string;
      port: number;
      sftpPort?: number;
      running: boolean;
      gameFamily?: ServerProfile["gameFamily"];
    }>,
    options?: {
      ampApiUrl?: string;
      apiUrl?: string;
      defaultHost?: string;
      sftpHostname?: string;
      ampUsername?: string;
      username?: string;
      sftpUsername?: string;
      save?: boolean;
      /** Compute the same merge without updating memory or writing the store. */
      dryRun?: boolean;
    }
  ): ServerProfile[] {
    this.ensureLoaded();
    const discovered: ServerProfile[] = [];
    // Built on a copy and committed only once every instance resolved: a failure must leave the store untouched.
    const next = new Map(this.profilesMap);

    for (const inst of instances) {
      if (inst.module.toUpperCase() === "ADS") {
        continue;
      }

      if (typeof inst.instanceId !== "string" || !inst.instanceId.trim()) throw new Error("AMP discovery requires an instance ID");
      const slug = (inst.instanceName || inst.friendlyName)
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-+|-+$/g, "") || "instance-" + inst.instanceId.toLowerCase().replace(/[^a-z0-9]+/g, "");

      // A profile of the same name that is bound to another instance is a different server, never a merge target.
      const sameName = next.get(slug);
      const existing =
        Array.from(next.values()).find(
          (p) => p.amp?.instanceId === inst.instanceId
        ) ?? (sameName && !sameName.amp?.instanceId ? sameName : undefined);
      const profileName =
        existing?.profileName ??
        (sameName ? `${slug}-${inst.instanceId.toLowerCase().replace(/[^a-z0-9]+/g, "").slice(0, 8)}` : slug);
      if (!existing && next.has(profileName)) {
        throw new Error(
          `Cannot discover AMP instance "${inst.instanceName || inst.instanceId}": profile name "${profileName}" is already taken by another instance. Rename that profile and retry.`
        );
      }

      // `||`, not `??`: an empty option or variable means "not given" and must fall through, never be stored.
      const apiUrl =
        existing?.amp?.apiUrl ||
        options?.ampApiUrl ||
        options?.apiUrl ||
        process.env.AMP_API_URL;
      if (!apiUrl) {
        throw new Error(
          `Cannot discover AMP instance "${inst.instanceName || inst.instanceId}": no AMP API URL is known for it. Pass the controller URL (apiUrl) or set AMP_API_URL; no profile was changed.`
        );
      }

      controllerEndpoint(apiUrl);
      const host =
        existing?.sftp?.host ||
        options?.defaultHost ||
        options?.sftpHostname ||
        (inst.ip && inst.ip !== "0.0.0.0" ? inst.ip : "localhost");

      const gameFamily = existing?.gameFamily ?? inst.gameFamily ?? "minecraft";

      const amp: NonNullable<ServerProfile["amp"]> = {
        ...existing?.amp,
        apiUrl,
        instanceId: inst.instanceId,
        username:
          existing?.amp?.username ||
          options?.ampUsername ||
          options?.username ||
          process.env.AMP_USERNAME ||
          undefined,
      };
      // An existing profile without SFTP settings only gains them when the instance actually reports an SFTP port.
      const sftp: ServerProfile["sftp"] =
        existing && !existing.sftp && inst.sftpPort === undefined
          ? undefined
          : {
              ...existing?.sftp,
              host,
              port: inst.sftpPort ?? existing?.sftp?.port ?? 2224,
              username:
                existing?.sftp?.username ||
                options?.sftpUsername ||
                options?.username ||
                "",
            };
      const healthProbe: NonNullable<ServerProfile["healthProbe"]> = existing?.healthProbe ?? {
        host,
        port: inst.port || 25565,
        protocol: gameFamily === "minecraft" ? "mineflayer" : "a2s",
      };

      const profile: ServerProfile = existing
        ? { ...structuredClone(existing), amp, sftp, healthProbe }
        : {
            // A skeleton: discovery cannot know how the files are reached or where they live, so it invents
            // neither a transport nor paths and leaves the profile disabled until an operator completes it.
            profileName,
            displayName: inst.friendlyName || inst.instanceName,
            description: `AMP Instance ${inst.instanceName} (${inst.moduleDisplayName ?? inst.module}). Discovered skeleton: set transport, purpose and paths, then enable it.`,
            gameFamily,
            enabled: false,
            amp,
            sftp,
            paths: {},
            healthProbe,
          };

      next.set(profile.profileName, profile);
      discovered.push(profile);
    }

    if (!options?.dryRun && discovered.length > 0) {
      const active = this.activeProfileName ?? discovered[0].profileName;
      if (options?.save) this.persistProfiles(next, active);
      else {
        this.profilesMap = next;
        this.activeProfileName = active;
        // Keep an unsaved discovery in memory even if another writer creates
        // the file. The digest check then requires an explicit reload.
        this.loaded = true;
      }
    }
    return structuredClone(discovered);
  }

  /**
   * Loads server profiles from the backing JSON file into memory.
   */
  public loadProfiles(): ServerProfile[] {
    const next = new Map<string, ServerProfile>();
    const raw = fs.existsSync(this.configFilePath) ? fs.readFileSync(this.configFilePath, "utf8") : undefined;
    if (!raw?.trim()) {
      this.profilesMap = next;
      this.activeProfileName = undefined;
      this.storedDigest = raw === undefined ? undefined : digest(raw);
      this.loaded = true;
      return [];
    }

    const parsed = JSON.parse(stripBom(raw)) as {
      version?: string;
      activeProfile?: string;
      defaultProfile?: string;
      profiles?: Record<string, Record<string, unknown>> | Array<Record<string, unknown>>;
    };

    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("Invalid profile store");
    const incomingProfiles = parsed.profiles;
    if (Array.isArray(incomingProfiles)) {
      for (const profile of incomingProfiles) {
        if (typeof profile?.profileName !== "string") throw new Error("ServerProfile.profileName is required");
        addProfile(next, this.normalizeRawProfile(profile.profileName, profile));
      }
    } else if (incomingProfiles && typeof incomingProfiles === "object") {
      for (const [key, profile] of Object.entries(incomingProfiles)) {
        addProfile(next, this.normalizeRawProfile(key, profile));
      }
    } else if (incomingProfiles !== undefined || Object.keys(parsed).some(key => key !== "version")) {
      throw new Error("Invalid profile store: expected a profiles array or map");
    }

    this.profilesMap = next;
    this.storedDigest = digest(raw);
    const candidate = parsed.activeProfile ?? parsed.defaultProfile;
    this.activeProfileName = chooseActive(next, candidate && next.has(candidate) ? candidate : this.activeProfileName);

    this.loaded = true;
    return this.listProfiles();
  }

  /**
   * Persists the current (or provided) server profiles to the backing JSON file.
   */
  public saveProfiles(
    profiles?: ServerProfile[] | Record<string, ServerProfile>,
    activeProfile?: string
  ): void {
    this.ensureLoaded();
    const next = profiles === undefined ? this.profilesMap : new Map<string, ServerProfile>();
    if (profiles !== undefined) {
      if (Array.isArray(profiles)) {
        for (const profile of profiles) addProfile(next, structuredClone(profile));
      } else {
        for (const [key, profile] of Object.entries(profiles)) {
          const name = profile.profileName || key;
          addProfile(next, { ...structuredClone(profile), profileName: name });
        }
      }
    }
    this.persistProfiles(next, chooseActive(next, activeProfile ?? this.activeProfileName));
  }

  /** Writers share the path lock. The digest also protects a manager loaded before
   * another writer committed. Only adopt the candidate in memory after publication. */
  private persistProfiles(next: Map<string, ServerProfile>, activeProfile: string | undefined): void {
    const doc: ProfileStoreDocument = { version: "4.0.0", activeProfile, profiles: Object.fromEntries(next) };
    const content = JSON.stringify(doc, null, 2);
    const release = acquireOperationLock(this.configFilePath);
    try {
      const current = fs.existsSync(this.configFilePath) ? digest(fs.readFileSync(this.configFilePath, "utf8")) : undefined;
      if (current !== this.storedDigest) throw new Error("The profile store changed on disk. Reload it before saving.");
      atomicWriteFile(this.configFilePath, content);
      this.storedDigest = digest(content);
      this.profilesMap = next;
      this.activeProfileName = activeProfile;
      this.loaded = true;
    } finally { release(); }
  }

  private ensureLoaded(): void {
    if (!this.loaded && fs.existsSync(this.configFilePath)) {
      this.loadProfiles();
    }
  }

  /**
   * Lists all configured server profiles.
   */
  public listProfiles(options?: { enabledOnly?: boolean; expandPaths?: boolean }): ServerProfile[] {
    this.ensureLoaded();
    let list = Array.from(this.profilesMap.values()).map((p) => structuredClone(p));
    if (options?.enabledOnly) {
      list = list.filter((p) => p.enabled);
    }
    if (options?.expandPaths) {
      list = list.map((p) => this.expandProfilePaths(p));
    }
    return list;
  }

  /**
   * Retrieves a specific profile by name.
   */
  public getProfile(profileName: string, expandPaths = false): ServerProfile | null {
    this.ensureLoaded();
    const found = this.profilesMap.get(profileName);
    if (!found) {
      return null;
    }
    return expandPaths ? this.expandProfilePaths(found) : structuredClone(found);
  }

  /**
   * Returns the currently active `ServerProfile` (with paths expanded by default), or `null` if none exists.
   */
  public getActiveProfile(expandPaths = true): ServerProfile | null {
    this.ensureLoaded();
    return this.activeProfileName ? this.getProfile(this.activeProfileName, expandPaths) : null;
  }

  /**
   * Sets the active server profile by name and persists the change.
   */
  public setActiveProfile(profileName: string, expandPaths = true): ServerProfile {
    this.ensureLoaded();
    const target = this.profilesMap.get(profileName);
    if (!target) {
      throw new Error(`Server profile "${profileName}" does not exist`);
    }

    this.persistProfiles(this.profilesMap, profileName);
    return expandPaths ? this.expandProfilePaths(target) : structuredClone(target);
  }

  /**
   * Inserts or updates a server profile and persists the configuration file.
   */
  public upsertProfile(profile: ServerProfile): ServerProfile {
    this.ensureLoaded();
    if (!profile.profileName || !profile.profileName.trim()) {
      throw new Error("ServerProfile.profileName is required");
    }

    const cloned = structuredClone(profile);
    const next = new Map(this.profilesMap);
    next.set(cloned.profileName, cloned);
    this.persistProfiles(next, this.activeProfileName ?? cloned.profileName);
    return structuredClone(cloned);
  }

  /**
   * Removes a profile by name and persists changes.
   */
  public removeProfile(profileName: string): boolean {
    this.ensureLoaded();
    const next = new Map(this.profilesMap);
    if (!next.delete(profileName)) return false;
    this.persistProfiles(next, chooseActive(next, this.activeProfileName));
    return true;
  }

  private lookupEnvVar(
    varName: string,
    envSource: Record<string, string | undefined>
  ): string | undefined {
    if (Object.hasOwn(envSource, varName) && envSource[varName] !== undefined) {
      return envSource[varName];
    }
    const upper = varName.toUpperCase();
    for (const [k, v] of Object.entries(envSource)) {
      if (k.toUpperCase() === upper && v !== undefined) {
        return v;
      }
    }
    return undefined;
  }

  /**
   * Expands `$SCRIPTROOT`, `%SCRIPTROOT%`, `$env:VAR`, `%VAR%`, and `${VAR}` placeholders in a path string.
   */
  public expandPathString(
    rawPath: string,
    overrides?: { scriptRoot?: string; env?: Record<string, string | undefined> }
  ): string {
    const root = overrides?.scriptRoot ?? this.scriptRoot;
    const envSource = overrides?.env ?? this.env;

    // Match once. A dollar sign, percent pair or variable reference in a
    // substituted directory is literal and must not trigger a second expansion.
    return rawPath.replace(
      /\$\{(?:env:)?([a-z_][a-z0-9_]*)\}|\$env:([a-z_][a-z0-9_]*)|%([a-z_][a-z0-9_]*)%|\$(SCRIPTROOT)\b/gi,
      (match, braced, powershell, windows, scriptRoot) => {
        const name: string = braced ?? powershell ?? windows ?? scriptRoot;
        if (name.toUpperCase() === "SCRIPTROOT") return root;
        return this.lookupEnvVar(name, envSource) ?? match;
      },
    );
  }

  /**
   * Returns a cloned `ServerProfile` with all path variables (`$SCRIPTROOT`, `%SCRIPTROOT%`, `$env:VAR`, `%VAR%`) expanded.
   */
  public expandProfilePaths(
    profile: ServerProfile,
    overrides?: string | { scriptRoot?: string; env?: Record<string, string | undefined> }
  ): ServerProfile {
    const resolvedOverrides =
      typeof overrides === "string" ? { scriptRoot: overrides } : overrides;

    const cloned = structuredClone(profile);
    if (!cloned.paths) {
      return cloned;
    }

    if (cloned.paths.localStagingMods !== undefined) {
      cloned.paths.localStagingMods = this.expandPathString(
        cloned.paths.localStagingMods,
        resolvedOverrides
      );
    }
    if (cloned.paths.remoteMods !== undefined) {
      cloned.paths.remoteMods = this.expandPathString(cloned.paths.remoteMods, resolvedOverrides);
    }
    if (cloned.paths.remoteSavePath !== undefined) {
      cloned.paths.remoteSavePath = this.expandPathString(
        cloned.paths.remoteSavePath,
        resolvedOverrides
      );
    }
    if (cloned.paths.remoteLogsPath !== undefined) {
      cloned.paths.remoteLogsPath = this.expandPathString(
        cloned.paths.remoteLogsPath,
        resolvedOverrides
      );
    }
    if (cloned.paths.localBackupDir !== undefined) {
      cloned.paths.localBackupDir = this.expandPathString(
        cloned.paths.localBackupDir,
        resolvedOverrides
      );
    }
    if (Array.isArray(cloned.paths.configFiles)) {
      cloned.paths.configFiles = cloned.paths.configFiles.map((cf) =>
        this.expandPathString(cf, resolvedOverrides)
      );
    }

    return cloned;
  }
}
