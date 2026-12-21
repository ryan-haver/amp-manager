// Reuse the verified stage and playback receipts as independent references
// for the upload, directory swaps, reads of the held save and final return.
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { scoreChanges, scoreSequence, scoreTaskEvents, verifyScoreIntervals } from './amp-schedule-evidence.mjs';

export const exitOperation = 'Core/Kill', sleepOperation = 'Core/Sleep';
export const exitEvents = ['world-layout-verified', 'world-stage-requested', 'world-stage-verified',
  'world-entry-verified', 'world-layout-verified', 'world-pair-verified', 'holding-entry-world',
  'entry-world-held', 'restored-world-active', 'game-start-requested', 'game-ready', 'saved-marker-verified',
  'forced-exit-requested', 'forced-exit-verified', 'saved-world-verified', 'restored-score-verified',
  'retaining-played-world', 'returning-entry-world', 'entry-world-restored'];

export const sleepEvents = [...exitEvents.slice(0, 9), 'endpoint-verified', 'sleep-setting-requested',
  'sleep-setting-verified', ...exitEvents.slice(9, 12),
  'manual-sleep-requested', 'manual-sleep-verified', 'game-stop-requested', 'game-stopped', 'sleep-port-released',
  exitEvents[14], 'sleep-setting-restore-requested', 'sleep-setting-restored', ...exitEvents.slice(15)];

export const scoreEvents = [...exitEvents.slice(0, 11), ...scoreTaskEvents, 'saved-marker-verified',
  'game-stop-requested', 'game-stopped', ...exitEvents.slice(14)];

const ports = 'Core/GetPortSummaries', stop = 'Core/Stop', configs = 'Core/GetConfigs', set = 'Core/SetConfig';
const status = 'Core/GetStatus', tasks = 'Core/GetTasks', users = 'Core/GetUserList';
const updates = 'Core/GetUpdates', start = 'Core/Start', command = 'Core/SendConsoleMessage';
const list = 'FileManagerPlugin/GetDirectoryListing', read = 'FileManagerPlugin/ReadFileChunk';
const rename = 'FileManagerPlugin/RenameDirectory';
const ops = rows => rows.map(c => c.operation);
const check = value => { if (!value) throw new Error('Expected an isolated exit with both original saves restored.'); };

// Earlier recoveries hashed files while descending each directory. The
// current sync transport lists the complete tree, then reads the same
// chunks. Project only those known inventory windows onto today's order.
// Keep every write, guard and swap in place, including chunk boundaries.
export function recoveryOrder(staging, playback, plan) {
  const stage = [...staging], play = [...playback];
  const width = plan.directories + 1;
  check(Number.isSafeInteger(width) && width >= 1 && width <= 161);
  const dirs = Array(width).fill(list);
  const create = stage.indexOf('FileManagerPlugin/CreateDirectory');
  const end = create - 4; // Pre-create status, tasks, players and root listing.
  const begin = stage.lastIndexOf(status, end - 1) + 1;
  check(begin > 0 && end > begin && isDeepStrictEqual(stage.slice(end, create), [status, tasks, users, list]));
  const chunks = stage.slice(begin, end).filter(op => op === read).length;
  check(chunks > 0);
  const inventory = [...dirs, ...Array(chunks).fill(read)];
  function project(sequence, offset) {
    const old = sequence.slice(offset, offset + inventory.length);
    check(old[0] === list && old.filter(op => op === list).length === width &&
      old.filter(op => op === read).length === chunks);
    sequence.splice(offset, inventory.length, ...inventory);
    return offset + inventory.length;
  }
  function expectDirs(sequence, offset) {
    check(isDeepStrictEqual(sequence.slice(offset, offset + width), dirs));
    return offset + width;
  }

  // Stage entry, upload read-back, staging copy and unchanged original.
  check(expectDirs(stage, project(stage, expectDirs(stage, begin))) === end);
  let i = stage.lastIndexOf('FileManagerPlugin/WriteFileChunk') + 1;
  check(i > create);
  i = expectDirs(stage, project(stage, i));
  i = expectDirs(stage, project(stage, i));
  i = expectDirs(stage, project(stage, i));
  check(i === stage.length - 8);

  // A full save inspection starts with an idle root listing and a layout
  // walk, then the inventory and a final verification of all directories.
  let verified = 0;
  for (let j = 0; j < play.length; j++) {
    if (play[j] !== status || play[j + 1] !== tasks || play[j + 2] !== users ||
        play[j + 3] !== list || play[j + 4] !== list) continue;
    j = expectDirs(play, project(play, expectDirs(play, j + 4))) - 1;
    verified++;
  }
  check(verified === 6);
  return { stage, play };
}

export function verifyRestoredExit(report, worlds, validate, exercise = 'forceexit') {
  check(['forceexit', 'sleepcycle', 'scorepulse'].includes(exercise));
  const scheduled = exercise === 'scorepulse';
  const manual = exercise === 'sleepcycle';
  const { stage, play } = recoveryOrder(ops(validate(worlds.stageworld)), ops(validate(worlds.playback)),
    worlds.worldplan.recheck.worldPlan);
  const rows = validate(report), actual = ops(rows);
  const row = report.recheck, proof = scheduled ? row.scheduledScore : manual ? row.manualSleep : row.forcedExit;
  const gameProof = { ...worlds.playback.recheck.gameProof,
    playback: createHash('sha256').update(JSON.stringify(worlds.playback)).digest('hex') };
  check(row.exercise === exercise && row.gameVersion === worlds.playback.recheck.gameVersion &&
    isDeepStrictEqual(row.gameProof, gameProof) && row.startStates?.at(-1) === 'Ready' &&
    Number.isSafeInteger(row.worldBytes) && row.worldBytes > 0 && proof?.owned === true && proof.confirmed === true &&
    Number.isSafeInteger(proof.polls) &&
    ['entryVerified', 'entryHeld', 'extractedSave', 'uploadVerified', 'restoredWorldActive', 'scoreReloaded',
      'existingWorld', 'gameReady', 'gameStopped', 'packageVerified', 'worldVerified', 'restoredScoreVerified',
      'playedCopyHeld', 'originalWorldIntact', 'originalsIntact', 'eulaFile', 'allowlistEnabled',
      'allowlistEnforced', 'onlineMode'].every(field => row[field] === true));

  if (manual) {
    check(isDeepStrictEqual(row.sleepMode, { initialOff: true, enabled: true, restored: true }) &&
      row.forcedExit === undefined && row.endpointVerified === true && row.gameVersion && proof.sleepingReads === 2 &&
      proof.polls >= 2 && proof.polls <= 90 && proof.closed === true && Number.isSafeInteger(proof.closedReads) &&
      proof.closedReads >= 1 && proof.closedReads <= 15 &&
      isDeepStrictEqual(row.portChecks, [false, ...Array(proof.closedReads).fill(true), false]));
    for (const call of rows.filter(c => c.operation === ports)) {
      const next = report.checks[report.checks.indexOf(call) + 1];
      check(next?.scope === 'controller' && next.operation === 'ADSModule/GetInstances');
    }
  } else if (scheduled) check(row.manualSleep === undefined && row.forcedExit === undefined && !actual.includes(command));
  else check(row.manualSleep === undefined && proof.stoppedReads === 3 && proof.polls >= 3 && proof.polls <= 60);

  const tail = play.indexOf(list, play.indexOf(stop) + 1);
  check(tail > 0 && play.indexOf(start) > 8 && play.slice(tail).filter(op => op === rename).length === 2);
  const prefix = [...stage.slice(0, -8), ...play.slice(8, play.indexOf(start) + 1)];
  if (manual) {
    check(isDeepStrictEqual(prefix.slice(-6), [list, list, read, users, status, start]));
    prefix.splice(-6, 0, ports);
    prefix.splice(-1, 0, status, tasks, users, configs, set, configs, configs, status, tasks, users);
  }
  if (scheduled) prefix.splice(8, 0, 'Core/GetScheduleData');
  check(isDeepStrictEqual(actual.slice(0, prefix.length), prefix));
  const guarded = new Set([start, command, rename, ...(scheduled ? [...scoreChanges, stop] : manual ? [sleepOperation, stop, set] : [exitOperation])]);
  const firstDirectory = actual.indexOf('FileManagerPlugin/CreateDirectory');
  for (const [i, entry] of rows.entries()) {
    if (i === firstDirectory || guarded.has(entry.operation)) check(entry.acknowledged === true && entry.confirmed === true);
    else check(entry.acknowledged === undefined && entry.confirmed === undefined);
  }

  let i = prefix.length;
  const take = (...names) => { for (const name of names) check(actual[i++] === name); };
  let attempts = 0;
  while (actual[i] === status) {
    check(++attempts <= 300);
    take(status, updates);
  }
  check(attempts > 0 && Array.isArray(row.startStates) && row.startStates.length <= attempts);
  take(users, list, read, read);
  for (let extra = 0; extra < 2 && actual[i] === read; extra++) take(read);
  if (scheduled) {
    const expected = scoreSequence(row);
    for (let n = i; n < i + expected.length; n++) {
      if (actual[n] !== 'Core/GetModuleInfo') continue;
      const previous = report.checks[report.checks.indexOf(rows[n]) - 1];
      check(previous?.scope === 'controller' && previous.operation === 'ADSModule/GetInstances');
    }
    take(...expected);
  } else {
    take(users, status, updates, command);
    let polls = 0;
    do {
      check(++polls <= 40);
      take(updates);
      if (polls > 1 && (polls - 1) % 5 === 0 && actual[i] === status) {
        take(status);
        check(actual[i] === updates);
      }
    } while (actual[i] === updates);
    const identity = rows[i];
    const beforeIdentity = report.checks[report.checks.indexOf(identity) - 1];
    check(beforeIdentity?.scope === 'controller' && beforeIdentity.operation === 'ADSModule/GetInstances');
    take('Core/GetModuleInfo');
    if (manual) take(ports);
    take(status, tasks, users, manual ? sleepOperation : exitOperation);
    const stable = manual ? 2 : 3;
    for (let n = 0; n < proof.polls - stable; n++) take(status);
    for (let n = 0; n < stable; n++) take(status, tasks, users);
  }
  const suffix = play.slice(tail);
  if (manual) {
    check(isDeepStrictEqual(suffix.slice(0, 3), [list, list, read]));
    suffix.splice(3, 0, status, tasks, users, configs, set, configs, configs, configs);
  }
  if (manual || scheduled) {
    take(status, users, stop);
    const closedReads = manual ? proof.closedReads : 0;
    const stopped = actual.length - suffix.length - closedReads * 2;
    let checks = 0;
    while (i < stopped) {
      check(++checks <= 120);
      take(status);
      if (actual[i] === tasks) take(tasks);
    }
    check(checks > 0 && i === stopped && actual[i - 1] === tasks);
    for (let n = 0; n < closedReads; n++) take(status, ports);
  } else take(status); // Normal cleanup found the game already stopped.
  check(isDeepStrictEqual(actual.slice(i), suffix));
}

export function verifyRestoredExits(reports, worlds, validateRestart, exercise) {
  check(Array.isArray(reports) && isDeepStrictEqual(reports.map(r => r?.recheck?.slot), ['A', 'B']));
  if (exercise === 'scorepulse') verifyScoreIntervals(reports);
  for (const report of reports) verifyRestoredExit(report, worlds[report.recheck.slot], validateRestart, exercise);
}
