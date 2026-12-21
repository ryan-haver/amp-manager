import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runFixtureSource } from "../../amp-client/test/cli-terminal.js";

const doctor = "../../../scripts/lib/amp-doctor.mjs";
const { supportsNodeVersion, stateStorageAvailable } = await import(doctor);

it.each([
  ["20.20.0", false], ["22.9.1", false], ["22.12.0", true], ["24.22.2", true], ["26.15.0", true],
] as const)("checks the Node minimum against %s", (version, ok) => {
  expect(supportsNodeVersion(version)).toBe(ok);
});

it("stops at an unavailable volume root without creating any state", () => {
  const exists = vi.spyOn(fs, "existsSync").mockReturnValue(false);
  let available;
  try { available = stateStorageAvailable(); }
  finally { exists.mockRestore(); }
  expect(available).toBe(false);
});

it("rejects an unusable state path when a parent check fails", () => {
  const access = vi.spyOn(fs, "accessSync").mockImplementation(() => { throw new Error("not writable"); });
  let available;
  try { available = stateStorageAvailable(); }
  finally { access.mockRestore(); }
  expect(available).toBe(false);
});

describe("acceptance command boundaries", () => {
  let root: string, env: NodeJS.ProcessEnv;
  let stage: (protocol?: string) => void;
  const call = (args: string[]) => runFixtureSource(["scripts/acceptance.mjs", ...args], env);
  const profile = ["--profile", "stage"], execute = [...profile, "--execute"];
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "amp-operator-"));
    for (const dir of ["staging", "backups", "server/mods", "server/world"]) fs.mkdirSync(path.join(root, dir), { recursive: true });
    env = { ...process.env, AMP_STATE_DIR: path.join(root, "state"), AMP_PROFILES_PATH: path.join(root, "profiles.json"),
      AMP_API_URL: "http://127.0.0.1:1", AMP_USERNAME: "fixture", AMP_PASSWORD: "fixture-password" };
    for (const name of Object.keys(env)) if (/^MC_/i.test(name)) delete env[name];
    stage = protocol => {
      const probe = { host: "127.0.0.1", port: 25565, protocol, rconPasswordEnv: "MC_RCON_PASS" };
      const local = { profileName: "stage", displayName: "Stage", gameFamily: "generic-amp",
        transport: "local", purpose: "staging", enabled: true, healthProbe: probe, amp: { apiUrl: env.AMP_API_URL, instanceId: "fixture" },
        paths: { localStagingMods: path.join(root, "staging"), remoteMods: path.join(root, "server/mods"),
          remoteSavePath: path.join(root, "server/world"), localBackupDir: path.join(root, "backups") } };
      fs.writeFileSync(env.AMP_PROFILES_PATH!, JSON.stringify({ profiles: { stage: local } }));
    };
    stage();
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.doUnmock("node:child_process");
    vi.doUnmock("node:module");
    vi.doUnmock("../dist/index.js");
    vi.resetModules();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it.each([
    [[], "Run npm run acceptance"], [profile, "Run npm run acceptance"],
    [[...execute, "--pending"], "takes only"], [[...profile, "--pending", "--bot"], "takes only"],
    [[...execute, "--recover", "act", "--bot"], "cannot be combined"],
    [["--profile", "missing", "--execute"], "does not exist"],
  ] as [string[], string][])("declines conflicting options or missing profiles %#", async (args, reason) => {
    await expect(call(args)).rejects.toThrow(reason);
    expect(fs.readdirSync(path.join(root, "backups"))).toEqual([]);
  });

  it("reports missing history without a login and requires credentials for execution", async () => {
    delete env.AMP_PASSWORD;
    const result = await call([...profile, "--pending"]);
    expect(result.code).toBe(1);
    expect(JSON.parse(result.out)).toMatchObject({ success: false, historyFound: false, pending: [] });
    await expect(call(execute)).rejects.toThrow("Set AMP_API_URL");
    expect(fs.readdirSync(path.join(root, "backups"))).toEqual([]);
  });

  it.each(["report.manifest.json", "save.tar.gz", "game.amp-operation.lock"])("reserves %s for storage", async name => {
    const report = path.join(root, name);
    await expect(call([...execute, "--report", report])).rejects.toThrow("outside backup and lock");
    expect(fs.existsSync(report)).toBe(false);
  });

  function stubRunner() {
    const run = vi.fn(async (_profile: unknown, bot?: () => Promise<void>) => {
      await bot?.();
      return { success: true, actionId: "accepted", checks: [] };
    });
    vi.doMock("../dist/index.js", () => ({
      ActionLedger: class {},
      AcceptanceRunner: class { run = run; },
      inspectPendingAcceptance: vi.fn(),
    }));
    return run;
  }

  it("closes the reserved report if durable storage fails after the drill", async () => {
    const runner = stubRunner();
    const report = path.join(root, "report.json");
    let failed: number | undefined;
    vi.spyOn(fs, "fsyncSync").mockImplementation(fd => { failed = fd; throw new Error("disk error"); });
    const close = vi.spyOn(fs, "closeSync");
    await expect(call([...execute, "--report", report])).rejects.toThrow("disk error");
    expect(runner).toHaveBeenCalledOnce();
    expect(close).toHaveBeenCalledWith(failed);
    expect(JSON.parse(fs.readFileSync(report, "utf8"))).toMatchObject({ success: true, actionId: "accepted" });
  });

  it("will not overwrite an earlier report", async () => {
    const runner = stubRunner();
    const file = path.join(root, "report.json");
    fs.writeFileSync(file, "previous");
    await expect(call([...execute, "--report", file])).rejects.toThrow("EEXIST");
    expect(runner).not.toHaveBeenCalled();
    expect(fs.readFileSync(file, "utf8")).toBe("previous");
  });

  it.each([
    ["missing", "Optional bot files are missing"],
    ["port", "Set MC_SERVER_PORT"], ["dependencies", "Install the optional bot dependencies"],
    ["rejected", "does not support"], ["failed", "Could not verify MC_VERSION"],
    ["forge", ""], ["unspecified", ""], ["spawn", ""], ["exit", ""],
  ])("checks bot prerequisites before reservation and observes exit status (%s)", async (mode, problem) => {
    const runner = stubRunner();
    const { EventEmitter } = await import("node:events");
    const resolve = vi.fn((name: string) => {
      if (mode === "dependencies") throw new Error("module unavailable");
      return name;
    });
    vi.doMock("node:module", async original => {
      const real = await original<typeof import("node:module")>();
      return { ...real, createRequire: (file: string) => {
        const load = real.createRequire(file);
        if (file.endsWith("acceptance.cjs")) return Object.assign((name: string) => load(name), { resolve });
        return load;
      } };
    });
    if (mode === "missing") {
      const exists = fs.existsSync;
      vi.spyOn(fs, "existsSync").mockImplementation(file => !String(file).endsWith("acceptance.cjs") && exists(file));
    }
    const check = vi.fn((_node: string, _args: string[], _options: { env: NodeJS.ProcessEnv }) =>
      ({ status: mode === "rejected" ? 2 : mode === "failed" ? null : 0 }));
    const start = vi.fn((_node: string, _args: string[], _options: { env: NodeJS.ProcessEnv }) => {
      const child = new EventEmitter();
      queueMicrotask(() => {
        if (mode === "spawn") child.emit("error", new Error("cannot launch"));
        else child.emit("exit", mode === "exit" ? 1 : 0);
      });
      return child;
    });
    vi.doMock("node:child_process", async original =>
      ({ ...await original<typeof import("node:child_process")>(), spawn: start, spawnSync: check }));
    Object.assign(env, { MC_AUTH: "offline", MC_BOT_USERNAME: "FixtureBot", MC_RCON_PASS: "fixture-only" });
    if (mode !== "unspecified") env.MC_VERSION = mode === "forge" ? "1.12.2" : "1.20.1";
    if (mode === "port") stage("a2s");
    if (mode === "forge") {
      stage("a2s");
      Object.assign(env, { MC_SERVER_HOST: "localhost", MC_SERVER_PORT: "25564", MC_LOADER: "forge-legacy" });
    }
    const report = path.join(root, "acceptance.json");
    const task = call([...execute, "--bot", "--report", report]);
    if (problem) {
      await expect(task).rejects.toThrow(problem);
      expect(fs.existsSync(report)).toBe(false);
      expect(start).not.toHaveBeenCalled();
      expect(runner).not.toHaveBeenCalled();
      return;
    }
    const result = await task, failure = mode === "spawn" || mode === "exit";
    expect(result.code).toBe(failure ? 1 : 0);
    expect(JSON.parse(result.out)).toMatchObject({ success: !failure, reportPath: report });
    if (failure) expect(result.out).toContain(mode === "spawn" ? "cannot launch" : "did not verify player spawn");
    expect(start).toHaveBeenCalledOnce();
    expect(resolve).toHaveBeenCalledWith("mineflayer");
    if (mode === "forge") expect(resolve).toHaveBeenCalledWith("minecraft-protocol-forge/src/client/autoVersionForge");
    if (mode === "unspecified") expect(check).not.toHaveBeenCalled();
    else expect(check.mock.calls[0][2].env).toEqual({ MC_VERSION: env.MC_VERSION });
    const child = start.mock.calls[0][2].env;
    expect(child.MC_SERVER_HOST).toBe(env.MC_SERVER_HOST || "127.0.0.1");
    expect(child.MC_SERVER_PORT).toBe(env.MC_SERVER_PORT || "25565");
    expect(child.MC_RCON_PASS).toBeUndefined();
    expect(child.AMP_PASSWORD).toBeUndefined();
    expect(result.out + result.err + fs.readFileSync(report, "utf8")).not.toMatch(/fixture-only|fixture-password/);
  });
});
