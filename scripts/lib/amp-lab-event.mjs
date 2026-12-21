// The event is a built-in player trigger on a stopped, idle game.
// Never submit an event ID from an operator, or touch a populated trigger.
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { invalid } from './amp-evidence.mjs';
import { finishSchedule, playerEvents, summarizeSchedule } from './amp-lab-schedule.mjs';

export const eventMethods = ['Core/GetUserList', 'Core/GetScheduleData', 'Core/AddEventTrigger', 'Core/DeleteTrigger'];
const key = row => row.Id.toLowerCase();

// Confirm the committed event inventory after a fresh manager start. Some
// versions cache a different EnabledState on the returned event template.
export function restoredEventSource(source, slot, read) {
  const { history, saved } = read('eventempty-' + slot);
  let events, report;
  try {
    events = history.trimEnd().split('\n').map(line => JSON.parse(line));
    report = JSON.parse(saved);
  } catch { invalid('invalid-event-receipt'); }
  const row = report?.recheck;
  if (events.at(-1)?.event !== 'result' || !isDeepStrictEqual(events.at(-1).report, report) ||
      report.success !== true || report.mode !== 'execute' || report.requireFullCatalog !== true ||
      row?.slot !== slot || row.exercise !== 'eventempty' || row.sourceSHA256 !== source.sourceSHA256 ||
      ![row.persisted, row.started, row.stopped, row.originalsIntact, row.eventTrial?.deleted,
        row.eventTrial?.restored].every(value => value === true) || !/^[0-9a-f]{64}$/.test(row.eventTrial.digest)) {
    invalid('invalid-event-receipt');
  }
  return { digest: row.eventTrial.digest, receipt: hash(report) };
}

// Available IDs are transient. Hash all other fields of every template,
// plus all configured triggers including their IDs and original task order.
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
function signature(snapshot) {
  const templates = snapshot.available.map(({ Id, ...fields }) => JSON.stringify(fields)).sort();
  return hash([snapshot.rows, templates]);
}

export async function checkEvent({ item, local, note, result, stopped, exercise, source }) {
  const proof = result.eventTrial = {};
  const idle = async () => {
    await stopped();
    if ((await local('Core/GetTasks')).length || Object.keys(await local('Core/GetUserList')).length) invalid('game-not-idle');
  };
  const read = async () => {
    const data = await local('Core/GetScheduleData');
    const { rows } = summarizeSchedule(data, {});
    const available = data.AvailableTriggers;
    if (!Array.isArray(data.PopulatedTriggers) || !Array.isArray(available) ||
        [...rows, ...available].some(row => typeof row?.Id !== 'string' || !row.Id || !Array.isArray(row.Tasks) ||
          row.id !== undefined || row.TriggerId !== undefined || row.tasks !== undefined) ||
        new Set(available.map(key)).size !== available.length) invalid('ambiguous-event-inventory');
    // The manager can append a returned event to the end of its available
    // list. Compare every definition by ID, preserving configured task order.
    const byId = (a, b) => key(a).localeCompare(key(b));
    return { rows, available: available.toSorted(byId), candidates: playerEvents(data).toSorted(byId) };
  };

  await idle();
  const baseline = await read();
  proof.digest = signature(baseline);
  if (exercise === 'eventreturn') {
    if (proof.digest !== source.priorEvent.digest) invalid('event-reload-mismatch');
    await idle();
    if (!isDeepStrictEqual(baseline, await read())) invalid('event-inventory-changed');
    proof.receipt = source.priorEvent.receipt;
    proof.reloaded = true;
    note('event-reload-verified', item);
    return;
  }
  const existing = new Set(baseline.rows.map(key));
  const selected = baseline.candidates.find(event => event.EnabledState === 1 && !existing.has(key(event)));
  if (!selected) invalid('missing-empty-player-event');
  proof.before = baseline.rows.length;
  proof.available = baseline.available.length;
  const triggerId = selected.Id;
  const others = baseline.available.filter(row => row !== selected);
  const known = new Set(others.map(key));
  let restored;
  const unchanged = async () => {
    if (!isDeepStrictEqual(await read(), restored ?? baseline)) invalid('event-inventory-changed');
  };
  const confirmDelete = async () => {
    const current = await read();
    const remaining = current.available.filter(row => known.has(key(row)));
    const back = current.candidates.filter(row => !known.has(key(row)));
    const row = back[0];
    proof.originalsMatched = isDeepStrictEqual(current.rows, baseline.rows);
    proof.othersMatched = isDeepStrictEqual(remaining, others);
    proof.returned = back.length === 1 && current.available.length === baseline.available.length;
    proof.freshId = proof.returned && row.Id !== triggerId;
    proof.stateMatched = row?.EnabledState === selected.EnabledState;
    proof.sameDefinition = proof.returned && !existing.has(key(row)) && Number.isSafeInteger(row.EnabledState) &&
      isDeepStrictEqual({ ...row, Id: triggerId, EnabledState: selected.EnabledState }, selected);
    if (!proof.originalsMatched || !proof.othersMatched || !proof.sameDefinition) invalid('event-inventory-changed');
    restored = current;
  };
  const verifyNew = current => {
    const { rows } = current;
    const added = rows.filter(row => !existing.has(key(row)));
    proof.single = added.length === 1;
    const row = added[0];
    proof.identity = row?.Id === triggerId;
    proof.empty = row?.Tasks.length === 0;
    proof.sameType = row?.Type === selected.Type && row?.TriggerType === selected.TriggerType;
    if (!proof.single || !proof.identity || !proof.empty || !proof.sameType ||
        !isDeepStrictEqual(rows.filter(row => existing.has(key(row))), baseline.rows)) invalid('event-not-owned');
    return row;
  };

  await idle();
  await unchanged();
  note('event-add-requested', item);
  let fresh;
  try {
    await local('Core/AddEventTrigger', { triggerId }, async () => {
      fresh = verifyNew(await read());
      proof.added = true;
    });
    note('event-added', item);
    await idle();
    if (!isDeepStrictEqual(verifyNew(await read()), fresh)) invalid('event-definition-changed');
    proof.stable = true;
    note('event-checked', item);
  } finally {
    await finishSchedule(note, async record => {
      await idle();
      const current = await read();
      if (!isDeepStrictEqual(current, baseline)) {
        if (!fresh || !isDeepStrictEqual(verifyNew(current), fresh)) invalid('event-not-owned');
        record('event-delete-requested', item);
        await local('Core/DeleteTrigger', { TriggerID: triggerId }, confirmDelete);
        proof.deleted = true;
        record('event-deleted', item);
      }
      await idle();
      await unchanged();
      proof.restored = true;
      record('event-restored', item);
    });
  }
  if (!proof.deleted) invalid('event-delete-unconfirmed');
}
