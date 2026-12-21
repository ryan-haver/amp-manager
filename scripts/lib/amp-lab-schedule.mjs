// A schedule may include command arguments and event payloads. Only retain
// counts for known response fields. Never infer an empty list from an unknown
// response or use an inventory check to create, enable or execute a trigger.
import { isDeepStrictEqual } from 'node:util';
import { normalizeAmpSchedules } from '@amp-manager/amp-client';
import { invalid } from './amp-evidence.mjs';

// A failed journal write must fail the exercise, but must not strand a
// verified lab task or trigger. All normal ownership checks still apply.
export async function finishSchedule(note, reconcile) {
  let failed = false;
  await reconcile((...args) => {
    try { note(...args); } catch { failed = true; }
  });
  if (failed) invalid('schedule-journal-failed');
}

const configuredFields = ['PopulatedTriggers', 'Triggers', 'triggers'];
const fields = [...configuredFields, 'TimeIntervalTriggers', 'IntervalTriggers', 'EventTriggers',
  'ScheduledTriggers', 'AvailableTriggers', 'TriggerTypes', 'AvailableTasks', 'Tasks', 'TaskMethods',
  'AvailableEvents', 'Events', 'TaskDefinitions', 'TriggerDefinitions', 'Actions', 'Schedules'];

const record = row => Boolean(row && typeof row === 'object' && !Array.isArray(row));

export function scheduleCounts(schedule) {
  const counts = {};
  if (!record(schedule)) return counts;
  for (const key of fields) {
    if (!Object.hasOwn(schedule, key)) continue;
    const value = schedule[key];
    if (Array.isArray(value)) counts[key] = value.length;
    else if (record(value)) counts[key] = Object.keys(value).length;
  }
  return counts;
}

// Different AMP versions nest trigger properties differently. Keep only
// allowlisted field names and value kinds, never descriptions, IDs or tasks.
const triggerKeys = ['Trigger', 'TriggerInfo', 'TriggerData', 'TriggerType', 'Type', 'Name', 'Id', 'ID',
  'TriggerId', 'TriggerID', 'Description', 'Enabled', 'IsEnabled', 'Disabled', 'Active', 'IsActive',
  'Tasks', 'AttachedTasks', 'TaskList', 'TaskEntries', 'ScheduledTasks', 'Actions', 'TaskMethods',
  'TriggerTasks', 'AssociatedTasks', 'Key', 'Value', 'Interval', 'CronExpression', 'Schedule', 'EventName',
  'tasks', 'id', 'enabled', 'description', 'type', 'trigger', 'IsDisabled', 'TriggerEnabled',
  'Months', 'Days', 'DaysOfWeek', 'Hours', 'Minutes', 'DaysOfMonth', 'TimeInterval', 'IntervalData',
  'months', 'days', 'hours', 'minutes', 'daysOfMonth', 'Cron', 'ScheduleData', 'FriendlyName',
  'TaskMethodName', 'ParameterMapping', 'Order', 'EnabledState', 'LastRun'];
function structure(row, nested = false) {
  const result = {};
  if (!record(row)) return result;
  for (const name of triggerKeys) {
    if (!Object.hasOwn(row, name)) continue;
    const value = row[name];
    result[name] = value === null ? 'null' : Array.isArray(value) ? 'array' :
      !nested && record(value) && ['Trigger', 'TriggerInfo', 'TriggerData', 'trigger', 'Value', 'Key'].includes(name) ?
        structure(value, true) : typeof value;
  }
  return result;
}

// Keep the actual definitions in memory only while comparing two reads.
// A schema we cannot normalize is still comparable without projecting any
// task contents into the private receipt.
export function compareScheduleSource(schedule, outcome) {
  const triggers = configuredFields.map(key => schedule?.[key]).find(value => value != null);
  if (!Array.isArray(triggers) || !triggers.every(record)) invalid('unrecognized-schedule-inventory');
  outcome.counts = scheduleCounts(schedule);
  if (triggers.length) outcome.fields = structure(triggers[0]);
  return triggers;
}

const guid = /^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i;
const interval = value => typeof value === 'string' && /(?:^|\.)(?:TimeIntervalTrigger|SimpleTimeInterval|TimeInterval|IntervalTrigger|Interval)$/i.test(value);

export function summarizeSchedule(schedule, summary) {
  const rows = compareScheduleSource(schedule, summary);
  if (rows.some(row => !Array.isArray(row.Tasks ?? row.tasks))) invalid('incomplete-schedule-inventory');
  let triggers;
  try { triggers = normalizeAmpSchedules(schedule); }
  catch { invalid('incomplete-schedule-inventory'); }
  const ids = [];
  let active = 0, unknown = 0, attached = 0;
  for (const [index, trigger] of triggers.entries()) {
    if (trigger.enabled === true) active++;
    if (trigger.enabled === null) unknown++;
    attached += trigger.tasks.length;
    const row = rows[index];
    const kinds = [row.TriggerType, row.Type, row.type];
    if (!kinds.some(interval) || kinds.some(kind => typeof kind === 'string' && /event/i.test(kind))) continue;
    if (!guid.test(trigger.id)) invalid('unverified-schedule-id');
    ids.push(trigger.id);
  }
  Object.assign(summary, { configured: triggers.length, active, unknown, attached, intervals: ids.length, inspected: 0 });
  return { rows, ids };
}

// Recognize only these built-in methods with their verified input names.
// Project booleans and counts only. Never retain descriptions or arguments.
export const waitMethod = 'Event.CommonCorePlugin.Wait';
export const scoreMethod = 'Event.MinecraftModule.SendConsole';

// Accept exactly one named input on the declared built-in method. Text
// found in a description or another method is not a parameter definition.
function hasInput(entry, name) {
  const sets = Object.values(entry).filter(value => Array.isArray(value) && value.some(row => record(row) && typeof row.Name === 'string'));
  if (sets.length) return sets.length === 1 && sets[0].length === 1 && sets[0][0].Name === name;
  return record(entry.Inputs) && isDeepStrictEqual(Object.keys(entry.Inputs), [name]);
}

export function scheduleCapabilities(schedule) {
  const methods = schedule.AvailableMethods;
  const entries = Array.isArray(methods) ? methods : record(methods) ? Object.values(methods) : [];
  const candidates = entries.filter(row => row?.Id === waitMethod);
  const consoleActions = entries.filter(row => row?.Id === scoreMethod);
  return { methods: entries.length, wait: candidates.length === 1 &&
    candidates[0].Name === 'Wait' && hasInput(candidates[0], 'Seconds'),
    scoreRead: consoleActions.length === 1 && hasInput(consoleActions[0], 'Input') };
}

// The game remains stopped while selecting a benign game event. Never
// accept an event ID from the caller or reuse a configured trigger.
export function playerEvents(schedule) {
  if (!Array.isArray(schedule.AvailableTriggers)) return [];
  return schedule.AvailableTriggers.filter(row => {
    if (!record(row) || !guid.test(row.Id) || !Array.isArray(row.Tasks) || row.Tasks.length ||
        row.id !== undefined || row.TriggerId !== undefined || row.tasks !== undefined) return false;
    if (![row.TriggerType, row.Type].some(field => typeof field === 'string' && /event/i.test(field))) return false;
    const text = [row.TriggerType, row.Type, row.Description].join(' ');
    return /player/i.test(text) && /join|connect|log(?:s? ?in|on)/i.test(text) &&
      !/disconnect|reconnect|amp\b|sftp|panel|manager/i.test(text);
  });
}

// AMP returns an array in the schedule and a keyed object on the interval.
// Compare every field by task identity. Equal counts alone cannot authorize
// execution, edits or cleanup.
export function intervalTasksMatch(tasks, detail) {
  if (!Array.isArray(tasks) || !(Array.isArray(detail) || record(detail))) return false;
  const jobs = Object.values(detail);
  if (jobs.length !== tasks.length) return false;
  const index = new Map();
  for (const job of jobs) {
    if (typeof job?.Id !== 'string' || !guid.test(job.Id) || index.has(job.Id.toLowerCase())) return false;
    index.set(job.Id.toLowerCase(), job);
  }
  for (const task of tasks) {
    if (typeof task?.Id !== 'string') return false;
    const id = task.Id.toLowerCase();
    if (!isDeepStrictEqual(task, index.get(id))) return false;
    index.delete(id);
  }
  return true;
}

export async function inspectSchedule({ item, stopped, local, result, note }) {
  await stopped();
  if ((await local('Core/GetTasks')).length) invalid('lab-tasks-need-review');
  if (Object.keys(await local('Core/GetUserList')).length) invalid('unexpected-game-users');
  const summary = result.schedulePlan = {};
  const schedule = await local('Core/GetScheduleData');
  const { rows, ids } = summarizeSchedule(schedule, summary);
  // Only the types of documented properties are safe to carry out of AMP.
  const candidates = playerEvents(schedule);
  summary.capabilities = { ...scheduleCapabilities(schedule), events: candidates.length,
    disabled: candidates.filter(e => e.EnabledState === 0).length, enabled: candidates.filter(e => e.EnabledState === 1).length,
    other: candidates.filter(e => ![0, 1].includes(e.EnabledState)).length };
  summary.taskFields = structure(rows[0]?.Tasks?.[0]);
  // Only resolve a single unambiguous interval advertised by this manager.
  // Do not accept IDs supplied in CLI options or generate a sample trigger.
  if (ids.length === 1) {
    const Id = ids[0];
    await local('Core/GetTimeIntervalTrigger', { Id }, async detail => {
      summary.detailFields = structure(detail);
      const interval = rows.find(row => row.Id === Id);
      summary.tasksMatched = intervalTasksMatch(interval?.Tasks, detail?.Tasks);
      const matches = [detail?.Id, detail?.TriggerId, detail?.id].filter(value => value != null);
      if (!matches.length || !matches.every(value => typeof value === 'string' && value.toLowerCase() === Id.toLowerCase())) {
        invalid('schedule-detail-unconfirmed');
      }
      const current = compareScheduleSource(await local('Core/GetScheduleData'), {});
      if (!isDeepStrictEqual(rows, current)) invalid('schedule-inventory-changed');
      summary.inspected = 1;
    });
  }
  result.scheduleReviewed = true;
  note('schedule-reviewed', item);
}
