import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ConfigValidationReport } from "@amp-manager/types";
import { createAmpMcpServer } from "../src/index.js";

describe("configuration inspection, edits and persistent rollback", () => {
  let root: string;
  const server = () => createAmpMcpServer({ profilesFilePath: path.join(root, "profiles.json") });
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "amp-config-flow-"));
    vi.stubEnv("AMP_API_URL", "");
    vi.stubEnv("AMP_STATE_DIR", path.join(root, "state"));
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it.each([
    ["mod.toml", "toml", "\uFEFF[server]\r\nname = \"old\"\r\n# next\r\n[other]\r\nx = 1\r\n", { "server.port": 25565 }, { server: { name: "old", port: 25565 } }],
    ["paper.yml", "yaml", "server:\r\n    name: old  # comment\r\n", { "server.name": "demo" }, { server: { name: "demo" } }],
    ["mod.jsonc", "json", '{\n  // keep\n  "server": { "port": 5, },\n}', { "server.port": 123 }, { server: { port: 123 } }],
    ["Game.ini", "ini", "[ServerSettings]\n+Mods=a\n+Mods=b\n", { "ServerSettings.+Mods": ["x", "y"] }, { ServerSettings: { "+Mods": ["x", "y"] } }],
  ] as const)("previews, edits and rolls back %s across a restart", async (name, format, before, updates, parsed) => {
    const filePath = path.join(root, name);
    fs.writeFileSync(filePath, before);
    const gameFamily = format === "ini" ? "generic-amp" : "minecraft";
    const args = { filePath, gameFamily };
    const manager = server();
    const preview = await manager.callTool("patch_config", { ...args, updates, dryRun: true });
    expect(preview.ok, preview.summary).toBe(true);
    expect(fs.readFileSync(filePath, "utf8")).toBe(before);
    const write = await manager.callTool("patch_config", { ...args, updates });
    expect(write.ok, write.summary).toBe(true);
    const inspected = await manager.callTool<ConfigValidationReport>("inspect_config", args);
    expect(inspected.data).toMatchObject({ valid: true, format, parsedData: parsed });
    const rollback = await server().callTool("rollback_action", { actionId: write.actionId });
    expect(rollback.ok, rollback.summary).toBe(true);
    expect(fs.readFileSync(filePath)).toEqual(Buffer.from(before));
  });

  it.each([["mod.toml", "[server]\nport = ["], ["paper.yml", "server: [broken"], ["mod.jsonc", '{"port": 2,"port":1}']])(
    "refuses to validate malformed Minecraft %s", async (name, content) => {
      const inspected = await server().callTool<ConfigValidationReport>("inspect_config", {
        filePath: path.join(root, name), gameFamily: "minecraft", content,
      });
      expect(inspected.data.valid).toBe(false);
      expect(inspected.data.issues[0].severity).toBe("Critical");
    },
  );

  it("initializes only a missing JSON file and rolls it back to absence", async () => {
    const filePath = path.join(root, "settings.json");
    const args = { filePath, gameFamily: "minecraft", updates: { "server.port": 25565 } };
    const manager = server();
    const preview = await manager.callTool("patch_config", { ...args, dryRun: true });
    expect(preview.ok, preview.summary).toBe(true);
    expect(fs.existsSync(filePath)).toBe(false);
    const write = await manager.callTool("patch_config", args);
    expect(write.ok, write.summary).toBe(true);
    expect(JSON.parse(fs.readFileSync(filePath, "utf8"))).toEqual({ server: { port: 25565 } });
    expect((await server().callTool("rollback_action", { actionId: write.actionId })).ok).toBe(true);
    expect(fs.existsSync(filePath)).toBe(false);
    fs.writeFileSync(filePath, "");
    expect((await manager.callTool("patch_config", args)).ok).toBe(false);
    expect(fs.readFileSync(filePath, "utf8")).toBe("");
  });
});
