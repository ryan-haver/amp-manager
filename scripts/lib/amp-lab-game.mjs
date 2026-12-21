// Only for a disposable Java template pair. Return bounded outcomes and
// selected non-sensitive settings. Never return paths or console output.
import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { normalizeAppState } from '@amp-manager/amp-client';
import { isDeepStrictEqual } from 'node:util';
import { invalid } from './amp-evidence.mjs';
import { acceptedBeforeTimeout, validateGameActions, checkRecoveryCalls } from './amp-game-evidence.mjs';
import { compareAmpContracts, matchesManagerCatalog } from './amp-contracts.mjs';
import { loadSpec, restartCheck } from './amp-lab-catalog.mjs';
import { entry as fileName, linked } from './amp-lab-storage.mjs';

const allowedNode = /^Minecraft(?:Module)?\.[A-Za-z0-9_]{1,32}\.[A-Za-z0-9_]{1,48}$/;
const relevant = /heap|version|jvm|java|memory|whitelist|white_list|player|viewdistance|simulation|online|gametype|servertype|levelname|worldname|eula|serverip|ipbinding|bindip|ipaddress|serverport|autostart|auto(start|update)|sleep|mode|difficulty|spawnprotection|upnp|rconenabled/i;
const sensitive = /auth|password|token|secret|key|credential|account|login|connectionstring|username|remoteaccess|certificate/i;
const fields = ['Node', 'FullName', 'Name', 'SettingNode', 'SettingName', 'FieldName', 'Key', 'CurrentValue', 'Value',
  'Type', 'InputType', 'EnumValues', 'Options', 'Values', 'ReadOnly', 'IsReadOnly', 'Required', 'Category'];

export function gameSettings(spec) {
  const rows = Object.values(spec).flat();
  const seen = fields.filter(k => rows.some(row => Object.hasOwn(row, k)));
  const nodes = new Set();
  for (const row of rows) {
    for (const key of ['Node', 'FullName', 'SettingNode', 'SettingName', 'FieldName', 'Name', 'Key']) {
      const node = row[key];
      if (typeof node === 'string' && allowedNode.test(node) && relevant.test(node) && !sensitive.test(node)) nodes.add(node);
    }
  }
  return { declarations: rows.length, fields: seen, nodes: [...nodes].sort().slice(0, 80) };
}

export async function checkGamePlan({ item, local, stopped, result, note }) {
  await stopped();
  if ((await local('Core/GetTasks')).length) invalid('lab-tasks-need-review');
  const plan = result.gamePlan = gameSettings(await local('Core/GetSettingsSpec'));
  const rows = await local('FileManagerPlugin/GetDirectoryListing', { Dir: '' });
  const names = rows.map(fileName);
  plan.jar = names.some(s => typeof s === 'string' && /\.jar$/i.test(s));
  plan.world = names.some(s => typeof s === 'string' && /^(world|level)(?:$|[._-])/i.test(s));
  plan.eula = names.includes('eula.txt');
  plan.users = Object.keys(await local('Core/GetUserList')).length;
  note('game-settings-reviewed', item);

  // Check the old transfer method separately from the legacy append test.
  const bytes = Buffer.from('amp-manager baseline ' + item.id);
  await local('FileManagerPlugin/GetFileChunk', { Filename: 'amp-manager-' + item.id + '/fixture.txt',
    Position: 0, Length: bytes.length }, chunk => {
    const data = chunk.Base64Data ?? chunk.base64Data ?? chunk.Data ?? chunk.data ?? chunk.Result;
    if (data !== bytes.toString('base64')) invalid('lab-file-content-mismatch');
    result.legacyRead = true;
  });
  note('legacy-read-verified', item);
}

const prefix = 'MinecraftModule.';
const keys = {
  type: 'Minecraft.ServerType', binding: 'Minecraft.ServerIPBinding', world: 'Minecraft.LevelName',
  version: 'Minecraft.SpecificVersion', view: 'Minecraft.ViewDistance', simulation: 'Minecraft.SimulationDistance',
  whitelist: 'Game.Whitelist', enforce: 'Game.EnforceWhitelist', maxPlayers: 'Limits.MaxPlayers',
  sleep: 'Limits.SleepMode', sleepOnStart: 'Limits.SleepOnStart', minimum: 'Java.MinHeapSizeMB', maximum: 'Java.MaxHeapSizeMB',
  java: 'Java.JavaVersion', skipAgreement: 'Minecraft.SkipEULACheck',
};
const nodeName = key => prefix + keys[key];
const safeInt = value => /^\d{1,6}$/.test(String(value)) ? Number(value) : undefined;
const truth = value => typeof value === 'boolean' ? value : typeof value !== 'string' ? undefined :
  /^true$/i.test(value) ? true : /^false$/i.test(value) ? false : undefined;
const safeType = value => /^(?:vanilla|official|minecraft|minecraft java|mojang|standard|paper|spigot|default|normal|latest|release|latest release|auto|automatic|java\d\d?|\d{1,3}(?:\.\d{1,3}){0,2})$/i.test(String(value))
  ? String(value) : value === '' ? 'blank' : 'other';
const kind = value => value === null ? 'null' : Array.isArray(value) ? 'list' : typeof value;
function sanitized(key, raw) {
  if (typeof raw === 'object') return kind(raw);
  const value = String(raw);
  if (key === 'binding') {
    if (['localhost', '127.0.0.1', '::1'].includes(value)) return 'loopback';
    if (['0.0.0.0', '::', '*', ''].includes(value)) return 'any';
    return 'specific';
  }
  if (key === 'world') return value === 'world' ? 'default' : 'other';
  if (['type', 'version', 'java'].includes(key)) return safeType(value);
  return truth(value) ?? safeInt(value) ?? kind(raw);
}

function summarizeSettings(rows) {
  const selected = {};
  for (const key of Object.keys(keys)) {
    const matches = rows.filter(row => row.Node === nodeName(key));
    if (matches.length !== 1) continue;
    const row = matches[0];
    const value = row.CurrentValue;
    const entry = selected[key] = { value: sanitized(key, value), type: kind(value),
      locked: row.ReadOnly === true || row.IsReadOnly === true };
    if (['type', 'binding', 'java', 'version'].includes(key) && row.EnumValues && typeof row.EnumValues === 'object') {
      entry.options = Object.keys(row.EnumValues).length;
      if (key === 'type') {
        entry.selected = safeType(row.EnumValues[value]);
        entry.vanilla = Object.entries(row.EnumValues).filter(([k, v]) => /^(vanilla|official|mojang)$/i.test(k) ||
          /^(vanilla|official|mojang)$/i.test(String(v))).map(([k, v]) => [safeType(k), safeType(v)]);
      }
      if (key === 'binding') entry.loopback = Object.keys(row.EnumValues).includes('127.0.0.1');
    }
  }
  return selected;
}

export async function checkGameConfig({ item, local, stopped, result, note }) {
  await stopped();
  if ((await local('Core/GetTasks')).length) invalid('lab-tasks-need-review');
  const rows = Object.values(await local('Core/GetSettingsSpec')).flat();
  const summary = result.gameConfig = { settings: summarizeSettings(rows) };
  const nodes = Object.keys(summary.settings).map(nodeName);
  if (nodes.length !== Object.keys(keys).length) invalid('game-setting-unavailable');
  const one = await local('Core/GetConfig', { node: nodeName('type') });
  const many = await local('Core/GetConfigs', { nodes });
  summary.singleFields = fields.filter(name => Object.hasOwn(one, name));
  summary.batchFields = fields.filter(name => many.some(row => Object.hasOwn(row, name)));
  summary.entries = many.length;
  summary.same = many.length === nodes.length && nodes.every(name => {
    const select = records => records.filter(row => row.Node === name);
    const [spec] = select(rows);
    const actual = select(many);
    return actual.length === 1 && String(actual[0].CurrentValue) === String(spec.CurrentValue)
      && (name !== nodeName('type') || (one.Node === name && String(one.CurrentValue) === String(spec.CurrentValue)));
  });
  if (!summary.same) invalid('game-settings-disagree');
  const options = await local('Core/GetSettingValues', { SettingNode: nodeName('type'), WithRefresh: false });
  summary.serverTypes = Object.keys(options).length;
  note('game-defaults-reviewed', item);
}

const receiptDigest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const planning = ['gameplan', 'gameconfig'];
const installation = [...planning, 'configure', 'install'];
const releasedWorld = [...installation, 'boot', 'reload'];
const gameSteps = { configure: planning, install: [...planning, 'configure'], boot: installation,
  reload: [...installation, 'boot'], protocol: releasedWorld, worldplan: releasedWorld, versions: releasedWorld, settingscache: releasedWorld, manifest: releasedWorld, pause: releasedWorld, cycle: releasedWorld,
  adslabel: releasedWorld, adsview: releasedWorld, adspause: releasedWorld, recoverview: releasedWorld,
  snapshot: [...releasedWorld, 'worldplan'],
  stageworld: [...releasedWorld, 'worldplan', 'snapshot'],
  playback: [...releasedWorld, 'worldplan', 'snapshot', 'stageworld'],
  backupspace: [...releasedWorld, 'worldplan', 'snapshot', 'stageworld', 'playback'],
  backupcopy: [...releasedWorld, 'worldplan', 'snapshot', 'stageworld', 'playback'],
  integrity: [...releasedWorld, 'worldplan', 'snapshot', 'stageworld', 'playback'],
  scorepulse: [...releasedWorld, 'worldplan', 'snapshot', 'stageworld', 'playback'],
  forceexit: [...releasedWorld, 'worldplan', 'snapshot', 'stageworld', 'playback'],
  sleepcycle: [...releasedWorld, 'worldplan', 'snapshot', 'stageworld', 'playback'],
  deploy: [...releasedWorld, 'worldplan', 'snapshot', 'stageworld', 'playback'],
  deployrunning: [...releasedWorld, 'worldplan', 'snapshot', 'stageworld', 'playback'] };
const badEvidence = () => invalid('invalid-game-evidence');

const completion = {
  gameplan: 'game-settings-reviewed', gameconfig: 'game-defaults-reviewed', configure: 'game-limits-verified',
  install: 'game-install-verified', boot: 'saved-world-verified', reload: 'saved-world-verified',
  worldplan: 'world-inventoried', snapshot: 'save-roundtrip-verified', stageworld: 'world-entry-verified',
  playback: 'entry-world-restored',
};

export function attachGameEvidence(source, flags, read) {
  if (!Object.hasOwn(gameSteps, flags.exercise)) return source;
  const slot = flags.recheck, scope = 'lab-' + slot;
  const proof = source.gameProof = {};
  const restart = restartCheck(source);
  const minecraft = compareAmpContracts(loadSpec('2.8.0.10-minecraft.json'));
  for (const stage of gameSteps[flags.exercise]) {
    const continued = { configure: source.previousConfig, install: source.previousInstall, boot: source.previousAgreement }[stage];
    const { history, saved } = read(stage + '-' + slot + (continued ? '-2' : ''));
    let previous, events;
    try {
      previous = JSON.parse(saved);
      events = history.trimEnd().split('\n').map(line => JSON.parse(line));
      // The same operation ordering, confirmations, limits and readbacks are
      // required to authorize the next stage and to count a completed drill.
      const checks = restart(previous), row = previous.recheck;
      if (releasedWorld.includes(stage)) validateGameActions(checks, row);
      else checkRecoveryCalls(checks, row, stage === 'worldplan' ? row.worldPlan : source.worldPlan);
    } catch { badEvidence(); }
    const row = previous.recheck;
    if (row.slot !== slot || row.exercise !== stage || row.originalsIntact !== true ||
        !isDeepStrictEqual(previous.authentication, { scope: 'controller', signedIn: true, logout: 'confirmed' }) ||
        !matchesManagerCatalog(previous.catalogs[scope], minecraft, '2.8.0.10', 160) ||
        previous.catalogs.controller.version !== '2.8.0.8' ||
        !isDeepStrictEqual(events.at(-1)?.report, previous) || events.slice(0, -1).some(e => e?.slot !== slot) ||
        events.slice(0, 3).map(e => e.event).join(' ') !== 'start-requested manager-started persistence-verified' ||
        events.slice(-4).map(e => e.event).join(' ') !== 'originals-verified stop-requested manager-stopped result' ||
        events.slice(3, -4).filter(e => e.event === completion[stage]).length !== 1) badEvidence();
    if (!planning.includes(stage) && !isDeepStrictEqual(row.gameProof, proof)) badEvidence();
    if (stage === 'configure' && row.previousConfig !== source.previousConfig) badEvidence();
    if (stage === 'install') {
      if (row.previousInstall !== source.previousInstall) badEvidence();
      source.package = row.jar;
      if (row.gameVersion) source.version = row.gameVersion;
    }
    if (stage === 'boot' && (row.previousAgreement !== source.previousAgreement ||
        (source.previousAgreement ? row.agreementRetained !== true : row.agreementAccepted !== true))) badEvidence();
    if (!installation.includes(stage) && row.gameVersion !== source.version) badEvidence();
    if (stage === 'worldplan') {
      source.worldPlan = row.worldPlan;
      source.backupPlan = row.backupPlan;
    }
    if (stage === 'snapshot') source.snapshot = row.snapshot;
    proof[stage] = receiptDigest(previous);
    if (stage === 'install' && source.previousAgreement && !isDeepStrictEqual(proof, source.priorGameProof)) badEvidence();
  }
  return source;
}

const safetySettings = { whitelist: true, enforce: true, maxPlayers: 1, view: 4, simulation: 4, sleep: false };
const isDir = row => row.IsDirectory ?? row.isDirectory;

function validManifest(row) {
  const size = row.SizeBytes ?? row.sizeBytes ?? row.Size;
  return fileName(row) === '__AMPBackupManifest.ampjson' && isDir(row) === false && !linked(row) &&
    Number.isSafeInteger(size) && size > 0 && size <= 4096;
}

async function requireFreshGame(item, local, result) {
  const root = await local('FileManagerPlugin/GetDirectoryListing', { Dir: '' });
  const seen = new Set();
  for (const entry of root) {
    const name = fileName(entry);
    if (typeof name !== 'string' || !/^[a-zA-Z0-9_. -]{1,80}$/.test(name) || name !== name.trim() || ['.', '..'].includes(name)
        || seen.has(name.toLowerCase()) || linked(entry)) invalid('game-layout-changed');
    seen.add(name.toLowerCase());
    if (isDir(entry) === true) {
      if (name === 'amp-manager-' + item.id || name.toLowerCase() === '.trash') continue;
      if ((await local('FileManagerPlugin/GetDirectoryListing', { Dir: name })).length) invalid('game-layout-changed');
    } else if (validManifest(entry)) {
      result.backupManifest = true;
    } else if (isDir(entry) !== false || name !== 'server.properties' ||
        Number(entry.SizeBytes ?? entry.sizeBytes ?? entry.Size) !== 0) invalid('game-layout-changed');
  }
  if (!seen.has('amp-manager-' + item.id.toLowerCase())) invalid('game-layout-changed');
}

function requireOfficial(settings) {
  if (!(settings.type?.selected === 'Official' || settings.type?.value === 'Official') ||
      settings.world?.value !== 'default' || settings.skipAgreement?.value !== false ||
      settings.sleepOnStart?.value !== false || !Number.isSafeInteger(settings.maximum?.value) ||
      settings.maximum.value < 768 || settings.maximum.value > 1536) invalid('unexpected-game-defaults');
}

function requirePrivateGame(settings) {
  requireOfficial(settings);
  for (const [key, value] of Object.entries(safetySettings)) {
    if (settings[key]?.value !== value) invalid('game-settings-unconfirmed');
  }
}

async function readGameSettings(local) {
  const nodes = Object.keys(keys).map(nodeName);
  const rows = await local('Core/GetConfigs', { nodes });
  if (rows.length !== nodes.length || nodes.some(node => rows.filter(row => row.Node === node).length !== 1)) {
    invalid('game-setting-unavailable');
  }
  return summarizeSettings(rows);
}

async function quietGame({ local, stopped }) {
  await stopped();
  if ((await local('Core/GetTasks')).length || Object.keys(await local('Core/GetUserList')).length) invalid('game-not-idle');
}

export async function configureGame(options) {
  const { item, local, note, result, source } = options;
  result.gameProof = source.gameProof;
  await quietGame(options);
  if (source.previousConfig) result.previousConfig = source.previousConfig;
  await requireFreshGame(item, local, result);
  const initial = await readGameSettings(local);
  requireOfficial(initial);
  if (Object.keys(safetySettings).some(k => !initial[k] || initial[k].locked)) invalid('game-setting-locked');
  if (initial.whitelist.value !== false || initial.enforce.value !== false) invalid('unexpected-game-defaults');
  note('game-whitelist-requested', item);
  await local('Core/SetConfig', { node: nodeName('whitelist'), value: 'true' }, async () => {
    const row = await local('Core/GetConfig', { node: nodeName('whitelist') });
    if (row.Node !== nodeName('whitelist') || truth(row.CurrentValue) !== true) invalid('game-settings-unconfirmed');
    result.whitelisted = true;
  });
  note('game-whitelist-verified', item);
  await quietGame(options);
  const data = Object.fromEntries(Object.entries(safetySettings).filter(([key]) => key !== 'whitelist')
    .map(([key, value]) => [nodeName(key), String(value)]));
  note('game-limits-requested', item);
  await local('Core/SetConfigs', { data }, async () => {
    const settings = await readGameSettings(local);
    requirePrivateGame(settings);
    result.configured = true;
  });
  note('game-limits-verified', item);
}

const defaultFiles = new Set(['server.properties', 'whitelist.json', 'ops.json', 'banned-ips.json',
  'banned-players.json', 'usercache.json', 'permissions.json', 'server-icon.png']);

export async function inspectGameLayout(options) {
  const { item, local, note, result } = options;
  await quietGame(options);
  const rows = await local('FileManagerPlugin/GetDirectoryListing', { Dir: '' });
  result.layout = [];
  for (const row of rows) {
    const name = fileName(row);
    const fixture = name === 'amp-manager-' + item.id;
    const recognized = defaultFiles.has(name) || ['.trash', '.Trash', 'config', 'mods', 'plugins', 'backups'].includes(name);
    const desc = { category: fixture ? 'fixture' : recognized ? name : 'other',
      directory: isDir(row) === true, link: linked(row) };
    result.layout.push(desc);
    if (desc.link || fixture || typeof name !== 'string' || !/^[a-zA-Z0-9_. -]{1,80}$/.test(name)
        || name !== name.trim() || name === '.' || name === '..') continue;
    if (desc.directory) {
      desc.entries = (await local('FileManagerPlugin/GetDirectoryListing', { Dir: name })).length;
      continue;
    }
    desc.fields = ['SizeBytes', 'sizeBytes', 'Size', 'FileSize', 'Length'].filter(k => Object.hasOwn(row, k));
    const size = row.SizeBytes ?? row.sizeBytes ?? row.Size;
    desc.bytes = safeInt(size);
    desc.kind = kind(size);
    if (validManifest(row)) desc.category = 'backup-manifest';
    if (!defaultFiles.has(name) || !name.endsWith('.json') || !desc.bytes || desc.bytes > 256) continue;
    const data = await local('FileManagerPlugin/ReadFileChunk', { Filename: name, Offset: 0, ChunkSize: 256 });
    const bytes = Buffer.from(data.Result, 'base64');
    if (bytes.length !== desc.bytes) invalid('incomplete-game-file');
    const text = bytes.toString('utf8').trim();
    desc.emptyList = /^\[\s*\]$/.test(text);
  }
  note('game-layout-reviewed', item);
}

// A preflight rejection before any write can be followed by one new
// attempt. Require a confirmed shutdown and preserve the original receipt.
export function rejectedGameAttempt(source, flags, stage, read) {
  const failure = { configure: 'game-layout-changed', install: 'game-release-unconfirmed' }[stage];
  if (!failure) badEvidence();
  const slot = flags.recheck, scope = 'lab-' + slot;
  const { history, saved } = read(stage + '-' + slot);
  let report, rows;
  try {
    report = JSON.parse(saved);
    rows = history.trimEnd().split('\n').map(line => JSON.parse(line));
  } catch { badEvidence(); }
  const result = report?.recheck;
  const reads = new Set(['Core/Login', 'Core/Logout', 'Core/GetTasks', 'Core/GetStatus', 'Core/GetUserList',
    'Core/GetModuleInfo', 'Core/GetAPISpec', 'FileManagerPlugin/GetDirectoryListing', 'FileManagerPlugin/ReadFileChunk']);
  if (stage === 'install') {
    reads.add('Core/GetConfig');
    reads.add('Core/GetConfigs');
  }
  if (!result || result.sourceSHA256 !== source.sourceSHA256 || result.slot !== slot || result.exercise !== stage ||
      report.success !== false || report.failure !== failure || report.reportError || report.mode !== 'execute' ||
      result.started !== true || result.stopped !== true || result.persisted !== true || result.whitelisted || result.configured ||
      report.authentication?.logout !== 'confirmed' || !isDeepStrictEqual(report.managerAuthentication, [{ scope, signedIn: true, logout: 'confirmed' }]) ||
      !Array.isArray(report.checks) || !report.checks.some(row => row.scope === scope && row.operation === 'FileManagerPlugin/GetDirectoryListing') ||
      !report.checks.every(row => row.ok === true && !row.skipped && !row.failure && row.confirmed !== false &&
        ((row.scope === scope && reads.has(row.operation)) || row.scope === 'controller')) ||
      rows.map(e => e.event).join(' ') !== 'start-requested manager-started persistence-verified stop-requested manager-stopped result' ||
      !isDeepStrictEqual(rows.at(-1).report, report)) invalid('existing-lab-journal');
  try { restartCheck(source)(report, 'preflight'); }
  catch { invalid('existing-lab-journal'); }
  return receiptDigest(report);
}

function appState(raw) {
  return normalizeAppState(raw.State ?? raw.AppState ?? raw.state ?? raw.appState);
}

async function installedJar(local, root) {
  const jars = root.filter(row => /\.jar$/i.test(fileName(row)));
  if (!jars.length) return;
  const [row] = jars;
  const size = row.SizeBytes ?? row.sizeBytes ?? row.Size;
  if (jars.length !== 1 || !/^[a-zA-Z0-9._-]{1,95}\.jar$/i.test(fileName(row)) ||
      isDir(row) !== false || linked(row) || !Number.isSafeInteger(size) ||
      size < 1024 * 1024 || size > 256 * 1024 * 1024) invalid('unexpected-game-package');
  const { Result } = await local('FileManagerPlugin/CalculateFileMD5Sum', { FilePath: fileName(row) });
  if (typeof Result !== 'string' || !/^(?:[a-f0-9]{32}|[a-z0-9+/]{22}==)$/i.test(Result)) invalid('game-package-checksum');
  return { size, fingerprint: receiptDigest([fileName(row), size, Result]) };
}

async function verifyInstallation(options) {
  const { item, local, result, note } = options;
  const states = new Set();
  result.installStates = [];
  for (let i = 0; i < 300; i++) {
    const status = appState(await local('Core/GetStatus'));
    if (!states.has(status)) {
      states.add(status);
      result.installStates.push(status);
    }
    const tasks = await local('Core/GetTasks');
    if (!tasks.length && status === 'Stopped') {
      const root = await local('FileManagerPlugin/GetDirectoryListing', { Dir: '' });
      const jar = await installedJar(local, root);
      if (jar) {
        result.jar = jar;
        result.installed = true;
        note('game-package-verified', item);
        return;
      }
      if (i >= 10) invalid('game-package-missing');
    }
    if (['Failed', 'AwaitingUserInput', 'Suspended', 'Indeterminate', 'Ready'].includes(status)) invalid('unexpected-install-state');
    await delay(2000);
  }
  invalid('game-install-timeout');
}

const releasedVersion = /^(\d{1,3}\.\d{1,3}(?:\.\d{1,3})?) \(release\)$/i;
const compareVersion = (left, right) => {
  const a = left.split('.').map(Number), b = right.split('.').map(Number);
  return b[0] - a[0] || b[1] - a[1] || (b[2] ?? 0) - (a[2] ?? 0);
};

function stableChoices(setting) {
  const releases = [];
  for (const [id, label] of Object.entries(setting.EnumValues ?? {})) {
    const matched = releasedVersion.exec(id);
    if (matched && label === id && Number(matched[1].split('.')[0]) >= 1) releases.push({ id, version: matched[1] });
  }
  return releases.sort((a, b) => compareVersion(a.version, b.version));
}

async function selectedRelease(options) {
  const { item, local, note, result } = options;
  const node = nodeName('version');
  const setting = await local('Core/GetConfig', { node });
  const version = setting.CurrentValue;
  const choice = setting.EnumValues?.[version];
  if (setting.Node !== node || typeof version !== 'string') invalid('game-release-unconfirmed');
  const stable = /^(?:latest[ _.-]?release|latest[ _.-]?stable|stable|release)$/i;
  if (stable.test(version) || (typeof choice === 'string' && stable.test(choice) && !/snapshot/i.test(version))) {
    result.release = 'latest';
    return;
  }
  const releases = stableChoices(setting);
  result.stableReleases = releases.length;
  if (!releases.length) invalid('game-release-unconfirmed');
  if (releases.some(row => row.id === version)) {
    result.release = 'specific';
    result.gameVersion = releases.find(row => row.id === version).version;
    return;
  }
  // AMP can initially select a release candidate. Pick only an explicit
  // numbered stable release from the official version menu on this manager.
  const newest = releases[0];
  if (setting.ReadOnly === true || setting.IsReadOnly === true || choice !== version || !/^[a-z0-9.-]{1,32} \(snapshot\)$/i.test(version)) {
    invalid('game-release-unconfirmed');
  }
  await quietGame(options);
  note('game-version-requested', item);
  await local('Core/SetConfig', { node, value: newest.id }, async () => {
    const selected = await local('Core/GetConfig', { node });
    if (selected.Node !== node || selected.CurrentValue !== newest.id ||
        !stableChoices(selected).some(r => r.id === newest.id)) invalid('game-version-mismatch');
    result.release = 'specific';
    result.gameVersion = newest.version;
    result.pinnedRelease = true;
  });
  note('game-version-verified', item);
}

export async function installGame(options) {
  const { item, local, note, result, source } = options;
  result.gameProof = source.gameProof;
  await quietGame(options);
  await requireFreshGame(item, local, result);
  requirePrivateGame(await readGameSettings(local));
  result.configurationPersisted = true;
  if (source.previousInstall) result.previousInstall = source.previousInstall;
  await selectedRelease(options);
  await quietGame(options);
  note('game-install-requested', item);
  // UpdateApplication is a local game action on the managed session.
  // Never route an update to the controller or update AMP itself.
  await local('Core/UpdateApplication', {}, () => verifyInstallation(options));
  await quietGame(options);
  requirePrivateGame(await readGameSettings(local));
  result.configurationRetained = true;
  note('game-install-verified', item);
}

function versionChoice(setting) {
  const value = setting.CurrentValue;
  const choices = setting.EnumValues ?? {};
  const label = choices[value];
  const display = text => typeof text === 'string' && /^(?=.*(?:latest|release|stable|default|current|official|snapshot|auto|[0-9]))[a-z0-9_ .#@!():+\[\]-]{1,72}$/i.test(text)
    && !sensitive.test(text) ? text : typeof text;
  const versions = stableChoices(setting).map(row => row.version);
  return { current: display(value), label: display(label), choice: Object.hasOwn(choices, value), available: versions.length,
    stable: versions.slice(0, 3), special: Object.entries(choices).filter(([k, v]) =>
      /latest|default|^stable$/i.test(k) || /latest|default|^stable$/i.test(String(v)))
      .slice(0, 6).map(([k, v]) => [display(k), display(v)]) };
}

export async function checkGameRelease(options) {
  const { local, note, item, result } = options;
  await quietGame(options);
  const selected = await local('Core/GetConfig', { node: nodeName('version') });
  if (selected.Node !== nodeName('version')) invalid('game-setting-unavailable');
  result.versionChoice = versionChoice(selected);
  const java = await local('Core/GetConfig', { node: nodeName('java') });
  if (java.Node !== nodeName('java')) invalid('game-setting-unavailable');
  const versions = Object.values(java.EnumValues ?? {}).map(name => /(?:java|jdk|jre|temurin|corretto|graalvm)\D{0,8}(\d{1,2})\b/i.exec(String(name))?.[1]).filter(Boolean);
  result.javaOptions = [...new Set(versions)];
  note('game-release-reviewed', item);
}

export async function verifyInstalledGame(options) {
  const { item, local, result, source } = options;
  if (!source.gameProof?.install || !source.package) badEvidence();
  await quietGame(options);
  requirePrivateGame(await readGameSettings(local));
  const root = await local('FileManagerPlugin/GetDirectoryListing', { Dir: '' });
  if (root.some(row => linked(row) || typeof fileName(row) !== 'string')) invalid('game-layout-changed');
  const jar = await installedJar(local, root);
  if (!jar || !isDeepStrictEqual(jar, source.package)) invalid('game-package-changed');
  result.gameVersion = source.version;
  const version = await local('Core/GetConfig', { node: nodeName('version') });
  if (version.Node !== nodeName('version') || (source.version && version.CurrentValue !== source.version + ' (release)')) {
    invalid('game-version-mismatch');
  }
  result.packageVerified = true;
  return root;
}

export function retainedAgreement(source, slot, read) {
  const { saved, history } = read('boot-' + slot);
  let report, events;
  try {
    report = JSON.parse(saved);
    events = history.trimEnd().split('\n').map(line => JSON.parse(line));
  } catch { badEvidence(); }
  const sequence = 'start-requested manager-started persistence-verified game-start-requested agreement-requested ' +
    'agreement-accepted game-stop-requested game-stopped stop-requested manager-stopped result';
  if (!acceptedBeforeTimeout(report) || report.recheck.slot !== slot || report.recheck.sourceSHA256 !== source.sourceSHA256 ||
      !isDeepStrictEqual(events.at(-1)?.report, report) || events.slice(0, -1).some(e => e.slot !== slot) ||
      events.map(e => e.event).join(' ') !== sequence) invalid('existing-lab-journal');
  try { restartCheck(source)(report, 'agreement'); }
  catch { invalid('existing-lab-journal'); }
  source.previousAgreement = receiptDigest(report);
  source.priorGameProof = report.recheck.gameProof;
}
