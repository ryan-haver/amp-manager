import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ServerProfile } from "@amp-manager/types";
import {
  assertProfilePreflight, assertRconSecretEnvName, controllerEndpoint, profilePreflight, remoteWorkingBudget,
} from "../src/profile-preflight.js";

let root: string, local: ServerProfile, remote: ServerProfile;
const apiUrl = "https://panel.invalid/amp";
const probe = { host: "game.invalid", port: 25565 };
const all = { apiUrl, requireProbe: true, requireAmp: true, requireBackupDir: true, requireSave: true, stagingOnly: true };

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "amp-preflight-"));
  vi.stubEnv("AMP_REMOTE_WORKING_BYTES", undefined);
  vi.stubEnv("RCON_PREFLIGHT_TEST", undefined);
  const [source, mods, save, backup, config] = ["staging", "mods", "save", "backup", "config"].map(name => path.join(root, name));
  for (const dir of [source, mods, save]) fs.mkdirSync(dir);
  fs.writeFileSync(config, "sample");
  local = {
    profileName: "fixture", displayName: "Fixture", enabled: true, gameFamily: "minecraft",
    transport: "local", purpose: "staging", healthProbe: probe,
    paths: { localStagingMods: source, remoteMods: mods, remoteSavePath: save, localBackupDir: backup, configFiles: [config] },
  };
  remote = {
    ...local, transport: "amp", amp: { apiUrl, instanceId: "fixture" },
    paths: { ...local.paths, remoteMods: "/mods/", remoteSavePath: "world" },
  };
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  fs.rmSync(root, { recursive: true, force: true });
});

describe("controller and working limits", () => {
  it("normalizes valid endpoints and refuses ambiguous controller addresses", () => {
    expect(controllerEndpoint("HTTPS://Panel.invalid:443/amp/")).toBe(apiUrl);
    for (const value of ["https://", "https:///panel.invalid", "https://[", "http://@panel.invalid", "https://user@panel.invalid", null]) {
      expect(() => controllerEndpoint(value)).toThrow("AMP URL");
    }
    expect(() => assertProfilePreflight(remote, { ...all, apiUrl: "https://different.invalid" })).toThrow("does not match");
    for (const instanceId of [" ", "REPLACE-WITH-ID"]) {
      expect(() => assertProfilePreflight({ ...remote, amp: { apiUrl, instanceId } }, all)).toThrow("instance ID");
    }
  });

  it("checks byte budgets only when building a new remote operation", () => {
    expect(remoteWorkingBudget()).toBe(100 * 1024 ** 3);
    vi.stubEnv("AMP_REMOTE_WORKING_BYTES", "2048");
    expect(remoteWorkingBudget()).toBe(2048);
    for (const value of ["0", "1.5", "9007199254740992", ""]) {
      vi.stubEnv("AMP_REMOTE_WORKING_BYTES", value);
      expect(() => assertProfilePreflight(remote, all)).toThrow("remote-working-budget");
      expect(() => assertProfilePreflight(remote, { ...all, recovering: true })).not.toThrow();
    }
  });
});

describe("required profile properties", () => {
  it("accepts valid remote and local profiles and returns failures grouped by check", () => {
    expect(profilePreflight(null)).toEqual([{ name: "profile", ok: false, message: expect.any(String) }]);
    assertProfilePreflight(remote, all);
    const modsOnly = { ...remote, paths: { ...remote.paths, remoteSavePath: undefined } };
    assertProfilePreflight(modsOnly);
    expect(() => assertProfilePreflight(modsOnly, all)).toThrow("Save path required");
    assertProfilePreflight(local, { ...all, requireAmp: false, existingTargets: true, runtime: true });
    expect(() => assertProfilePreflight(remote, { runtime: true })).toThrow("local/mounted");
    const invalid = { ...local, profileName: " ", enabled: false, transport: undefined, purpose: undefined, healthProbe: undefined };
    const failures = profilePreflight(invalid, all).filter(item => !item.ok).map(check => check.name);
    expect(failures).toEqual(expect.arrayContaining(["profile", "enabled", "transport", "purpose", "amp-identity", "probe"]));
  });

  it("checks the selected probe and dedicated RCON setting without connecting", () => {
    const rcon = { ...probe, protocol: "rcon" as const, rconPort: 25575, rconPasswordEnv: "RCON_PREFLIGHT_TEST" };
    for (const name of ["AMP_USERNAME", "amp_any", "contains spaces", 0 as never]) {
      expect(() => assertRconSecretEnvName(name)).toThrow("dedicated");
    }
    expect(() => assertProfilePreflight({ ...remote, healthProbe: rcon }, all)).toThrow("missing");
    vi.stubEnv("RCON_PREFLIGHT_TEST", "test-fixture");
    assertProfilePreflight({ ...remote, healthProbe: rcon }, all);
    for (const healthProbe of [{ ...rcon, rconPort: 65536 }, { ...rcon, rconPort: -1 }, { ...probe, host: "bad host" }, { ...probe, protocol: "other" as never }]) {
      expect(() => assertProfilePreflight({ ...remote, healthProbe }, all)).toThrow("probe");
    }
  });

  it("allows absent staging during recovery and checks backup and configuration paths", () => {
    const verify = (paths: ServerProfile["paths"]) => () => assertProfilePreflight({ ...local, paths: { ...local.paths, ...paths } });
    expect(verify({ localBackupDir: undefined })).not.toThrow();
    const future = path.join(root, "future");
    expect(verify({ remoteMods: future })).not.toThrow();
    expect(() => assertProfilePreflight({ ...local, paths: { ...local.paths, remoteMods: future } },
      { existingTargets: true })).toThrow("paths");
    for (const paths of [
      { localStagingMods: " " }, { remoteMods: " " }, { remoteSavePath: " " }, { localBackupDir: " " },
      { localBackupDir: local.paths.configFiles![0] }, { configFiles: [local.paths.remoteMods!] },
      { remoteMods: local.paths.localStagingMods },
    ]) expect(verify(paths)).toThrow("paths");
    const missing = { ...local, paths: { ...local.paths, localStagingMods: path.join(root, "missing") } };
    expect(() => assertProfilePreflight(missing)).toThrow("paths");
    assertProfilePreflight(missing, { recovering: true });
    const noBackup = { ...local, paths: { ...local.paths, localBackupDir: undefined }, transport: undefined };
    expect(() => assertProfilePreflight(noBackup)).toThrow("transport");
    expect(() => assertProfilePreflight(noBackup, { requireBackupDir: true })).toThrow("Acceptance");
    const nested = { ...remote, paths: { ...remote.paths, remoteSavePath: "MODS/sub" } };
    expect(() => assertProfilePreflight(nested)).toThrow("must be disjoint");
    vi.spyOn(fs, "accessSync").mockImplementationOnce(() => { throw "read only"; });
    expect(() => assertProfilePreflight(local)).toThrow("read only");
  });
});
