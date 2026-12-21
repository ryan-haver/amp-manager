// Validate storage-independent evidence for both official Java games.
// Validate the stage chain before counting any manager-specific methods.
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';

const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const gameSteps = ['gameplan', 'gameconfig', 'configure', 'install', 'boot', 'reload'];
const reads = new Set(['Core/GetStatus', 'Core/GetTasks', 'Core/GetUserList', 'Core/GetUpdates',
  'FileManagerPlugin/GetDirectoryListing']);
const R = 'FileManagerPlugin/ReadFileChunk';
const checksum = 'FileManagerPlugin/CalculateFileMD5Sum';
const legacy = 'FileManagerPlugin/GetFileChunk';
const config = 'Core/GetConfig', configs = 'Core/GetConfigs';
const set = 'Core/SetConfig', batch = 'Core/SetConfigs';
const install = 'Core/UpdateApplication';
const accept = 'MinecraftModule/AcceptEULA';
const start = 'Core/Start', stop = 'Core/Stop', restart = 'Core/Restart', command = 'Core/SendConsoleMessage';
const mutations = new Set([set, batch, install, accept, start, stop, restart, command]);
export const gameOnly = new Set([...mutations, config, configs, 'Core/GetSettingValues', legacy]);

function requireEvidence(condition) {
  if (!condition) throw new Error('Expected both verified manager installations, game launches, save checks and shutdowns.');
}

export function validateGameActions(rows, result) {
  const actions = rows.map(row => row.operation);
  requireEvidence(isDeepStrictEqual(actions.slice(0, 8), ['Core/Login', 'Core/GetModuleInfo', 'Core/GetAPISpec', 'Core/GetStatus',
    'FileManagerPlugin/GetDirectoryListing', 'FileManagerPlugin/GetDirectoryListing', R, R])
    && isDeepStrictEqual(actions.slice(-8), ['Core/GetStatus', 'FileManagerPlugin/GetDirectoryListing',
      'FileManagerPlugin/GetDirectoryListing', R, R, 'Core/GetStatus', 'Core/GetTasks', 'Core/Logout']));
  const actual = actions.slice(8, -8).filter(name => !reads.has(name));
  for (const row of rows) {
    if (mutations.has(row.operation) || row.operation === legacy) {
      requireEvidence(row.acknowledged === true && row.confirmed === true);
    }
  }
  const same = expected => requireEvidence(isDeepStrictEqual(actual, expected));
  switch (result.exercise) {
    case 'gameplan':
      same(['Core/GetSettingsSpec', legacy]);
      requireEvidence(result.legacyRead === true && result.gamePlan?.jar === false && result.gamePlan.world === false
        && result.gamePlan.eula === false && result.gamePlan.users === 0);
      break;
    case 'gameconfig':
      same(['Core/GetSettingsSpec', config, configs, 'Core/GetSettingValues']);
      requireEvidence(result.gameConfig?.same === true && result.gameConfig.entries === 15);
      break;
    case 'configure':
      same([configs, set, config, batch, configs]);
      requireEvidence(result.whitelisted === true && result.configured === true);
      break;
    case 'install':
      same([configs, config, ...(result.pinnedRelease === true ? [set, config] : []), install, checksum, configs]);
      requireEvidence(result.configurationPersisted === true && result.configurationRetained === true && result.installed === true
        && Number.isSafeInteger(result.jar?.size) && result.jar.size >= 1024 * 1024 && result.jar.size <= 256 * 1024 * 1024
        && /^[a-f0-9]{64}$/.test(result.jar.fingerprint)
        && (result.release === 'latest' || (result.release === 'specific' && /^\d{1,3}\.\d{1,3}(?:\.\d{1,3})?$/.test(result.gameVersion))));
      break;
    case 'boot':
    case 'reload': {
      const first = result.exercise === 'boot';
      const nonfiles = actual.filter(op => op !== R);
      const required = [configs, checksum, config,
        ...(first && result.agreementAccepted ? [accept] : []), start, command,
        ...(first ? [command, command, command] : [restart, command]), stop];
      requireEvidence(isDeepStrictEqual(nonfiles, required));
      for (const key of ['packageVerified', 'gameReady', 'gameStopped', 'allowlistEnabled',
        'allowlistEnforced', 'onlineMode', 'eulaFile', 'worldVerified']) requireEvidence(result[key] === true);
      requireEvidence(Array.isArray(result.startStates) && result.startStates.at(-1) === 'Ready'
        && Number.isSafeInteger(result.worldBytes) && result.worldBytes > 0 && result.worldBytes <= 1024 * 1024);
      const stopIndex = actions.indexOf(stop);
      requireEvidence(actions.slice(stopIndex + 1, -8).includes(R) && actions.includes('Core/GetUpdates'));
      for (const [index, op] of actions.entries()) {
        if (op === command) requireEvidence(actions[index - 1] === 'Core/GetUpdates'
          && actions[index + 1] === 'Core/GetUpdates');
      }
      if (first) {
        requireEvidence(result.objectiveCreated === true && result.scoreSet === true &&
          result.scoreRead === true && result.flushed === true);
        if (result.agreementAccepted === true) requireEvidence(result.agreementRequested === true &&
          !result.previousAgreement && actions.slice(actions.indexOf(accept), actions.indexOf(start)).includes(R));
        else requireEvidence(result.agreementRetained === true && typeof result.previousAgreement === 'string');
      } else {
        requireEvidence(result.existingWorld === true && result.scoreReloaded === true &&
          result.restarted === true && result.scoreAfterRestart === true && Array.isArray(result.restartStates)
          && result.restartStates.some(t => t !== 'Ready') && result.restartStates.at(-1) === 'Ready');
      }
      break;
    }
    default: requireEvidence(false);
  }
}

function verifyPreflight(report, step) {
  const expected = { configure: 'game-layout-changed', install: 'game-release-unconfirmed' };
  requireEvidence(expected[step] && report.failure === expected[step] && report.execution.failed === 0);
  const rows = report.checks.filter(c => c.scope !== 'controller');
  const allowed = new Set([...reads, 'Core/Login', 'Core/Logout', 'Core/GetModuleInfo', 'Core/GetAPISpec', R, config, configs]);
  requireEvidence(rows.every(c => allowed.has(c.operation) && c.ok === true));
}

export function verifyGame(reports, validateRestart) {
  const groups = { A: {}, B: {} }, earlier = { A: {}, B: {} };
  for (const report of reports) {
    const slot = report?.recheck?.slot, step = report?.recheck?.exercise;
    requireEvidence(['A', 'B'].includes(slot) && gameSteps.includes(step));
    const group = report.success === false ? earlier[slot] : groups[slot];
    requireEvidence(!Object.hasOwn(group, step));
    group[step] = report;
  }

  for (const [slot, group] of Object.entries(groups)) {
    const prior = earlier[slot];
    const proof = {};
    for (const step of gameSteps) {
      const report = group[step], row = report?.recheck;
      requireEvidence(row?.originalsIntact === true);
      const rows = validateRestart(report);
      validateGameActions(rows, row);
      if (!['gameplan', 'gameconfig'].includes(step)) requireEvidence(isDeepStrictEqual(row.gameProof, proof));
      const key = { configure: 'previousConfig', install: 'previousInstall', boot: 'previousAgreement' }[step];
      if (prior[step] || (key && row[key] !== undefined)) {
        requireEvidence(key && prior[step] && row[key] === digest(prior[step]) &&
          isDeepStrictEqual(prior[step].recheck.gameProof, proof));
        if (step === 'boot') {
          verifyPreviousAgreement(prior[step], validateRestart);
        } else {
          validateRestart(prior[step], 'preflight');
          verifyPreflight(prior[step], step);
        }
      }
      if (step === 'boot' || step === 'reload') requireEvidence(row.gameVersion === group.install.recheck.gameVersion);
      proof[step] = digest(report);
    }
  }
  return { groups, earlier };
}

// An old first start could remain parked after AMP had written the
// agreement. Allow a separately verified start only after a clean stop,
// with no game commands, no gameplay and no uncertain acceptance.
export function acceptedBeforeTimeout(report) {
  const row = report?.recheck;
  if (!row || row.exercise !== 'boot' || !['A', 'B'].includes(row.slot) || row.previousAgreement ||
      report.success !== false || report.mode !== 'execute' || report.failure !== 'game-start-timeout' ||
      report.reportError || report.requireFullCatalog !== true || report.execution?.failed !== 1 ||
      report.execution.skipped !== 0 || row.started !== true || row.persisted !== true ||
      row.stopped !== true || row.gameStopped !== true || row.gameReady || row.worldVerified || row.flushed ||
      row.agreementRequested !== true || row.agreementAccepted !== true || row.packageVerified !== true ||
      !Array.isArray(row.startStates) || row.startStates.at(-1) !== 'AwaitingUserInput' ||
      !row.startStates.every(state => ['Stopped', 'PreStart', 'Starting', 'AwaitingUserInput'].includes(state))) return false;
  const scope = 'lab-' + row.slot;
  if (!isDeepStrictEqual(report.managerAuthentication, [{ scope, signedIn: true, logout: 'confirmed' }]) ||
      !isDeepStrictEqual(report.authentication, { scope: 'controller', signedIn: true, logout: 'confirmed' }) ||
      report.catalogs?.[scope]?.minecraft28?.matched !== 160 || report.catalogs[scope].version !== '2.8.0.10' ||
      !Array.isArray(report.checks) || report.checks.some(c => ![scope, 'controller'].includes(c?.scope) ||
        c.skipped || (c.operation !== start && (!c.ok || c.failure || c.confirmed === false)))) return false;
  const calls = report.checks.filter(c => c.scope === scope && !reads.has(c.operation));
  const expected = ['Core/Login', 'Core/GetModuleInfo', 'Core/GetAPISpec', R, R, configs, checksum, config, start, accept, stop, 'Core/Logout'];
  if (!isDeepStrictEqual(calls.map(c => c.operation), expected)) return false;
  const first = calls.find(c => c.operation === start);
  return first.ok === false && first.failure === report.failure && first.acknowledged === true && first.confirmed === false
    && [accept, stop].every(name => calls.some(row => row.operation === name && row.acknowledged === true && row.confirmed === true));
}

function verifyPreviousAgreement(report, validateRestart) {
  requireEvidence(acceptedBeforeTimeout(report));
  validateRestart(report, 'agreement');
}

// Validate the optional save round trip as a continuation of each manager's
// verified reload. A staged upload cannot stand in for an actual in-game load.
const recoverySteps = ['worldplan', 'snapshot', 'stageworld', 'playback'];
const mkdir = 'FileManagerPlugin/CreateDirectory', write = 'FileManagerPlugin/WriteFileChunk';
const rename = 'FileManagerPlugin/RenameDirectory';
const baseSequence = [configs, checksum, config];

export function checkRecoveryCalls(checks, result, plan) {
  const ops = checks.map(c => c.operation);
  const confirmed = name => checks.filter(c => c.operation === name).every(c => c.acknowledged === true && c.confirmed === true);
  const filtered = ops.filter(op => !reads.has(op) && op !== R);
  const count = name => ops.filter(op => op === name).length;
  const same = middle => requireEvidence(isDeepStrictEqual(filtered, [
    'Core/Login', 'Core/GetModuleInfo', 'Core/GetAPISpec', ...baseSequence, ...middle, 'Core/Logout',
  ]));
  const slice = ['Core/GetStatus', 'FileManagerPlugin/GetDirectoryListing', 'FileManagerPlugin/GetDirectoryListing', R, R];
  requireEvidence(isDeepStrictEqual(ops.slice(3, 8), slice) &&
    isDeepStrictEqual(ops.slice(-8), [...slice, 'Core/GetStatus', 'Core/GetTasks', 'Core/Logout']));
  requireEvidence(result.originalsIntact === true && result.existingWorld === true && result.worldVerified === true &&
    result.packageVerified === true && result.allowlistEnabled === true && result.allowlistEnforced === true &&
    result.onlineMode === true && result.eulaFile === true);
  switch (result.exercise) {
    case 'worldplan':
      same(['LocalFileBackupPlugin/GetBackups', 'Core/GetSettingsSpec']);
      requireEvidence(Number.isSafeInteger(plan?.files) && plan.files >= 1 && plan.files <= 512 &&
        Number.isSafeInteger(plan.directories) && plan.directories >= 0 && plan.directories <= 160 &&
        Number.isSafeInteger(plan.bytes) && plan.bytes > 0 && plan.bytes <= 128 * 1024 ** 2 &&
        /^[a-f0-9]{64}$/.test(plan.digest));
      break;
    case 'snapshot': {
      same([]);
      const saved = result.snapshot;
      requireEvidence(result.extractedSave === true && result.downloadVerified === true &&
        saved?.files === plan.files && saved.directories === plan.directories && saved.bytes === plan.bytes &&
        /^[a-f0-9]{64}$/.test(saved.manifest) && /^[a-f0-9]{64}$/.test(saved.digest) &&
        Number.isSafeInteger(saved.archiveBytes) && saved.archiveBytes > 0);
      break;
    }
    case 'stageworld':
      same([...Array(count(mkdir)).fill(mkdir), ...Array(count(write)).fill(write)]);
      requireEvidence(count(mkdir) === plan.directories + 1 && count(write) >= plan.files &&
        checks[ops.indexOf(mkdir)].confirmed === true && checks[ops.indexOf(mkdir)].acknowledged === true &&
        ops.slice(ops.lastIndexOf(write) + 1, -8).includes(R) && result.entryVerified === true &&
        result.uploadVerified === true && result.originalWorldIntact === true && result.extractedSave === true);
      break;
    case 'playback':
      same([rename, rename, ...baseSequence, start, command, stop, rename, rename]);
      requireEvidence([rename, start, command, stop].every(confirmed) &&
        ops[ops.indexOf(command) - 1] === 'Core/GetUpdates' && ops[ops.indexOf(command) + 1] === 'Core/GetUpdates' &&
        ops.slice(ops.lastIndexOf(rename) + 1, -8).includes(R) &&
        Array.isArray(result.startStates) && result.startStates.at(-1) === 'Ready' &&
        ['entryVerified', 'uploadVerified', 'entryHeld', 'restoredWorldActive', 'gameReady', 'gameStopped',
          'scoreReloaded', 'restoredScoreVerified', 'playedCopyHeld', 'originalWorldIntact'].every(k => result[k] === true));
      break;
    default: requireEvidence(false);
  }
}

export function verifyWorldRecovery(reports, games, validateRestart) {
  const groups = { A: {}, B: {} };
  for (const report of reports) {
    const slot = report?.recheck?.slot, step = report?.recheck?.exercise;
    requireEvidence(['A', 'B'].includes(slot) && recoverySteps.includes(step) && !Object.hasOwn(groups[slot], step));
    groups[slot][step] = report;
  }
  for (const [slot, group] of Object.entries(groups)) {
    const proof = Object.fromEntries(gameSteps.map(step => [step, digest(games[slot][step])]));
    for (const step of recoverySteps) {
      const report = group[step], row = report?.recheck;
      requireEvidence(row && isDeepStrictEqual(row.gameProof, proof) && row.gameVersion === games[slot].install.recheck.gameVersion);
      checkRecoveryCalls(validateRestart(report), row, group.worldplan.recheck.worldPlan);
      proof[step] = digest(report);
    }
  }
  return groups;
}

// Deployment checks add evidence for the real application lifecycle. They
// reuse operations already exercised during save recovery.
export function verifyDeployments(reports, worlds, validateRestart, exercise) {
  requireEvidence(reports.length === 2);
  for (const slot of ['A', 'B']) {
    const report = reports.find(r => r?.recheck?.slot === slot);
    const { playback, worldplan } = worlds[slot];
    verifyDeploymentChecks(report?.recheck, validateRestart(report), exercise, {
      version: playback.recheck.gameVersion, worldPlan: worldplan.recheck.worldPlan,
      gameProof: { ...playback.recheck.gameProof, playback: digest(playback) },
    });
  }
}

export function verifyDeploymentChecks(state, calls, exercise, { version, gameProof, worldPlan: plan }) {
  requireEvidence(['deploy', 'deployrunning'].includes(exercise));
  const running = exercise === 'deployrunning', proof = state?.deployment;
  requireEvidence(state?.exercise === exercise && state.gameVersion === version && isDeepStrictEqual(state.gameProof, gameProof) &&
    proof?.probe === 'console-score' && proof.starts === (running ? 6 : 4) && proof.scores === (running ? 5 : 3) && !proof.failedCheck &&
    (running ? proof.entry === true && proof.resumed === true && /^[a-f0-9]{64}$/.test(proof.entryDigest)
      : proof.entry === undefined && proof.entryDigest === undefined && proof.resumed === undefined) &&
    /^[a-f0-9]{64}$/.test(proof.historyDigest) &&
    ['baseline', 'deployed', 'rollback', 'cleanup', 'injected', 'historyVerified', 'copyRestored'].every(key => proof[key] === true) &&
    ['entryVerified', 'entryHeld', 'uploadVerified', 'extractedSave', 'gameReady', 'gameStopped', 'worldVerified',
      'existingWorld', 'restoredWorldActive', 'restoredScoreVerified', 'playedCopyHeld', 'originalWorldIntact',
      'originalsIntact', 'eulaFile', 'onlineMode', 'allowlistEnabled', 'allowlistEnforced', 'packageVerified'].every(key => state[key] === true));
  const ops = calls.map(c => c.operation);
  const controls = new Set([start, command, stop, rename]);
  requireEvidence(calls.filter(c => controls.has(c.operation)).every(c => c.acknowledged === true && c.confirmed === true));
  const polls = new Set([...reads, R, mkdir, write, ...baseSequence, 'Core/GetPortSummaries']);
  const timeline = ops.filter(op => !polls.has(op));
  const swaps = [rename, rename, rename, rename];
  const cleanup = timeline.filter(op => op === rename).length === 20 ? swaps : [rename, rename];
  requireEvidence(isDeepStrictEqual(timeline, [
    'Core/Login', 'Core/GetModuleInfo', 'Core/GetAPISpec', rename, rename,
    ...(running ? [start, command, stop] : []),
    start, command, stop, ...swaps, start, command, stop, ...swaps,
    start, stop, ...swaps, start, command, stop, ...cleanup,
    ...(running ? [start, command, stop] : []), rename, rename, 'Core/Logout',
  ]));
  const count = op => ops.filter(name => name === op).length;
  requireEvidence(count('Core/GetPortSummaries') === (running ? 6 : 4) && count(configs) === 2 && count(checksum) === 2 &&
    count(config) === 2 && count(mkdir) >= plan.directories + 6 && count(write) >= plan.files + 2 &&
    ops.slice(ops.lastIndexOf(rename) + 1).includes(R));
  if (running) {
    const firstStop = ops.indexOf(stop), nextStart = ops.indexOf(start, firstStop + 1);
    const lastStart = ops.lastIndexOf(start), finalMove = ops.lastIndexOf(rename, lastStart);
    for (const [from, to] of [[firstStop, nextStart], [finalMove, lastStart]]) {
      requireEvidence(from > 0 && to > from && ops.slice(from, to).includes(R));
    }
  }
  for (const [i, op] of ops.entries()) {
    if (op === command) requireEvidence(ops[i - 1] === 'Core/GetUpdates' && ops[i + 1] === 'Core/GetUpdates');
  }
}
