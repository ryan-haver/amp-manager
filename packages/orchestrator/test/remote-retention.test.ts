import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { AmpClient } from "@amp-manager/amp-client";
import type { ServerProfile } from "@amp-manager/types";
import { ActionLedger } from "../src/action-ledger.js";
import { pruneRemoteRecovery } from "../src/remote-retention.js";
import { syncEngineMod } from "../src/workspace-loader.js";

let root: string;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "amp-remote-retention-"));
  vi.stubEnv("AMP_STATE_DIR", path.join(root, "state"));
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); fs.rmSync(root, { recursive: true, force: true }); });
function fixture(status: "success" | "pending" = "success") {
  const profile = { transport: "amp", amp: { apiUrl: "http://retention.invalid", instanceId: "fixture" }, paths: { remoteMods: "server/mods", remoteSavePath: "server/world" } } as ServerProfile;
  const ledger = new ActionLedger(path.join(root, "history.json"));
  const action = ledger.recordAction({ type: "deploy", status, description: "retained recovery", instanceId: "fixture", timestamp: "2020-01-01T00:00:00Z", details: { profile, recovery: [{ target: "server/mods", previous: "server/mods.previous-owned", staged: "server/mods.staged-owned", failed: ["server/mods.failed-owned"] }] } });
  const names = new Set(["mods", "mods.previous-owned", "mods.staged-owned", "mods.failed-owned", "mods.previous-unrelated"]);
  const trash = vi.fn(async (directory: string, _instanceId?: string) => { names.delete(path.posix.basename(directory)); });
  const client = { getApiUrl: () => profile.amp!.apiUrl, getStatus: async () => ({ appState: "Stopped" }), listDirectory: async () => [...names].map(Filename => ({ Filename, IsDirectory: true })), trashDirectory: trash } as unknown as AmpClient;
  return { profile, ledger, action, client, trash };
}
it("previews and pins evidence, then trashes only released journal-owned siblings", async () => {
  const f = fixture();
  const pinned = await pruneRemoteRecovery(f.ledger, f.client, f.profile, { execute: true });
  expect(pinned.artifacts).toHaveLength(3); expect(pinned.artifacts.every(item => item.pinned && !item.trashed)).toBe(true);
  expect(f.trash).not.toHaveBeenCalled();
  syncEngineMod.releaseRecoveryAction(f.action.actionId);
  expect((await pruneRemoteRecovery(f.ledger, f.client, f.profile)).artifacts.every(item => !item.pinned)).toBe(true);
  expect(f.trash).not.toHaveBeenCalled();
  const result = await pruneRemoteRecovery(f.ledger, f.client, f.profile, { execute: true });
  expect(result.artifacts.every(item => item.trashed)).toBe(true);
  expect(f.trash.mock.calls.map(call => call[0])).toEqual(["server/mods.previous-owned", "server/mods.staged-owned", "server/mods.failed-owned"]);
});
it("refuses unresolved release, running-instance cleanup and foreign recovery siblings", async () => {
  const f = fixture("pending");
  expect(() => syncEngineMod.releaseRecoveryAction(f.action.actionId)).toThrow(/completed/);
  vi.spyOn(f.client, "getStatus").mockResolvedValue({ appState: "Ready" } as Awaited<ReturnType<AmpClient["getStatus"]>>);
  await expect(pruneRemoteRecovery(f.ledger, f.client, f.profile, { execute: true })).rejects.toThrow(/stopped/);
  f.ledger.updateActionStatus(f.action.actionId, "success", { recovery: [{ target: "server/mods", previous: "server/unrelated" }] });
  await expect(pruneRemoteRecovery(f.ledger, f.client, f.profile)).rejects.toThrow(/recorded recovery sibling/);
  expect(f.trash).not.toHaveBeenCalled();
});

it("requires a valid AMP profile and age and skips young and unrelated records", async () => {
  const { ledger, client, profile, action } = fixture();
  await expect(pruneRemoteRecovery(ledger, client, profile, { olderThanDays: -1 })).rejects.toThrow("nonnegative");
  await expect(pruneRemoteRecovery(ledger, client, { ...profile, transport: "local" })).rejects.toThrow("Explicit AMP");
  expect((await pruneRemoteRecovery(ledger, client, profile, { olderThanDays: 100000 })).artifacts).toEqual([]);
  ledger.updateActionStatus(action.actionId, "success", { profile: { ...profile, amp: { ...profile.amp, instanceId: "unrelated" } } });
  expect((await pruneRemoteRecovery(ledger, client, profile)).artifacts).toEqual([]);
  ledger.updateActionStatus(action.actionId, "success", { profile: undefined });
  expect((await pruneRemoteRecovery(ledger, client, profile)).artifacts).toEqual([]);
});

it("protects ownerless legacy entries even when no pin is available", async () => {
  const f = fixture();
  const stored = f.ledger.getAction(f.action.actionId)!;
  delete stored.details!.operationOwner;
  fs.writeFileSync(path.join(root, "history.json"), JSON.stringify([stored]));
  const result = await pruneRemoteRecovery(f.ledger, f.client, f.profile, { execute: true });
  expect(result.artifacts).toHaveLength(3);
  expect(result.artifacts.every(item => item.pinned)).toBe(true);
  expect(f.trash).not.toHaveBeenCalled();
});

it.each(["duplicate", "overlap", "invalid"])("validates all candidates before disposal when the final entry is %s", async mode => {
  const f = fixture();
  const item = { target: "server/mods", staged: "server/mods.staged-owned" };
  const late = mode === "invalid" ? { ...item, staged: "server/other" } : item;
  f.ledger.updateActionStatus(f.action.actionId, "success", { recovery: [item, late] });
  syncEngineMod.releaseRecoveryAction(f.action.actionId);
  if (mode === "overlap") f.profile.paths.remoteSavePath = "server/mods.staged-owned/active";
  await expect(pruneRemoteRecovery(f.ledger, f.client, f.profile, { execute: true })).rejects.toThrow(/Duplicate|overlaps|recorded recovery sibling/);
  expect(f.trash).not.toHaveBeenCalled();
});

it.each(["pin", "journal", "status", "missing", "unconfirmed"])("rechecks the %s condition at execution", async mode => {
  const f = fixture();
  syncEngineMod.releaseRecoveryAction(f.action.actionId);
  let checks = 0;
  vi.spyOn(f.client, "getStatus").mockImplementation(async () => {
    if (++checks === 2) {
      if (mode === "pin") syncEngineMod.pinRecovery("test", "new", "pending", {}, String(f.action.details!.operationOwner));
      if (mode === "journal") f.ledger.updateActionStatus(f.action.actionId, "pending");
      if (mode === "missing") vi.spyOn(f.client, "listDirectory").mockResolvedValueOnce([]);
      if (mode === "status") return { appState: "Ready" } as never;
    }
    return { appState: "Stopped" } as never;
  });
  if (mode === "unconfirmed") f.trash.mockResolvedValueOnce(undefined);
  await expect(pruneRemoteRecovery(f.ledger, f.client, f.profile, { execute: true }))
    .rejects.toThrow(/became pinned|journal changed|stopped instance|disappeared|not confirmed/);
  expect(f.trash).toHaveBeenCalledTimes(mode === "unconfirmed" ? 1 : 0);
  syncEngineMod.acquireRecoveryPinsLock()();
});
