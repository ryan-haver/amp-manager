import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { acquireInstanceOperation, acquireOperationLock, QuarantineError, recoveryOwnerIsPinned, registerRecoveryArtifact } from "@amp-manager/sync-engine";
import { createAmpMcpServer, type UnresolvedToolRequest } from "../src/index.js";
import { FIXTURE_API_URL, fakeAmp, ledgerRows, localProfile, mk, writeProfiles, type FixtureProfile } from "./review-helpers.js";

describe("review #16: in-flight markers, per-call mutability and inferred instance locks", () => {
  let root: string, state: string, profilesFile: string, calls: string[], amp: { appState: string }, owned: FixtureProfile, other: FixtureProfile;
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "amp-mcp-wrapper-"));
    state = mk(root, "state"); vi.stubEnv("AMP_STATE_DIR", state); vi.stubEnv("AMP_API_URL", "");
    profilesFile = path.join(root, "profiles.json"); calls = []; amp = { appState: "Stopped" };
    owned = localProfile(root, "owned", "inst-1"); other = localProfile(root, "other", "inst-2");
    writeProfiles(profilesFile, [owned.profile, other.profile]);
  });
  afterEach(() => { vi.unstubAllEnvs(); fs.rmSync(root, { recursive: true, force: true }); });
  const server = (extra: Record<string, unknown> = {}) => createAmpMcpServer({ ampClient: fakeAmp(calls, amp, extra), profilesFilePath: profilesFile });
  const withoutClient = () => createAmpMcpServer({ profilesFilePath: profilesFile });
  const rows = () => ledgerRows(state);
  const markers = () => rows().filter((row) => row.details?.kind === "tool-request");

  it("tags the in-flight marker with its process and closes it when the call ends", async () => {
    let during: ReturnType<typeof markers> = [];
    const mcp = server({ sendConsoleMessage: async () => { during = markers(); return {}; } });
    const result = await mcp.callTool("amp_console_exec", { instanceId: "inst-9", command: "save-all" });
    expect(result.ok, result.summary).toBe(true);
    expect(during).toHaveLength(1);
    expect(during[0]).toMatchObject({ type: "test", status: "pending", description: "Requested amp_console_exec", details: { tool: "amp_console_exec", kind: "tool-request", pid: process.pid, hostname: os.hostname() } });
    expect(markers().map((row) => row.status)).toEqual(["success"]);
  });

  it("closes an orphaned marker only for a dead process on this host that owns no recovery artifact", async () => {
    const deadPid = spawnSync(process.execPath, ["-e", ""]).pid;
    expect(deadPid).toBeGreaterThan(0);
    const artifact = mk(root, "world.previous-crashed"); fs.writeFileSync(path.join(artifact, "level.dat"), "old world");
    registerRecoveryArtifact(artifact, "previous", "owner-artifact");
    const marker = (actionId: string, details: Record<string, unknown>) => ({ actionId, timestamp: new Date().toISOString(), type: "test", status: "pending", description: "Requested patch_config", details: { tool: "patch_config", ...details } });
    const here = os.hostname();
    fs.writeFileSync(path.join(state, "action-history.json"), JSON.stringify([
      marker("dead-clean", { kind: "tool-request", pid: deadPid, hostname: here, operationOwner: "owner-clean" }),
      marker("dead-artifact", { kind: "tool-request", pid: deadPid, hostname: here, operationOwner: "owner-artifact" }),
      marker("alive", { kind: "tool-request", pid: process.ppid, hostname: here, operationOwner: "owner-alive" }),
      marker("foreign", { kind: "tool-request", pid: deadPid, hostname: `${here}-elsewhere`, operationOwner: "owner-foreign" }),
      marker("legacy", { operationOwner: "owner-legacy" }),
      { actionId: "acceptance", timestamp: new Date().toISOString(), type: "test", status: "pending", description: "Staging acceptance entry-state recovery", details: { kind: "acceptance", operationOwner: "owner-acceptance" } },
    ]));

    const mcp = withoutClient(); // startup reconciliation
    const status = Object.fromEntries(rows().map((row) => [row.actionId, row.status]));
    expect(status).toEqual({ "dead-clean": "failure", "dead-artifact": "pending", alive: "pending", foreign: "pending", legacy: "pending", acceptance: "pending" });
    const closed = rows().find((row) => row.actionId === "dead-clean")!;
    expect(closed.details).toMatchObject({ orphaned: true }); expect(String(closed.details?.orphanReason)).toContain(String(deadPid));
    // The closed marker no longer pins anything; the one that owns an artifact still does.
    expect(recoveryOwnerIsPinned("owner-clean")).toBe(false);
    expect(recoveryOwnerIsPinned("owner-artifact")).toBe(true);

    const unresolved = mcp.dispatcher.listUnresolvedToolRequests();
    expect(Object.fromEntries(unresolved.map((item) => [item.actionId, item.reason]))).toEqual({ "dead-artifact": "owns-recovery-artifacts", alive: "process-still-running", foreign: "other-host", legacy: "untagged" });
    const history = await mcp.callTool<{ unresolvedRequests?: UnresolvedToolRequest[] }>("get_action_history", {});
    expect(history.data.unresolvedRequests?.map((item) => item.actionId).sort()).toEqual(["alive", "dead-artifact", "foreign", "legacy"]);
    expect(history.warnings?.join(" ")).toContain("dead-artifact");
    expect(history.summary).toContain("4 interrupted tool request(s)");

    // Once its artifact is gone the marker is an ordinary orphan and the next start closes it.
    fs.rmSync(artifact, { recursive: true, force: true });
    withoutClient();
    expect(rows().find((row) => row.actionId === "dead-artifact")?.status).toBe("failure");
    expect(rows().filter((row) => ["alive", "foreign", "legacy", "acceptance"].includes(row.actionId)).map((row) => row.status)).toEqual(["pending", "pending", "pending", "pending"]);
  });

  it("treats console polls and schedule listings as read-only: no ledger row, no instance lock", async () => {
    const mcp = server();
    const release = acquireInstanceOperation(FIXTURE_API_URL, "inst-1"); // another operation's lease
    try {
      expect((await mcp.callTool("amp_console_exec", { instanceId: "inst-1" })).ok).toBe(true);
      expect((await mcp.callTool("amp_console_exec", { instanceId: "inst-1", command: "   " })).ok).toBe(true);
      expect((await mcp.callTool("amp_manage_schedules", { instanceId: "inst-1" })).ok).toBe(true);
      expect((await mcp.callTool("amp_manage_schedules", { instanceId: "inst-1", action: "list" })).ok).toBe(true);
      expect(rows()).toEqual([]);
      expect(calls).toEqual(["getConsoleUpdates(inst-1)", "getConsoleUpdates(inst-1)", "getSchedules(inst-1)", "getSchedules(inst-1)"]);

      // The mutating forms of the same tools are still serialized against the lease.
      for (const [tool, args] of [["amp_console_exec", { instanceId: "inst-1", command: "save-all" }], ["amp_manage_schedules", { instanceId: "inst-1", action: "enable", triggerId: "t1" }], ["amp_manage_schedules", { instanceId: "inst-1", action: "disable", triggerId: "t1" }]] as const) {
        const blocked = await mcp.callTool(tool, args);
        expect(blocked.ok, tool).toBe(false); expect(blocked.summary).toMatch(/locked/i);
      }
      expect(calls.filter((call) => /^(sendConsoleMessage|setTriggerEnabled)/.test(call))).toEqual([]);
    } finally { release(); }
    expect((await mcp.callTool("amp_console_exec", { instanceId: "inst-1", command: "save-all" })).ok).toBe(true);
    expect((await mcp.callTool("amp_manage_schedules", { instanceId: "inst-1", action: "enable", triggerId: "t1" })).ok).toBe(true);
    expect(markers().map((row) => [row.details?.tool, row.status, row.instanceId])).toEqual([["amp_console_exec", "success", "inst-1"], ["amp_manage_schedules", "success", "inst-1"]]);
  });

  it.each([["with an AMP client", true], ["with no AMP client configured", false]])("infers the instance lock from the target path %s", async (_label, hasClient) => {
    const mcp = hasClient ? server() : withoutClient();
    fs.writeFileSync(path.join(owned.staging, "new.txt"), "new");
    fs.writeFileSync(path.join(owned.mods, "broken.zip"), "");
    const backup = await mcp.callTool<{ manifest: { archivePath: string } }>("backup_save", { sourcePath: owned.save, backupDir: owned.backups });
    expect(backup.ok, backup.summary).toBe(true);
    expect(rows().find((row) => row.actionId === backup.actionId)?.instanceId).toBe("inst-1");

    const mutations: Array<[string, Record<string, unknown>]> = [
      ["patch_config", { filePath: owned.config, updates: { motd: "Changed" } }],
      ["backup_save", { sourcePath: owned.save, backupDir: owned.backups }],
      ["restore_save", { backupIdOrPath: backup.data.manifest.archivePath, targetPath: owned.save }],
      ["sync_files", { sourceDir: owned.staging, targetDir: owned.mods }],
      ["resolve_conflicts", { modsDir: owned.mods, gameFamily: "generic-amp", policy: "quarantine_all_conflicting" }],
    ];
    const before = rows().length;
    const release = acquireInstanceOperation(`${FIXTURE_API_URL}/`, "inst-1"); // e.g. a deployment of the owning profile
    try {
      for (const [tool, args] of mutations) {
        const blocked = await mcp.callTool(tool, args);
        expect(blocked.ok, tool).toBe(false); expect(blocked.summary, tool).toMatch(/locked/i);
      }
      expect(rows()).toHaveLength(before); // refused before any marker or action was journaled
      expect(fs.readFileSync(owned.config, "utf8")).toBe("motd=Original\n");
      expect(fs.readdirSync(owned.mods)).toEqual(["broken.zip"]);
      // Previews and paths that belong to no profile are not affected by the lease.
      expect((await mcp.callTool("patch_config", { filePath: owned.config, updates: { motd: "Preview" }, dryRun: true })).ok).toBe(true);
      const loose = path.join(root, "loose.properties"); fs.writeFileSync(loose, "motd=Loose\n");
      expect((await mcp.callTool("patch_config", { filePath: loose, updates: { motd: "Free" } })).ok).toBe(true);
    } finally { release(); }

    const patched = await mcp.callTool("patch_config", { filePath: owned.config, updates: { motd: "Changed" } });
    expect(patched.ok, patched.summary).toBe(true);
    expect(rows().find((row) => row.actionId === patched.actionId)?.instanceId).toBe("inst-1");
    expect((await mcp.callTool("sync_files", { sourceDir: owned.staging, targetDir: owned.mods, deleteOrphans: false })).ok).toBe(true);
  });

  it("rejects an instanceId that contradicts the profile owning the path, for previews too", async () => {
    const mcp = server();
    for (const dryRun of [true, false]) {
      for (const [tool, args] of [
        ["patch_config", { filePath: owned.config, updates: { motd: "x" } }],
        ["backup_save", { sourcePath: owned.save, backupDir: owned.backups }],
        ["sync_files", { sourceDir: owned.staging, targetDir: owned.mods }],
        ["resolve_conflicts", { modsDir: owned.mods, gameFamily: "generic-amp" }],
      ] as const) {
        if (tool === "backup_save" && dryRun) continue; // backup_save has no dry run
        const result = await mcp.callTool(tool, { ...args, instanceId: "inst-2", ...(tool === "backup_save" ? {} : { dryRun }) });
        expect(result.ok, `${tool} dryRun=${dryRun}`).toBe(false);
        expect(result.summary).toContain("contradicts profile 'owned'"); expect(result.summary).toContain("'inst-1'");
      }
    }
    expect(fs.readFileSync(owned.config, "utf8")).toBe("motd=Original\n");
    expect((await mcp.callTool("patch_config", { filePath: owned.config, updates: { motd: "Named" }, instanceId: "inst-1" })).ok).toBe(true);
    for (const tool of ["patch_config", "resolve_conflicts", "backup_save", "restore_save", "sync_files"]) {
      const text = mcp.listTools().find((candidate) => candidate.name === tool)!.inputSchema.properties.instanceId.description as string;
      expect(text, tool).not.toMatch(/audit/i); expect(text, tool).toContain("operation lock");
    }
  });

  it("validates a caller-supplied quarantineDir for previews as well, and locks it when it lies outside modsDir", async () => {
    const mcp = server();
    const mods = mk(root, "loose", "mods"); fs.writeFileSync(path.join(mods, "broken.zip"), "");
    const base = { modsDir: mods, gameFamily: "generic-amp", policy: "quarantine_all_conflicting" };
    const refused: Array<[string, RegExp]> = [
      [mods, /must not be modsDir/],
      [path.dirname(mods), /must not be modsDir or one of its ancestors/],
      [other.mods, /configured profile 'other'/],
      [path.join(other.mods, "nested"), /configured profile 'other'/],
      [other.staging, /configured profile 'other'/],
      [path.dirname(owned.save), /configured profile 'owned'/],
    ];
    for (const dryRun of [true, false]) {
      for (const [quarantineDir, reason] of refused) {
        const result = await mcp.callTool("resolve_conflicts", { ...base, quarantineDir, dryRun });
        expect(result.ok, `${quarantineDir} dryRun=${dryRun}`).toBe(false); expect(result.summary).toMatch(reason);
      }
      expect((await mcp.callTool("resolve_conflicts", { ...base, quarantineDir: "  ", dryRun })).ok).toBe(false);
    }
    expect(fs.readdirSync(mods)).toEqual(["broken.zip"]); expect(fs.readdirSync(other.mods)).toEqual([]);

    const quarantine = mk(root, "quarantine");
    const release = acquireOperationLock(quarantine); // another operation is working in that directory
    try {
      const blocked = await mcp.callTool("resolve_conflicts", { ...base, quarantineDir: quarantine });
      expect(blocked.ok).toBe(false); expect(blocked.summary).toMatch(/locked/i);
      expect(fs.readdirSync(mods)).toEqual(["broken.zip"]);
    } finally { release(); }

    const preview = await mcp.callTool<{ resolution: { movedFiles: unknown[] } }>("resolve_conflicts", { ...base, quarantineDir: quarantine, dryRun: true });
    expect(preview.ok, preview.summary).toBe(true); expect(preview.data.resolution.movedFiles).toHaveLength(1);
    // A preview moved nothing, so it records nothing to roll back; its "apply" suggestion repeats every plan-shaping argument.
    expect(rows().find((row) => row.actionId === preview.actionId)?.rollbackData).toBeUndefined();
    expect(preview.nextSuggestedActions?.[0]).toMatchObject({ tool: "resolve_conflicts", suggestedArgs: { modsDir: mods, policy: "quarantine_all_conflicting", quarantineDir: quarantine, dryRun: false } });
    const applied = await mcp.callTool<{ resolution: { movedFiles: Array<{ to: string }> } }>("resolve_conflicts", { ...base, quarantineDir: quarantine });
    expect(applied.ok, applied.summary).toBe(true);
    expect(fs.readdirSync(mods)).toEqual([]);
    expect(path.relative(quarantine, applied.data.resolution.movedFiles[0].to).startsWith("..")).toBe(false);
    expect(rows().find((row) => row.actionId === applied.actionId)?.rollbackData).toMatchObject({ type: "conflict_quarantine" });
  });

  it("journals a partially failed quarantine as a failed action that can still be rolled back", async () => {
    const mcp = server();
    const mods = mk(root, "loose", "mods"), session = mk(mods, "CONFLICTS", "session-1");
    fs.writeFileSync(path.join(mods, "moved.zip"), "moved"); fs.writeFileSync(path.join(mods, "pending.zip"), "");
    const adapter = mcp.dispatcher.adapterRegistry.getAdapter("generic-amp");
    adapter.resolveConflicts = async () => {
      const from = path.join(mods, "moved.zip"), to = path.join(session, "moved.zip");
      const sha256 = crypto.createHash("sha256").update(fs.readFileSync(from)).digest("hex");
      fs.renameSync(from, to);
      throw new QuarantineError("Quarantine stopped: disk full", { phase: "move", sessionId: "session-1", quarantineDir: session, movedFiles: [{ from, to, reason: "duplicate", sha256 }], pendingFiles: [{ from: path.join(mods, "pending.zip"), to: path.join(session, "pending.zip"), reason: "corrupt" }] });
    };
    const failed = await mcp.callTool<{ resolution: null; partial: { movedFiles: unknown[]; pendingFiles: unknown[] } }>("resolve_conflicts", { modsDir: mods, gameFamily: "generic-amp", policy: "quarantine_all_conflicting" });
    expect(failed.ok).toBe(false); expect(failed.summary).toContain("disk full");
    expect(failed.data.resolution).toBeNull(); expect(failed.data.partial.movedFiles).toHaveLength(1); expect(failed.data.partial.pendingFiles).toHaveLength(1);
    const entry = rows().find((row) => row.actionId === failed.actionId)!;
    expect(entry).toMatchObject({ type: "remediate", status: "failure", rollbackData: { type: "conflict_quarantine", sessionId: "session-1" }, details: { partial: true } });
    expect(failed.nextSuggestedActions?.[0]).toMatchObject({ tool: "rollback_action", suggestedArgs: { actionId: failed.actionId, dryRun: true } });

    const history = await mcp.callTool("get_action_history", {});
    expect(history.nextSuggestedActions?.[0]).toMatchObject({ tool: "rollback_action", suggestedArgs: { actionId: failed.actionId, dryRun: true } });
    expect((await mcp.callTool("rollback_action", { actionId: failed.actionId, dryRun: true })).ok).toBe(true);
    const rolledBack = await mcp.callTool("rollback_action", { actionId: failed.actionId });
    expect(rolledBack.ok, rolledBack.summary).toBe(true);
    expect(fs.readFileSync(path.join(mods, "moved.zip"), "utf8")).toBe("moved");
  });

  it("returns bisect_crashing_mods' own action only, never the previous tool's", async () => {
    const mcp = server();
    await mcp.callTool("amp_console_exec", { instanceId: "inst-9", command: "save-all" }); // leaves a type:"test" row behind
    expect(rows().some((row) => row.type === "test")).toBe(true);
    const mods = mk(root, "bisect"); fs.writeFileSync(path.join(mods, "a.zip"), "x");
    for (const args of [{ modsDir: mods, gameFamily: "generic-amp" }, { modsDir: mods, gameFamily: "generic-amp", dryRun: true }]) {
      const before = rows().length;
      const result = await mcp.callTool("bisect_crashing_mods", args);
      expect(result.ok, result.summary).toBe(true);
      expect(result.actionId).toBeUndefined();
      expect(rows()).toHaveLength(before);
    }
  });
});
