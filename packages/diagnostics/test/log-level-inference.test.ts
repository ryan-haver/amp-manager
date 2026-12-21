import { describe, expect, it } from "vitest";
import { UniversalLogAnalyzer } from "../src/index.js";

/** Review finding #28: Source-engine level inference and the registry-sync mismatch pattern. */
describe("log analyzer level inference (review #28)", () => {
  const analyzer = new UniversalLogAnalyzer();
  const L = (message: string) => `L 10/14/2026 - 12:00:01: ${message}`;

  it("does not count CS2 gameplay lines mentioning TERRORIST as errors", () => {
    const log = [
      L('"Alice<2><STEAM_1:0:1><TERRORIST>" killed "Bob<3><STEAM_1:0:2><CT>" with "ak47"'),
      L('"Bob<3><STEAM_1:0:2><Unassigned>" joined team "TERRORIST"'),
      L('Team "TERRORIST" triggered "SFUI_Notice_Terrorists_Win" (CT "3") (T "5")'),
      L('World triggered "Round_Start"'),
      L("Counter-Terrorists scored 3 with 5 players"),
    ].join("\n");
    const report = analyzer.parseLogs(log, { gameFamily: "source-zomboid", includeWarnings: true });
    expect(report.summary.totalErrors).toBe(0);
    for (const line of log.split("\n")) expect(analyzer.filterLogLine(line, { errorsOnly: true }).matched).toBe(false);
  });

  it("does not let player chat inject errors", () => {
    const line = L('"Mallory<4><STEAM_1:0:3><CT>" say "fatal error: exception failed lol"');
    expect(analyzer.parseLogs(line, { gameFamily: "source-zomboid" }).summary.totalErrors).toBe(0);
  });

  it("still classifies real engine and plugin diagnostics", () => {
    const report = analyzer.parseLogs([
      L("[SM] Error: plugin failed to load"),
      L("Failed to locate symbol for CBaseEntity"),
      L("[META] Unhandled NullReferenceException in hook"),
      L("Host_Error: recursive shutdown"),
      L("[SM] Warning: outdated gamedata"),
    ].join("\n"), { gameFamily: "source-zomboid", includeWarnings: true });
    expect(report.summary.totalErrors).toBe(4);
    expect(report.summary.totalWarnings).toBe(1);
  });

  it("records the namespace of a registry id that failed to synchronise, and nothing for the generic message", () => {
    const withId = analyzer.analyzeDualLogs("[12:00:00] [Render thread/ERROR]: Failed to synchronize registry data for mekanism:energy_cube", "");
    expect(withId.modMismatches).toContain("mekanism");
    const generic = analyzer.analyzeDualLogs("[12:00:00] [Render thread/ERROR]: Failed to synchronize registry data from server, closing connection for Alice", "");
    expect(generic.modMismatches).toEqual([]);
  });
});
