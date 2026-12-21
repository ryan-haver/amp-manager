import { describe, expect, it } from "vitest";
import { AmpApiError } from "../src/index.js";
import { json, stubClient } from "./review-helpers.js";

const observed = { Id: "t1", TriggerType: "TimeIntervalTrigger", Type: "Time", Description: "Maintenance",
  Tasks: [{ TaskMethodName: "Example", Arguments: ["private-payload"] }] };
const load = async (data: unknown) => stubClient(() => json(data)).client.getSchedules("srv");

describe("manager schedule inventory", () => {
  it("leaves an omitted enable flag unknown and never returns task arguments", async () => {
    expect(await load({ PopulatedTriggers: [observed], AvailableTriggers: [{ Name: "unused" }] })).toEqual([
      { id: "t1", description: "Maintenance", type: "cron", enabled: null, tasks: ["Example"] },
    ]);
  });

  it.each([[false, false], [true, true], ["false", false], ["TRUE", true], [null, null], [0, false], [1, true]])(
    "normalizes %j without applying JS truthiness", async (flag, enabled) => {
      expect(await load({ Triggers: [{ ...observed, Enabled: flag }] })).toMatchObject([{ enabled }]);
    });

  it.each([[0, false], [1, true], [2, null], [3, null], [-1, null], ["1", null], [null, null]])(
    "recognizes only observed numeric EnabledState values (%j)", async (EnabledState, enabled) => {
      expect(await load({ PopulatedTriggers: [{ ...observed, EnabledState }] })).toMatchObject([{ enabled }]);
    });

  it("compares numeric schedule state with the legacy flags", async () => {
    expect(await load({ Triggers: [{ ...observed, EnabledState: 0, Enabled: "false" }] })).toMatchObject([{ enabled: false }]);
    await expect(load({ Triggers: [{ ...observed, EnabledState: 1, IsEnabled: false }] })).rejects.toBeInstanceOf(AmpApiError);
  });

  it("supports result wrappers, older shapes and an explicit empty configured list", async () => {
    expect(await load({ Result: { PopulatedTriggers: [], AvailableTriggers: [observed] } })).toEqual([]);
    const legacy = { id: "demo", description: "Example", type: "Event", enabled: false, tasks: ["A", { Name: "B" }] };
    for (const data of [[legacy], { triggers: [legacy] }]) {
      expect(await load(data)).toEqual([{ ...legacy, type: "event", tasks: ["A", "B"] }]);
    }
  });

  it.each([{}, { AvailableTriggers: [] }, { PopulatedTriggers: "invalid", Triggers: [] },
    { Triggers: [null] }, { Triggers: [observed, observed] }, { Triggers: [{ ...observed, Id: "" }] },
    { Triggers: [{ ...observed, Enabled: "sometimes" }] }, { Triggers: [{ ...observed, Tasks: {} }] },
    { Triggers: [{ ...observed, Enabled: true, enabled: false }] }])
    ("refuses an ambiguous inventory instead of fabricating a valid state (%#)", async data => {
      const err = await load(data).catch((error: unknown) => error);
      expect(err).toBeInstanceOf(AmpApiError);
      expect(err).toMatchObject({ endpoint: "Core/GetScheduleData" });
      expect(String(err)).not.toContain("private-payload");
    });
});
