import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";

const wait = "Event.CommonCorePlugin.Wait";
const original = { Id: "0411833e-452d-4131-b252-c12af816fe10", TriggerType: "TimeIntervalTrigger",
  Description: "private title", EnabledState: 0, Tasks: [{ Id: "00b26f69-c657-4a34-b2c9-03049ca397e2",
    TaskMethodName: "private task", ParameterMapping: { Secret: "private value" }, Order: 0 }] };
type Row = Record<string, any>;

export function newScheduler(fault = "") {
  const method = { Id: wait, Name: "Wait", Inputs: [{ Name: "Seconds" }] };
  const calls: string[] = [];
  let executing = false, observed = 0;
  const stamp = fault.startsWith("stamp-");
  let created: Row | undefined, delayed: Row | undefined, additions = 0, changes = 0, orderReads = 0, lateReads = 0;
  const expectId = (id: unknown) => {
    assert(created);
    assert.equal(id, created.Id);
    assert.notEqual(id, original.Id);
  };
  const request = (op: string, p: Row): unknown => {
    calls.push(op);
    if (op === "Core/GetScheduleData") {
      if (stamp && created && executing) {
        observed++;
        if (fault === "stamp-late" && observed === 5) created.LastRun = new Date().toISOString();
        if (fault === "stamp-repeated" && observed === 2) created.LastRun = null;
        if (fault === "stamp-drift" && observed === 1) created.Tasks[0].Order++;
      }
      if (stamp && created && !executing && fault === "stamp-early" && created.Tasks.length && ++observed === 3) {
        created.LastRun = Date.now();
      }
      if (changes && ++orderReads === 2 && fault === "reverted") created!.Tasks.reverse().forEach((job: Row, i: number) => { job.Order = 1 - i; });
      if (delayed && ++lateReads === 3) created!.Tasks.push(delayed);
      const rows = [structuredClone(original)];
      if (created) rows.push(structuredClone(created) as typeof original);
      const AvailableMethods = fault === "unsupported" ? [] : fault === "alias" ? [method, method] :
        fault === "renamed" ? [{ ...method, Name: "other" }] : fault === "parameter" ? [{ ...method, Inputs: [{}] }] :
          fault === "map" ? { Wait: { ...method, Inputs: { Seconds: "Int32" } } } : [method];
      return { PopulatedTriggers: rows, AvailableMethods };
    }
    if (op === "Core/GetTimeIntervalTrigger") {
      expectId(p.Id);
      const tasks = Object.fromEntries(created!.Tasks.map((t: Row) => [t.Id, t]));
      if (fault === "other-detail" && created!.Tasks.length) {
        const id = created!.Tasks[0].Id;
        tasks[id] = { ...tasks[id], TaskMethodName: "private task" };
      }
      return structuredClone({ ...created, Tasks: tasks });
    }
    if (op === "Core/AddIntervalTrigger") {
      assert(!created);
      assert.match(p.description, /^MMLabInterval-[a-f0-9]{32}-A$/);
      created = { ...original, Id: randomUUID(), Description: p.description, EnabledState: 1, Tasks: [] };
      if (fault === "sparse") created.LastRun = null;
      if (stamp && fault !== "stamp-absent") created.LastRun = fault === "stamp-old" ? Date.now() : null;
      return { Status: true };
    }
    assert(created);
    expectId(p.Id ?? p.TriggerID ?? p.triggerId);
    const jobs: Row[] = created.Tasks;
    if (op === "Core/SetTriggerEnabled") {
      assert.equal(jobs.length, 0);
      if (fault !== "enabled") created.EnabledState = Number(p.Enabled);
    } else if (op === "Core/EditIntervalTrigger") {
      assert.equal(jobs.length, 0);
      created.Description = p.description;
    } else if (op === "Core/RunEventTriggerImmediately" && fault === "sparse") {
      assert.equal(created.EnabledState, 1);
      assert.equal(created.LastRun, null);
      assert.equal(jobs.length, 0);
      created.LastRun = new Date().toISOString();
    } else if (op === "Core/DeleteTrigger") {
      assert.equal(jobs.length, 0);
      created = undefined;
    } else {
      assert.equal(created.EnabledState, 0);
      if (op === "Core/RunEventTriggerImmediately") {
        assert((stamp || fault.startsWith("run-")) && !executing);
        assert.equal(jobs.length, 1);
        assert.equal(jobs[0].ParameterMapping.Seconds, stamp ? "1" : "3");
        executing = true;
        if (fault === "run-lost" || fault === "stamp-lost") throw new Error("lost-response");
        if (stamp) {
          const now = Date.now();
          const types: Row = {
            "stamp-late": null, "stamp-missing": null, "stamp-bad": "private", "stamp-unsafe": { Time: "private" },
            "stamp-stale": now - 61000, "stamp-future": now + 61000, "stamp-net": "/Date(" + now + ")/",
            "stamp-number": now, "stamp-unzoned": new Date().toISOString().slice(0, -1),
          };
          created.LastRun = fault in types ? types[fault] : new Date().toISOString();
        }
      } else if (op === "Core/AddTask") {
        additions++;
        assert(additions <= 2);
        assert.equal(p.MethodID, wait);
        assert.deepEqual(p.ParameterMapping, { Seconds: fault.startsWith("run-") ? "3" : String(additions) });
        if (fault === "ignored") return { Status: true };
        const job: Row = { Id: randomUUID(), TaskMethodName: wait, ParameterMapping: { ...p.ParameterMapping },
          Order: jobs.length * (fault === "sparse" ? 10 : 1) + Number(fault === "one-based") };
        if (stamp) job.EnabledState = fault === "stamp-disabled" ? 0 : 1;
        if (fault === "overflow" && jobs.length) job.Order = 2147483647;
        if (fault === "duplicate-order") job.Order = 1;
        if (fault === "malformed") job.Id = "";
        if (fault === "old") job.Id = original.Tasks[0].Id;
        if (fault === "foreign") job.TaskMethodName = "private task";
        if (fault === "other") job.ParameterMapping.Seconds = "3";
        if (fault === "extra-field") job.ParameterMapping.More = "private value";
        if (fault === "delayed") delayed = job;
        else jobs.push(job);
        if (fault === "extra") jobs.push({ ...job, Id: randomUUID() });
        if (fault === "lost-add") throw new Error("lost-add");
        if (fault === "active") created.EnabledState = 1;
      } else {
        const job = jobs.find(t => t.Id === p.TaskID);
        assert(job);
        assert.notEqual(job.Id, original.Tasks[0].Id);
        if (op === "Core/EditTask") {
          assert.deepEqual(p.ParameterMapping, { Seconds: "3" });
          if (fault !== "unchanged") job.ParameterMapping = { ...p.ParameterMapping };
          if (fault === "lost-edit") throw new Error("lost-edit");
          if (fault === "dropped") jobs.pop();
          if (fault === "drift") jobs[1].ParameterMapping.Seconds = "1";
        } else if (op === "Core/ChangeTaskOrder") {
          assert.equal(changes++, 0);
          assert.equal(job, jobs[0]);
          assert.equal(p.NewOrder, jobs[1].Order + 1);
          if (fault === "sparse") [jobs[0].Order, jobs[1].Order] = [20, 10];
          else if (fault !== "same-order") [jobs[0].Order, jobs[1].Order] = [jobs[1].Order, jobs[0].Order];
          if (fault === "lost-order") throw new Error("lost-order");
        } else {
          assert.equal(op, "Core/DeleteTask");
          if (!["retained", "repeat"].includes(fault)) jobs.splice(jobs.indexOf(job), 1);
          if (fault === "lost-delete") throw new Error("lost-delete");
        }
      }
    }
    return { Status: true };
  };
  return { calls, request, restored: () => !created, current: () => created };
}

export async function checkMatchingTasks() {
  const module = "../../../scripts/lib/amp-lab-schedule.mjs";
  const { intervalTasksMatch, inspectSchedule, scheduleCapabilities } = await import(module);
  const first = original.Tasks[0];
  const second = { ...first, Id: "70e2074f-7183-48b2-82f8-0a82aa148c08", Order: 10 };
  const entries = [first, second];
  const details = { [second.Id]: second, [first.Id]: first };
  assert(intervalTasksMatch(entries, details));
  assert(intervalTasksMatch(entries, [...entries].reverse()));
  assert(intervalTasksMatch([], {}));
  for (const [rows, info] of [
    [undefined, details], [entries, null], [entries, [first]], [entries, [first, first]],
    [entries, [first, { ...first, Id: first.Id.toUpperCase() }]], [entries, [first, undefined]],
    [entries, [first, { ...second, Id: "invalid" }]], [[first, null], details], [[first, first], details],
    [entries, [first, { ...second, Order: 20 }]], [entries, [first, { ...second, ParameterMapping: {} }]],
    [entries, [first, { ...second, Id: randomUUID() }]],
  ]) assert.equal(intervalTasksMatch(rows, info), false);
  const action = { Id: wait, Name: "Wait", Inputs: [{ Name: "Seconds" }] };
  for (const inputs of [null, {}, { Other: "Seconds" }, [], ["Seconds"], [null], [action, action],
    [{ Name: "Other" }], [{ Name: "Seconds" }, { Name: "Other" }]]) {
    const row = { ...action, Description: "Seconds", Inputs: inputs };
    assert(!scheduleCapabilities({ AvailableMethods: [row] }).wait);
  }
  assert(!scheduleCapabilities({ AvailableMethods: [{ ...action, Duplicate: action.Inputs }] }).wait);
  const event = { Id: "c9ed0a57-bb4f-45a3-8df6-bd49bcf9bc2a", Type: "Event", Description: "Player joins", Tasks: [] };
  const data = { PopulatedTriggers: [{ ...original, Tasks: entries, LastRun: "private time" }], AvailableMethods: [action],
    AvailableTriggers: [0, 1, 2].map(EnabledState => ({ ...event, Id: randomUUID(), EnabledState })) };
  const state: Row = {}, events: string[] = [];
  const local = async (op: string, args: Row, confirm: (value: unknown) => void) => {
    if (op === "Core/GetScheduleData") return structuredClone(data);
    if (op === "Core/GetUserList") return {};
    if (op === "Core/GetTasks") return [];
    assert.equal(op, "Core/GetTimeIntervalTrigger");
    assert.deepEqual(args, { Id: original.Id });
    return confirm({ Id: original.Id, Tasks: details });
  };
  await inspectSchedule({ item: { slot: "A" }, local, result: state, stopped: async () => {}, note: (name: string) => events.push(name) });
  assert.deepEqual(events, ["schedule-reviewed"]);
  assert.equal(state.schedulePlan.tasksMatched, true);
  assert.equal(state.schedulePlan.fields.LastRun, "string");
  assert.deepEqual(state.schedulePlan.capabilities, { methods: 1, wait: true, scoreRead: false, events: 3, enabled: 1, disabled: 1, other: 1 });
  assert(!/private|Seconds|MMLab/.test(JSON.stringify(state)));
}

export async function checkScheduleResponses() {
  const module = "../../../scripts/lib/amp-lab-schedule.mjs";
  const { inspectSchedule, scheduleCounts, summarizeSchedule } = await import(module);
  const data = { triggers: [{ id: original.Id, tasks: [], Type: original.TriggerType,
    TriggerInfo: { Tasks: [], Enabled: null, Description: "private" } }],
    AvailableMethods: null, AvailableTasks: { first: {}, second: {} }, TriggerTypes: null };
  assert.deepEqual(scheduleCounts(null), {});
  assert.deepEqual(scheduleCounts(data), { triggers: 1, AvailableTasks: 2 });
  const summary: Row = {};
  summarizeSchedule(data, summary);
  assert.deepEqual(summary.fields.TriggerInfo, { Tasks: "array", Enabled: "null", Description: "string" });
  for (const bad of [null, { Triggers: false }, { PopulatedTriggers: [null] }]) {
    assert.throws(() => summarizeSchedule(bad, {}), /unrecognized-schedule-inventory/);
  }
  for (const bad of [[original, original], [{ ...original, Tasks: {} }], [{ ...original, Enabled: true }]]) {
    assert.throws(() => summarizeSchedule({ Triggers: bad }, {}), /incomplete-schedule-inventory/);
  }
  assert.throws(() => summarizeSchedule({ Triggers: [{ ...original, Id: "abc" }] }, {}), /unverified-schedule-id/);
  const errors: Record<string, string> = {
    busy: "lab-tasks-need-review", joined: "unexpected-game-users", alias: "schedule-detail-unconfirmed",
    absent: "schedule-detail-unconfirmed", edited: "schedule-inventory-changed",
  };
  for (const fault of [...Object.keys(errors), "empty", "legacy"]) {
    let reads = 0;
    const result: Row = {}, calls: string[] = [];
    const local = async (op: string, args: Row, confirm: (row: unknown) => void) => {
      calls.push(op);
      if (op === "Core/GetTasks") return fault === "busy" ? [{}] : [];
      if (op === "Core/GetUserList") return fault === "joined" ? { user: true } : {};
      if (op === "Core/GetScheduleData") {
        if (fault === "empty" || (++reads === 2 && fault === "edited")) return { triggers: [] };
        return data;
      }
      assert.equal(op, "Core/GetTimeIntervalTrigger");
      assert.deepEqual(args, { Id: original.Id });
      return confirm(fault === "absent" ? null : fault === "alias" ? { id: original.Id, Id: randomUUID() } : { id: original.Id });
    };
    const events: string[] = [];
    const run = () => inspectSchedule({ result, local, item: { slot: "A" }, stopped: async () => {},
      note: (name: string) => events.push(name) });
    if (errors[fault]) {
      await assert.rejects(run, { message: errors[fault] });
      assert(!events.length && !result.scheduleReviewed);
    } else {
      await run();
      assert.equal(result.schedulePlan.inspected, Number(fault === "legacy"));
      assert.equal(result.schedulePlan.capabilities.wait, false);
      if (fault === "legacy") assert.equal(result.schedulePlan.tasksMatched, false);
      assert.deepEqual(events, ["schedule-reviewed"]);
    }
    assert(!JSON.stringify(result).includes("private"));
    assert(calls.every(op => op.startsWith("Core/Get")));
  }
}

const faults: Record<string, string> = {
  "cleanup-log": "schedule-journal-failed", "other-detail": "interval-not-owned",
  unsupported: "wait-method-unavailable", alias: "wait-method-unavailable", renamed: "wait-method-unavailable",
  parameter: "wait-method-unavailable", enabled: "task-trigger-not-disabled", ignored: "wait-add-unconfirmed",
  reverted: "wait-order-not-retained", delayed: "interval-not-owned", repeat: "interval-not-owned", "no-verify": "wait-delete-unconfirmed",
  "lost-add": "lost-add", "lost-edit": "lost-edit", "lost-order": "lost-order", "lost-delete": "interval-not-owned",
  malformed: "interval-not-owned", old: "interval-not-owned", foreign: "interval-not-owned", other: "interval-not-owned",
  active: "interval-not-owned", "extra-field": "interval-not-owned", extra: "interval-not-owned", drift: "interval-not-owned",
  dropped: "interval-not-owned", retained: "interval-not-owned", unchanged: "wait-edit-unconfirmed",
  overflow: "invalid-wait-position", "duplicate-order": "ambiguous-wait-order", "same-order": "wait-order-unconfirmed",
};
export const taskCases = ["normal", "one-based", "map", "sparse", ...Object.keys(faults)];

export async function taskCase(fault: string) {
  const source = "../../../scripts/lib/amp-lab-interval.mjs";
  const { checkInterval } = await import(source);
  const result: Row = {}, scheduler = newScheduler(fault), events: string[] = [], calls: string[] = [];
  const note = (name: string) => {
    if (fault === "cleanup-log" && name.startsWith("task-delete")) throw new Error("disk-full");
    events.push(name);
  };
  const stopped = async () => { calls.push("Core/GetStatus"); };
  const local = async (op: string, args: Row = {}, verify?: (value: unknown) => Promise<unknown>) => {
    calls.push(op);
    if (op === "Core/GetUserList") return {};
    if (op === "Core/GetTasks") return [];
    const response = scheduler.request(op, args);
    if (op === "Core/DeleteTask" && ["repeat", "no-verify"].includes(fault)) return response;
    return verify ? verify(response) : response;
  };
  const run = () => checkInterval({ local, note, stopped, item: { slot: "A" }, exercise: "taskplace", result });
  if (faults[fault]) {
    await assert.rejects(run, { message: faults[fault] });
    if (faults[fault] === "interval-not-owned") {
      assert(!calls.includes("Core/DeleteTrigger"));
      if (!["repeat", "retained", "lost-delete"].includes(fault)) assert(!calls.includes("Core/DeleteTask"));
    } else assert(scheduler.restored());
  } else {
    await run();
    assert(scheduler.restored());
    const offset = Number(fault === "one-based");
    assert.deepEqual(result.taskTrial, { added: 2, edited: true, reordered: true, retainedOrder: true, deleted: 2, empty: true,
      before: fault === "sparse" ? [0, 10] : [offset, offset + 1], after: fault === "sparse" ? [20, 10] : [offset + 1, offset] });
    assert(result.intervalTrial.disabled && result.intervalTrial.restored);
  }
  assert(!calls.includes("Core/RunEventTriggerImmediately"));
  assert(!calls.includes("Core/EditIntervalTrigger"));
  assert(calls.filter(op => op === "Core/SetTriggerEnabled").length <= 1);
  assert(!/private|MMLab|Event.Common|Seconds/.test(JSON.stringify(result)));
  return { calls, result, events };
}

const waitErrors: Record<string, string> = {
  "run-idle": "manual-wait-unconfirmed", "run-once": "manual-wait-unconfirmed",
  "run-stuck": "manual-wait-unconfirmed", "run-other": "unexpected-running-job",
  "run-lost": "lost-response", "run-changed": "manual-wait-changed", "run-denied": "manual-wait-unconfirmed",
  "run-multiple": "interval-not-owned", "run-missing": "unexpected-manual-wait",
};
export const manualCases = ["run-id", "run-label", ...Object.keys(waitErrors)];

export async function manualCase(fault: string) {
  const source = "../../../scripts/lib/amp-lab-interval.mjs";
  const { checkInterval } = await import(source);
  const result: Row = {}, scheduler = newScheduler(fault), events: string[] = [], calls: string[] = [];
  const note = (name: string) => events.push(name);
  const stopped = async () => { calls.push("Core/GetStatus"); };
  let polls = 0, pauses = 0;
  const pause = async (ms: number) => { assert(ms >= 0 && ms <= 3500); pauses++; };
  const local = async (op: string, args: Row = {}, verify?: (value: unknown) => Promise<unknown>) => {
    calls.push(op);
    if (op === "Core/GetUserList") return {};
    if (op === "Core/GetTasks") {
      if (!calls.includes("Core/RunEventTriggerImmediately") || pauses > polls) return [];
      const row = scheduler.current()!;
      if (++polls > (["run-once", "run-other"].includes(fault) ? 1 : fault === "run-stuck" ? 7 : 2)) {
        if (fault === "run-changed" && row?.Tasks.length) row.Tasks[0].Order = 2;
        return [];
      }
      if (fault === "run-idle") return [];
      if (fault === "run-other") return [{ Name: "other" }];
      if (fault === "run-multiple") return [{}, {}];
      return fault === "run-label" ? [{ Name: row.Description }] : [{ Id: row.Tasks[0].Id }];
    }
    if (op === "Core/AddTask" && fault === "run-missing") return {};
    const response = scheduler.request(op, args);
    return verify ? verify(op === "Core/RunEventTriggerImmediately" && fault === "run-denied" ? { Status: false } : response) : response;
  };
  const run = () => checkInterval({ local, note, stopped, item: { slot: "A" }, exercise: "runwait", pause, result });
  if (waitErrors[fault]) await assert.rejects(run, { message: waitErrors[fault] });
  else {
    await run();
    assert(result.immediateWait.verified && result.immediateWait.idle);
  }
  const sent = fault !== "run-missing";
  assert(sent ? pauses >= 1 && pauses <= 7 : pauses === 0);
  assert.equal(calls.filter(op => op === "Core/RunEventTriggerImmediately").length, Number(sent));
  if (fault === "run-multiple") {
    assert(!scheduler.restored() && result.intervalTrial.disabled);
    assert(!calls.includes("Core/DeleteTask") && !calls.includes("Core/DeleteTrigger"));
  } else {
    assert(scheduler.restored() && result.intervalTrial.restored && result.intervalTrial.disabled);
    assert.equal(result.taskTrial.deleted, Number(sent));
  }
  return { calls, events, result };
}

const stampErrors: Record<string, string> = {
  "stamp-absent": "unverified-initial-run-stamp", "stamp-old": "unverified-initial-run-stamp",
  "stamp-early": "unverified-initial-run-stamp", "stamp-disabled": "unverified-initial-run-stamp",
  "stamp-refused": "run-stamp-refused", "stamp-lost": "lost-response", "stamp-drift": "run-stamp-task-changed",
  "stamp-bad": "invalid-run-stamp", "stamp-unsafe": "invalid-run-stamp", "stamp-stale": "invalid-run-stamp",
  "stamp-future": "invalid-run-stamp", "stamp-unzoned": "invalid-run-stamp", "stamp-missing": "missing-run-stamp",
  "stamp-repeated": "run-stamp-changed", "stamp-ignored": "unconfirmed-run-stamp", "stamp-disk": "schedule-journal-failed",
};
export const stampCases = ["stamp-iso", "stamp-net", "stamp-number", "stamp-late", ...Object.keys(stampErrors)];

export async function stampCase(fault: string) {
  const lib = "../../../scripts/lib/amp-lab-interval.mjs";
  const { checkInterval } = await import(lib);
  const scheduler = newScheduler(fault), result: Row = {}, calls: string[] = [], events: string[] = [], delays: number[] = [];
  const note = (name: string) => {
    if (fault === "stamp-disk" && name === "task-delete-requested") throw new Error("full");
    events.push(name);
  };
  const stopped = async () => { calls.push("Core/GetStatus"); };
  const pause = async (ms: number) => { delays.push(ms); };
  const action = "Core/RunEventTriggerImmediately";
  const local = async (op: string, args: Row = {}, verify?: (reply: unknown) => Promise<unknown>) => {
    calls.push(op);
    if (op === "Core/GetTasks") return [];
    if (op === "Core/GetUserList") return {};
    const reply = scheduler.request(op, args);
    if (op === action && fault === "stamp-ignored") return reply;
    return verify ? verify(op === action && fault === "stamp-refused" ? { Status: false } : reply) : reply;
  };
  const trial = () => checkInterval({ item: { slot: "A" }, result, exercise: "runstamp", stopped, pause, note, local });
  if (stampErrors[fault]) await assert.rejects(trial, { message: stampErrors[fault] });
  else {
    await trial();
    const polls = fault === "stamp-late" ? 5 : 1;
    assert.deepEqual(delays, [1500, ...Array(polls).fill(500)]);
    assert.deepEqual(result.runStamp, { enabled: true, emptyBefore: true, accepted: true, verified: true,
      fresh: true, stable: true, polls, kind: fault === "stamp-number" ? "number" : "string" });
  }
  const sent = stampErrors[fault] !== "unverified-initial-run-stamp";
  assert.equal(calls.filter(op => op === action).length, Number(sent));
  assert.equal(delays.length > 0, sent);
  assert.equal(calls.filter(op => op === "Core/DeleteTask").length, 1);
  assert.equal(calls.filter(op => op === "Core/DeleteTrigger").length, 1);
  assert(!calls.includes("Core/Start") && !calls.includes("Core/SendConsoleMessage"));
  assert(result.intervalTrial.restored && scheduler.restored());
  assert(!/private|MMLab|Seconds|Date\(|\d{4}-\d\d-\d\d|\d{13}/.test(JSON.stringify(result)));
  return { calls, events, result };
}
