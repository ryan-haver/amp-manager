import { describe, expect, it } from "vitest";
import { SourceZomboidAdapter } from "../src/index.js";

const adapter = new SourceZomboidAdapter();
describe("Source and Zomboid log context", () => {
  it("does not claim an instance with no template or identifying information", () => {
    expect(adapter.matchesInstance({})).toBe(false);
    expect(adapter.matchesInstance({ templateName: "  " })).toBe(false);
    expect(adapter.matchesInstance({ applicationName: "Rust" })).toBe(true);
  });

  it("ends a Lua trace at the next unrelated entry and keeps existing Java frames once", () => {
    const frame = "at se.krka.kahlua.thread.KahluaThread.call(Thread.java:2)";
    const log = [
      "ERROR: KahluaThread: attempted index: X of non-table",
      "    " + frame,
      "",
      "LOG : Lua > STACK TRACE | MOD: Mountain",
      "    " + frame,
      "LOG : Lua > function: load -- file: Test.lua line # 5 | MOD: Pack",
      "INFO: world loaded",
      "ERROR: KahluaException next problem",
      "LOG : Lua > function: save -- file: End.lua line # 3 | MOD: Valley",
    ];
    const report = adapter.parseLogs(log.join("\n"));
    const first = report.entries[0].stackTrace ?? "";
    expect(first.split(frame)).toHaveLength(3);
    expect(first).toContain("Test.lua");
    expect(first).not.toContain("End.lua");
    expect(report.entries.find(e => e.message.includes("next problem"))?.stackTrace).toContain("End.lua");
    expect(report.rootCauses.flatMap(r => r.affectedModsOrPlugins)).toEqual(expect.arrayContaining(["Mountain", "Valley"]));
  });

  it("keeps inferred performance warnings distinct from compilation errors", () => {
    const report = adapter.parseLogs("ERROR: Calling hook 'OnTick' took 123ms");
    expect(report.summary).toMatchObject({ totalWarnings: 1, totalErrors: 0 });
    expect(report.entries).toMatchObject([{ level: "WARN", severity: "Medium" }]);
    expect(report.rootCauses.flatMap(r => r.affectedModsOrPlugins)).toContain("OnTick");
  });

  it("identifies a missing archive without mistaking ordinary words or blank mod tags for plugins", () => {
    const logs = adapter.parseLogs([
      "ERROR: Failed to load VPK pak01_dir.vpk", "ERROR: required mod missing not found",
      "ERROR: KahluaThread | MOD:   |",
    ].join("\n"));
    const affected = logs.rootCauses.flatMap(r => r.affectedModsOrPlugins);
    expect(affected).toContain("pak01_dir");
    expect(affected).not.toContain("missing");
    expect(affected).not.toContain("");
  });
});
