import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runFixtureSource } from "../../amp-client/test/cli-terminal.js";
import { fixtureOperations, startNativePeer } from "../../amp-client/test/native-peer.js";

/**
 * Review finding #17: the maintenance scripts mis-parsed flags (`--days ""` meant
 * "prune everything"), released rollback pins before validating anything, and the
 * doctor demanded AMP/save/probe prerequisites from local-only profiles.
 * Real subprocesses against an isolated state directory; no AMP involved.
 */
describe("maintenance CLI scripts (review #17)", () => {
  let root: string;
  let env: NodeJS.ProcessEnv;
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "amp-maintenance-cli-"));
    env = { ...process.env, AMP_STATE_DIR: path.join(root, "state"), AMP_PROFILES_PATH: path.join(root, "profiles.json") };
    for (const name of ["AMP_API_URL", "AMP_USERNAME", "AMP_PASSWORD", "AMP_SERVICE_LOGIN_TOKEN"]) delete env[name];
  });
  afterEach(() => { fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });

  async function run(script: string, args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
    if (script.startsWith("scripts/") && process.env.AMP_TEST_SCRIPT_COVERAGE === "1") {
      try {
        const { code, out, err } = await runFixtureSource([script, ...args], env);
        return { code, stdout: out, stderr: err };
      } catch (error) {
        if (!(error instanceof Error) || error.name !== "Error") throw error;
        return { code: 1, stdout: "", stderr: error.message };
      }
    }
    return new Promise(resolve => execFile(process.execPath, [script, ...args], { env, timeout: 90000 }, (error, stdout, stderr) =>
      resolve({ code: error ? (typeof error.code === "number" ? error.code : 1) : 0, stdout, stderr })));
  }
  /** Runs a snippet in a child with the same isolated state, so it shares pins/artifacts with the scripts. */
  function evaluate(source: string): Promise<{ code: number; stdout: string; stderr: string }> {
    const file = path.join(root, `eval-${Date.now()}-${Math.random().toString(16).slice(2)}.mjs`);
    const sync = JSON.stringify(new URL("../../sync-engine/dist/index.js", import.meta.url).href);
    fs.writeFileSync(file, `import * as sync from ${sync};\n${source}\n`);
    return run(file, []);
  }

  it.each([[""], [" "], ["abc"], ["-1"], ["1e3"], ["--execute"]])("recovery-storage rejects --days %j instead of treating it as 0", async days => {
    const target = path.join(root, "data"); fs.mkdirSync(target);
    const result = await run("scripts/recovery-storage.mjs", ["--root", target, "--days", days]);
    expect(result.code).not.toBe(0);
    expect(result.stderr).toMatch(/--days requires a nonnegative number/);
  });

  it("recovery-storage does not plan a fresh artifact under the default age and accepts an explicit --days", async () => {
    const target = path.join(root, "data"); const artifact = path.join(target, "world.previous-1");
    fs.mkdirSync(artifact, { recursive: true }); fs.writeFileSync(path.join(artifact, "level.dat"), "12345");
    expect((await evaluate(`sync.registerRecoveryArtifact(${JSON.stringify(artifact)}, "previous");`)).code).toBe(0);
    const byDefault = JSON.parse((await run("scripts/recovery-storage.mjs", ["--root", target])).stdout);
    expect(byDefault).toMatchObject({ dryRun: true, artifacts: [] });
    const explicit = JSON.parse((await run("scripts/recovery-storage.mjs", ["--root", target, "--days", "0"])).stdout);
    expect(explicit.dryRun).toBe(true);
    expect(explicit.artifacts).toHaveLength(1);
    expect(fs.existsSync(artifact)).toBe(true);
  });

  it("recovery-storage rejects flags that are missing their value", async () => {
    const target = path.join(root, "data"); fs.mkdirSync(target);
    expect((await run("scripts/recovery-storage.mjs", ["--root"])).stderr).toMatch(/--root requires a value/);
    const release = await run("scripts/recovery-storage.mjs", ["--root", target, "--execute", "--release-action"]);
    expect(release.code).not.toBe(0);
    expect(release.stderr).toMatch(/--release-action requires a value/);
  });

  it.each([["--execute", "--execute"], ["--days", "0", "--days", "7"], ["--dry-run", "--execute"], ["--days", "9".repeat(320)]])("rejects ambiguous maintenance arguments %#", async (...flags) => {
    const target = path.join(root, "data"); fs.mkdirSync(target);
    const result = await run("scripts/recovery-storage.mjs", ["--root", target, ...flags]);
    expect(result.code).toBe(1);
    expect(result.stderr).toMatch(/unknown|duplicate|nonnegative/i);
    expect(fs.existsSync(env.AMP_STATE_DIR!)).toBe(false);
  });

  it("requires live mode for interactive sign-in", async () => {
    for (const mode of ["--prompt", "--two-factor", "--service-login", "--prompt-service-login"]) {
      const result = await run("scripts/doctor.mjs", ["--profile", "test", mode]);
      expect(result.code).toBe(1);
      expect(result.stderr).toContain("require --live");
    }
  });

  it("checks MCP service credential configuration offline and rejects ambiguous inputs without echoing them", async () => {
    const token = "11111111-2222-4333-8444-555555555555";
    Object.assign(env, { AMP_API_URL: "https://controller.invalid", AMP_USERNAME: "fixture", AMP_SERVICE_LOGIN_TOKEN: token });
    for (const [password, code] of [["", 0], ["fixture-password", 1]] as const) {
      env.AMP_PASSWORD = password;
      const result = await run("scripts/doctor.mjs", []);
      expect(result.code).toBe(code);
      expect(JSON.parse(result.stdout).checks).toContainEqual(expect.objectContaining({ name: "amp-environment", ok: code === 0 }));
      expect(result.stdout + result.stderr).not.toContain(token);
      expect(result.stdout + result.stderr).not.toContain("fixture-password");
    }
  });

  it("requires a profile for a live or acceptance doctor check", async () => {
    for (const mode of ["--live", "--acceptance"]) {
      const result = await run("scripts/doctor.mjs", [mode]);
      expect(result.code).toBe(1);
      expect(result.stderr).toContain("--profile");
    }
  });

  it("uses a private service login for a remote recovery preview and ends its AMP session", async () => {
    const peer = await startNativePeer("bare");
    try {
      const token = "11111111-2222-4333-8444-555555555555";
      const profile = { profileName: "stage", displayName: "Test", enabled: true, gameFamily: "generic-amp",
        purpose: "staging", transport: "amp", amp: { instanceId: "fixture", apiUrl: peer.baseUrl },
        paths: { localBackupDir: path.join(root, "backups"), localStagingMods: path.join(root, "mods"), remoteMods: "server/mods" } };
      fs.writeFileSync(env.AMP_PROFILES_PATH!, JSON.stringify({ profiles: { stage: profile } }));
      const history = path.join(root, "history.json");
      fs.writeFileSync(history, JSON.stringify([{ type: "deploy", actionId: "fixture-action", instanceId: "fixture",
        timestamp: "2020-01-01T00:00:00Z", description: "preview only", status: "success",
        details: { profile, recovery: [{ target: "server/mods", previous: "server/mods.previous-sample" }] } }]));
      Object.assign(env, { AMP_API_URL: peer.baseUrl, AMP_USERNAME: "fixture", AMP_SERVICE_LOGIN_TOKEN: token });
      const result = await run("scripts/remote-recovery-storage.mjs", ["--profile", "stage", "--history", history]);
      expect(result.code, result.stderr).toBe(0);
      expect(JSON.parse(result.stdout)).toMatchObject({ dryRun: true, artifacts: [] });
      expect(peer.calls.map(call => call.operation)).toEqual(["Core/Login", "FileManagerPlugin/GetDirectoryListing", "Core/Logout"]);
      expect(peer.calls[0].body).toEqual({ username: "fixture", token, password: "", rememberMe: false });
      expect(result.stdout + result.stderr + fs.readFileSync(history, "utf8")).not.toContain(token);
    } finally { await peer.close(); }
  });

  it("refuses to use a file as the state directory or its nearest existing parent", async () => {
    const marker = path.join(root, "occupied");
    fs.writeFileSync(marker, "keep");
    for (const location of [marker, path.join(marker, "child")]) {
      env.AMP_STATE_DIR = location;
      const result = await run("scripts/doctor.mjs", []);
      expect(result.code).toBe(1);
      expect(JSON.parse(result.stdout).checks).toContainEqual(expect.objectContaining({ name: "state-storage", ok: false }));
    }
    expect(fs.readFileSync(marker, "utf8")).toBe("keep");
  });

  it("requires an AMP instance for live checks of a local profile", async () => {
    fs.writeFileSync(env.AMP_PROFILES_PATH!, JSON.stringify({ profiles: { local: {
      profileName: "local", displayName: "Local", gameFamily: "generic-amp", enabled: true, transport: "local",
      paths: { localStagingMods: path.join(root, "stage"), remoteMods: path.join(root, "server/mods") },
    } } }));
    const result = await run("scripts/doctor.mjs", ["--profile", "local", "--live"]);
    expect(JSON.parse(result.stdout).checks).toContainEqual(expect.objectContaining({ name: "amp-status", ok: false }));
    expect(result.code).toBe(1);
  });

  it("requires explicit release and root arguments, and a key for migration", async () => {
    delete env.AMP_CREDENTIALS_SECRET;
    for (const [name, args, diagnostic] of [
      ["recovery-storage", [], /--root/],
      ["recovery-storage", ["--root", root, "--release-action", "act-1"], /--execute/],
      ["remote-recovery-storage", [], /profile and credentials/],
      ["migrate-history", ["--history", path.join(root, "missing.json")], /AMP_CREDENTIALS_SECRET/],
    ] as const) {
      const result = await run("scripts/" + name + ".mjs", [...args]);
      expect(result.code).toBe(1);
      expect(result.stderr).toMatch(diagnostic);
    }
    expect(fs.existsSync(env.AMP_STATE_DIR!)).toBe(false);
  });

  it("limits an explicit local release to the named history, with a separate option to release all", async () => {
    const target = path.join(root, "backups");
    fs.mkdirSync(target);
    const history = path.join(root, "first.json"), second = path.join(root, "second.json");
    const paths = JSON.stringify([history, second]);
    const owners = `console.log(JSON.stringify(["first", "second"].map(owner => sync.recoveryOwnerIsPinned(owner))));`;
    const initial = await evaluate(`${paths}.forEach((file, i) => sync.pinRecovery(file, "act-1", "success", { rollbackData: { backupPath: file + ".tar.gz" } }, ["first", "second"][i]));\n${owners}`);
    expect(JSON.parse(initial.stdout)).toEqual([true, true]);
    const command = (extras: string[]) => run("scripts/recovery-storage.mjs", ["--root", target, "--execute", ...extras]);
    expect(JSON.parse((await command([])).stdout)).toMatchObject({ dryRun: false, artifacts: [] });
    expect((await command(["--release-action", "act-1", "--history", history])).code).toBe(0);
    expect(JSON.parse((await evaluate(owners)).stdout)).toEqual([false, true]);
    expect((await command(["--release-action", "act-1"])).code).toBe(0);
    expect(JSON.parse((await evaluate(owners)).stdout)).toEqual([false, false]);
  }, 180000);

  it.each(["success", "running", "missing", "entry", "owner", "controller", "pending", "no-release", "logout"])(
    "keeps remote recovery releases tied to this profile and closes password sessions (%s)", async mode => {
      const peer = await startNativePeer(mode === "running" ? "wrapped" : "bare",
        mode === "logout" ? fixtureOperations.filter(x => x.operation !== "Core/Logout") : undefined);
      try {
        const profile = { profileName: "stage", displayName: "Test", enabled: true, gameFamily: "generic-amp",
          purpose: "staging", transport: "amp", amp: { instanceId: "fixture", apiUrl: peer.baseUrl },
          paths: { localBackupDir: path.join(root, "backups"), localStagingMods: path.join(root, "mods"), remoteMods: "server/mods" } };
        fs.writeFileSync(env.AMP_PROFILES_PATH!, JSON.stringify({ profiles: { stage: profile } }));
        const history = path.join(env.AMP_STATE_DIR!, "action-history.json");
        fs.mkdirSync(path.dirname(history), { recursive: true });
        const recorded = structuredClone(profile);
        if (mode === "owner") recorded.amp.instanceId = "different";
        if (mode === "controller") recorded.amp.apiUrl = "https://other.invalid";
        fs.writeFileSync(history, JSON.stringify([{ type: "deploy", actionId: "act-1", instanceId: mode === "entry" ? "different" : "fixture",
          timestamp: "2020-01-01T00:00:00Z", description: "recovery", status: mode === "pending" ? "pending" : "success",
          details: { profile: recorded, operationOwner: "pin-owner", recovery: [{ target: "server/mods", previous: "server/mods.previous-a" }] } }]));
        Object.assign(env, { AMP_API_URL: peer.baseUrl, AMP_USERNAME: "fixture", AMP_PASSWORD: "fixture-password" });
        const extra = mode === "no-release" ? [] : ["--release-action", mode === "missing" ? "missing" : "act-1"];
        const result = await run("scripts/remote-recovery-storage.mjs", ["--profile", "stage", "--execute", ...extra]);
        const success = ["success", "no-release", "logout"].includes(mode);
        expect(result.code, result.stderr).toBe(success ? 0 : 1);
        if (success) expect(JSON.parse(result.stdout)).toMatchObject({ dryRun: false, artifacts: [] });
        else {
          const message = mode === "running" ? "stopped instance" : mode === "missing" ? "not recorded" :
            mode === "pending" ? "not complete" : "does not belong";
          expect(result.stderr).toContain(message);
        }
        if (mode === "logout") expect(result.stderr).toContain("logout could not be confirmed");
        if (peer.calls.length) expect(peer.calls.at(-1)?.operation).toBe("Core/Logout");
        if (success || mode === "running") expect(peer.calls.map(call => call.operation)).toContain("Core/GetStatus");
        expect(result.stdout + result.stderr).not.toContain("fixture-password");
        const pin = await evaluate('console.log(sync.recoveryOwnerIsPinned("pin-owner"));');
        expect(pin.stdout.trim()).toBe(String(!success || mode === "no-release"));
      } finally { await peer.close(); }
    }, 180000);

  it("rejects local profiles and implicit releases before opening remote storage", async () => {
    const profile = { profileName: "stage", displayName: "Test", enabled: true, gameFamily: "generic-amp",
      purpose: "staging", transport: "local", amp: { instanceId: "fixture", apiUrl: "https://controller.invalid" },
      paths: { localBackupDir: path.join(root, "backups"), localStagingMods: path.join(root, "mods"), remoteMods: "server/mods" } };
    Object.assign(env, { AMP_API_URL: profile.amp.apiUrl, AMP_USERNAME: "fixture", AMP_PASSWORD: "fixture-password" });
    for (const transport of ["local", "amp"]) {
      fs.writeFileSync(env.AMP_PROFILES_PATH!, JSON.stringify({ profiles: { stage: { ...profile, transport } } }));
      const result = await run("scripts/remote-recovery-storage.mjs", ["--profile", "stage", "--release-action", "act-1"]);
      expect(result.code).toBe(1);
      expect(result.stderr).toContain(transport === "local" ? "Explicit AMP profile required" : "--execute");
    }
    expect(fs.existsSync(env.AMP_STATE_DIR!)).toBe(false);
  });

  it("recovery-storage validates the cleanup before releasing a rollback pin", async () => {
    const backup = path.join(root, "backups", "world.tar.gz");
    fs.mkdirSync(path.dirname(backup), { recursive: true }); fs.writeFileSync(backup, "archive");
    const pinned = await evaluate(`sync.pinRecovery("ledger", "act-1", "success", { rollbackData: { backupPath: ${JSON.stringify(backup)} } }, "owner-1");
console.log(sync.recoveryOwnerIsPinned("owner-1"));`);
    expect(pinned.stdout.trim()).toBe("true");
    // A filesystem root is never a valid cleanup scope, so the run must fail...
    const result = await run("scripts/recovery-storage.mjs", ["--root", path.parse(root).root, "--execute", "--release-action", "act-1"]);
    expect(result.code).not.toBe(0);
    // ...and the irreversible pin release must not have happened first.
    const after = await evaluate(`console.log(sync.recoveryOwnerIsPinned("owner-1"));`);
    expect(after.stdout.trim()).toBe("true");
  });

  it("doctor checks a local-only profile at deployment level without demanding AMP, save or probe settings", async () => {
    for (const dir of ["staging", "server/mods"]) fs.mkdirSync(path.join(root, dir), { recursive: true });
    fs.writeFileSync(env.AMP_PROFILES_PATH!, JSON.stringify({ profiles: { local: {
      profileName: "local", displayName: "Local", gameFamily: "generic-amp", enabled: true, transport: "local",
      paths: { localStagingMods: path.join(root, "staging"), remoteMods: path.join(root, "server/mods") },
    } } }));
    const deployment = await run("scripts/doctor.mjs", ["--profile", "local"]);
    const report = JSON.parse(deployment.stdout);
    expect(report, deployment.stdout).toMatchObject({ success: true, level: "deployment" });
    expect(deployment.code).toBe(0);
    const names = report.checks.map((check: { name: string }) => check.name);
    expect(names).not.toContain("amp-environment");
    expect(names.filter((name: string) => name === "profile")).toHaveLength(1);

    // The acceptance prerequisites are still enforced when asked for.
    const acceptance = await run("scripts/doctor.mjs", ["--profile", "local", "--acceptance"]);
    const strict = JSON.parse(acceptance.stdout);
    expect(acceptance.code).toBe(1);
    expect(strict).toMatchObject({ success: false, level: "acceptance" });
    const failed = strict.checks.filter((check: { ok: boolean }) => !check.ok).map((check: { name: string }) => check.name);
    expect(failed).toEqual(expect.arrayContaining(["amp-environment", "purpose", "amp-identity", "probe", "paths"]));
  });

  it("will not claim to have migrated a missing history file", async () => {
    const missing = path.join(root, "absent.json");
    const missingResult = await run("scripts/migrate-history.mjs", ["--history", missing]);
    expect(missingResult.code).toBe(1);
    expect(missingResult.stderr).toContain("existing ledger");
    expect(fs.existsSync(missing)).toBe(false);
    fs.writeFileSync(missing, "\uFEFF[]");
    const existing = await run("scripts/migrate-history.mjs", ["--history=" + missing]);
    expect(existing.code).toBe(0);
    expect(JSON.parse(existing.stdout)).toMatchObject({ success: true, entries: 0 });
  });

  it("doctor reports a missing profile once", async () => {
    fs.writeFileSync(env.AMP_PROFILES_PATH!, JSON.stringify({ profiles: {} }));
    const result = await run("scripts/doctor.mjs", ["--profile", "nope"]);
    const report = JSON.parse(result.stdout);
    expect(result.code).toBe(1);
    expect(report.checks.filter((check: { name: string }) => check.name === "profile")).toEqual([expect.objectContaining({ ok: false })]);
  });
});
