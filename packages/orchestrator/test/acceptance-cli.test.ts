import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { expect, it } from "vitest";
import { hasPython, python, runCli } from "../../amp-client/test/cli-terminal.js";

// Real subprocess and HTTP integration against a loopback fixture, not live AMP/game certification.
it.each([
  { transport: "local", interrupt: false, login: "password" }, { transport: "amp", interrupt: false, login: "password" },
  { transport: "local", interrupt: true, login: "password" }, { transport: "amp", interrupt: true, login: "password" },
  { transport: "amp", interrupt: true, login: "interactive" }, { transport: "amp", interrupt: true, login: "service" },
  { transport: "amp", interrupt: true, login: "service prompt" },
  { transport: "amp", interrupt: true, login: "service managed" },
  ...(hasPython() ? [{ transport: "amp", interrupt: false, login: "service python" }] : []),
])("restores the $transport CLI fixture through HTTP (interrupted cleanup $interrupt, $login login)", async ({ transport, interrupt, login }) => {
  const serviceToken = "33333333-3333-4333-8333-333333333333";
  const managed = login === "service managed" || login === "service python";
  const instanceId = managed ? "44444444-4444-4444-8444-444444444444" : "test";
  const managerGrant = "temporary-fixture-manager-authorization";
  const managerSession = "fixture-manager-session";
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "amp-cli-acceptance-"));
  const remote = path.join(root, "server"); let state = "Stopped";
  let starts = 0, stops = 0, requests = 0, refuseCleanup = interrupt;
  let logins = 0, logouts = 0;
  let moduleName = "MinecraftModule";
  const resolve = (p: string) => path.join(remote, p);
  for (const dir of ["server/mods", "server/world/required-empty", "staging", "backups"]) fs.mkdirSync(path.join(root, dir), { recursive: true });
  fs.writeFileSync(resolve("mods/old.jar"), "old"); fs.writeFileSync(resolve("world/save.dat"), "world"); fs.writeFileSync(path.join(root, "staging/new.jar"), "new");
  const server = http.createServer(async (req, res) => {
    requests++;
    try {
      const chunks: Buffer[] = []; for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const args = JSON.parse(Buffer.concat(chunks).toString() || "{}");
      const method = req.url!.split("/API/").at(-1); let result: unknown = { Status: true };
      const child = managed && req.url!.startsWith("/API/ADSModule/Servers/" + instanceId + "/API/");
      if (managed && method !== "Core/Login" && req.headers.authorization !== "Bearer " + (child ? managerSession : "fixture-session")) {
        throw new Error("Unexpected authorization on test route");
      }
      if (managed && !child && !["Core/Login", "Core/Logout", "ADSModule/GetInstances", "ADSModule/ManageInstance"].includes(method!)) {
        throw new Error("Unexpected controller operation");
      }
      switch (method) {
        case "Core/Login":
          logins++;
          if (child) {
            if (req.headers.authorization || args.username !== "fixture" || args.password !== "" || args.token !== managerGrant || args.rememberMe !== false) {
              throw new Error("Wrong manager login");
            }
            result = { success: true, sessionID: managerSession };
            break;
          }
          if (login === "interactive" && (args.username !== "fixture" || args.password !== "fixture-secret" ||
              args.token !== "012345" || args.rememberMe !== false)) throw new Error("Unexpected login data");
          if (login.startsWith("service") && (args.username !== "fixture" || args.password !== "" ||
              args.token !== serviceToken || args.rememberMe !== false)) throw new Error("Invalid service login");
          result = { success: true, sessionID: "fixture-session" };
          break;
        case "Core/Logout":
          if (req.headers.authorization !== "Bearer " + (child ? managerSession : "fixture-session") || "SESSIONID" in args) throw new Error("Unexpected session");
          logouts++;
          break;
        case "ADSModule/GetInstances":
          result = [{ AvailableInstances: [{ InstanceID: instanceId, Running: true, Module: "Minecraft" }] }]; break;
        case "ADSModule/ManageInstance":
          if (child || args.InstanceId !== instanceId) throw new Error("Wrong manager target");
          result = { Status: true, Result: managerGrant }; break;
        case "Core/GetModuleInfo": result = { ModuleName: moduleName, InstanceId: instanceId, AMPVersion: "2.8.0.8" }; break;
        case "Core/GetStatus": result = { State: state, Running: state === "Ready" }; break;
        case "Core/Stop":
          stops++;
          // The baseline, successful deployment, injected failure and rollback all reached start.
          if (starts >= 4 && refuseCleanup) {
            refuseCleanup = false;
            res.writeHead(409, { "content-type": "application/json" });
            res.end(JSON.stringify({ Status: false, Reason: "cleanup interrupted" }));
            return;
          }
          state = "Stopped"; break;
        case "Core/Start": starts++; fs.appendFileSync(resolve("world/save.dat"), "+boot"); fs.mkdirSync(resolve("world/startup-empty"), { recursive: true }); state = "Ready"; break;
        case "FileManagerPlugin/GetDirectoryListing": result = fs.readdirSync(resolve(args.Dir), { withFileTypes: true }).map(e => ({ Filename: e.name, IsDirectory: e.isDirectory(), SizeBytes: e.isDirectory() ? 0 : fs.statSync(path.join(resolve(args.Dir), e.name)).size })); break;
        case "FileManagerPlugin/ReadFileChunk": result = { Status: true, Result: fs.readFileSync(resolve(args.Filename)).subarray(args.Offset, args.Offset + args.ChunkSize).toString("base64") }; break;
        case "FileManagerPlugin/CreateDirectory": fs.mkdirSync(resolve(args.NewPath)); break;
        case "FileManagerPlugin/RenameDirectory": fs.renameSync(resolve(args.oldDirectory), path.join(path.dirname(resolve(args.oldDirectory)), args.NewDirectoryName)); break;
        case "FileManagerPlugin/WriteFileChunk": {
          const data = Buffer.from(args.Data, "base64"); const fd = fs.openSync(resolve(args.Filename), args.Offset ? "r+" : "w");
          try { fs.writeSync(fd, data, 0, data.length, args.Offset); } finally { fs.closeSync(fd); } break;
        }
        default: throw new Error(`Unexpected API endpoint: ${method}`);
      }
      res.setHeader("content-type", "application/json"); res.end(JSON.stringify(result));
    } catch (error) { res.end(JSON.stringify({ Status: false, Reason: String(error) })); }
  });
  server.keepAliveTimeout = 0;
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  const baseUrl = `http://127.0.0.1:${port}`;
  const profilesFile = path.join(root, "profiles.json");
  fs.writeFileSync(profilesFile, JSON.stringify({ profiles: { test: { profileName: "test", displayName: "Test", gameFamily: "generic-amp", enabled: true, purpose: "staging", transport, amp: { instanceId, apiUrl: baseUrl }, paths: { localStagingMods: path.join(root, "staging"), remoteMods: transport === "amp" ? "mods" : resolve("mods"), remoteSavePath: transport === "amp" ? "world" : resolve("world"), localBackupDir: path.join(root, "backups") }, healthProbe: { host: "127.0.0.1", port, protocol: "tcp" } } } }));
  const env = { ...process.env, AMP_API_URL: baseUrl, AMP_USERNAME: login === "service prompt" ? "" : "fixture",
    AMP_PASSWORD: login === "password" ? "fixture-secret" : "", AMP_SERVICE_LOGIN_TOKEN: login === "service" || managed ? serviceToken : "",
    AMP_PROFILES_PATH: profilesFile, AMP_STATE_DIR: path.join(root, "state") };
  const privateValues = ["fixture-secret", "fixture-session", "012345", serviceToken, managerGrant, managerSession];
  const invoke = async (args: string[], environment: NodeJS.ProcessEnv) => {
    const { code, out: stdout, err: stderr } = await runCli(args, environment, undefined, 90000);
    if (code !== 0) throw Object.assign(new Error("CLI failed: " + stderr), { code, stdout });
    return { stdout, stderr };
  };
  const execute = async (args: string[]) => {
    if (login === "password") {
      // A preflight refusal can finish without needing to sign in.
      try { return await invoke(args, env); }
      finally { expect(logouts).toBe(logins); }
    }
    const before = logins;
    if (login === "service python") {
      const doctor = args[0] === "scripts/doctor.mjs";
      const options = doctor ? ["doctor"] : ["acceptance", "--execute"];
      const { stdout, stderr } = await promisify(execFile)(python,
        ["-P", "-B", "scripts/amp-lab.py", ...options, "--profile", "test"],
        { env, windowsHide: true, timeout: 90000 });
      expect(logins).toBe(before + 2);
      expect(logouts).toBe(logins);
      expect(JSON.parse(stdout)).toMatchObject({ success: true, failed: 0, logoutUnconfirmed: false, recoveryError: false });
      for (const value of [...privateValues, instanceId, root]) expect(stdout + stderr).not.toContain(value);
      return { stdout };
    }
    const flags = managed ? ["--service-login", "--managed-login"] : login === "service prompt" ? ["--prompt-service-login"] :
      login === "service" ? ["--service-login"] : ["--prompt", "--two-factor"];
    const input = login === "service prompt" ? ["fixture:" + serviceToken] :
      login === "interactive" ? ["fixture-secret", "012345"] : undefined;
    const { code, out: stdout, err } = await runCli([...args, ...flags], env, input, 90000);
    expect(logins).toBe(before + (managed ? 2 : 1));
    expect(logouts).toBe(logins);
    for (const privateValue of privateValues) expect(stdout + err).not.toContain(privateValue);
    if (code !== 0) throw Object.assign(new Error("CLI failed"), { code, stdout });
    return { stdout };
  };
  try {
    state = "Failed";
    if (login === "service managed") {
      moduleName = "OtherGame";
      await expect(execute(["scripts/doctor.mjs", "--profile", "test", "--acceptance", "--live"]))
        .rejects.toMatchObject({ code: 1, stdout: expect.stringContaining("unexpected-instance-module") });
      expect({ starts, stops, logins, logouts }).toEqual({ starts: 0, stops: 0, logins: 2, logouts: 2 });
      moduleName = "MinecraftModule";
    }
    const doctor = await execute(["scripts/doctor.mjs", "--profile", "test", "--acceptance", "--live"]);
    expect(JSON.parse(doctor.stdout).success).toBe(true); expect(doctor.stdout).not.toContain("fixture-secret");
    expect(state).toBe("Failed");
    state = "Stopped";
    let reportPath = path.join(root, "report.json");
    const command = ["scripts/acceptance.mjs", "--profile", "test", "--execute"];
    const run = (...flags: string[]) => execute([...command, ...flags]);
    if (interrupt) await expect(run("--report", reportPath)).rejects.toMatchObject({ code: 1 });
    else if (login === "service python") {
      await run();
      const reports = fs.readdirSync(path.join(root, "backups")).filter(name => /^acceptance-[0-9a-f-]{36}\.json$/.test(name));
      expect(reports).toHaveLength(1);
      reportPath = path.join(root, "backups", reports[0]);
    } else await run("--report", reportPath);
    const report = JSON.parse(fs.readFileSync(reportPath, "utf8"));
    for (const privateValue of privateValues) expect(JSON.stringify(report)).not.toContain(privateValue);
    expect(report.success, JSON.stringify(report)).toBe(!interrupt);
    expect(report.checks.some((c: { name: string; ok: boolean }) => c.name === "injected-failure" && c.ok)).toBe(true);
    if (interrupt) {
      expect(report.recoveryError).toBeTruthy();
      const history = () => JSON.parse(fs.readFileSync(path.join(root, "backups/acceptance-history.json"), "utf8")) as Array<{ actionId: string; status: string; details: { operationOwner: string } }>;
      const action = history().find(entry => entry.actionId === report.actionId)!;
      expect(action.status).toBe("pending");
      // A crashed command can leave a blank report. Find its ID from the private journal
      // with no AMP credentials and without repairing pins or touching held leases.
      fs.writeFileSync(reportPath, "");
      const inventory = () => fs.readdirSync(root, { recursive: true, encoding: "utf8" }).sort().map(name => {
        const file = path.join(root, name);
        return [name, fs.statSync(file).isFile() ? fs.readFileSync(file).toString("base64") : null];
      });
      const beforeInspect = inventory(), requestCount = requests;
      const inspect = await invoke(["scripts/acceptance.mjs", "--profile", "test", "--pending"],
        { ...process.env, AMP_PROFILES_PATH: profilesFile, AMP_STATE_DIR: path.join(root, "no-repair") });
      expect(JSON.parse(inspect.stdout)).toEqual({ success: true, historyFound: true, pending: [
        { actionId: report.actionId, timestamp: expect.any(String), localEvidence: "verified" },
      ] });
      expect(requests).toBe(requestCount);
      expect(inventory()).toEqual(beforeInspect);
      // The child has exited. Simulate operator review of only this fixture's matching leases.
      let released = 0;
      for (const directory of [root, remote, path.join(root, "state/instance-locks")]) {
        for (const file of fs.readdirSync(directory).filter(name => name.endsWith(".amp-operation.lock"))) {
          const lease = path.join(directory, file);
          expect(JSON.parse(fs.readFileSync(lease, "utf8")).owner).toBe(action.details.operationOwner);
          fs.unlinkSync(lease); released++;
        }
      }
      expect(released).toBe(transport === "amp" ? 2 : 4);
      const before = { starts, stops };
      const original = fs.readFileSync(profilesFile, "utf8"), changed = JSON.parse(original);
      changed.profiles.test.paths.remoteSavePath = transport === "amp" ? "other-world" : resolve("other-world");
      fs.writeFileSync(profilesFile, JSON.stringify(changed));
      await expect(run("--recover", report.actionId)).rejects.toMatchObject({ code: 1, stdout: expect.stringContaining("does not match") });
      expect({ starts, stops }).toEqual(before);
      fs.writeFileSync(profilesFile, original);
      const retry = JSON.parse((await run("--recover", report.actionId)).stdout);
      expect(retry).toMatchObject({ success: true, actionId: report.actionId });
      expect(JSON.parse(fs.readFileSync(retry.reportPath, "utf8")).success).toBe(true);
      expect(history().find(entry => entry.actionId === report.actionId)?.status).toBe("rolled_back");
      expect({ starts, stops }).toEqual({ starts: before.starts, stops: before.stops + 1 });
      await expect(run("--recover", report.actionId)).rejects.toMatchObject({ code: 1, stdout: expect.stringContaining("No captured acceptance") });
      expect({ starts, stops }).toEqual({ starts: before.starts, stops: before.stops + 1 });
    }
    expect(fs.readFileSync(resolve("mods/old.jar"), "utf8")).toBe("old"); expect(fs.existsSync(resolve("mods/new.jar"))).toBe(false);
    expect(fs.readFileSync(resolve("world/save.dat"), "utf8")).toBe("world"); expect(state).toBe("Stopped"); expect(fs.statSync(resolve("world/required-empty")).isDirectory()).toBe(true); expect(fs.existsSync(resolve("world/startup-empty"))).toBe(false);
  } finally {
    server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve()));
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

it("withholds AMP provider diagnostics in doctor --live and acceptance --recover reports", async () => {
  const canary = "CLI_PROVIDER_CANARY_5591";
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "amp-cli-canary-"));
  const remote = path.join(root, "server");
  for (const dir of ["server/mods", "server/world", "staging", "backups"]) fs.mkdirSync(path.join(root, dir), { recursive: true });
  const server = http.createServer(async (req, res) => {
    for await (const _chunk of req) { /* drain */ }
    const method = req.url!.split("/API/").at(-1);
    res.setHeader("content-type", "application/json");
    if (method === "Core/Login") {
      res.end(JSON.stringify({ success: true, sessionID: "fixture-session" }));
      return;
    }
    res.end(JSON.stringify({ Status: false, Reason: `Provider secret detail ${canary}` }));
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as { port: number };
  const apiUrl = `http://127.0.0.1:${port}`;
  const profilesFile = path.join(root, "profiles.json");
  const env = {
    ...process.env,
    AMP_PROFILES_PATH: profilesFile,
    AMP_STATE_DIR: path.join(root, "state"),
    AMP_API_URL: apiUrl,
    AMP_USERNAME: "fixture",
    AMP_PASSWORD: "fixture-password",
  };
  fs.writeFileSync(profilesFile, JSON.stringify({
    version: "4.0.0",
    profiles: {
      test: {
        profileName: "test", displayName: "Test", enabled: true, transport: "local", purpose: "staging",
        amp: { apiUrl, instanceId: "inst-1" }, gameFamily: "generic-amp",
        paths: {
          localStagingMods: path.join(root, "staging"),
          remoteMods: path.join(remote, "mods"),
          remoteSavePath: path.join(remote, "world"),
          localBackupDir: path.join(root, "backups"),
        },
        healthProbe: { host: "127.0.0.1", port: 25565 },
      },
    },
  }));
  try {
    const doctorRes = await runCli(["scripts/doctor.mjs", "--profile", "test", "--live"], env);
    expect(doctorRes.code).toBe(1);
    expect(doctorRes.out + doctorRes.err).not.toContain(canary);
    const doctorJson = JSON.parse(doctorRes.out);
    expect(doctorJson.checks.find((c: { name: string }) => c.name === "amp-status")?.message).toContain("AMP request failed");

    const reportPath = path.join(root, "backups", "canary-report.json");
    const accRes = await runCli(["scripts/acceptance.mjs", "--profile", "test", "--execute", "--report", reportPath], env);
    expect(accRes.code).toBe(1);
    expect(accRes.out + accRes.err).not.toContain(canary);
    expect(fs.readFileSync(reportPath, "utf8")).not.toContain(canary);
  } finally {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});
