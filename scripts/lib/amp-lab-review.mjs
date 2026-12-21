// The complete manager review is deliberately offline. Resolve only the
// known stages of one named batch. Neither previews nor unrelated files
// can fill gaps, and a partial continuation can never shadow a receipt.
import fs from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { assertSafeTarget, operationStateDir } from '@amp-manager/sync-engine';
import { matchesManagerCatalog, reviewControllerReports, reviewMinecraftPair } from './amp-contracts.mjs';
import { verifyAccessPair } from './amp-access-evidence.mjs';
import { exitEvents, scoreEvents, sleepEvents } from './amp-exit-evidence.mjs';
import { folderEvents, fileEvents, requireFileEvents } from './amp-file-evidence.mjs';
import { eventEvents, intervalEvents, immediateEvents, taskEvents, verifyIntervalMarker } from './amp-schedule-evidence.mjs';
import { settingsEvents } from './amp-resource-evidence.mjs';
import { transferEvents } from './amp-storage-evidence.mjs';
import { completedPair, priorCycle } from './amp-lab-recheck.mjs';
import { interruptedView } from './amp-lab-controls.mjs';
import { checkSavedArchive } from './amp-lab-save.mjs';
import { deploymentLink, deploymentNumber, deploymentSuffix, verifyDeploymentHistory } from './amp-lab-deploy.mjs';

const label = value => typeof value === 'string' && /^[a-z0-9]{4,10}$/i.test(value);
const transitions = ['start-requested', 'manager-started', 'persistence-verified', 'stop-requested', 'manager-stopped'];
const continuation = new Set(['configure', 'install', 'boot']);
const stages = {
  rechecks: ['recheck'],
  storage: ['archive', 'backup', 'inventory', 'chunks', 'inspect', 'restore', 'sticky', ...Object.keys(transferEvents)],
  games: ['gameplan', 'gameconfig', 'configure', 'install', 'boot', 'reload'],
  resources: ['resources', 'store'],
  worlds: ['worldplan', 'snapshot', 'stageworld', 'playback'],
  maintenance: ['diagnostics', 'versions', 'pause'],
};

function privateText(file) {
  const target = assertSafeTarget(file);
  const stat = fs.lstatSync(target, { throwIfNoEntry: false });
  if (!stat) return undefined;
  if (!stat.isFile() || stat.size < 1 || stat.size > 2 * 1024 * 1024) throw new Error();
  return fs.readFileSync(target, 'utf8');
}

// The accepted result of an interrupted view change is a verified recovery.
// It never upgrades the original controller acknowledgement to a success.
const controlActions = {
  cycle: 'ADSModule/RestartInstance',
  adsview: 'ADSModule/SetInstanceConfig',
  adspause: 'ADSModule/SetInstanceSuspended',
};
const controlEvents = {
  cycle: ['manager-restart-requested', 'manager-offline', 'manager-online', 'persistence-verified',
    'originals-verified', 'manager-restart-verified'],
  adsview: ['manager-change-requested', 'persistence-verified', 'manager-restore-requested',
    'manager-restore-verified', 'manager-control-verified', 'originals-verified'],
  adspause: ['manager-change-requested', 'manager-change-verified', 'manager-restore-requested',
    'manager-restore-verified', 'persistence-verified', 'manager-control-verified', 'originals-verified'],
};

function requireControl(condition) {
  if (!condition) throw new Error('Incomplete manager control evidence.');
}

function verifyManagerLabels(read, maintenance, controller, published, minecraft, live) {
  let count = 0;
  for (const slot of ['A', 'B']) {
    const { report, events } = read('adslabel-' + slot);
    const { recheck: proof } = maintenance.find(r => r.recheck.slot === slot && r.recheck.exercise === 'pause');
    const state = report.recheck;
    const review = reviewControllerReports([report], controller, published);
    requireControl(state.slot === slot && state.exercise === 'adslabel' &&
      state.sourceSHA256 === proof.sourceSHA256 && isDeepStrictEqual(state.gameProof, proof.gameProof) &&
      state.gameVersion === proof.gameVersion && review.successful.includes('ADSModule/UpdateInstanceInfo') &&
      !review.failed.length && !review.skipped.length && !review.unconfirmed.length &&
      matchesManagerCatalog(report.catalogs['lab-' + slot], minecraft, live.version, live.declared) &&
      events.every(event => event.slot === slot) && isDeepStrictEqual(events.map(e => e.event), [
        'label-change-requested', 'label-change-verified', 'label-restore-requested', 'label-restore-verified',
        ...transitions.slice(0, 3), 'originals-verified', ...transitions.slice(-2), 'label-persistence-verified']));
    count++;
  }
  return count;
}

function verifyControls(read, maintenance, controller, published) {
  const counts = { restarts: 0, repeatedPreflights: 0, suspensions: 0, viewChanges: 0, recoveredViews: 0 };
  for (const slot of ['A', 'B']) {
    // The maintenance review already recomputed this chain from all six game stages.
    const proof = maintenance.find(r => r.recheck.slot === slot && r.recheck.exercise === 'pause').recheck;
    for (const step of Object.keys(controlActions)) {
      const name = step + '-' + slot;
      const first = read(name);
      const retry = step === 'cycle' && read(name + '-2', true);
      const recovery = step === 'adsview' && read('recoverview-' + slot, true);
      const { report, events } = retry || recovery || first;
      const state = report.recheck;
      const review = reviewControllerReports([report], controller, published);
      requireControl(state.slot === slot && state.exercise === (recovery ? 'recoverview' : step) &&
        state.sourceSHA256 === proof.sourceSHA256 && isDeepStrictEqual(state.gameProof, proof.gameProof) &&
        state.gameVersion === proof.gameVersion && state.started === !recovery && report.mode === 'execute' &&
        report.success === true && !report.failure && !report.reportError && report.requireFullCatalog === true &&
        ['existingWorld', 'originalsIntact', 'persisted', 'stopped', 'packageVerified', 'worldVerified',
          'onlineMode', 'allowlistEnabled', 'allowlistEnforced', 'eulaFile'].every(key => state[key] === true) &&
        !review.failed.length && !review.skipped.length && !review.unconfirmed.length &&
        events.every(event => event.slot === slot));
      const milestones = recovery
        ? ['running-manager-confirmed', 'persistence-verified', 'manager-restore-requested',
          'manager-restore-verified', 'manager-control-verified', 'originals-verified']
        : [...transitions.slice(0, 3), 'originals-verified', ...controlEvents[step]];
      requireControl(isDeepStrictEqual(events.map(e => e.event), [...milestones, ...transitions.slice(-2)]));
      if (retry || recovery) {
        const previous = reviewControllerReports([first.report], controller, published);
        requireControl(isDeepStrictEqual(previous.unconfirmed, recovery ? [controlActions.adsview] : []));
      }
      requireControl(state.previousCycle === (retry ? priorCycle(proof, slot, () => first) : undefined));
      requireControl(state.interruptedView === (recovery ? interruptedView(proof, slot, () => first) : undefined));
      if (recovery) {
        verifyRecoveredView(report, slot);
        counts.recoveredViews++;
      } else {
        // The controller reviewer checks both logins, operation order, read-back
        // and the final logout for confirmed individual manager actions.
        requireControl(review.successful.includes(controlActions[step]));
        if (step === 'cycle') {
          counts.restarts++;
          if (retry) counts.repeatedPreflights++;
        } else if (step === 'adspause') counts.suspensions++;
        else counts.viewChanges++;
      }
    }
  }
  return counts;
}

function verifyRecoveredView(report, slot) {
  const scope = 'lab-' + slot, info = report.catalogs[scope];
  const state = report.recheck.managerControl;
  requireControl(state?.changed === true && state.restored === true && state.reverified === true &&
    isDeepStrictEqual(report.managerAuthentication, [{ scope, signedIn: true, logout: 'confirmed' }]) &&
    info?.version === '2.8.0.10' && info.visible === 160 && info.matched === 160 &&
    info.declaredParameters === 209 && info.matchedParameters === 209);
  const reads = new Set(['Core/GetStatus', 'Core/GetTasks', 'Core/GetUserList', 'Core/GetConfigs',
    'FileManagerPlugin/GetDirectoryListing', 'FileManagerPlugin/ReadFileChunk', 'FileManagerPlugin/CalculateFileMD5Sum']);
  const timeline = [];
  for (const call of report.checks) {
    const op = call.operation;
    requireControl(call.ok === true && !call.skipped && !call.failure && ['controller', scope].includes(call.scope));
    if (op === 'Core/SetConfig' || op === 'ADSModule/StopInstance') {
      requireControl(call.confirmed === true && call.acknowledged === true);
    }
    if (call.scope === scope ? reads.has(op) : ['ADSModule/GetInstances', 'Core/GetTasks'].includes(op)) continue;
    timeline.push((call.scope === scope ? 'child ' : '') + op);
  }
  requireControl([...reads].every(op => report.checks.some(c => c.scope === scope && c.operation === op)) &&
    isDeepStrictEqual(timeline, ['Core/Login', 'Core/GetModuleInfo', 'Core/GetAPISpec', 'ADSModule/GetInstance',
      'ADSModule/ManageInstance', 'child Core/Login', 'child Core/GetModuleInfo', 'child Core/GetAPISpec',
      'child Core/GetConfig', 'child Core/SetConfig', 'child Core/GetConfig', 'child Core/GetConfig',
      'child Core/GetConfig', 'child Core/Logout', 'ADSModule/StopInstance', 'Core/Logout']));
}

export async function reviewLabBatch(batch, checkpoint, { controller, liveController, minecraft, liveMinecraft, verifyManagerControls, verifyStaging, verifyRunning, verifySync, verifySettings, verifyFiles, verifyLabels, verifyExits, verifySleep, verifyIntegrity, verifyIntervals, verifyTasks, verifyEvents, verifyFolders, verifyAudit, verifyScore, verifyImmediate, verifyHistory, verifyPlayer, verifyAccess, historyCheckpoint, scheduleCheckpoint, deploymentRun, onJournal }) {
  if (!label(batch) || (checkpoint !== undefined && !label(checkpoint)) ||
      (historyCheckpoint !== undefined && (!verifyHistory || !label(historyCheckpoint))) ||
      (scheduleCheckpoint !== undefined && (!verifySettings || !label(scheduleCheckpoint)))) {
    throw new Error('Expected a batch and optional checkpoint of 4 to 10 alphanumeric characters.');
  }
  const count = deploymentNumber(deploymentRun);
  if (count > 1 && !verifyStaging && !verifyRunning) throw new Error('Select at least one deployment exercise.');
  let phase = 'pair';
  try {
    const root = operationStateDir(), prefix = batch.toUpperCase();
    const selected = Object.fromEntries(Object.keys(stages).map(name => [name, []]));
    let reports = 0;
    function read(stage, optional = false) {
      const suffix = stage === 'execute' ? '' : '.' + stage;
      const history = privateText(path.join(root, 'lab', 'pair-' + prefix + suffix + '.jsonl'));
      const saved = privateText(path.join(root, 'lab-reports', prefix + '.' + stage + '.json'));
      if (optional && history === undefined && saved === undefined) return;
      if (!history || !saved) throw new Error();
      const report = JSON.parse(saved);
      const events = history.trimEnd().split('\n').map(line => JSON.parse(line));
      if (events.at(-1)?.event !== 'result' || !isDeepStrictEqual(events.at(-1).report, report) ||
          events.slice(0, -1).some(event => event.event === 'result')) throw new Error();
      onJournal?.(stage, history, saved);
      reports++;
      return { history, saved, report, events: events.slice(0, -1) };
    }
    const runs = [read('execute'), read('resume', true), read('resume-2', true)];
    if (runs[2] && !runs[1]) throw new Error();
    const chain = runs.filter(Boolean);
    const source = completedPair(prefix, chain);
    const pair = chain.at(-1).report, earlier = chain.length > 1 ? chain[0].report : undefined;
    for (const [group, steps] of Object.entries(stages)) {
      phase = group;
      for (const slot of ['A', 'B']) {
        for (const step of steps) {
          const named = checkpoint && ['inspect', 'restore'].includes(step);
          const stage = step + '-' + slot + (named ? '-' + checkpoint.toUpperCase() : '');
          const include = run => {
            if (!run) return;
            const row = run.report?.recheck;
            if (row?.slot !== slot || row.exercise !== (step === 'recheck' ? undefined : step) ||
                row.sourceSHA256 !== source.sourceSHA256) throw new Error();
            const steps = run.events.map(event => event.event);
            if (run.events.some(event => event.slot !== slot) ||
                !isDeepStrictEqual(steps.filter(step => transitions.includes(step)), transitions) ||
                steps[0] !== transitions[0] || steps.at(-1) !== transitions.at(-1)) throw new Error();
            if (step === 'sticky' && !isDeepStrictEqual(steps, [...transitions.slice(0, 3), 'backup-pin-source-verified',
              'backup-pin-requested', 'backup-pin-verified', 'backup-unpin-requested', 'backup-unpin-verified',
              'originals-verified', ...transitions.slice(-2)])) throw new Error();
            if (Object.hasOwn(transferEvents, step) && !isDeepStrictEqual(steps, [...transitions.slice(0, 3),
              'upload-folder-requested', 'upload-chunk-requested', ...transferEvents[step],
              'upload-verified', 'originals-verified', ...transitions.slice(-2)])) throw new Error();
            selected[group].push(run.report);
          };
          include(read(stage));
          if (continuation.has(step)) include(read(stage + '-2', true));
        }
      }
    }
    phase = 'incremental sync';
    const syncChecks = verifySync ? ['A', 'B'].map(slot => {
      const { report, events } = read('sync-' + slot);
      if (events.some(e => e.slot !== slot) || report.recheck.slot !== slot ||
          !isDeepStrictEqual(events.map(e => e.event), [...transitions.slice(0, 3), 'sync-folder-requested',
            'sync-seeded', 'sync-preview', 'sync-trash-requested', 'sync-applied', 'sync-converged',
            'sync-move-requested', 'sync-moved', 'sync-downloaded', 'originals-verified', ...transitions.slice(-2)])) throw new Error();
      return report;
    }) : undefined;
    phase = 'manager settings';
    const settings = verifySettings ? ['A', 'B'].flatMap(slot =>
      Object.entries(settingsEvents).map(([step, middle]) => {
        const suffix = step === 'scheduleplan' && scheduleCheckpoint ? '-' + scheduleCheckpoint.toUpperCase() : '';
        const { report, events } = read(step + '-' + slot + suffix);
        if (events.some(e => e.slot !== slot) || report.recheck.slot !== slot || report.recheck.exercise !== step ||
            !isDeepStrictEqual(events.map(e => e.event), [...transitions.slice(0, 3), ...middle, 'originals-verified',
              ...transitions.slice(-2)])) throw new Error();
        return report;
      })) : undefined;
    phase = 'manager files';
    const files = verifyFiles ? ['A', 'B'].flatMap(slot => Object.keys(fileEvents).map(step => {
      const { report, events } = read(step + '-' + slot);
      requireFileEvents(step, slot, report, events);
      return report;
    })) : undefined;
    phase = 'restored copy exits';
    const readPairedChecks = (exercise, milestones, validateEvents, point) => ['A', 'B'].map(slot => {
      const suffix = point ? '-' + point.toUpperCase() : '';
      const { report, events } = read(exercise + '-' + slot + suffix);
      validateEvents?.(events);
      if (report.recheck.slot !== slot || events.some(e => e.slot !== slot) ||
          !isDeepStrictEqual(events.map(event => event.event), [...transitions.slice(0, 3), ...milestones,
            'originals-verified', ...transitions.slice(-2)])) throw new Error();
      return report;
    });
    const exits = verifyExits ? readPairedChecks('forceexit', exitEvents) : undefined;
    const sleeps = verifySleep ? readPairedChecks('sleepcycle', sleepEvents) : undefined;
    phase = 'retained saves';
    const integrity = verifyIntegrity ? readPairedChecks('integrity', ['world-layout-verified', 'retained-world-verified',
      'retained-backup-verified', 'idle-game-verified']) : undefined;
    phase = 'interval schedules';
    const markers = new Set();
    const intervals = verifyIntervals ? readPairedChecks('intervaltrial', intervalEvents,
      events => verifyIntervalMarker(events, markers)) : undefined;
    phase = 'scheduled tasks';
    const tasks = verifyTasks ? readPairedChecks('taskplace', taskEvents,
      events => verifyIntervalMarker(events, markers)) : undefined;
    phase = 'immediate trigger';
    const immediate = verifyImmediate ? readPairedChecks('emptystamp', immediateEvents,
      events => verifyIntervalMarker(events, markers)) : undefined;
    phase = 'scheduled score';
    const scores = verifyScore ? readPairedChecks('scorepulse', scoreEvents,
      events => verifyIntervalMarker(events, markers)) : undefined;
    phase = 'event triggers';
    const eventReports = verifyEvents ? {
      changes: readPairedChecks('eventempty', eventEvents),
      reloads: readPairedChecks('eventreturn', ['event-reload-verified']),
    } : undefined;
    phase = 'folder uploads';
    const folders = verifyFolders ? readPairedChecks('folderbase64', folderEvents) : undefined;
    phase = 'missing game player';
    const players = verifyPlayer ? readPairedChecks('emptyplayer', ['empty-player-verified']) : undefined;
    phase = 'empty player history';
    const histories = verifyHistory ? readPairedChecks('emptyhistory', ['empty-history-verified'], undefined, historyCheckpoint) : undefined;
    phase = 'historical audit pages';
    const audit = verifyAudit ? readPairedChecks('auditwindow', ['audit-window-verified']) : undefined;
    phase = 'manager permissions';
    const access = verifyAccess ? verifyAccessPair(read, source, report =>
      reviewControllerReports([report], controller, liveController)) : undefined;
    phase = 'manager labels';
    const labels = verifyLabels ? verifyManagerLabels(read, selected.maintenance, controller, liveController, minecraft, liveMinecraft) : undefined;
    phase = 'manager controls';
    const controls = verifyManagerControls ? verifyControls(read, selected.maintenance, controller, liveController) : undefined;
    phase = 'archives';
    const archives = [];
    for (const item of source.items) {
      const snapshot = selected.worlds.find(r => r.recheck.slot === item.slot && r.recheck.exercise === 'snapshot').recheck.snapshot;
      const content = await checkSavedArchive({ item, source: { ...source, snapshot } });
      if (integrity && integrity.find(r => r.recheck.slot === item.slot)?.recheck.integrity?.content !== content) throw new Error();
      archives.push({ slot: item.slot, files: snapshot.files, directories: snapshot.directories, bytes: snapshot.bytes });
    }
    const selectedSteps = [];
    if (verifyStaging) selectedSteps.push('deploy');
    if (verifyRunning) selectedSteps.push('deployrunning');
    const checked = {}, prior = new Map();
    let results;
    for (let run = 1; run <= count; run++) {
      phase = 'deployments';
      const staging = {};
      for (const step of selectedSteps) {
        staging[step] = source.items.map(item => {
          const key = step + '-' + item.slot;
          const record = read(key + deploymentSuffix(run));
          prior.set(key, deploymentLink(record.report, item.slot, step, run, prior.get(key)));
          return record;
        });
      }
      phase = 'linked evidence';
      const review = reviewMinecraftPair(pair, selected.rechecks, controller, liveController, minecraft, liveMinecraft,
        earlier, selected.storage, selected.games, selected.resources, selected.worlds, selected.maintenance,
        Object.fromEntries(Object.entries(staging).map(([step, runs]) => [step, runs.map(run => run.report)])), syncChecks, settings, files, exits, sleeps, integrity,
        { intervals, tasks, events: eventReports, folders, audit, histories, players, scores, immediate });
      // Repeated drills must reproduce the same coverage, never multiply it.
      if (results && !isDeepStrictEqual(review, results)) throw new Error();
      results = review;
      phase = 'deployment archives';
      for (const [step, runs] of Object.entries(staging)) {
        const key = step === 'deployrunning' ? 'runningDeployments' : 'deployments';
        const totals = checked[key] ??= { histories: 0, archives: 0 };
        for (const [i, item] of source.items.entries()) {
          const { report, events } = runs[i];
          const snapshot = selected.worlds.find(r => r.recheck.slot === item.slot && r.recheck.exercise === 'snapshot').recheck.snapshot;
          const current = { ...source, deploymentRun: report.recheck.deploymentRun };
          totals.archives += await verifyDeploymentHistory(current, item, snapshot, events, report);
          totals.histories++;
        }
      }
    }
    if (count > 1) checked.deploymentRuns = count;
    return { ...results, labReview: { reports, journals: reports, archives, controls, labels, access, ...checked } };
  } catch {
    // Private paths, operator labels and archive entries must not reach stderr.
    throw new Error('Expected complete matching lab ' + phase + ' for the selected batch.');
  }
}
