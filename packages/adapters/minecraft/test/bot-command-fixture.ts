import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { Script } from "node:vm";
import { type Mock, vi } from "vitest";

const scripts = path.resolve("mineflayer-bot");
interface BotRun {
  bot: EventEmitter & { version: string; _client: object; entity: { id: number; position: { x: number; y: number; z: number } };
    game: { dimension: string; maxPlayers: number; difficulty: string }; chat: Mock; quit: Mock; loadPlugin: Mock };
  createBot: Mock;
  forge: Mock;
  process: EventEmitter & { exitCode?: number };
  logs: string[];
  errors: string[];
  exits: number[];
  exports: Record<string, any>;
  report: () => Record<string, any>;
}
type Command = "connect-test" | "acceptance" | "mod-validator" | "create-mechanics-test" |
  "inventory-test" | "jei-client-test" | "pathfinding-test" | "adventure-guide-bot";
export const privateBot = { MC_SERVER_HOST: "127.0.0.1", MC_SERVER_PORT: "25568", MC_BOT_USERNAME: "Sample",
  MC_AUTH: "offline", MC_VERSION: "1.20.1" };

/** Execute the unmodified bot entry point in its own global scope. Only the local
 * parser modules are loaded from disk. No real client, socket or process exit. */
export function runBot(command: Command, env: Record<string, string> = {}, options: {
  args?: string[]; forgeFails?: boolean; pipeError?: boolean; modules?: Record<string, unknown>;
} = {}): BotRun {
  const filename = path.join(scripts, command + (command === "acceptance" ? ".cjs" : ".js"));
  const local = createRequire(filename);
  const bot = Object.assign(new EventEmitter(), {
    version: "1.20.1", _client: {}, entity: { id: 3, position: { x: 1.4, y: 70.6, z: -3 } },
    game: { dimension: "overworld", maxPlayers: 3, difficulty: "normal" },
    chat: vi.fn(), quit: vi.fn(), loadPlugin: vi.fn(),
  });
  const createBot = vi.fn((_config: Record<string, any>) => bot);
  const forge = vi.fn(() => { if (options.forgeFails) throw new Error("Forge unavailable"); });
  const logs: string[] = [], errors: string[] = [], exits: number[] = [];
  const process = Object.assign(new EventEmitter(), {
    argv: ["node", filename, ...options.args ?? []], env, exitCode: undefined as number | undefined,
    stdout: { write(body: string, complete: (error?: Error) => void) {
      logs.push(body);
      complete(options.pipeError ? new Error("pipe closed") : undefined);
    } },
    exit(code: number) { this.exitCode = code; exits.push(code); },
  });
  const context = {
    __dirname: scripts, __filename: filename, module: { exports: {} as Record<string, any> }, process,
    Date, setTimeout, setInterval, clearTimeout, clearInterval,
    console: { log: (...line: unknown[]) => logs.push(line.join(" ")), error: (...line: unknown[]) => errors.push(line.join(" ")) },
    require(name: string) {
      if (options.modules && Object.hasOwn(options.modules, name)) return options.modules[name];
      if (name === "mineflayer") return { createBot, oldestSupportedVersion: "1.8.9", latestSupportedVersion: "1.21.2" };
      if (name === "mineflayer-pathfinder") return { pathfinder: vi.fn() };
      if (name === "mineflayer-collectblock") return { plugin: vi.fn() };
      if (name === "minecraft-protocol-forge/src/client/autoVersionForge") return forge;
      if (/^\.\/lib\/[a-z-]+$/.test(name)) return local(name);
      throw new Error("Unexpected bot dependency " + name);
    },
  };
  new Script(readFileSync(filename, "utf8"), { filename: pathToFileURL(filename).href }).runInNewContext(context);
  return { bot, createBot, forge, process, logs, errors, exits, exports: context.module.exports,
    report: () => JSON.parse(logs.at(-1)!) };
}
