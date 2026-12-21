// The offline checker and live reader use exactly the same contract comparisons.
import { managerPermission, verifiedManagerAccess } from './amp-access-evidence.mjs';
import { exitOperation, sleepOperation, verifyRestoredExits } from './amp-exit-evidence.mjs';
import { folderOperation, verifyFolders, fileOnly, verifyIntegrityReports, verifyManagerFiles } from './amp-file-evidence.mjs';
import { immediateOperation, verifyImmediate, eventOperation, verifyEvents, intervalOnly, taskOnly, verifyIntervals, verifyTasks } from './amp-schedule-evidence.mjs';
import { playerOperation, verifyEmptyPlayer, historyOperation, verifyEmptyHistory, auditOperation, verifyAuditWindow, requireOrdered, verifiedWorldCalls, settingsOnly, verifyManagerSettings, maintenanceOnly, resourceOnly, verifyResources, verifyMaintenance } from './amp-resource-evidence.mjs';
import { gameOnly, verifyGame, verifyWorldRecovery, verifyDeployments } from './amp-game-evidence.mjs';
import { pinOperation, storageOnly, transferOnly, validateSyncCalls, verifyStorage } from './amp-storage-evidence.mjs';
import { isDeepStrictEqual } from 'node:util';
import { createHash } from 'node:crypto';
import { AMP_CONTRACT_PROFILES, AMP_OPERATIONS, AMP_REVISED_OPERATIONS, AmpClient, ampOperationInfo } from '../../packages/amp-client/dist/index.js';
import { nativePolicy } from '../../packages/mcp-server/dist/native-policy.js';
import { MCP_TOOL_DEFINITIONS } from '../../packages/mcp-server/dist/schemas.js';

const client = new AmpClient({ baseUrl: 'http://offline.invalid', fetchImpl: async () => { throw new Error('Unexpected network call'); } });
const catalog = new Map(AMP_OPERATIONS.map(name => [name, ampOperationInfo(name)]));
const schemas = ['amp_api_catalog', 'amp_api_call'].map(name =>
  MCP_TOOL_DEFINITIONS.find(tool => tool.name === name).inputSchema.properties.operation.enum);
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const identifier = name => /^[A-Za-z][A-Za-z0-9_]*$/.test(name);

// Keep dated live results separate from generated declarations. Each
// snapshot has its own scope, version and digest even for shared operations.
export function compareControllerExecution(spec, observed) {
  return compareExecution(spec, observed, 'controller', '2.8.0.8');
}

export function compareDockerExecution(spec, observed) {
  return compareExecution(spec, observed, 'docker-controller', '2.8.0.10');
}

export function compareMinecraftExecution(spec, observed) {
  return compareExecution(spec, observed, 'minecraft', '2.8.0.10');
}

function compareExecution(spec, observed, expectedScope, expectedVersion) {
  const names = Object.entries(spec).flatMap(([group, methods]) => Object.keys(methods).map(name => group + '/' + name)).sort();
  const known = new Set(names);
  const { asOf, version, scope, specSha256, successful, declined } = observed;
  if (scope !== expectedScope || version !== expectedVersion || !/^\d{4}-\d{2}-\d{2}$/.test(asOf)
      || specSha256 !== createHash('sha256').update(JSON.stringify(spec)).digest('hex')
      || !Array.isArray(successful) || !Array.isArray(declined)) throw new Error('Live evidence does not match the pinned snapshot.');
  const seen = new Set();
  for (const name of [...successful, ...declined]) {
    if (!known.has(name) || seen.has(name)) throw new Error('Unknown or conflicting live outcome.');
    seen.add(name);
  }
  const byAccess = {};
  const byArea = {};
  const unverified = [];
  for (const name of names) {
    const { access, area } = nativePolicy(name);
    const status = successful.includes(name) ? 'succeeded' : declined.includes(name) ? 'declined' : 'unverified';
    if (status === 'unverified') unverified.push(name);
    for (const [table, key] of [[byAccess, access], [byArea, area]]) {
      const row = table[key] ??= { total: 0, succeeded: 0, declined: 0, unverified: 0 };
      row.total++;
      row[status]++;
    }
  }
  return {
    asOf, version, scope, declared: names.length, succeeded: successful.length,
    outstanding: names.length - successful.length, byAccess, byArea, successful, declined, unverified,
  };
}

// Require complete, ordered sessions around a manager-specific action.
// Neither a controller ACK nor a fresh login proves the requested change.
const managerActions = new Map([
  ['ADSModule/RestartInstance', 'cycle'],
  ['ADSModule/SetInstanceConfig', 'adsview'],
  ['ADSModule/SetInstanceSuspended', 'adspause'],
  ['ADSModule/UpdateInstanceInfo', 'adslabel'],
]);

// Both label changes must have been confirmed on a stopped manager before
// startup, with another inventory read after shutdown. The ordinary manager
// session must still prove the saved world and package without a game boot.
function verifiedLabelAction(report, operation) {
  const row = report.recheck, scope = 'lab-' + row.slot;
  const { checks } = report;
  const spec = report.catalogs[scope];
  if (report.pendingTasks !== 0 || report.execution?.failed !== 0 || report.execution.skipped !== 0 ||
      report.pair || report.resumption || !/^[0-9a-f]{64}$/.test(row.sourceSHA256) ||
      !isDeepStrictEqual(row.label, { ready: true, changed: true, restored: true, verified: true }) ||
      !isDeepStrictEqual(report.managerAuthentication, [{ scope, signedIn: true, logout: 'confirmed' }]) ||
      spec?.version !== '2.8.0.10' || spec.visible !== 160 || spec.matched !== 160 ||
      spec.declaredParameters !== 209 || spec.matchedParameters !== 209 || spec.minecraft28?.matched !== 160 ||
      !isDeepStrictEqual(Object.keys(row.gameProof ?? {}).sort(), ['boot', 'configure', 'gameconfig', 'gameplan', 'install', 'reload']) ||
      !Object.values(row.gameProof).every(digest => /^[a-f0-9]{64}$/.test(digest)) ||
      !row.gameVersion || !Number.isSafeInteger(row.readinessAttempts) || row.readinessAttempts < 1 || row.readinessAttempts > 31) return false;
  const start = 'ADSModule/StartInstance', stop = 'ADSModule/StopInstance', list = 'ADSModule/GetInstances';
  for (const check of checks) {
    if (!['controller', scope].includes(check.scope) || check.ok !== true || check.failure || check.skipped) return false;
    if ([start, stop, operation].includes(check.operation)) {
      if (check.scope !== 'controller' || check.acknowledged !== true || check.confirmed !== true) return false;
    } else if (check.acknowledged !== undefined || check.confirmed !== undefined) return false;
  }
  const local = checks.filter(c => c.scope === scope);
  try { requireOrdered(local, verifiedWorldCalls(local, row, row.gameProof, row.gameVersion), new Set()); }
  catch { return false; }
  const inventory = checks.map(check => check.scope === 'controller' ? check.operation : 'manager');
  let cursor = 0;
  const take = op => inventory[cursor++] === op;
  const count = (op, min, max) => {
    const from = cursor;
    while (inventory[cursor] === op) cursor++;
    return cursor - from >= min && cursor - from <= max;
  };
  if (!take('Core/Login') || !take('Core/GetModuleInfo') || !take('Core/GetAPISpec') || !take(list) ||
      !take('ADSModule/GetInstance') || !count('Core/GetTasks', 1, 11) || !count(list, 2, 2) ||
      !take(operation) || !count(list, 4, 9) || !take(operation) || !count(list, 4, 9) ||
      !take(start) || !count(list, 2 + row.readinessAttempts, 32 + row.readinessAttempts) ||
      !take('ADSModule/ManageInstance') || !take('manager')) return false;
  const guardedReads = new Set([3, 8, local.length - 9, local.length - 8, local.length - 3]);
  for (let i = 1; i < local.length; i++) {
    if ((guardedReads.has(i) && !take(list)) || !take('manager')) return false;
  }
  return take(list) && take(stop) && count(list, 2, 32) && take('Core/Logout') && cursor === inventory.length;
}

function verifiedManagerAction(report, operation) {
  const exercise = managerActions.get(operation), cycle = exercise === 'cycle';
  const summary = report.recheck, slot = summary?.slot;
  if (!['A', 'B'].includes(slot) || summary.exercise !== exercise || report.success !== true ||
      report.reportError || report.failure || report.requireFullCatalog !== true ||
      !['started', 'persisted', 'stopped', 'originalsIntact', 'packageVerified', 'worldVerified'].every(key => summary[key] === true)) return false;
  if (exercise === 'adslabel') return verifiedLabelAction(report, operation);
  if (cycle) {
    if (!['down', 'up', 'reverified'].every(key => summary.cycle?.[key] === true)) return false;
  } else if (!['initial', 'changed', 'restored', 'reverified'].every(key => summary.managerControl?.[key] === true)) return false;
  const first = 'lab-' + slot, second = first + '-after';
  const scopes = [first, second];
  if (!isDeepStrictEqual(report.managerAuthentication, scopes.map(scope => ({ scope, signedIn: true, logout: 'confirmed' })))) return false;

  const writes = ['ADSModule/StartInstance', 'ADSModule/StopInstance', ...managerActions.keys()];
  const milestones = [...writes, 'Core/Login', 'Core/Logout', 'ADSModule/ManageInstance'];
  const common = ['Core/Login', 'Core/Logout', 'Core/GetModuleInfo', 'Core/GetAPISpec', 'Core/GetTasks'];
  const controllerOps = new Set([...common, 'ADSModule/GetInstances', 'ADSModule/GetInstance',
    'ADSModule/ManageInstance', 'ADSModule/StartInstance', 'ADSModule/StopInstance', operation]);
  const childOps = new Set([...common, 'Core/GetStatus', 'Core/GetUserList', 'Core/GetConfigs', 'Core/GetConfig',
    'FileManagerPlugin/GetDirectoryListing', 'FileManagerPlugin/ReadFileChunk', 'FileManagerPlugin/CalculateFileMD5Sum']);
  const timeline = [], steps = [];
  for (const [index, row] of report.checks.entries()) {
    if (!['controller', ...scopes].includes(row.scope) || row.ok !== true || row.failure || row.skipped) return false;
    const restore = exercise === 'adsview' && row.scope === second && row.operation === 'Core/SetConfig';
    if (!restore && !(row.scope === 'controller' ? controllerOps : childOps).has(row.operation)) return false;
    if (milestones.includes(row.operation)) timeline.push(row.scope + '/' + row.operation);
    if (writes.includes(row.operation) && (row.acknowledged !== true || row.confirmed !== true)) return false;
    if (row.operation === operation) steps.push(index);
  }
  const action = 'controller/' + operation;
  const inner = [first + '/Core/Logout', action, ...(exercise === 'adspause' ? [action] : []),
    'controller/ADSModule/ManageInstance', second + '/Core/Login', second + '/Core/Logout'];
  if (!isDeepStrictEqual(timeline, ['controller/Core/Login', 'controller/ADSModule/StartInstance', 'controller/ADSModule/ManageInstance',
    first + '/Core/Login', ...inner, 'controller/ADSModule/StopInstance', 'controller/Core/Logout'])) return false;

  if (!cycle) {
    for (const index of steps) {
      if (report.checks[index - 1]?.operation !== 'ADSModule/GetInstances' ||
          report.checks[index + 1]?.operation !== 'ADSModule/GetInstances') return false;
    }
    if (exercise === 'adsview') {
      const view = report.checks.filter(row => row.operation === 'Core/SetConfig');
      if (view.length !== 1 || view[0].scope !== second || view[0].acknowledged !== true || view[0].confirmed !== true) return false;
      const position = report.checks.indexOf(view[0]);
      const read = (start, end, scope) => report.checks.slice(start, end).some(row =>
        row.scope === scope && row.operation === 'Core/GetConfig');
      if (!read(0, steps[0], first) || !read(steps[0] + 1, position, second) ||
          !read(position + 1, report.checks.length, second)) return false;
    } // The operation allowlists above exclude SetConfig from every other exercise.
  }
  return scopes.every(scope => {
    const spec = report.catalogs[scope];
    const calls = report.checks.filter(row => row.scope === scope).map(row => row.operation);
    return spec?.version === '2.8.0.10' && spec.visible === 160 && spec.matched === 160 &&
      spec.declaredParameters === 209 && spec.matchedParameters === 209 && calls[0] === 'Core/Login' && calls.at(-1) === 'Core/Logout' &&
      ['Core/GetModuleInfo', 'Core/GetAPISpec', 'Core/GetStatus', 'Core/GetTasks', 'Core/GetUserList',
        'FileManagerPlugin/GetDirectoryListing', 'FileManagerPlugin/ReadFileChunk',
        'FileManagerPlugin/CalculateFileMD5Sum'].every(op => calls.includes(op));
  });
}

// Review operator-selected local reports independently of the published live
// record. Only known operation names can reach the output. Reports are private
// observations and cannot certify their own origin or update the release gate.
export function reviewControllerReports(reports, controller, published, onSuccess) {
  const names = new Set([...published.successful, ...published.declined, ...published.unverified]);
  const successes = new Set(), failures = new Set(), pending = new Set(), skipped = new Set();
  const requireValid = condition => {
    if (!condition) throw new Error('Expected a signed-in, matching controller report with confirmed logout.');
  };
  const transitions = new Set(['ADSModule/CreateInstance', 'ADSModule/CreateInstanceFromSpec',
    'ADSModule/StartInstance', 'ADSModule/StopInstance', ...managerActions.keys()]);
  let count = 0;
  for (const report of reports) {
    const catalog = report?.catalogs?.controller, auth = report?.authentication;
    requireValid(catalog?.version === published.version && catalog.visible === controller.declared
      && catalog.matched === controller.matched && catalog.declaredParameters === controller.declaredParameters
      && catalog.matchedParameters === controller.matchedParameters && catalog.controller28?.matched === names.size
      && catalog.controller28.visible === names.size && catalog.controller28.total === names.size
      && isDeepStrictEqual(catalog.overrides, controller.overrides)
      && isDeepStrictEqual(catalog.missing, []) && isDeepStrictEqual(catalog.changed, [])
      && auth?.scope === 'controller' && auth.signedIn === true && auth.logout === 'confirmed'
      && ['authenticated', 'preview', 'execute', 'reconcile'].includes(report.mode)
      && Array.isArray(report.checks) && report.checks.every(record));
    const checks = report.checks.filter(row => row.scope === 'controller');
    requireValid(checks[0]?.operation === 'Core/Login' && checks.at(-1)?.operation === 'Core/Logout'
      && ['Core/Login', 'Core/Logout'].every(name => checks.filter(row => row.operation === name).length === 1)
      && ['Core/Login', 'Core/GetModuleInfo', 'Core/GetAPISpec', 'Core/Logout'].every(name =>
        checks.some(row => row.operation === name && row.ok === true && !row.skipped)));
    for (const row of checks) {
      const op = row.operation;
      requireValid(names.has(op));
      if (row.skipped) {
        requireValid(row.ok === undefined);
        skipped.add(op);
        continue;
      }
      requireValid(typeof row.ok === 'boolean' && !(row.ok && row.failure));
      if (op === managerPermission && row.ok && !verifiedManagerAccess(report)) {
        pending.add(op);
        continue;
      }
      if (transitions.has(op)) {
        requireValid(report.mode === 'execute');
        // Older clients recorded the initial ACK as success even if follow-up
        // inventory never confirmed the host-side action.
        if ((row.ok || row.acknowledged === true) && (row.acknowledged !== true || row.confirmed !== true ||
            (managerActions.has(op) && !verifiedManagerAction(report, op)))) {
          pending.add(op);
          continue;
        }
      }
      if (row.ok) {
        requireValid(row.confirmed !== false);
        successes.add(op);
        onSuccess?.(op);
      } else failures.add(op);
    }
    count++;
  }
  requireValid(count > 0);
  const successful = [...successes].sort();
  const newSuccesses = successful.filter(name => !published.successful.includes(name));
  const missingSuccesses = published.successful.filter(name => !successes.has(name)).sort();
  return { reports: count, succeeded: successful.length, successful, failed: [...failures].sort(),
    unconfirmed: [...pending].sort(), skipped: [...skipped].sort(), newSuccesses, missingSuccesses,
    matchesRecordedSuccesses: !newSuccesses.length && !missingSuccesses.length };
}

// A startup failure can leave one verified manager running. Only this
// particular interruption, before any authenticated child call, is resumable.
// Share the predicate between the launcher and the offline pair verifier.
export function startupProof(report, batch) {
  const checks = report?.checks;
  const source = report?.pair;
  const auth = report?.authentication;
  const first = source?.[0]?.name;
  const label = typeof first === 'string' && /^MMLab([A-Z0-9]{4,10})A-[a-f0-9]{12}$/.exec(first);
  const controller = report?.catalogs?.controller;
  if (!label || (batch && label[1] !== batch.toUpperCase()) ||
      report.mode !== 'execute' || report.success !== false || report.resumption || report.reportError ||
      report.failure !== 'unexpected-login-response' || report.requireFullCatalog !== true ||
      controller?.version !== '2.8.0.8' || controller.controller28?.matched !== 206 ||
      controller.visible !== 206 || controller.matched !== 206 || controller.matchedParameters !== 347 ||
      controller.declaredParameters !== 347 || !isDeepStrictEqual(controller.missing, []) || !isDeepStrictEqual(controller.changed, []) ||
      auth?.scope !== 'controller' || auth.signedIn !== true || auth.logout !== 'confirmed' ||
      !isDeepStrictEqual(report.managerAuthentication, [{ scope: 'lab-A', signedIn: false, logout: 'not-applicable' }]) ||
      !Array.isArray(source) || source.length !== 2 || !source.every((row, i) => row?.slot === ['A', 'B'][i] &&
        row.created === (i === 0) && row.stopped === false && row.restored === false && !row.checksum) ||
      typeof source[1].name !== 'string' || !source[1].name.startsWith('MMLab' + label[1] + 'B-') ||
      !/^[a-f0-9]{12}$/.test(source[1].name.slice(label[1].length + 7)) ||
      !Array.isArray(checks) || !checks.every(record)) return;
  const last = checks.at(-2);
  if (last?.scope !== 'lab-A' || last.operation !== 'Core/Login' || last.ok !== false || last.skipped ||
      last.failure !== report.failure || checks[0]?.operation !== 'Core/Login' || checks.at(-1)?.operation !== 'Core/Logout'
      || checks.at(-3)?.operation !== 'ADSModule/ManageInstance') return;
  const events = [];
  for (const row of checks) {
    if (row === last) continue;
    if (row.scope !== 'controller' || !catalog.has(row.operation) || row.ok !== true || row.failure || row.skipped) return;
    if (['write', 'client'].includes(nativePolicy(row.operation).access)) events.push(row.operation);
    if (row.operation === 'ADSModule/CreateInstanceFromSpec' && (row.acknowledged !== true || row.confirmed !== true)) return;
  }
  if (!isDeepStrictEqual(events, ['Core/Login', 'ADSModule/CreateInstanceFromSpec', 'ADSModule/ManageInstance', 'Core/Logout'])
      || !['Core/GetModuleInfo', 'Core/GetAPISpec', 'ADSModule/GetInstances', 'ADSModule/GetInstance']
        .every(operation => checks.some(row => row.operation === operation))) return;
  return { slot: 'A', sourceSHA256: createHash('sha256').update(JSON.stringify(report)).digest('hex') };
}

// Check a complete managed run. An interrupted creation must be linked by
// its original receipt and both randomized labels, never by summary counters.
export function reviewLabPair(report, controller, published, original) {
  const observed = reviewControllerReports([report], controller, published);
  const checks = report.checks;
  const invalid = () => { throw new Error('Expected one complete managed lab pair report with verified restoration and shutdown.'); };
  const sensitive = op => ['write', 'client'].includes(nativePolicy(op).access);
  if (report.mode !== 'execute' || report.success !== true || report.failure || report.reportError
      || observed.failed.length || observed.unconfirmed.length
      || checks[0]?.scope !== 'controller' || checks.at(-1)?.scope !== 'controller'
      || !Array.isArray(report.pair) || report.pair.length !== 2
      || !Array.isArray(report.managerAuthentication) || report.managerAuthentication.length !== 2
      || checks.some(row => !catalog.has(row.operation) || !['controller', 'lab-A', 'lab-B'].includes(row.scope) || row.failure
        || (row.skipped ? row.ok !== undefined : row.ok !== true))) invalid();

  // Ignore controller metadata reads, retaining every mutation and all
  // manager calls in wire order between controller login and logout.
  const events = checks.slice(1, -1).filter(row => row.ok && (row.scope !== 'controller' || sensitive(row.operation)));
  const resumed = report.resumption !== undefined;
  if (resumed || original !== undefined) {
    const proof = startupProof(original);
    if (!proof || !isDeepStrictEqual(report.resumption, { ...proof, confirmed: true })
        || report.requireFullCatalog !== true || report.pair.some((row, i) => row?.name !== original.pair[i].name)) invalid();
    reviewControllerReports([original], controller, published);
  }
  const creation = resumed ? 'ADSModule/CreateInstanceFromSpec' : events[0]?.operation;
  if (!['ADSModule/CreateInstance', 'ADSModule/CreateInstanceFromSpec'].includes(creation)) invalid();
  let index = 0;
  function expectController(operation) {
    const row = events[index++];
    if (row?.scope !== 'controller' || row.operation !== operation) invalid();
  }
  const managers = [];
  let priorReadback;
  for (const [i, slot] of ['A', 'B'].entries()) {
    const scope = 'lab-' + slot;
    const item = report.pair[i], login = report.managerAuthentication[i], spec = report.catalogs[scope];
    if (item?.slot !== slot || item.created !== true || item.restored !== true || item.stopped !== true
        || login?.scope !== scope || login.signedIn !== true || login.logout !== 'confirmed'
        || !Number.isSafeInteger(spec?.visible) || spec.visible <= 0 || spec.visible !== spec.matched
        || !Number.isSafeInteger(spec.declaredParameters) || spec.declaredParameters < 0
        || spec.declaredParameters !== spec.matchedParameters
        || !isDeepStrictEqual(spec.changed, []) || !isDeepStrictEqual(spec.missing, [])) invalid();
    if (!resumed || i !== 0) {
      expectController(creation);
      if (events[index]?.operation === 'ADSModule/StartInstance') expectController('ADSModule/StartInstance');
    }
    expectController('ADSModule/ManageInstance');
    const operations = [];
    while (events[index]?.scope === scope) operations.push(events[index++].operation);
    expectController('ADSModule/StopInstance');
    const legacy = ['Core/Login', 'Core/GetModuleInfo', 'Core/GetAPISpec', 'Core/GetStatus',
      'FileManagerPlugin/GetDirectoryListing', 'FileManagerPlugin/CreateDirectory',
      'FileManagerPlugin/WriteFileChunk', 'FileManagerPlugin/ReadFileChunk',
      'FileManagerPlugin/RenameFile', 'FileManagerPlugin/ReadFileChunk',
      'FileManagerPlugin/WriteFileChunk', 'FileManagerPlugin/ReadFileChunk', 'FileManagerPlugin/ReadFileChunk',
      'FileManagerPlugin/RenameFile', 'FileManagerPlugin/RenameFile',
      'FileManagerPlugin/ReadFileChunk', 'FileManagerPlugin/ReadFileChunk', 'Core/GetStatus', 'Core/Logout'];
    // New pairs read the source bytes immediately before each of the three
    // renames. Accept historical pairs only when both managers agree on the
    // exact original sequence. Neither format allows extra client calls.
    const checked = legacy.flatMap(op => op === 'FileManagerPlugin/RenameFile'
      ? ['FileManagerPlugin/ReadFileChunk', op] : [op]);
    const actual = operations.filter(sensitive);
    const readback = isDeepStrictEqual(actual, checked.filter(sensitive));
    if (i && priorReadback !== readback) invalid();
    priorReadback = readback;
    const required = readback ? checked : legacy;
    let next = 0;
    for (const op of operations) {
      if (op.startsWith('ADSModule/')) invalid();
      if (op === required[next]) next++;
    }
    const checksum = operations.includes('FileManagerPlugin/CalculateFileMD5Sum');
    if (next !== required.length || operations[0] !== 'Core/Login' || operations.at(-1) !== 'Core/Logout'
      || !isDeepStrictEqual(actual, required.filter(sensitive))
        || checksum !== (item.checksum === true)) invalid();
    managers.push({ scope, visible: spec.visible, succeeded: new Set(operations).size, checksum });
  }
  if (index !== events.length) invalid();
  return { confirmed: true, managers };
}

// Use the same checks before a fresh deployment and in the offline batch review.
export function restartValidator(digest, controller, published) {
  const invalid = () => { throw new Error('Expected matching Minecraft manager reports with verified restarts, persistence and shutdown.'); };
  return function validateRestart(report, exception) {
    const delayed = exception === 'delayed-backup';
    const waiting = exception === 'agreement';
    const result = report?.recheck;
    if (!['A', 'B'].includes(result?.slot) || result.sourceSHA256 !== digest
        || result.started !== true || result.persisted !== true || result.stopped !== true
        || report.mode !== 'execute' || report.requireFullCatalog !== true || report.success !== !exception
        || (!exception && report.failure) || report.reportError || report.pair || report.resumption
        || report.pendingTasks !== 0 || report.execution?.failed !== (delayed || waiting ? 1 : 0) || report.execution.skipped !== 0) invalid();
    const scope = 'lab-' + result.slot;
    const checked = reviewControllerReports([report], controller, published);
    if (checked.failed.length || checked.unconfirmed.length || checked.skipped.length
        || !isDeepStrictEqual(report.managerAuthentication, [{ scope, signedIn: true, logout: 'confirmed' }])
        || report.checks.some(row => !['controller', scope].includes(row.scope) || row.skipped
          || ((row.ok !== true || row.failure || row.confirmed === false) &&
            !(delayed && row.scope === scope && row.operation === 'LocalFileBackupPlugin/TakeBackup') &&
            !(waiting && row.scope === scope && row.operation === 'Core/Start')))) invalid();
    const events = report.checks.filter(row => row.scope !== 'controller' || row.operation !== 'ADSModule/GetInstances');
    const local = events.filter(row => row.scope === scope);
    const polls = events.filter(row => row.scope === 'controller' && row.operation === 'Core/GetTasks').length;
    if (polls < 1 || polls > 11) invalid();
    const expected = [
      ...['Core/Login', 'Core/GetModuleInfo', 'Core/GetAPISpec', 'ADSModule/GetInstance',
        ...Array(polls).fill('Core/GetTasks'), 'ADSModule/StartInstance', 'ADSModule/ManageInstance']
        .map(name => 'controller ' + name),
      ...local.flatMap(row => result.exercise === 'diagnostics' && row.operation === 'Core/GetDiagnosticsInfo'
        ? ['controller ADSModule/GetInstanceLiveSettings', scope + ' ' + row.operation] : [scope + ' ' + row.operation]),
      'controller ADSModule/StopInstance', 'controller Core/Logout',
    ];
    if (!isDeepStrictEqual(events.map(row => row.scope + ' ' + row.operation), expected)) invalid();
    for (const transition of ['ADSModule/StartInstance', 'ADSModule/StopInstance']) {
      const index = report.checks.findIndex(row => row.scope === 'controller' && row.operation === transition);
      if (report.checks[index - 1]?.operation !== 'ADSModule/GetInstances'
          || report.checks[index + 1]?.operation !== 'ADSModule/GetInstances') invalid();
    }
    return local;
  };
}

export function matchesManagerCatalog(spec, minecraft, version, size) {
  return spec?.version === version && spec.visible === minecraft.declared && spec.matched === minecraft.matched &&
    spec.declaredParameters === minecraft.declaredParameters && spec.matchedParameters === minecraft.matchedParameters &&
    spec.minecraft28?.matched === size && spec.minecraft28.visible === size && spec.minecraft28.total === size &&
    isDeepStrictEqual(spec.overrides, minecraft.overrides) && isDeepStrictEqual(spec.changed, []) && isDeepStrictEqual(spec.missing, []);
}

// Count actual, successful requests on both Minecraft managers. Rechecks
// can add evidence to their own slot only after a verified manager restart.
export function reviewMinecraftPair(pair, rechecks, controller, published, minecraft, live, original, storage, games, resources, recovery, maintenance, deployments, syncChecks, settings, files, exits, sleeps, integrity, { intervals, tasks, events, folders, audit, histories, players, scores, immediate } = {}) {
  const pairReview = reviewLabPair(pair, controller, published, original);
  const invalid = () => { throw new Error('Expected matching Minecraft manager reports with verified restarts, persistence and shutdown.'); };
  const known = new Set([...live.successful, ...live.declined, ...live.unverified]);
  const methods = new Map([['lab-A', new Set()], ['lab-B', new Set()]]);
  const observed = new Set();
  function recordScope(report, scope, delayed = false) {
    const spec = report.catalogs?.[scope];
    const names = methods.get(scope);
    if (!names || !matchesManagerCatalog(spec, minecraft, live.version, known.size)) invalid();
    for (const row of report.checks.filter(row => row.scope === scope && !row.skipped)) {
      if (!known.has(row.operation) || (row.ok !== true && !(delayed && row.operation === 'LocalFileBackupPlugin/TakeBackup'))) invalid();
      names.add(row.operation);
    }
  }
  for (const scope of methods.keys()) recordScope(pair, scope);
  const digest = createHash('sha256').update(JSON.stringify(pair)).digest('hex');
  const validateRestart = restartValidator(digest, controller, published);
  for (const report of rechecks) {
    const rows = validateRestart(report);
    const { slot, exercise } = report.recheck;
    const expected = ['Core/Login', 'Core/GetModuleInfo', 'Core/GetAPISpec', 'Core/GetStatus',
      'FileManagerPlugin/GetDirectoryListing', 'FileManagerPlugin/GetDirectoryListing',
      'FileManagerPlugin/ReadFileChunk', 'FileManagerPlugin/ReadFileChunk',
      'Core/GetUpdates', 'Core/GetProvisionSpec', 'Core/GetUserList', 'AnalyticsPlugin/GetAnalyticsSummary',
      'Core/GetStatus', 'Core/GetTasks', 'Core/Logout'];
    if (exercise !== undefined || observed.has(slot) || !isDeepStrictEqual(rows.map(row => row.operation), expected)) invalid();
    observed.add(slot);
    recordScope(report, 'lab-' + slot);
  }
  if (observed.size !== 2) invalid();
  if (syncChecks !== undefined) {
    if (!Array.isArray(syncChecks) || !isDeepStrictEqual(syncChecks.map(r => r?.recheck?.slot), ['A', 'B'])) invalid();
    for (const report of syncChecks) {
      validateSyncCalls(validateRestart(report), report.recheck);
      recordScope(report, 'lab-' + report.recheck.slot);
    }
  }
  if (intervals !== undefined) {
    verifyIntervals(intervals, validateRestart);
    for (const report of intervals) recordScope(report, 'lab-' + report.recheck.slot);
  }
  if (immediate !== undefined) {
    verifyImmediate(immediate, validateRestart);
    for (const report of immediate) recordScope(report, 'lab-' + report.recheck.slot);
  }
  if (tasks !== undefined) {
    verifyTasks(tasks, validateRestart);
    for (const report of tasks) recordScope(report, 'lab-' + report.recheck.slot);
  }
  if (events !== undefined) {
    verifyEvents(events, validateRestart);
    for (const report of [...events.changes, ...events.reloads]) recordScope(report, 'lab-' + report.recheck.slot);
  }
  if (players !== undefined) {
    verifyEmptyPlayer(players, validateRestart);
    for (const report of players) recordScope(report, 'lab-' + report.recheck.slot);
  }
  if (histories !== undefined) {
    verifyEmptyHistory(histories, validateRestart);
    for (const report of histories) recordScope(report, 'lab-' + report.recheck.slot);
  }
  if (audit !== undefined) {
    verifyAuditWindow(audit, validateRestart);
    for (const report of audit) recordScope(report, 'lab-' + report.recheck.slot);
  }
  if (folders !== undefined) {
    verifyFolders(folders, validateRestart);
    for (const report of folders) recordScope(report, 'lab-' + report.recheck.slot);
  }
  let storageGroups;
  let laterConfirmed = [], backupPinsVerified = false, transfersVerified = false;
  if (storage !== undefined) {
    const review = verifyStorage(storage, (report, delayed) => validateRestart(report, delayed ? 'delayed-backup' : undefined));
    storageGroups = review.groups;
    laterConfirmed = review.laterConfirmed;
    backupPinsVerified = review.pins;
    transfersVerified = review.transfers;
    for (const [slot, group] of Object.entries(review.groups)) {
      for (const report of Object.values(group)) recordScope(report, 'lab-' + slot, report.success === false);
    }
  }
  const earlierAgreements = [];
  if ((files !== undefined || integrity !== undefined) && (!storageGroups || recovery === undefined)) invalid();
  if ((deployments !== undefined || exits !== undefined || sleeps !== undefined || scores !== undefined) && recovery === undefined) invalid();
  if ((recovery !== undefined || maintenance !== undefined || settings !== undefined) && games === undefined) invalid();
  if (games !== undefined) {
    const review = verifyGame(games, validateRestart);
    if (settings !== undefined) {
      verifyManagerSettings(settings, review.groups, validateRestart);
      for (const report of settings) recordScope(report, 'lab-' + report.recheck.slot);
    }
    if (maintenance !== undefined) {
      const groups = verifyMaintenance(maintenance, review.groups, validateRestart);
      for (const [slot, group] of Object.entries(groups)) {
        for (const report of Object.values(group)) recordScope(report, 'lab-' + slot);
      }
    }
    if (recovery !== undefined) {
      const groups = verifyWorldRecovery(recovery, review.groups, validateRestart);
      if (integrity !== undefined) {
        verifyIntegrityReports(integrity, groups, storageGroups, validateRestart);
        for (const report of integrity) recordScope(report, 'lab-' + report.recheck.slot);
      }
      for (const [exercise, reports] of [['forceexit', exits], ['sleepcycle', sleeps], ['scorepulse', scores]]) {
        if (reports === undefined) continue;
        verifyRestoredExits(reports, groups, validateRestart, exercise);
        for (const report of reports) recordScope(report, 'lab-' + report.recheck.slot);
      }
      if (files !== undefined) {
        verifyManagerFiles(files, review.groups, groups, storageGroups, validateRestart);
        for (const report of files) recordScope(report, 'lab-' + report.recheck.slot);
      }
      if (deployments !== undefined) {
        for (const [exercise, reports] of Object.entries(deployments)) {
          verifyDeployments(reports, groups, validateRestart, exercise);
          for (const report of reports) recordScope(report, 'lab-' + report.recheck.slot);
        }
      }
      for (const [slot, group] of Object.entries(groups)) {
        for (const report of Object.values(group)) recordScope(report, 'lab-' + slot);
      }
    }
    for (const [slot, group] of Object.entries(review.groups)) {
      const scope = 'lab-' + slot;
      for (const report of Object.values(group)) recordScope(report, scope);
      if (review.earlier[slot].boot) {
        const previous = review.earlier[slot].boot;
        // Only the verified agreement from this earlier run can contribute.
        // The unconfirmed start is never counted.
        recordScope({ catalogs: previous.catalogs, checks: previous.checks.filter(c => c.operation === 'MinecraftModule/AcceptEULA') }, scope);
        earlierAgreements.push(scope);
      }
    }
  }
  if (resources !== undefined) {
    const groups = verifyResources(resources, validateRestart);
    for (const [slot, group] of Object.entries(groups)) {
      for (const report of Object.values(group)) recordScope(report, 'lab-' + slot);
    }
  }
  const successful = [...methods.get('lab-A')].filter(name => methods.get('lab-B').has(name)).sort();
  const newSuccesses = successful.filter(name => !live.successful.includes(name));
  const missingSuccesses = live.successful.filter(name => !successful.includes(name));
  return { pairReview, managerReview: {
    managers: [...methods].map(([scope, names]) => ({ scope, restarted: observed.has(scope.slice(-1)), succeeded: names.size })),
    succeededOnBoth: successful.length, successful, newSuccesses, missingSuccesses,
    ...(syncChecks && { syncVerified: true }),
    ...(integrity && { integrityVerified: true }),
    ...(intervals && { intervalsVerified: true }),
    ...(tasks && { tasksVerified: true }),
    ...(events && { eventsVerified: true }),
    ...(players && { playerVerified: true }),
    ...(histories && { historyVerified: true }),
    ...(audit && { auditVerified: true }),
    ...(folders && { foldersVerified: true }),
    ...(exits && { exitsVerified: true }),
    ...(sleeps && { sleepVerified: true }),
    ...(scores && { scoreVerified: true }),
    ...(immediate && { immediateVerified: true }),
    ...(files && { filesVerified: true }),
    ...(settings && { settingsVerified: true }),
    storageVerified: storage !== undefined, backupPinsVerified, transfersVerified, laterConfirmed, gameVerified: games !== undefined, earlierAgreements,
    resourcesVerified: resources !== undefined, recoveryVerified: recovery !== undefined, maintenanceVerified: maintenance !== undefined,
    matchesSelectedStages: !newSuccesses.length && missingSuccesses.every(name =>
      (storage === undefined && storageOnly.has(name)) || (!backupPinsVerified && name === pinOperation) ||
      (!transfersVerified && transferOnly.has(name)) || games === undefined && gameOnly.has(name) ||
      resources === undefined && resourceOnly.has(name) || maintenance === undefined && maintenanceOnly.has(name) ||
      settings === undefined && settingsOnly.has(name) || files === undefined && fileOnly.has(name) ||
      players === undefined && name === playerOperation ||
      histories === undefined && name === historyOperation || audit === undefined && name === auditOperation ||
      folders === undefined && name === folderOperation || events === undefined && name === eventOperation ||
      intervals === undefined && intervalOnly.has(name) || tasks === undefined && taskOnly.has(name) ||
      scores === undefined && immediate === undefined && name === immediateOperation ||
      exits === undefined && name === exitOperation || sleeps === undefined && name === sleepOperation),
    matchesRecordedSuccesses: !newSuccesses.length && !missingSuccesses.length,
  } };
}

function compareSignature(item, contract, expected) {
  const issues = [];
  let matches = 0;
  if (item.returns !== contract.ReturnTypeName) issues.push('return type');
  if (item.isComplexType !== undefined && contract.IsComplexType !== undefined && item.isComplexType !== contract.IsComplexType) {
    issues.push('IsComplexType');
  }
  const actual = new Map(item.parameters.map(p => [p.name, p]));
  for (const p of expected) {
    const field = actual.get(p.name);
    if (!field) { issues.push(p.name + ' missing locally'); continue; }
    const changes = [];
    if (p.type !== field.type) changes.push('type');
    if (p.optional !== field.optional) changes.push('optional');
    if (!isDeepStrictEqual(p.values, field.values)) changes.push('enum');
    if (changes.length) issues.push(p.name + ' changed ' + changes.join(', '));
    else matches++;
    actual.delete(p.name);
  }
  for (const name of actual.keys()) issues.push(name + ' only in local binding');
  return { issues, matches };
}

/** Compare the surface visible to this caller. Never invoke a method or write an export. */
export function compareAmpContracts(specification, { bundledOnly = false } = {}) {
  if (!record(specification)) throw new Error('Invalid AMP specification.');
  const profiles = AMP_CONTRACT_PROFILES.filter(p => p !== 'bundled');
  // Eight signatures are shared by the newer controller and manager.
  // Attribute them to the observed module when both profiles match.
  if (specification.MinecraftModule && !specification.ADSModule) profiles.reverse();
  const all = new Set();
  const matched = [];
  const missing = [];
  const changed = [];
  const differences = {};
  const overrides = {};
  const byModule = {};
  const counts = { read: 0, restricted: 0, write: 0, client: 0 };
  const byName = (a, b) => a.name.localeCompare(b.name, 'en');
  let declaredParameters = 0;
  let matchedParameters = 0;
  for (const [group, methods] of Object.entries(specification)) {
    if (!identifier(group) || !record(methods)) throw new Error('Invalid AMP module structure.');
    const summary = { matched: 0, declared: Object.keys(methods).length, mcpExecutable: 0, clientOnly: 0 };
    byModule[group] = summary;
    for (const [method, contract] of Object.entries(methods)) {
      if (!identifier(method) || !record(contract) || typeof contract.ReturnTypeName !== 'string' || !contract.ReturnTypeName.trim()
          || !Array.isArray(contract.Parameters) || (contract.IsComplexType != null && typeof contract.IsComplexType !== 'boolean')) {
        throw new Error('Invalid AMP method declaration.');
      }
      const operation = group + '/' + method;
      all.add(operation);
      const seen = new Set();
      const expected = contract.Parameters.map(p => {
        if (!record(p) || typeof p.Name !== 'string' || !identifier(p.Name) || seen.has(p.Name) || typeof p.Optional !== 'boolean'
            || typeof p.TypeName !== 'string' || !p.TypeName.trim() || (p.ParamEnumValues != null && (!record(p.ParamEnumValues)
            || !Object.values(p.ParamEnumValues).every(Number.isSafeInteger)))) throw new Error('Invalid parameter declaration for ' + operation);
        seen.add(p.Name);
        return { name: p.Name, type: p.TypeName, optional: p.Optional, ...(p.ParamEnumValues ? { values: p.ParamEnumValues } : {}) };
      }).sort(byName);
      declaredParameters += expected.length;
      const item = catalog.get(operation);
      if (!item || typeof client.api[group]?.[method] !== 'function' || schemas.some(schema => !schema.includes(operation))) {
        missing.push(operation);
        continue;
      }
      let match = compareSignature(item, contract, expected);
      if (match.issues.length && !bundledOnly && AMP_REVISED_OPERATIONS.includes(operation)) {
        for (const profile of profiles) {
          const other = compareSignature(ampOperationInfo(operation, profile), contract, expected);
          // A partial match cannot hide drift. Only an exact supported signature counts.
          if (!other.issues.length && typeof client.apiFor(profile)[group]?.[method] === 'function') {
            overrides[operation] = profile;
            match = other;
            break;
          }
        }
      }
      matchedParameters += match.matches;
      if (match.issues.length) {
        changed.push(operation);
        differences[operation] = match.issues;
        continue;
      }
      const { access } = nativePolicy(operation);
      counts[access]++;
      summary.matched++;
      if (access === 'client') summary.clientOnly++; else summary.mcpExecutable++;
      matched.push(operation);
    }
  }
  if (!all.size) throw new Error('The specification contains no operations.');
  const additional = AMP_OPERATIONS.filter(name => !all.has(name));
  return {
    declared: all.size, matched: matched.length, percent: Number((matched.length * 100 / all.size).toFixed(2)),
    declaredParameters, matchedParameters, mcpExecutable: matched.length - counts.client,
    access: counts, byModule, missing, changed, differences, overrides, additional,
  };
}
