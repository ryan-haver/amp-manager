import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AmpFileManagerTransport, DeltaSyncEngine, ProfileManager, acquireInstanceOperation, isExcludedPath, profilePreflight } from "../src/index.js";
import { remotePathsOverlap } from "../src/profile-preflight.js";

describe("review #27: sync-engine edge cases", () => {
  let root: string;
  beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), "amp-sync-edges-")); });
  afterEach(() => { vi.restoreAllMocks(); fs.rmSync(root, { recursive: true, force: true }); });
  const dir = (name: string) => { const result = path.join(root, name); fs.mkdirSync(result, { recursive: true }); return result; };
  const fakeClient = (extra: Record<string, unknown> = {}) => ({ listDirectory: vi.fn(async () => []), readFileChunk: vi.fn(async () => ({ base64Data: "", bytesRead: 0 })), writeFileChunk: vi.fn(async () => ({})), deleteRemotePath: vi.fn(async () => ({})), createDirectory: vi.fn(async () => ({})), ...extra });

  it("applies global and sticky exclude patterns to every path, not every other one", async () => {
    const names = ["config/a.toml", "config/b.toml", "config/c.toml", "config/d.toml"];
    for (const pattern of [/^config\//g, /^config\//y, /^config\//]) expect(names.map(name => isExcludedPath(name, [pattern]))).toEqual([true, true, true, true]);
    const source = dir("source"), target = dir("target/config"); fs.writeFileSync(path.join(source, "mod.jar"), "mod");
    for (const name of ["a", "b", "c", "d"]) fs.writeFileSync(path.join(target, `${name}.toml`), name);
    const result = await new DeltaSyncEngine().syncDirectories(source, path.dirname(target), { excludePatterns: [/^config\//g] });
    expect(result.plan.toDelete).toEqual([]); expect(fs.readdirSync(target).sort()).toEqual(["a.toml", "b.toml", "c.toml", "d.toml"]);
  });

  it("lists a nested upload's parent with the same normalised path as every other remote call", async () => {
    const client = fakeClient(); const file = path.join(root, "f.jar"); fs.writeFileSync(file, "x");
    await new AmpFileManagerTransport({ client }).putFile(file, "mods/", "sub/f.jar");
    expect(client.listDirectory.mock.calls.map(call => (call as unknown[])[0])).toEqual(["mods", "mods/sub"]);
    expect(client.createDirectory.mock.calls.map(call => (call as unknown[])[0])).toEqual(["mods/sub"]);
    expect(client.writeFileChunk.mock.calls.map(call => (call as unknown[])[0])).toEqual(["mods/sub/f.jar"]);
  });

  it("serializes a standalone AMP client per API URL and leaves URL-less clients uncoordinated", () => {
    const apiUrl = "http://standalone-review.invalid";
    const release = new AmpFileManagerTransport({ client: fakeClient({ getApiUrl: () => apiUrl }) }).acquireOperation();
    try { expect(() => acquireInstanceOperation(apiUrl, "standalone")).toThrow(/locked/i); } finally { release(); }
    acquireInstanceOperation(apiUrl, "standalone")();
    const unmanaged = new AmpFileManagerTransport({ client: fakeClient(), instanceId: "instance" });
    const first = unmanaged.acquireOperation(), second = unmanaged.acquireOperation(); first(); second();
  });

  describe("profile preflight", () => {
    const profile = (paths: Record<string, unknown>) => ({ profileName: "p", displayName: "p", gameFamily: "minecraft" as const, enabled: true, transport: "amp" as const, amp: { apiUrl: "https://amp.invalid", instanceId: "abc" }, paths });
    const pathsCheck = (paths: Record<string, unknown>) => profilePreflight(profile(paths)).find(check => check.name === "paths")!;

    it("treats remote paths that differ only by case as overlapping", () => {
      const staging = dir("staging"), backups = dir("backups");
      expect(pathsCheck({ localStagingMods: staging, remoteMods: "Minecraft/mods", remoteSavePath: "minecraft/Mods/world", localBackupDir: backups })).toMatchObject({ ok: false, message: expect.stringMatching(/disjoint/) });
      expect(pathsCheck({ localStagingMods: staging, remoteMods: "/Minecraft/MODS/", remoteSavePath: "minecraft/mods", localBackupDir: backups }).ok).toBe(false);
      expect(pathsCheck({ localStagingMods: staging, remoteMods: "Minecraft/mods", remoteSavePath: "Minecraft/mods-world", localBackupDir: backups }).ok).toBe(true);
      expect([remotePathsOverlap("a/b", "A/B/c"), remotePathsOverlap("A", "a"), remotePathsOverlap("a/b", "a/bc"), remotePathsOverlap("mods", "world")]).toEqual([true, true, false, false]);
    });

    it("reports the missing backup directory instead of an unrelated working-directory error", () => {
      vi.spyOn(process, "cwd").mockReturnValue(path.parse(root).root);
      expect(pathsCheck({ localStagingMods: dir("staging"), remoteMods: "mods" })).toEqual({ name: "paths", ok: false, message: "AMP deployments require a local backup directory" });
    });
  });

  describe("ProfileManager", () => {
    it("loads a profile store saved with a UTF-8 byte-order mark", () => {
      const file = path.join(root, "server_profiles.json");
      fs.writeFileSync(file, `\uFEFF${JSON.stringify({ activeProfile: "a", profiles: { a: { enabled: true, paths: { remoteMods: "mods" } } } })}`);
      const manager = new ProfileManager({ configFilePath: file, scriptRoot: root });
      expect(manager.listProfiles().map(item => item.profileName)).toEqual(["a"]); expect(manager.getActiveProfile()?.paths.remoteMods).toBe("mods");
    });

    it("substitutes a script root containing '$' literally", () => {
      const manager = new ProfileManager({ configFilePath: path.join(root, "none.json"), scriptRoot: root });
      for (const scriptRoot of ["C:\\srv\\a$$b", "C:\\srv\\$&x", "C:\\srv\\$'x", "C:\\srv\\$`x", "\\\\nas\\c$\\scripts"]) {
        expect(manager.expandPathString("$SCRIPTROOT/mods", { scriptRoot })).toBe(`${scriptRoot}/mods`);
        expect(manager.expandPathString("%SCRIPTROOT%/a/${SCRIPTROOT}", { scriptRoot })).toBe(`${scriptRoot}/a/${scriptRoot}`);
      }
    });

    it("carries a legacy sftp.hostname into sftp.host and keeps it through AMP discovery", () => {
      const file = path.join(root, "legacy.json");
      fs.writeFileSync(file, JSON.stringify({ activeProfile: "prod", profiles: { prod: { displayName: "Prod", enabled: true, sftp: { hostname: "world.example.invalid", port: 2230, username: "u" }, amp: { apiUrl: "https://amp.invalid", instanceId: "id-1" }, paths: { remoteMods: "mods" } } } }));
      const manager = new ProfileManager({ configFilePath: file, scriptRoot: root });
      expect(manager.getProfile("prod")?.sftp).toEqual({ host: "world.example.invalid", port: 2230, username: "u" });
      const [discovered] = manager.discoverProfilesFromAmpInstances([{ instanceId: "id-1", instanceName: "X01", friendlyName: "X", module: "Minecraft", ip: "0.0.0.0", port: 25565, running: true }], { apiUrl: "https://amp.invalid" });
      expect(discovered.sftp?.host).toBe("world.example.invalid"); expect(discovered.healthProbe?.host).toBe("world.example.invalid");
      expect(manager.normalizeRawProfile("x", { sftp: { host: "kept.invalid", hostname: "ignored.invalid", port: 22, username: "u" }, paths: {} }).sftp).toEqual({ host: "kept.invalid", port: 22, username: "u" });
    });
  });
});
