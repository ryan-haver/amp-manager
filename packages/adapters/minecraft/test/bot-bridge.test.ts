import { EventEmitter } from "node:events";
import { createRequire } from "node:module";
import { describe, expect, it, vi } from "vitest";
import { MineflayerBridge, botProcessEnv, parseJsonFromStdout } from "../src/bot-bridge.js";

const require = createRequire(import.meta.url);
const botLib = (name: string) => require(`../../../../mineflayer-bot/lib/${name}.js`);

type Spawn = typeof import("node:child_process").spawn;

/** Fake child process that prints `stdout` and exits with `exitCode`. */
function fakeSpawn(stdout: string, exitCode: number) {
  const calls: Array<{ env: NodeJS.ProcessEnv }> = [];
  const spawn = vi.fn((_command: string, _args: string[], options: { env: NodeJS.ProcessEnv }) => {
    calls.push({ env: options.env });
    const proc = new EventEmitter() as EventEmitter & { stdout: EventEmitter; stderr: EventEmitter; kill: () => void };
    proc.stdout = new EventEmitter();
    proc.stderr = new EventEmitter();
    proc.kill = vi.fn();
    setTimeout(() => { proc.stdout.emit("data", Buffer.from(stdout)); proc.emit("close", exitCode); }, 1);
    return proc;
  });
  return { spawn: spawn as unknown as Spawn, calls };
}

describe("MineflayerBridge (review #28)", () => {
  it("does not treat a Forge kick as a passing connect test unless the caller opts in", async () => {
    const { spawn, calls } = fakeSpawn(JSON.stringify({ tests: [] }), 0);
    const bridge = new MineflayerBridge({ spawnImpl: spawn, botScriptsDir: "bots" });
    await bridge.runConnectTest({ host: "localhost", port: 25565 });
    await bridge.runConnectTest({ host: "localhost", port: 25565, allowForgeKick: true });
    expect(calls[0].env.MC_ALLOW_FORGE_KICK).toBe("false");
    expect(calls[1].env.MC_ALLOW_FORGE_KICK).toBe("true");
  });

  it("reports exit code 2 as a timeout only when the script says so", async () => {
    const refused = fakeSpawn(JSON.stringify({ error: "connect ECONNREFUSED 127.0.0.1:25565", tests: [] }), 2);
    const refusedResult = await new MineflayerBridge({ spawnImpl: refused.spawn, botScriptsDir: "bots" }).runModValidator({ expectedMods: ["jei"] });
    expect(refusedResult).toMatchObject({ success: false, exitCode: 2, timedOut: false, error: "connect ECONNREFUSED 127.0.0.1:25565" });

    const timeout = fakeSpawn(JSON.stringify({ error: "Validation timeout", tests: [] }), 2);
    const timeoutResult = await new MineflayerBridge({ spawnImpl: timeout.spawn, botScriptsDir: "bots" }).runModValidator({ expectedMods: ["jei"] });
    expect(timeoutResult).toMatchObject({ success: false, exitCode: 2, timedOut: true });
  });

  it("recovers the bot report when a library prints an object before it", async () => {
    const stdout = [
      "Error: connect ECONNREFUSED 127.0.0.1:25565",
      "    at TCPConnectWrap.afterConnect [as oncomplete] (node:net:1637:16) {",
      "  errno: -4078,",
      "  code: 'ECONNREFUSED'",
      "}",
      JSON.stringify({ botName: "TestBot", error: "connect ECONNREFUSED 127.0.0.1:25565", tests: [{ name: "Connection Error", passed: false, message: "x" }] }, null, 2),
    ].join("\n");
    expect(parseJsonFromStdout(stdout)).toMatchObject({ botName: "TestBot", error: "connect ECONNREFUSED 127.0.0.1:25565" });

    const { spawn } = fakeSpawn(stdout, 1);
    const result = await new MineflayerBridge({ spawnImpl: spawn, botScriptsDir: "bots" }).probeServer({ host: "127.0.0.1", port: 25565 });
    expect(result.online).toBe(false);
    expect(result.error).toBe("connect ECONNREFUSED 127.0.0.1:25565");
    expect(result.details).toMatchObject({ botName: "TestBot" });
  });

  it("parses plain reports and rejects non-reports", () => {
    expect(parseJsonFromStdout('{"a":1}')).toEqual({ a: 1 });
    expect(parseJsonFromStdout("")).toBeUndefined();
    expect(parseJsonFromStdout("no json here")).toBeUndefined();
    expect(parseJsonFromStdout("[1,2,3]")).toBeUndefined();
  });

  it("validates staging bot settings before connecting or changing server state", () => {
    const { acceptanceOptions } = botLib("acceptance-options");
    const env = { MC_SERVER_HOST: "localhost", MC_BOT_USERNAME: "TestBot", MC_AUTH: "offline" };
    expect(acceptanceOptions(env)).toMatchObject({ loader: "vanilla", options: { host: "localhost", port: 25565, username: "TestBot", auth: "offline" } });
    for (const MC_SERVER_PORT of ["", "0", "-1", "1e3", "65536"]) expect(() => acceptanceOptions({ ...env, MC_SERVER_PORT })).toThrow(/MC_SERVER_PORT/);
    expect(() => acceptanceOptions({ ...env, MC_AUTH: "" })).toThrow(/MC_AUTH/);
    expect(() => acceptanceOptions({ ...env, MC_BOT_USERNAME: " " })).toThrow(/MC_BOT_USERNAME/);
    expect(() => acceptanceOptions({ ...env, MC_LOADER: "forge-legacy", MC_VERSION: "1.20.1" })).toThrow(/Legacy Forge/);
    expect(acceptanceOptions({ ...env, MC_LOADER: "forge-legacy", MC_VERSION: "1.12.2" })).toMatchObject({ loader: "forge-legacy", options: { version: "1.12.2" } });
  });

  it("uses the installed bot's Java range and permits patch releases on the latest supported protocol", () => {
    const { supportsBotVersion } = botLib("acceptance-options");
    const client = { oldestSupportedVersion: "first", latestSupportedVersion: "last" };
    const lookup = Object.assign((name: string) => {
      if (name === "missing") return undefined;
      if (name === "invalid") throw new Error("private version lookup");
      return { version: { type: name === "other" ? "bedrock" : "pc", version: name === "new-protocol" ? 776 : 775,
        "<": (version: string) => name === "old" && version === "first",
        ">": (version: string) => ["patch", "new-protocol"].includes(name) && version === "last" } };
    }, { versionsByMinecraftVersion: { pc: { last: { version: 775 } } } });
    for (const release of ["first", "last", "patch"]) expect(supportsBotVersion(release, client, lookup)).toBe(true);
    for (const release of ["", "old", "missing", "other", "invalid", "new-protocol"]) {
      expect(supportsBotVersion(release, client, lookup)).toBe(false);
    }
    expect(supportsBotVersion("last", {}, lookup)).toBe(false);
  });

  it("does not hand manager secrets to the bot process", async () => {
    const env = botProcessEnv({
      PATH: "/usr/bin", HOME: "/home/amp", MC_VERSION: "1.20.1", MC_AUTH_CACHE: "/cache",
      AMP_PASSWORD: "p", AMP_CREDENTIALS_SECRET: "s", AMP_CONTROLLER_URL: "https://amp", RCON_PASSWORD: "r", GITHUB_TOKEN: "t", MY_API_KEY: "k",
    });
    expect(env).toEqual({ PATH: "/usr/bin", HOME: "/home/amp", MC_VERSION: "1.20.1", MC_AUTH_CACHE: "/cache" });

    process.env.AMP_TEST_BRIDGE_SECRET = "leak";
    try {
      const { spawn, calls } = fakeSpawn("{}", 0);
      await new MineflayerBridge({ spawnImpl: spawn, botScriptsDir: "bots" }).runConnectTest();
      expect(calls[0].env).not.toHaveProperty("AMP_TEST_BRIDGE_SECRET");
      expect(calls[0].env).not.toHaveProperty("AMP_CREDENTIALS_SECRET");
      expect(calls[0].env.MC_SERVER_HOST).toBe("localhost");
    } finally { delete process.env.AMP_TEST_BRIDGE_SECRET; }
  });
});

describe("mineflayer-bot script helpers (review #24)", () => {
  const { parseModListMessage, evaluateExpectedMods } = botLib("mod-list");
  const { countRecipes, recipesForItem, ingredientCount } = botLib("recipes");
  const { isModRequirementKick, kickReasonText } = botLib("kick-reasons");

  it("parses four-part and letter-suffixed mod versions in full", () => {
    expect(parseModListMessage("[JEI] v15.2.0.27").mods).toEqual([{ name: "jei", version: "15.2.0.27" }]);
    expect(parseModListMessage("create (0.5.1f)").mods).toEqual([{ name: "create", version: "0.5.1f" }]);
    expect(parseModListMessage("create (0.5.1f), geckolib (4.4.9)").mods).toEqual([
      { name: "create", version: "0.5.1f" }, { name: "geckolib", version: "4.4.9" },
    ]);
    expect(parseModListMessage("Mods: JEI, create (0.5.1f), geckolib@4.4.9, fabric-api 0.92.2+1.20.1").mods).toEqual([
      { name: "jei" }, { name: "create", version: "0.5.1f" }, { name: "geckolib", version: "4.4.9" }, { name: "fabric-api", version: "0.92.2+1.20.1" },
    ]);
    expect(parseModListMessage("7 mods loaded")).toEqual({ mods: [], modCount: 7 });
    expect(parseModListMessage("<Steve> hello there").mods).toEqual([]);
  });

  it("accumulates a mod list spread over several chat lines", () => {
    // The old script stopped parsing after the first matching line ("3 mods loaded").
    const found = ["3 mods loaded", "[JEI] v15.2.0.27", "create (0.5.1f)", "geckolib (4.4.9)"].flatMap(line => parseModListMessage(line).mods);
    const result = evaluateExpectedMods(found, ["jei", "create", "geckolib"], ["15.2.0.27", "0.5.1f", "4.4.9"]);
    expect(result.allPassed).toBe(true);
    expect(result.tests.map((test: { name: string }) => test.name)).toEqual(["Mod: jei", "Mod: create", "Mod: geckolib"]);
  });

  it("requires an exact mod name: create_deco does not satisfy create", () => {
    const result = evaluateExpectedMods([{ name: "create_deco", version: "2.0.2" }, "jei"], ["create", "jei"]);
    expect(result.allPassed).toBe(false);
    expect(result.tests).toEqual([
      { name: "Mod: create", passed: false, message: "create NOT FOUND" },
      { name: "Mod: jei", passed: true, message: "jei found on server" },
    ]);
  });

  it("fails a version mismatch and keeps versions positional when one is omitted", () => {
    const found = [{ name: "jei", version: "15.2.0.27" }, { name: "create", version: "0.5.1e" }, "geckolib"];
    const result = evaluateExpectedMods(found, ["JEI", "create", "geckolib"], ["15.2.0.27", "", "4.4.9"]);
    expect(result.allPassed).toBe(true);
    expect(result.tests[2].message).toMatch(/unverified/);
    const mismatch = evaluateExpectedMods(found, ["create"], ["0.5.1f"]);
    expect(mismatch.allPassed).toBe(false);
    expect(mismatch.tests).toEqual([{ name: "Mod: create (version)", passed: false, message: "create found on server (version 0.5.1e - expected 0.5.1f)" }]);
  });

  it("reads minecraft-data's recipes object, which is keyed by result item id", () => {
    const recipes = {
      "23": [{ ingredients: [110], result: { count: 4, id: 23 } }, { ingredients: [144], result: { count: 4, id: 23 } }],
      "278": [{ inShape: [[23, 23], [23, null]], result: { count: 1, id: 278 } }],
    };
    expect(countRecipes(recipes)).toBe(3);
    expect(recipesForItem(recipes, 23)).toHaveLength(2);
    expect(recipesForItem(recipes, 999)).toEqual([]);
    expect(ingredientCount(recipesForItem(recipes, 278)[0])).toBe(3);
    expect(ingredientCount(recipesForItem(recipes, 23)[0])).toBe(1);
    // A flat array (the shape the old script assumed) still works.
    expect(countRecipes(Object.values(recipes).flat())).toBe(3);
    expect(recipesForItem(Object.values(recipes).flat(), 278)).toHaveLength(1);
    expect(countRecipes(undefined)).toBe(0);
  });

  it("recognises mod-requirement kicks without matching unrelated mentions of Forge", () => {
    expect(isModRequirementKick("Mod rejections [MissingMod: create 0.5.1]")).toBe(true);
    expect(isModRequirementKick("Connection closed - mismatched mod channel list")).toBe(true);
    expect(isModRequirementKick("This server has mods that require Forge to be installed on the client.")).toBe(true);
    expect(isModRequirementKick({ translate: "disconnect.genericReason", with: ["Channels [create:main] rejected their client side version number"] })).toBe(true);
    expect(isModRequirementKick("You are banned from Forge Realms")).toBe(false);
    expect(isModRequirementKick("Server is full")).toBe(false);
    expect(kickReasonText({ text: "bye" })).toBe('{"text":"bye"}');
  });
});
