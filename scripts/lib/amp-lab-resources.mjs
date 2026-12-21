// Inventory and version metadata on the selected manager. Keep store
// identifiers, network addresses, port numbers and schedule content private.
import { isDeepStrictEqual } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { AmpApiError, normalizeAppState } from '@amp-manager/amp-client';
import { find } from './amp-lab-storage.mjs';
import { scheduleCounts } from './amp-lab-schedule.mjs';
import { verifyStoppedWorld } from './amp-lab-world.mjs';
import { invalid } from './amp-evidence.mjs';
import { gamePort, parseEndpoint } from './amp-lab-endpoint.mjs';

// Test the empty page boundary on the verified manager only. Both dates
// predate the disposable managers. Never ask for current activity, accept
// a caller-supplied date or copy entries into the diagnostic report.
export async function checkAuditWindow({ item, stopped, local, result, note }) {
  const proof = result.auditWindow = { emptyPages: 0 };
  for (const Before of ['2000-01-01T00:00:00Z', '1999-12-31T23:59:59Z']) {
    await stopped();
    if ((await local('Core/GetTasks')).length || Object.keys(await local('Core/GetUserList')).length) invalid('game-not-idle');
    await local('Core/GetAuditLogEntries', { Before, Count: 1 }, page => {
      if (!Array.isArray(page) || page.length !== 0) invalid('unexpected-historic-audit-page');
      proof.emptyPages++;
    });
  }
  if (proof.emptyPages !== 2) invalid('audit-window-unconfirmed');
  note('audit-window-verified', item);
}

const usable = value => typeof value === 'string' && /^[a-z0-9][a-z0-9._ +:-]{0,127}$/i.test(value);
const select = (row, keys) => keys.find(k => usable(row?.[k]));
const present = (rows, fields) => fields.filter(field => rows.some(row => row && Object.hasOwn(row, field)));
const storeKeys = ['StoreName', 'Name', 'Identifier', 'StoreId', 'Id', 'ID', 'Key'];
const addressFields = ['Name', 'Port', 'PortNumber', 'IP', 'IPAddress', 'Host', 'Endpoint', 'Protocol', 'Type',
  'DisplayName', 'Application', 'PortType', 'IsPrimary', 'IsListening', 'Listening', 'Description'];

const knownStores = ['Modrinth', 'CurseForge', 'Spigot', 'Paper', 'Hangar', 'Bukkit', 'BukkitDev', 'GitHub'];
const storeLabels = value => knownStores.find(k => typeof value === 'string' && new RegExp('^' + k + '(?:[ _-]?(?:Plugins|Mods|Modpacks|Packs|Store|DataPacks))?$', 'i').test(value));
function inspectStoreNames(row) {
  return { name: storeLabels(row.Name) ?? 'other', id: storeLabels(row.Id) ?? typeof row.Id,
    same: row.Name === row.Id, normalized: String(row.Name).toLowerCase() === String(row.Id).toLowerCase() };
}

function endpointInfo(row, port) {
  const link = row?.Endpoint;
  const text = typeof link === 'string' ? link : '';
  const matched = parseEndpoint(text);
  const display = String(row?.DisplayName ?? '');
  return { matches: Boolean(port && (Number(row?.Port ?? row?.PortNumber) === port || matched?.port === port)),
    mentionsGame: /minecraft|game|java/i.test(display), active: /management|rcon|query|web/i.test(display),
    kind: typeof link, hasPort: Boolean(port && text.includes(String(port))), standard: Boolean(matched),
    any: Boolean(matched && ['0.0.0.0', '[::]', '*'].includes(matched.host)),
    template: /\{\{?ip\}?\}/i.test(text) };
}

async function serverPort(local) {
  const root = await local('FileManagerPlugin/GetDirectoryListing', { Dir: '' });
  const row = find(root, 'server.properties', false, false);
  if (!row) return;
  const bytes = row.SizeBytes ?? row.sizeBytes ?? row.Size;
  if (!Number.isSafeInteger(bytes) || bytes < 1 || bytes > 128 * 1024) return;
  const answer = await local('FileManagerPlugin/ReadFileChunk', { Filename: 'server.properties', Offset: 0, ChunkSize: bytes });
  const data = Buffer.from(answer.Result, 'base64');
  if (data.length !== bytes) invalid('incomplete-game-file');
  return gamePort(data.toString('utf8'));
}

export async function inspectResources(options) {
  const { item, stopped, local, result, note, managerRow } = options;
  await stopped();
  if ((await local('Core/GetTasks')).length) invalid('lab-tasks-need-review');
  const info = result.resources = {};
  const stores = await local('StorePlugin/GetAvailableStores');
  info.stores = stores.length;
  info.identifiers = present(stores, storeKeys);
  info.storeTypes = stores.slice(0, 10).map(inspectStoreNames);
  info.usable = stores.filter(store => select(store, storeKeys)).length;
  const ports = await local('Core/GetPortSummaries');
  const port = await serverPort(local);
  const endpoints = managerRow.ApplicationEndpoints ?? [];
  const matching = rows => port ? rows.filter(r => Number(r?.Port ?? r?.PortNumber) === port) : [];
  info.configured = Boolean(port);
  info.summaries = ports.length;
  info.portFields = present(ports, addressFields);
  info.endpoints = endpoints.length;
  info.endpointFields = present(endpoints, addressFields);
  info.publishing = endpoints.slice(0, 10).map(row => endpointInfo(row, port));
  info.published = info.publishing.filter(row => row.matches).length === 1;
  info.matchedPort = matching(ports).length > 0;
  info.scheduled = scheduleCounts(await local('Core/GetScheduleData'));
  note('resources-reviewed', item);
}

const idFrom = (row, keys) => {
  if (!row || typeof row !== 'object' || Array.isArray(row)) return;
  for (const key of keys) {
    const value = row[key];
    if (usable(value) || (Number.isSafeInteger(value) && value >= 0)) return String(value);
  }
};
const records = page => ['Results', 'Records', 'Data', 'Entries', 'Items', 'Matches', 'Values', 'results', 'records', 'items']
  .map(key => page?.[key]).find(Array.isArray);

async function modrinth(local, info) {
  const stores = await local('StorePlugin/GetAvailableStores');
  info.available = stores.length;
  const chosen = stores.filter(row => storeLabels(row.Name) === 'Modrinth');
  if (chosen.length !== 1) invalid('no-single-available-store');
  const StoreName = chosen[0].Id;
  if (!usable(StoreName)) invalid('store-identifier-unavailable');
  if (storeLabels(StoreName) !== 'Modrinth') invalid('no-single-available-store');
  info.provider = 'Modrinth';
  return (operation, input = {}, verify) => local('StorePlugin/' + operation, { StoreName, ...input }, verify);
}

// Read only identifiers the manager itself advertised. Never echo the
// identifiers or external service results, install anything or refresh data.
export async function readStore(options) {
  const { local, stopped, item, note, result } = options;
  await stopped();
  if ((await local('Core/GetTasks')).length) invalid('lab-tasks-need-review');
  const info = result.store = {};
  const request = await modrinth(local, info);
  const keys = await request('GetStoreFilterKeys');
  info.keys = keys.length;
  const selections = await request('GetStoreFilterSelections');
  info.selections = Object.keys(selections).length;
  const key = keys.find(usable);
  if (key) info.values = (await request('GetStoreFilterValues', { FilterKey: key })).length;
  const categories = await request('GetStoreCategories');
  info.categories = categories.length;
  const categoryKeys = ['CategoryId', 'CategoryID', 'Id', 'ID', 'Key', 'Slug'];
  const category = categories.find(row => idFrom(row, categoryKeys));
  info.categoryFields = present(categories, [...categoryKeys, 'Name', 'CategoryType', 'Type']);
  const entryKeys = ['EntryId', 'EntryID', 'Id', 'ID', 'ProjectID', 'ProjectId', 'Slug', 'Key'];
  const rows = [];
  if (category) {
    const CategoryId = idFrom(category, categoryKeys);
    const CategoryType = idFrom(category, ['CategoryType', 'Type']);
    const list = await request('GetStoreEntriesForCategory', { CategoryId, ...(CategoryType ? { CategoryType } : {}), pageSize: 3 });
    const entries = records(list);
    if (entries) rows.push(...entries);
    info.entries = entries?.length;
  }
  const search = await request('SearchStore', { SearchQuery: 'Minecraft', pageSize: 3 });
  const hits = records(search);
  info.hits = hits?.length;
  if (hits) rows.push(...hits);
  info.entryFields = present(rows, entryKeys);
  const EntryId = rows.map(row => idFrom(row, entryKeys)).find(Boolean);
  if (EntryId) {
    await request('GetStoreEntry', { EntryId }, entry => {
      if (idFrom(entry, entryKeys) !== EntryId) invalid('store-entry-unconfirmed');
      info.entryVerified = true;
    });
  }
  note('store-metadata-verified', item);
}

// Use a single advertised scalar selection on a disposable manager. Skip
// managers with any saved preferences. The initial empty state is restored
// only while two fresh reads still match this exact change. A failed or
// refused call is never replayed, even if cleanup succeeds.
export async function checkStoreFilters({ item, local, stopped, result, note }) {
  const idle = async () => {
    await stopped();
    if ((await local('Core/GetTasks')).length || Object.keys(await local('Core/GetUserList')).length) invalid('game-not-idle');
  };
  await idle();
  const info = result.storeFilter = {};
  const request = await modrinth(local, info);
  const read = () => request('GetStoreFilterSelections');
  const write = (Filters, verify) => request('SetStoreFilterSelections', { Filters }, verify);
  const safe = name => usable(name) && name === name.trim() && !Object.hasOwn(Object.prototype, name);
  const keys = await request('GetStoreFilterKeys');
  info.keys = keys.length;
  const key = keys.find(safe);
  if (!key || keys.filter(k => typeof k === 'string' && k.toLowerCase() === key.toLowerCase()).length !== 1) invalid('no-store-filter-key');
  if (!isDeepStrictEqual(await read(), {})) invalid('existing-store-preference');
  const values = await request('GetStoreFilterValues', { FilterKey: key });
  info.values = values.length;
  const value = values.find(safe);
  if (!value) invalid('no-store-filter-value');
  const selected = { [key]: value };
  await idle();
  if (!isDeepStrictEqual(await read(), {})) invalid('existing-store-preference');
  info.empty = true;
  note('store-filter-requested', item);
  try {
    await write(selected, async () => {
      if (!isDeepStrictEqual(await read(), selected)) invalid('store-filter-unconfirmed');
      info.changed = true;
      note('store-filter-verified', item);
    });
  } finally {
    const current = await read();
    if (isDeepStrictEqual(current, selected)) {
      await idle();
      if (!isDeepStrictEqual(await read(), selected)) invalid('store-preference-changed');
      // Failure to append a journal entry must not strand a verified change.
      let journalError;
      try { note('store-filter-restore-requested', item); }
      catch (error) { journalError = error; }
      await write({}, async () => {
        if (!isDeepStrictEqual(await read(), {})) invalid('store-filter-restore-unconfirmed');
        await idle();
        if (!isDeepStrictEqual(await read(), {})) invalid('store-filter-restore-unconfirmed');
        info.restored = true;
        note('store-filter-restored', item);
      });
      if (journalError) throw journalError;
    } else if (!isDeepStrictEqual(current, {}) || info.changed) invalid('store-preference-changed');
  }
  if (!info.changed || !info.restored) invalid('store-filter-unconfirmed');
}

// Count fields only. The diagnostics and live settings can contain system
// details or private configuration and must never be copied into receipts.
export async function checkDiagnostics({ item, local, stopped, result, note, liveSettings }) {
  await stopped();
  if ((await local('Core/GetTasks')).length) invalid('lab-tasks-need-review');
  const summary = result.diagnostics = {};
  const countFields = data => {
    if (!data || typeof data !== 'object' || Array.isArray(data)) invalid('invalid-manager-diagnostics');
    return Object.keys(data).length;
  };
  summary.liveSettings = countFields(await liveSettings());
  summary.text = countFields(await local('Core/GetDiagnosticsInfo'));
  summary.structured = countFields(await local('Core/GetStructuredDiagnostics'));
  note('diagnostics-checked', item);
}

// Refresh only version choices on the selected game manager. No upgrade,
// setting write, custom URL or alternate game version is allowed.
export async function refreshVersions(options) {
  const { item, note, result, source, local, stopped } = options;
  if (!/^\d+\.\d+(?:\.\d+)?$/.test(source.version)) invalid('game-version-unconfirmed');
  await verifyStoppedWorld(options);
  const Node = 'MinecraftModule.Minecraft.SpecificVersion';
  const selected = source.version + ' (release)';
  const choices = async () => {
    const record = await local('Core/GetConfig', { node: Node });
    if (record.Node !== Node || record.CurrentValue !== selected ||
        record.EnumValues?.[selected] !== selected) invalid('game-version-mismatch');
    return Object.keys(record.EnumValues).length;
  };
  const outcomes = result.versions = { before: await choices() };
  const verify = async field => {
    for (let i = 0; i < 31; i++) {
      if (!(await local('Core/GetTasks')).length) {
        await stopped();
        outcomes[field] = await choices();
        return;
      }
      if (i < 30) await delay(1000);
    }
    invalid('game-not-idle');
  };
  await stopped();
  if ((await local('Core/GetTasks')).length) invalid('game-not-idle');
  note('version-refresh-requested', item);
  await local('MinecraftModule/RefreshVersionLists', {}, () => verify('minecraft'));
  await local('Core/RefreshSettingValueList', { Node }, () => verify('settings'));
  try {
    await local('MinecraftModule/RefreshVersionListsIfStale', {}, () => verify('ifStale'));
  } catch (error) {
    if (error instanceof AmpApiError && Number.isInteger(error.statusCode)) {
      outcomes.status = error.statusCode;
      outcomes.taskContractRejected = error.message === 'Invalid Task response on MinecraftModule/RefreshVersionListsIfStale';
    }
    throw error;
  }
  await verifyStoppedWorld(options);
  result.versionRetained = true;
  note('installed-release-retained', item);
}

// Exercise only the currently authenticated, idle manager. A suspended game
// cannot use the ordinary stopped() guard until it has been resumed.
export async function checkSuspension(options) {
  const { item, local, note, result, managerRow } = options;
  await verifyStoppedWorld(options);
  const flags = result.suspension = {};
  async function readState() {
    const row = await managerRow();
    const status = await local('Core/GetStatus');
    const info = await local('Core/GetModuleInfo');
    if ((info.InstanceID ?? info.InstanceId)?.toLowerCase() !== item.id) invalid('unverified-manager-id');
    const state = normalizeAppState(status.State ?? status.AppState ?? status.state ?? status.appState);
    const fields = [status, info, row].flatMap(r => [r.Suspended, r.IsSuspended]).filter(v => v != null);
    if (fields.some(v => typeof v !== 'boolean')) invalid('unverified-manager-state');
    flags.signals = fields.length;
    return { state, suspended: state === 'Suspended' || fields.includes(true) };
  }
  const initial = await readState();
  if (initial.state !== 'Stopped' || initial.suspended || (await local('Core/GetTasks')).length) invalid('game-not-idle');
  flags.initialIdle = true;
  const waitFor = async wanted => {
    for (let attempt = 0; attempt <= 10; attempt++) {
      const { state, suspended } = await readState();
      if (suspended === wanted && (state === 'Stopped' || wanted && state === 'Suspended')) return;
      if (attempt < 10) await delay(500);
    }
    invalid(wanted ? 'game-suspend-unconfirmed' : 'game-resume-unconfirmed');
  };
  let acknowledged = false;
  try {
    note('game-suspend-requested', item);
    await local('Core/Suspend', {}, async () => {
      acknowledged = true;
      await waitFor(true);
      flags.suspended = true;
      note('game-suspended', item);
    });
  } finally {
    const current = await readState();
    if (current.suspended || acknowledged) {
      if (!['Stopped', 'Suspended'].includes(current.state)) invalid('unexpected-game-state');
      try { note('game-resume-requested', item); }
      finally {
        await local('Core/Resume', {}, async () => {
          await waitFor(false);
          flags.resumed = true;
          note('game-resumed', item);
        });
      }
    }
  }
  if (!flags.resumed) invalid('game-resume-unconfirmed');
  await verifyStoppedWorld(options);
}
