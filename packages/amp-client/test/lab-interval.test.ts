import { it } from "vitest";
import { eventCase, eventCases, eventReload, verifyEventEvidence } from "./lab-event-fixtures.js";
import { checkScheduleResponses, checkMatchingTasks, manualCase, manualCases, stampCase, stampCases, taskCase, taskCases } from "./lab-task-fixtures.js";
import { intervalCase, intervalCases, checkScheduleEvidence } from "./lab-interval-fixtures.js";

it.each(intervalCases)("checks the complete disposable interval lifecycle (%s)", async fault => {
  await intervalCase(fault);
});

it("handles legacy and contradictory schedule representations", checkScheduleResponses);
it("checks complete interval task details and advertised inputs", checkMatchingTasks);

it.each(taskCases)("checks the disabled interval with two wait tasks (%s)", async fault => {
  await taskCase(fault);
});

it.each(manualCases)("requires an observable wait and verified cleanup (%s)", async fault => {
  await manualCase(fault);
});

it.each(stampCases)("checks a fresh interval timestamp with the game stopped (%s)", async fault => {
  await stampCase(fault);
});

it.each(eventCases)("guards the empty event trial (%s)", async fault => {
  await eventCase(fault);
});

it("requires a second start and an identical inventory after removing the event", async () => {
  await eventReload();
  await verifyEventEvidence();
});

it("requires both managers, unique markers, exact readbacks, disabled tasks and a restored schedule", async () => {
  await checkScheduleEvidence({ taskCase });
});
