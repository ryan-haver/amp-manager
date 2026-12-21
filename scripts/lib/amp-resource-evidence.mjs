// Confirm the full, ordered pair of inventory and store receipts. Only
// identities from earlier verified manager restarts can contribute.
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';

const store = ['GetAvailableStores', 'GetStoreFilterKeys', 'GetStoreFilterSelections', 'GetStoreFilterValues',
  'GetStoreCategories', 'GetStoreEntriesForCategory', 'SearchStore', 'GetStoreEntry'].map(op => 'StorePlugin/' + op);
const ports = 'Core/GetPortSummaries';
export const resourceOnly = new Set([...store, ports]);
const list = 'FileManagerPlugin/GetDirectoryListing', read = 'FileManagerPlugin/ReadFileChunk';
const persistence = ['Core/GetStatus', list, list, read, read];
const before = ['Core/Login', 'Core/GetModuleInfo', 'Core/GetAPISpec', ...persistence, 'Core/GetStatus', 'Core/GetTasks'];
const after = [...persistence, 'Core/GetStatus', 'Core/GetTasks', 'Core/Logout'];
const inventories = [store[0], ports, list, read, 'Core/GetScheduleData'];
const positive = n => Number.isSafeInteger(n) && n > 0;
const count = n => Number.isSafeInteger(n) && n >= 0;

function requireEvidence(verified) {
  if (!verified) throw new Error('Expected verified manager inventory and store receipts on both slots.');
}

export function verifyResources(reports, validateRestart) {
  const groups = { A: {}, B: {} };
  for (const report of reports) {
    const row = report?.recheck;
    requireEvidence(row?.originalsIntact === true && ['A', 'B'].includes(row.slot) &&
      ['resources', 'store'].includes(row.exercise) && !Object.hasOwn(groups[row.slot], row.exercise));
    const checks = validateRestart(report);
    const inventory = row.exercise === 'resources';
    const expected = [...before, ...(inventory ? inventories : store), ...after];
    requireEvidence(isDeepStrictEqual(checks.map(c => c.operation), expected));
    for (const check of checks) {
      if (check.operation === store.at(-1)) requireEvidence(check.acknowledged === true && check.confirmed === true);
      else requireEvidence(check.acknowledged === undefined && check.confirmed === undefined);
    }
    groups[row.slot][row.exercise] = report;
  }
  for (const group of Object.values(groups)) {
    const inventory = group.resources?.recheck.resources;
    const result = group.store?.recheck.store;
    requireEvidence(inventory?.configured === true && inventory.matchedPort === true && positive(inventory.endpoints)
      && positive(inventory.summaries) && positive(inventory.stores) && positive(inventory.usable)
      && inventory.usable <= inventory.stores && result?.available === inventory.stores);
    requireEvidence(result.provider === 'Modrinth' && positive(result.keys) && count(result.selections) &&
      count(result.values) && positive(result.categories) && count(result.entries) && result.entries <= 3 &&
      count(result.hits) && result.hits <= 3 && result.hits + result.entries > 0 && result.entryVerified === true);
  }
  return groups;
}

// Only verify version changes following a proven game installation. In
// particular, a catalog match or acknowledged refresh alone is insufficient.
const diagnosticReads = ['Core/GetDiagnosticsInfo', 'Core/GetStructuredDiagnostics'];
const refreshes = ['MinecraftModule/RefreshVersionLists', 'Core/RefreshSettingValueList', 'MinecraftModule/RefreshVersionListsIfStale'];
const pause = ['Core/Suspend', 'Core/Resume'];
export const maintenanceOnly = new Set([...diagnosticReads, ...refreshes, ...pause]);

export function verifyMaintenance(reports, games, validateRestart) {
  const groups = { A: {}, B: {} };
  for (const report of reports) {
    const row = report?.recheck;
    requireEvidence(row?.originalsIntact === true && ['A', 'B'].includes(row.slot) &&
      ['diagnostics', 'versions', 'pause'].includes(row.exercise) && !Object.hasOwn(groups[row.slot], row.exercise));
    groups[row.slot][row.exercise] = report;
  }
  for (const [slot, group] of Object.entries(groups)) {
    requireEvidence(group.diagnostics && group.versions && group.pause);
    const first = validateRestart(group.diagnostics);
    const data = group.diagnostics.recheck.diagnostics;
    requireEvidence(isDeepStrictEqual(first.map(c => c.operation), [...before, ...diagnosticReads, ...after]) &&
      data && ['text', 'structured', 'liveSettings'].every(field => positive(data[field])));
    const row = group.versions.recheck;
    const second = validateRestart(group.versions);
    const proof = Object.fromEntries(Object.entries(games[slot]).map(([step, value]) =>
      [step, createHash('sha256').update(JSON.stringify(value)).digest('hex')]));
    requireEvidence(isDeepStrictEqual(row.gameProof, proof) && row.versionRetained === true && row.worldVerified === true &&
      row.packageVerified === true && row.existingWorld === true && row.gameVersion === games[slot].install.recheck.gameVersion &&
      row.allowlistEnabled === true && row.allowlistEnforced === true && row.onlineMode === true && row.eulaFile === true &&
      ['before', 'minecraft', 'settings', 'ifStale'].every(field => positive(row.versions?.[field])));
    const calls = second.map(c => c.operation);
    const fixed = ['Core/GetConfigs', 'FileManagerPlugin/CalculateFileMD5Sum', 'Core/GetConfig'];
    const permit = new Set(['Core/GetStatus', 'Core/GetTasks', 'Core/GetUserList', read, list]);
    const changes = calls.slice(8, -8).filter(name => !permit.has(name));
    requireEvidence(isDeepStrictEqual(calls.slice(0, 8), before.slice(0, 8)) && isDeepStrictEqual(calls.slice(-8), after) &&
      isDeepStrictEqual(changes, [...fixed, 'Core/GetConfig', ...refreshes.flatMap(op => [op, 'Core/GetConfig']), ...fixed]));
    requireEvidence(second.filter(c => refreshes.includes(c.operation)).every(c => c.acknowledged === true && c.confirmed === true));

    const third = validateRestart(group.pause);
    const details = group.pause.recheck;
    requireEvidence(isDeepStrictEqual(details.gameProof, proof) && details.suspension?.initialIdle === true &&
      details.suspension.suspended === true && details.suspension.resumed === true &&
      details.gameVersion === games[slot].install.recheck.gameVersion && details.packageVerified === true &&
      details.worldVerified === true && details.eulaFile === true && details.onlineMode === true &&
      details.allowlistEnabled === true && details.allowlistEnforced === true && details.existingWorld === true);
    const steps = third.map(c => c.operation);
    const info = 'Core/GetModuleInfo';
    requireEvidence(isDeepStrictEqual(steps.slice(0, 8), before.slice(0, 8)) && isDeepStrictEqual(steps.slice(-8), after) &&
      isDeepStrictEqual(steps.slice(8, -8).filter(op => !permit.has(op) && op !== info), [...fixed, ...pause, ...fixed]) &&
      steps.slice(steps.indexOf(pause[0]), steps.indexOf(pause[1])).includes(info) &&
      steps.slice(steps.indexOf(pause[1]), -8).includes(info) &&
      third.filter(c => pause.includes(c.operation)).every(c => c.acknowledged === true && c.confirmed === true));
  }
  return groups;
}

// The three optional manager checks run under independent restart leases.
// Match the ordered reads around *each* confirmed change, not just a set of
// successful operation names. The unconfirmed preference is never a success.
export const settingsEvents = {
  settingscache: ['settings-refresh-requested', 'settings-source-verified'],
  storefilters: ['store-filter-requested', 'store-filter-verified', 'store-filter-restore-requested', 'store-filter-restored'],
  scheduleplan: ['schedule-reviewed'],
};
const refresh = 'Core/RefreshSettingsSourceCache';
const interval = 'Core/GetTimeIntervalTrigger';
const selection = 'StorePlugin/GetStoreFilterSelections', setFilter = 'StorePlugin/SetStoreFilterSelections';
export const settingsOnly = new Set([refresh, setFilter, interval]);
const idle = ['Core/GetStatus', 'Core/GetTasks', 'Core/GetUserList'];
const inventory = ['Core/GetSettingsSpec', 'Core/GetScheduleData'];
const filters = [...idle, store[0], store[1], selection, store[3], ...idle, selection,
  setFilter, selection, selection, ...idle, selection, setFilter, selection, ...idle, selection];

export function requireOrdered(checks, names, confirmed = settingsOnly) {
  requireEvidence(isDeepStrictEqual(checks.map(row => row.operation), [...before.slice(0, 8), ...names, ...after]));
  for (const check of checks) {
    if (confirmed.has(check.operation)) requireEvidence(check.acknowledged === true && check.confirmed === true);
    else requireEvidence(check.acknowledged === undefined && check.confirmed === undefined);
  }
}

// Both bounded reads must be confirmed separately, with a fresh idle
// check before each. Extra proof fields (including player data) fail review.
function verifyEmptyReads(reports, validateRestart, operation, exercise, field, expected) {
  requireEvidence(Array.isArray(reports) && isDeepStrictEqual(reports.map(r => r?.recheck?.slot), ['A', 'B']));
  const page = [...idle, operation];
  for (const report of reports) {
    const row = report.recheck;
    requireEvidence(row.exercise === exercise && row.originalsIntact === true &&
      isDeepStrictEqual(row[field], expected));
    requireOrdered(validateRestart(report), [...page, ...page], new Set([operation]));
  }
}

export const auditOperation = 'Core/GetAuditLogEntries';
export function verifyAuditWindow(reports, validateRestart) {
  verifyEmptyReads(reports, validateRestart, auditOperation, 'auditwindow', 'auditWindow', { emptyPages: 2 });
}

export const playerOperation = 'Core/GetUserInfo';
export function verifyEmptyPlayer(reports, validateRestart) {
  verifyEmptyReads(reports, validateRestart, playerOperation, 'emptyplayer', 'emptyPlayer',
    { checked: 2, explicitNull: true, verified: true });
}

export const historyOperation = 'AnalyticsPlugin/GetUserDetails';
export function verifyEmptyHistory(reports, validateRestart) {
  verifyEmptyReads(reports, validateRestart, historyOperation, 'emptyhistory', 'emptyHistory',
    { checked: 2, explicitNull: true, verified: true });
}

export function verifiedWorldCalls(checks, row, proof, version) {
  requireEvidence(isDeepStrictEqual(row.gameProof, proof) && row.gameVersion === version &&
    ['worldVerified', 'packageVerified', 'existingWorld', 'allowlistEnabled', 'allowlistEnforced', 'onlineMode', 'eulaFile']
      .every(field => row[field] === true) && positive(row.worldBytes));
  // The two launch files are mandatory. The optional empty player lists
  // each contribute a read when a nonempty file exists.
  const launchReads = checks.slice(16).findIndex(check => check.operation !== read);
  requireEvidence(launchReads >= 2 && launchReads <= 4);
  return [...idle, 'Core/GetConfigs', list, 'FileManagerPlugin/CalculateFileMD5Sum', 'Core/GetConfig',
    list, ...Array(launchReads).fill(read), list, list, read, 'Core/GetUserList', 'Core/GetStatus'];
}

function verifyCache(checks, row, games) {
  const data = row.settingsCache;
  const proof = Object.fromEntries(Object.entries(games).map(([step, report]) =>
    [step, createHash('sha256').update(JSON.stringify(report)).digest('hex')]));
  const world = verifiedWorldCalls(checks, row, proof, games.install.recheck.gameVersion);
  requireEvidence(positive(data?.before) && data.after === data.before && data.retained === true &&
    data.refreshed === true && data.schedulesIntact === true);
  requireOrdered(checks, [...world, ...inventory, ...idle, refresh, ...idle, ...inventory, ...world]);
}

function verifySchedule(checks, row, snapshot) {
  const summary = row.schedulePlan;
  requireEvidence(row.scheduleReviewed === true && summary && snapshot &&
    ['configured', 'active', 'unknown', 'attached', 'intervals', 'inspected'].every(k => count(summary[k])) &&
    summary.configured === (summary.counts?.PopulatedTriggers ?? summary.counts?.Triggers ?? summary.counts?.triggers) &&
    summary.active + summary.unknown <= summary.configured && summary.intervals <= summary.configured &&
    summary.inspected === (summary.intervals === 1 ? 1 : 0) &&
    isDeepStrictEqual(summary.counts, snapshot.counts) && isDeepStrictEqual(summary.fields, snapshot.fields));
  if (summary.inspected) requireEvidence(['Id', 'TriggerId', 'id'].some(k => summary.detailFields?.[k] === 'string'));
  requireOrdered(checks, [...idle, 'Core/GetScheduleData', ...(summary.inspected ? [interval, 'Core/GetScheduleData'] : [])]);
}

export function verifyManagerSettings(reports, games, validateRestart) {
  const groups = { A: {}, B: {} };
  for (const report of reports) {
    const row = report?.recheck;
    requireEvidence(row?.originalsIntact === true && ['A', 'B'].includes(row.slot) &&
      Object.hasOwn(settingsEvents, row.exercise) && !Object.hasOwn(groups[row.slot], row.exercise));
    groups[row.slot][row.exercise] = report;
  }
  for (const [slot, group] of Object.entries(groups)) {
    requireEvidence(group.settingscache && group.storefilters && group.scheduleplan);
    const stored = group.storefilters.recheck.storeFilter;
    requireEvidence(stored?.provider === 'Modrinth' && positive(stored.available) && positive(stored.keys) &&
      positive(stored.values) && stored.empty === true && stored.changed === true && stored.restored === true);
    requireOrdered(validateRestart(group.storefilters), filters);
    const cache = group.settingscache.recheck;
    verifyCache(validateRestart(group.settingscache), cache, games[slot]);
    verifySchedule(validateRestart(group.scheduleplan), group.scheduleplan.recheck, cache.settingsCache.schedule);
  }
}
