import { describe, expect, it } from "vitest";
import { installedWorkshopTime, workshopTime, workshopUpdates } from "../src/workshop-updates.js";

describe("Steam Workshop response interpretation", () => {
  function items(...records: unknown[]) {
    return workshopUpdates({ response: { publishedfiledetails: records } });
  }

  it("requires positive whole seconds that can be rendered as a date", () => {
    for (const value of [false, null, [], {}, "soon", -1, 0, 1.5, 8_640_000_000_001]) {
      expect(workshopTime(value)).toBeUndefined();
    }
    expect(workshopTime(" 1700000000 ")).toBe(1_700_000_000);
    expect(installedWorkshopTime("2")).toBeUndefined();
    expect(installedWorkshopTime("1700000000")).toBe(1_700_000_000);
  });

  it("distinguishes missing records from an unreadable answer", () => {
    expect(workshopUpdates({}).size).toBe(0);
    expect(workshopUpdates({ response: {} }).size).toBe(0);
    expect(items({}, { publishedfileid: "test" }, { publishedfileid: 1e30 }).size).toBe(0);
    for (const reply of [null, [], 9, { response: false }, { response: { publishedfiledetails: "no" } }]) {
      expect(() => workshopUpdates(reply)).toThrow("malformed response");
    }
    expect(() => items(null)).toThrow("malformed response");
  });

  it("normalizes numeric labels and ignores unusable fields", () => {
    const result = items(
      { publishedfileid: 12, result: 1, version: 3, time_updated: "1700000000", file_url: " link " },
      { publishedfileid: "34", result: "1", version: {}, time_updated: true, file_url: 42 },
    );
    expect(result.get("12")).toEqual({ result: 1, version: "3", time_updated: 1_700_000_000, file_url: "link" });
    expect(result.get("34")).toEqual({ result: undefined, version: undefined, time_updated: undefined, file_url: undefined });
  });

  it("only collapses duplicates that agree about the published revision", () => {
    const item = { publishedfileid: "999", result: 1, version: "1.0", time_updated: 1_700_000_000 };
    expect(items(item, item).size).toBe(1);
    for (const change of [{ result: 9 }, { version: "2.0" }, { time_updated: 1_700_000_001 }]) {
      expect(() => items(item, { ...item, ...change })).toThrow("conflicting records");
    }
  });
});
