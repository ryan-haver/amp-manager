import { boundedFetch } from "@amp-manager/sync-engine";
import type { ModOrPluginMetadata, ModUpdateStatus } from "@amp-manager/types";
import { compareUpdateVersions } from "./jar-inspector.js";

export interface ModrinthVersionFile {
  hashes?: {
    sha512?: string;
    sha1?: string;
  };
  url: string;
  filename?: string;
  primary?: boolean;
  size?: number;
}

export interface ModrinthVersion {
  id?: string;
  project_id?: string;
  name?: string;
  version_number: string;
  version_type?: string;
  game_versions?: string[];
  loaders?: string[];
  files?: ModrinthVersionFile[];
}

export interface ModUpdateInfo {
  modId: string;
  currentVersion: string;
  latestVersion: string;
  updateAvailable: boolean;
  downloadUrl?: string;
  /**
   * `ok`: Modrinth answered and `latestVersion` / `updateAvailable` are verified.
   * `unknown`: no matching record, or the versions cannot be compared.
   * `error`: the lookup failed (network, HTTP or malformed response). `updateAvailable` is `false` for both,
   * which is NOT a verified "no update".
   */
  status?: ModUpdateStatus;
  error?: string;
}

/** Thrown by `checkModUpdate` when Modrinth simply has no record of the mod. */
export class ModrinthProjectNotFoundError extends Error {
  public readonly modId: string;

  constructor(modId: string) {
    super(`No verified Modrinth project/version found for ${modId}; update status is unknown`);
    this.name = "ModrinthProjectNotFoundError";
    this.modId = modId;
  }
}

class UnverifiedModrinthVersionError extends Error {}

function readVersion(value: unknown): ModrinthVersion {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid Modrinth version response");
  const record = value as Partial<ModrinthVersion>;
  if (typeof record.version_number !== "string" || !record.version_number.trim()) {
    throw new UnverifiedModrinthVersionError("Modrinth returned no usable version number");
  }
  const files = Array.isArray(record.files)
    ? record.files.filter(file => typeof file?.url === "string" && file.url.trim())
    : undefined;
  return { ...record, version_number: record.version_number.trim(), files };
}

export interface ModrinthClientOptions {
  baseUrl?: string;
  userAgent?: string;
  fetchImpl?: typeof fetch;
}

/**
 * Client for querying the Modrinth REST API v2 (`https://api.modrinth.com/v2/...`)
 * for Minecraft mod & plugin updates by SHA-512 hash or project slug/ID.
 */
export class ModrinthClient {
  private readonly baseUrl: string;
  private readonly userAgent: string;
  private readonly fetchImpl: typeof fetch;

  constructor(options?: ModrinthClientOptions | typeof fetch) {
    if (typeof options === "function") {
      this.baseUrl = "https://api.modrinth.com/v2";
      this.userAgent = "amp-manager/4.0.0 (adapter-minecraft)";
      this.fetchImpl = options;
    } else {
      this.baseUrl = (
        options?.baseUrl ?? "https://api.modrinth.com/v2"
      ).replace(/\/+$/, "");
      this.userAgent =
        options?.userAgent ?? "amp-manager/4.0.0 (adapter-minecraft)";
      this.fetchImpl = options?.fetchImpl ?? globalThis.fetch;
    }
  }

  /**
   * Queries `POST /v2/version_file/${sha512}/update` to find the latest compatible version for a file hash.
   */
  public async checkUpdateByHash(
    sha512: string,
    options?: { loaders?: string[]; gameVersions?: string[] }
  ): Promise<ModrinthVersion | null> {
    // The single-file endpoint takes the algorithm in the query and defaults to SHA-1.
    const url = `${this.baseUrl}/version_file/${encodeURIComponent(sha512)}/update?algorithm=sha512`;
    const body = {
      loaders: options?.loaders ?? [],
      game_versions: options?.gameVersions ?? [],
    };

    const response = await boundedFetch(this.fetchImpl)(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", "User-Agent": this.userAgent },
      body: JSON.stringify(body),
    });
    if (response.status === 404) return null;
    if (!response.ok) throw new Error(`Modrinth returned HTTP ${response.status}`);
    return readVersion(await response.json());
  }

  /**
   * Queries `GET /v2/project/${id}/version` to list published versions for a Modrinth project slug or ID.
   */
  public async getProjectVersions(
    projectIdOrSlug: string,
    options?: { loaders?: string[]; gameVersions?: string[] }
  ): Promise<ModrinthVersion[]> {
    const params = new URLSearchParams({ include_changelog: "false" });
    if (options?.loaders && options.loaders.length > 0) {
      params.set("loaders", JSON.stringify(options.loaders));
    }
    if (options?.gameVersions && options.gameVersions.length > 0) {
      params.set("game_versions", JSON.stringify(options.gameVersions));
    }

    const url = `${this.baseUrl}/project/${encodeURIComponent(projectIdOrSlug)}/version?${params}`;
    const response = await boundedFetch(this.fetchImpl)(url, {
      method: "GET",
      headers: { Accept: "application/json", "User-Agent": this.userAgent },
    });
    if (response.status === 404) return [];
    if (!response.ok) throw new Error(`Modrinth returned HTTP ${response.status}`);
    const data: unknown = await response.json();
    if (!Array.isArray(data)) throw new Error("Invalid Modrinth project versions response");
    return data.map(readVersion);
  }

  /**
   * Checks a single `ModOrPluginMetadata` for updates using SHA-512 lookup first,
   * falling back to project slug lookup (`project/${id}/version`).
   */
  public async checkModUpdate(
    mod: ModOrPluginMetadata,
    gameVersion?: string
  ): Promise<ModUpdateInfo> {
    const loaders =
      mod.loader === "paper"
        ? ["paper", "spigot", "bukkit", "purpur"]
        : mod.loader && mod.loader !== "generic"
          ? [mod.loader]
          : undefined;
    const gameVersions = gameVersion ? [gameVersion] : undefined;

    let resolvedVersion: ModrinthVersion | null = null;

    if (mod.sha512) {
      resolvedVersion = await this.checkUpdateByHash(mod.sha512, {
        loaders,
        gameVersions,
      });
    }

    if (!resolvedVersion) {
      const projectVersions = await this.getProjectVersions(mod.id, {
        loaders,
        gameVersions,
      });
      if (projectVersions.length > 0) {
        resolvedVersion =
          projectVersions.find((v) => v.version_type === "release") ??
          projectVersions[0];
      }
    }

    if (!resolvedVersion || !resolvedVersion.version_number) throw new ModrinthProjectNotFoundError(mod.id);

    const latestVersion = resolvedVersion.version_number;
    const primaryFile =
      resolvedVersion.files?.find((f) => f.primary === true) ??
      resolvedVersion.files?.[0];
    const downloadUrl = primaryFile?.url;

    // Exact SHA-512 match proves the installed artifact is already the published latest file,
    // even when the version string uses MC-prefixed schemes like `mc1.20.1-0.5.8`.
    const primarySha512 = primaryFile?.hashes?.sha512;
    if (mod.sha512 && typeof primarySha512 === "string" && primarySha512.toLowerCase() === mod.sha512.toLowerCase()) {
      return {
        modId: mod.id,
        currentVersion: mod.version,
        latestVersion,
        updateAvailable: false,
        downloadUrl,
        status: "ok",
      };
    }

    const comparison = compareUpdateVersions(latestVersion, mod.version);
    if (comparison === null) throw new UnverifiedModrinthVersionError("The installed and published versions cannot be compared");

    return {
      modId: mod.id,
      currentVersion: mod.version,
      latestVersion,
      updateAvailable: comparison > 0,
      downloadUrl,
      status: "ok",
    };
  }

  /**
   * Batch-checks an array of mods/plugins for updates on Modrinth.
   *
   * One mod that Modrinth does not know (a private mod, a renamed project) or one failed
   * request never discards the rest of the batch: every mod gets exactly one entry, and the
   * entry's `status` says whether its answer is verified (`ok`), absent (`unknown`) or failed
   * (`error`). Only `ok` entries carry a meaningful `updateAvailable`.
   */
  public async checkModUpdates(
    mods: ModOrPluginMetadata[],
    gameVersion?: string
  ): Promise<ModUpdateInfo[]> {
    const results: ModUpdateInfo[] = [];
    for (const mod of mods) {
      try {
        results.push(await this.checkModUpdate(mod, gameVersion));
      } catch (err) {
        results.push({
          modId: mod.id,
          currentVersion: mod.version,
          latestVersion: "unknown",
          updateAvailable: false,
          status: err instanceof ModrinthProjectNotFoundError || err instanceof UnverifiedModrinthVersionError ? "unknown" : "error",
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
    return results;
  }
}
