// Test waits on new, disabled intervals. Only the two explicit manual
// exercises request a run. They cannot select an existing job.
import { setTimeout as delay } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import { invalid } from './amp-evidence.mjs';
import { verifyRunStamp } from './amp-lab-run.mjs';
import { finishSchedule, waitMethod } from './amp-lab-schedule.mjs';

const guid = /^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i;
export const taskMethods = ['Core/AddTask', 'Core/EditTask', 'Core/ChangeTaskOrder', 'Core/DeleteTask'];

export async function checkWaitTasks({ item, local, note, idle, result, baseline, TriggerID, read, label, exercise, pause = delay }) {
  const proof = result.taskTrial = { added: 0, deleted: 0 };
  const old = new Set(baseline.flatMap(row => row.Tasks.map(task => String(task?.Id).toLowerCase())));
  const owned = new Map(), attempted = new Set();
  let pending, editing, observed;
  // The inventory and detail must still identify the same disabled interval.
  // A lost response can add at most one job with our exact pending mapping.
  const inspect = async () => {
    const { tasks: rows, lastRun } = await read();
    observed = lastRun;
    const ids = new Set();
    let next;
    for (const task of rows) {
      const id = task?.Id;
      const mapping = task?.ParameterMapping;
      const seconds = mapping?.Seconds;
      const validId = typeof id === 'string' && guid.test(id) && !old.has(id.toLowerCase()) && !ids.has(id.toLowerCase());
      const wait = task?.TaskMethodName === waitMethod;
      const matches = ['1', '2', '3'].includes(seconds) && isDeepStrictEqual(mapping, { Seconds: seconds });
      if (!validId || !wait || !matches) {
        proof.unexpected = { validId, wait, matches };
        invalid('unrecognized-wait-task');
      }
      ids.add(id.toLowerCase());
      if (!owned.has(id)) {
        if (next || pending !== seconds) invalid('unexpected-wait-task');
        next = id;
      } else if (owned.get(id) !== seconds && !(editing === id && seconds === '3')) invalid('wait-task-changed');
    }
    if (next) owned.set(next, pending);
    for (const id of owned.keys()) {
      if (rows.some(row => row.Id === id)) continue;
      if (!attempted.has(id)) invalid('missing-wait-task');
      owned.delete(id);
    }
    return rows;
  };
  const stable = async () => {
    await idle();
    return inspect();
  };
  const add = async Seconds => {
    await stable();
    note('task-add-requested', item);
    pending = Seconds;
    await local('Core/AddTask', { TriggerID, MethodID: waitMethod, ParameterMapping: { Seconds } }, async () => {
      await inspect();
      if (owned.size !== proof.added + 1) invalid('wait-add-unconfirmed');
      proof.added++;
    });
    pending = undefined;
    note('task-added', item);
  };
  const remove = async (TaskID, record) => {
    if (attempted.has(TaskID)) invalid('wait-delete-unconfirmed');
    record('task-delete-requested', item);
    attempted.add(TaskID);
    await local('Core/DeleteTask', { TriggerID, TaskID }, async () => {
      await inspect();
      if (owned.has(TaskID)) invalid('wait-delete-unconfirmed');
      proof.deleted++;
    });
    record('task-deleted', item);
  };
  const ordered = rows => {
    if (rows.length !== 2 || !rows.every(t => Number.isSafeInteger(t.Order) && t.Order >= 0) ||
        rows[0].Order === rows[1].Order) invalid('ambiguous-wait-order');
    return rows.toSorted((a, b) => a.Order - b.Order);
  };
  try {
    if (exercise === 'runstamp') {
      await add('1');
      const sample = async () => ({ tasks: await stable(), lastRun: observed });
      await verifyRunStamp({ local, note, item, TriggerID, sample, result, pause });
    } else if (exercise === 'runwait') {
      await add('3');
      await runWait({ local, note, item, TriggerID, label, stable, result, pause });
    } else await testOrder();
  } finally {
    // Reconcile before each deletion, including a lost add/edit response.
    await finishSchedule(note, async record => {
      for (let i = 0; i < 2; i++) {
        const rows = await stable();
        if (!rows.length) break;
        pending = undefined;
        await remove(rows[0].Id, record);
      }
      if ((await stable()).length) invalid('wait-delete-unconfirmed');
      proof.empty = true;
      record('task-empty', item);
    });
  }
  if (proof.deleted !== (exercise === 'taskplace' ? 2 : 1)) invalid('wait-delete-unconfirmed');

  async function testOrder() {
    await add('1');
    await add('2');
    const first = (await stable()).find(row => row.ParameterMapping.Seconds === '1');
    note('task-edit-requested', item);
    editing = first.Id;
    await local('Core/EditTask', { TriggerID, TaskID: first.Id, ParameterMapping: { Seconds: '3' } }, async () => {
      const changed = (await inspect()).find(task => task.Id === first.Id);
      if (changed.ParameterMapping.Seconds !== '3') invalid('wait-edit-unconfirmed');
      owned.set(first.Id, '3');
      proof.edited = true;
    });
    editing = undefined;
    note('task-edited', item);
    const [a, b] = ordered(await stable());
    // AMP uses sparse sort keys (0, 10) and may renumber after a move.
    // Put the first task strictly beyond the last, then check both identities.
    if (b.Order >= 2147483647) invalid('invalid-wait-position');
    proof.before = [a.Order, b.Order];
    const move = { TaskID: a.Id, NewOrder: b.Order + 1 };
    note('task-order-requested', item);
    await local('Core/ChangeTaskOrder', { TriggerID, ...move }, async () => {
      const rows = await inspect();
      proof.after = [a, b].map(job => rows.find(t => t.Id === job.Id).Order);
      const [left, right] = ordered(rows);
      if (left.Id !== b.Id || right.Id !== a.Id) invalid('wait-order-unconfirmed');
      proof.reordered = true;
      const again = ordered(await stable());
      if (again[0].Id !== b.Id || again[1].Id !== a.Id) invalid('wait-order-not-retained');
      proof.retainedOrder = true;
    });
    note('task-reordered', item);
  }
}

// Trigger exactly one new, disabled interval carrying only a three-second
// built-in wait. Never use a caller-supplied ID or run existing tasks.
async function runWait({ local, note, item, TriggerID, label, stable, result, pause }) {
  const data = result.immediateWait = { polls: 0, identified: 0, idle: false };
  const [job, other] = await stable();
  if (!job || other || job.ParameterMapping.Seconds !== '3') invalid('unexpected-manual-wait');
  const ours = row => [row?.Id, row?.TaskId, row?.TaskID, row?.TriggerId, row?.TriggerID].some(id =>
    id === job.Id || id === TriggerID) ||
    [row?.Name, row?.Title, row?.Message, row?.Description].some(value => typeof value === 'string' && value.includes(label));
  note('manual-wait-requested', item);
  const start = performance.now();
  try {
    await local('Core/RunEventTriggerImmediately', { triggerId: TriggerID }, async response => {
      data.milliseconds = Math.round(performance.now() - start);
      data.acknowledged = response?.Status === true;
      for (let i = 0; i < 7; i++) {
        const running = await local('Core/GetTasks');
        data.polls++;
        if (running.length === 1 && ours(running[0])) data.identified++;
        else if (running.length) invalid('unexpected-running-job');
        else if (data.identified) {
          data.idle = true;
          break;
        }
        if (i < 6) await pause(500);
      }
      if (!data.acknowledged || data.identified < 2 || !data.idle) invalid('manual-wait-unconfirmed');
      const after = await stable();
      if (!isDeepStrictEqual(after, [job])) invalid('manual-wait-changed');
      data.verified = true;
      note('manual-wait-verified', item);
    });
  } finally {
    // A lost or asynchronous response must not cause another execution.
    await pause(Math.max(0, 3500 - (performance.now() - start)));
  }
}
