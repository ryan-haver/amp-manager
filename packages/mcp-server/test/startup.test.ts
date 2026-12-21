import { execFile } from "node:child_process";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { FIXTURE_API_URL, localProfile, mk, writeProfiles } from "./review-helpers.js";

const source = fileURLToPath(new URL("../src/index.ts", import.meta.url));
const built = fileURLToPath(new URL("../dist/index.js", import.meta.url));
const fixture = { InstanceID: "slot-001", InstanceName: "Slot01", FriendlyName: "Fixture", Module: "Minecraft" };
let root: string, snapshot: string, profiles: string;
const logout = vi.fn(async () => {});
const list = vi.fn(async () => []);
let session: string | undefined;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "amp-mcp-startup-"));
  snapshot = path.join(mk(root, "config"), "AMP_Instances.json");
  profiles = path.join(root, "profiles.json");
  vi.stubEnv("AMP_STATE_DIR", mk(root, "state"));
  vi.stubEnv("AMP_PROFILES_PATH", profiles);
  vi.stubEnv("AMP_API_URL", FIXTURE_API_URL);
  vi.spyOn(process, "cwd").mockReturnValue(root);
  // Never fall back to a checkout's real controller export.
  const exists = fs.existsSync;
  vi.spyOn(fs, "existsSync").mockImplementation(file =>
    String(file).endsWith("AMP_Instances.json") && file !== snapshot ? false : exists(file));
  syncBuiltinESMExports();
  session = undefined;
  vi.doMock("@amp-manager/amp-client", async importOriginal => ({
    ...await importOriginal<typeof import("@amp-manager/amp-client")>(),
    AmpClient: class {
      api = { Core: { Logout: logout } };
      getSessionId() { return session; }
      getApiUrl() { return FIXTURE_API_URL; }
      listInstances = list;
    },
  }));
});
afterEach(() => {
  vi.doUnmock("@amp-manager/amp-client");
  vi.restoreAllMocks();
  vi.clearAllMocks();
  syncBuiltinESMExports();
  vi.resetModules();
  vi.unstubAllEnvs();
  fs.rmSync(root, { recursive: true, force: true });
});

async function invoke(args: string[], mode: "report" | "pipe" | "embedded" = "report", entry: string | null = source) {
  const before = new Set(process.listeners("beforeExit"));
  const savedInput = Object.getOwnPropertyDescriptor(process, "stdin")!;
  const input = new PassThrough();
  const argv = process.argv, exitCode = process.exitCode;
  let stdout = "", stderr = "";
  const output = vi.spyOn(process.stdout, "write").mockImplementation(data => { stdout += data; return true; });
  const errors = vi.spyOn(process.stderr, "write").mockImplementation(data => { stderr += data; return true; });
  const ownListeners = () => process.listeners("beforeExit").filter(callback => !before.has(callback));
  try {
    Object.defineProperty(process, "stdin", { configurable: true, value: input });
    process.argv = entry ? [process.execPath, entry, ...args] : [process.execPath];
    process.exitCode = undefined;
    vi.resetModules();
    await import("../src/index.js");
    if (mode === "report") {
      await vi.waitFor(() => expect(Boolean(stdout) || Boolean(process.exitCode)).toBe(true));
    } else if (mode === "pipe") {
      await vi.waitFor(() => expect(ownListeners()).toHaveLength(1));
      expect(input.listenerCount("data")).toBeGreaterThan(0);
      input.end();
      const [release] = ownListeners();
      process.off("beforeExit", release);
      release(0);
    } else {
      expect(ownListeners()).toHaveLength(0);
      expect(input.listenerCount("data")).toBe(0);
    }
    return { stdout, stderr, code: process.exitCode ?? 0 };
  } finally {
    for (const callback of ownListeners()) process.off("beforeExit", callback);
    process.exitCode = exitCode;
    process.argv = argv;
    Object.defineProperty(process, "stdin", savedInput);
    input.destroy();
    errors.mockRestore();
    output.mockRestore();
  }
}

it("leaves imported modules inert for inline and missing script entry points", async () => {
  for (const entry of [null, path.join(root, "removed-entry.js")]) {
    expect(await invoke(["--health"], "embedded", entry)).toEqual({ stdout: "", stderr: "", code: 0 });
  }
});

it("reports a local health snapshot with and without an active profile", async () => {
  const empty = await invoke(["--health"]);
  expect(JSON.parse(empty.stdout)).toMatchObject({ ok: true, activeProfile: null, discoveredAmpInstancesCount: 0 });
  fs.writeFileSync(snapshot, JSON.stringify({ AvailableInstances: [fixture] }));
  writeProfiles(profiles, [localProfile(root, "fixture").profile]);
  const active = await invoke(["--health"]);
  expect(JSON.parse(active.stdout)).toMatchObject({
    ok: true, configuredProfilesCount: 1, activeProfile: "fixture",
    discoveredInstances: [{ instanceId: fixture.InstanceID, instanceName: fixture.InstanceName }],
    adapters: expect.arrayContaining(["minecraft"]),
  });
  expect(list).not.toHaveBeenCalled();
  expect(logout).not.toHaveBeenCalled();
});

it("accepts all three snapshot spellings with dry run and only saves on explicit apply", async () => {
  fs.writeFileSync(snapshot, JSON.stringify({ AvailableInstances: [fixture] }));
  for (const flags of [
    ["--instances-file", "--dry-run"], ["--dry-run", "--instances-file"], ["--dry-run", "--instances-file", snapshot],
  ]) {
    const preview = await invoke(["--discover", ...flags]);
    expect(JSON.parse(preview.stdout)).toMatchObject({ saved: false, planned: { create: ["slot01"] } });
    expect(fs.existsSync(profiles)).toBe(false);
  }
  const applied = await invoke(["--discover", "--instances-file=" + snapshot]);
  expect(JSON.parse(applied.stdout)).toMatchObject({ saved: true, createdProfiles: ["slot01"] });
  expect(fs.existsSync(profiles)).toBe(true);
  expect(list).not.toHaveBeenCalled();
  expect(logout).not.toHaveBeenCalled();
});

it("rejects mixed or repeated modes and incomplete file flags without creating profiles", async () => {
  for (const flags of [
    ["--dry-run"], ["--discover", "--discover"], ["--discover", "--stdio"],
    ["--discover", "--dry-run", "--dry-run"], ["--discover", "--instances-file="],
    ["--discover", "--instances-file= --health"], ["--discover", "--instances-file", "--instances-file"],
  ]) {
    expect(await invoke(flags)).toMatchObject({ code: 1, stdout: "", stderr: expect.stringContaining("Expected stdio") });
  }
  const missing = await invoke(["--discover", "--instances-file"]);
  expect(missing).toMatchObject({ code: 1, stdout: "", stderr: expect.stringContaining("config/AMP_Instances.json") });
  expect(list).not.toHaveBeenCalled();
  expect(fs.existsSync(profiles)).toBe(false);
});

it("accepts an empty controller inventory and warns without leaking details if logout fails", async () => {
  session = "fixture-only";
  logout.mockRejectedValueOnce(new Error("private provider data"));
  const result = await invoke(["--discover", "--dry-run"]);
  expect(result.code).toBe(0);
  expect(JSON.parse(result.stdout)).toMatchObject({ source: "live", saved: false, discoveredInstancesCount: 0 });
  expect(result.stderr).toContain("AMP logout could not be confirmed");
  expect(result.stderr).not.toContain("private provider data");
  expect(list).toHaveBeenCalledTimes(1);
  expect(logout).toHaveBeenCalledTimes(1);
});

it("releases the controller session on failed discovery", async () => {
  session = "fixture-only";
  list.mockRejectedValueOnce(new Error("offline"));
  const result = await invoke(["--discover"]);
  expect(result).toMatchObject({ code: 1, stdout: "", stderr: expect.stringContaining("Discovery error") });
  expect(logout).toHaveBeenCalledTimes(1);
});

it("omits unstructured provider failures from startup diagnostics", async () => {
  vi.doMock("@amp-manager/amp-client", async importOriginal => ({
    ...await importOriginal<typeof import("@amp-manager/amp-client")>(),
    AmpClient: class { constructor() { throw "private provider output"; } },
  }));
  const result = await invoke(["--health"]);
  expect(result).toMatchObject({ code: 1, stdout: "", stderr: expect.stringContaining("Fatal startup error: Unexpected failure") });
  expect(result.stderr).not.toContain("private provider output");
});

it("owns the standard I/O session until pending work drains with either invocation", async () => {
  session = "fixture-only";
  for (const args of [[], ["--stdio"]]) {
    expect(await invoke(args, "pipe")).toEqual({ code: 0, stdout: "", stderr: "" });
  }
  expect(logout).toHaveBeenCalledTimes(2);
});

it("flushes a complete report larger than the pipe buffer when spawned as a CLI", async () => {
  const count = 2000;
  fs.writeFileSync(snapshot, JSON.stringify({ AvailableInstances: Array.from({ length: count }, (_, i) => ({
    ...fixture, InstanceID: "fixture-" + i, FriendlyName: "Fixture".repeat(20),
  })) }));
  const { stdout, stderr } = await promisify(execFile)(process.execPath, [built, "--health"], {
    cwd: root, env: { ...process.env, AMP_API_URL: "" }, timeout: 15000, maxBuffer: 2 * 1024 * 1024, windowsHide: true,
  });
  expect(stderr).toBe("");
  expect(stdout.length).toBeGreaterThan(512 * 1024);
  const report = JSON.parse(stdout);
  expect(report.discoveredInstances).toHaveLength(count);
  expect(report.discoveredInstances.at(-1).instanceId).toBe("fixture-" + (count - 1));
});
