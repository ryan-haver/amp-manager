// An optional manual trigger proof. The job can only read the existing
// scoreboard marker on the uploaded, restored copy. It never accepts a
// console command, method name or manager ID from an operator.
import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import { invalid } from './amp-evidence.mjs';
import { finishSchedule, scoreMethod } from './amp-lab-schedule.mjs';

export const runTrigger = 'Core/RunEventTriggerImmediately';
export const scoreMethods = ['Core/AddTask', 'Core/DeleteTask', runTrigger];

export function scoreMarker({ item, source }) {
  const hex = createHash('sha256').update(item.id + source.sourceSHA256).digest('hex');
  return { objective: 'mm' + hex.slice(0, 10), score: String(100000 + parseInt(hex.slice(10, 15), 16)) };
}

export async function checkScoreTask({ item, source, result, idle, read, local, note, TriggerID, baseline, updates, pause = delay }) {
  const proof = result.scheduledScore = { polls: 0 };
  const { objective, score } = scoreMarker({ item, source });
  const input = { Input: 'scoreboard players get AmpProbe ' + objective };
  const old = new Set(baseline.flatMap(row => row.Tasks.map(job => String(job?.Id).toLowerCase())));
  let job;
  const inspect = async () => {
    const tasks = await read();
    if (!tasks.length) return;
    const [row] = tasks;
    if (tasks.length !== 1 || old.has(row.Id.toLowerCase()) || row.TaskMethodName !== scoreMethod ||
        !isDeepStrictEqual(row.ParameterMapping, input) || (job && !isDeepStrictEqual(row, job))) {
      invalid('unrecognized-score-task');
    }
    return row;
  };
  const stable = async () => {
    await idle();
    if (!isDeepStrictEqual(await inspect(), job)) invalid('score-task-changed');
  };
  // Match a complete vanilla reply. Substrings in chat, another player's
  // name, an echoed command or a different objective are not receipts.
  const replyPattern = /^(?:\[\d{2}:\d{2}:\d{2}\] )?(?:\[Server thread\/INFO\]: )?AmpProbe has (\d+) \[(mm[a-f0-9]{10})\]$/;
  const responses = lines => lines.map(line => replyPattern.exec(line.trim()))
    .filter(match => match?.[2] === objective);
  await stable();
  note('score-task-requested', item);
  try {
    await local('Core/AddTask', { TriggerID, MethodID: scoreMethod, ParameterMapping: input }, async () => {
      job = await inspect();
      if (!job || job.EnabledState !== 1) invalid('score-task-unconfirmed');
      proof.owned = true;
    });
    if (!proof.owned) invalid('score-task-unconfirmed');
    note('score-task-added', item);
    await stable();
    // Require a clean update boundary before issuing the only manual run.
    // No direct console command is sent in this exercise.
    await updates();
    await stable();
    if (responses(await updates()).length) invalid('stale-score-response');
    proof.drained = true;
    note('score-run-requested', item);
    await local(runTrigger, { triggerId: TriggerID }, async reply => {
      if (reply?.Status !== true) invalid('score-run-not-accepted');
      for (let i = 0; i < 20; i++) {
        proof.polls++;
        const lines = responses(await updates());
        if (lines.length) {
          if (lines.length !== 1 || lines[0][1] !== score) invalid('unexpected-scheduled-score');
          proof.matched = true;
          break;
        }
        if (i < 19) await pause(500);
      }
      if (!proof.matched) invalid('scheduled-score-missing');
      await stable();
      proof.confirmed = true;
    });
    note('score-run-verified', item);
  } finally {
    await finishSchedule(note, async record => {
      // A lost add reply can still leave our exact mapping on our new
      // interval. Check identity and absence of other work before cleanup.
      await idle();
      const current = await inspect();
      if (!current) {
        if (job) invalid('score-task-changed');
        return;
      }
      record('score-task-delete-requested', item);
      await local('Core/DeleteTask', { TriggerID, TaskID: current.Id }, async () => {
        if ((await read()).length) invalid('score-delete-unconfirmed');
        proof.deleted = true;
      });
      record('score-task-deleted', item);
    });
  }
  if (!proof.confirmed || !proof.deleted) invalid('unconfirmed-score-trial');
}
