// An opt-in restart drill confined to a completed, independently verified
// template pair. Never take a path, manager ID or network route from the CLI.
import { loadSpec, restartCheck } from './amp-lab-catalog.mjs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { normalizeAppState } from '@amp-manager/amp-client';
import { acquireInstanceOperation, operationStateDir } from '@amp-manager/sync-engine';
import { compareAmpContracts, compareControllerExecution, matchesManagerCatalog, reviewLabPair } from './amp-contracts.mjs';
import { invalid } from './amp-evidence.mjs';
import { checkSavedArchive, verifyRetainedWorld, worldPlan, playRestoredWorld, stageWorld, captureWorld } from './amp-lab-save.mjs';
import { managedEndpoint } from './amp-lab-endpoint.mjs';
import { deployCopy, deploymentLink, deploymentSuffix, verifyDeploymentHistory } from './amp-lab-deploy.mjs';
import { verifyDeploymentChecks } from './amp-game-evidence.mjs';
import { requireFileEvents, verifySpaceReceipt } from './amp-file-evidence.mjs';
import { checkTemporaryBackup, inspectLocalSpace } from './amp-lab-local-copy.mjs';
import { checkManifest } from './amp-lab-manifest.mjs';
import { checkLabLabel } from './amp-lab-label.mjs';
import { refreshSettingsCache } from './amp-lab-settings.mjs';
import { checkEvent, eventMethods } from './amp-lab-event.mjs';
import { taskMethods } from './amp-lab-wait.mjs';
import { checkInterval, intervalMethods } from './amp-lab-interval.mjs';
import { scoreMethods } from './amp-lab-score.mjs';
import { inspectSchedule, scheduleCapabilities } from './amp-lab-schedule.mjs';
import { checkManagerAccess, accessMethods } from './amp-lab-access.mjs';
import { checkEmptyHistory, checkEmptyPlayer, playerHistory, playerInfo } from './amp-lab-analytics.mjs';
import { checkAuditWindow, readStore, checkStoreFilters, checkSuspension, refreshVersions, checkDiagnostics, inspectResources } from './amp-lab-resources.mjs';
import { inventorySuspension, viewNode, inspectManagerControl, applyManagerControl } from './amp-lab-controls.mjs';
import { inspectStartup, runWorld, verifyStoppedWorld } from './amp-lab-world.mjs';
import { checkGameRelease, installGame, inspectGameLayout, configureGame, checkGameConfig, checkGamePlan } from './amp-lab-game.mjs';
import { attachUploadSource, checkUpload, inspectUpload, transferMethods } from './amp-lab-transfers.mjs';
import { find, checkBackupPin, checkLocalBackup, checkStorage, checkRestore, inspectLocalBackup } from './amp-lab-storage.mjs';
import { checkLabManager, interruptedPair, inventory, labRequests, requireMethods,
  stopLabManager, validateLabDetail, validateManagerModule, verifiedProbe, waitForManager } from './amp-lab.mjs';

const rejected = () => invalid('unverified-completed-pair');

// The execution report proves what was checked. Its immutable private journal
// binds those checks to the target, unique labels and assigned instance IDs.
export function completedPair(batch, runs) {
  try {
    const first = runs[0], final = runs.at(-1);
    const continued = runs.length > 1;
    if (runs.length < 1 || runs.length > 3) rejected();
    if (continued) {
      const interruption = interruptedPair(first.history, first.saved, batch);
      if (runs.length === 3) verifiedProbe(runs[1].history, runs[1].saved, interruption);
    }
    const report = JSON.parse(final.saved);
    const spec = loadSpec('2.8.0.8-controller.json');
    const published = compareControllerExecution(spec, loadSpec('2.8.0.8-execution.json'));
    reviewLabPair(report, compareAmpContracts(spec), published, continued ? JSON.parse(first.saved) : undefined);
    const events = final.history.trimEnd().split('\n').map(line => JSON.parse(line));
    if (events.at(-1)?.event !== 'result' || !isDeepStrictEqual(events.pop().report, report) ||
        !report.requireFullCatalog || report.checks.some(row => row.skipped)) rejected();
    const combined = continued ? first.history.trimEnd() + '\n' + final.history : final.history;
    const { target, requests } = labRequests(combined, batch);
    if (requests.length !== 2) rejected();
    // A template may start automatically. Accept an absent start event only
    // when the matching manager session needed no separate StartInstance.
    const starts = [];
    let requested = false;
    for (const check of report.checks) {
      if (check.operation === 'ADSModule/StartInstance') requested = true;
      if (check.operation === 'ADSModule/ManageInstance') {
        starts.push(requested);
        requested = false;
      }
    }
    let next = 0;
    const items = [];
    for (const [i, slot] of ['A', 'B'].entries()) {
      const consume = event => {
        const row = events[next++];
        if (row?.event !== event || row.slot !== slot) rejected();
        return row;
      };
      const item = requests[i];
      const catalog = report.catalogs['lab-' + slot];
      if (item.slot !== slot || !item.id || !item.friendly || report.pair[i].name !== item.friendly ||
          !/^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/.test(item.name) ||
          catalog.version !== '2.8.0.10' || catalog.minecraft28?.matched !== 160 || catalog.declaredParameters !== 209) rejected();
      if (continued && i === 0) {
        consume('resume-verified');
        items.push(interruptedPair(first.history, first.saved, batch).first);
      } else {
        consume('template-requested');
        consume('create-acknowledged');
        const { binding, port } = consume('identity-assigned');
        if (!Number.isSafeInteger(port) || port < 1024 || port > 65535 || typeof binding !== 'string') rejected();
        items.push({ ...item, port, binding });
        consume('identity-verified');
        if (starts[i]) consume('start-requested');
      }
      for (const event of ['creating-fixture', 'baseline-verified', 'trial-verified', 'restored', 'stop-requested', 'manager-stopped']) consume(event);
    }
    if (events.length !== next || items[0].id === items[1].id || items[0].port === items[1].port ||
        items[0].name.toLowerCase() === items[1].name.toLowerCase()) rejected();
    return { target, items, sourceSHA256: createHash('sha256').update(JSON.stringify(report)).digest('hex') };
  } catch { rejected(); }
}


// A new inspection can supersede only a verified read-only refusal. Both
// sessions must have ended, and the old run must have stopped before holding
// a file or requesting a restore. An empty or partial transcript proves neither.
export function checkPreviousRestore(source, slot, events, report) {
  try {
    const state = report.recheck;
    if (state.slot !== slot || state.exercise !== 'restore' || report.failure !== 'restore-source-changed' ||
        !isDeepStrictEqual(events.map(e => e.event), ['start-requested', 'manager-started', 'persistence-verified',
          'stop-requested', 'manager-stopped', 'result']) ||
        !events.slice(0, -1).every(e => e.slot === slot) || !isDeepStrictEqual(events.at(-1).report, report)) rejected();
    const checks = restartCheck(source)(report, 'preflight');
    const required = ['Core/Login', 'Core/GetModuleInfo', 'Core/GetAPISpec', 'Core/GetStatus', 'Core/GetTasks',
      'FileManagerPlugin/GetDirectoryListing', 'FileManagerPlugin/ReadFileChunk', 'LocalFileBackupPlugin/GetBackups', 'Core/Logout'];
    const allowed = new Set([...required, 'FileManagerPlugin/CalculateFileMD5Sum']);
    if (checks[0]?.operation !== 'Core/Login' || checks.at(-1)?.operation !== 'Core/Logout' ||
        !required.every(op => checks.some(c => c.operation === op)) ||
        checks.some(c => !allowed.has(c.operation) || c.acknowledged !== undefined || c.confirmed !== undefined)) rejected();
  } catch { invalid('existing-lab-journal'); }
}

// Re-read each prior run under the operation lock. Numbers select new
// destinations only after the previous game, manager and recovery checks pass.
export async function attachPreviousDeployments(source, slot, exercise, run, read) {
  const validate = restartCheck(source);
  const minecraft = compareAmpContracts(loadSpec('2.8.0.10-minecraft.json'));
  const item = source.items.find(row => row.slot === slot);
  let previous;
  try {
    for (let index = 1; index < run; index++) {
      const { history, saved } = read(exercise + '-' + slot + deploymentSuffix(index));
      const report = JSON.parse(saved);
      const events = history.trimEnd().split('\n').map(line => JSON.parse(line));
      if (events.at(-1)?.event !== 'result' || !isDeepStrictEqual(events.pop().report, report)) rejected();
      previous = deploymentLink(report, slot, exercise, index, previous);
      const info = report.catalogs['lab-' + slot];
      if (!matchesManagerCatalog(info, minecraft, '2.8.0.10', minecraft.declared)) rejected();
      verifyDeploymentChecks(report.recheck, validate(report), exercise, source);
      await verifyDeploymentHistory({ ...source, deploymentRun: report.recheck.deploymentRun }, item, source.snapshot, events, report);
    }
  } catch { invalid('unverified-prior-deployment'); }
  source.previousDeployment = previous;
  source.deploymentRun = run;
}

// Bind a disposable copy to the successful read-only capacity preflight.
// Missing, partial or mismatched prior evidence stops even a preview.
export function attachCapacitySource(source, slot, read) {
  try {
    const { history, saved } = read('backupspace-' + slot);
    const report = JSON.parse(saved);
    const events = history.trimEnd().split('\n').map(line => JSON.parse(line));
    if (events.at(-1)?.event !== 'result' || !isDeepStrictEqual(events.pop().report, report)) rejected();
    requireFileEvents('backupspace', slot, report, events);
    const validate = restartCheck(source);
    const minecraft = compareAmpContracts(loadSpec('2.8.0.10-minecraft.json'));
    if (!matchesManagerCatalog(report.catalogs['lab-' + slot], minecraft, '2.8.0.10', minecraft.declared)) rejected();
    source.spaceReport = verifySpaceReceipt(report, validate(report), source);
  } catch { invalid('unverified-capacity-report'); }
}

// Confirm the exact backup window and evidence from the three earlier,
// independent checks before a restoration can even be previewed.
export function restorePrerequisites(source, slot, read) {
  const result = {};
  for (const exercise of ['archive', 'backup', 'inventory', 'chunks']) {
    const { history, saved } = read(exercise + '-' + slot);
    let events, report;
    try {
      report = JSON.parse(saved);
      events = history.trimEnd().split('\n').map(line => JSON.parse(line));
    } catch { invalid('invalid-storage-evidence'); }
    const state = report?.recheck;
    const scope = 'lab-' + slot;
    const pending = exercise === 'backup' && report.failure === 'lab-backup-unconfirmed' &&
      state?.backupFields?.id === 'Id' && state.backupFields.label === 'Name';
    if (!state || state.sourceSHA256 !== source.sourceSHA256 || state.slot !== slot || state.exercise !== exercise ||
        report.mode !== 'execute' || report.requireFullCatalog !== true || report.reportError ||
        report.success !== !pending || (!pending && (report.failure || state.originalsIntact !== true)) ||
        state.started !== true || state.persisted !== true || state.stopped !== true ||
        !isDeepStrictEqual(report.authentication, { scope: 'controller', signedIn: true, logout: 'confirmed' }) ||
        !isDeepStrictEqual(report.managerAuthentication, [{ scope, signedIn: true, logout: 'confirmed' }]) ||
        report.catalogs?.[scope]?.minecraft28?.matched !== 160 || report.catalogs[scope].version !== '2.8.0.10' ||
        !Array.isArray(report.checks) || report.checks.some(row => ![scope, 'controller'].includes(row?.scope) || row.skipped ||
          (row.ok !== true && !(pending && row.operation === 'LocalFileBackupPlugin/TakeBackup' &&
            row.ok === false && row.acknowledged === true && row.confirmed === false))) ||
        events.at(-1)?.event !== 'result' || !isDeepStrictEqual(events.at(-1)?.report, report) ||
        events.at(-2)?.event !== 'manager-stopped' || events.slice(0, -1).some(row => row.slot !== slot)) invalid('invalid-storage-evidence');
    const confirmed = method => report.checks.some(row => row.scope === scope && row.operation === method &&
      row.ok === true && row.acknowledged === true && row.confirmed === true);
    const timestamp = event => {
      const matching = events.filter(e => e.event === event);
      const time = Date.parse(matching[0]?.at);
      if (matching.length !== 1 || !Number.isFinite(time)) invalid('invalid-storage-evidence');
      return time;
    };
    if (exercise === 'archive') {
      if (!state.extracted || !confirmed('FileManagerPlugin/ExtractArchive')) invalid('invalid-storage-evidence');
      result.extractedAt = timestamp('extraction-verified');
    }
    if (exercise === 'backup') {
      if (!confirmed('LocalFileBackupPlugin/RefreshBackupList') ||
          report.checks.filter(row => row.scope === scope && row.operation === 'LocalFileBackupPlugin/TakeBackup' && row.acknowledged === true).length !== 1 ||
          (!pending && (!state.backup || !confirmed('LocalFileBackupPlugin/TakeBackup')))) invalid('invalid-storage-evidence');
      result.requestedAt = timestamp('backup-requested');
      result.finishedAt = timestamp('manager-stopped');
    }
    if (exercise === 'chunks') {
      if (!state.multipart || !state.trashed || !confirmed('FileManagerPlugin/TrashFile') ||
          !confirmed('FileManagerPlugin/TrashDirectory')) invalid('invalid-storage-evidence');
      result.trashAfterBackup = timestamp('trash-verified') > result.finishedAt;
    }
    if (exercise === 'inventory') {
      const shape = state.structure;
      if (!state.localRecord || shape?.TotalSizeBytes !== 'positive' || shape.CompressedSizeBytes !== 'positive' ||
          shape.StoredLocally !== true || shape.StoredRemotely !== false || shape.Sticky !== false) invalid('invalid-storage-evidence');
      result.checkedAt = timestamp('local-record-verified');
    }
    result[exercise] = createHash('sha256').update(JSON.stringify(report)).digest('hex');
  }
  if (result.extractedAt > result.requestedAt || result.requestedAt > result.finishedAt ||
      result.finishedAt > result.checkedAt) invalid('invalid-storage-evidence');
  return result;
}

// The pin and local backup tests must select the exact local fixture already inspected and
// restored on this slot. No backup ID or label is supplied by the caller.
function attachPinSource(source, flags, read) {
  const slot = flags.recheck;
  const suffix = flags.checkpoint ? '-' + flags.checkpoint.toUpperCase() : '';
  const { history, saved } = read('restore-' + slot + suffix);
  let events, report;
  try {
    events = history.trimEnd().split('\n').map(line => JSON.parse(line));
    report = JSON.parse(saved);
  } catch { invalid('invalid-storage-evidence'); }
  const row = report?.recheck;
  const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
  const prior = Object.fromEntries(['archive', 'backup', 'inventory', 'chunks'].map(key => [key, source.restore[key]]));
  const expected = ['start-requested', 'manager-started', 'persistence-verified', 'holding-copy', 'copy-held',
    'backup-restore-requested', 'backup-restore-verified', 'originals-verified', 'stop-requested', 'manager-stopped', 'result'];
  if (report?.mode !== 'execute' || report.requireFullCatalog !== true || report.success !== true || report.failure || report.reportError ||
      row?.slot !== slot || row.exercise !== 'restore' || row.sourceSHA256 !== source.sourceSHA256 ||
      !['started', 'stopped', 'originalsIntact', 'persisted', 'smallFixture', 'verifiedRoot', 'backupRestored'].every(k => row[k] === true) ||
      row.window !== 'matched' || row.inspectionReport !== source.inspectionReport || row.restoreSource !== source.inspection ||
      !isDeepStrictEqual(row.sourceReports, prior) || !/^[a-f0-9]{64}$/.test(row.fingerprints?.backup) ||
      digest(row.fingerprints) !== row.restoreSource || !isDeepStrictEqual(events.map(e => e?.event), expected) ||
      events.slice(0, -1).some(e => e.slot !== slot) || !isDeepStrictEqual(events.at(-1).report, report) ||
      !isDeepStrictEqual(report.authentication, { scope: 'controller', signedIn: true, logout: 'confirmed' }) ||
      !isDeepStrictEqual(report.managerAuthentication, [{ scope: 'lab-' + slot, signedIn: true, logout: 'confirmed' }]) ||
      !Array.isArray(report.checks) || report.checks.some(c => !c?.ok || c.skipped || c.failure) ||
      report.checks.filter(c => c.operation === 'LocalFileBackupPlugin/RestoreBackup' && c.scope === 'lab-' + slot &&
        c.acknowledged === true && c.confirmed === true).length !== 1) invalid('unverified-restore-source');
  source.pinSource = { fingerprint: row.fingerprints.backup, restoreReport: digest(report) };
}

export function attachRestoreEvidence(source, flags, read) {
  if (flags.exercise === 'uploadstatus') attachUploadSource(source, flags.recheck, read);
  if (!['inspect', 'restore', 'sticky', 'backupspace', 'backupcopy', 'integrity'].includes(flags.exercise)) return source;
  source.restore = restorePrerequisites(source, flags.recheck, read);
  if (['restore', 'sticky', 'backupspace', 'backupcopy', 'integrity'].includes(flags.exercise)) {
    const { history, saved } = read('inspect-' + flags.recheck + (flags.checkpoint ? '-' + flags.checkpoint.toUpperCase() : ''));
    let events, report;
    try {
      events = history.trimEnd().split('\n').map(line => JSON.parse(line));
      report = JSON.parse(saved);
    } catch { invalid('invalid-storage-evidence'); }
    const row = report?.recheck;
    if (!report?.success || !row || !row.started || !row.stopped || !row.persisted || !row.originalsIntact ||
        row.sourceSHA256 !== source.sourceSHA256 || row.exercise !== 'inspect' || row.slot !== flags.recheck ||
        !row.verifiedRoot || !row.smallFixture || row.window !== 'matched' || !/^[a-f0-9]{64}$/.test(row.restoreSource) ||
        !events.some(e => e.event === 'source-inspected' && e.slot === flags.recheck) ||
        events.at(-1)?.event !== 'result' || !isDeepStrictEqual(events.at(-1).report, report)) invalid('unverified-restore-source');
    source.inspection = row.restoreSource;
    source.inspectionReport = createHash('sha256').update(JSON.stringify(report)).digest('hex');
    if (['sticky', 'backupspace', 'backupcopy', 'integrity'].includes(flags.exercise)) attachPinSource(source, flags, read);
  }
  return source;
}

const fileOp = name => 'FileManagerPlugin/' + name;
const fixturePath = item => 'amp-manager-' + item.id;
const expected = (item, label) => Buffer.from('amp-manager ' + label + ' ' + item.id).toString('base64');

async function confirmPersistence(item, call) {
  const dir = fixturePath(item);
  const entries = async Dir => call(fileOp('GetDirectoryListing'), { Dir });
  find(await entries(''), dir, true);
  const listing = await entries(dir);
  for (const [name, label] of [['fixture.txt', 'baseline'], ['trial.txt', 'trial']]) {
    const row = find(listing, name, false);
    const data = expected(item, label);
    if ((row.SizeBytes ?? row.sizeBytes ?? row.Size) !== Buffer.from(data, 'base64').length) invalid('lab-file-content-mismatch');
    const chunk = await call(fileOp('ReadFileChunk'), { Filename: dir + '/' + name, Offset: 0, ChunkSize: 256 });
    if (chunk.Result !== data) invalid('lab-file-content-mismatch');
  }
}

const extraReads = [
  ['Core/GetUpdates'], ['Core/GetProvisionSpec'], ['Core/GetUserList'],
  ['AnalyticsPlugin/GetAnalyticsSummary', { PeriodDays: 1 }],
];

// A preflight can see a completed startup in the controller task list.
// A second attempt is permitted only if the first manager was verified and
// stopped, and the journal proves there was no restart request.
export function priorCycle(source, slot, read) {
  const { history, saved } = read('cycle-' + slot);
  let events, report;
  try {
    events = history.trimEnd().split('\n').map(line => JSON.parse(line));
    report = JSON.parse(saved);
  } catch { invalid('existing-lab-journal'); }
  const row = report?.recheck, scope = 'lab-' + slot;
  if (!Array.isArray(report?.checks) || report.checks.some(c => !c) || events.some(e => !e) ||
      report.execution?.failed !== 0 || report.execution?.skipped !== 0) invalid('existing-lab-journal');
  const allowed = new Set(['Core/Login', 'Core/GetModuleInfo', 'Core/GetAPISpec', 'Core/GetStatus', 'Core/GetTasks',
    'Core/GetUserList', 'Core/GetConfigs', 'Core/GetConfig', 'FileManagerPlugin/GetDirectoryListing',
    'FileManagerPlugin/ReadFileChunk', 'FileManagerPlugin/CalculateFileMD5Sum', 'Core/Logout']);
  if (events.map(e => e.event).join(' ') !== 'start-requested manager-started persistence-verified originals-verified stop-requested manager-stopped result' ||
      events.slice(0, -1).some(e => e.slot !== slot) || !isDeepStrictEqual(events.at(-1)?.report, report) ||
      report.success !== false || report.requireFullCatalog !== true || report.mode !== 'execute' || report.reportError ||
      report.failure !== 'lab-tasks-need-review' || row?.previousCycle !== undefined ||
      !isDeepStrictEqual(report.authentication, { scope: 'controller', signedIn: true, logout: 'confirmed' }) ||
      !isDeepStrictEqual(report.managerAuthentication, [{ scope, signedIn: true, logout: 'confirmed' }]) ||
      row?.exercise !== 'cycle' || row.slot !== slot || row.sourceSHA256 !== source.sourceSHA256 || row.cycle ||
      row.stopped !== true || row.started !== true || row.persisted !== true || row.originalsIntact !== true ||
      row.packageVerified !== true || row.worldVerified !== true || !isDeepStrictEqual(row.gameProof, source.gameProof) ||
      report.checks.some(c => c.ok !== true || c.skipped || c.failure || c.confirmed === false ||
        c.scope !== 'controller' && (c.scope !== scope || !allowed.has(c.operation)))) invalid('existing-lab-journal');
  const controls = report.checks.filter(c => c.scope === 'controller' && c.operation !== 'ADSModule/GetInstances');
  const child = report.checks.filter(c => c.scope === scope);
  const first = report.checks.indexOf(child[0]), last = report.checks.indexOf(child.at(-1));
  if (child[0]?.operation !== 'Core/Login' || child.at(-1).operation !== 'Core/Logout' ||
      child.filter(c => ['Core/Login', 'Core/Logout'].includes(c.operation)).length !== 2 ||
      !['Core/GetModuleInfo', 'Core/GetAPISpec', 'Core/GetStatus', 'Core/GetTasks', 'Core/GetUserList',
        'FileManagerPlugin/GetDirectoryListing', 'FileManagerPlugin/ReadFileChunk',
        'FileManagerPlugin/CalculateFileMD5Sum'].every(op => child.some(c => c.operation === op)) ||
      first <= report.checks.indexOf(controls.find(c => c.operation === 'ADSModule/ManageInstance')) ||
      last >= report.checks.indexOf(controls.at(-3))) invalid('existing-lab-journal');
  const actions = controls.filter(c => c.operation !== 'Core/GetTasks').map(c => c.operation);
  if (!isDeepStrictEqual(actions, ['Core/Login', 'Core/GetModuleInfo', 'Core/GetAPISpec', 'ADSModule/GetInstance',
    'ADSModule/StartInstance', 'ADSModule/ManageInstance', 'ADSModule/StopInstance', 'Core/Logout']) ||
      controls.at(-3)?.operation !== 'Core/GetTasks' ||
      controls.some(c => ['ADSModule/StartInstance', 'ADSModule/StopInstance'].includes(c.operation) &&
        (c.acknowledged !== true || c.confirmed !== true))) {
    invalid('existing-lab-journal');
  }
  return createHash('sha256').update(JSON.stringify(report)).digest('hex');
}

// ADS can wait for the new process before returning from RestartInstance.
// Observe the same, verified inventory row while that single request is in
// flight. A fresh sign-in alone is not proof that a restart took place.
async function restartOwned({ client, item, lookup, result, note, check, verifyAgain }) {
  const op = 'ADSModule/RestartInstance';
  const info = result.cycle = {};
  await lookup(true);
  note('manager-restart-requested', item);
  let failure;
  const run = async () => {
    let replied = false, reply, after = 0;
    const pending = client.executeOperation(op, { InstanceName: item.name })
      .then(value => { reply = value; replied = true; }, error => { failure = error; });
    try {
      for (let i = 0; i < 80 && !failure; i++) {
        await delay(i < 16 ? 250 : 750);
        const { Running } = await lookup();
        if (!Running && !info.down) {
          info.down = true;
          note('manager-offline', item);
        }
        if (Running && info.down) {
          info.up = true;
          note('manager-online', item);
          break;
        }
        if (replied && !info.down && ++after >= 10) break;
      }
    } finally { await pending; }
    if (failure) throw failure;
    return reply;
  };
  await check('controller', op, run, async () => {
    await waitForManager(client, item, lookup, info);
    await verifyAgain();
    info.reverified = true;
    if (!info.down || !info.up) invalid('manager-restart-unobserved');
  });
  note('manager-restart-verified', item);
}

// Use a single, journal-bound read through the real MCP dispatcher. Give it
// no write grants, no on-disk ledger and no access to the user's profiles.
// The lab owns login and logout. The dispatcher only borrows that client.
async function observeWithMcp(client, item, target, evidence) {
  const { AmpMcpDispatcher } = await import('@amp-manager/mcp-server');
  const { ActionLedger } = await import('@amp-manager/orchestrator');
  const dispatcher = new AmpMcpDispatcher({
    ampClient: client, actionLedger: new ActionLedger(), nativeOperations: [],
    profilesFilePath: path.join(operationStateDir(), 'lab', 'observation-' + randomUUID() + '.json'),
  });
  const operation = 'ADSModule/GetInstance';
  const contract = '2026-12-12';
  const catalog = await dispatcher.callTool('amp_api_catalog', { operation, contract });
  const entries = catalog.data?.operations;
  if (!catalog.ok || catalog.isError || !Array.isArray(entries) || entries.length !== 1 ||
      entries[0]?.operation !== operation || entries[0].access !== 'read' || entries[0].permission !== 'enabled') {
    invalid('lab-mcp-catalog-mismatch');
  }
  const args = { operation, contract, parameters: { InstanceId: item.id } };
  const read = async dryRun => {
    const reply = await dispatcher.callTool('amp_api_call', { ...args, dryRun });
    const data = reply.data;
    if (!reply.ok || reply.isError || reply.dryRun !== dryRun || data?.operation !== operation ||
        data.contract !== contract || data.access !== 'read' || data.permission !== 'enabled' ||
        data.route !== 'controller' || reply.actionId || (dryRun && Object.hasOwn(data, 'result'))) {
      invalid(dryRun ? 'lab-mcp-preview-mismatch' : 'lab-mcp-read-unconfirmed');
    }
    return data.result;
  };
  await read(true);
  await evidence.check('controller', operation, async () => {
    const detail = await read(false);
    validateLabDetail(detail, item, target);
    evidence.report.observation = { mcp: { catalog: true, preview: true, identity: true } };
    if (typeof detail.Running === 'boolean') evidence.report.observation.managerRunning = detail.Running;
  });
}

export async function recheckLab(client, evidence, flags, source, note) {
  const { check, report } = evidence;
  const { target, items, sourceSHA256 } = source;
  const slot = flags.recheck;
  const item = items.find(row => row.slot === slot);
  if (!item) rejected();
  const scope = 'lab-' + slot;
  const result = report.recheck = { slot, sourceSHA256, started: false, persisted: false, stopped: false };
  if (flags.exercise) result.exercise = flags.exercise;
  if (source.previousCycle) result.previousCycle = source.previousCycle;
  if (source.deploymentRun) {
    result.deploymentRun = source.deploymentRun;
    result.previousDeployment = source.previousDeployment;
  }
  if (source.inspectionReport) result.inspectionReport = source.inspectionReport;
  const controller = (op, args = {}, verify) => check('controller', op, () => op === 'ADSModule/UpdateInstanceInfo'
    ? client.executeOperation(op, args, undefined, '2026-12-12')
    : client.executeOperation(op, args), verify);
  const catalog = await evidence.catalog(client, flags, 'controller');
  if (report.catalogs.controller.version !== '2.8.0.8') invalid('unexpected-recheck-controller-version');
  requireMethods(catalog, report.catalogs.controller, ['ADSModule/GetInstances', 'ADSModule/GetInstance',
    'ADSModule/ManageInstance', 'ADSModule/StartInstance', 'ADSModule/StopInstance', 'Core/GetTasks']);
  const required = { cycle: 'RestartInstance', diagnostics: 'GetInstanceLiveSettings',
    adslabel: 'UpdateInstanceInfo', adsview: 'SetInstanceConfig', adspause: 'SetInstanceSuspended' }[flags.exercise];
  if (required) requireMethods(catalog, report.catalogs.controller, ['ADSModule/' + required]);
  const view = async () => inventory(await controller('ADSModule/GetInstances'));
  const lookup = async running => checkLabManager(await view(), item, target, running);
  const waitForIdle = async () => {
    for (let n = 0; (await controller('Core/GetTasks')).length; n++) {
      if (n === 30) invalid('lab-tasks-need-review');
      await delay(1000);
      await lookup(true);
    }
  };
  const confirm = async running => {
    for (let attempt = 0; attempt < 31; attempt++) {
      if ((await lookup()).Running === running) return;
      if (attempt < 30) await delay(1000);
    }
    invalid(running ? 'lab-start-not-confirmed' : 'lab-stop-not-confirmed');
  };
  // Status observations can run while the manager lease is held. Only an
  // explicitly requested managed login can read the exact game state.
  if (flags.observe) {
    if (flags.mcp) return observeWithMcp(client, item, target, evidence);
    const row = await lookup();
    const statuses = await controller('ADSModule/GetInstanceStatuses');
    const detail = await controller('ADSModule/GetInstance', { InstanceId: item.id });
    validateLabDetail(detail, item, target);
    const matches = statuses.filter(entry => {
      const ids = [entry?.InstanceID, entry?.InstanceId].filter(value => value != null);
      if (!ids.length) ids.push(entry?.Id);
      return ids.every(value => String(value).toLowerCase() === item.id);
    });
    const state = source => normalizeAppState(source?.AppState ?? source?.appState ?? source?.ApplicationState
      ?? source?.State ?? source?.state ?? source?.Metrics?.State ?? source?.ApplicationStatus?.State);
    report.observation = { managerRunning: row.Running, game: state(row), detail: state(detail), matched: matches.length === 1,
      status: matches.length === 1 ? state(matches[0]) : 'Undefined' };
    report.observation.suspended = inventorySuspension(row);
    if (row.Running && flags['managed-login']) {
      await lookup(true);
      await evidence.withManager(client, scope, item.id, async manager => {
        await evidence.catalog(manager, flags, scope, undefined, info => {
          validateManagerModule(info, item);
          if (!info.InstanceID && !info.InstanceId) invalid('unverified-manager-id');
        });
        if (report.catalogs[scope].version !== '2.8.0.10' || report.catalogs[scope].minecraft28?.matched !== 160) {
          invalid('unexpected-recheck-manager-version');
        }
        const read = (op, args = {}) => check(scope, op, () => manager.executeOperation(op, args, undefined, '2026-12-13'));
        report.observation.direct = state(await read('Core/GetStatus'));
        report.observation.tasks = (await read('Core/GetTasks')).length;
        if (report.observation.direct === 'Stopped' && report.observation.tasks === 0) {
          const setting = await read('Core/GetConfig', { node: viewNode });
          if (setting?.Node === viewNode && [4, 5, '4', '5'].includes(setting.CurrentValue)) {
            report.observation.viewDistance = Number(setting.CurrentValue);
          }
        }
        if (report.observation.direct === 'AwaitingUserInput' || report.observation.direct === 'Failed') {
          report.observation.startup = await inspectStartup(read);
        }
      });
    }
    return;
  }
  const release = acquireInstanceOperation(client.getApiUrl(), item.id);
  try {
    const recovering = flags.exercise === 'recoverview';
    const control = ['adsview', 'adspause'].includes(flags.exercise);
    if (recovering && !source.interruptedView) invalid('unverified-view-interruption');
    const fleet = await view();
    for (const peer of items) checkLabManager(fleet, peer, target, recovering && peer === item);
    validateLabDetail(await controller('ADSModule/GetInstance', { InstanceId: item.id }), item, target);
    // A completed stop can remain in the controller task list briefly.
    // Recheck only the read, then revalidate both identities before a start.
    for (let attempt = 0; attempt <= 10; attempt++) {
      report.pendingTasks = (await controller('Core/GetTasks')).length;
      if (!report.pendingTasks) break;
      if (attempt === 10) invalid('lab-tasks-need-review');
      await delay(1000);
    }
    if (flags.exercise === 'manageraccess') {
      requireMethods(catalog, report.catalogs.controller, accessMethods);
      const recheck = async () => {
        const fresh = await view();
        for (const peer of items) checkLabManager(fresh, peer, target, false);
        validateLabDetail(await controller('ADSModule/GetInstance', { InstanceId: item.id }), item, target);
      };
      await checkManagerAccess({ item, controller, recheck, result, note, execute: flags.execute });
      return;
    }
    const verifyLabel = flags.exercise === 'adslabel'
      ? await checkLabLabel({ source, item, view, controller, note, execute: flags.execute, result })
      : undefined;
    if (!flags.execute) return;
    const current = await view();
    for (const peer of items) checkLabManager(current, peer, target, recovering && peer === item);
    await lookup(recovering);
    if (recovering) note('running-manager-confirmed', item);
    else {
      note('start-requested', item);
      await controller('ADSModule/StartInstance', { InstanceName: item.name }, () => confirm(true));
      result.started = true;
      note('manager-started', item);
    }
    await waitForManager(client, item, lookup, result);
    let safeToStop = false;
    try {
      const inspect = async (scope, after = false) => evidence.withManager(client, scope, item.id, async manager => {
        const local = (op, args = {}, verify) => check(scope, op,
          () => manager.executeOperation(op, args, undefined, '2026-12-13'), verify);
        const stopped = async () => {
          await lookup(true);
          const state = await local('Core/GetStatus');
          if (normalizeAppState(state.State ?? state.AppState ?? state.state ?? state.appState) !== 'Stopped') invalid('lab-game-not-stopped');
        };
        const methods = await evidence.catalog(manager, flags, scope, undefined, info => {
          validateManagerModule(info, item);
          if (!info.InstanceID && !info.InstanceId) invalid('unverified-manager-id');
        });
        const summary = report.catalogs[scope];
        if (summary.version !== '2.8.0.10' || summary.minecraft28?.matched !== 160) invalid('unexpected-recheck-manager-version');
        requireMethods(methods, summary, ['Core/GetStatus', 'Core/GetTasks', fileOp('GetDirectoryListing'), fileOp('ReadFileChunk')]);
        await stopped();
        try {
          await confirmPersistence(item, local);
          result.persisted = true;
          note('persistence-verified', item);
          if (flags.exercise) {
            const options = { item, exercise: flags.exercise, local, stopped, note, result, source };
            const checkedFile = (op, action) => check(scope, fileOp(op), action);
            const gameEndpoint = async port => {
              const ports = await local('Core/GetPortSummaries');
              const latest = await view();
              const row = checkLabManager(latest, item, target, true);
              const endpoint = managedEndpoint(latest, target, row, ports, port);
              if (endpoint) {
                const summary = ports.find(p => Number(p.Port ?? p.PortNumber) === port);
                const listening = summary.Listening ?? summary.IsListening;
                (result.portChecks ??= []).push(typeof listening === 'boolean' ? listening : null);
              }
              return endpoint;
            };
            if (recovering || control) await inspectManagerControl({ ...options, lookup }, after);
            else if (['cycle', 'adslabel'].includes(flags.exercise)) await verifyStoppedWorld(options);
            else if (flags.exercise === 'snapshot') await captureWorld({ ...options, manager, checkedFile });
            else if (flags.exercise === 'stageworld') await stageWorld({ ...options, manager, checkedFile });
            else if (flags.exercise === 'playback') await playRestoredWorld({ ...options, manager, checkedFile });
            else if (flags.exercise === 'integrity') {
              requireMethods(methods, summary, ['Core/GetUserList', 'Core/GetConfigs', 'Core/GetConfig', 'Core/GetPortSummaries',
                fileOp('CalculateFileMD5Sum'), 'LocalFileBackupPlugin/GetBackups']);
              await verifyRetainedWorld({ ...options, manager, checkedFile, gameEndpoint });
            } else if (['forceexit', 'sleepcycle', 'scorepulse'].includes(flags.exercise)) {
              const manual = flags.exercise === 'sleepcycle', scheduled = flags.exercise === 'scorepulse';
              const specific = scheduled ? [...intervalMethods, ...scoreMethods] : ['Core/SendConsoleMessage',
                ...(manual ? ['Core/Sleep', 'Core/GetPortSummaries', 'Core/GetConfigs', 'Core/SetConfig'] : ['Core/Kill'])];
              requireMethods(methods, summary, [...specific, 'Core/Start', 'Core/Stop', 'Core/GetUserList',
                'Core/GetUpdates', fileOp('CreateDirectory'), fileOp('RenameDirectory'),
                fileOp('WriteFileChunk')]);
              const verifyManager = async () => {
                await lookup(true);
                const details = await local('Core/GetModuleInfo');
                validateManagerModule(details, item);
                if (!details.InstanceID && !details.InstanceId) invalid('unverified-manager-id');
                return details;
              };
              const drill = { ...options, manager, checkedFile, verifyManager, gameEndpoint };
              if (scheduled && !scheduleCapabilities(await local('Core/GetScheduleData')).scoreRead) {
                invalid('scheduled-score-unavailable');
              }
              await stageWorld(drill);
              if (!result.originalWorldIntact || !result.uploadVerified) invalid('unconfirmed-restored-world');
              delete result.originalWorldIntact;
              await playRestoredWorld(drill);
              if (scheduled) {
                if (!result.scheduledScore?.confirmed || !result.scheduledScore.deleted || !result.intervalTrial?.restored) {
                  invalid('unconfirmed-score-trial');
                }
              } else if (manual) {
                if (!result.sleepMode?.restored || !result.manualSleep?.confirmed || !result.manualSleep.closed) invalid('manual-sleep-unconfirmed');
              } else if (!result.forcedExit?.confirmed) invalid('forced-exit-unconfirmed');
            } else if (flags.exercise === 'worldplan') await worldPlan(options);
            else if (flags.exercise === 'diagnostics') {
              const liveSettings = async () => {
                await lookup(true);
                return controller('ADSModule/GetInstanceLiveSettings', { instanceId: item.id });
              };
              await checkDiagnostics({ ...options, liveSettings });
            } else if (flags.exercise === 'versions') await refreshVersions(options);
            else if (flags.exercise === 'pause') await checkSuspension({ ...options, managerRow: () => lookup(true) });
            else if (['backupspace', 'backupcopy'].includes(flags.exercise)) {
              requireMethods(methods, summary, ['Core/GetUserList', 'Core/GetConfig', 'Core/GetConfigs', 'Core/GetSettingsSpec',
                'Core/GetPermissionsSpec', 'Core/CurrentSessionHasPermission', fileOp('CalculateFileMD5Sum'), 'LocalFileBackupPlugin/GetBackups']);
              await verifyStoppedWorld(options);
              if (flags.exercise === 'backupspace') await inspectLocalSpace(options);
              else {
                requireMethods(methods, summary, ['LocalFileBackupPlugin/TakeBackup', 'LocalFileBackupPlugin/DeleteLocalBackup']);
                await checkSavedArchive(options);
                await checkTemporaryBackup(options);
                await verifyStoppedWorld(options);
              }
            } else if (flags.exercise === 'manifest') {
              requireMethods(methods, summary, ['Core/GetUserList', 'Core/GetConfig', 'Core/GetConfigs',
                ...['CalculateFileMD5Sum', 'CreateDirectory', 'DownloadFileFromURL', 'TrashDirectory'].map(fileOp)]);
              await verifyStoppedWorld(options);
              await checkManifest(options);
              await verifyStoppedWorld(options);
            } else if (flags.exercise === 'settingscache') {
              requireMethods(methods, summary, ['Core/GetUserList', 'Core/GetConfig', 'Core/GetConfigs', 'Core/GetSettingsSpec',
                'Core/GetScheduleData', 'Core/RefreshSettingsSourceCache', fileOp('CalculateFileMD5Sum')]);
              await refreshSettingsCache(options);
            } else if (flags.exercise === 'emptyplayer') {
              requireMethods(methods, summary, ['Core/GetUserList', playerInfo]);
              await checkEmptyPlayer(options);
            } else if (flags.exercise === 'emptyhistory') {
              requireMethods(methods, summary, ['Core/GetUserList', playerHistory]);
              await checkEmptyHistory(options);
            } else if (flags.exercise === 'auditwindow') {
              requireMethods(methods, summary, ['Core/GetUserList', 'Core/GetAuditLogEntries']);
              await checkAuditWindow(options);
            } else if (['intervaltrial', 'taskplace', 'runwait', 'runstamp', 'emptystamp'].includes(flags.exercise)) {
              const tasks = ['runwait', 'runstamp'].includes(flags.exercise) ? ['Core/AddTask', 'Core/DeleteTask', 'Core/RunEventTriggerImmediately'] :
                flags.exercise === 'taskplace' ? taskMethods : flags.exercise === 'emptystamp' ? ['Core/RunEventTriggerImmediately'] : [];
              requireMethods(methods, summary, [...intervalMethods, ...tasks]);
              await checkInterval(options);
            } else if (['eventempty', 'eventreturn'].includes(flags.exercise)) {
              requireMethods(methods, summary, eventMethods);
              await checkEvent(options);
            } else if (flags.exercise === 'scheduleplan') {
              requireMethods(methods, summary, ['Core/GetUserList', 'Core/GetScheduleData', 'Core/GetTimeIntervalTrigger']);
              await inspectSchedule(options);
            } else if (flags.exercise === 'storefilters') {
              requireMethods(methods, summary, ['Core/GetUserList', 'StorePlugin/GetAvailableStores', 'StorePlugin/GetStoreFilterKeys',
                'StorePlugin/GetStoreFilterSelections', 'StorePlugin/GetStoreFilterValues', 'StorePlugin/SetStoreFilterSelections']);
              await checkStoreFilters(options);
            } else if (flags.exercise === 'store') await readStore(options);
            else if (flags.exercise === 'resources') {
              await inspectResources({ ...options, managerRow: await lookup(true) });
            } else if (['boot', 'reload', 'protocol', 'deploy', 'deployrunning'].includes(flags.exercise)) {
              if (['deploy', 'deployrunning'].includes(flags.exercise)) {
                await deployCopy({ ...options, manager, checkedFile, gameEndpoint, scope, check });
              } else await runWorld({ ...options, gameEndpoint, acceptEula: Boolean(flags['accept-minecraft-eula']) });
            } else if (flags.exercise === 'release') await checkGameRelease(options);
            else if (flags.exercise === 'install') await installGame(options);
            else if (['layout', 'metadata'].includes(flags.exercise)) await inspectGameLayout(options);
            else if (flags.exercise === 'configure') await configureGame(options);
            else if (flags.exercise === 'gameconfig') await checkGameConfig(options);
            else if (flags.exercise === 'gameplan') await checkGamePlan(options);
            else if (flags.exercise === 'sticky') {
              requireMethods(methods, summary, ['Core/GetUserList', 'LocalFileBackupPlugin/GetBackups', 'LocalFileBackupPlugin/SetBackupSticky']);
              await checkBackupPin(options);
            } else if (flags.exercise === 'sync') {
              requireMethods(methods, summary, ['Core/GetUserList', ...['CreateDirectory', 'WriteFileChunk', 'TrashFile', 'RenameDirectory'].map(fileOp)]);
              const { checkSync } = await import('./amp-lab-sync.mjs');
              await checkSync({ ...options, manager, checkedFile });
            } else if (Object.hasOwn(transferMethods, flags.exercise)) {
              const files = transferMethods[flags.exercise];
              requireMethods(methods, summary, ['Core/GetUserList', ...['CreateDirectory', ...files].map(fileOp)]);
              await checkUpload(options);
            } else if (flags.exercise === 'uploadstatus') {
              requireMethods(methods, summary, ['Core/GetUserList']);
              await inspectUpload(options);
            } else if (flags.exercise === 'backup') await checkLocalBackup(options);
            else if (flags.exercise === 'inventory') await inspectLocalBackup(options);
            else if (['inspect', 'restore'].includes(flags.exercise)) await checkRestore(options);
            else await checkStorage(options);
            await stopped();
            await confirmPersistence(item, local);
            result.originalsIntact = true;
            note('originals-verified', item);
            return;
          }
          // Fixed, outcome-only queries on the empty manager. Do not save
          // player lists, event data or raw server responses in evidence.
          for (const [op, args] of extraReads) {
            if (!methods[op.split('/')[0]]?.[op.split('/')[1]]) continue;
            try { await local(op, args); }
            catch (error) { if (!manager.getSessionId()) throw error; }
          }
        } finally {
          if (client.getSessionId() && manager.getSessionId()) {
            await stopped();
            if ((await local('Core/GetTasks')).length) invalid('lab-tasks-need-review');
            safeToStop = true;
          }
        }
      });
      await inspect(scope);
      if (control || flags.exercise === 'cycle') {
        if (!safeToStop) invalid('lab-game-not-stopped');
        if (!report.checks.some(c => c.scope === scope && c.operation === 'Core/Logout' && c.ok === true)) {
          invalid('manager-logout-unconfirmed');
        }
        await waitForIdle();
      }
      if (control) {
        const verifyAgain = async () => {
          // Allow the controller to finish propagating settings. Poll only
          // inventory, task and readiness reads before the next login.
          await delay(2500);
          await confirm(true);
          await waitForIdle();
          await waitForManager(client, item, lookup, result.managerControl);
          await inspect(scope + '-after', true);
          if (!safeToStop) invalid('lab-game-not-stopped');
        };
        safeToStop = false;
        await applyManagerControl({ item, result, note, controller, lookup, verifyAgain });
      }
      if (flags.exercise === 'cycle') {
        let attempted = false;
        const verifyAgain = async () => {
          attempted = true;
          await inspect(scope + '-after');
          if (!safeToStop) invalid('lab-game-not-stopped');
        };
        safeToStop = false;
        try { await restartOwned({ client, item, lookup, result, note, check, verifyAgain }); }
        finally {
          // A lost response is not permission to repeat the restart. Check
          // a still-running manager once before deciding whether to stop it.
          if (!attempted && client.getSessionId() && (await lookup()).Running === true) {
            await waitForManager(client, item, lookup, {});
            await verifyAgain();
          }
        }
      }
    } finally {
      if (safeToStop && client.getSessionId()) {
        await lookup(true);
        await stopLabManager(controller, item, result, note, () => confirm(false));
        if (verifyLabel) await verifyLabel();
      }
    }
    if (!result.stopped) invalid('lab-stop-not-confirmed');
  } finally { release(); }
}
