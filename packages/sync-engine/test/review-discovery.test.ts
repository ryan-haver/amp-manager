import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ServerProfile } from "@amp-manager/types";
import { ProfileManager } from "../src/index.js";

const instance = (overrides: Record<string, unknown> = {}) => ({
  instanceId: "11111111-aaaa-4bbb-8ccc-000000000001", instanceName: "Survival01", friendlyName: "Survival", module: "Minecraft",
  ip: "0.0.0.0", port: 25570, sftpPort: 2231, running: true, ...overrides,
});

describe("review #17.1: discoverProfilesFromAmpInstances merges and fails closed", () => {
  let root: string, file: string;
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "amp-discovery-")); file = path.join(root, "server-profiles.json");
    vi.stubEnv("AMP_API_URL", ""); vi.stubEnv("AMP_USERNAME", "");
  });
  afterEach(() => { vi.restoreAllMocks(); syncBuiltinESMExports(); vi.unstubAllEnvs(); fs.rmSync(root, { recursive: true, force: true }); });
  const stored = (): { activeProfile?: string; profiles: Record<string, ServerProfile> } => JSON.parse(fs.readFileSync(file, "utf8"));
  const configured: ServerProfile = {
    profileName: "survival-prod", displayName: "Survival (production)", description: "Operator notes", gameFamily: "minecraft", enabled: true,
    purpose: "production", transport: "local",
    amp: { apiUrl: "https://amp.internal.invalid", instanceId: "11111111-aaaa-4bbb-8ccc-000000000001", username: "operator" },
    sftp: { host: "files.internal.invalid", port: 2200, username: "sftp-operator" },
    paths: { localStagingMods: "$SCRIPTROOT/staging", remoteMods: "D:/amp/survival/mods", remoteSavePath: "D:/amp/survival/world", localBackupDir: "$SCRIPTROOT/backups", configFiles: ["D:/amp/survival/server.properties"] },
    healthProbe: { host: "play.internal.invalid", port: 25565, protocol: "rcon", rconPort: 25575, rconPasswordEnv: "SURVIVAL_RCON" },
  };

  it("preserves disk and memory if publication fails, then saves cleanly on retry", () => {
    const manager = new ProfileManager(file);
    manager.upsertProfile(configured);
    const original = fs.readFileSync(file, "utf8");
    const rename = fs.renameSync;
    const failure = vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
      if (String(to) === file) throw new Error("profile publish interrupted");
      return rename(from, to);
    });
    syncBuiltinESMExports();
    expect(() => manager.discoverProfilesFromAmpInstances([instance()], { save: true })).toThrow(/publish interrupted/);
    expect(() => manager.removeProfile(configured.profileName)).toThrow(/publish interrupted/);
    expect(fs.readFileSync(file, "utf8")).toBe(original);
    expect(manager.getActiveProfile(false)).toEqual(configured);
    expect(fs.readdirSync(root)).toEqual([path.basename(file)]);
    failure.mockRestore();
    syncBuiltinESMExports();
    manager.discoverProfilesFromAmpInstances([instance()], { save: true });
    expect(stored().profiles[configured.profileName].sftp?.port).toBe(2231);
  });

  it("makes a usable disabled name for a non-Latin instance and keeps previews isolated", () => {
    const manager = new ProfileManager(file);
    const source = instance({ instanceName: "星空" });
    const settings = { apiUrl: "https://controller.invalid", save: true };
    const [preview] = manager.discoverProfilesFromAmpInstances([source], { ...settings, dryRun: true });
    expect(preview.profileName).toMatch(/^instance-[a-z0-9]+$/);
    expect(manager.listProfiles()).toEqual([]);
    expect(fs.existsSync(file)).toBe(false);
    const [saved] = manager.discoverProfilesFromAmpInstances([source], settings);
    expect(saved).toEqual(preview);
    saved.enabled = true;
    expect(manager.getProfile(preview.profileName)?.enabled).toBe(false);
    expect(stored().profiles[preview.profileName].enabled).toBe(false);
  });

  it("rejects an invalid controller before publishing any discovery result", () => {
    const manager = new ProfileManager(file);
    for (const dryRun of [false, true]) {
      expect(() => manager.discoverProfilesFromAmpInstances([instance()], { apiUrl: "https://controller.invalid/?", save: true, dryRun })).toThrow(/AMP URL/);
      expect(manager.listProfiles()).toEqual([]);
      expect(fs.existsSync(file)).toBe(false);
    }
  });

  it("keeps an existing profile's transport, purpose, health probe, paths and identity when its instance is rediscovered", () => {
    const manager = new ProfileManager({ configFilePath: file, scriptRoot: root });
    manager.upsertProfile(configured);
    const [merged] = manager.discoverProfilesFromAmpInstances(
      [instance({ friendlyName: "Renamed in AMP", gameFamily: "bepinex" })],
      { apiUrl: "https://other-controller.invalid", username: "someone-else", sftpHostname: "other-host.invalid", save: true }
    );
    // Only the live SFTP port is refreshed; everything the operator configured is untouched.
    expect(merged).toEqual({ ...configured, sftp: { ...configured.sftp, port: 2231 } });
    expect(stored().profiles["survival-prod"]).toEqual(merged);
    expect(Object.keys(stored().profiles)).toEqual(["survival-prod"]);
    expect(stored().activeProfile).toBe("survival-prod");
  });

  it("creates a new profile as a disabled skeleton with no invented transport, purpose or paths", () => {
    const manager = new ProfileManager({ configFilePath: file, scriptRoot: root });
    manager.upsertProfile(configured);
    const discovered = manager.discoverProfilesFromAmpInstances(
      [instance(), instance({ instanceId: "22222222-aaaa-4bbb-8ccc-000000000002", instanceName: "Creative01", friendlyName: "Creative", port: 25580, sftpPort: 2232 }), instance({ instanceId: "ads", instanceName: "ADS01", module: "ADS" })],
      { apiUrl: "https://amp.internal.invalid", username: "operator", save: true }
    );
    expect(discovered.map((profile) => profile.profileName)).toEqual(["survival-prod", "creative01"]);
    const skeleton = stored().profiles.creative01;
    expect(skeleton.enabled).toBe(false);
    expect(skeleton.transport).toBeUndefined(); expect(skeleton.purpose).toBeUndefined();
    expect(skeleton.paths).toEqual({});
    expect(skeleton.description).toMatch(/set transport, purpose and paths/);
    expect(skeleton.amp).toEqual({ apiUrl: "https://amp.internal.invalid", instanceId: "22222222-aaaa-4bbb-8ccc-000000000002", username: "operator" });
    expect(skeleton.sftp?.port).toBe(2232); expect(skeleton.healthProbe?.port).toBe(25580);
    // The enabled, configured profile stays the active one.
    expect(stored().activeProfile).toBe("survival-prod");
  });

  it("throws without changing or saving anything when no API URL can be resolved", () => {
    const manager = new ProfileManager({ configFilePath: file, scriptRoot: root });
    manager.upsertProfile(configured);
    const before = fs.readFileSync(file, "utf8");
    const fresh = instance({ instanceId: "33333333-aaaa-4bbb-8ccc-000000000003", instanceName: "NoUrl01", friendlyName: "No URL" });
    for (const options of [{ save: true }, { apiUrl: "", ampApiUrl: "", save: true }, undefined]) {
      // The first instance resolves (existing profile); the second does not, and nothing of the batch is kept.
      expect(() => manager.discoverProfilesFromAmpInstances([instance({ sftpPort: 2299 }), fresh], options)).toThrow(/no AMP API URL is known.*AMP_API_URL/);
      expect(manager.listProfiles().map((profile) => profile.profileName)).toEqual(["survival-prod"]);
      expect(manager.getProfile("survival-prod")?.sftp?.port).toBe(2200);
      expect(fs.readFileSync(file, "utf8")).toBe(before);
    }
    expect(JSON.stringify(manager.listProfiles())).not.toContain("amp.example.invalid");

    // An empty option falls through to the environment instead of being stored.
    vi.stubEnv("AMP_API_URL", "https://from-env.invalid");
    const [, created] = manager.discoverProfilesFromAmpInstances([instance(), fresh], { apiUrl: "", save: true });
    expect(created.amp?.apiUrl).toBe("https://from-env.invalid");
    expect(stored().profiles.nourl01.amp?.apiUrl).toBe("https://from-env.invalid");
  });

  it("never rebinds a profile to a different instance that merely shares its name", () => {
    const manager = new ProfileManager({ configFilePath: file, scriptRoot: root });
    manager.upsertProfile({ ...configured, profileName: "survival01" });
    manager.upsertProfile({ profileName: "creative01", displayName: "Unbound", gameFamily: "minecraft", enabled: true, transport: "local", paths: { remoteMods: "D:/amp/creative/mods" } });
    const discovered = manager.discoverProfilesFromAmpInstances(
      [instance({ instanceId: "99999999-aaaa-4bbb-8ccc-000000000009" }), instance({ instanceId: "22222222-aaaa-4bbb-8ccc-000000000002", instanceName: "Creative01", sftpPort: undefined })],
      { apiUrl: "https://amp.internal.invalid", save: true }
    );
    // Same slug, different instance: the bound profile is left alone and the newcomer gets its own skeleton.
    expect(stored().profiles.survival01.amp?.instanceId).toBe("11111111-aaaa-4bbb-8ccc-000000000001");
    expect(discovered[0].profileName).toBe("survival01-99999999"); expect(discovered[0].enabled).toBe(false);
    // A same-named profile that is not bound to any instance yet is completed, keeping its own settings.
    expect(discovered[1]).toMatchObject({ profileName: "creative01", displayName: "Unbound", enabled: true, transport: "local", paths: { remoteMods: "D:/amp/creative/mods" }, amp: { instanceId: "22222222-aaaa-4bbb-8ccc-000000000002" } });
    expect(discovered[1].sftp).toBeUndefined();
  });
});
