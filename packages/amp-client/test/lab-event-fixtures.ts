import assert from "node:assert/strict";

type Row = Record<string, any>;
const initial = { Id: "0411833e-452d-4131-b252-c12af816fe10", TriggerType: "TimeIntervalTrigger",
  Description: "private schedule", Tasks: [{ TaskMethodName: "private task" }] };
const choice = { Id: "00b26f69-c657-4a34-b2c9-03049ca397e2", TriggerType: "EventTrigger",
  Description: "A player joins the game", EnabledState: 1, Type: "Event", Tasks: [] };

export function newEventSchedule(fault = "") {
  let active: Row | undefined, reads = 0;
  const request = (op: string, args: Row) => {
    if (op === "Core/GetScheduleData") {
      const prior = { ...initial }, available: Row = { ...choice };
      if (reads >= 5 && fault === "cached") available.EnabledState = 0;
      if (reads >= 5 && fault === "rotated") available.Id = "50b26f69-c657-4a34-b2c9-03049ca397e2";
      if (reads >= 5 && fault === "changed-template") available.Description = "Different player joins";
      if (reads >= 5 && fault === "missing-template") available.Tasks = [{}];
      if (reads >= 5 && fault === "reuse") available.Id = initial.Id;
      if (fault === "missing") return { PopulatedTriggers: [] };
      if (fault === "alias") available.tasks = [];
      if (fault === "other") available.Type = available.TriggerType = "Other";
      if (fault === "unrelated") available.Description = "A player disconnects";
      if (fault === "previous") available.Id = prior.Id;
      if (fault === "busy") available.Tasks = [{}];
      if (fault === "changed" && reads || fault === "baseline" && active) prior.Description = "changed";
      if (fault === "disappeared" && reads === 4) active = undefined;
      const all = [available];
      if (fault === "reordered") {
        all.push({ ...available, Id: "a31871be-fe24-4293-aa8a-04cc7e56dae6", Description: "Game starts" });
        if (reads > 2) all.reverse();
      }
      if (fault === "duplicate") all.push(available);
      if (fault === "removed" && active) all.pop();
      const rows = [prior];
      if (active) {
        const next: Row = { ...active };
        if (fault === "task") next.Tasks = [{}];
        if (fault === "foreign") next.Id = "cc4be20d-5ae4-4dd0-be40-20ef628132f7";
        if (fault === "type") next.Type = "Time";
        if (fault === "extra") rows.push({ ...prior, Id: "d0781ddf-8313-43bc-af11-fda637245a95" });
        if (fault === "drift" && reads === 3 || fault === "late" && reads === 4) next.Description = "changed";
        rows.push(next as typeof initial);
      }
      reads++;
      return structuredClone({ PopulatedTriggers: rows, AvailableTriggers: all });
    }
    if (op === "Core/AddEventTrigger") {
      assert.deepEqual(args, { triggerId: choice.Id });
      assert(!active);
      if (fault !== "ignored") active = { ...choice };
      if (fault === "lost") throw new Error("lost-reply");
    } else {
      assert.equal(op, "Core/DeleteTrigger");
      assert.deepEqual(args, { TriggerID: choice.Id });
      assert(active);
      if (fault !== "retained") active = undefined;
    }
    return { Status: true };
  };
  return { request, restored: () => !active };
}

const issues: Record<string, string> = {
  "cleanup-log": "schedule-journal-failed", "changed-template": "event-inventory-changed", "missing-template": "event-inventory-changed",
  reuse: "event-inventory-changed", user: "game-not-idle", pending: "game-not-idle", missing: "ambiguous-event-inventory", alias: "ambiguous-event-inventory",
  duplicate: "ambiguous-event-inventory", other: "missing-empty-player-event", unrelated: "missing-empty-player-event",
  busy: "missing-empty-player-event", previous: "missing-empty-player-event", changed: "event-inventory-changed",
  ignored: "event-not-owned", task: "event-not-owned", type: "event-not-owned", extra: "event-not-owned",
  baseline: "event-not-owned", foreign: "event-not-owned", late: "event-not-owned", lost: "event-not-owned",
  disappeared: "event-delete-unconfirmed", retained: "event-inventory-changed", drift: "event-definition-changed",
};

export const eventCases = ["normal", "removed", "reordered", "rotated", "cached", ...Object.keys(issues)];
export async function eventCase(fault: string) {
  const file = "../../../scripts/lib/amp-lab-event.mjs";
  const { checkEvent } = await import(file);
  const events: string[] = [], calls: string[] = [], result: Row = {};
  const fixture = newEventSchedule(fault);
  const stopped = async () => { calls.push("Core/GetStatus"); };
  const note = (name: string) => {
    if (fault === "cleanup-log" && name.startsWith("event-delete")) throw new Error("disk-full");
    events.push(name);
  };
  const local = async (op: string, args: Row = {}, verify?: (response: unknown) => Promise<unknown>) => {
    calls.push(op);
    if (op === "Core/GetUserList") return fault === "user" ? { user: 1 } : {};
    if (op === "Core/GetTasks") return fault === "pending" ? [{}] : [];
    const response = fixture.request(op, args);
    return verify ? verify(response) : response;
  };
  const trial = () => checkEvent({ item: { slot: "A" }, result, local, stopped, note });
  if (issues[fault]) {
    await assert.rejects(trial, { message: issues[fault] });
    if (fault === "cleanup-log") assert(fixture.restored() && result.eventTrial.restored);
    else if (!["retained", "drift", "reuse", "changed-template", "missing-template"].includes(fault)) assert(!calls.includes("Core/DeleteTrigger"));
  } else {
    await trial();
    assert(fixture.restored());
    const proof = result.eventTrial;
    assert(proof.added && proof.stable && proof.empty && proof.deleted && proof.restored);
  }
  for (const value of ["private", initial.Id, choice.Id, choice.Description]) assert(!JSON.stringify(result).includes(value));
  assert(!calls.includes("Core/RunEventTriggerImmediately"));
  return { calls, events, result };
}

export async function eventReload() {
  const lib = "../../../scripts/lib/amp-lab-event.mjs";
  const { checkEvent, restoredEventSource } = await import(lib);
  const { result } = await eventCase("cached");
  const sourceSHA256 = "b".repeat(64);
  const report = { mode: "execute", requireFullCatalog: true, success: true, recheck: {
    ...result, slot: "A", exercise: "eventempty", sourceSHA256, persisted: true, started: true, stopped: true, originalsIntact: true,
  } };
  const saved = JSON.stringify(report);
  const history = JSON.stringify({ event: "result", report });
  const link = (value: string, slot: string) => restoredEventSource({ sourceSHA256 }, slot, () => ({ history, saved: value }));
  assert.throws(() => link("?", "A"), /invalid-event-receipt/);
  assert.throws(() => link("{}", "A"), /invalid-event-receipt/);
  assert.throws(() => link(saved, "B"), /invalid-event-receipt/);
  const priorEvent = link(saved, "A");
  const action = async (digest: string, drift: boolean) => {
    const fixture = newEventSchedule(drift ? "changed" : "");
    const state: Row = {}, events: string[] = [], calls: string[] = [];
    const stopped = async () => { calls.push("Core/GetStatus"); };
    const local = async (op: string) => {
      calls.push(op);
      if (op === "Core/GetUserList") return {};
      if (op === "Core/GetTasks") return [];
      assert.equal(op, "Core/GetScheduleData");
      return fixture.request(op, {});
    };
    await checkEvent({ item: { slot: "A" }, result: state, note: (event: string) => events.push(event), stopped, local,
      exercise: "eventreturn", source: { priorEvent: { ...priorEvent, digest } } });
    assert.equal(state.eventTrial.receipt, priorEvent.receipt);
    assert.equal(state.eventTrial.reloaded, true);
    assert.deepEqual(events, ["event-reload-verified"]);
    return { result: state, calls, events };
  };
  await assert.rejects(action("a".repeat(64), false), /event-reload-mismatch/);
  await assert.rejects(action(priorEvent.digest, true), /event-inventory-changed/);
  return action(priorEvent.digest, false);
}

export async function verifyEventEvidence() {
  const lib = "../../../scripts/lib/amp-schedule-evidence.mjs";
  const { verifyEvents, eventEvents } = await import(lib);
  const { createHash } = await import("node:crypto");
  const first = await eventCase("cached"), second = await eventReload();
  assert.deepEqual(first.events, eventEvents);
  const saved = ["Core/GetStatus", "FileManagerPlugin/GetDirectoryListing", "FileManagerPlugin/GetDirectoryListing",
    "FileManagerPlugin/ReadFileChunk", "FileManagerPlugin/ReadFileChunk"];
  const wrap = (row: Row, exercise: string, slot: string) => ({
    recheck: { slot, exercise, originalsIntact: true, eventTrial: structuredClone(row.result.eventTrial) },
    checks: ["Core/Login", "Core/GetModuleInfo", "Core/GetAPISpec", ...saved, ...row.calls, ...saved,
      "Core/GetStatus", "Core/GetTasks", "Core/Logout"].map(operation => ({
        operation, ...(["Core/AddEventTrigger", "Core/DeleteTrigger"].includes(operation) && { confirmed: true, acknowledged: true }),
      })),
  });
  const reports: Row = { changes: [], reloads: [] };
  for (const slot of ["A", "B"]) {
    const change = wrap(first, "eventempty", slot), reload = wrap(second, "eventreturn", slot);
    reload.recheck.eventTrial.receipt = createHash("sha256").update(JSON.stringify(change)).digest("hex");
    reports.changes.push(change);
    reports.reloads.push(reload);
  }
  const compare = (data: Row) => verifyEvents(data, (r: Row) => r.checks);
  compare(reports);
  const cases: Array<(x: Row) => void> = [
    r => r.changes.reverse(), r => r.reloads.pop(), r => delete r.changes,
    r => r.changes[1].recheck.eventTrial.empty = false, r => r.changes[1].recheck.originalsIntact = false,
    r => delete r.changes[0].recheck.eventTrial, r => delete r.changes[1].recheck.eventTrial.stateMatched,
    r => r.reloads[0].recheck.eventTrial.digest = "a".repeat(64), r => delete r.reloads[1].recheck.eventTrial,
    r => r.reloads[1].recheck.eventTrial.receipt = r.reloads[0].recheck.eventTrial.receipt,
    r => r.reloads[0].checks.splice(8, 1),
  ];
  for (const alter of cases) {
    const records = structuredClone(reports);
    alter(records);
    assert.throws(() => compare(records));
  }
}
