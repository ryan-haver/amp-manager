// Observe only a new disabled interval or an empty one. Its time must change
// from null to a current value after one immediate request. Retain no date,
// task name or scheduler output in the report.
import { setTimeout as delay } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import { invalid } from './amp-evidence.mjs';

function timestamp(value) {
  if (Number.isSafeInteger(value)) return value;
  if (typeof value !== 'string') return NaN;
  const dotnet = /^\/Date\((\d{13})\)\/$/.exec(value);
  if (dotnet) return Number(dotnet[1]);
  if (!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,7})?(?:Z|[+-]\d\d:\d\d)$/.test(value)) return NaN;
  return Date.parse(value);
}

export async function verifyRunStamp({ local, note, item, TriggerID, sample, result, pause = delay, empty = false }) {
  const proof = result.runStamp = { polls: 0 };
  const first = await sample(), before = await sample();
  const [job] = before.tasks;
  proof.enabled = empty ? first.enabled === 1 && before.enabled === 1 : job?.EnabledState === 1;
  if (empty) proof.noTasks = first.tasks.length === 0 && before.tasks.length === 0;
  proof.emptyBefore = first.lastRun === null && before.lastRun === null;
  if (!proof.enabled || !proof.emptyBefore || !isDeepStrictEqual(first.tasks, before.tasks) ||
      (empty ? !proof.noTasks : before.tasks.length !== 1 || job.ParameterMapping.Seconds !== '1')) {
    invalid('unverified-initial-run-stamp');
  }
  const observe = async () => {
    const current = await sample();
    if ((empty && current.enabled !== 1) || !isDeepStrictEqual(current.tasks, before.tasks)) invalid('run-stamp-task-changed');
    return current.lastRun;
  };
  note('run-stamp-requested', item);
  const start = Date.now(), clock = performance.now();
  let waited = false;
  try {
    await local('Core/RunEventTriggerImmediately', { triggerId: TriggerID }, async reply => {
      proof.accepted = reply?.Status === true;
      if (!proof.accepted) invalid('run-stamp-refused');
      await pause(1500);
      waited = true;
      for (let i = 0; i < 5; i++) {
        proof.polls++;
        const value = await observe();
        if (value !== null) {
          proof.kind = typeof value;
          const time = timestamp(value);
          const end = Date.now();
          if (!(time >= start - 5000 && time <= end + 5000 && end >= start && end - start <= 60000)) {
            invalid('invalid-run-stamp');
          }
          proof.fresh = true;
          await pause(500);
          if (await observe() !== value) invalid('run-stamp-changed');
          proof.stable = true;
          proof.verified = true;
          return;
        }
        if (i < 4) await pause(500);
      }
      invalid('missing-run-stamp');
    });
    if (!proof.verified) invalid('unconfirmed-run-stamp');
    note('run-stamp-verified', item);
  } finally {
    // A lost response must not prompt a retry or immediate deletion while
    // the single one-second wait might still be running.
    if (!waited) await pause(Math.max(0, 1500 - (performance.now() - clock)));
  }
}
