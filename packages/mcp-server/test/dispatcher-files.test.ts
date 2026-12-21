import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { syncBuiltinESMExports } from "node:module";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AmpMcpDispatcher } from "../src/index.js";
import { orchestratorMod } from "../src/workspace-loader.js";
import { fakeAmp, localProfile, mk, writeProfiles, type FixtureProfile } from "./review-helpers.js";

describe("dispatcher file, backup and deployment boundaries", () => {
  let root: string, profiles: string, app: AmpMcpDispatcher, sample: FixtureProfile, calls: string[];
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "amp-dispatch-files-"));
    profiles = path.join(root, "profiles.json");
    vi.stubEnv("AMP_STATE_DIR", path.join(root, "state"));
    vi.stubEnv("AMP_PROFILES_PATH", profiles);
    sample = localProfile(root, "sample");
    calls = [];
    app = new AmpMcpDispatcher({ ampClient: fakeAmp(calls) });
  });
  afterEach(() => {
    vi.restoreAllMocks();
    syncBuiltinESMExports();
    vi.unstubAllEnvs();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const call = (name: string, args: Record<string, unknown>) => app.callTool(name, args);
  const patch = (filePath = sample.config) => call("patch_config", { filePath, updates: { motd: "new" }, gameFamily: "generic-amp" });

  it("keeps an edit made during validation and creates no stale rollback record", async () => {
    const adapter = app.adapterRegistry.getAdapter("generic-amp");
    for (const file of [sample.config, path.join(root, "new.properties")]) {
      vi.spyOn(adapter, "validateConfig").mockImplementationOnce(async () => {
        fs.writeFileSync(file, "motd=external");
        return { valid: true, issues: [] } as never;
      });
      const result = await patch(file);
      expect(result.ok).toBe(false);
      expect(result.summary).toContain("changed during validation");
      expect(fs.readFileSync(file, "utf8")).toBe("motd=external");
    }
    expect(app.actionLedger.getHistory({ type: "config_patch" })).toEqual([]);
  });

  it("never quotes parser or adapter failures and retains advisory diagnostics", async () => {
    const adapter = app.adapterRegistry.getAdapter("generic-amp");
    vi.spyOn(app.configEngine, "patch").mockImplementationOnce(() => { throw "private fixture"; });
    vi.spyOn(adapter, "validateConfig")
      .mockRejectedValueOnce(new Error("private fixture"))
      .mockResolvedValueOnce({ valid: true, issues: [{ key: "motd", severity: "Low", message: "private fixture" }] } as never);
    for (const expected of ["patch rejected", "validation failed", "Patched"]) {
      const result = await patch();
      expect(result.summary).toContain(expected);
      expect(JSON.stringify(result)).not.toContain("private fixture");
    }
    expect(fs.readFileSync(sample.config, "utf8")).toContain("motd=new");
  });

  it("declines rollback through both routes when an atomic config write failed before install", async () => {
    const original = fs.renameSync;
    vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
      if (String(to) === sample.config) throw new Error("busy file");
      original(from, to);
    });
    syncBuiltinESMExports();
    const failed = await patch();
    expect(failed.summary).toContain("busy file");
    vi.restoreAllMocks();
    syncBuiltinESMExports();
    const [entry] = app.actionLedger.getHistory({ type: "config_patch" });
    expect(entry).toMatchObject({ status: "failure", details: { applied: false } });
    fs.writeFileSync(sample.config, "motd=later");
    for (const dryRun of [true, false]) {
      const rollback = await call("rollback_action", { actionId: entry.actionId, dryRun });
      expect(rollback.ok).toBe(false);
      expect(rollback.summary).toContain("never installed");
    }
    expect(fs.readFileSync(sample.config, "utf8")).toBe("motd=later");
  });

  it("uses the local backup default and declines corrupt or incomplete evidence in both restore modes", async () => {
    const result = await app.callTool<{ manifest: { archivePath: string; description: string } }>("backup_save", {
      sourcePath: sample.save, description: "before upgrade",
    });
    expect(result.data.manifest.description).toBe("before upgrade");
    const backupIdOrPath = result.data.manifest.archivePath;
    fs.writeFileSync(backupIdOrPath, "changed");
    const targetPath = path.join(root, "restore");
    for (const dryRun of [false, true]) {
      const restore = await call("restore_save", { backupIdOrPath, targetPath, dryRun });
      expect(restore.ok).toBe(false);
      expect(restore.summary).toContain("integrity verification failed");
    }
    vi.spyOn(app.saveBackupManager, "verifyBackupIntegrity").mockResolvedValueOnce({ valid: true, errors: [] } as never);
    expect((await call("restore_save", { backupIdOrPath, targetPath })).ok).toBe(false);
    expect(fs.existsSync(targetPath)).toBe(false);
  });

  it("requires an AMP destination instance and never proposes applying a failed sync preview", async () => {
    const args = { sourceDir: sample.staging, targetDir: sample.mods, dryRun: true };
    const absent = await call("sync_files", { ...args, useAmpFileManager: true });
    expect(absent.summary).toContain("requires instanceId");
    vi.spyOn(app.deltaSyncEngine, "syncDirectories").mockResolvedValueOnce({
      success: false, plan: { toUpload: [], toDelete: [], toUpdate: [], unchangedCount: 0 }, errors: ["inventory failed"],
    } as never);
    const failed = await call("sync_files", args);
    expect(failed.ok).toBe(false);
    expect(failed.warnings).toContain("inventory failed");
    expect(failed.nextSuggestedActions?.length ?? 0).toBe(0);
    expect(calls).toEqual([]);
  });

  it("tracks staging ownership and unavailable update registries without initiating requests", async () => {
    const minimal = { ...sample.profile, paths: { localStagingMods: sample.staging, remoteSavePath: sample.save } };
    const remote = { ...sample.profile, profileName: "remote", transport: "amp" as const, paths: {} };
    writeProfiles(profiles, [remote, minimal]);
    app = new AmpMcpDispatcher();
    const adapter = app.adapterRegistry.getAdapter("generic-amp");
    Object.defineProperty(adapter, "checkModUpdates", { value: undefined, configurable: true });
    const updates = await call("check_mod_updates", { modsDir: sample.staging, gameVersion: "2", mods: [{ id: "pack", version: "1" }] });
    expect(updates.data).toMatchObject({ gameVersion: "2", notCheckedCount: 1, verifiedCount: 0 });
    expect(updates.warnings?.[0]).toContain("no update registry");
    expect(updates.nextSuggestedActions?.[0]).toMatchObject({ tool: "backup_save", suggestedArgs: { sourcePath: sample.save } });
    expect((await call("check_mod_updates", {})).data).toMatchObject({ checkedCount: 0 });
    expect((await call("cross_version_check", { modsDir: sample.staging })).ok).toBe(true);
    const args = { modsDir: sample.staging, dryRun: true, instanceId: "unit" };
    const preview = await call("resolve_conflicts", args);
    expect(preview.nextSuggestedActions?.[0].suggestedArgs).toMatchObject({ instanceId: "unit", dryRun: false });
    const inside = path.join(sample.staging, "CONFLICTS");
    expect((await call("resolve_conflicts", { ...args, quarantineDir: inside })).ok).toBe(true);
    vi.spyOn(adapter, "resolveConflicts").mockRejectedValueOnce(new Error("nothing moved"));
    const failure = await call("resolve_conflicts", { modsDir: sample.staging });
    expect(failure.summary).toContain("nothing moved");
    expect(failure.actionId).toBeUndefined();
    expect(calls).toEqual([]);
  });

  it("keeps other profile targets and canonical controller identities protected during overrides", async () => {
    const managed = localProfile(root, "managed", "owned");
    const bare = { ...sample.profile, paths: { localStagingMods: sample.staging } };
    const remote = { ...sample.profile, profileName: "remote", transport: "amp" as const, paths: {} };
    writeProfiles(profiles, [bare, remote, managed.profile]);
    app = new AmpMcpDispatcher({ ampClient: fakeAmp(calls) });
    const profileName = sample.profile.profileName;
    const target = await call("deploy_pipeline", { profileName, remoteModsDir: managed.mods, dryRun: true });
    expect(target.summary).toContain("overlaps");
    const result = await call("deploy_pipeline", { profileName, savePath: managed.save });
    expect(result.summary).toContain("overlaps");
    const profile = { ...sample.profile, amp: { instanceId: "owned", apiUrl: "http://FIXTURE.INVALID.:80" } };
    const borrowed = await call("deploy_pipeline", { profile, dryRun: true });
    expect(borrowed.summary).toContain("belongs to configured profile");
    for (const apiUrl of ["http://.", "invalid"]) {
      const entry = await call("deploy_pipeline", { profile: { ...profile, amp: { instanceId: "owned", apiUrl } }, dryRun: true });
      expect(entry.summary).toContain("belongs to configured profile");
    }
    expect(calls).toEqual([]);
  });

  it("previews an inferred folder pair and reports missing inline paths without an unrelated suggestion", async () => {
    const args = { stagingModsDir: sample.staging, remoteModsDir: sample.mods, transport: "local", autoResolveConflicts: false, conflictPolicy: "keep_newest", dryRun: true };
    const preview = await call("deploy_pipeline", args);
    expect(preview.ok, preview.summary).toBe(true);
    expect(preview.data).toMatchObject({ dryRun: true, gameFamily: "minecraft" });
    const profile = { ...sample.profile, paths: {} };
    const invalid = await call("deploy_pipeline", { profile, dryRun: true });
    expect(invalid.ok).toBe(false);
    expect(invalid.nextSuggestedActions?.[0].suggestedArgs).toEqual({ gameFamily: "generic-amp" });
    const malformed = await call("deploy_pipeline", { profile: { ...profile, paths: { configFiles: [123] } } });
    expect(malformed.summary).toContain("must contain only paths");
    const unbound = await call("deploy_pipeline", { ...args, transport: "amp" });
    expect(unbound.ok).toBe(false);
    expect(unbound.nextSuggestedActions?.[0].suggestedArgs).toMatchObject({ modsDir: sample.staging });
    expect(calls).toEqual([]);
  });

  it("reports runtime evidence only for the current operation and requires a signature", async () => {
    const { profile, staging } = localProfile(root, "runtime", "test-manager");
    profile.purpose = "staging";
    profile.healthProbe = { host: "localhost", port: 25565, protocol: "tcp" };
    writeProfiles(profiles, [profile]);
    app = new AmpMcpDispatcher({ ampClient: fakeAmp(calls) });
    fs.writeFileSync(path.join(staging, "example.zip"), "sample");
    const args = { mode: "runtime", profileName: "runtime", gameFamily: "generic-amp", modsDir: staging, candidateFiles: ["example.zip"] };
    const noSignature = await call("bisect_crashing_mods", { ...args, dryRun: true });
    expect(noSignature.summary).toContain("crashSignature");
    const plan = await call("bisect_crashing_mods", { ...args, crashSignature: "fixture", dryRun: true });
    expect(plan.ok, plan.summary).toBe(true);
    expect(plan.actionId).toBeUndefined();
    const run = vi.spyOn(orchestratorMod.AmpRuntimeBisector.prototype, "run").mockImplementationOnce(async () => {
      app.actionLedger.recordAction({ actionId: "own", type: "test", description: "runtime", status: "success" });
      return { evidence: "runtime", totalTested: 1, culpritFiles: ["example.zip"], iterations: [] } as never;
    });
    const result = await call("bisect_crashing_mods", { ...args, crashSignature: "fixture" });
    expect(run).toHaveBeenCalledWith(expect.objectContaining({ crashSignature: "fixture", candidateFiles: ["example.zip"] }));
    expect(result.actionId).toBe("own");
    expect(result.nextSuggestedActions?.[0].suggestedArgs?.dryRun).toBe(true);
    expect(calls).toEqual([]);
  });

  it("uses direct files and supplied hints when an adapter scan cannot map an ID", async () => {
    const modsDir = mk(root, "packs");
    fs.writeFileSync(path.join(modsDir, "present.zip"), "sample");
    vi.spyOn(app.adapterRegistry.getAdapter("generic-amp"), "detectConflicts").mockRejectedValueOnce(new Error("unreadable metadata"));
    const result = await call("bisect_crashing_mods", { modsDir, gameFamily: "generic-amp", suspectMods: ["absent"], crashingModHint: "present", dryRun: true });
    expect(result.data).toMatchObject({ unresolvedSuspects: ["absent"] });
    expect(result.warnings?.[0]).toContain("absent");
  });

  it("refuses malformed owner addresses and unsafe target identities before preview or apply", async () => {
    const invalid = localProfile(root, "unbound", "owner");
    invalid.profile.amp!.apiUrl = "broken-address";
    writeProfiles(profiles, [invalid.profile]);
    app = new AmpMcpDispatcher({ ampClient: fakeAmp(calls) });
    for (const dryRun of [true, false]) {
      const args = { filePath: invalid.config, updates: { motd: "new" }, dryRun };
      const result = await call("patch_config", args);
      expect(result.ok).toBe(false);
      expect(result.summary).toContain("does not name a usable AMP controller");
      expect(JSON.stringify(result)).not.toContain("broken-address");
    }
    expect(fs.readFileSync(invalid.config, "utf8")).toContain("motd=Original");
    const preview = await call("patch_config", { filePath: path.join(root, "bad\0path"), updates: {}, dryRun: true });
    expect(preview.ok).toBe(false);
    expect(calls).toEqual([]);
  });

  it("omits unusable profile paths from suggestions while preserving usable bindings", async () => {
    const unusable = path.join(root, "stale\0entry");
    const invalid = { ...sample.profile, profileName: "invalid", paths: { localStagingMods: unusable, remoteMods: unusable } };
    writeProfiles(profiles, [invalid, sample.profile]);
    app = new AmpMcpDispatcher();
    const report = await call("detect_conflicts", { modsDir: sample.staging });
    expect(report.ok, report.summary).toBe(true);
    expect(report.nextSuggestedActions?.[0].suggestedArgs).toMatchObject({ profileName: "sample" });
    const patchPlan = await call("patch_config", { filePath: sample.config, updates: { motd: "new" }, dryRun: true });
    expect(patchPlan.ok, patchPlan.summary).toBe(true);
    const lookup = await call("check_mod_updates", { modsDir: unusable, mods: [], gameFamily: "generic-amp" });
    expect(lookup.nextSuggestedActions?.some(step => step.tool === "backup_save")).toBeFalsy();
  });

  it("handles missing validator diagnostics without offering a meaningless zero-issue patch", async () => {
    vi.spyOn(app.adapterRegistry.getAdapter("generic-amp"), "validateConfig")
      .mockResolvedValueOnce({ valid: false, parsedData: {}, issues: [] } as never);
    const result = await call("inspect_config", { filePath: sample.config, gameFamily: "generic-amp" });
    expect(result.data).toMatchObject({ valid: false, issues: [] });
    expect(result.summary).toContain("failed validation");
    expect(result.nextSuggestedActions).toEqual([]);
  });

  it("resolves provided IDs from a mod bundle and reports update registry failures", async () => {
    const modsDir = sample.mods, filePath = path.join(modsDir, "bundle.zip");
    fs.writeFileSync(filePath, "fixture");
    const adapter = app.adapterRegistry.getAdapter("generic-amp");
    vi.spyOn(adapter, "detectConflicts").mockResolvedValueOnce({ mods: [
      { id: "bundle", filePath, providedMods: [{ id: "unrelated" }, { id: "Library" }] },
    ] } as never);
    const args = { gameFamily: adapter.id, modsDir };
    const report = await call("bisect_crashing_mods", { ...args, suspectMods: ["library"], dryRun: true });
    expect(report.data).toMatchObject({ unresolvedSuspects: [], totalCandidates: 1 });
    const lookup = vi.fn().mockRejectedValueOnce(new Error("registry unavailable"));
    Object.defineProperty(adapter, "checkModUpdates", { value: lookup, configurable: true });
    const failure = await call("check_mod_updates", { ...args, mods: [{ id: "bundle", version: "1" }] });
    expect(failure.ok).toBe(false);
    expect(failure.summary).toContain("registry unavailable");
    expect(lookup).toHaveBeenCalledTimes(1);
  });

  it("accepts an existing legacy configuration snapshot for rollback preview", async () => {
    const entry = app.actionLedger.recordAction({
      description: "legacy", type: "config_patch", status: "success",
      rollbackData: { type: "config_snapshot", targetPath: sample.config, backupPath: sample.config },
    });
    expect((await call("rollback_action", { actionId: entry.actionId, dryRun: true })).ok).toBe(true);
  });
});
