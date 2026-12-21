// Shared validation for the live preflight and the offline receipt review.
// A prior restore, a playable world and a separate local archive are required
// before a test backup can be created. The original is never a delete target.
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { requireOrdered, verifiedWorldCalls } from './amp-resource-evidence.mjs';
import { recoveryOrder } from './amp-exit-evidence.mjs';
import { releaseManifest } from './amp-release-data.mjs';

const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const positive = n => Number.isSafeInteger(n) && n > 0;
const idle = ['Core/GetStatus', 'Core/GetTasks', 'Core/GetUserList'];
const list = 'FileManagerPlugin/GetDirectoryListing';
const read = 'FileManagerPlugin/ReadFileChunk';
const mkdir = 'FileManagerPlugin/CreateDirectory';
const download = 'FileManagerPlugin/DownloadFileFromURL';
const trash = 'FileManagerPlugin/TrashDirectory';
const backups = 'LocalFileBackupPlugin/GetBackups';
const permission = 'Core/CurrentSessionHasPermission';
const check = value => { if (!value) throw new Error('Unverified manager file or backup receipt.'); };
export const folderOperation = 'FileManagerPlugin/UploadFolder';
export const folderEvents = ['upload-folder-requested', 'folder-upload-requested', 'upload-verified'];

export function verifyFolders(reports, validateRestart) {
  check(Array.isArray(reports) && isDeepStrictEqual(reports.map(r => r?.recheck?.slot), ['A', 'B']));
  for (const report of reports) {
    const row = report.recheck;
    check(row.exercise === 'folderbase64' && row.originalsIntact === true &&
      isDeepStrictEqual(row.upload, { folder: true, verified: true }));
    requireOrdered(validateRestart(report), [...idle, list, mkdir, list, list, ...idle, list,
      folderOperation, list, read, ...idle, list, read], new Set([mkdir, folderOperation]));
  }
}

export const fileEvents = {
  manifest: ['release-folder-requested', 'release-download-requested', 'release-download-verified',
    'release-trash-requested', 'release-folder-trashed'],
  backupspace: ['local-capacity-reviewed'],
  backupcopy: ['local-capacity-reviewed', 'temporary-backup-requested', 'temporary-backup-verified',
    'temporary-removal-requested', 'original-backup-verified'],
};

export function requireFileEvents(step, slot, report, events) {
  check(report?.recheck?.slot === slot && report.recheck.exercise === step && report.recheck.originalsIntact === true &&
    events.every(e => e.slot === slot) && isDeepStrictEqual(events.map(e => e.event),
      ['start-requested', 'manager-started', 'persistence-verified', ...fileEvents[step],
        'originals-verified', 'stop-requested', 'manager-stopped']));
}

export function verifyManifestReceipt(row, calls, source) {
  const data = row.manifest;
  check(row.originalsIntact === true && row.exercise === 'manifest' && source.version === releaseManifest.version &&
    data?.bytes === releaseManifest.bytes && data.digest === releaseManifest.sha256 && positive(data.polls) && data.polls <= 31 &&
    data.verified === true && data.rechecked === true && data.trashed === true);
  const world = verifiedWorldCalls(calls, row, source.gameProof, source.version);
  const wait = Array.from({ length: data.polls }, () => ['Core/GetStatus', 'Core/GetTasks']).flat();
  requireOrdered(calls, [...world, ...idle, list, mkdir, list, list, ...idle, list, list, download,
    ...wait, list, list, read, ...idle, list, list, read, trash, list, ...world], new Set([mkdir, download, trash]));
}

function spaceChecks(row, source) {
  const space = row.backupSpace;
  const { count, total, individual } = space?.limits ?? {};
  const prior = source.backupPlan;
  check(prior?.priorFixture === true && prior.count === 1 && space?.original === true && space.capacity === true &&
    typeof space.allowed === 'boolean' && row.inspectionReport === source.inspectionReport &&
    space.restoreReport === source.pinSource.restoreReport && space.fingerprint === source.pinSource.fingerprint &&
    [count, total, individual].every(positive) && count >= 2 && total > individual &&
    count === prior.limits['LocalFileBackupPlugin.Limits.MaxBackupCount'] &&
    total === prior.limits['LocalFileBackupPlugin.Limits.MaxTotalSizeMB'] &&
    individual === prior.limits['LocalFileBackupPlugin.Limits.MaxIndividualSizeMB']);
  return [...idle, backups, 'Core/GetSettingsSpec', 'Core/GetPermissionsSpec', ...(space.allowed ? [permission] : [])];
}

export function verifySpaceReceipt(report, calls, source) {
  const row = report.recheck;
  check(row.originalsIntact === true && row.exercise === 'backupspace');
  const world = verifiedWorldCalls(calls, row, source.gameProof, source.version);
  requireOrdered(calls, [...world, ...spaceChecks(row, source)], new Set([permission]));
  return digest(report);
}

const take = 'LocalFileBackupPlugin/TakeBackup', remove = 'LocalFileBackupPlugin/DeleteLocalBackup';
export const fileOnly = new Set([download, permission, remove]);
const hash = /^[a-f0-9]{64}$/;

function pollCalls(states) {
  check(Array.isArray(states) && states.length >= 1 && states.length <= 91 && states.at(-1) === 'ready' &&
    states.slice(0, -1).every(state => state === 'busy' || state === 'waiting'));
  return states.flatMap(state => ['Core/GetStatus', 'Core/GetTasks', ...(state === 'busy' ? [] : [backups])]);
}

export function verifyCopyReceipt(row, calls, source) {
  const data = row.temporaryBackup;
  check(row.originalsIntact === true && row.exercise === 'backupcopy' && row.backupSpace?.allowed === true && data?.created === true && data.deleted === true &&
    data.retained === true && hash.test(data.spaceReport) && data.spaceReport === source.spaceReport &&
    hash.test(data.copy) && data.copy !== source.pinSource.fingerprint);
  const world = verifiedWorldCalls(calls, row, source.gameProof, source.version);
  const readiness = spaceChecks(row, source);
  requireOrdered(calls, [...world, ...readiness, ...idle, backups, take, ...pollCalls(data.creation),
    ...idle, backups, remove, ...pollCalls(data.removal), ...idle, backups, ...world], new Set([permission, take, remove]));
}

// The final inventory must read the exact number of directory listings and
// file chunks in one previously verified pass, with no writes in between.
export function verifyIntegrityReports(reports, recovery, storage, validateRestart) {
  check(Array.isArray(reports) && isDeepStrictEqual(reports.map(r => r?.recheck?.slot), ['A', 'B']));
  const ports = 'Core/GetPortSummaries';
  const endpoint = [...idle, list, ports];
  for (const report of reports) {
    const row = report.recheck, slot = row.slot, data = row.integrity;
    const { inspect, restore } = storage[slot];
    const { worldplan, snapshot, stageworld, playback } = recovery[slot];
    const plan = worldplan.recheck.worldPlan;
    check(row.exercise === 'integrity' && row.originalsIntact === true && row.inspectionReport === digest(inspect) &&
      data?.matched === true && data.backupMatched === true && data.idle === true && hash.test(data.content) &&
      data.files === plan.files && data.directories === plan.directories && data.bytes === plan.bytes &&
      data.snapshot === snapshot.recheck.snapshot.digest && isDeepStrictEqual(row.portChecks, [false, false]) &&
      isDeepStrictEqual(data.backup, { fingerprint: restore.recheck.fingerprints.backup, restoreReport: digest(restore) }));
    const calls = validateRestart(report);
    const proof = { ...playback.recheck.gameProof, playback: digest(playback) };
    const world = verifiedWorldCalls(calls, row, proof, playback.recheck.gameVersion);
    const ops = entry => validateRestart(entry).map(c => c.operation);
    const { stage } = recoveryOrder(ops(stageworld), ops(playback), plan);
    const tree = Array(plan.directories + 1).fill(list);
    // The upload's read-back, staging copy and original each have one pass.
    const chunks = stage.slice(stage.lastIndexOf('FileManagerPlugin/WriteFileChunk') + 1, -8)
      .filter(op => op === read).length / 3;
    check(positive(chunks));
    requireOrdered(calls, [...world, ...tree, ...endpoint, ...tree, ...Array(chunks).fill(read),
      ...tree, ...tree, backups, ...endpoint], new Set());
    for (const call of calls.filter(c => c.operation === ports)) {
      const next = report.checks[report.checks.indexOf(call) + 1];
      check(next?.scope === 'controller' && next.operation === 'ADSModule/GetInstances');
    }
  }
}

export function verifyManagerFiles(reports, games, recovery, storage, validateRestart) {
  const groups = { A: {}, B: {} };
  for (const report of reports) {
    const row = report?.recheck;
    check(['A', 'B'].includes(row?.slot) && Object.hasOwn(fileEvents, row.exercise) && !Object.hasOwn(groups[row.slot], row.exercise));
    groups[row.slot][row.exercise] = report;
  }
  const receipts = group => Object.fromEntries(Object.entries(group).map(([step, report]) => [step, digest(report)]));
  for (const [slot, { manifest, backupspace, backupcopy }] of Object.entries(groups)) {
    check(manifest && backupspace && backupcopy);
    const gameProof = receipts(games[slot]);
    const version = games[slot].install.recheck.gameVersion;
    verifyManifestReceipt(manifest.recheck, validateRestart(manifest), { gameProof, version });
    const { restore, inspect } = storage[slot];
    const source = { gameProof: { ...gameProof, ...receipts(recovery[slot]) }, version,
      backupPlan: recovery[slot].worldplan.recheck.backupPlan, inspectionReport: digest(inspect),
      pinSource: { fingerprint: restore.recheck.fingerprints.backup, restoreReport: digest(restore) } };
    source.spaceReport = verifySpaceReceipt(backupspace, validateRestart(backupspace), source);
    verifyCopyReceipt(backupcopy.recheck, validateRestart(backupcopy), source);
  }
}
