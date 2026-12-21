import { afterEach, expect, it, vi } from "vitest";
import { createMcpResponse } from "../src/index.js";

afterEach(() => { vi.useRealTimers(); });

it("timestamps successful tool results without adding absent optional fields on the wire", () => {
  const timestamp = "2026-10-01T12:30:45.000Z";
  vi.useFakeTimers();
  vi.setSystemTime(new Date(timestamp));
  const input = { tool: "status", summary: "Stopped", data: { running: false } };
  expect(JSON.parse(JSON.stringify(createMcpResponse(input)))).toEqual({ ...input, ok: true, timestamp });
});

it("preserves explicit failure, action metadata and suggested follow-up arguments", () => {
  const input = {
    tool: "restore", actionId: "test-action", dryRun: false, ok: false, summary: "No backup",
    data: null, warnings: ["No snapshot selected"],
    nextSuggestedActions: [{ tool: "backups", reason: "Choose a backup", suggestedArgs: { limit: 1 } }],
  };
  expect(createMcpResponse(input)).toEqual({ ...input, timestamp: expect.any(String) });
});
