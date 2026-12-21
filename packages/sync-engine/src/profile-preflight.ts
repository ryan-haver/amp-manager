import fs from "node:fs";
import path from "node:path";
import type { ServerProfile } from "@amp-manager/types";
import { assertDisjointLocalPaths, assertSafeTarget, safeRelativePath } from "./safety.js";

export interface PreflightOptions { apiUrl?: string; requireAmp?: boolean; requireSave?: boolean; requireProbe?: boolean; requireBackupDir?: boolean; stagingOnly?: boolean; existingTargets?: boolean; runtime?: boolean; recovering?: boolean }
export interface PreflightCheck { name: string; ok: boolean; message: string }

/** Same path and authority as the instance lease. URL.search and URL.hash both hide empty markers. */
export function controllerEndpoint(value: unknown): string {
  const invalid = "AMP URL must be an HTTP(S) endpoint without embedded secrets/query/fragment";
  if (typeof value !== "string" || !/^https?:\/\/[^/@]/i.test(value) || /[?#\s\\]/.test(value)) throw new Error(invalid);
  let url: URL;
  try { url = new URL(value); } catch { throw new Error(invalid); }
  if (url.username || url.password || !url.hostname) throw new Error(invalid);
  return url.toString().replace(/\/+$/, "");
}

export function remoteWorkingBudget(): number {
  const value = process.env.AMP_REMOTE_WORKING_BYTES;
  if (value === undefined) return 100 * 1024 ** 3;
  const bytes = Number(value);
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(bytes) || bytes <= 0) throw new Error("AMP_REMOTE_WORKING_BYTES must be a positive integer number of bytes");
  return bytes;
}
/** True when two AMP-relative directories are equal or nested, ignoring case: the remote filesystem may be case-insensitive. */
export function remotePathsOverlap(first: string, second: string): boolean {
  const a = first.normalize("NFC").toLowerCase(), b = second.normalize("NFC").toLowerCase();
  return a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
}
/**
 * An RCON secret is sent to the probe host as the RCON password, so the variable a profile names must not be one of
 * the manager's own secrets: a profile (including an inline one) could otherwise direct AMP credentials to any host.
 */
export function assertRconSecretEnvName(name: string): void {
  if (typeof name !== "string" || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(name) || /^AMP_/i.test(name)) throw new Error("rconPasswordEnv must name a dedicated RCON secret variable, not an AMP_* manager variable");
}
export function profilePreflight(profile: ServerProfile | null | undefined, options: PreflightOptions = {}): PreflightCheck[] {
  const checks: PreflightCheck[] = [];
  const check = (name: string, fn: () => void) => { try { fn(); checks.push({ name, ok: true, message: "Validated" }); } catch (error) { checks.push({ name, ok: false, message: error instanceof Error ? error.message : String(error) }); } };
  const require = (condition: unknown, message: string) => { if (!condition) throw new Error(message); };
  check("profile", () => require(profile && typeof profile.profileName === "string" && profile.profileName.trim() && profile.paths && typeof profile.paths === "object" && !Array.isArray(profile.paths), "Profile name and paths are required"));
  if (!profile?.paths) return checks;
  check("enabled", () => require(profile.enabled === true, "Profile must be enabled"));
  check("transport", () => require(["local", "amp"].includes(profile.transport ?? ""), "Explicit local or amp transport required"));
  if (options.stagingOnly) check("purpose", () => require(profile.purpose === "staging", "Disposable staging profile required"));
  if (options.runtime) check("runtime", () => require(profile.transport === "local", "Runtime bisection requires local/mounted storage"));
  if (options.requireAmp || profile.amp || profile.transport === "amp") check("amp-identity", () => {
    const instanceId = profile.amp?.instanceId;
    require(typeof instanceId === "string" && instanceId.trim() && !/replace-with/i.test(instanceId), "Explicit AMP instance ID required");
    const url = controllerEndpoint(profile.amp!.apiUrl);
    if (options.apiUrl !== undefined) require(url === controllerEndpoint(options.apiUrl), "Profile API URL does not match configured client");
  });
  if (profile.transport === "amp" && !options.recovering) check("remote-working-budget", () => { remoteWorkingBudget(); });
  check("probe", () => {
    const probe = profile.healthProbe;
    if (!probe) { require(!options.requireProbe, "Game health probe required"); return; }
    require(typeof probe.host === "string" && probe.host.trim() && !/[\s/]/.test(probe.host), "Invalid probe host");
    require(Number.isInteger(probe.port) && probe.port >= 1 && probe.port <= 65535, "Invalid probe port");
    require(["tcp", "a2s", "mineflayer", "rcon"].includes(probe.protocol ?? "tcp"), "Unsupported probe protocol");
    if (probe.rconPort !== undefined) require(Number.isInteger(probe.rconPort) && probe.rconPort >= 1 && probe.rconPort <= 65535, "Invalid RCON port");
    if (probe.rconPasswordEnv !== undefined) assertRconSecretEnvName(probe.rconPasswordEnv);
    if (probe.protocol === "rcon") require(probe.rconPasswordEnv && process.env[probe.rconPasswordEnv], "Configured RCON secret environment variable is missing");
  });
  const paths = profile.paths;
  check("paths", () => {
    const populated = (value: unknown) => typeof value === "string" && value.trim().length > 0;
    require(populated(paths.localStagingMods) && populated(paths.remoteMods), "Staging and mods paths are required");
    if (paths.remoteSavePath !== undefined) require(populated(paths.remoteSavePath), "Invalid save path");
    if (paths.localBackupDir !== undefined) require(populated(paths.localBackupDir), "Invalid local backup path");
    const source = assertSafeTarget(paths.localStagingMods!);
    if (!options.recovering || fs.existsSync(source)) require(fs.statSync(source).isDirectory(), "Existing staging directory required");
    if (options.requireSave) require(paths.remoteSavePath, "Save path required");
    if (profile.transport === "amp") require(paths.localBackupDir, "AMP deployments require a local backup directory");
    if (options.requireBackupDir) require(paths.localBackupDir, "Acceptance requires a local backup directory");
    require(paths.localBackupDir || profile.transport === "local", "Only a local deployment can infer the backup directory");
    const backup = assertSafeTarget(paths.localBackupDir || path.join(path.dirname(path.resolve(paths.remoteMods!)), ".amp-recovery"));
    const local = [source, backup];
    if (profile.transport === "local") {
      for (const target of [paths.remoteMods, paths.remoteSavePath].filter((value): value is string => Boolean(value))) {
        local.push(assertSafeTarget(target));
        if (options.existingTargets || fs.existsSync(target)) require(fs.statSync(target).isDirectory(), "Existing target directory required");
      }
    } else {
      const remote = [paths.remoteMods, paths.remoteSavePath].filter((value): value is string => Boolean(value)).map(value => safeRelativePath(value.replace(/^\//, "").replace(/\/$/, "")));
      if (remote.length === 2) require(!remotePathsOverlap(remote[0], remote[1]), "Remote mods and save paths must be disjoint");
    }
    for (let i = 0; i < local.length; i++) for (let j = i + 1; j < local.length; j++) assertDisjointLocalPaths(local[i], local[j]);
    let parent = backup;
    while (!fs.existsSync(parent)) { const next = path.dirname(parent); require(next !== parent, "No accessible backup parent"); parent = next; }
    require(fs.statSync(parent).isDirectory(), "Backup parent must be a directory");
    fs.accessSync(parent, fs.constants.W_OK);
    for (const file of paths.configFiles ?? []) { assertSafeTarget(file); require(fs.statSync(file).isFile(), "Configuration must be a regular file"); fs.accessSync(file, fs.constants.R_OK); }
  });
  return checks;
}
export function assertProfilePreflight(profile: ServerProfile, options?: PreflightOptions): void {
  const failures = profilePreflight(profile, options).filter(check => !check.ok);
  if (failures.length) throw new Error(`Profile preflight failed: ${failures.map(check => `${check.name}: ${check.message}`).join("; ")}`);
}
