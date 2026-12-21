// Strictly scoped to the two new, empty Minecraft managers in this run.
import { createHash, randomUUID } from 'node:crypto';
import { parseEndpoint, privateAddress } from './amp-lab-endpoint.mjs';
import { setTimeout as delay } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import { AmpClient, normalizeAppState } from '@amp-manager/amp-client';
import { acquireInstanceOperation } from '@amp-manager/sync-engine';
import { invalid } from './amp-evidence.mjs';
import { startupProof } from './amp-contracts.mjs';
import { entry, find } from './amp-lab-storage.mjs';

const guid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const key = value => String(value ?? '').trim().toLowerCase();
const isMinecraft = name => /^minecraft(?:module)?$/i.test(name ?? '');
const sameTarget = (row, id) => [row.TargetID, row.TargetId].every(value => value == null || key(value) === id);
const sameId = (row, id) => [row.InstanceID, row.InstanceId].every(value => value == null || key(value) === id);
const loopback = '127.0.0.1';
function selectBinding(parent, flags, preflight) {
  if (!flags['private-panel']) return loopback;
  if (parent.IsRemote !== false || !Array.isArray(parent.AvailableIPs)) invalid('local-target-addresses-required');
  const candidates = [...new Set(parent.AvailableIPs.filter(privateAddress))];
  preflight.privateAddresses = candidates.length;
  if (candidates.length !== 1) invalid('need-one-private-panel-address');
  preflight.panel = 'private-ipv4';
  return candidates[0];
}

export function labOptions(flags) {
  if (!/^[a-zA-Z0-9]{4,10}$/.test(flags.batch ?? '')) invalid('choose-alphanumeric-batch-of-4-to-10-characters');
  if (flags.reconcile || flags.recheck) return [];
  if (flags.target !== undefined && !guid.test(flags.target)) invalid('invalid-ads-target');
  if (flags['java-template']) {
    if (flags['private-panel'] || flags['first-port'] !== undefined) invalid('template-manages-panel');
    return ['A', 'B'].map(slot => ({
      slot, name: 'MMLab' + flags.batch.toUpperCase() + slot + '-' + randomUUID().replaceAll('-', '').slice(0, 12),
    }));
  }
  const port = flags['first-port'] ?? '8280';
  if (!/^\d{4,5}$/.test(port) || Number(port) < 1024 || Number(port) > 65534) invalid('invalid-panel-port-pair');
  return ['A', 'B'].map((slot, i) => ({
    slot, id: randomUUID(), name: 'MMLab' + flags.batch.toUpperCase() + slot, port: Number(port) + i,
  }));
}

function usedPorts(row) {
  if (row.ApplicationEndpoints != null && !Array.isArray(row.ApplicationEndpoints)) invalid('incomplete-ads-inventory');
  return [row.Port, row.SFTPPort, ...(row.ApplicationEndpoints ?? []).flatMap(endpoint =>
    [endpoint?.Port, endpoint?.PortNumber, parseEndpoint(endpoint?.Endpoint)?.port])].map(Number);
}

// Name-only start/stop operations are permitted only after an exact, unique
// name, GUID and target match in a fresh fleet inventory.
export function inventory(rows) {
  const targets = [];
  const all = [];
  const ports = new Map();
  const capacity = new Map();
  const parents = new Map();
  for (const parent of rows) {
    const children = parent?.AvailableInstances ?? parent?.Instances;
    if (!Array.isArray(children)) invalid('unrecognized-ads-inventory');
    // AMP 2.8 returns a numeric Id alongside the target's InstanceId. A child
    // still uses InstanceID. A numeric Id must never become a provisioning route.
    const ids = new Set([parent.InstanceID, parent.InstanceId, parent.TargetID, parent.TargetId, parent.Id]
      .map(key).filter(value => guid.test(value)));
    const [id] = ids;
    if (ids.size !== 1 || targets.includes(id)) invalid('unrecognized-ads-inventory');
    if ((parent.CanCreate !== undefined && typeof parent.CanCreate !== 'boolean')
        || (parent.Disabled !== undefined && typeof parent.Disabled !== 'boolean')) invalid('unrecognized-ads-inventory');
    targets.push(id);
    parents.set(id, parent);
    capacity.set(id, parent.Disabled || parent.CanCreate === false ? 'declined' : parent.CanCreate ? 'accepted' : 'unknown');
    const inUse = new Set([Number(parent.Port)]);
    ports.set(id, inUse);
    for (const row of children) {
      if (!guid.test(row?.InstanceID) || !sameId(row, key(row.InstanceID)) || !key(row?.InstanceName)) invalid('incomplete-ads-inventory');
      for (const port of usedPorts(row)) inUse.add(port);
      all.push({ row, parent: id });
    }
  }
  return { targets, all, ports, capacity, parents };
}

export function validateManagerModule(info, item) {
  if (!isMinecraft(info.ModuleName) || !sameId(info, item.id)) invalid('unexpected-instance-module');
}

export function validateLabDetail(detail, item, target) {
  if (!detail || key(detail.InstanceID ?? detail.InstanceId) !== item.id || !sameId(detail, item.id) ||
      !sameTarget(detail, target) || (detail.InstanceName != null && detail.InstanceName !== item.name)) invalid('lab-detail-mismatch');
}

function matchesRequest(row, { id, name, friendly }) {
  const labels = [name, friendly].filter(Boolean).map(key);
  return (id && [row.InstanceID, row.InstanceId].some(value => key(value) === id))
    || [row.InstanceName, row.FriendlyName].some(value => labels.includes(key(value)));
}

function match(view, item, target) {
  const matches = view.all.filter(({ row }) => matchesRequest(row, item));
  if (!matches.length) return;
  const [{ row, parent }] = matches;
  if (matches.length !== 1 || parent !== target || key(row.InstanceID) !== item.id || row.InstanceName !== item.name ||
      (item.friendly && row.FriendlyName !== item.friendly) ||
      !sameTarget(row, target) ||
      !isMinecraft(row.Module) || row.IP !== (item.binding ?? loopback) || Number(row.Port) !== item.port
      || [row.StartOnBoot, row.DaemonAutostart].some(value => value != null && value !== false)) {
    invalid('lab-identity-or-binding-mismatch');
  }
  return row;
}

// A template assigns its own ID, management name and panel. Only claim a new
// identity when an unpredictable label, inventory delta and target all agree.
async function identifyAssignment(view, before, item, target) {
  const previous = before.all.filter(entry => entry.parent === target);
  for (let count = 0; count < 31; count++) {
    const current = await view();
    const found = current.all.filter(({ row }) => key(row.FriendlyName) === key(item.name));
    if (found.length) {
      const [{ row, parent }] = found;
      const id = key(row.InstanceID);
      const name = row.InstanceName;
      const binding = row.IP;
      const port = Number(row.Port);
      const commonBinding = ['0.0.0.0', '::'].includes(binding) && previous.length > 0 &&
        previous.every(entry => entry.row.IP === binding);
      if (found.length !== 1 || parent !== target || row.FriendlyName !== item.name || !guid.test(id)
          || !/^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/.test(name)
          || before.all.some(entry => key(entry.row.InstanceID) === id || key(entry.row.InstanceName) === key(name))
          || !Number.isInteger(port) || port < 1024 || port > 65535 || before.ports.get(target).has(port)
          || !(binding === loopback || privateAddress(binding) || commonBinding)) invalid('unverified-template-assignment');
      const assigned = { ...item, friendly: item.name, id, name, port, binding };
      match(current, assigned, target);
      Object.assign(item, assigned);
      return;
    }
    if (count < 30) await delay(1000);
  }
  invalid('template-assignment-not-confirmed');
}

function ensureFree(view, items, target) {
  if (!view.targets.includes(target)) invalid('target-no-longer-visible');
  if (view.capacity.get(target) === 'declined') invalid('provisioning-declined');
  for (const item of items) {
    const parent = view.parents.get(target);
    if (item.binding && (parent.IsRemote !== false || !Array.isArray(parent.AvailableIPs)
      || !parent.AvailableIPs.includes(item.binding))) invalid('panel-address-no-longer-visible');
    if (view.all.some(({ row }) => matchesRequest(row, item))) invalid('lab-name-or-id-in-use');
    if (view.ports.get(target).has(item.port)) invalid('panel-port-in-use');
  }
}

export function requireMethods(spec, summary, names) {
  for (const name of names) {
    const [group, method] = name.split('/');
    if (!spec[group]?.[method] || summary.changed.includes(name) || summary.missing.includes(name)) {
      invalid('required-lab-operation-unavailable');
    }
  }
}

async function checkDatastore(controller, view, target, id, remaining) {
  const parent = view.parents.get(target);
  if (parent.IsRemote !== false || parent.Datastores?.length !== 1 || parent.Datastores[0]?.Id !== id
      || !Number.isSafeInteger(id) || id < 0) invalid('datastore-not-confirmed');
  const stores = await controller('ADSModule/GetDatastores');
  const listed = stores.filter(store => store.Id === id);
  if (listed.length !== 1 || listed[0].Active !== true) invalid('datastore-not-confirmed');
  const { InstanceLimit, CurrentUsageMB, SoftLimitMB } = listed[0];
  const localCount = view.all.filter(entry => entry.parent === target).length;
  if ((InstanceLimit > 0 && localCount + remaining > InstanceLimit)
      || (SoftLimitMB > 0 && CurrentUsageMB >= SoftLimitMB)) invalid('datastore-capacity-declined');
}

const files = ['GetDirectoryListing', 'CreateDirectory', 'WriteFileChunk', 'ReadFileChunk', 'RenameFile'];
const controllerOps = ['GetInstances', 'GetSupportedApplications', 'StartInstance', 'StopInstance'];

// Reconciliation compares journal labels locally. Only an explicit resume
// with a matching report and independently verified live inventory may
// continue an interrupted manager drill.
export function labRequests(contents, batch) {
  const slots = new Map();
  let target;
  for (const text of contents.trimEnd().split('\n')) {
    let row;
    try { row = JSON.parse(text); }
    catch { invalid('invalid-lab-journal'); }
    if (!row || typeof row.event !== 'string') invalid('invalid-lab-journal');
    if (!['create-requested', 'template-requested', 'identity-assigned'].includes(row.event)) continue;
    if (!['A', 'B'].includes(row.slot) || !guid.test(row.target) || (target && key(row.target) !== target)) invalid('invalid-lab-journal');
    target = key(row.target);
    const prefix = 'MMLab' + batch.toUpperCase() + row.slot;
    const previous = slots.get(row.slot);
    if (row.event === 'identity-assigned') {
      if (!previous?.friendly || previous.id || previous.friendly !== row.friendly || !guid.test(row.id)
          || !key(row.name)) invalid('invalid-lab-journal');
      Object.assign(previous, { id: key(row.id), name: row.name });
    } else {
      if (previous || (row.slot === 'B' && !slots.has('A'))) invalid('invalid-lab-journal');
      if (row.event === 'create-requested') {
        if (row.name !== prefix || !guid.test(row.id)) invalid('invalid-lab-journal');
        slots.set(row.slot, { slot: row.slot, id: key(row.id), name: row.name });
      } else {
        if (typeof row.friendly !== 'string' || !row.friendly.startsWith(prefix + '-')
            || !/^[a-f0-9]{12}$/.test(row.friendly.slice(prefix.length + 1))) invalid('invalid-lab-journal');
        slots.set(row.slot, { slot: row.slot, friendly: row.friendly });
      }
    }
  }
  if (!slots.size) invalid('no-create-request-in-journal');
  return { target, requests: [...slots.values()] };
}

export function interruptedPair(contents, saved, batch) {
  const { target, requests } = labRequests(contents, batch);
  const events = contents.trimEnd().split('\n').map(line => JSON.parse(line));
  let original;
  try { original = JSON.parse(saved); }
  catch { invalid('invalid-resume-report'); }
  const proof = startupProof(original, batch);
  const assigned = events[2];
  const request = requests[0];
  if (!proof || !isDeepStrictEqual(events.at(-1).report, original) ||
      events.map(row => row.event).join(' ') !== 'template-requested create-acknowledged identity-assigned identity-verified result' ||
      events.slice(0, 4).some(row => row.slot !== 'A') || events.at(-1).slot !== undefined ||
      requests.length !== 1 || request.friendly !== original.pair[0].name || !guid.test(request.id) ||
      typeof request.name !== 'string' || !/^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/.test(request.name) ||
      !Number.isInteger(assigned.port) || assigned.port < 1024 || assigned.port > 65535 ||
      !([loopback, '0.0.0.0', '::'].includes(assigned.binding) || privateAddress(assigned.binding))) {
    invalid('unverified-interrupted-pair');
  }
  return { target, proof, first: { ...request, port: assigned.port, binding: assigned.binding }, second: original.pair[1].name };
}

// A failed anonymous readiness check can be repeated explicitly only if
// both receipts prove that no grant, child login or mutation was dispatched.
export function verifiedProbe(contents, saved, resume) {
  let events, report;
  try {
    events = contents.trimEnd().split('\n').map(line => JSON.parse(line));
    report = JSON.parse(saved);
  } catch { invalid('invalid-resume-report'); }
  const checks = report?.checks;
  const reads = new Set(['Core/GetModuleInfo', 'Core/GetAPISpec', 'Core/GetTasks', 'ADSModule/GetInstances',
    'ADSModule/GetInstanceStatuses', 'ADSModule/GetLocalInstances', 'ADSModule/GetInstance', 'ADSModule/GetSupportedApplications',
    'ADSModule/GetSupportedAppSummaries', 'ADSModule/GetDeploymentTemplates', 'ADSModule/GetProvisionFitness',
    'ADSModule/GetDatastores', 'StorePlugin/GetAvailableStores']);
  if (events.length !== 2 || events[0]?.event !== 'resume-verified' || events[0].slot !== 'A' ||
      events[1]?.event !== 'result' || !isDeepStrictEqual(events[1].report, report) ||
      report?.mode !== 'execute' || report.success !== false || report.reportError || report.managerAuthentication ||
      !['unexpected-instance-module', 'manager-metadata-not-ready'].includes(report.failure) ||
      !isDeepStrictEqual(report.resumption, { ...resume.proof, confirmed: true }) ||
      !isDeepStrictEqual(report.authentication, { scope: 'controller', signedIn: true, logout: 'confirmed' }) ||
      !Array.isArray(report.pair) || report.pair.length !== 2 ||
      !report.pair.every((row, i) => row?.slot === ['A', 'B'][i] && row.name === [resume.first.friendly, resume.second][i] &&
        row.created === (i === 0) && row.restored === false && row.stopped === false && !row.checksum) ||
      !(report.pair[0].readinessAttempts > 0) || !Array.isArray(checks) || checks[0]?.operation !== 'Core/Login' ||
      checks.at(-1)?.operation !== 'Core/Logout' || !checks.some(row => row?.operation === 'ADSModule/GetInstance') ||
      !checks.every((row, i) => row?.scope === 'controller' && row.ok === true && !row.failure && !row.skipped &&
        (i === 0 || i === checks.length - 1 || reads.has(row.operation)))) invalid('existing-lab-journal');
  return createHash('sha256').update(saved).digest('hex');
}

export function checkLabManager(view, item, target, running) {
  const row = match(view, item, target);
  if (view.parents.get(target)?.IsRemote !== false || typeof row?.Running !== 'boolean') invalid('lab-identity-or-binding-mismatch');
  if (running !== undefined && row.Running !== running) invalid(running ? 'resume-manager-not-running' : 'lab-manager-not-stopped');
  if (['0.0.0.0', '::'].includes(item.binding)) {
    const peers = view.all.filter(entry => entry.parent === target && entry.row !== row);
    if (!peers.length || peers.some(entry => entry.row.IP !== item.binding)) invalid('lab-identity-or-binding-mismatch');
  }
  return row;
}

// ADS reports Running before a fresh manager is listening. Poll only its
// anonymous metadata. No login, grant, or write is retried. Public values
// may be redacted, so repeat identity checks after authenticated sign-in.
export async function waitForManager(client, item, lookup, result) {
  const endpoint = new AmpClient({ baseUrl: client.getApiUrl(), managedInstanceId: item.id, timeoutMs: 2500 });
  const deadline = Date.now() + 30_000;
  for (let attempt = 1; attempt <= 31; attempt++) {
    if ((await lookup())?.Running !== true) invalid('lab-manager-not-running');
    result.readinessAttempts = attempt;
    let info;
    try { info = await endpoint.readPublic('Core/GetModuleInfo'); }
    catch (error) {
      if (error.statusCode >= 400 && ![502, 503, 504].includes(error.statusCode)) invalid('manager-metadata-refused');
    }
    if (info && Object.hasOwn(info, 'AMPVersion') && Object.hasOwn(info, 'ModuleName')) {
      if ((info.ModuleName != null && info.ModuleName !== '' && !isMinecraft(info.ModuleName)) || !sameId(info, item.id)) invalid('unexpected-instance-module');
      if ((await lookup())?.Running !== true) invalid('lab-manager-not-running');
      return;
    }
    if (Date.now() >= deadline || attempt === 31) break;
    await delay(1000);
  }
  invalid('manager-metadata-not-ready');
}

export async function reconcileLab(client, evidence, flags, { target, requests }) {
  const { report, check } = evidence;
  const spec = await evidence.catalog(client, flags, 'controller');
  const reads = ['ADSModule/GetInstances', 'ADSModule/GetInstanceStatuses', 'ADSModule/GetLocalInstances', 'Core/GetTasks'];
  requireMethods(spec, report.catalogs.controller, reads);
  const read = op => check('controller', op, () => client.executeOperation(op));
  const fleet = inventory(await read(reads[0]));
  if (!fleet.targets.includes(target)) invalid('journal-target-not-visible');
  report.visibleInstances = fleet.all.length;
  const views = [fleet.all.map(entry => entry.row), await read(reads[1]), await read(reads[2])];
  report.pendingTasks = (await read(reads[3])).length;
  report.reconciliation = requests.map(request => {
    const { slot } = request;
    const counts = views.map(rows => rows.filter(row => matchesRequest(row, request)).length);
    const [inventory, statuses, local] = counts;
    return { slot, inventory, statuses, local, outcome: counts.some(Boolean) ? 'review-required' : 'no-match-observed' };
  });
  if (report.reconciliation.some(row => row.outcome === 'review-required')) invalid('lab-match-needs-review');
  if (report.pendingTasks) invalid('lab-tasks-need-review');
}

// No writes to a pre-existing path. The original stays beside the trial copy
// until both have been read back, then the original name is restored.
export async function exerciseFiles(item, call, assertStopped, result, note) {
  const directory = 'amp-manager-' + item.id;
  const name = 'fixture.txt';
  const saved = 'baseline.txt';
  const trial = 'trial.txt';
  const expected = Buffer.from('amp-manager baseline ' + item.id).toString('base64');
  const replacement = Buffer.from('amp-manager trial ' + item.id).toString('base64');
  const file = (method, args) => call('FileManagerPlugin/' + method, args);
  const list = Dir => file('GetDirectoryListing', { Dir });
  const contents = async () => {
    find(await list(''), directory, true);
    return list(directory);
  };
  const contains = (rows, filename) => rows.some(row => key(entry(row)) === filename);
  const write = async Data => {
    await assertStopped();
    if (contains(await contents(), name)) invalid('lab-file-already-exists');
    await file('WriteFileChunk', { Filename: directory + '/' + name, Data, Offset: 0, FinalChunk: true });
  };
  const verify = async (filename, data, rows = undefined) => {
    const row = find(rows ?? await contents(), filename, false);
    if ((row.SizeBytes ?? row.sizeBytes ?? row.Size) !== Buffer.from(data, 'base64').length) invalid('lab-file-content-mismatch');
    const value = await file('ReadFileChunk', { Filename: directory + '/' + filename, Offset: 0, ChunkSize: 256 });
    if (value.Result !== data) invalid('lab-file-content-mismatch');
  };
  const rename = async (from, to, data) => {
    await assertStopped();
    const rows = await contents();
    if (contains(rows, to)) invalid('lab-file-already-exists');
    await verify(from, data, rows);
    await file('RenameFile', { Filename: directory + '/' + from, NewFilename: to });
  };
  await assertStopped();
  if (contains(await list(''), directory)) invalid('lab-directory-already-exists');
  note('creating-fixture', item);
  await file('CreateDirectory', { NewPath: directory });
  if ((await contents()).length) invalid('lab-directory-not-empty');
  await write(expected);
  await verify(name, expected);
  note('baseline-verified', item);
  await rename(name, saved, expected);
  await verify(saved, expected);
  await write(replacement);
  await verify(name, replacement);
  note('trial-verified', item);
  await verify(saved, expected);
  await rename(name, trial, replacement);
  await rename(saved, name, expected);
  await verify(name, expected);
  await verify(trial, replacement);
  result.restored = true;
  note('restored', item);
  return { path: directory + '/' + name, bytes: Buffer.from(expected, 'base64') };
}

// Once identity, manager state and game shutdown have all been verified,
// the stop must still run if recording the intent fails. Keep the error
// visible and never send a second stop while waiting for confirmation.
export async function stopLabManager(controller, item, result, note, confirm) {
  try { note('stop-requested', item); } finally {
    await controller('ADSModule/StopInstance', { InstanceName: item.name }, confirm);
    result.stopped = true;
  }
  note('manager-stopped', item);
}

export async function runLab(client, evidence, flags, items, note, priorTarget, resume) {
  const { report, check } = evidence;
  const controller = (op, args = {}, verify) =>
    check('controller', op, () => client.executeOperation(op, args), verify);
  // Fixed additional reads only. A new plugin or policy entry cannot add
  // requests to this workflow. Failures count even when another read succeeds.
  async function advertisedRead(scope, call, catalog, op, args, session = client) {
    const [group, method] = op.split('/');
    const summary = report.catalogs[scope];
    if (!catalog[group]?.[method] || summary.changed.includes(op) || summary.missing.includes(op)) {
      report.checks.push({ scope, operation: op, skipped: 'no-compatible-declaration' });
      return;
    }
    try { return await call(op, args); }
    catch (error) {
      if (!session.getSessionId() || op === 'ADSModule/GetInstance') throw error;
    }
  }
  const view = async () => inventory(await controller('ADSModule/GetInstances'));
  const spec = await evidence.catalog(client, flags, 'controller');
  const summary = report.catalogs.controller;
  const template = flags['java-template'];
  const createOps = template ? ['CreateInstanceFromSpec', 'GetInstance'] : ['CreateInstance'];
  requireMethods(spec, summary, [...controllerOps, ...createOps].map(op => 'ADSModule/' + op));
  if (flags['managed-login']) requireMethods(spec, summary, ['ADSModule/ManageInstance']);
  const initial = await view();
  const target = flags.target ? key(flags.target) : initial.targets.length === 1 ? initial.targets[0] : undefined;
  report.targets = initial.targets.length;
  report.visibleInstances = initial.all.length;
  if (!target || !initial.targets.includes(target)) invalid('choose-one-visible-ads-target');
  if (priorTarget && priorTarget !== target) invalid('prior-target-mismatch');
  if (resume) {
    if (resume.target !== target) invalid('prior-target-mismatch');
    Object.assign(items[0], resume.first);
    items[1].name = resume.second;
    report.pair[0].name = items[0].friendly;
    report.pair[1].name = items[1].name;
    checkLabManager(initial, items[0], target, true);
    requireMethods(spec, summary, ['Core/GetTasks', 'ADSModule/GetInstanceStatuses', 'ADSModule/GetLocalInstances']);
    report.pendingTasks = (await controller('Core/GetTasks')).length;
    if (report.pendingTasks) invalid('lab-tasks-need-review');
    report.resumption = { ...resume.proof, confirmed: true };
  }
  const pending = resume ? items.slice(1) : items;
  ensureFree(initial, pending, target);
  const apps = await controller('ADSModule/GetSupportedApplications');
  const supported = apps.some(app => isMinecraft(app.Module ?? app.ModuleName ?? app.Name));
  const preflight = report.preflight = { minecraft: supported, templates: null, capacity: initial.capacity.get(target) };
  const parent = initial.parents.get(target);
  let specId;
  if (template) {
    if (parent.IsRemote !== false || parent.CanCreate !== true) invalid('template-requires-local-target');
    const specs = apps.filter(app => app.ModuleName === 'Minecraft' && /java/i.test(app.FriendlyName)
      && !app.DeprecatedReason && !app.IsServiceSpec && !Object.keys(app.Settings ?? {}).length && guid.test(app.Id));
    if (specs.length !== 1) invalid('need-one-java-application');
    specId = specs[0].Id;
    preflight.panel = 'controller-managed';
  }
  const binding = selectBinding(parent, flags, preflight);
  if (binding !== loopback) for (const item of items) item.binding = binding;
  const available = method => spec.ADSModule[method] && !summary.changed.includes('ADSModule/' + method);
  // A delayed creation can show up in a secondary view before GetInstances.
  // Treat an advertised inventory read as a prerequisite, never as a warning.
  const inventories = ['ADSModule/GetInstanceStatuses', 'ADSModule/GetLocalInstances'].filter(op => {
    if (spec.ADSModule[op.split('/')[1]]) return true;
    report.checks.push({ scope: 'controller', operation: op, skipped: 'no-compatible-declaration' });
    return false;
  });
  requireMethods(spec, summary, inventories);
  async function checkOtherInventories(remaining) {
    const pendingPorts = new Set(remaining.map(item => item.port).filter(Number.isInteger));
    for (const op of inventories) {
      const rows = await controller(op);
      if (rows.some(row => remaining.some(item => matchesRequest(row, item)))) invalid('lab-name-or-id-in-use');
      if (op === 'ADSModule/GetLocalInstances' && parent.IsRemote === false && pendingPorts.size
          && rows.some(row => usedPorts(row).some(port => pendingPorts.has(port)))) invalid('panel-port-in-use');
    }
  }
  await checkOtherInventories(pending);
  await advertisedRead('controller', controller, spec, 'ADSModule/GetSupportedAppSummaries');
  if (available('GetDeploymentTemplates')) preflight.templates = (await controller('ADSModule/GetDeploymentTemplates')).length;
  if (available('GetProvisionFitness')) {
    const fitness = await controller('ADSModule/GetProvisionFitness');
    if (fitness === null) preflight.fitness = 'no-sample';
    else if (fitness.CanProvision === false || fitness.Available === false) preflight.capacity = 'declined';
    else if (fitness.CanProvision === true) preflight.capacity = 'accepted';
  }
  if (!supported) invalid('minecraft-module-not-confirmed');
  if (preflight.capacity === 'declined') invalid('provisioning-declined');
  let datastore;
  if (parent.IsRemote === false && parent.Datastores?.length === 1 && available('GetDatastores')) {
    datastore = parent.Datastores[0]?.Id;
    await checkDatastore(controller, initial, target, datastore, pending.length);
    preflight.datastore = 'active';
  }
  if (spec.StorePlugin?.GetAvailableStores) {
    const stores = await advertisedRead('controller', controller, spec, 'StorePlugin/GetAvailableStores');
    if (stores) preflight.stores = stores.length;
  }
  if (!flags.execute) return;

  for (const [index, item] of items.entries()) {
    const reuse = resume && index === 0;
    if (index && (!report.pair[0].restored || !report.pair[0].stopped)) invalid('first-manager-not-complete');
    const result = report.pair.find(row => row.slot === item.slot);
    const scope = 'lab-' + item.slot;
    const lookup = async () => match(await view(), item, target);
    const awaitState = async running => {
      for (let count = 0; count < 31; count++) {
        const row = await lookup();
        if (row && typeof row.Running === 'boolean' && (running === undefined || row.Running === running)) return row;
        if (count < 30) await delay(1000);
      }
      invalid(running === undefined ? 'lab-creation-not-confirmed' : running ? 'lab-start-not-confirmed' : 'lab-stop-not-confirmed');
    };
    let release;
    try {
      const remaining = items.slice(reuse ? 1 : index);
      await checkOtherInventories(remaining);
      const before = await view();
      ensureFree(before, remaining, target);
      if (datastore !== undefined) await checkDatastore(controller, before, target, datastore, remaining.length);
      const settings = { TargetADSInstance: target, FriendlyName: item.name, PostCreate: 0, StartOnBoot: false,
        ...(datastore !== undefined ? { TargetDatastore: datastore } : {}) };
      const verifyIdentity = async row => {
        const detail = await advertisedRead('controller', controller, spec, 'ADSModule/GetInstance', { InstanceId: item.id });
        if (reuse || detail) validateLabDetail(detail, item, target);
        result.created = true;
        note(reuse ? 'resume-verified' : 'identity-verified', item);
        return row;
      };
      const verifyCreation = async () => {
        note('create-acknowledged', item);
        if (template) {
          await identifyAssignment(view, before, item, target);
          note('identity-assigned', item, target);
          release = acquireInstanceOperation(client.getApiUrl(), item.id);
        }
        return verifyIdentity(await awaitState());
      };
      let created;
      if (reuse) {
        release = acquireInstanceOperation(client.getApiUrl(), item.id);
        created = await verifyIdentity(checkLabManager(await view(), item, target, true));
      } else if (template) {
        if (before.parents.get(target).IsRemote !== false || before.capacity.get(target) !== 'accepted') invalid('template-requires-local-target');
        note('template-requested', item, target);
        created = await controller('ADSModule/CreateInstanceFromSpec', { ...settings, SpecId: specId }, verifyCreation);
      } else {
        release = acquireInstanceOperation(client.getApiUrl(), item.id);
        note('create-requested', item, target);
        created = await controller('ADSModule/CreateInstance', {
          ...settings, NewInstanceId: item.id, Module: 'Minecraft', InstanceName: item.name,
          IPBinding: binding, PortNumber: item.port, AdminUsername: null, AdminPassword: null, ProvisionSettings: {},
          AutoConfigure: false,
        }, verifyCreation);
      }
      if (!created.Running) {
        if ((await lookup())?.Running !== false) invalid('lab-manager-state-changed');
        note('start-requested', item);
        await controller('ADSModule/StartInstance', { InstanceName: item.name }, () => awaitState(true));
      }
      let readyToStop = false;
      const inspect = async (manager, route) => {
        const local = (op, args = {}) => check(scope, op, () => manager.executeOperation(op, args, route));
        const assertStopped = async () => {
          if ((await lookup())?.Running !== true) invalid('lab-manager-not-running');
          const state = await local('Core/GetStatus');
          if (normalizeAppState(state.State ?? state.AppState ?? state.state ?? state.appState) !== 'Stopped') {
            invalid('lab-game-not-stopped');
          }
        };
        let moduleVerified = false;
        try {
          const visible = await evidence.catalog(manager, flags, scope, route, info => {
            validateManagerModule(info, item);
            moduleVerified = true;
          });
          requireMethods(visible, report.catalogs[scope], ['Core/GetStatus', ...files.map(op => 'FileManagerPlugin/' + op)]);
          for (const op of ['Core/GetNewGuid', 'Core/GetUpdateInfo', 'Core/AsyncTest', 'FileManagerPlugin/Dummy']) {
            await advertisedRead(scope, local, visible, op, {}, manager);
          }
          const restored = await exerciseFiles(item, local, assertStopped, result, note);
          if (flags['manager-reads']) {
            // Only request details for the verified, newly created manager. The
            // controller and manager are separate scopes even for shared names.
            await assertStopped();
            await advertisedRead('controller', controller, spec, 'ADSModule/GetApplicationEndpoints', { instanceId: item.id });
            if ((await lookup())?.Running !== true) invalid('lab-manager-not-running');
            await advertisedRead('controller', controller, spec, 'ADSModule/GetInstanceNetworkInfo', { InstanceName: item.name });
            for (const op of ['Core/GetTasks', 'Core/GetScheduleData', 'Core/GetSettingsSpec',
              'Core/GetUserActionsSpec', 'Core/GetPermissionsSpec', 'LocalFileBackupPlugin/GetBackups',
              'LocalFileBackupPlugin/BackupWillStopServer', 'MinecraftModule/GetFailureReason']) {
              await advertisedRead(scope, local, visible, op, {}, manager);
            }
            // This is a compatibility check of AMP's checksum endpoint. The
            // restored file and trial copy already passed byte comparisons.
            await advertisedRead(scope, (op, args) => check(scope, op, async () => {
              const { Result } = await manager.executeOperation(op, args, route);
              const digest = createHash('md5').update(restored.bytes).digest();
              if (Result !== digest.toString('base64') && Result.toLowerCase() !== digest.toString('hex')) {
                invalid('lab-checksum-mismatch');
              }
              result.checksum = true;
            }), visible, 'FileManagerPlugin/CalculateFileMD5Sum', { FilePath: restored.path }, manager);
          }
        } finally {
          if (moduleVerified && manager.getSessionId() && client.getSessionId()) {
            await assertStopped();
            readyToStop = true;
          }
        }
      };
      try {
        if (flags['managed-login']) {
          await waitForManager(client, item, lookup, result);
          await evidence.withManager(client, scope, item.id, inspect);
        } else await inspect(client, item.id);
      } finally {
        // Never shut down a game that has been started independently or stop a
        // different manager if its name has been reassigned.
        if (readyToStop && client.getSessionId()) {
          if ((await lookup())?.Running !== true) invalid('lab-manager-not-running');
          await stopLabManager(controller, item, result, note, () => awaitState(false));
        }
      }
      if (!result.stopped) invalid('lab-stop-not-confirmed');
    } finally { release?.(); }
  }
}
