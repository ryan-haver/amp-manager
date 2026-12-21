import { expect, it, vi } from "vitest";
import { accessCase, accessCases, checkAccessEvidence } from "./lab-access-fixtures.js";
import { checkPlayerErrors, historyCase, historyCases, historyErrors, historyEvidence } from "./lab-analytics-fixtures.js";
import { checkAuditBoundaries } from "./lab-audit-fixtures.js";

it("requires independent, linked, read-only permission checks", checkAccessEvidence);

it.each(accessCases)("checks only the declared permission bound to this manager (%s)", async mode => {
  await accessCase(mode);
});

it("requires exact paired receipts for synthetic game and analytics lookups", historyEvidence);

it("rejects missing or failed in-game player reads without replay", checkPlayerErrors);

it.each(historyCases)("only requests synthetic in-game players on idle managers (%s)", async fault => {
  await historyCase(fault, true);
});

it("reports only fixed analytics failure classes and never retries", historyErrors);

it.each(historyCases)("requires consistent empty game analytics without retaining identities (%s)", async fault => {
  await historyCase(fault);
});

it("checks historical page boundaries on both managers without saving audit data", checkAuditBoundaries);

const schedule = "../../../scripts/lib/amp-lab-schedule.mjs";
const settings = "../../../scripts/lib/amp-lab-settings.mjs";
const endpoint = "../../../scripts/lib/amp-lab-endpoint.mjs";
const { scheduleCounts, inspectSchedule, summarizeSchedule } = await import(schedule);
const { managedEndpoint } = await import(endpoint);
vi.mock("../../../scripts/lib/amp-lab-world.mjs", () => ({ verifyStoppedWorld: vi.fn() }));
const { refreshSettingsCache } = await import(settings);

const Id = "01234567-89ab-cdef-0123-456789abcdef";
const trigger = { Id, Enabled: true, Type: "TimeIntervalTrigger", Tasks: [], Description: "private title" };
const inventory = { Triggers: [trigger], AvailableTasks: { private: {}, another: {} }, Actions: null };

it("records schedule counts and types without serializing task names, trigger contents or unknown containers", () => {
  expect(scheduleCounts([])).toEqual({});
  expect(scheduleCounts(inventory)).toEqual({ Triggers: 1, AvailableTasks: 2 });
  const summary = {};
  expect(summarizeSchedule(inventory, summary)).toEqual({ rows: [trigger], ids: [Id] });
  expect(summary).toMatchObject({ active: 1, configured: 1, intervals: 1, fields: { Description: "string" } });
  expect(JSON.stringify(summary)).not.toContain("private");
  expect(() => summarizeSchedule({ Triggers: [{ ...trigger, Id: "untrusted" }] }, {})).toThrow("unverified-schedule-id");
});

it.each([
  ["busy", "lab-tasks-need-review"], ["missing", "schedule-detail-unconfirmed"], ["changed", "schedule-inventory-changed"],
])("refuses incomplete interval reviews (%s)", async (fault, reason) => {
  let reads = 0;
  const note = vi.fn(), result = {};
  const local = vi.fn(async (op: string, body?: object, verify?: (row: unknown) => Promise<void>) => {
    if (op === "Core/GetTasks") return fault === "busy" ? [{}] : [];
    if (op === "Core/GetUserList") return {};
    if (op === "Core/GetScheduleData") return ++reads === 1 ? inventory : { Triggers: [] };
    expect(op).toBe("Core/GetTimeIntervalTrigger");
    expect(body).toEqual({ Id });
    await verify!(fault === "missing" ? null : { Id });
  });
  await expect(inspectSchedule({ local, stopped: vi.fn(), result, note })).rejects.toThrow(reason);
  expect(reads).toBe(fault === "busy" ? 0 : fault === "missing" ? 1 : 2);
  expect(note).not.toHaveBeenCalled();
  expect(result).not.toHaveProperty("scheduleReviewed");
});

it.each(["version", "before", "after"])("requires a pinned version and idle game on both sides of a settings refresh (%s)", async fault => {
  let refreshed = false;
  const result = {}, note = vi.fn();
  const local = vi.fn(async (op: string, _: object, verify?: () => Promise<void>) => {
    if (op === "Core/GetSettingsSpec") return { Game: [
      { Node: "MinecraftModule.Minecraft.SpecificVersion", CurrentValue: "1.20.1 (release)" },
    ] };
    if (op === "Core/GetScheduleData") return { Triggers: [] };
    if (op === "Core/GetTasks") return fault === "before" ? [{}] : [];
    if (op === "Core/GetUserList") return refreshed ? { player: true } : {};
    expect(op).toBe("Core/RefreshSettingsSourceCache");
    expect(refreshed).toBe(false);
    refreshed = true;
    await verify!();
  });
  const source = { version: fault === "version" ? "latest" : "1.20.1" };
  await expect(refreshSettingsCache({ source, local, stopped: vi.fn(), result, note }))
    .rejects.toThrow(fault === "version" ? "game-version-unconfirmed" : "game-not-idle");
  expect(refreshed).toBe(fault === "after");
  expect(note).toHaveBeenCalledTimes(Number(refreshed));
  if (fault === "version") expect(local).not.toHaveBeenCalled();
  expect(result).not.toHaveProperty("settingsCache.refreshed");
});

it.each(["alternate", "reserved", "parent", "stopped", "peer", "conflict"])(
  "accepts the port alias only when the private game endpoint has a single consistent owner (%s)", fault => {
    const port = fault === "reserved" ? 999 : 25571;
    const host = "192.168.1.10";
    const manager = { IP: host, Running: fault !== "stopped",
      ApplicationEndpoints: [{ Endpoint: "*:" + port, DisplayName: "Java game", PortNumber: fault === "conflict" ? port + 1 : port }] };
    const peer = { SFTPPort: fault === "peer" ? port : 2022 };
    const parent = { AvailableIPs: [host], IsRemote: false, Port: fault === "parent" ? port : 8080 };
    const fleet = { parents: new Map([["local", parent]]), all: [manager, peer].map(row => ({ row, parent: "local" })) };
    expect(managedEndpoint(fleet, "local", manager, [{ PortNumber: String(port) }], port))
      .toEqual(fault === "alternate" ? { host, port } : undefined);
  });
