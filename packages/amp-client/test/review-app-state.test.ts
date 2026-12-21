import { describe, expect, it } from "vitest";
import { isRunningAppState, normalizeAppState } from "../src/index.js";
import { NUMERIC_APP_STATE_MAP, VALID_AMP_APP_STATES } from "../src/amp-state.js";
import { json, stubClient } from "./review-helpers.js";

/** AMP's ApplicationState enum. */
const APPLICATION_STATES = [
  [-1, "Undefined"],
  [0, "Stopped"],
  [5, "PreStart"],
  [7, "Configuring"],
  [10, "Starting"],
  [20, "Ready"],
  [30, "Restarting"],
  [40, "Stopping"],
  [45, "PreparingForSleep"],
  [50, "Sleeping"],
  [60, "Waiting"],
  [70, "Installing"],
  [75, "Updating"],
  [80, "AwaitingUserInput"],
  [100, "Failed"],
  [200, "Suspended"],
  [250, "Maintainence"],
  [999, "Indeterminate"],
] as const;

/** Numbers that are not ApplicationState values, including the ones the old map invented. */
const UNKNOWN_NUMBERS = [1, 2, 3, 4, 6, 8, 9, 11, 12, 13, 14, 85, 12345, -2, 20.5];

describe("review #29: numeric AMP lifecycle states follow AMP's ApplicationState enum", () => {
  it("maps exactly the enum values and nothing else", () => {
    expect(Object.fromEntries(Object.entries(NUMERIC_APP_STATE_MAP).map(([value, name]) => [Number(value), name]))).toEqual(
      Object.fromEntries(APPLICATION_STATES)
    );
    for (const [, name] of APPLICATION_STATES) expect(VALID_AMP_APP_STATES).toContain(name);
    expect(VALID_AMP_APP_STATES).toContain("Offline");
  });

  it.each(APPLICATION_STATES)("normalizes %i to %s, as a number, a numeric string and a name", (value, name) => {
    expect(normalizeAppState(value)).toBe(name);
    expect(normalizeAppState(String(value))).toBe(name);
    expect(normalizeAppState(name)).toBe(name);
    expect(normalizeAppState(name.toLowerCase())).toBe(name);
  });

  it.each(UNKNOWN_NUMBERS)("treats the unknown number %d as Indeterminate", (value) => {
    expect(normalizeAppState(value)).toBe("Indeterminate");
  });

  it("lets an explicit running flag stand in only for a missing or Undefined state", () => {
    expect(normalizeAppState(-1, true)).toBe("Ready");
    expect(normalizeAppState(-1, false)).toBe("Stopped");
    expect(normalizeAppState(undefined, true)).toBe("Ready");
    expect(normalizeAppState(undefined, false)).toBe("Stopped");
    expect(normalizeAppState(undefined)).toBe("Undefined");
    expect(normalizeAppState(0, true)).toBe("Stopped");
    expect(normalizeAppState(20, false)).toBe("Ready");
  });

  it("counts only Ready as running", () => {
    for (const name of VALID_AMP_APP_STATES) expect(isRunningAppState(name)).toBe(name === "Ready");
  });
});

describe("review #29: AmpClient reports real AMP states", () => {
  it.each(APPLICATION_STATES)("getStatus reads State %i as %s", async (value, name) => {
    const { client } = stubClient(() => json({ State: value, Uptime: "00:10:00" }));
    await expect(client.getStatus("srv")).resolves.toMatchObject({ appState: name, running: name === "Ready" });
  });

  it("getStatus accepts the state names and rejects numbers outside the enum", async () => {
    for (const name of ["PreparingForSleep", "Sleeping", "Waiting", "AwaitingUserInput"]) {
      await expect(stubClient(() => json({ State: name })).client.getStatus("srv")).resolves.toMatchObject({ appState: name, running: false });
    }
    for (const value of [1, 85, 12345, "13"]) {
      await expect(stubClient(() => json({ State: value })).client.getStatus("srv")).rejects.toThrow(/Unknown AMP lifecycle state/);
    }
  });

  it("a started server reaches Ready and a stopped one reaches Stopped (what lifecycle waits poll for)", async () => {
    const states = [10, 10, 20];
    const starting = stubClient(() => json({ State: states.shift() }));
    const seen: string[] = [];
    while (states.length > 0) seen.push((await starting.client.getStatus("srv")).appState);
    expect(seen).toEqual(["Starting", "Starting", "Ready"]);
    await expect(stubClient(() => json({ State: 40 })).client.getStatus("srv")).resolves.toMatchObject({ appState: "Stopping", running: false });
    await expect(stubClient(() => json({ State: 0 })).client.getStatus("srv")).resolves.toMatchObject({ appState: "Stopped", running: false });
  });

  it("listInstances derives running from the application state, not the instance's Running flag", async () => {
    const row = (InstanceID: string, extra: Record<string, unknown>) => ({ InstanceID, InstanceName: InstanceID, Module: "Minecraft", ...extra });
    const { client } = stubClient(() =>
      json([
        {
          InstanceID: "6f0d1c1e-2b3a-4c5d-8e9f-0a1b2c3d4e5f",
          AvailableInstances: [
            row("ready", { AppState: 20, Running: true }),
            row("app-stopped", { AppState: 0, Running: true }),
            row("sleeping", { AppState: 50, Running: true }),
            row("instance-down", { AppState: -1, Running: false }),
            row("state-unknown", { AppState: -1, Running: true }),
            row("no-flag", { AppState: 20 }),
            row("unknown-number", { AppState: 85, Running: true }),
          ],
        },
      ])
    );
    const instances = await client.listInstances();
    expect(instances.map(({ instanceId, appState, running }) => ({ instanceId, appState, running }))).toEqual([
      { instanceId: "ready", appState: "Ready", running: true },
      { instanceId: "app-stopped", appState: "Stopped", running: false },
      { instanceId: "sleeping", appState: "Sleeping", running: false },
      { instanceId: "instance-down", appState: "Stopped", running: false },
      { instanceId: "state-unknown", appState: "Ready", running: true },
      { instanceId: "no-flag", appState: "Ready", running: true },
      { instanceId: "unknown-number", appState: "Indeterminate", running: false },
    ]);
  });
});
