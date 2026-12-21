import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";

type Row = Record<string, any>;
const trigger = { Id: "2d5224a0-e559-4a6e-9a50-b46d87cc5423", Description: "original", EnabledState: 0,
  Tasks: [{ Id: "c41e0afe-415e-4d08-9f57-d9d5a7c6f960", TaskMethodName: "private task" }], TriggerType: "TimeIntervalTrigger" };
const method = { Id: "Event.MinecraftModule.SendConsole", Inputs: [{ Name: "Input" }] };

export function newScoreSchedule(fault = "") {
  let interval: Row | undefined, runs = 0;
  const request = (op: string, p: Row) => {
    if (op === "Core/GetScheduleData") {
      const available = fault === "unavailable" ? [] : fault === "duplicate" ? [method, method] :
        fault === "other-method" ? [{ ...method, Id: method.Id + "Adv" }] : [method];
      return structuredClone({ PopulatedTriggers: interval ? [trigger, interval] : [trigger], AvailableMethods: available });
    }
    if (op === "Core/AddIntervalTrigger") {
      assert(!interval);
      assert.match(p.description, /^MMLabInterval-[a-f0-9]{32}-A$/);
      interval = { Id: randomUUID(), Description: p.description, EnabledState: 1, TriggerType: trigger.TriggerType, Tasks: [] };
      return { Status: true };
    }
    assert(interval);
    assert.equal(p.Id ?? p.TriggerID ?? p.triggerId, interval.Id);
    assert.notEqual(interval.Id, trigger.Id);
    const jobs = interval.Tasks;
    if (op === "Core/GetTimeIntervalTrigger") {
      return structuredClone({ ...interval, Tasks: Object.fromEntries(jobs.map((t: Row) => [t.Id, t])) });
    }
    if (op === "Core/SetTriggerEnabled") {
      assert.equal(jobs.length, 0);
      assert.equal(p.Enabled, false);
      interval.EnabledState = 0;
    } else if (op === "Core/DeleteTrigger") {
      assert.equal(jobs.length, 0);
      interval = undefined;
    } else {
      assert.equal(interval.EnabledState, 0);
      const job = jobs[0];
      if (op === "Core/AddTask") {
        assert(!job);
        assert.equal(p.MethodID, method.Id);
        assert.deepEqual(Object.keys(p.ParameterMapping), ["Input"]);
        assert.match(p.ParameterMapping.Input, /^scoreboard players get AmpProbe mm[a-f0-9]{10}$/);
        const fresh = { Id: fault === "old" ? trigger.Tasks[0].Id : randomUUID(), Order: 0,
          TaskMethodName: fault === "foreign" ? "other" : method.Id,
          EnabledState: fault === "disabled" ? 0 : 1, ParameterMapping: { ...p.ParameterMapping } };
        if (fault === "extra-field") fresh.ParameterMapping.Extra = "private";
        if (fault !== "ignored") jobs.push(fresh);
        if (fault === "extra") jobs.push({ ...fresh, Id: randomUUID() });
        if (fault === "lost-add") throw new Error("lost-add");
      } else if (op === "Core/RunEventTriggerImmediately") {
        assert.equal(runs++, 0);
        assert.equal(jobs.length, 1);
        assert.equal(job.EnabledState, 1);
        assert.equal(job.TaskMethodName, method.Id);
        if (fault === "lost-run") throw new Error("lost-run");
        if (fault === "changed") job.Order++;
        if (fault === "gone") jobs.pop();
        return { Status: fault !== "denied" };
      } else {
        assert.equal(op, "Core/DeleteTask");
        assert.equal(jobs.length, 1);
        assert.equal(p.TaskID, job.Id);
        assert.notEqual(job.Id, trigger.Tasks[0].Id);
        if (fault !== "retained") jobs.pop();
      }
    }
    return { Status: true };
  };
  return { request, ran: () => runs, job: () => interval?.Tasks[0], restored: () => !interval };
}

const errors: Record<string, string> = {
  unverified: "unverified-restored-copy", busy: "game-not-idle", joined: "game-not-idle",
  unavailable: "scheduled-score-unavailable", duplicate: "scheduled-score-unavailable",
  "other-method": "scheduled-score-unavailable", disabled: "score-task-unconfirmed",
  ignored: "score-task-unconfirmed", "missing-add": "score-task-unconfirmed", "lost-add": "lost-add",
  stale: "stale-score-response", "lost-run": "lost-run", denied: "score-run-not-accepted",
  old: "interval-not-owned", foreign: "interval-not-owned", extra: "interval-not-owned", "extra-field": "interval-not-owned",
  changed: "interval-not-owned", gone: "score-task-changed", retained: "interval-not-owned",
  echo: "scheduled-score-missing", missing: "scheduled-score-missing", wrong: "unexpected-scheduled-score",
  spoofed: "scheduled-score-missing", padded: "unexpected-scheduled-score",
  repeated: "unexpected-scheduled-score", "skip-delete": "unconfirmed-score-trial", "lost-note": "schedule-journal-failed",
  "lost-ready": "game-no-longer-ready", "skip-confirmation": "unconfirmed-score-trial",
};

export const scoreCases = ["good", "prefixed", "late", "last", ...Object.keys(errors)];
export async function scoreCase(fault: string) {
  const module = "../../../scripts/lib/amp-lab-interval.mjs";
  const { checkInterval } = await import(module);
  const source = { sourceSHA256: "5".repeat(64), gameProof: { playback: "a".repeat(64) } };
  const item = { id: randomUUID(), slot: "A" };
  const result: Row = { entryHeld: fault !== "unverified", uploadVerified: true, restoredWorldActive: true, gameReady: true };
  const events: string[] = [], calls: string[] = [];
  const note = (name: string) => {
    if (fault === "lost-note" && name === "score-task-delete-requested") throw new Error("disk-full");
    events.push(name);
  };
  let pauses = 0, reads = 0;
  const fixture = newScoreSchedule(fault);
  const ready = async () => {
    calls.push("Core/GetModuleInfo", "Core/GetStatus");
    if (fault === "lost-ready" && fixture.job() && !events.includes("score-task-added")) throw new Error("game-no-longer-ready");
  };
  const hash = createHash("sha256").update(item.id + source.sourceSHA256).digest("hex");
  const objective = "mm" + hash.slice(0, 10);
  const score = String(100000 + parseInt(hash.slice(10, 15), 16));
  const input = "scoreboard players get AmpProbe " + objective;
  const matched = "AmpProbe has " + score + " [" + objective + "]";
  const updates = async () => {
    calls.push("Core/GetUpdates");
    reads++;
    if (fixture.job()) assert.equal(fixture.job().ParameterMapping.Input, input);
    if (!fixture.ran()) return reads === 1 || fault === "stale" ? [matched] : [];
    if (fault === "echo") return [input];
    if (fault === "prefixed") return [" [12:00:00] [Server thread/INFO]: " + matched + " "];
    if (fault === "spoofed") return ["Other" + matched, "<Player> " + matched, matched + " extra",
      input + " " + matched, matched.replace(objective, objective + "a")];
    if (fault === "padded") return [matched.replace(score, "0" + score)];
    if (fault === "missing") return ["AmpProbe has " + score + " [other]"];
    if (fault === "repeated") return [matched, matched];
    if (fault === "wrong") return [matched.replace(score, "12")];
    if (fault === "late" && reads < 5 || fault === "last" && reads < 22) return [];
    return [input, matched];
  };
  const local = async (op: string, args: Row = {}, verify?: (response: unknown) => Promise<unknown>) => {
    calls.push(op);
    if (op === "Core/GetTasks") return fault === "busy" ? [{}] : [];
    if (op === "Core/GetUserList") return fault === "joined" ? { active: {} } : {};
    if (op === "Core/AddTask" && fault === "missing-add") return {};
    const reply = fixture.request(op, args);
    if (op === "Core/AddTask" && fault === "lost-ready") throw new Error("game-no-longer-ready");
    if (op === "Core/DeleteTask" && fault === "skip-delete" ||
        op === "Core/RunEventTriggerImmediately" && fault === "skip-confirmation") return reply;
    return verify ? verify(reply) : reply;
  };
  const pause = async (ms: number) => { assert.equal(ms, 500); pauses++; };
  const trial = () => checkInterval({ item, source, result, ready, updates, local, note, pause, exercise: "scorepulse" });
  if (errors[fault]) {
    await assert.rejects(trial, { message: errors[fault] });
    if (errors[fault] === "interval-not-owned" || fault === "lost-ready") {
      assert(!calls.includes("Core/DeleteTrigger"));
      if (fault !== "retained") assert(!calls.includes("Core/DeleteTask"));
    } else assert(fixture.restored());
  } else {
    await trial();
    const polls = fault === "last" ? 20 : fault === "late" ? 3 : 1;
    assert.deepEqual(result.scheduledScore, { matched: true, owned: true, drained: true, polls, confirmed: true, deleted: true });
    assert.equal(pauses, polls - 1);
    assert(result.intervalTrial.restored && result.intervalTrial.disabled);
    assert(fixture.restored());
    assert.equal(fixture.ran(), 1);
  }
  if (["unverified", "busy", "joined", "unavailable", "duplicate", "other-method"].includes(fault)) {
    assert(!calls.includes("Core/AddIntervalTrigger"));
  }
  if (["old", "stale", "disabled", "missing-add", "lost-add", "foreign", "extra", "lost-ready"].includes(fault)) {
    assert.equal(fixture.ran(), 0);
  }
  assert(!calls.includes("Core/SendConsoleMessage"));
  assert(!JSON.stringify(result).includes(objective));
  return { calls, events, result };
}

// Independently construct short stage and playback histories with a
// one-file world and the same six copy comparisons as the real drill.
export async function scoreEvidence() {
  const evidence = "../../../scripts/lib/amp-exit-evidence.mjs";
  const scheduled = "../../../scripts/lib/amp-schedule-evidence.mjs";
  const { scoreEvents, verifyRestoredExits } = await import(evidence);
  const { scoreSequence, scoreTaskEvents, scoreChanges } = await import(scheduled);
  const status = "Core/GetStatus", task = "Core/GetTasks", user = "Core/GetUserList", update = "Core/GetUpdates";
  const start = "Core/Start", stop = "Core/Stop", module = "Core/GetModuleInfo", get = "Core/GetScheduleData";
  const list = "FileManagerPlugin/GetDirectoryListing", read = "FileManagerPlugin/ReadFileChunk";
  const move = "FileManagerPlugin/RenameDirectory", create = "FileManagerPlugin/CreateDirectory";
  const persistence = [status, list, list, read, read];
  const head = ["Core/Login", module, "Core/GetAPISpec", ...persistence];
  const end = [...persistence, status, task, "Core/Logout"];
  const scan = [status, task, user, list, list, list, read, list], content = [list, read, list];
  const stage = [...head, status, list, ...content, status, task, user, list, create, "FileManagerPlugin/WriteFileChunk",
    ...content, ...content, ...content, ...end];
  const launch = [...scan, ...scan, move, ...scan, move, ...scan, status, start];
  const restore = [list, list, read, ...scan, move, move, ...scan, ...end];
  const play = [...head, ...launch, status, update, user, list, read, read, user, status, update, "Core/SendConsoleMessage",
    update, status, user, stop, status, task, ...restore];
  const rows = (list: string[]) => list.map(operation => ({ operation }));
  const playback = { recheck: { gameVersion: "26.4", gameProof: { stageworld: "previous" } }, checks: rows(play) };
  const prior = { stageworld: { checks: rows(stage) }, playback, worldplan: { recheck: { worldPlan: { directories: 0 } } } };
  const worlds = { A: prior, B: prior };
  const reports: Row[] = [];
  for (const slot of ["A", "B"]) {
    const { result, calls, events } = await scoreCase(slot === "A" ? "good" : "last");
    assert.deepEqual(scoreTaskEvents, events);
    assert.deepEqual(scoreSequence(result), calls);
    assert.deepEqual(scoreEvents.slice(11, 11 + events.length), events);
    const writes = new Set([start, stop, create, move, ...scoreChanges]);
    const entries = [...head, get, ...stage.slice(8, -8), ...launch, status, update, user, list, read, read,
      ...calls, status, user, stop, status, task, ...restore];
    const checks = entries.flatMap(operation => [
      ...(operation === module ? [{ scope: "controller", operation: "ADSModule/GetInstances" }] : []),
      { scope: "lab-" + slot, operation, ...(writes.has(operation) && { confirmed: true, acknowledged: true }) },
    ]);
    reports.push({ checks, recheck: {
      ...result, slot, exercise: "scorepulse", gameVersion: "26.4", startStates: ["Ready"], worldBytes: 200,
      gameProof: { stageworld: "previous", playback: createHash("sha256").update(JSON.stringify(playback)).digest("hex") },
      extractedSave: true, entryVerified: true, scoreReloaded: true, existingWorld: true, gameStopped: true,
      packageVerified: true, worldVerified: true, restoredScoreVerified: true, playedCopyHeld: true,
      originalWorldIntact: true, originalsIntact: true, eulaFile: true, allowlistEnabled: true, allowlistEnforced: true, onlineMode: true,
    } });
  }
  const verify = (pair: Row[]) => verifyRestoredExits(pair, worlds,
    (r: Row) => r.checks.filter((row: Row) => row.scope !== "controller"), "scorepulse");
  verify(reports);
  assert.throws(() => verify([reports[0]]));
  for (const tamper of [
    (r: Row) => { r.recheck.scheduledScore.polls = 21; },
    (r: Row) => { r.recheck.scheduledScore.polls = 19; },
    (r: Row) => { r.recheck.scheduledScore.drained = false; },
    (r: Row) => { r.recheck.scheduledScore.matched = false; },
    (r: Row) => { r.recheck.scheduledScore.confirmed = false; },
    (r: Row) => { r.recheck.scheduledScore.deleted = false; },
    (r: Row) => { r.recheck.intervalTrial.disabled = false; },
    (r: Row) => { r.recheck.intervalTrial.restored = false; },
    (r: Row) => { r.recheck.gameProof.playback = "other"; },
    (r: Row) => { r.recheck.originalWorldIntact = false; },
    (r: Row) => { r.recheck.forcedExit = {}; },
    (r: Row) => { r.checks.splice(r.checks.findLastIndex((c: Row) => c.operation === module) - 1, 1); },
    (r: Row) => { r.checks.find((c: Row) => c.operation === "Core/RunEventTriggerImmediately").confirmed = false; },
    (r: Row) => { r.checks.find((c: Row) => c.operation === "Core/RunEventTriggerImmediately").operation = "Core/SendConsoleMessage"; },
    (r: Row) => { r.checks.splice(r.checks.findIndex((c: Row) => c.operation === get), 1); },
    (r: Row) => { r.checks.splice(r.checks.findIndex((c: Row) => c.operation === move), 1); },
    (r: Row) => { r.checks.splice(-1, 1); },
  ]) {
    const changed = structuredClone(reports);
    tamper(changed[1]);
    assert.throws(() => verify(changed));
  }
}
