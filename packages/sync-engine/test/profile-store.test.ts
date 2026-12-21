import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { syncBuiltinESMExports } from "node:module";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ServerProfile } from "@amp-manager/types";
import { ProfileManager } from "../src/profiles.js";

let root: string, file: string, manager: ProfileManager;
const apiUrl = "https://controller.invalid";
const sample = (profileName: string, enabled = true): ServerProfile => ({
  profileName, displayName: profileName, gameFamily: "minecraft", enabled,
  paths: { remoteLogsPath: "$SCRIPTROOT/logs" },
});
const instance = (instanceId: string, instanceName = "Alpha") => ({
  instanceName, instanceId, friendlyName: "Alpha", module: "Generic", port: 0, ip: "", running: false,
});
const write = (object: unknown) => fs.writeFileSync(file, JSON.stringify(object));
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "amp-profile-edits-"));
  file = path.join(root, "data.json");
  vi.stubEnv("AMP_STATE_DIR", path.join(root, "state"));
  vi.stubEnv("AMP_PROFILES_PATH", file);
  vi.stubEnv("AMP_API_URL", undefined);
  vi.stubEnv("AMP_USERNAME", undefined);
  manager = new ProfileManager({ scriptRoot: root, env: { PathVar: "value" } });
});
afterEach(() => {
  vi.restoreAllMocks();
  syncBuiltinESMExports();
  vi.unstubAllEnvs();
  fs.rmSync(root, { recursive: true, force: true });
});

describe("file selection and path expansion", () => {
  it("resolves explicit file, directory, environment, workspace and home locations", () => {
    expect(manager.getConfigFilePath()).toBe(file);
    expect(new ProfileManager().getConfigFilePath()).toBe(file);
    const nested = path.join(root, "nested");
    expect(new ProfileManager(nested).getConfigFilePath()).toBe(path.join(nested, "server-profiles.json"));
    vi.stubEnv("AMP_PROFILES_PATH", undefined);
    vi.spyOn(os, "homedir").mockReturnValue(root);
    syncBuiltinESMExports();
    expect(new ProfileManager({ scriptRoot: root }).getConfigFilePath()).toBe(path.join(root, ".amp-manager", "server-profiles.json"));
    const local = path.join(root, "config", "server_profiles.json");
    fs.mkdirSync(path.dirname(local));
    fs.writeFileSync(local, "  ");
    expect(new ProfileManager({ scriptRoot: root }).getConfigFilePath()).toBe(local);
  });

  it("substitutes only complete tokens from the original path, never from replacements", () => {
    const env = { PathVar: "folder", literal: "%PathVar%/${PathVar}", unresolved: undefined };
    const scriptRoot = "$env:PathVar/%PathVar%/$&";
    const expand = (text: string) => manager.expandPathString(text, { env, scriptRoot });
    for (const token of ["$SCRIPTROOT", "${scriptroot}", "%SCRIPTROOT%", "${env:ScriptRoot}", "$env:scriptRoot"]) {
      expect(expand(token + "/mods")).toBe(scriptRoot + "/mods");
    }
    for (const token of ["$env:PathVar", "${env:pathvar}", "%PATHVAR%", "${PathVar}"]) {
      expect(expand(token + "/mods")).toBe("folder/mods");
    }
    for (const token of ["$SCRIPTROOTED", "${env:PathVar", "%missing%", "$env:unresolved", "${constructor}"]) {
      expect(expand(token)).toBe(token);
    }
    expect(expand("$env:literal")).toBe(env.literal);
    expect(manager.expandPathString("%pathvar%")).toBe("value");
    expect(manager.expandProfilePaths(sample("a"), "alternate").paths.remoteLogsPath).toBe("alternate/logs");
    const missing = { ...sample("old"), paths: undefined } as unknown as ServerProfile;
    expect(manager.expandProfilePaths(missing)).toEqual(missing);
  });
});

describe("legacy server profile conversion", () => {
  it("preserves individually configured names, hosts and the earlier path aliases", () => {
    const legacy = {
      displayName: "Custom", description: "notes", server: { host: "host", ampInstanceId: "id", sshPort: 23 },
      client: { serverAddress: "game:25588" }, credentials: { username: "files", ampUsername: "panel" },
      paths: { localDeployPath: "stage", serverModsPath: "mods", worldPath: "world", serverLogsPath: "logs", localBackupPath: "backup" },
    };
    expect(manager.normalizeRawProfile("legacy", legacy)).toMatchObject({
      profileName: "legacy", displayName: "Custom", description: "notes",
      amp: { apiUrl: "http://localhost:8080", instanceId: "id", username: "panel" },
      sftp: { host: "host", port: 23, username: "files" },
      paths: { localStagingMods: "stage", remoteMods: "mods", remoteSavePath: "world", remoteLogsPath: "logs", localBackupDir: "backup" },
      healthProbe: { host: "game", port: 25588, protocol: "mineflayer" },
    });
    const current = { ...legacy, server: { host: "box", ampApiUrl: apiUrl, instanceName: "alias", sftpPort: 24 },
      credentials: { username: "user" }, healthProbe: { host: "custom", port: 1, protocol: "tcp" } };
    expect(manager.normalizeRawProfile("other", current)).toMatchObject({
      amp: { apiUrl, instanceId: "alias", username: "user" },
      sftp: { host: "box", port: 24, username: "user" }, healthProbe: current.healthProbe,
    });
    expect(manager.normalizeRawProfile("legacy", { server: { ampApiUrl: apiUrl, host: "ftp" } })).toMatchObject({
      amp: { instanceId: "legacy", username: undefined }, sftp: { host: "ftp", port: 22, username: "admin" },
    });
  });

  it.each([
    ["[::1]:24444", "::1", 24444], ["[::1]", "::1", 25565], ["2001:db8::42", "2001:db8::42", 25565],
    ["name", "name", 25565], ["name:bad", "name", 25565], [":24501", "localhost", 24501],
  ])("normalizes legacy probe address %s", (serverAddress, host, port) => {
    expect(manager.normalizeRawProfile("name", { client: { serverAddress } }).healthProbe).toMatchObject({ host, port });
  });
});

describe("profile inventory, active selection and persistence", () => {
  it("loads empty, missing, array and map documents and chooses a stable active profile", () => {
    expect(manager.loadProfiles()).toEqual([]);
    expect(manager.getActiveProfile()).toBeNull();
    expect(manager.getProfile("absent")).toBeNull();
    expect(() => manager.setActiveProfile("absent")).toThrow("does not exist");
    expect(() => manager.upsertProfile(sample(" "))).toThrow("profileName");
    for (const value of [{}, { version: "4" }, { profiles: {} }, { profiles: [] }]) {
      write(value);
      expect(manager.loadProfiles()).toEqual([]);
    }
    const records = [sample("off", false), sample("a"), sample("b")];
    write({ profiles: records, defaultProfile: "missing" });
    manager.loadProfiles();
    expect(manager.getActiveProfile()?.profileName).toBe("a");
    expect(manager.listProfiles({ enabledOnly: true, expandPaths: true }).map(record => record.paths.remoteLogsPath))
      .toEqual([root + "/logs", root + "/logs"]);
    expect(manager.setActiveProfile("b", false)).toMatchObject(sample("b"));
    write({ profiles: records });
    manager.loadProfiles();
    expect(manager.getActiveProfile(false)?.profileName).toBe("b");
    write({ profiles: [records[0]], defaultProfile: "missing" });
    manager.loadProfiles();
    expect(manager.getActiveProfile(false)?.profileName).toBe("off");
    manager.saveProfiles();
    expect(new ProfileManager(file).getActiveProfile(false)?.profileName).toBe("off");
  });

  it("clones provided profiles and persists active selection through replacements and removals", () => {
    const a = sample("a");
    manager.saveProfiles([sample("off", false), a, sample("b")], "missing");
    a.paths.remoteLogsPath = "changed";
    expect(manager.getActiveProfile(false)?.paths.remoteLogsPath).toBe("$SCRIPTROOT/logs");
    expect(manager.removeProfile("unknown")).toBe(false);
    expect(manager.removeProfile("b")).toBe(true);
    expect(manager.removeProfile("a")).toBe(true);
    expect(manager.getActiveProfile()?.profileName).toBe("off");
    manager.saveProfiles({ left: sample(""), right: sample("named") }, "named");
    expect(manager.getActiveProfile(false)?.profileName).toBe("named");
    expect(manager.getProfile("left")?.profileName).toBe("left");
    expect(manager.removeProfile("named")).toBe(true);
    expect(manager.removeProfile("left")).toBe(true);
    expect(manager.getActiveProfile()).toBeNull();
    expect(new ProfileManager(file).listProfiles()).toEqual([]);
  });

  it("rejects invalid or ambiguous records without displacing the loaded store", () => {
    manager.upsertProfile(sample("old"));
    expect(() => manager.saveProfiles([sample("dup"), sample("dup")])).toThrow("Duplicate");
    expect(() => manager.saveProfiles([sample(" ")])).toThrow("profileName");
    expect(new ProfileManager(file).getActiveProfile()?.profileName).toBe("old");
    for (const malformed of [
      [], null, { profiles: "bad" }, { servers: [] }, { profiles: { a: [] } }, { profiles: { a: null } },
      { profiles: [null] }, { profiles: [{ profileName: " " }] }, { profiles: [sample("x"), sample("x")] },
    ]) {
      write(malformed);
      expect(() => manager.loadProfiles()).toThrow();
      expect(manager.getActiveProfile(false)?.profileName).toBe("old");
    }
    expect(() => manager.saveProfiles()).toThrow("changed on disk");
  });

  it("loads a late file once and rejects another writer until explicitly reloaded", () => {
    const other = new ProfileManager(file);
    other.upsertProfile(sample("first"));
    expect(manager.getProfile("first")).toMatchObject(sample("first"));
    other.upsertProfile(sample("second"));
    expect(() => manager.upsertProfile(sample("lost"))).toThrow("changed on disk");
    expect(manager.getProfile("lost")).toBeNull();
    expect(manager.loadProfiles().map(p => p.profileName)).toEqual(["first", "second"]);
    manager.upsertProfile(sample("third"));
    expect(other.loadProfiles()).toHaveLength(3);
  });
});

describe("discovery choices", () => {
  it("keeps unsaved discoveries until the caller chooses to reload the external file", () => {
    const [record] = manager.discoverProfilesFromAmpInstances([instance("id", "")], { apiUrl });
    expect(record).toMatchObject({ profileName: "alpha", sftp: { port: 2224, host: "localhost" },
      healthProbe: { port: 25565, protocol: "mineflayer" } });
    write({ profiles: [sample("external")] });
    expect(manager.getProfile("alpha")).toEqual(record);
    expect(() => manager.saveProfiles()).toThrow("changed on disk");
    expect(manager.loadProfiles().map(p => p.profileName)).toEqual(["external"]);
  });

  it("uses the instance network defaults and refuses ambiguous identities and suffix collisions", () => {
    expect(() => manager.discoverProfilesFromAmpInstances([instance(" ")])).toThrow("instance ID");
    expect(() => manager.discoverProfilesFromAmpInstances([instance("id", "")])).toThrow("no AMP API URL");
    const [game] = manager.discoverProfilesFromAmpInstances([{
      ...instance("abc"), friendlyName: "", ip: "192.0.2.1", gameFamily: "steam-ue",
    }], { apiUrl, save: true });
    expect(game).toMatchObject({ displayName: "Alpha", healthProbe: { protocol: "a2s", host: "192.0.2.1" } });
    const [updated] = manager.discoverProfilesFromAmpInstances([instance("abc")]);
    expect(updated.sftp?.port).toBe(2224);
    manager.upsertProfile(sample("alpha-12345678"));
    const original = fs.readFileSync(file, "utf8");
    expect(() => manager.discoverProfilesFromAmpInstances([instance("12345678-x", "")], { apiUrl, save: true }))
      .toThrow("already taken");
    expect(fs.readFileSync(file, "utf8")).toBe(original);
  });
});
