import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ConflictReport, ModConflict, ModOrPluginMetadata, ModUpdateResult } from "@amp-manager/types";
import { createAmpMcpServer } from "../src/index.js";
import { genericAmpAdapterMod } from "../src/workspace-loader.js";
import { fakeAmp, incompleteSuggestions, ledgerRows, localProfile, mk, writeProfiles, type FixtureProfile } from "./review-helpers.js";

const { createZipArchiveBuffer } = genericAmpAdapterMod;
const fabricJar = (id: string) => createZipArchiveBuffer({ "fabric.mod.json": JSON.stringify({ schemaVersion: 1, id, version: "1.0.0", name: id, environment: "*", depends: { minecraft: "~1.20.1" } }) });

describe("review (orchestrator/adapter contracts): recovery routing, running-server guard, update status, blocking severity", () => {
  let root: string, state: string, profilesFile: string, calls: string[], amp: { appState: string }, owned: FixtureProfile, plain: FixtureProfile;
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "amp-mcp-recovery-"));
    state = mk(root, "state"); vi.stubEnv("AMP_STATE_DIR", state); vi.stubEnv("AMP_API_URL", "");
    profilesFile = path.join(root, "profiles.json"); calls = []; amp = { appState: "Ready" };
    owned = localProfile(root, "owned", "inst-1"); plain = localProfile(root, "plain");
    writeProfiles(profilesFile, [owned.profile, plain.profile]);
  });
  afterEach(() => { vi.unstubAllEnvs(); fs.rmSync(root, { recursive: true, force: true }); });
  const server = () => createAmpMcpServer({ ampClient: fakeAmp(calls, amp), profilesFilePath: profilesFile });

  it("does not preview restoring a target containing the source archive", async () => {
    const mcp = server();
    fs.writeFileSync(path.join(plain.save, "level.dat"), "world");
    const backup = await mcp.callTool<{ manifest: { archivePath: string } }>("backup_save", { sourcePath: plain.save, backupDir: plain.backups });
    const archive = backup.data.manifest.archivePath;
    const result = await mcp.callTool("restore_save", { backupIdOrPath: archive, targetPath: plain.backups, dryRun: true });
    expect(result.ok).toBe(false);
    expect(result.summary).toMatch(/disjoint/);
    expect(fs.existsSync(archive)).toBe(true);
  });

  it("refuses a valid replacement archive in both rollback preview and actual save recovery", async () => {
    const mcp = server(), file = path.join(plain.save, "level.dat");
    const backup = () => mcp.callTool<{ manifest: { archivePath: string; backupId: string } }>("backup_save", { sourcePath: plain.save, backupDir: plain.backups });
    fs.writeFileSync(file, "the original save");
    const first = await backup();
    fs.writeFileSync(file, "later save");
    const second = await backup();
    fs.writeFileSync(file, "current world");
    const original = first.data.manifest;
    fs.copyFileSync(second.data.manifest.archivePath, original.archivePath);
    const sidecar = original.archivePath.replace(/\.tar\.gz$/, ".manifest.json");
    fs.writeFileSync(sidecar, JSON.stringify({ ...second.data.manifest, backupId: original.backupId, archivePath: original.archivePath }));
    const check = await mcp.callTool("restore_save", { backupIdOrPath: original.archivePath, targetPath: plain.save, dryRun: true });
    expect(check.ok, check.summary).toBe(true);
    for (const dryRun of [true, false]) {
      const result = await server().callTool("rollback_action", { actionId: first.actionId, dryRun });
      expect(result.ok).toBe(false);
      expect(result.summary).toMatch(/recorded save snapshot/);
      expect(fs.readFileSync(file, "utf8")).toBe("current world");
    }
    expect(ledgerRows(state).find(row => row.actionId === first.actionId)?.status).toBe("success");
    expect(calls).toEqual([]);
  });

  it("routes rollback_action for a local deployment to the pipeline's own recovery", async () => {
    const mcp = server();
    fs.writeFileSync(path.join(plain.mods, "old.zip"), createZipArchiveBuffer({ "readme.txt": "old" }));
    fs.writeFileSync(path.join(plain.staging, "new.zip"), createZipArchiveBuffer({ "readme.txt": "new" }));
    const deployed = await mcp.callTool("deploy_pipeline", { profileName: "plain", skipHealthProbe: true });
    expect(deployed.ok, deployed.summary).toBe(true);
    expect(fs.readdirSync(plain.mods)).toEqual(["new.zip"]);
    const journal = ledgerRows(state).find((row) => row.actionId === deployed.actionId)!;
    expect(journal).toMatchObject({ type: "deploy", details: { kind: "local_deployment" } });
    expect(journal.rollbackData).toBeUndefined(); // the ledger's own rollback could never have handled it

    const history = await mcp.callTool("get_action_history", { type: "deploy" });
    expect(history.nextSuggestedActions?.[0]).toMatchObject({ tool: "rollback_action", suggestedArgs: { actionId: deployed.actionId, dryRun: true } });
    const preview = await mcp.callTool("rollback_action", { actionId: deployed.actionId, dryRun: true });
    expect(preview.ok, preview.summary).toBe(true); expect(preview.summary).toContain("local-deployment recovery journal");
    expect(fs.readdirSync(plain.mods)).toEqual(["new.zip"]);

    const rolledBack = await mcp.callTool<{ success: boolean; restoredTargets: string[] }>("rollback_action", { actionId: deployed.actionId });
    expect(rolledBack.ok, rolledBack.summary).toBe(true);
    expect(rolledBack.data.restoredTargets).toHaveLength(1);
    expect(fs.readdirSync(plain.mods)).toEqual(["old.zip"]);
    const again = await mcp.callTool("rollback_action", { actionId: deployed.actionId, dryRun: true });
    expect(again.ok).toBe(false); expect(again.summary).toMatch(/already been rolled back/);
    expect((await mcp.callTool("rollback_action", { actionId: deployed.actionId })).ok).toBe(false);
  });

  /**
   * U5: rollback_action cannot pass `restoreSave`, so through MCP a completed deployment rolls back mods only,
   * while an interrupted one restores whatever it had started to change. The dry run and the description said
   * neither. Only wording changed: the assertions on files and calls pin the behaviour that was already there.
   */
  describe("U5: the dry run states what a deployment rollback restores", () => {
    type Preview = { message: string };
    const preview = (mcp: ReturnType<typeof server>, actionId: string) => mcp.callTool<Preview>("rollback_action", { actionId, dryRun: true });
    const seedLedger = (rows: Array<Record<string, unknown>>) => fs.writeFileSync(path.join(state, "action-history.json"), JSON.stringify(rows.map(row => ({ timestamp: new Date().toISOString(), type: "deploy", description: String(row.actionId), ...row }))));

    it("completed local deployment: mods only, save left alone, and the real call does exactly that", async () => {
      const mcp = server();
      fs.writeFileSync(path.join(plain.mods, "old.zip"), createZipArchiveBuffer({ "readme.txt": "old" }));
      fs.writeFileSync(path.join(plain.staging, "new.zip"), createZipArchiveBuffer({ "readme.txt": "new" }));
      const deployed = await mcp.callTool("deploy_pipeline", { profileName: "plain", skipHealthProbe: true });
      expect(deployed.ok, deployed.summary).toBe(true);
      fs.writeFileSync(path.join(plain.save, "level.dat"), "played-since");
      const previewed = await preview(mcp, deployed.actionId!);
      expect(previewed.ok, previewed.summary).toBe(true);
      for (const text of [previewed.summary, previewed.data.message]) {
        expect(text).toContain("this deployment completed, so only its mods directory is restored");
        expect(text).toContain("The save/world is left as it is now"); expect(text).toContain("restore_save");
        expect(text).not.toContain("AMP virtual directory");
      }
      expect(fs.readdirSync(plain.mods)).toEqual(["new.zip"]);
      const rolledBack = await mcp.callTool<{ restoredTargets: string[]; saveRestored: boolean }>("rollback_action", { actionId: deployed.actionId });
      expect(rolledBack.ok, rolledBack.summary).toBe(true);
      expect(rolledBack.data.saveRestored).toBe(false); expect(rolledBack.data.restoredTargets).toHaveLength(1);
      expect(fs.readdirSync(plain.mods)).toEqual(["old.zip"]);
      // Default save protection: play since the deployment is still there.
      expect(fs.readFileSync(path.join(plain.save, "level.dat"), "utf8")).toBe("played-since");
    });

    it("interrupted local deployment: every target it had started to change, the save included", async () => {
      const journal = (recovery: Array<Record<string, unknown>>) => ({ kind: "local_deployment", profile: plain.profile, wasRunning: false, recovery });
      seedLedger([
        { actionId: "dep-failed", status: "failure", details: journal([{ role: "staging", target: plain.staging, existed: true, mutated: false }, { role: "mods", target: plain.mods, existed: true, mutated: true }, { role: "save", target: plain.save, existed: true, mutated: true }]) },
        { actionId: "dep-pending", status: "pending", details: journal([{ role: "mods", target: plain.mods, existed: true, mutated: true }, { role: "save", target: plain.save, existed: true, mutated: false }]) },
      ]);
      const mcp = server();
      const failed = await preview(mcp, "dep-failed");
      expect(failed.ok, failed.summary).toBe(true);
      expect(failed.summary).toContain("this deployment did not complete, so every target it had started to change is returned to its pre-deployment state (mods, save); that includes the save/world.");
      // It must not promise that an interrupted rollback leaves the save untouched.
      expect(failed.summary).not.toContain("left as it is now"); expect(failed.summary).not.toContain("only its mods directory");
      const pending = await preview(mcp, "dep-pending");
      expect(pending.summary).toContain("(mods)."); expect(pending.summary).not.toContain("includes the save/world");
      expect(fs.readFileSync(path.join(plain.save, "level.dat"), "utf8")).toBe("world");
    });

    it("AMP deployment: completed, interrupted and resumed scopes, with no remote call and no claim that restore_save reaches AMP", async () => {
      const remote = { profileName: "remote", displayName: "remote", gameFamily: "generic-amp", enabled: true, transport: "amp", amp: { apiUrl: "http://fixture.invalid", instanceId: "inst-9" }, paths: { localStagingMods: plain.staging, remoteMods: "/mods/", remoteSavePath: "world", localBackupDir: plain.backups } };
      const item = (target: string, swapIntent: boolean) => ({ target, previous: `${target}.previous-a`, staged: `${target}.staged-a`, backup: { fileHashes: {}, totalFiles: 0 }, swapIntent });
      const journal = (extra: Record<string, unknown> = {}) => ({ transport: "amp", profile: remote, wasRunning: true, recovery: [item("mods", true), item("world", true), item("config", false)], stagingRecovery: { target: plain.staging, backup: { archivePath: path.join(plain.backups, "staging.tar.gz") } }, ...extra });
      seedLedger([
        { actionId: "amp-done", status: "success", instanceId: "inst-9", details: journal() },
        { actionId: "amp-failed", status: "failure", instanceId: "inst-9", details: journal() },
        { actionId: "amp-resumed-mods", status: "pending", instanceId: "inst-9", details: journal({ rollback: { scope: "mods", resume: true, completed: true } }) },
        { actionId: "amp-resumed-all", status: "pending", instanceId: "inst-9", details: journal({ rollback: { scope: "all", resume: false, completed: false } }) },
      ]);
      const mcp = server();
      const done = await preview(mcp, "amp-done");
      expect(done.ok, done.summary).toBe(true);
      expect(done.summary).toContain("this AMP deployment completed, so only its mods directory is put back from the retained sibling (mods).");
      expect(done.summary).toContain("Save/world directories are left as they are now");
      expect(done.summary).toContain("restore_save works on local or mounted paths only and cannot restore an AMP virtual directory");
      expect(done.summary).toContain("operator-led"); expect(done.summary).toContain("has not been verified against a live controller");
      expect(done.data.message).toContain("only its mods directory is put back");
      const failed = await preview(mcp, "amp-failed");
      expect(failed.summary).toContain("this AMP deployment did not complete, so every directory whose swap had started is put back from its retained sibling (mods, world); that includes save/world directories when they are among them, and local staging is restored from its snapshot.");
      expect(failed.summary).not.toContain("left as they are now");
      const resumedMods = await preview(mcp, "amp-resumed-mods");
      expect(resumedMods.summary).toContain("a rollback of this AMP deployment was already started and a retry keeps its recorded scope. Only its mods directory is put back from the retained sibling (mods).");
      const resumedAll = await preview(mcp, "amp-resumed-all");
      expect(resumedAll.summary).toContain("a retry keeps its recorded scope. Every directory whose swap had started is put back from its retained sibling (mods, world)");
      // A preview reads the ledger only: nothing was stopped, started, listed or renamed on the instance.
      expect(calls).toEqual([]);
    });

    it("leaves other rollbacks' previews as they were and publishes the scope in the tool description and the generated reference", async () => {
      const mcp = server();
      amp.appState = "Stopped";
      const backup = await mcp.callTool("backup_save", { sourcePath: plain.save, backupDir: plain.backups });
      const plainPreview = await preview(mcp, backup.actionId!);
      expect(plainPreview.ok, plainPreview.summary).toBe(true);
      expect(plainPreview.summary).toBe(`[Dry Run] Would roll back action '${backup.actionId}' (backup: save_backup).`); expect(plainPreview.data.message).not.toContain("Scope:");
      const tools = mcp.listTools(), description = (name: string) => tools.find(tool => tool.name === name)!.description;
      expect(description("rollback_action")).toContain("a completed deployment gets only its mods directory back and its save/world is left as it is now");
      expect(description("rollback_action")).toContain("an interrupted or failed deployment gets back every target it had started to change, which can include the save/world");
      expect(description("rollback_action")).toContain("restore_save cannot restore an AMP virtual directory");
      expect(description("restore_save")).toContain("targetPath is a local or mounted path");
      const rollback = tools.find(tool => tool.name === "rollback_action")!;
      expect(Object.keys((rollback.inputSchema as { properties: Record<string, unknown> }).properties).sort()).toEqual(["actionId", "dryRun"]); // no restoreSave flag
      const reference = fs.readFileSync(new URL("../../../docs/MCP_TOOLS_REFERENCE.md", import.meta.url), "utf8");
      for (const name of ["rollback_action", "restore_save"]) expect(reference, name).toContain(description(name));
    });
  });

  it("previews a local deployment of an AMP-bound profile as unrecoverable without an AMP client", async () => {
    fs.writeFileSync(path.join(state, "action-history.json"), JSON.stringify([{
      actionId: "dep-1", timestamp: new Date().toISOString(), type: "deploy", status: "success", description: "Deployed owned",
      details: { kind: "local_deployment", profile: owned.profile, wasRunning: true, instanceId: "inst-1", recovery: [{ role: "mods", target: owned.mods, existed: true, mutated: true }] },
    }, {
      actionId: "dep-2", timestamp: new Date().toISOString(), type: "deploy", status: "failure", description: "Failed before changing anything",
      details: { kind: "local_deployment", profile: plain.profile, wasRunning: false, recovery: [{ role: "mods", target: plain.mods, existed: true, mutated: false }] },
    }]));
    const noClient = createAmpMcpServer({ profilesFilePath: profilesFile });
    const unmanaged = await noClient.callTool("rollback_action", { actionId: "dep-1", dryRun: true });
    expect(unmanaged.ok).toBe(false); expect(unmanaged.summary).toContain("requires an AMP client");
    const untouched = await noClient.callTool("rollback_action", { actionId: "dep-2", dryRun: true });
    expect(untouched.ok).toBe(false); expect(untouched.summary).toContain("no changed target to restore");
    expect((await noClient.callTool("get_action_history", {})).nextSuggestedActions?.map((action) => action.tool)).not.toContain("rollback_action");
    expect((await server().callTool("rollback_action", { actionId: "dep-1", dryRun: true })).ok).toBe(true);
  });

  it("refuses to restore a profile's save while its AMP instance is running", async () => {
    const mcp = server();
    amp.appState = "Stopped";
    const backup = await mcp.callTool<{ manifest: { archivePath: string } }>("backup_save", { sourcePath: owned.save, backupDir: owned.backups });
    expect(backup.ok, backup.summary).toBe(true);
    fs.writeFileSync(path.join(owned.save, "level.dat"), "played-since");
    const restoreArgs = { backupIdOrPath: backup.data.manifest.archivePath, targetPath: owned.save };

    for (const running of ["Ready", "Starting", "Stopping", "Sleeping"]) {
      amp.appState = running;
      const restore = await mcp.callTool("restore_save", restoreArgs);
      expect(restore.ok, running).toBe(false); expect(restore.summary).toContain(`is ${running}`); expect(restore.summary).toContain("must be Stopped");
      const rollback = await mcp.callTool("rollback_action", { actionId: backup.actionId });
      expect(rollback.ok, running).toBe(false); expect(rollback.summary).toContain("must be Stopped");
    }
    expect(fs.readFileSync(path.join(owned.save, "level.dat"), "utf8")).toBe("played-since");
    expect(calls.filter((call) => /^(stop|start)Instance/.test(call))).toEqual([]); // the tool reports; it does not stop the server itself

    // Previews still verify the backup, and say what has to happen first.
    amp.appState = "Ready";
    for (const preview of [await mcp.callTool("restore_save", { ...restoreArgs, dryRun: true }), await mcp.callTool("rollback_action", { actionId: backup.actionId, dryRun: true })]) {
      expect(preview.ok, preview.summary).toBe(true);
      expect(preview.warnings?.join(" ")).toContain("must be Stopped");
      expect(preview.nextSuggestedActions?.[0]).toMatchObject({ tool: "amp_control_instance", suggestedArgs: { instanceId: "inst-1", action: "stop", dryRun: true } });
      expect(incompleteSuggestions(preview, mcp.listTools())).toEqual([]);
    }

    // A save that belongs to no AMP-bound profile is not subject to the check.
    const loose = mk(root, "loose-world"); fs.writeFileSync(path.join(loose, "level.dat"), "w");
    const looseBackup = await mcp.callTool<{ manifest: { archivePath: string } }>("backup_save", { sourcePath: loose, backupDir: mk(root, "loose-backups") });
    expect((await mcp.callTool("restore_save", { backupIdOrPath: looseBackup.data.manifest.archivePath, targetPath: loose })).ok).toBe(true);

    for (const down of ["Failed", "Stopped"]) {
      amp.appState = down;
      fs.writeFileSync(path.join(owned.save, "level.dat"), "played-since");
      const restore = await mcp.callTool("restore_save", restoreArgs);
      expect(restore.ok, `${down}: ${restore.summary}`).toBe(true);
      expect(fs.readFileSync(path.join(owned.save, "level.dat"), "utf8")).toBe("world");
    }
    fs.writeFileSync(path.join(owned.save, "level.dat"), "played-since");
    const rolledBack = await mcp.callTool("rollback_action", { actionId: backup.actionId });
    expect(rolledBack.ok, rolledBack.summary).toBe(true);
    expect(fs.readFileSync(path.join(owned.save, "level.dat"), "utf8")).toBe("world");
  });

  /**
   * An instance ID is unique only within one controller. The guard above asks the configured client about the
   * owning profile's instance, so the client has to be talking to the controller that profile names. These
   * fixtures use in-memory clients and temporary directories only; the fixture tree is hashed before and after
   * every refused call, and the two functions that replace a save are watched.
   */
  describe("save-state guard is bound to the owning profile's AMP controller", () => {
    const CONTROLLER_A = "https://controller-a.invalid:8443/amp";
    const CANARY = "s3cr3t-canary-value";
    type Backup = { manifest: { archivePath: string } };
    /** Every directory and file under `dir` with size, mtime and content hash: any write, rename or delete changes it. */
    const tree = (dir: string): Record<string, string> => {
      const seen: Record<string, string> = {};
      const walk = (current: string): void => {
        for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
          const full = path.join(current, entry.name);
          if (entry.isDirectory()) { seen[full] = "dir"; walk(full); continue; }
          const stat = fs.statSync(full);
          seen[full] = `${stat.size}:${stat.mtimeMs}:${crypto.createHash("sha256").update(fs.readFileSync(full)).digest("hex")}`;
        }
      };
      walk(dir);
      return seen;
    };
    /** Rewrites the profile store so that `owned` (instance 'inst-1') names `apiUrl` as its controller. */
    const bind = (apiUrl: string, extra: Array<typeof owned.profile> = []) => writeProfiles(profilesFile, [{ ...owned.profile, amp: { apiUrl, instanceId: "inst-1" } }, plain.profile, ...extra]);
    /** A server whose in-memory client says it talks to `apiUrl` (or states no URL at all) and logs every call. */
    const serverOn = (apiUrl: string | undefined) => {
      const mcp = createAmpMcpServer({ ampClient: fakeAmp(calls, amp, { getApiUrl: apiUrl === undefined ? undefined : () => apiUrl }), profilesFilePath: profilesFile });
      return { mcp, restoreBackup: vi.spyOn(mcp.dispatcher.saveBackupManager, "restoreBackup"), ledgerRollback: vi.spyOn(mcp.dispatcher.actionLedger, "rollbackAction") };
    };
    /** Backs `owned` up through a server with no AMP client, then lets the world move on. */
    const backedUpAndPlayed = async () => {
      const backup = await createAmpMcpServer({ profilesFilePath: profilesFile }).callTool<Backup>("backup_save", { sourcePath: owned.save, backupDir: owned.backups });
      expect(backup.ok, backup.summary).toBe(true);
      fs.writeFileSync(path.join(owned.save, "level.dat"), "played-since");
      return { actionId: backup.actionId!, restoreArgs: { backupIdOrPath: backup.data.manifest.archivePath, targetPath: owned.save } };
    };

    it("refuses restore and rollback when the client's controller only shares the instance ID, and changes nothing", async () => {
      bind(CONTROLLER_A);
      const { actionId, restoreArgs } = await backedUpAndPlayed();
      const before = tree(path.join(root, "owned"));
      // Controller B has an 'inst-1' of its own, and it is Stopped: the answer that must never be asked for.
      amp.appState = "Stopped";
      // Embedded credentials are not identity; a query or fragment is refused on its own account (next tests).
      const { mcp, restoreBackup, ledgerRollback } = serverOn(`https://operator:${CANARY}@controller-b.invalid:8443/amp/`);

      for (const [tool, args] of [
        ["restore_save", restoreArgs], ["restore_save", { ...restoreArgs, dryRun: true }],
        ["rollback_action", { actionId }], ["rollback_action", { actionId, dryRun: true }],
      ] as const) {
        const refused = await mcp.callTool(tool, args);
        const label = `${tool} ${JSON.stringify(args)}`;
        expect(refused.ok, label).toBe(false);
        expect(refused.summary, label).toContain("Profile 'owned' is bound to a different AMP controller than the configured AMP client");
        expect(refused.summary, label).toContain("AMP instance 'inst-1'");
        expect(refused.summary, label).toContain("No instance was queried or stopped");
        // Neither controller's address nor anything embedded in a URL is repeated.
        const outward = JSON.stringify(refused);
        for (const hidden of [CANARY, "controller-a", "controller-b", "operator"]) expect(outward, `${label}: ${hidden}`).not.toContain(hidden);
        // No stop is proposed: 'inst-1' on the client's controller is a different server.
        expect(refused.nextSuggestedActions?.map((action) => action.tool), label).not.toContain("amp_control_instance");
        expect(tree(path.join(root, "owned")), label).toEqual(before);
      }
      expect(calls).toEqual([]); // not even a status query reached the wrong controller
      expect(restoreBackup).not.toHaveBeenCalled(); expect(ledgerRollback).not.toHaveBeenCalled();
      expect(fs.readFileSync(path.join(owned.save, "level.dat"), "utf8")).toBe("played-since");
      expect(ledgerRows(state).find((row) => row.actionId === actionId)?.status).toBe("success"); // the backup is still there to roll back

      // A save that no AMP-bound profile owns has no instance to bind, whichever controller the client is on.
      const plainBackup = await mcp.callTool<Backup>("backup_save", { sourcePath: plain.save, backupDir: plain.backups });
      fs.writeFileSync(path.join(plain.save, "level.dat"), "played-since");
      const plainRestore = await mcp.callTool("restore_save", { backupIdOrPath: plainBackup.data.manifest.archivePath, targetPath: plain.save });
      expect(plainRestore.ok, plainRestore.summary).toBe(true);
      expect(fs.readFileSync(path.join(plain.save, "level.dat"), "utf8")).toBe("world");
      expect(calls).toEqual([]);
    });

    it("refuses on any difference in scheme, host, port or path prefix, and when either side states no usable controller", async () => {
      bind(CONTROLLER_A);
      const { actionId, restoreArgs } = await backedUpAndPlayed();
      const before = tree(path.join(root, "owned"));
      amp.appState = "Stopped";
      const refusals = async (clientUrl: string | undefined, reason: string, label: string) => {
        const { mcp, restoreBackup, ledgerRollback } = serverOn(clientUrl);
        for (const args of [restoreArgs, { ...restoreArgs, dryRun: true }]) {
          const restore = await mcp.callTool("restore_save", args);
          expect(restore.ok, label).toBe(false); expect(restore.summary, label).toContain(reason);
        }
        // The rollback is refused as well; a client URL that cannot be parsed is already rejected when its lock is keyed.
        for (const args of [{ actionId }, { actionId, dryRun: true }]) expect((await mcp.callTool("rollback_action", args)).ok, label).toBe(false);
        expect(calls, label).toEqual([]);
        expect(restoreBackup, label).not.toHaveBeenCalled(); expect(ledgerRollback, label).not.toHaveBeenCalled();
        expect(tree(path.join(root, "owned")), label).toEqual(before);
      };

      const different = "Profile 'owned' is bound to a different AMP controller than the configured AMP client";
      await refusals("http://controller-a.invalid:8443/amp", different, "scheme");
      await refusals("https://controller-a.invalid.example:8443/amp", different, "host");
      await refusals("https://controller-a.invalid:9443/amp", different, "port");
      await refusals("https://controller-a.invalid/amp", different, "default port");
      await refusals("https://controller-a.invalid:8443/other", different, "path prefix");
      await refusals("https://controller-a.invalid:8443", different, "no path prefix");
      await refusals("https://controller-a.invalid:8443/AMP", different, "path case");
      const unstated = "The configured AMP client does not report a usable controller URL";
      await refusals(undefined, unstated, "client without getApiUrl");
      await refusals("", unstated, "empty client URL");
      await refusals("ftp://controller-a.invalid:8443/amp", unstated, "non-HTTP client URL");

      // The profile's side: a controller it does not name usably cannot be matched either.
      bind("controller-a.invalid:8443/amp");
      await refusals(CONTROLLER_A, "Profile 'owned' does not name a usable AMP controller URL", "profile URL without a scheme");
    });

    /**
     * The AMP client appends its API path to the URL as written, so a query or fragment swallows that path and
     * the request goes somewhere else than the URL compared here. Such a URL names no controller on either
     * side, and it is refused, not compared with the component dropped. Same host, port and path throughout:
     * only the query or fragment differs, and the client would answer 'Stopped' if it were asked.
     *
     * What the sentinel covers: the controller call log, the two functions that replace a save, the ledger row
     * of the backup, and size, mtime and content of every file under the profile's own fixture tree (staging,
     * mods, save, backups, config). It does not watch operation locks, request-ledger entries or log output
     * outside that tree, and reading the backup to verify it is not a mutation and is not counted.
     */
    it("refuses a controller URL that carries a query or fragment on either side, for real and dry-run restore and rollback", async () => {
      bind(CONTROLLER_A);
      const { actionId, restoreArgs } = await backedUpAndPlayed();
      const before = tree(path.join(root, "owned"));
      amp.appState = "Stopped";
      const usable = "(an absolute HTTP(S) URL without a query or fragment)";
      const clientUnusable = `The configured AMP client does not report a usable controller URL ${usable}`;
      const profileUnusable = (name: string) => `Profile '${name}' does not name a usable AMP controller URL ${usable}`;
      const shadow = (apiUrl: string) => ({ ...owned.profile, profileName: "shadow", displayName: "shadow", amp: { apiUrl, instanceId: "inst-1" } });

      const cases: Array<{ label: string; client: string; owner: string; extra?: Array<typeof owned.profile>; reason: string }> = [
        { label: "plain client, owner with query", client: CONTROLLER_A, owner: `${CONTROLLER_A}?controller=B`, reason: profileUnusable("owned") },
        { label: "plain client, owner with fragment", client: CONTROLLER_A, owner: `${CONTROLLER_A}#part-two`, reason: profileUnusable("owned") },
        { label: "plain client, owner with empty query", client: CONTROLLER_A, owner: `${CONTROLLER_A}?`, reason: profileUnusable("owned") },
        { label: "plain client, owner with empty fragment", client: CONTROLLER_A, owner: `${CONTROLLER_A}/#`, reason: profileUnusable("owned") },
        { label: "client with query, plain owner", client: `${CONTROLLER_A}?controller=B`, owner: CONTROLLER_A, reason: clientUnusable },
        { label: "client with fragment, plain owner", client: `${CONTROLLER_A}#part-two`, owner: CONTROLLER_A, reason: clientUnusable },
        { label: "client with empty query, plain owner", client: `${CONTROLLER_A}?`, owner: CONTROLLER_A, reason: clientUnusable },
        { label: "client with empty fragment, plain owner", client: `${CONTROLLER_A}#`, owner: CONTROLLER_A, reason: clientUnusable },
        { label: "different queries", client: `${CONTROLLER_A}?controller=A`, owner: `${CONTROLLER_A}?controller=B`, reason: clientUnusable },
        { label: "the same query on both sides", client: `${CONTROLLER_A}?controller=A`, owner: `${CONTROLLER_A}?controller=A`, reason: clientUnusable },
        { label: "the same fragment on both sides", client: `${CONTROLLER_A}#part-two`, owner: `${CONTROLLER_A}#part-two`, reason: clientUnusable },
        { label: "query against fragment", client: `${CONTROLLER_A}?controller=A`, owner: `${CONTROLLER_A}#part-two`, reason: clientUnusable },
        { label: "secret in the client's query", client: `${CONTROLLER_A}/?session=${CANARY}`, owner: CONTROLLER_A, reason: clientUnusable },
        { label: "secret in the owner's query", client: CONTROLLER_A, owner: `${CONTROLLER_A}?session=${CANARY}#${CANARY}`, reason: profileUnusable("owned") },
        // Two profiles own the save. One matches the client exactly; the other differs by a query or fragment only.
        { label: "second owner with query", client: CONTROLLER_A, owner: CONTROLLER_A, extra: [shadow(`${CONTROLLER_A}?controller=B`)], reason: profileUnusable("shadow") },
        { label: "second owner with fragment", client: CONTROLLER_A, owner: CONTROLLER_A, extra: [shadow(`${CONTROLLER_A}#part-two`)], reason: profileUnusable("shadow") },
        { label: "first owner with query, second plain", client: CONTROLLER_A, owner: `${CONTROLLER_A}?controller=B`, extra: [shadow(CONTROLLER_A)], reason: profileUnusable("owned") },
        { label: "first owner with fragment, second plain", client: CONTROLLER_A, owner: `${CONTROLLER_A}#part-two`, extra: [shadow(CONTROLLER_A)], reason: profileUnusable("owned") },
        { label: "both owners with different queries", client: CONTROLLER_A, owner: `${CONTROLLER_A}?controller=A`, extra: [shadow(`${CONTROLLER_A}?controller=B`)], reason: profileUnusable("owned") },
        { label: "client with query, two plain owners", client: `${CONTROLLER_A}?controller=B`, owner: CONTROLLER_A, extra: [shadow(CONTROLLER_A)], reason: clientUnusable },
      ];

      for (const { label: name, client, owner, extra, reason } of cases) {
        bind(owner, extra);
        const { mcp, restoreBackup, ledgerRollback } = serverOn(client);
        for (const [tool, args] of [
          ["restore_save", restoreArgs], ["restore_save", { ...restoreArgs, dryRun: true }],
          ["rollback_action", { actionId }], ["rollback_action", { actionId, dryRun: true }],
        ] as const) {
          const refused = await mcp.callTool(tool, args);
          const label = `${name}: ${tool} ${"dryRun" in args ? "dry run" : "real"}`;
          expect(refused.ok, label).toBe(false);
          expect(refused.summary, label).toContain(reason);
          expect(refused.summary, label).toContain("No instance was queried or stopped");
          expect(refused.nextSuggestedActions?.map((action) => action.tool), label).not.toContain("amp_control_instance");
          // Neither the address nor what a query or fragment carried is repeated.
          const outward = JSON.stringify(refused);
          for (const hidden of [CANARY, "controller-a", "controller=", "part-two"]) expect(outward, `${label}: ${hidden}`).not.toContain(hidden);
          expect(calls, label).toEqual([]); // no status query, no stop
          expect(restoreBackup, label).not.toHaveBeenCalled(); expect(ledgerRollback, label).not.toHaveBeenCalled();
          expect(tree(path.join(root, "owned")), label).toEqual(before);
        }
        expect(fs.readFileSync(path.join(owned.save, "level.dat"), "utf8"), name).toBe("played-since");
        expect(ledgerRows(state).find((row) => row.actionId === actionId)?.status, name).toBe("success");
      }

      // The same fixtures with the query and fragment removed are one controller: the guard then reads the state.
      bind(`${CONTROLLER_A}/`, [shadow(CONTROLLER_A)]);
      const { mcp } = serverOn(CONTROLLER_A);
      const restore = await mcp.callTool("restore_save", restoreArgs);
      expect(restore.ok, restore.summary).toBe(true);
      expect(calls).toEqual(["getStatus(inst-1)", "getStatus(inst-1)"]); // one per owning profile
      expect(fs.readFileSync(path.join(owned.save, "level.dat"), "utf8")).toBe("world");
    });

    it("checks every owning profile before any state is read", async () => {
      // Two profiles manage the same save directory; only one of them is on the client's controller.
      const shadow = { ...owned.profile, profileName: "shadow", displayName: "shadow", amp: { apiUrl: "https://controller-b.invalid:8443/amp", instanceId: "inst-1" } };
      bind(CONTROLLER_A, [shadow]);
      const { actionId, restoreArgs } = await backedUpAndPlayed();
      const before = tree(path.join(root, "owned"));
      amp.appState = "Stopped";
      const { mcp, restoreBackup, ledgerRollback } = serverOn(CONTROLLER_A);
      for (const refused of [await mcp.callTool("restore_save", restoreArgs), await mcp.callTool("rollback_action", { actionId })]) {
        expect(refused.ok, refused.summary).toBe(false);
        expect(refused.summary).toContain("Profile 'shadow' is bound to a different AMP controller than the configured AMP client");
      }
      expect(calls).toEqual([]); // the matching profile's instance was not queried either
      expect(restoreBackup).not.toHaveBeenCalled(); expect(ledgerRollback).not.toHaveBeenCalled();
      expect(tree(path.join(root, "owned"))).toEqual(before);
    });

    it("accepts the same controller under another spelling and still applies the Stopped rule", async () => {
      // Scheme and host case, the default port and a trailing slash do not make a different controller.
      bind("HTTP://Controller-A.INVALID:80/amp/");
      const { actionId, restoreArgs } = await backedUpAndPlayed();
      const { mcp } = serverOn("http://controller-a.invalid/amp");

      amp.appState = "Ready";
      const running = await mcp.callTool("restore_save", restoreArgs);
      expect(running.ok).toBe(false); expect(running.summary).toContain("is Ready"); expect(running.summary).toContain("must be Stopped");
      const preview = await mcp.callTool("restore_save", { ...restoreArgs, dryRun: true });
      expect(preview.ok, preview.summary).toBe(true);
      expect(preview.nextSuggestedActions?.[0]).toMatchObject({ tool: "amp_control_instance", suggestedArgs: { instanceId: "inst-1", action: "stop", dryRun: true } });
      expect(fs.readFileSync(path.join(owned.save, "level.dat"), "utf8")).toBe("played-since");
      expect(calls).toEqual(["getStatus(inst-1)", "getStatus(inst-1)"]);

      amp.appState = "Stopped";
      const restore = await mcp.callTool("restore_save", restoreArgs);
      expect(restore.ok, restore.summary).toBe(true);
      expect(fs.readFileSync(path.join(owned.save, "level.dat"), "utf8")).toBe("world");
      fs.writeFileSync(path.join(owned.save, "level.dat"), "played-again");
      const rolledBack = await mcp.callTool("rollback_action", { actionId });
      expect(rolledBack.ok, rolledBack.summary).toBe(true);
      expect(fs.readFileSync(path.join(owned.save, "level.dat"), "utf8")).toBe("world");
    });

    it("publishes the controller prerequisite for real and dry-run calls in both tool descriptions and the generated reference", () => {
      const tools = createAmpMcpServer({ profilesFilePath: profilesFile }).listTools(), description = (name: string) => tools.find(tool => tool.name === name)!.description;
      const restore = description("restore_save"), rollback = description("rollback_action");
      expect(restore).toContain("targetPath is a local or mounted path"); // unchanged scope
      expect(restore).not.toContain("a dry run only verifies the backup"); // a dry run can be refused on the controller binding
      for (const text of [restore, rollback]) {
        expect(text).toContain("for a real call and a dry run alike");
        expect(text).toContain("a URL that carries a query or fragment is not usable on either side");
        expect(text).toContain("on a mismatch or an unusable URL the call fails without querying any instance state and without proposing a stop");
        expect(text).toContain("every owning instance must be Stopped or Failed");
        expect(text).toContain("reports"); expect(text).toContain("as a warning");
        expect(text).toMatch(/With no AMP client configured .*neither condition is checked\.$/);
      }
      expect(restore).toContain("a real restore is refused while one is not, and a dry run still verifies the backup and reports the running instance as a warning");
      expect(rollback).toContain("which a real rollback enforces by refusing and a dry run reports as a warning");
      const reference = fs.readFileSync(new URL("../../../docs/MCP_TOOLS_REFERENCE.md", import.meta.url), "utf8");
      for (const text of [restore, rollback]) expect(reference).toContain(text);
    });

    it("keeps the documented mode without an AMP client: no state can be read, nothing is checked, the restore proceeds", async () => {
      bind(CONTROLLER_A);
      const { actionId, restoreArgs } = await backedUpAndPlayed();
      const offline = createAmpMcpServer({ profilesFilePath: profilesFile });
      const preview = await offline.callTool("restore_save", { ...restoreArgs, dryRun: true });
      expect(preview.ok, preview.summary).toBe(true); expect(preview.warnings ?? []).toEqual([]);
      const restore = await offline.callTool("restore_save", restoreArgs);
      expect(restore.ok, restore.summary).toBe(true);
      expect(fs.readFileSync(path.join(owned.save, "level.dat"), "utf8")).toBe("world");
      fs.writeFileSync(path.join(owned.save, "level.dat"), "played-again");
      const rolledBack = await offline.callTool("rollback_action", { actionId });
      expect(rolledBack.ok, rolledBack.summary).toBe(true);
      expect(fs.readFileSync(path.join(owned.save, "level.dat"), "utf8")).toBe("world");
      expect(calls).toEqual([]);
    });
  });

  it("summarises update lookups per status and never counts an unverified mod as up to date", async () => {
    const mods = mk(root, "mods");
    for (const id of ["current", "outdated", "private", "flaky"]) fs.writeFileSync(path.join(mods, `${id}.jar`), fabricJar(id));
    const mcp = server();
    const adapter = mcp.dispatcher.adapterRegistry.getAdapter("minecraft");
    const answers: Record<string, Partial<ModUpdateResult>> = {
      current: { latestVersion: "1.0.0", updateAvailable: false }, // no status: an adapter that predates the field
      outdated: { latestVersion: "2.0.0", updateAvailable: true, status: "ok" },
      private: { latestVersion: "unknown", updateAvailable: false, status: "unknown", error: "not published on the registry" },
      flaky: { latestVersion: "unknown", updateAvailable: false, status: "error", error: "HTTP 503" },
    };
    adapter.checkModUpdates = async (list: ModOrPluginMetadata[]) => list.map((mod) => ({ modId: mod.id, currentVersion: mod.version, latestVersion: "unknown", updateAvailable: false, ...answers[mod.id] }));
    type Data = { checkedCount: number; verifiedCount: number; updatesAvailableCount: number; upToDateCount: number; unknownCount: number; errorCount: number; updates: Array<{ modId: string; status: string }> };
    const mixed = await mcp.callTool<Data>("check_mod_updates", { modsDir: mods, gameFamily: "minecraft" });
    expect(mixed.ok, mixed.summary).toBe(true);
    expect(mixed.data).toMatchObject({ checkedCount: 4, verifiedCount: 2, updatesAvailableCount: 1, upToDateCount: 1, unknownCount: 1, errorCount: 1 });
    expect(Object.fromEntries(mixed.data.updates.map((update) => [update.modId, update.status]))).toEqual({ current: "ok", outdated: "ok", private: "unknown", flaky: "error" });
    expect(mixed.summary).toContain("1 update(s) available, 1 verified up to date, 1 unknown, 1 lookup error(s)");
    expect(mixed.warnings?.join(" ")).toContain("2 of 4 mod(s) could not be verified"); expect(mixed.warnings?.join(" ")).toContain("NOT confirmed up to date");

    // Every lookup failed: the check established nothing and says so.
    adapter.checkModUpdates = async (list: ModOrPluginMetadata[]) => list.map((mod) => ({ modId: mod.id, currentVersion: mod.version, latestVersion: "unknown", updateAvailable: false, status: "error" as const, error: "offline" }));
    const offline = await mcp.callTool<Data>("check_mod_updates", { modsDir: mods, gameFamily: "minecraft" });
    expect(offline.ok).toBe(false);
    expect(offline.data).toMatchObject({ verifiedCount: 0, updatesAvailableCount: 0, upToDateCount: 0, errorCount: 4 });

    // An adapter that returns no result for a mod leaves it "not checked", not "no update".
    adapter.checkModUpdates = async () => [];
    const silent = await mcp.callTool<Data & { notCheckedCount: number }>("check_mod_updates", { modsDir: mods, gameFamily: "minecraft" });
    expect(silent.data).toMatchObject({ verifiedCount: 0, upToDateCount: 0, notCheckedCount: 4 });
    expect(silent.warnings?.join(" ")).toContain("4 of 4 mod(s) could not be verified");
  });

  it("reports a restore whose ledger update failed as a success with a warning", async () => {
    const mcp = server();
    const file = path.join(root, "loose.properties"); fs.writeFileSync(file, "motd=Original\n");
    const patched = await mcp.callTool("patch_config", { filePath: file, updates: { motd: "Changed" } });
    mcp.dispatcher.actionLedger.rollbackAction = async (actionId: string) => ({ success: true, actionId, message: "Restored previous configuration state. WARNING: the restore completed but the ledger could not be updated.", ledgerUpdated: false as const });
    const result = await mcp.callTool("rollback_action", { actionId: patched.actionId });
    expect(result.ok).toBe(true);
    expect(result.warnings?.join(" ")).toContain("the ledger could not be updated");
  });

  it("lets AMP's module identity decide the adapter and treats a display-name match as a hint only", async () => {
    const jars = mk(root, "jars"); fs.writeFileSync(path.join(jars, "lithium.jar"), fabricJar("lithium"));
    const empty = mk(root, "empty");
    const fleet = [
      { instanceId: "fac-1", targetId: "t", instanceName: "Factorio01", friendlyName: "Factorio", module: "GenericModule", applicationName: "Factorio", appState: "Stopped", running: false, ip: "0.0.0.0", port: 34197 },
      { instanceId: "val-1", targetId: "t", instanceName: "Server01", friendlyName: "Valheim Vikings", module: "GenericModule", appState: "Stopped", running: false, ip: "0.0.0.0", port: 2456 },
    ];
    const mcp = createAmpMcpServer({ ampClient: fakeAmp(calls, amp, { listInstances: async () => fleet }), profilesFilePath: profilesFile });
    const family = async (args: Record<string, unknown>) => (await mcp.callTool<{ gameFamily: string }>("diagnose_instance", args)).data.gameFamily;
    // Identity says "generic" (Factorio): a stray .jar in the directory must not turn it into a Minecraft server.
    expect(await family({ instanceId: "fac-1", modsDir: jars })).toBe("generic-amp");
    // Only the operator's display name hints at Valheim: real directory evidence outranks it, and it applies when there is none.
    expect(await family({ instanceId: "val-1", modsDir: jars })).toBe("minecraft");
    expect(await family({ instanceId: "val-1", modsDir: empty })).toBe("bepinex");
    expect(await family({ instanceId: "val-1", modsDir: jars, gameFamily: "steam-ue" })).toBe("steam-ue");
  });

  it("calls a conflict blocking by severity (Critical/High), as the deployment pipeline does", async () => {
    const mods = mk(root, "mods");
    const mcp = server();
    const adapter = mcp.dispatcher.adapterRegistry.getAdapter("generic-amp");
    const conflict = (severity: ModConflict["severity"]): ModConflict => ({ id: `c-${severity}`, type: "duplicate_id", severity, modIds: ["a"], files: [path.join(mods, "a.zip")], description: "duplicate", recommendedAction: "keep_newest" });
    let conflicts: ModConflict[] = [];
    // The adapter's own flag is deliberately wrong in both directions: only the severities decide.
    adapter.detectConflicts = async (): Promise<ConflictReport> => ({ gameFamily: "generic-amp", directory: mods, scannedAt: new Date().toISOString(), totalScanned: 1, mods: [], conflicts, hasBlockingIssues: !conflicts.some((item) => item.severity === "High" || item.severity === "Critical") });
    type Diagnosis = { healthy: boolean };
    for (const [severities, blocking] of [[["Medium", "Low", "Info"], false], [["Medium", "High"], true], [["Critical"], true], [[], false]] as const) {
      conflicts = severities.map((severity) => conflict(severity));
      const detected = await mcp.callTool<ConflictReport>("detect_conflicts", { modsDir: mods, gameFamily: "generic-amp" });
      expect(detected.data.hasBlockingIssues, severities.join()).toBe(blocking);
      expect(detected.summary).toContain(`blocking=${blocking}`);
      expect(ledgerRows(state).find((row) => row.actionId === detected.actionId)?.details?.hasBlockingIssues).toBe(blocking);
      const diagnosed = await mcp.callTool<Diagnosis>("diagnose_instance", { modsDir: mods, gameFamily: "generic-amp" });
      expect(diagnosed.data.healthy, severities.join()).toBe(!blocking);
    }
  });
});
