import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { GenericAmpAdapter, createZipArchiveBuffer, inspectZipBuffer } from "../src/index.js";

const adapter = new GenericAmpAdapter();
let root: string;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "amp-save-check-"));
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

function write(file: string, data: string | Buffer) {
  const dest = path.join(root, file);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.writeFileSync(dest, data);
  return dest;
}

describe("save recognition and required files", () => {
  it("distinguishes absent, empty and nonempty files, including nested saves", async () => {
    const file = path.join(root, "player", "current.sav");
    expect((await adapter.validateSave(file)).issues).toEqual([expect.stringContaining("does not exist")]);
    write("player/current.sav", "");
    expect(await adapter.validateSave(file)).toMatchObject({ valid: false, detectedSaveFormat: "generic-file" });
    expect(await adapter.validateSave(root)).toMatchObject({ valid: false, issues: [expect.stringContaining("0 bytes")] });
    write("player/current.sav", "progress");
    expect(await adapter.validateSave(file)).toEqual({ valid: true, detectedSaveFormat: "generic-file", issues: [] });
    expect(await adapter.validateSave(root)).toEqual({ valid: true, detectedSaveFormat: "generic-directory", issues: [] });
  });

  it("rejects a device even when it has a valid filesystem path", async () => {
    expect(await adapter.validateSave(os.devNull)).toMatchObject({
      valid: false, issues: [expect.stringContaining("Unsupported filesystem entry")],
    });
  });

  it.each(["Level.DAT", "level.dat0", "level-init.dat"])("checks extracted and packaged %s", async (name) => {
    write(name, "world");
    expect(await adapter.validateSave(root)).toEqual({ valid: true, detectedSaveFormat: "factorio-save", issues: [] });
    const zip = write("world.zip", createZipArchiveBuffer({ ["world/" + name]: "data" }));
    expect(await adapter.validateSave(zip)).toEqual({ valid: true, detectedSaveFormat: "factorio-zip", issues: [] });
    write(name, "");
    expect((await adapter.validateSave(root)).issues).toEqual([expect.stringContaining("0 bytes")]);
  });

  it("flags each damaged level file even when a sibling is intact", async () => {
    write("level.dat", "data");
    write("level.dat0", "");
    fs.mkdirSync(path.join(root, "level-init.dat"));
    const result = await adapter.validateSave(root);
    expect(result.valid).toBe(false);
    expect(result.issues).toHaveLength(2);
    expect(result.issues).toEqual(expect.arrayContaining([
      expect.stringContaining("level-init.dat"), expect.stringContaining("level.dat0"),
    ]));
  });

  it("checks every archive and rejects metadata-only and empty worlds", async () => {
    write("working.ZIP", createZipArchiveBuffer({ "world/level.dat": "data" }));
    expect((await adapter.validateSave(root)).valid).toBe(true);
    write("broken.zip", "truncated");
    write("mod.zip", createZipArchiveBuffer({ "my-mod/info.json": "{}", "my-mod/control.lua": "-- lua" }));
    write("empty.zip", createZipArchiveBuffer({ "world/level.dat0": "" }));
    write("no-files.zip", createZipArchiveBuffer({ "world/": "" }));
    const result = await adapter.validateSave(root);
    expect(result).toMatchObject({ valid: false, detectedSaveFormat: "factorio-zip" });
    expect(result.issues).toHaveLength(4);
    expect(result.issues).toEqual(expect.arrayContaining([
      expect.stringMatching(/broken\.zip.*truncated/),
      expect.stringMatching(/mod\.zip.*missing required level/),
      expect.stringMatching(/empty\.zip.*0 bytes/),
      expect.stringMatching(/no-files\.zip.*contains no files/),
    ]));
  });

  it("lists unreadable entries but cannot verify an unreadable level", async () => {
    const zip = createZipArchiveBuffer({ "save/level.dat": "world", "save/": "", "notes.txt": "info" });
    // Mark the first entry as encrypted in both directory records.
    zip.writeUInt16LE(1, 6);
    zip.writeUInt16LE(1, zip.indexOf(Buffer.from("PK\x01\x02")) + 8);
    const inspected = inspectZipBuffer(zip);
    expect(inspected.skippedEntries).toEqual(["save/level.dat"]);
    expect([...inspected.entries.keys()]).toEqual(["notes.txt"]);
    const result = await adapter.validateSave(write("locked.zip", zip));
    expect(result).toMatchObject({ valid: false, issues: [expect.stringMatching(/could not be verified/)] });
  });

  it("preserves a readable world when an optional entry uses an unsupported codec", async () => {
    const zip = createZipArchiveBuffer({ "readme.txt": "notes", "level.dat": "world" });
    zip.writeUInt16LE(99, 8);
    zip.writeUInt16LE(99, zip.indexOf(Buffer.from("PK\x01\x02")) + 10);
    expect(await adapter.validateSave(write("save.zip", zip))).toEqual({
      valid: true, issues: [], detectedSaveFormat: "factorio-zip",
    });
  });

  it("distinguishes a split ZIP from a damaged world", async () => {
    const zip = createZipArchiveBuffer({ "level.dat": "world" });
    zip.writeUInt16LE(1, zip.length - 22 + 4);
    const result = await adapter.validateSave(write("split.zip", zip));
    expect(result).toMatchObject({ valid: false, issues: [expect.stringContaining("unsupported archive format")] });
  });

  it("reports a damaged payload even if the directory still lists it", () => {
    const zip = createZipArchiveBuffer({ "level.dat": "data" }, false);
    zip[zip.indexOf("data")] ^= 1;
    expect(inspectZipBuffer(zip)).toMatchObject({ valid: false, reason: "corrupt" });
  });

  it("validates the whole Terraria directory and accepts legacy version headers", async () => {
    const header = Buffer.alloc(32);
    header.writeInt32LE(27);
    write("legacy.WLD", header);
    expect((await adapter.validateSave(root)).valid).toBe(true);
    write("short.wld", "bad");
    write("marker.wld", "invalid file header");
    write("negative.wld", Buffer.alloc(32, 255));
    write("high.wld", Buffer.alloc(32, 65));
    const result = await adapter.validateSave(root);
    expect(result).toMatchObject({ valid: false, detectedSaveFormat: "terraria-wld" });
    expect(result.issues).toHaveLength(4);
    for (const file of ["short", "marker", "negative", "high"]) {
      expect(result.issues).toContainEqual(expect.stringContaining(file + ".wld"));
    }
  });

  it("requires a checkpoint for the binary Space Engineers sector variant", async () => {
    const sector = "SANDBOX_0_0_0_.sbsB5";
    write(sector, "sector");
    expect(await adapter.validateSave(root)).toMatchObject({
      valid: false, detectedSaveFormat: "space-engineers", issues: [expect.stringContaining("missing required Sandbox.sbc")],
    });
    const checkpoint = write("Sandbox.sbc", "");
    write(sector, "");
    expect((await adapter.validateSave(checkpoint)).issues).toHaveLength(2);
    write("Sandbox.sbc", "<Checkpoint />");
    write(sector, "sector");
    expect(await adapter.validateSave(checkpoint)).toEqual({ valid: true, detectedSaveFormat: "space-engineers", issues: [] });
  });

  it.each(["Sandbox.sbc", "SANDBOX_0_0_0_.sbs", "level.dat", "file.wld", "save.zip"])(
    "does not read a directory named %s as a regular save file", async (name) => {
      if (name === "Sandbox.sbc") write("SANDBOX_0_0_0_.sbs", "sector");
      if (name.endsWith(".sbs")) write("Sandbox.sbc", "<Checkpoint/>");
      fs.mkdirSync(path.join(root, name));
      const result = await adapter.validateSave(root);
      expect(result.valid).toBe(false);
      expect(result.issues).toContainEqual(expect.stringContaining(name));
    },
  );
});

describe("configuration and update capability", () => {
  it("reports empty content, accepts XML .sbc files and preserves the original path", async () => {
    const empty = await adapter.validateConfig("world.ini", "  \n");
    expect(empty.valid).toBe(false);
    expect(empty.issues).toContainEqual(expect.objectContaining({ key: "$empty" }));
    expect(await adapter.validateConfig("Sandbox.sbc", "<Settings><Port>8080</Port></Settings>"))
      .toMatchObject({ format: "xml", filePath: "Sandbox.sbc", valid: true });
  });

  it("checks public Factorio visibility only when the server settings are complete", async () => {
    const settings = { name: "example", visibility: { public: true } };
    const validate = (values: object) => adapter.validateConfig("server-settings.json", JSON.stringify(values));
    expect(await validate(settings)).toMatchObject({
      valid: false, issues: [{ key: "visibility.public", suggestedValue: false }],
    });
    for (const extra of [{ username: "player" }, { token: "configured" }, { visibility: { public: false } }]) {
      expect((await validate({ ...settings, ...extra })).valid).toBe(true);
    }
  });

  it("checks nested numeric port bounds and reports each invalid key once", async () => {
    const result = await adapter.validateConfig("config.json", JSON.stringify({
      net: { port: 1, rconPort: 65535, query_port: 65536, "server-port": 0, gamePort: 2.5 },
      players: [], other: null,
    }));
    expect(result.valid).toBe(false);
    expect(result.issues.map((issue) => issue.key).sort()).toEqual(["net.gamePort", "net.query_port", "net.server-port"]);
    const terraria = await adapter.validateConfig("serverconfig.txt", "port=99999");
    expect(terraria.issues.filter((i) => i.key === "port")).toHaveLength(1);
  });

  it("distinguishes no installed mods from unavailable update data", async () => {
    expect(await adapter.checkModUpdates([])).toEqual([]);
    write("sample/info.json", JSON.stringify({ name: "sample", version: "1.0" }));
    const { mods } = await adapter.detectConflicts(root);
    expect(mods).toHaveLength(1);
    await expect(adapter.checkModUpdates(mods)).rejects.toThrow(/unsupported/);
  });
});
