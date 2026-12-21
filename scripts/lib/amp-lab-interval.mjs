// Only a freshly named, empty interval on a verified and idle lab manager
// can be enabled. A separate task exercise keeps its interval disabled.
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { invalid } from './amp-evidence.mjs';
import { verifyRunStamp } from './amp-lab-run.mjs';
import { checkScoreTask } from './amp-lab-score.mjs';
import { checkWaitTasks } from './amp-lab-wait.mjs';
import { finishSchedule, intervalTasksMatch, summarizeSchedule, scheduleCapabilities } from './amp-lab-schedule.mjs';

const key = row => row.Id.toLowerCase();
const state = value => value === 0 || value === 1;
const spec = (description, minute, month) => ({
  description, months: [month], days: [3], hours: [4], minutes: [minute], daysOfMonth: [12],
});

export const intervalMethods = ['GetUserList', 'GetScheduleData', 'GetTimeIntervalTrigger',
  'AddIntervalTrigger', 'EditIntervalTrigger', 'SetTriggerEnabled', 'DeleteTrigger'].map(op => 'Core/' + op);

export async function checkInterval({ item, local, result, stopped, note, exercise, pause, source, updates, ready }) {
  const score = exercise === 'scorepulse', empty = exercise === 'emptystamp';
  // With either convention for month numbering a scheduled firing is
  // several months away. Only an explicit manual request can set LastRun.
  const month = empty ? (new Date().getUTCMonth() + 5) % 11 + 1 : 2;
  const tasks = ['taskplace', 'runwait', 'runstamp'].includes(exercise);
  if (score && !(source?.gameProof?.playback && result.entryHeld && result.uploadVerified &&
      result.restoredWorldActive && result.gameReady && typeof ready === 'function' && typeof updates === 'function')) {
    invalid('unverified-restored-copy');
  }
  const proof = result.intervalTrial = {};
  const idle = async () => {
    if (score) await ready();
    else await stopped();
    if ((await local('Core/GetTasks')).length || Object.keys(await local('Core/GetUserList')).length) invalid('game-not-idle');
  };
  const read = async () => {
    const data = await local('Core/GetScheduleData');
    const snapshot = summarizeSchedule(data, {});
    if (!Array.isArray(data.PopulatedTriggers) || snapshot.rows.some(row =>
      !Array.isArray(row.Tasks) || typeof row.Id !== 'string' || row.id !== undefined ||
      row.TriggerId !== undefined || row.tasks !== undefined)) invalid('ambiguous-schedule-inventory');
    if (score && !scheduleCapabilities(data).scoreRead) invalid('scheduled-score-unavailable');
    if (tasks && !scheduleCapabilities(data).wait) invalid('wait-method-unavailable');
    return snapshot;
  };
  await idle();
  const { rows: baseline } = await read();
  const original = new Set(baseline.map(key));
  if (baseline.some(row => /MMLabInterval-/i.test(row.Description))) invalid('pending-lab-interval');
  proof.before = baseline.length;
  const label = 'MMLabInterval-' + randomUUID().replaceAll('-', '');
  const first = label + '-A', second = label + '-B';
  let owned;
  const unchanged = async () => {
    if (!isDeepStrictEqual((await read()).rows, baseline)) invalid('schedule-inventory-changed');
  };
  // The marker and the set difference must agree. A response or a caller
  // supplied ID alone is never authorization to mutate an existing trigger.
  const inspect = async (expected, view) => {
    const { rows, ids } = await read();
    const added = rows.filter(row => !original.has(key(row)));
    if (!isDeepStrictEqual(rows.filter(row => original.has(key(row))), baseline) || added.length !== 1) {
      invalid('interval-inventory-changed');
    }
    const row = added[0], Id = row.Id;
    if (!ids.includes(Id) || (view !== 'disabled' && row.Tasks.length) || (owned && Id !== owned)) invalid('interval-not-owned');
    const detail = await local('Core/GetTimeIntervalTrigger', { Id });
    const title = detail?.Description;
    proof.inventoryMarker = typeof row.Description === 'string' && row.Description.includes(label);
    proof.detailMarker = typeof title === 'string' && title.includes(label);
    proof.nameMarker = typeof detail?.Name === 'string' && detail.Name.includes(label);
    if (detail?.Id !== Id || !intervalTasksMatch(row.Tasks, detail.Tasks) ||
        (!proof.inventoryMarker && !proof.detailMarker && !proof.nameMarker)) {
      invalid('unconfirmed-interval-identity');
    }
    if (expected && ![row.Description, title, detail.Name].some(field =>
      typeof field === 'string' && field.includes(expected))) invalid('interval-name-unconfirmed');
    owned = Id;
    if (expected && (!state(row.EnabledState) || detail.EnabledState !== row.EnabledState)) invalid('unrecognized-interval-state');
    if (view) {
      if (view === 'disabled' && row.EnabledState !== 0) invalid('task-trigger-not-disabled');
      return { tasks: row.Tasks, lastRun: row.LastRun, enabled: row.EnabledState };
    }
    return row.EnabledState;
  };
  await idle();
  await unchanged();
  note('interval-add-requested', item, label);
  try {
    await local('Core/AddIntervalTrigger', spec(first, 17, month), async () => {
      await inspect(first);
      proof.created = true;
    });
    note('interval-created', item);
    if (tasks || score) {
      await idle();
      await inspect(first);
      note('interval-disable-requested', item);
      await local('Core/SetTriggerEnabled', { Id: owned, Enabled: false }, async () => {
        if (await inspect(first) !== 0) invalid('task-trigger-not-disabled');
        proof.disabled = true;
      });
      note('interval-disabled', item);
      const context = { item, local, note, idle, result, baseline, pause, TriggerID: owned };
      const read = () => inspect(first, 'disabled');
      if (score) await checkScoreTask({ ...context, source, updates, read: async () => (await read()).tasks });
      else await checkWaitTasks({ ...context, exercise, label, read });
    } else await editEmpty();
  } finally {
    await finishSchedule(note, restore);
  }
  if (!proof.deleted) invalid('interval-delete-unconfirmed');

  async function editEmpty() {
    await idle();
    await inspect(first);
    note('interval-edit-requested', item);
    await local('Core/EditIntervalTrigger', { Id: owned, ...spec(second, 23, month) }, async () => {
      await inspect(second);
      proof.edited = true;
    });
    note('interval-edited', item);
    const states = proof.states = [];
    const toggle = async (Enabled, record = note) => {
      await idle();
      const before = await inspect(second);
      if (states.length && before !== states.at(-1)) invalid('interval-state-changed');
      record(Enabled ? 'interval-enable-requested' : 'interval-disable-requested', item);
      await local('Core/SetTriggerEnabled', { Id: owned, Enabled }, async () => {
        const latest = await inspect(second);
        if (latest !== Number(Enabled)) invalid('interval-state-unconfirmed');
        states.push(latest);
      });
      record(Enabled ? 'interval-enabled' : 'interval-disabled', item);
    };
    await toggle(false);
    await toggle(true);
    if (empty) {
      const sample = async () => {
        await idle();
        // inspect refuses attached tasks in either view before returning.
        return inspect(second, 'empty');
      };
      try {
        await verifyRunStamp({ item, local, result, note, TriggerID: owned, pause, sample, empty });
      } finally {
        await finishSchedule(note, record => toggle(false, record));
      }
    } else await toggle(false);
    proof.toggled = true;
  }

  async function restore(record) {
    // Also reconcile a lost creation response. Never resend a mutation.
    await idle();
    const { rows } = await read();
    if (!isDeepStrictEqual(rows, baseline)) {
      await inspect();
      record('interval-delete-requested', item);
      await local('Core/DeleteTrigger', { TriggerID: owned }, unchanged);
      proof.deleted = true;
      record('interval-deleted', item);
    }
    await idle();
    await unchanged();
    proof.restored = true;
    record('interval-restored', item);
  }
}
