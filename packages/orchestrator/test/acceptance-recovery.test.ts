import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { AcceptanceRunner } from "../src/acceptance-runner.js";
import { ActionLedger } from "../src/action-ledger.js";
import { syncEngineMod } from "../src/workspace-loader.js";
import type { AmpClient } from "@amp-manager/amp-client";
import type { ServerProfile } from "@amp-manager/types";
import type { UniversalHealthProbe } from "@amp-manager/diagnostics";

let root: string;
beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), "amp-entry-recovery-")); vi.stubEnv("AMP_STATE_DIR", path.join(root, "state")); });
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); fs.rmSync(root, { recursive: true, force: true }); });
// Readiness is polled since review #13; the always-offline probe below must not wait out the 120 s default.
const fast = { readinessTimeoutMs: 40, pollIntervalMs: 1 };
function fixture() {
  for (const dir of ["staging", "mods", "world/empty", "backups"]) fs.mkdirSync(path.join(root, dir), { recursive: true });
  const world = path.join(root, "world/save"); fs.writeFileSync(world, "original"); fs.writeFileSync(path.join(root, "mods/original"), "old"); fs.writeFileSync(path.join(root, "staging/new"), "new");
  const profile: ServerProfile = { profileName: "fixture", displayName: "Fixture", enabled: true, transport: "local", purpose: "staging", gameFamily: "generic-amp", amp: { apiUrl: "http://fixture.invalid", instanceId: "fixture" }, paths: { localStagingMods: path.join(root, "staging"), remoteMods: path.join(root, "mods"), remoteSavePath: path.join(root, "world"), localBackupDir: path.join(root, "backups") }, healthProbe: { host: "localhost", port: 25565, protocol: "tcp" } };
  let state = "Stopped";
  const client = { getApiUrl: () => "http://fixture.invalid", getStatus: async () => ({ appState: state }), stopInstance: async () => { state = "Stopped"; }, startInstance: async () => { state = "Ready"; fs.appendFileSync(world, "+boot"); } } as unknown as AmpClient;
  const healthProbe = { probe: async () => ({ online: false }) } as unknown as UniversalHealthProbe;
  const ledger = new ActionLedger(path.join(root, "history.json"));
  return { profile, world, client, healthProbe, ledger, state: () => state };
}
it("recovers the pre-start save after a baseline-health failure before deployment", async () => {
  const f = fixture();
  const result = await new AcceptanceRunner({ ...f, ampClient: f.client }, fast).run(f.profile);
  expect(result.success).toBe(false); expect(result.error).toContain("baseline-health");
  expect(result.recoveryError).toBeUndefined(); expect(f.state()).toBe("Stopped");
  expect(fs.readFileSync(f.world, "utf8")).toBe("original"); expect(fs.existsSync(path.join(root, "world/empty"))).toBe(true);
  expect(f.ledger.getAction(result.actionId)?.status).toBe("rolled_back");
});
it("retains locks/evidence on failed cleanup and recovers from the persisted journal", async () => {
  const f = fixture(), saves = new syncEngineMod.SaveBackupManager();
  vi.spyOn(saves, "restoreBackup").mockRejectedValueOnce(new Error("injected recovery write failure"));
  const result = await new AcceptanceRunner({ ...f, ampClient: f.client, saveManager: saves }, fast).run(f.profile);
  expect(result.success).toBe(false); expect(result.recoveryError).toContain("injected recovery");
  expect(f.ledger.getAction(result.actionId)?.status).toBe("pending");
  expect(fs.existsSync(path.join(root, "world.amp-operation.lock"))).toBe(true);
  // Simulate an operator inspecting this fixture's stopped process/journal before clearing only its leases.
  for (const dir of [root, path.join(root, "state/instance-locks")]) for (const name of fs.readdirSync(dir).filter(name => name.endsWith(".amp-operation.lock"))) fs.unlinkSync(path.join(dir, name));
  fs.rmSync(path.join(root, "staging"), { recursive: true });
  const restartedLedger = new ActionLedger(path.join(root, "history.json"));
  await new AcceptanceRunner({ ...f, ampClient: f.client, ledger: restartedLedger }, fast).recover(result.actionId);
  expect(fs.readFileSync(f.world, "utf8")).toBe("original"); expect(f.state()).toBe("Stopped");
  expect(restartedLedger.getAction(result.actionId)?.status).toBe("rolled_back");
  expect(fs.readFileSync(path.join(root, "staging/new"), "utf8")).toBe("new");
});
