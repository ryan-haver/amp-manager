import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { tryOpenZipArchive } from "@amp-manager/sync-engine";
import { GenericAmpAdapter, createZipArchiveBuffer, inspectZipBuffer } from "../src/index.js";

vi.mock("@amp-manager/sync-engine", { spy: true });
vi.mock("node:fs", { spy: true });

const adapter = new GenericAmpAdapter();

describe("game-specific diagnostics", () => {
  it("recognizes a plain template or path and handles empty input", () => {
    expect(adapter.detectSpecializedGame("/games/VintageStory/server")).toBe("vintage-story");
    expect(adapter.parseLogs(" \r\n ", "empty.log")).toMatchObject({
      logPath: "empty.log", gameFamily: "generic-amp", rootCauses: [], entries: [],
    });
  });

  it("preserves timestamps, source and line numbers across empty lines and level aliases", () => {
    const lines = [
      "14.10.2026 12:00:01 [Server Warning] [Weather] Scheduled retry",
      "",
      "[Notification] Waiting",
      "[Error] Failed to load extra.tmod and sample.tmod",
      "5.321 Verbose Main.cpp:123: Ready",
      "2026-10-14 12:00:01.123 - Thread: 7 -> Script compilation failed",
      "[Error] [ ] Unable to load DLL 'missing.dll'",
    ].join("\r\n");
    const report = adapter.parseLogs(lines);
    expect(report.entries).toEqual(expect.arrayContaining([
      expect.objectContaining({ lineNumber: 1, timestamp: "14.10.2026 12:00:01", source: "Weather", level: "WARN" }),
      expect.objectContaining({ lineNumber: 4, source: "Server", level: "ERROR" }),
      expect.objectContaining({ lineNumber: 7, source: "Server", level: "ERROR" }),
      expect.objectContaining({ lineNumber: 6, thread: "Thread-7", source: "SpaceEngineers", level: "ERROR" }),
    ]));
    const affected = report.rootCauses.flatMap((cause) => cause.affectedModsOrPlugins);
    expect(affected).toEqual(expect.arrayContaining(["extra", "sample", "missing.dll"]));
    expect(adapter.parseLogs(lines, "server.log", false).entries.some((entry) => entry.level === "WARN")).toBe(false);
  });

  it("extracts the mod from a recipe assignment even when no prototype name is present", () => {
    const report = adapter.parseLogs("1.234 Error PrototypeLoader.cpp:17: __new-recipe__/data.lua: recipe load failed");
    expect(report.rootCauses.flatMap((cause) => cause.affectedModsOrPlugins)).toContain("new-recipe");
  });
});

describe("storage interruptions", () => {
  it("closes an archive when a storage read fails after a successful directory scan", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "amp-generic-io-"));
    const bytes = createZipArchiveBuffer({ "info.json": '{"name":"item"}' });
    const opened = tryOpenZipArchive(bytes);
    if (!opened.ok) throw new Error(opened.error);
    const close = vi.spyOn(opened.archive, "close");
    const readError = new Error("I/O error during entry read");
    vi.spyOn(opened.archive, "readEntry").mockImplementation(() => { throw readError; });
    try {
      fs.writeFileSync(path.join(root, "item.zip"), bytes);
      vi.mocked(tryOpenZipArchive).mockReturnValueOnce(opened);
      await expect(adapter.detectConflicts(root)).rejects.toBe(readError);
      expect(close).toHaveBeenCalledOnce();
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("retains the diagnostic from a reader that throws a plain message", () => {
    const bytes = createZipArchiveBuffer({ "note.txt": "test" });
    const opened = tryOpenZipArchive(bytes);
    if (!opened.ok) throw new Error(opened.error);
    vi.spyOn(opened.archive, "readEntry").mockImplementation(() => { throw "entry unavailable"; });
    vi.mocked(tryOpenZipArchive).mockReturnValueOnce(opened);
    expect(inspectZipBuffer(bytes)).toMatchObject({ valid: false, error: "entry unavailable" });
  });

  it("does not validate an already removed Space Engineers directory", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "amp-generic-io-"));
    try {
      const checkpoint = path.join(root, "Sandbox.sbc");
      fs.writeFileSync(checkpoint, "<Checkpoint/>");
      vi.mocked(fs.existsSync).mockReturnValueOnce(false);
      const result = await adapter.validateSave(checkpoint);
      expect(result.valid).toBe(false);
      expect(result.issues).toHaveLength(2);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
