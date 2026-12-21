// Rebuild the lifecycle independently of the executor. A write counts only
// with both the read after it and a verified return to the original baseline.
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { requireOrdered } from './amp-resource-evidence.mjs';

const idle = ['Core/GetStatus', 'Core/GetTasks', 'Core/GetUserList'];
const schedule = 'Core/GetScheduleData';
const detail = [schedule, 'Core/GetTimeIntervalTrigger'];
const add = 'Core/AddIntervalTrigger', edit = 'Core/EditIntervalTrigger';
const toggle = 'Core/SetTriggerEnabled', remove = 'Core/DeleteTrigger';
export const intervalOnly = new Set([add, edit, toggle, remove]);
const change = [...idle, ...detail, toggle, ...detail];
const lifecycle = [...idle, schedule, ...idle, schedule, add, ...detail, ...idle, ...detail, edit, ...detail,
  ...change, ...change, ...change, ...idle, schedule, ...detail, remove, schedule, ...idle, schedule];

export const intervalEvents = ['interval-add-requested', 'interval-created', 'interval-edit-requested',
  'interval-edited', 'interval-disable-requested', 'interval-disabled', 'interval-enable-requested',
  'interval-enabled', 'interval-disable-requested', 'interval-disabled', 'interval-delete-requested',
  'interval-deleted', 'interval-restored'];

function requireProof(ok) {
  if (!ok) throw new Error('Expected complete paired schedule checks and verified restoration.');
}

export function verifyIntervalMarker(events, used) {
  const markers = events.filter(event => Object.hasOwn(event, 'marker'));
  const row = markers[0];
  requireProof(markers.length === 1 && row.event === 'interval-add-requested' &&
    typeof row.marker === 'string' && /^MMLabInterval-[a-f0-9]{32}$/.test(row.marker) && !used.has(row.marker));
  used.add(row.marker);
}

function verifiedPair(reports, exercise) {
  requireProof(Array.isArray(reports) && isDeepStrictEqual(reports.map(r => r?.recheck?.slot), ['A', 'B']));
  for (const report of reports) {
    const row = report.recheck, proof = row.intervalTrial;
    const markers = ['inventoryMarker', 'detailMarker', 'nameMarker'];
    requireProof(row.exercise === exercise && row.originalsIntact === true &&
      Number.isSafeInteger(proof?.before) && proof.before >= 0 &&
      markers.every(k => typeof proof[k] === 'boolean') && markers.some(k => proof[k]) &&
      ['created', 'deleted', 'restored'].every(k => proof[k] === true));
  }
  return reports;
}

export function verifyIntervals(reports, validateRestart) {
  for (const report of verifiedPair(reports, 'intervaltrial')) {
    const proof = report.recheck.intervalTrial;
    requireProof(proof.edited === true && proof.toggled === true && isDeepStrictEqual(proof.states, [0, 1, 0]));
    requireOrdered(validateRestart(report), lifecycle, intervalOnly);
  }
}

const addTask = 'Core/AddTask', editTask = 'Core/EditTask', order = 'Core/ChangeTaskOrder', deleteTask = 'Core/DeleteTask';
export const taskOnly = new Set([addTask, editTask, order, deleteTask]);
const taskWrites = new Set([...taskOnly, add, toggle, remove]);
const step = name => [...idle, ...detail, name, ...detail];
const taskLifecycle = [...idle, schedule, ...idle, schedule, add, ...detail, ...change,
  ...step(addTask), ...step(addTask), ...step(editTask), ...step(order), ...idle, ...detail,
  ...step(deleteTask), ...step(deleteTask), ...idle, ...detail, ...idle, schedule, ...detail,
  remove, schedule, ...idle, schedule];

export const taskEvents = ['interval-add-requested', 'interval-created', 'interval-disable-requested',
  'interval-disabled', 'task-add-requested', 'task-added', 'task-add-requested', 'task-added', 'task-edit-requested',
  'task-edited', 'task-order-requested', 'task-reordered', 'task-delete-requested', 'task-deleted',
  'task-delete-requested', 'task-deleted', 'task-empty', 'interval-delete-requested', 'interval-deleted', 'interval-restored'];

const keys = values => Array.isArray(values) && values.length === 2 &&
  values.every(n => Number.isSafeInteger(n) && n >= 0 && n <= 2147483647);

export function verifyTasks(reports, validateRestart) {
  for (const report of verifiedPair(reports, 'taskplace')) {
    const { intervalTrial, taskTrial } = report.recheck;
    requireProof(intervalTrial.disabled === true && taskTrial?.added === 2 && taskTrial.deleted === 2 &&
      ['edited', 'reordered', 'retainedOrder', 'empty'].every(k => taskTrial[k] === true) &&
      keys(taskTrial.before) && keys(taskTrial.after) && taskTrial.before[0] < taskTrial.before[1] &&
      taskTrial.after[0] > taskTrial.after[1]);
    requireOrdered(validateRestart(report), taskLifecycle, taskWrites);
  }
}

export const immediateOperation = 'Core/RunEventTriggerImmediately';
export const immediateEvents = [...intervalEvents.slice(0, 8), 'run-stamp-requested',
  'run-stamp-verified', ...intervalEvents.slice(8)];

export function verifyImmediate(reports, validateRestart) {
  const writes = new Set([...intervalOnly, immediateOperation]);
  for (const report of verifiedPair(reports, 'emptystamp')) {
    const { intervalTrial, runStamp, taskTrial, immediateWait, scheduledScore } = report.recheck;
    requireProof(intervalTrial.edited === true && intervalTrial.toggled === true &&
      isDeepStrictEqual(intervalTrial.states, [0, 1, 0]) && taskTrial === undefined &&
      immediateWait === undefined && scheduledScore === undefined &&
      Number.isSafeInteger(runStamp?.polls) && runStamp.polls >= 1 && runStamp.polls <= 5 &&
      ['string', 'number'].includes(runStamp.kind) && isDeepStrictEqual(runStamp, {
        polls: runStamp.polls, kind: runStamp.kind, enabled: true, noTasks: true, emptyBefore: true,
        accepted: true, fresh: true, stable: true, verified: true,
      }));
    // Two reads before the request, the bounded search for a timestamp
    // and one more matching read, always while the interval is empty.
    const sample = [...idle, ...detail];
    const steps = [...idle, schedule, ...idle, schedule, add, ...detail, ...step(edit), ...change, ...change,
      ...sample, ...sample, immediateOperation, ...Array(runStamp.polls + 1).fill(sample).flat(),
      ...change, ...idle, schedule, ...detail, remove, schedule, ...idle, schedule];
    requireOrdered(validateRestart(report), steps, writes);
  }
}

export const scoreChanges = [add, toggle, addTask, immediateOperation, deleteTask, remove];
export const scoreTaskEvents = [...taskEvents.slice(0, 4), 'score-task-requested', 'score-task-added',
  'score-run-requested', 'score-run-verified', 'score-task-delete-requested', 'score-task-deleted',
  ...taskEvents.slice(-3)];

export function scoreSequence(row) {
  const proof = row.scheduledScore;
  requireProof(row.intervalTrial.disabled === true && proof.owned === true && proof.confirmed === true &&
    proof.drained === true && proof.matched === true && proof.deleted === true &&
    Number.isSafeInteger(proof.polls) && proof.polls >= 1 && proof.polls <= 20);
  const ready = ['Core/GetModuleInfo', ...idle], unchanged = [...ready, ...detail], read = 'Core/GetUpdates';
  return [...ready, schedule, ...ready, schedule, add, ...detail, ...unchanged, toggle, ...detail,
    ...unchanged, addTask, ...detail, ...unchanged, read, ...unchanged, read, immediateOperation,
    ...Array(proof.polls).fill(read), ...unchanged, ...unchanged, deleteTask, ...detail,
    ...ready, schedule, ...detail, remove, schedule, ...ready, schedule];
}

export function verifyScoreIntervals(reports) {
  verifiedPair(reports, 'scorepulse');
}

const eventAdd = 'Core/AddEventTrigger';
export const eventEvents = ['event-add-requested', 'event-added', 'event-checked', 'event-delete-requested',
  'event-deleted', 'event-restored'];
export const eventOperation = eventAdd;
const snapshot = [...idle, schedule];
const trial = [...snapshot, ...snapshot, eventAdd, schedule, ...snapshot, ...snapshot, remove, schedule, ...snapshot];

export function verifyEvents(reports, validateRestart) {
  const { changes, reloads } = reports;
  for (const group of [changes, reloads]) {
    requireProof(Array.isArray(group) && isDeepStrictEqual(group.map(r => r?.recheck?.slot), ['A', 'B']));
  }
  for (const [i, report] of changes.entries()) {
    const original = report.recheck, proof = original.eventTrial;
    const reload = reloads[i], restored = reload.recheck, next = restored.eventTrial;
    requireProof(original.exercise === 'eventempty' && original.originalsIntact === true &&
      Number.isSafeInteger(proof?.before) && proof.before >= 0 && Number.isSafeInteger(proof.available) &&
      proof.available > 0 && /^[0-9a-f]{64}$/.test(proof.digest) &&
      ['single', 'identity', 'empty', 'sameType', 'added', 'stable', 'originalsMatched', 'othersMatched',
        'returned', 'sameDefinition', 'deleted', 'restored'].every(key => proof[key] === true) &&
      typeof proof.stateMatched === 'boolean' && typeof proof.freshId === 'boolean');
    requireProof(restored.exercise === 'eventreturn' && restored.originalsIntact === true &&
      next?.reloaded === true && next.digest === proof.digest &&
      next.receipt === createHash('sha256').update(JSON.stringify(report)).digest('hex'));
    requireOrdered(validateRestart(report), trial, new Set([eventAdd, remove]));
    requireOrdered(validateRestart(reload), [...snapshot, ...snapshot], new Set());
  }
}
