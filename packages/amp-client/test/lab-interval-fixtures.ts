// Each simulated call sees a fresh copy, as it would through the SDK.
import assert from "node:assert/strict";

const file = "../../../scripts/lib/amp-lab-interval.mjs";
const { checkInterval } = await import(file);
const originalId = "03f0b1f4-1611-43bb-ad9c-e2d3f959e06b";
const createdId = "109c1b23-1852-4613-8ff2-5105630f9eb4";
const original = { Id: originalId, EnabledState: 1, TriggerType: "TimeIntervalTrigger",
  Description: "original description", Tasks: [{ TaskMethodName: "original job" }] };
const cases: Record<string, string> = {
  busy: "game-not-idle", player: "game-not-idle", invisible: "ambiguous-schedule-inventory",
  duplicate: "ambiguous-schedule-inventory", alias: "ambiguous-schedule-inventory", old: "pending-lab-interval",
  drift: "schedule-inventory-changed", missing: "interval-inventory-changed", unrelated: "interval-inventory-changed",
  extra: "interval-inventory-changed", replaced: "interval-not-owned", job: "interval-not-owned",
  event: "interval-not-owned", hiddenJob: "unconfirmed-interval-identity", foreign: "unconfirmed-interval-identity",
  noOwner: "unconfirmed-interval-identity", empty: "unconfirmed-interval-identity", untyped: "unconfirmed-interval-identity",
  unknown: "unrecognized-interval-state", conflicting: "unrecognized-interval-state", lost: "lost-reply",
  unchanged: "interval-name-unconfirmed", changed: "interval-state-changed", ignored: "interval-state-unconfirmed",
  inconsistent: "interval-state-unconfirmed", disappeared: "interval-delete-unconfirmed",
  "empty-stale": "unverified-initial-run-stamp", "empty-lost": "lost-run", "empty-missing": "missing-run-stamp",
  "empty-queued": "interval-not-owned", "empty-interference": "interval-state-changed", "empty-disk": "schedule-journal-failed",
  left: "schedule-inventory-changed", "lost-delete": "lost-reply", "failed-log": "disk-full", "cleanup-log": "schedule-journal-failed",
};
export const intervalCases = ["normal", "detail", "name", "empty-stamp", ...Object.keys(cases)];
type Row = Record<string, any>;
export async function intervalCase(fault: string) {
  const result: Row = {}, events: string[] = [], calls: string[] = [];
  const base = structuredClone(original);
  const empty = fault.startsWith("empty-");
  let sent = 0;
  let added: Row | undefined, label = "", changes = 0, reads = 0, toggles = 0;
  const bounds = (args: Row, minute: number, suffix: string) => {
    const month = empty ? args.months[0] : 2;
    if (empty) {
      const now = new Date().getUTCMonth();
      assert(Number.isInteger(month) && month >= 1 && month <= 11);
      for (const candidate of [month, month - 1]) {
        const distance = Math.abs(candidate - now);
        assert(Math.min(distance, 12 - distance) >= 4);
      }
    }
    assert.deepEqual(args, { description: label + suffix, months: [month], days: [3], hours: [4], minutes: [minute],
      daysOfMonth: [12], ...(suffix === "-B" ? { Id: createdId } : {}) });
  };
  function note(event: string, _item: unknown, marker?: string) {
    events.push(event);
    if (event === "interval-add-requested") {
      assert.match(marker!, /^MMLabInterval-[a-f0-9]{32}$/);
      label = marker!;
    }
    if (sent && fault === "empty-disk" && event === "interval-disable-requested") throw new Error("disk-full");
    if (fault === "cleanup-log" && event.startsWith("interval-delete")) throw new Error("disk-full");
    if (fault === "failed-log" && event === "interval-edited") throw new Error("disk-full");
  }
  const stopped = async () => { calls.push("Core/GetStatus"); };
  async function local(op: string, args: Row = {}, verify?: (response: Row) => Promise<unknown>) {
    calls.push(op);
    if (op === "Core/GetTasks") return fault === "busy" ? [1] : [];
    if (op === "Core/GetUserList") return fault === "player" ? { player: true } : {};
    if (op === "Core/GetScheduleData") {
      reads++;
      const row: Row = structuredClone(base);
      if (fault === "old") row.Description = "MMLabInterval-abcd";
      if (fault === "drift" && reads === 2 || fault === "unrelated" && added) row.Description = "external edit";
      if (fault === "duplicate") row.id = originalId;
      if (fault === "alias") row.tasks = [];
      if (fault === "invisible") return { Triggers: [row] };
      if (added && fault === "disappeared" && toggles === 3 && events.at(-1) === "interval-disabled") added = undefined;
      const rows = [row];
      if (added) {
        const next = structuredClone(added);
        if (fault === "extra") rows.push({ ...next, Id: "ff026dc6-7744-43f4-a49e-cd94680ba608" });
        if (fault === "job" || fault === "empty-queued" && toggles === 2 && events.at(-1) === "interval-enabled") next.Tasks.push({ TaskMethodName: "external task" });
        if (fault === "event") next.TriggerType = "EventTrigger";
        if (fault === "replaced" && changes) next.Id = "ff026dc6-7744-43f4-a49e-cd94680ba608";
        if (["detail", "name", "noOwner"].includes(fault)) next.Description = null;
        if (fault === "changed" && toggles === 1 && events.at(-1) === "interval-disabled") added.EnabledState = next.EnabledState = 1;
        rows.push(next);
      }
      return { PopulatedTriggers: rows };
    }
    if (op === "Core/GetTimeIntervalTrigger") {
      assert.deepEqual(args, { Id: createdId });
      const row: Row = { ...added, Tasks: {} };
      if (fault === "hiddenJob") row.Tasks = { other: "unknown" };
      if (fault === "foreign") row.Id = originalId;
      if (fault === "untyped") row.Tasks = "invalid";
      if (fault === "empty") row.Tasks = null;
      if (fault === "conflicting") row.EnabledState = 0;
      if (fault === "name") row.Name = row.Description;
      if (["name", "noOwner"].includes(fault)) row.Description = null;
      return row;
    }
    assert.equal(typeof verify, "function");
    assert(!Object.values(args).includes(originalId));
    if (op === "Core/AddIntervalTrigger") {
      assert.equal(added, undefined);
      bounds(args, 17, "-A");
      if (fault !== "missing") added = { ...base, Id: createdId, Description: args.description,
        EnabledState: fault === "unknown" ? -1 : 1, Tasks: [] };
      if (empty) added!.LastRun = fault === "empty-stale" ? Date.now() : null;
      if (fault === "lost") throw new Error("lost-reply");
    } else if (op === "Core/EditIntervalTrigger") {
      bounds(args, 23, "-B");
      changes++;
      if (fault !== "unchanged") added!.Description = args.description;
    } else if (op === "Core/RunEventTriggerImmediately") {
      assert(empty && toggles === 2 && added?.EnabledState === 1 && !added.Tasks.length);
      assert.deepEqual(args, { triggerId: createdId });
      assert.equal(sent++, 0);
      if (fault === "empty-lost") throw new Error("lost-run");
      if (fault === "empty-interference") added.EnabledState = 0;
      if (fault !== "empty-missing") added.LastRun = new Date().toISOString();
    } else if (op === "Core/SetTriggerEnabled") {
      assert.deepEqual(args, { Id: createdId, Enabled: toggles === 1 });
      toggles++;
      if (fault !== "ignored") added!.EnabledState = fault === "inconsistent" && toggles === 3 ? 1 : Number(args.Enabled);
    } else {
      assert.equal(op, "Core/DeleteTrigger");
      assert.deepEqual(args, { TriggerID: createdId });
      if (fault !== "left") added = undefined;
      if (fault === "lost-delete") throw new Error("lost-reply");
    }
    return verify!({ Status: true });
  }
  const run = () => checkInterval({ item: { slot: "A" }, local, result, stopped, note,
    exercise: empty ? "emptystamp" : "intervaltrial", pause: async () => {} });
  if (cases[fault]) {
    await assert.rejects(run, { message: cases[fault] });
    if (["job", "extra", "replaced", "unrelated", "event", "empty", "untyped", "hiddenJob", "noOwner", "foreign", "empty-queued"].includes(fault)) {
      assert(!calls.includes("Core/DeleteTrigger"));
    } else if (fault !== "left") assert.equal(added, undefined);
  } else {
    await run();
    assert.equal(added, undefined);
    assert.equal(changes, 1);
    assert.equal(toggles, 3);
    const proof = result.intervalTrial;
    assert.deepEqual(proof.states, [0, 1, 0]);
    for (const field of ["created", "edited", "toggled", "deleted", "restored"]) assert.equal(proof[field], true);
  }
  if (empty) {
    assert.equal(sent, Number(!["empty-queued", "empty-stale"].includes(fault)));
    assert(!calls.includes("Core/AddTask"));
    if (fault === "empty-stamp") assert(result.runStamp.verified && result.runStamp.noTasks);
  }
  assert.deepEqual(base, original);
  for (const op of ["Core/AddIntervalTrigger", "Core/EditIntervalTrigger", "Core/DeleteTrigger"]) {
    assert(calls.filter(name => name === op).length <= 1);
  }
  for (const privateValue of [originalId, createdId, original.Description, "original job", "MMLabInterval-"]) {
    assert(!JSON.stringify(result).includes(privateValue));
  }
  return { result, calls, events };
}

// Generate both receipts from actual executor calls, then alter one invariant
// at a time. No private report is needed by this test.
export async function checkScheduleEvidence(task: { taskCase: (fault: string) => Promise<{calls: string[]; events: string[]; result: Row}> }) {
  const evidence = "../../../scripts/lib/amp-schedule-evidence.mjs";
  const { verifyIntervals, verifyTasks, verifyImmediate, verifyIntervalMarker, intervalEvents, taskEvents, immediateEvents } = await import(evidence);
  const persisted = ["Core/GetStatus", "FileManagerPlugin/GetDirectoryListing", "FileManagerPlugin/GetDirectoryListing",
    "FileManagerPlugin/ReadFileChunk", "FileManagerPlugin/ReadFileChunk"];
  const seen = new Set<string>();
  const marker = { event: "interval-add-requested", marker: "MMLabInterval-" + "f".repeat(32) };
  verifyIntervalMarker([marker], seen);
  for (const other of [[], [marker], [{ ...marker, marker: "bad" }], [{ ...marker, event: "bad" }], [marker, marker]]) {
    assert.throws(() => verifyIntervalMarker(other, seen));
  }
  for (const exercise of ["intervaltrial", "taskplace", "emptystamp"]) {
    const useTasks = exercise === "taskplace", immediate = exercise === "emptystamp";
    const { calls, events, result } = useTasks ? await task.taskCase("sparse") : await intervalCase(immediate ? "empty-stamp" : "normal");
    const verify = useTasks ? verifyTasks : immediate ? verifyImmediate : verifyIntervals;
    assert.deepEqual(events, useTasks ? taskEvents : immediate ? immediateEvents : intervalEvents);
    const checks = ["Core/Login", "Core/GetModuleInfo", "Core/GetAPISpec", ...persisted, ...calls, ...persisted,
      "Core/GetStatus", "Core/GetTasks", "Core/Logout"].map(operation => ({
        operation, ...(/^Core\/(?:Add|Edit|Set|Delete|Change|RunEvent)/.test(operation) && { confirmed: true, acknowledged: true }),
      }));
    const reports: Row[] = ["A", "B"].map(slot => structuredClone({
      checks, recheck: { ...result, exercise, slot, originalsIntact: true },
    }));
    const review = (pair: unknown) => verify(pair, (report: Row) => report.checks);
    review(reports);
    for (const pair of [null, [], [null], reports.slice(1), [...reports].reverse()]) assert.throws(() => review(pair));
    const cases: Array<(report: Row) => void> = [
      r => r.recheck.originalsIntact = false, r => r.recheck.exercise = "other", r => r.recheck.intervalTrial.before = -1,
      r => r.recheck.intervalTrial.detailMarker = "true", r => r.recheck.intervalTrial.restored = false,
      r => Object.assign(r.recheck.intervalTrial, { inventoryMarker: false, detailMarker: false, nameMarker: false }),
      r => delete r.recheck.intervalTrial, r => r.checks.splice(12, 1), r => r.checks[0].confirmed = true,
      r => r.checks.find((c: Row) => c.acknowledged).confirmed = false,
    ];
    if (useTasks) cases.push(
      r => r.recheck.intervalTrial.disabled = false, r => delete r.recheck.taskTrial,
      r => r.recheck.taskTrial.empty = false, r => r.recheck.taskTrial.added = 1, r => r.recheck.taskTrial.deleted = 1,
      r => r.recheck.taskTrial.reordered = false, r => r.recheck.taskTrial.retainedOrder = false,
      r => r.recheck.taskTrial.before = [10, 10], r => r.recheck.taskTrial.after = [0, 10],
      r => r.recheck.taskTrial.after = [10, -1], r => r.recheck.taskTrial.before = null,
      r => r.recheck.taskTrial.after = [2147483648, 1], r => r.recheck.taskTrial.after = [1],
    );
    else cases.push(r => r.recheck.intervalTrial.edited = false, r => r.recheck.intervalTrial.toggled = false,
      r => r.recheck.intervalTrial.states = [1, 0, 1]);
    if (immediate) cases.push(
      r => r.recheck.runStamp.enabled = false, r => r.recheck.runStamp.noTasks = false, r => delete r.recheck.runStamp,
      r => r.recheck.runStamp.emptyBefore = false, r => r.recheck.runStamp.fresh = false, r => r.recheck.runStamp.kind = "invalid",
      r => r.recheck.runStamp.accepted = false, r => r.recheck.runStamp.stable = false, r => r.recheck.runStamp.verified = false,
      r => r.recheck.runStamp.polls = 0, r => r.recheck.runStamp.polls = 6, r => r.recheck.runStamp.polls = 2,
      r => r.recheck.taskTrial = {}, r => r.recheck.immediateWait = {}, r => r.recheck.scheduledScore = {},
      r => r.checks.find((c: Row) => c.operation === "Core/RunEventTriggerImmediately").confirmed = false,
      r => r.checks.splice(r.checks.findIndex((c: Row) => c.operation === "Core/RunEventTriggerImmediately") + 1, 1),
    );
    for (const change of cases) {
      const copy = structuredClone(reports);
      change(copy[1]);
      assert.throws(() => review(copy));
    }
  }
}
