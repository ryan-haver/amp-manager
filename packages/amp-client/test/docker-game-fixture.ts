// In-memory responses for the Docker manager flow, including the real file,
// settings, launch, console and world verifiers. No Docker or AMP connection.
import { readFileSync } from "node:fs";
import { gzipSync } from "node:zlib";
import { expect } from "vitest";
import { javaDefaults } from "./lab-game-fixture.js";

export const gameSpec = JSON.parse(readFileSync(new URL("../spec/2.8.0.10-minecraft.json", import.meta.url), "utf8"));
const properties = "online-mode=true\nwhite-list=true\nenforce-whitelist=true\nenable-status=true\nserver-port=25571";
type Data = Record<string, any>;

export function gameManager(id: string, calls: string[], fault: string) {
  let session = false, state = "Stopped", consoleReply = "", score = "", objective = "";
  const files = new Map<string, Buffer>();
  const directories = new Set<string>();
  const config = new Map<string, unknown>(Object.entries(javaDefaults).map(([name, value]) => ["MinecraftModule." + name, value]));
  const setting = (Node: string) => ({ Node, CurrentValue: config.get(Node),
    ...(Node.endsWith(".ServerType") ? { EnumValues: { 10: "Official" } } : {}) });
  const info = { ModuleName: "MinecraftModule", InstanceId: fault === "wrong-id" ? "other" : id, AMPVersion: "2.8.0.10" };
  const executeOperation = async (name: string, args: Data, route: unknown, contract: string) => {
    calls.push(name);
    expect(session).toBe(true);
    expect(route).toBeUndefined();
    expect(contract).toBe("2026-12-13");
    switch (name) {
      case "Core/GetModuleInfo": return info;
      case "Core/GetAPISpec": return fault === "contract" ? {} : gameSpec;
      case "Core/GetStatus": {
        const State = state;
        if (state === "Starting") state = "Ready";
        return { State };
      }
      case "Core/GetTasks": return [];
      case "Core/GetUserList": return fault === "player" ? { unexpected: {} } : {};
      case "Core/Logout":
        if (fault === "logout") throw new Error("logout");
        session = false;
        return;
      case "Core/GetConfigs": return args.nodes.map(setting);
      case "Core/GetConfig": return setting(args.node);
      case "Core/SetConfig": config.set(args.node, args.value); return { Status: true };
      case "Core/SetConfigs":
        for (const [node, value] of Object.entries(args.data)) config.set(node, value);
        return true;
      case "FileManagerPlugin/GetDirectoryListing": {
        const prefix = args.Dir ? args.Dir + "/" : "";
        const contents = [...files.entries()].filter(([k]) => k.startsWith(prefix) && !k.slice(prefix.length).includes("/"))
          .map(([path, data]) => ({ Name: path.slice(prefix.length), Size: data.length, IsDirectory: false }));
        const folders = args.Dir ? [] : [...directories].map(Name => ({ Name, IsDirectory: true }));
        return [...contents, ...folders];
      }
      case "FileManagerPlugin/CreateDirectory": directories.add(args.NewPath); return;
      case "FileManagerPlugin/WriteFileChunk": files.set(args.Filename, Buffer.from(args.Data, "base64")); return;
      case "FileManagerPlugin/ReadFileChunk":
        return { Result: fault === "readback" ? "" : files.get(args.Filename)!.toString("base64") };
      case "FileManagerPlugin/RenameFile": {
        const path = args.Filename.slice(0, args.Filename.lastIndexOf("/") + 1) + args.NewFilename;
        files.set(path, files.get(args.Filename)!);
        files.delete(args.Filename);
        return;
      }
      case "Core/UpdateApplication": files.set("server.jar", Buffer.alloc(1024 * 1024)); return;
      case "FileManagerPlugin/CalculateFileMD5Sum": return { Result: "a".repeat(32) };
      case "MinecraftModule/AcceptEULA":
        if (fault !== "agreement") files.set("eula.txt", Buffer.from("eula=true"));
        return true;
      case "Core/Start":
        files.set("server.properties", Buffer.from(properties));
        directories.add("world");
        state = "Ready";
        return;
      case "Core/Restart": state = "Starting"; return;
      case "Core/Stop":
        state = "Stopped";
        files.set("world/level.dat", gzipSync(Buffer.alloc(48, fault === "world" ? 0 : 10)));
        return;
      case "Core/GetUpdates": {
        const pending = consoleReply;
        consoleReply = "";
        return { ConsoleEntries: pending ? [{ Contents: pending }] : [] };
      }
      case "Core/SendConsoleMessage":
        if (args.message.startsWith("scoreboard objectives add ")) {
          objective = args.message.split(" ")[3];
          consoleReply = "Created new objective " + objective;
        } else if (args.message.startsWith("scoreboard players set AmpProbe ")) {
          score = args.message.split(" ").at(-1);
          consoleReply = "Set [" + objective + "] for AmpProbe to " + score;
        } else if (args.message === "scoreboard players get AmpProbe " + objective) {
          consoleReply = "AmpProbe has " + score + " [" + objective + "]";
        } else if (args.message === "save-all flush") consoleReply = "Saved the game";
        else throw new Error("unexpected-console-command");
        return;
      default: throw new Error("unexpected manager operation " + name);
    }
  };
  return {
    getApiUrl: () => fault === "origin" ? "https://fixture.invalid" : "http://127.0.0.1:8080",
    getSessionId: () => session ? "test" : undefined,
    readPublic: async () => ({ ModuleName: "", AMPVersion: "" }),
    api: { Core: { Login: async (args: Data) => {
      expect(args).toEqual({ username: "LabOwner", password: "", token: "fixture-only", rememberMe: false });
      calls.push("Core/Login");
      session = true;
    } } },
    executeOperation,
  };
}
