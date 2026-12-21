import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { BUILTIN_CATEGORY_CATALOG, UniversalLogAnalyzer, type LogPatternRule } from "../src/index.js";

describe("log inputs and attribution", () => {
  const logs = new UniversalLogAnalyzer();

  it("reads files and preserves line numbers and totals when warnings are hidden", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "diagnostics-log-"));
    try {
      const file = path.join(root, "server.log");
      expect(logs.analyzeFile(file)).toMatchObject({ logPath: file, totalLines: 0, entries: [] });
      const lines = "WARN: optional setting\r\n\r\nnormal startup\r\n12:34:56 ERROR: stalled";
      fs.writeFileSync(file, lines);
      for (const report of [logs.analyzeFile(file, { includeWarnings: false }), logs.parseLogs(lines, file, false)]) {
        expect(report).toMatchObject({
          logPath: file, totalLines: 4, entries: [{ lineNumber: 4, source: "server", message: "stalled" }],
          summary: { totalErrors: 1, totalWarnings: 1 },
        });
      }
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it.each([
    ["[11:22:33] [main/ERROR] [/]: missing value", "main", "ERROR", "11:22:33"],
    ["[2026.10.14-12.00.01:123][  0]LogNet: Connection refused", "LogNet", "ERROR", "2026.10.14-12.00.01:123"],
    ["LogWindows: Fatal error: unable to start", "LogWindows", "FATAL", ""],
    ["LogNet: Warning: starting slowly", "LogNet", "WARN", ""],
    ["[Oxide] 12:30 [Error] unloaded", "Oxide", "ERROR", "12:30"],
    ["[Carbon] [Warning] unloaded", "Carbon", "WARN", ""],
    ["ERROR: General , 1234> failed", "General", "ERROR", "1234"],
    ["L 10/14/2026 - 12:00:01: Fatal engine stop", "Source", "FATAL", "10/14/2026 - 12:00:01"],
    ["Java heap space", "generic-amp", "FATAL", ""],
    ["Connection refused", "generic-amp", "ERROR", ""],
    ["Fatal error at startup", "generic-amp", "FATAL", ""],
    ["WARNING: starting slowly", "generic-amp", "WARN", ""],
    ["ERROR: invalid option value", "generic-amp", "ERROR", ""],
  ])("parses %s", (line, source, level, timestamp) => {
    expect(logs.parseLogs(line).entries).toMatchObject([{ source, level, timestamp }]);
  });

  it("escalates through a trace and stops attaching lines after a normal event", () => {
    const report = logs.parseLogs([
      "ERROR: Connection refused", "Caused by: OutOfMemoryError", "    ... 8 more",
      "--- End of inner exception stack trace ---", "ordinary text", "    at other.Location()",
    ].join("\n"));
    expect(report.entries).toMatchObject([{ severity: "Critical", category: "OutOfMemory", stackTrace: expect.stringContaining("8 more") }]);
    expect(report.entries[0].stackTrace).not.toMatch(/other\.Location/);
  });

  it("uses both mixin naming conventions while excluding launcher artifacts", () => {
    const cause = logs.parseLogs("ERROR: mixins.first.json second.mixins.json minecraft.mixins.json server.jar extra.jar").rootCauses[0];
    expect(cause.affectedModsOrPlugins.sort()).toEqual(["extra", "first", "second"]);
  });

  it("does not turn Source gameplay into a failure, a dropped client or a mod mismatch", () => {
    const event = 'L 10/14/2026 - 12:00:01: "A" say "OutOfMemoryError Mod Example version mismatch disconnected"';
    const report = logs.analyzeDualLogs(event, event);
    expect(report).toMatchObject({ modMismatches: [], connectionDrops: [], correlations: [], clientReport: { entries: [] } });
    expect(logs.filterLogLine(event)).toMatchObject({ matched: false, category: "Unknown" });
    expect(logs.filterLogLine(event, { alertPatterns: [/Example/] })).toMatchObject({ isAlert: true, category: "Unknown" });
  });
});

describe("custom and streaming rules", () => {
  it("keeps global rule matches stable, filters every analysis pass by family and deduplicates samples", () => {
    const pattern = /slow (\w+)/g;
    pattern.lastIndex = 8;
    const extract = vi.fn(() => ["irrelevant"]);
    const other: LogPatternRule = {
      pattern: /slow/, category: "Network", severity: "Critical", gameFamilies: ["minecraft"],
      extractAffected: extract, suggestedSolutions: ["unrelated solution"], description: "other family",
    };
    const logs = new UniversalLogAnalyzer([other]);
    logs.registerRules([{
      pattern, category: "Network", severity: "High", gameFamilies: ["generic-amp"],
      extractAffected: match => [match[1], "server", ""], description: "Slow path",
    }, {
      pattern: /unused/, category: "Config", severity: "Low", extractAffected: extract,
    }]);
    const snapshot = logs.getCustomRules();
    snapshot.pop();
    expect(logs.getCustomRules()).toHaveLength(3);
    const results = logs.parseLogs(["slow bridge", "slow bridge", "slow plugin", "slow queue", "slow client", "slow init", "slow map"].join("\n"));
    expect(results.rootCauses).toMatchObject([{
      severity: "High", description: "Slow path", errorCount: 7,
      sampleMessages: ["slow bridge", "slow plugin", "slow queue", "slow client", "slow init"],
      affectedModsOrPlugins: ["bridge", "plugin", "queue", "client", "init", "map"],
    }]);
    expect(results.rootCauses[0].suggestedSolutions).not.toContain("unrelated solution");
    expect(pattern.lastIndex).toBe(8);
    expect(extract).not.toHaveBeenCalled();
    expect(logs.filterLogLine("slow plugin", { gameFamily: "minecraft" }).severity).toBe("Critical");
    logs.clearCustomRules();
    expect(logs.getCustomRules()).toEqual([]);
    expect(logs.filterLogLine("slow plugin").matched).toBe(false);
  });

  it("handles alert regex cursors and unstructured stream records without a timestamp", () => {
    const logs = new UniversalLogAnalyzer([]);
    const alert = /watch/y;
    for (let index = 0; index < 2; index++) {
      expect(logs.filterLogLine("watch", { alertPatterns: [/other/, alert] })).toMatchObject({
        matchedAlertPatterns: ["watch"], isAlert: true, entry: { source: "stream", timestamp: expect.stringMatching(/T/) },
      });
    }
    expect(logs.filterLogLine("  ")).toMatchObject({ matched: false, message: "" });
  });

  it("promotes recognized INFO and DEBUG messages consistently and respects warning preferences", () => {
    const logs = new UniversalLogAnalyzer();
    for (const [line, level] of [
      ["12:34:56 DEBUG: Java heap space", "FATAL"],
      ["12:34:56 INFO: Connection refused", "ERROR"],
    ]) {
      expect(logs.parseLogs(line).entries).toMatchObject([{ level }]);
      expect(logs.filterLogLine(line)).toMatchObject({ matched: true, level });
    }
    const raw = "WARNING: Connection refused";
    expect(logs.parseLogs(raw, { includeWarnings: false }).entries).toEqual([]);
    expect(logs.filterLogLine(raw, { errorsOnly: true }).matched).toBe(false);
    const warning = "12:34:56 WARN: Connection refused";
    expect(logs.filterLogLine(warning).matched).toBe(true);
    expect(logs.filterLogLine(warning, { includeWarnings: false }).matched).toBe(false);
    expect(logs.filterLogLine(warning, { errorsOnly: true, includeWarnings: true }).matched).toBe(false);
  });
});

describe("correlated evidence", () => {
  const logs = new UniversalLogAnalyzer();
  it.each([
    ["Workshop item download failed", "workshop_mismatch", "Steam Workshop"],
    ["Failed to load tag", "tag_or_recipe_sync", "Datapack"],
    ["Unknown item in recipe", "tag_or_recipe_sync", "Datapack"],
    ["Connection refused", "connection_drop", "Network timeout"],
    ["Mod Example requires version 2", "mod_mismatch", "Mod or version mismatch"],
  ])("correlates %s once in both logs", (issue, type, reason) => {
    const result = logs.analyzeDualLogs(issue + "\nDisconnected", issue);
    expect(result.correlations.filter(entry => entry.type === type)).toHaveLength(1);
    expect(result.connectionDrops).toMatchObject([{ probableCause: expect.stringContaining(reason) }]);
  });

  it("detects a server-only recipe problem and a client-only workshop problem", () => {
    const recipe = logs.analyzeDualLogs("Disconnected", "Failed to parse recipe");
    expect(recipe.correlations.map(item => item.type)).toContain("tag_or_recipe_sync");
    const workshop = logs.analyzeDualLogs("Workshop item download failed", "Kicked");
    expect(workshop.connectionDrops[0].probableCause).toContain("Steam Workshop");
  });

  it("retains the higher severity and supplies guidance when a catalog has no recommendations", () => {
    const custom = new UniversalLogAnalyzer([{ category: "Config", pattern: /broken/i, severity: "Critical" }]);
    const item = BUILTIN_CATEGORY_CATALOG.find(entry => entry.category === "Config")!;
    const solutions = item.suggestedSolutions;
    try {
      item.suggestedSolutions = [];
      const report = custom.analyzeDualLogs("12:34:56 ERROR: broken", "12:34:56 ERROR: broken");
      expect(report.correlations[0].suggestedResolution).toContain("Synchronize");
    } finally {
      item.suggestedSolutions = solutions;
    }
    const shared = custom.analyzeDualLogs("ERROR: unclassified", "Fatal error on launch");
    expect(shared.correlations[0]).toMatchObject({ type: "shared_error", severity: "Critical" });
  });
});
