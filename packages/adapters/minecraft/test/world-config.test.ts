import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as zlib from "node:zlib";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MinecraftAdapter, MAX_LEVEL_DAT_BYTES } from "../src/index.js";

const adapter = new MinecraftAdapter();

describe("Minecraft world preflight", () => {
  let root: string;
  let level: string;
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "amp-world-check-"));
    level = path.join(root, "level.dat");
  });
  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("distinguishes a missing save, a file, and a world without a header", async () => {
    expect((await adapter.validateSave(level)).issues[0]).toContain("does not exist");
    expect(await adapter.validateSave(root)).toMatchObject({ valid: false, detectedSaveFormat: undefined });
    fs.writeFileSync(level, Buffer.from([10, 0, 0, 0]));
    expect((await adapter.validateSave(level)).issues[0]).toContain("not a directory");
    expect(await adapter.validateSave(root)).toMatchObject({ valid: false, detectedSaveFormat: "minecraft-nbt" });
    fs.mkdirSync(path.join(root, "db"));
    expect(await adapter.validateSave(root)).toEqual({ valid: true, detectedSaveFormat: "bedrock-leveldb", issues: [] });
  });

  it("rejects directory placeholders for the header and region files", async () => {
    fs.mkdirSync(level);
    fs.mkdirSync(path.join(root, "region", "r.0.0.mca"), { recursive: true });
    const result = await adapter.validateSave(root);
    expect(result.valid).toBe(false);
    expect(result.issues).toEqual([expect.stringContaining("level.dat"), expect.stringContaining("r.0.0.mca")]);
  });

  it("reports empty NBT streams and empty region files including legacy regions", async () => {
    fs.writeFileSync(level, zlib.gzipSync(Buffer.alloc(0)));
    const region = path.join(root, "region");
    fs.mkdirSync(region);
    for (const name of ["r.0.0.mcr", "r.1.0.MCA", "notes.txt"]) fs.writeFileSync(path.join(region, name), "");
    const result = await adapter.validateSave(root);
    expect(result.detectedSaveFormat).toBe("anvil");
    expect(result.issues).toHaveLength(3);
    expect(result.issues[0]).toContain("decompressed to 0 bytes");
    expect(result.issues.join(" ")).not.toContain("notes.txt");
  });

  it("reports an oversized on-disk header without loading it", async () => {
    fs.writeFileSync(level, "data");
    fs.mkdirSync(path.join(root, "region"));
    const original = fs.promises.stat;
    vi.spyOn(fs.promises, "stat").mockImplementation(async (file) => {
      const actual = await original(file);
      if (file === level) actual.size = MAX_LEVEL_DAT_BYTES + 1;
      return actual;
    });
    const read = vi.spyOn(fs.promises, "readFile");
    expect(await adapter.validateSave(root)).toMatchObject({
      valid: false, issues: [expect.stringContaining("too large to verify")],
    });
    expect(read).not.toHaveBeenCalled();
  });
});

describe("Minecraft configuration", () => {
  const validate = (text: string) => adapter.validateConfig("server.properties", text);

  it("defers structured configuration and parse errors to the configuration engine", async () => {
    expect(await adapter.validateConfig("world.json", '{"port":0}')).toMatchObject({ valid: true, format: "json" });
    expect((await adapter.validateConfig("world.json", "[")).valid).toBe(false);
  });

  it.each(["server-port=25565", "port=25565", "server-port=025565"])(
    "detects a remote console collision with %s", async (server) => {
      const result = await validate([server, "enable-rcon=true", "rcon.port=25565"].join("\n"));
      expect(result.valid).toBe(false);
      expect(result.issues).toMatchObject([{ key: "rcon.port", severity: "Critical", suggestedValue: 25575 }]);
    },
  );

  it("offers a distinct correction if the game already uses the usual console port", async () => {
    const report = await validate("server-port=25575\nenable-rcon=true\nrcon.port=25575");
    expect(report.valid).toBe(false);
    expect(report.issues[0].suggestedValue).not.toBe(25575);
  });

  it("avoids duplicate findings and conflicting corrections for already invalid ports", async () => {
    const invalid = await validate("enable-rcon=true\nserver-port=0\nrcon.port=0");
    expect(invalid.issues).toHaveLength(2);
    const badPort = await validate("enable-rcon=true\nserver-port=bad\nrcon.port=25565");
    expect(badPort.issues).toMatchObject([{ key: "server-port", suggestedValue: 25566 }]);
  });

  it("preserves valid integer bounds and the disabled watchdog", async () => {
    const result = await validate([
      "server-port=1", "enable-rcon=true", "rcon.port=65535", "query.port=25566",
      "max-tick-time=-1", "view-distance=32", "simulation-distance=2", "max-players=1",
    ].join("\n"));
    expect(result.issues).toEqual([]);
    expect(result.valid).toBe(true);
  });

  it.each(["false", "true", "1e3", "bad", "1.5", "-2", "0"])(
    "rejects %s as an integer setting", async (value) => {
      const keys = ["rcon.port", "view-distance", "simulation-distance", "max-tick-time", "max-players"];
      const result = await validate(keys.map((key) => key + "=" + value).join("\n"));
      expect(result.issues.map((issue) => issue.key).sort()).toEqual(keys.sort());
      expect(result.issues.find((issue) => issue.key === "rcon.port")?.suggestedValue).toBe(25575);
    },
  );

  it("checks view and simulation distances independently", async () => {
    const report = await validate("view-distance=1\nsimulation-distance=33");
    expect(report.issues.map((issue) => issue.key)).toEqual(["view-distance", "simulation-distance"]);
  });
});
