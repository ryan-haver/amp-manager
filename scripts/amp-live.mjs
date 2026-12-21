// Explicit, read-only AMP integration checks. Never part of the default test commands.
import { normalizeAmpInstance } from '@amp-manager/amp-client';
import { assertSafeTarget, operationStateDir } from '@amp-manager/sync-engine';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { readFlags } from './lib/cli-args.mjs';
import { loginSwitches, temporaryClient, usesLoginSwitch } from './lib/amp-sign-in.mjs';
import { createEvidence, failureCode, invalid } from './lib/amp-evidence.mjs';

const evidence = createEvidence();
const { report, check } = evidence;
let saveReport = false;

function flatten(rows) {
  return rows.flatMap(row => row.AvailableInstances ?? row.Instances ?? [row]).map(row => ({
    ...normalizeAmpInstance(row),
    // AMP's process and the game it manages can have different states.
    managerRunning: (row.Running ?? row.running) === true,
  }));
}
function runningSample(instances, all) {
  const selected = [];
  for (const row of instances) {
    if (!row.managerRunning || /^ADS(?:Module)?$/i.test(row.module)) continue;
    if (selected.some(other => other.instanceId === row.instanceId || (!all && other.module === row.module))) continue;
    selected.push(row);
    if (!all && selected.length === 2) break;
  }
  return selected;
}

// A fixed list of controller reads. Never dispatch methods based on a name
// prefix or accept an executable method list from a remote API description.
async function checkDefaultReads(client, spec, instances) {
  const reference = instances.find(row => row.managerRunning) ?? instances[0];
  const operations = [
    'ADSModule/GetLocalInstances', 'ADSModule/GetSupportedApplications', 'ADSModule/GetSupportedAppSummaries',
    'ADSModule/GetInstance', 'Core/GetStatus', 'Core/GetNewGuid', 'Core/GetUpdateInfo', 'Core/AsyncTest',
    'FileManagerPlugin/Dummy',
  ];
  const summary = report.catalogs.controller;
  for (const operation of operations) {
    const [group, method] = operation.split('/');
    if (!spec[group]?.[method] || summary.changed.includes(operation) || summary.missing.includes(operation)
        || (method === 'GetInstance' && !reference)) {
      report.checks.push({ scope: 'controller', operation, skipped: 'unavailable-default-read' });
      continue;
    }
    const parameters = method === 'GetInstance' ? { InstanceId: reference.instanceId } : {};
    try { await check('controller', operation, () => client.executeOperation(operation, parameters)); }
    catch (error) { if (!client.getSessionId()) throw error; }
  }
}

// One fixed set of metadata reads, with no account, secret value, install or
// lifecycle operations. Keep all payloads inside the process.
async function checkDeploymentReads(client, spec) {
  const summary = report.catalogs.controller;
  async function inspect(name, parameters = {}) {
    const [group, method] = name.split('/');
    if (!spec[group]?.[method] || summary.changed.includes(name) || summary.missing.includes(name) || parameters === null) {
      report.checks.push({ scope: 'controller', operation: name, skipped: parameters === null ? 'no-single-active-datastore' : 'unavailable-deployment-read' });
      return;
    }
    try { return await check('controller', name, () => client.executeOperation(name, parameters)); }
    catch (error) { if (!client.getSessionId()) throw error; }
  }
  const stores = await inspect('ADSModule/GetDatastores');
  const active = stores?.filter(item => item.Active === true);
  const id = active?.length === 1 && Number.isSafeInteger(active[0].Id) && active[0].Id >= 0 ? active[0].Id : undefined;
  await inspect('ADSModule/GetDatastore', id === undefined ? null : { id });
  await inspect('ADSModule/GetDatastoreInstances', id === undefined ? null : { datastoreId: id });
  await inspect('ADSModule/GetProvisionArguments', { ModuleName: 'Minecraft' });
  for (const operation of [
    'ADSModule/GetDeploymentTemplates', 'ADSModule/GetProvisionFitness', 'ADSModule/GetTargetInfo',
    'Core/GetProvisionSpec', 'Core/GetScheduleData', 'Core/GetSettingsSpec', 'Core/GetUserActionsSpec', 'Core/GetPermissionsSpec',
    'Core/GetTasks', 'Core/GetUpdates', 'StorePlugin/GetAvailableStores',
  ]) await inspect(operation);
}

// A direct instance is a separately configured AMP base URL. Use only its
// own temporary login. Never derive an address or credentials from ADS.
async function checkInstance(client, flags, instanceId, scope = instanceId ? 'instance' : 'direct-instance') {
  const visible = await evidence.catalog(client, flags, scope, instanceId, info => {
    if (!instanceId && /^ADS(?:Module)?$/i.test(info.ModuleName)) invalid('expected-instance-endpoint');
  });
  if (!instanceId && visible.ADSModule) invalid('expected-instance-endpoint');
  const reads = [
    ['Core/GetStatus', {}], ['Core/GetTasks', {}], ['Core/GetScheduleData', {}],
    ['Core/GetSettingsSpec', {}], ['FileManagerPlugin/GetDirectoryListing', { Dir: '' }],
    ['LocalFileBackupPlugin/GetBackups', {}],
  ];
  for (const [operation, parameters] of reads) {
    const [group, method] = operation.split('/');
    if (!visible[group]?.[method] && operation !== 'Core/GetStatus') {
      report.checks.push({ scope, operation, skipped: 'not-advertised' });
      continue;
    }
    if (report.catalogs[scope].changed.includes(operation)) {
      report.checks.push({ scope, operation, skipped: 'incompatible-declaration' });
      continue;
    }
    try { await check(scope, operation, () => client.executeOperation(operation, parameters, instanceId)); }
    catch (error) { if (!client.getSessionId()) throw error; }
  }
}

async function run() {
  let flags;
  try {
    flags = readFlags(['instance'], ['public', 'authenticated', ...loginSwitches, 'direct-instance', 'sample-running', 'all-running', 'default-reads',
      'signatures', 'require-full-catalog', 'managed-login', 'deployment-reads', 'save-report']);
  }
  catch { invalid('invalid-command-options'); }
  if (Boolean(flags.public) === Boolean(flags.authenticated)) invalid('select-public-or-authenticated');
  const direct = flags['direct-instance'];
  const modes = [flags.instance, flags['sample-running'], flags['all-running'], direct].filter(Boolean).length;
  if (flags.public && (modes || usesLoginSwitch(flags) || flags['default-reads'] || flags['deployment-reads'])) {
    invalid('public-mode-takes-no-account-or-instance');
  }
  if (modes > 1) invalid('select-one-instance-mode');
  if (flags['managed-login'] && !flags.instance) invalid('managed-login-requires-one-instance');
  if (direct && (flags['default-reads'] || flags['deployment-reads'] || flags['require-full-catalog'])) invalid('controller-options-require-ads');
  report.mode = flags.public ? 'public' : 'authenticated';
  report.requireFullCatalog = flags['require-full-catalog'] ?? false;
  report.requireDefaultReads = Boolean(flags['default-reads']);
  const client = temporaryClient();
  saveReport = flags['save-report'];
  const controller = 'controller';
  const loginScope = direct ? 'direct-instance' : controller;

  const catalog = (scope, id) => evidence.catalog(client, flags, scope, id);
  try {
    if (flags.authenticated) await evidence.signIn(client, flags, loginScope);
    if (direct) return await checkInstance(client, flags);
    const spec = await catalog(controller);
    if (flags.public) return;
    const instances = await check(controller, 'ADSModule/GetInstances', async () => {
      const rows = await client.api.ADSModule.GetInstances();
      const inventory = flatten(rows);
      if (inventory.some(item => !item.instanceId)) invalid('missing-instance-identifier');
      report.visibleInstances = inventory.length;
      return inventory;
    });
    if (spec.ADSModule?.GetInstanceStatuses?.Parameters) {
      await check(controller, 'ADSModule/GetInstanceStatuses', () => client.api.ADSModule.GetInstanceStatuses());
    }
    if (flags['default-reads']) await checkDefaultReads(client, spec, instances);
    if (flags['deployment-reads']) await checkDeploymentReads(client, spec);
    if (flags['sample-running'] || flags['all-running']) {
      const sample = runningSample(instances, flags['all-running']);
      report.selectedManagers = sample.length;
      if (!sample.length) invalid('no-running-instance');
      for (const [index, { instanceId }] of sample.entries()) {
        const scope = (flags['all-running'] ? 'running-' : 'sample-') + (index + 1);
        try {
          await catalog(scope, instanceId);
          await check(scope, 'Core/GetStatus', () => client.api.Core.GetStatus({}, instanceId));
        } catch (error) {
          if (!client.getSessionId()) throw error;
        }
      }
      return;
    }
    if (!flags.instance) return;
    const matches = instances.filter(row => [row.instanceId, row.instanceName, row.friendlyName].includes(flags.instance));
    if (matches.length !== 1) invalid('target-must-match-exactly-one-visible-instance');
    if (flags['managed-login']) {
      if (!spec.ADSModule?.ManageInstance || report.catalogs.controller.changed.includes('ADSModule/ManageInstance')) {
        invalid('manager-authorization-unavailable');
      }
      const row = matches[0];
      if (!row.managerRunning || /^ADS(?:Module)?$/i.test(row.module)
          || instances.filter(other => other.instanceId.toLowerCase() === row.instanceId.toLowerCase()).length !== 1) {
        invalid('expected-one-running-manager');
      }
      return await evidence.withManager(client, 'instance', row.instanceId, manager =>
        checkInstance(manager, flags, undefined, 'instance'));
    }
    await checkInstance(client, flags, matches[0].instanceId);
  } finally {
    if (client.getSessionId()) await check(loginScope, 'Core/Logout', () => client.api.Core.Logout());
  }
}

try {
  await run();
  report.success = evidence.passed();
} catch (error) {
  report.failure = failureCode(error);
}
evidence.finish();
if (saveReport) {
  try {
    const directory = assertSafeTarget(path.join(operationStateDir(), 'lab-reports'));
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    const file = assertSafeTarget(path.join(directory, 'live-' + randomUUID() + '.json'));
    fs.writeFileSync(file, JSON.stringify(report, null, 2) + '\n', { flag: 'wx', mode: 0o600, flush: true });
  } catch {
    report.success = false;
    report.reportError = 'live-report-write-failed';
  }
}
console.log(JSON.stringify(report, null, 2));
if (!report.success) process.exitCode = 1;
