import { EventEmitter } from "node:events";
import { Socket } from "node:net";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";

const spawnMock = vi.fn();
vi.mock("node:child_process", () => ({ spawn: (...args: unknown[]) => spawnMock(...args) }));

const driverPath = "../../../scripts/lib/amp-docker-driver.mjs";
const labCliPath = "../../../scripts/amp-docker-lab.mjs";
const runtimeCliPath = "../../../scripts/amp-docker-runtime.mjs";

function fakeChild(handler: (stdin: PassThrough, stdout: PassThrough, child: EventEmitter) => void) {
  const child = new EventEmitter() as EventEmitter & { stdin: PassThrough; stdout: PassThrough };
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  handler(child.stdin, child.stdout, child);
  return child;
}

afterEach(() => {
  spawnMock.mockReset();
  vi.restoreAllMocks();
  process.exitCode = 0;
});

describe("amp-docker-driver real command, channel and boot coverage", () => {
  it("runs command, channel, boot, localFetch 204/205 and cleanup size/stop branches", async () => {
    const id = "a".repeat(64);
    const networkId = "b".repeat(64);
    let containerName = "", netName = "", ownerTag = "", running = false;
    let firstSizeFail = false;

    const setupSpawn = (mode: "ok" | "channel-fail" | "exec-error" | "size-error" | "size-nan") => {
      firstSizeFail = mode === "size-error";
      let emittedStdinError = false;
      spawnMock.mockImplementation((_bin: string, fullArgs: string[]) => {
        const args = fullArgs.slice(2); // strip --context desktop-linux
        const [action, sub] = args;
        return fakeChild((stdin, stdout, child) => {
          const reply = (text: string, code = 0) => {
            queueMicrotask(() => {
              if (!emittedStdinError) {
                emittedStdinError = true;
                stdin.emit("error", new Error("epipe"));
              }
              if (text) stdout.write(text);
              stdout.end();
              child.emit("close", code);
            });
          };
          if (action === "context") return reply("npipe:////./pipe/dockerDesktopLinuxEngine\n");
          if (action === "info") return reply("docker-desktop linux x86_64\n");
          if (action === "ps") return reply("");
          if (action === "network" && sub === "create") {
            ownerTag = args[args.indexOf("--label") + 1];
            netName = args.at(-1)!;
            return reply(networkId + "\n");
          }
          const labels = { [ownerTag.split("=")[0]]: ownerTag.split("=")[1] };
          if (action === "network" && sub === "inspect") {
            const net: Record<string, unknown> = { Id: networkId, Name: netName, Labels: labels, Driver: "bridge" };
            if (running) net.Containers = { [id]: {} };
            else if (mode !== "size-nan") net.Containers = {};
            return reply(JSON.stringify([net]));
          }
          if (action === "create") {
            containerName = args[args.indexOf("--name") + 1];
            return reply(id + "\n");
          }
          if (action === "container" && args.includes("--size")) {
            if (firstSizeFail) return reply("", 1);
            if (mode === "size-nan") return reply("not-a-number\n");
            return reply("4096\n");
          }
          if (action === "container") {
            return reply(JSON.stringify([{
              Id: id, Name: "/" + containerName,
              State: { Status: running ? "running" : "created", Running: running },
              Config: { Image: "ubuntu@sha256:168a88cc61bdd95c8f871e3903d4e0a525e340c2b28a70dadd6d1503ecc7c391",
                Hostname: "amp-lab", Labels: labels },
              HostConfig: { Privileged: false, NanoCpus: 1e9, Memory: 2 ** 31, MemorySwap: 2 ** 31,
                PidsLimit: 512, RestartPolicy: { Name: "no" }, SecurityOpt: ["no-new-privileges"],
                CapDrop: ["CAP_NET_RAW"], LogConfig: { Type: "none" }, NetworkMode: netName,
                ...(mode === "size-nan" ? {} : { PortBindings: {} }) },
              NetworkSettings: mode === "size-nan" ? {} : { Ports: {} }, Mounts: [],
            }]));
          }
          if (action === "start") { running = true; return reply(""); }
          if (action === "stop") { running = false; return reply(""); }
          if (action === "rm") return reply(id + "\n");
          if (action === "network" && sub === "rm") return reply("");
          if (action === "exec") {
            if (mode === "exec-error" && args.includes("bash")) {
              queueMicrotask(() => child.emit("error", new Error("enoent")));
              return;
            }
            if (args.includes("bash")) return reply("installing\n");
            if (args.includes("transport") || (args.includes("python3") && !args.includes("quick"))) {
              const isTransport = args.includes("transport");
              if (mode === "channel-fail" && isTransport) {
                queueMicrotask(() => { stdout.end(); child.emit("close", 1); });
                return;
              }
              queueMicrotask(() => stdout.write("ready\n"));
              stdin.on("data", chunk => {
                for (const line of chunk.toString().split("\n").filter(Boolean)) {
                  if (isTransport) {
                    const [route] = JSON.parse(line);
                    if (route.endsWith("/NoContent")) stdout.write(JSON.stringify([204, ""]) + "\n");
                    else stdout.write(JSON.stringify([200, Buffer.from(JSON.stringify({ ok: true })).toString("base64")]) + "\n");
                  } else {
                    stdout.write(JSON.stringify({ file: 1, mail: 0, event: 0, catalog: 2 }) + "\n");
                  }
                }
              });
              stdin.on("end", () => { stdout.end(); child.emit("close", 0); });
              return;
            }
            return reply("");
          }
          return reply("", 1);
        });
      });
    };

    const { runLocalLab, localFetch } = await import(driverPath);

    // Full boot path including counts(), manager(), installJava() and 204/205 localFetch
    setupSpawn("ok");
    const ok = await runLocalLab(async ({ client, counts, manager, installJava }: any) => {
      expect(await counts()).toEqual({ file: 1, mail: 0, event: 0, catalog: 2 });
      const managed = manager("11111111-1111-1111-1111-111111111111");
      expect(managed.getApiUrl()).toBe("http://127.0.0.1:8080");
      await installJava();
      expect(client.getApiUrl()).toBe("http://127.0.0.1:8080");
      return { ok: true };
    });
    expect(ok.phase).toBe("complete");
    expect(ok.removed).toBe(true);
    expect(ok.layerBytes).toBe(4096);

    // 204, 205 empty response bodies and 404 client error status
    const fetch204 = localFetch(async () => JSON.stringify([204, ""]));
    const res204 = await fetch204("http://127.0.0.1:8080/API/Core/Dummy", { method: "POST", redirect: "error", headers: {}, body: "{}" });
    expect(res204.status).toBe(204);
    const fetch205 = localFetch(async () => JSON.stringify([205, ""]));
    const res205 = await fetch205("http://127.0.0.1:8080/API/Core/Dummy", { method: "POST", redirect: "error", headers: {}, body: "{}" });
    expect(res205.status).toBe(205);
    const fetch404 = localFetch(async () => JSON.stringify([404, "e30="]));
    const res404 = await fetch404("http://127.0.0.1:8080/API/Core/Dummy", { method: "POST", redirect: "error", headers: {}, body: "{}" });
    expect(res404.status).toBe(404);

    // Channel failure, exec spawn error, SizeRw failure and non-integer SizeRw / optional port fields
    setupSpawn("channel-fail");
    expect((await runLocalLab(async () => ({}))).failed).toBe(true);
    setupSpawn("exec-error");
    expect((await runLocalLab(async () => ({}))).failed).toBe(true);
    setupSpawn("size-error");
    const noSize = await runLocalLab(async () => ({ ok: true }));
    expect(noSize.removed).toBe(true);
    expect(noSize.layerBytes).toBeUndefined();
    setupSpawn("size-nan");
    const nanSize = await runLocalLab(async () => ({ ok: true }));
    expect(nanSize.removed).toBe(true);
    expect(nanSize.layerBytes).toBeUndefined();
  });
});

describe("amp-docker-lab and amp-docker-runtime CLI entrypoints", () => {
  it("exercises amp-docker-lab.mjs plan, invalid flags, execute pass, execute fail and require-all", async () => {
    const originalArgv = process.argv;
    const logs: string[] = [];
    const errs: string[] = [];
    vi.spyOn(console, "log").mockImplementation((msg: string) => { logs.push(msg); });
    vi.spyOn(console, "error").mockImplementation((msg: string) => { errs.push(msg); });

    const runCli = async (args: string[], labResult?: object) => {
      vi.resetModules();
      logs.length = 0;
      errs.length = 0;
      process.exitCode = 0;
      process.argv = ["node", "scripts/amp-docker-lab.mjs", ...args];
      if (labResult) {
        vi.doMock(driverPath, () => ({
          runLocalLab: async (fn: any) => {
            await fn({ client: {}, counts: async () => ({}) });
            return labResult;
          },
        }));
        vi.doMock("../../../scripts/lib/amp-docker-proof.mjs", async original => ({
          ...await original<object>(),
          exerciseController: async (_client: any, cases: any) => {
            await cases.restart({ restart: async () => {} });
            return (labResult as any).proof;
          },
        }));
      }
      await import(labCliPath + "?case=" + Math.random());
      return { exitCode: process.exitCode, logs: [...logs], errs: [...errs] };
    };

    try {
      expect((await runCli(["--bad"])).exitCode).toBe(2);
      expect((await runCli(["--require-all"])).exitCode).toBe(2);
      const plan = await runCli([]);
      expect(plan.exitCode).toBe(0);
      expect(JSON.parse(plan.logs[0]).mode).toBe("plan");

      const pass = await runCli(["--execute"], { phase: "complete", removed: true, proof: { ok: true, remaining: ["Core/Sleep"] } });
      expect(pass.exitCode).toBe(0);
      expect(JSON.parse(pass.logs[0]).suitePassed).toBe(true);

      const reqAll = await runCli(["--execute", "--require-all"], { phase: "complete", removed: true, proof: { ok: true, remaining: ["Core/Sleep"] } });
      expect(reqAll.exitCode).toBe(1);

      const failed = await runCli(["--execute"], { phase: "install", removed: true, proof: { ok: false, remaining: [] } });
      expect(failed.exitCode).toBe(1);
    } finally {
      process.argv = originalArgv;
      vi.doUnmock(driverPath);
      vi.doUnmock("../../../scripts/lib/amp-docker-proof.mjs");
    }
  });

  it("exercises amp-docker-runtime.mjs stdin validation, pass, fail, eula and key leak guard", async () => {
    const originalArgv = process.argv;
    const originalStdin = process.stdin;
    const originalPlatform = process.platform;
    const logs: string[] = [];
    const errs: string[] = [];
    vi.spyOn(console, "log").mockImplementation((msg: string) => { logs.push(msg); });
    vi.spyOn(console, "error").mockImplementation((msg: string) => { errs.push(msg); });

    const makePipe = (payload: string, asSocket = true, isTTY = false) => {
      const stream = Object.create(asSocket ? Socket.prototype : Object.prototype);
      stream.isTTY = isTTY;
      stream[Symbol.asyncIterator] = async function* () {
        yield Buffer.from(payload, "utf8");
      };
      return stream;
    };

    const runCli = async (args: string[], stdinStream: unknown, labResult?: object, platform = "win32") => {
      vi.resetModules();
      logs.length = 0;
      errs.length = 0;
      process.exitCode = 0;
      process.argv = ["node", "scripts/amp-docker-runtime.mjs", ...args];
      Object.defineProperty(process, "platform", { value: platform, configurable: true });
      Object.defineProperty(process, "stdin", { value: stdinStream, configurable: true });
      vi.doMock(driverPath, () => ({
        runLocalLab: async (fn: any) => {
          await fn({});
          return labResult;
        },
      }));
      vi.doMock("../../../scripts/lib/amp-docker-runtime.mjs", async original => ({
        ...await original<object>(),
        licensedSuite: async () => (labResult as any)?.proof,
      }));
      await import(runtimeCliPath + "?case=" + Math.random());
      return { exitCode: process.exitCode, logs: [...logs], errs: [...errs] };
    };

    const key = "valid-runtime-key-1234";
    try {
      // Invalid platform / flags / non-socket / TTY / oversized input
      expect((await runCli(["--runtime-stdin"], makePipe(key), undefined, "linux")).exitCode).toBe(2);
      expect((await runCli([], makePipe(key))).exitCode).toBe(2);
      expect((await runCli(["--runtime-stdin"], makePipe(key, true, true))).exitCode).toBe(2);
      expect((await runCli(["--runtime-stdin"], makePipe(key, false))).exitCode).toBe(2);
      expect((await runCli(["--runtime-stdin"], makePipe("a".repeat(130)))).exitCode).toBe(2);

      const ok = await runCli(["--runtime-stdin"], makePipe(key), {
        name: "mm-amp-lab-1", phase: "complete", layerBytes: 100, removed: true,
        proof: { ok: true, loggedOut: true, successful: [], unconfirmed: [],
          game: { loggedOut: true, fileRestored: true, worldReloaded: false } },
      });
      expect(ok.exitCode).toBe(0);
      expect(JSON.parse(ok.logs[0]).passed).toBe(true);

      const eulaOk = await runCli(["--runtime-stdin", "--accept-minecraft-eula"], makePipe(key), {
        name: "mm-amp-lab-2", phase: "complete", layerBytes: 100, removed: true,
        proof: { ok: true, loggedOut: true, successful: [], unconfirmed: [],
          game: { loggedOut: true, fileRestored: true, worldReloaded: true } },
      });
      expect(eulaOk.exitCode).toBe(0);

      const failRun = await runCli(["--runtime-stdin"], makePipe(key), {
        name: "mm-amp-lab-3", phase: "checks", layerBytes: 100, removed: true,
        proof: { ok: false, loggedOut: true, successful: [], unconfirmed: [],
          game: { loggedOut: true, fileRestored: false, worldReloaded: false } },
      });
      expect(failRun.exitCode).toBe(1);

      const leaked = await runCli(["--runtime-stdin"], makePipe(key), {
        name: key, phase: "complete", layerBytes: 100, removed: true,
        proof: { ok: true, loggedOut: true, successful: [], unconfirmed: [],
          game: { loggedOut: true, fileRestored: true, worldReloaded: false } },
      });
      expect(leaked.exitCode).toBe(2);
    } finally {
      process.argv = originalArgv;
      Object.defineProperty(process, "platform", { value: originalPlatform, configurable: true });
      Object.defineProperty(process, "stdin", { value: originalStdin, configurable: true });
      vi.doUnmock(driverPath);
      vi.doUnmock("../../../scripts/lib/amp-docker-runtime.mjs");
    }
  });
});
