import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { expect, it } from "vitest";

// Even login is unexpected for these invocations. Refuse all HTTP requests instead of
// relying on network availability or on a real profile to cause a later failure.
it.each([
  ["no execute", []],
  ["inspection plus execution", ["--pending", "--execute"]],
  ["inspection plus password prompt", ["--pending", "--prompt"]],
  ["inspection plus code prompt", ["--pending", "--two-factor"]],
  ["inspection plus service login", ["--pending", "--service-login"]],
  ["inspection plus service prompt", ["--pending", "--prompt-service-login"]],
  ["inline code", ["--execute", "--two-factor=123456"]],
  ["inspection plus recovery", ["--pending", "--recover", "entry"]],
  ["inspection plus bot", ["--pending", "--bot"]],
  ["inspection plus report", ["--pending", "--report", "report.json"]],
  ["missing recovery ID", ["--execute", "--recover"]],
  ["blank recovery ID", ["--execute", "--recover="]],
  ["missing report value", ["--execute", "--report"]],
  ["duplicate profile", ["--execute", "--profile", "test"]],
  ["unknown option", ["--execute", "--recvoer", "entry"]],
  ["bot with recovery", ["--execute", "--recover", "entry", "--bot"]],
  ["unconfigured bot", ["--execute", "--bot"]],
  ["unknown bot version", ["--execute", "--bot", "--report", "bot-version-failure.json"]],
  ["existing report", ["--execute", "--report", "existing.json"]],
  ["history as report", ["--execute", "--report", "backups/acceptance-history.json"]],
  ["in-world report", ["--execute", "--report", "world/report.json"]],
  ["report inside staging", ["--execute", "--report", "staging/report.json"]],
  ["report inside manager metadata", ["--execute", "--report", "state/recovery-pins/report.json"]],
] as const)("refuses %s before any controller request or managed file change", async (_name, flags) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "amp-cli-refusal-"));
  const requests: string[] = [];
  const server = http.createServer((req, res) => {
    requests.push(req.url!);
    res.writeHead(400, { "content-type": "application/json" });
    res.end(JSON.stringify({ success: false, reason: "unexpected fixture call" }));
  });
  try {
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port, apiUrl = "http://127.0.0.1:" + port;
    for (const dir of ["staging", "mods", "world", "backups"]) fs.mkdirSync(path.join(root, dir));
    const profiles = path.join(root, "profiles.json");
    fs.writeFileSync(path.join(root, "existing.json"), "preserve me");
    fs.writeFileSync(profiles, JSON.stringify({ profiles: { test: {
      profileName: "test", displayName: "Test", gameFamily: "generic-amp", enabled: true, purpose: "staging", transport: "local",
      amp: { instanceId: "test", apiUrl },
      paths: { localStagingMods: path.join(root, "staging"), remoteMods: path.join(root, "mods"), remoteSavePath: path.join(root, "world"), localBackupDir: path.join(root, "backups") },
      healthProbe: { host: "127.0.0.1", port, protocol: "tcp" },
    } } }));
    const env = { ...process.env, AMP_API_URL: apiUrl, AMP_USERNAME: "fixture", AMP_PASSWORD: "fixture-secret", AMP_PROFILES_PATH: profiles,
      AMP_STATE_DIR: path.join(root, "state"), MC_AUTH: "", MC_BOT_USERNAME: "" };
    if (_name === "unknown bot version") {
      Object.assign(env, { MC_AUTH: "offline", MC_BOT_USERNAME: "BotFixture", MC_LOADER: "vanilla",
        MC_VERSION: "missing-release-fixture", MC_SERVER_HOST: "127.0.0.1", MC_SERVER_PORT: String(port) });
    }
    const args = flags.map((flag, index) => flags[index - 1] === "--report" ? path.join(root, flag) : flag);
    const invoke = promisify(execFile)(process.execPath, ["scripts/acceptance.mjs", "--profile", "test", ...args], { env, timeout: 10000 });
    await expect(invoke).rejects.toMatchObject({ code: 1, stderr: expect.stringMatching(/--|report|MC_AUTH|already exists|disjoint|bot/i) });
    if (_name === "unknown bot version") {
      // The optional dependencies are absent in a root-only installation.
      await expect(invoke).rejects.toMatchObject({ stderr: expect.stringMatching(/MC_VERSION|Install the optional bot dependencies/) });
      await expect(invoke).rejects.toMatchObject({ stderr: expect.not.stringContaining("missing-release-fixture") });
      expect(fs.existsSync(path.join(root, "bot-version-failure.json"))).toBe(false);
    }
    expect(requests).toEqual([]);
    expect(fs.readFileSync(path.join(root, "existing.json"), "utf8")).toBe("preserve me");
    for (const dir of ["staging", "mods", "world", "backups"]) expect(fs.readdirSync(path.join(root, dir))).toEqual([]);
    expect(fs.existsSync(path.join(root, "state/recovery-pins/report.json"))).toBe(false);
  } finally {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    fs.rmSync(root, { recursive: true, force: true });
  }
});
