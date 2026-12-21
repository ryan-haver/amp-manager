// Offline review of private, user-selected receipts. Validate the entire
// chain for both managers before admitting even one storage operation.
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';

const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const sha256 = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const file = op => 'FileManagerPlugin/' + op;
const backup = op => 'LocalFileBackupPlugin/' + op;
const read = file('ReadFileChunk');
const list = file('GetDirectoryListing');
const inventory = backup('GetBackups');
export const pinOperation = backup('SetBackupSticky');
const tasks = 'Core/GetTasks';
const state = 'Core/GetStatus';
const statusReads = new Set([state, tasks, list, inventory]);
const copy = [file('CreateDirectory'), read, file('CopyFile'), read];
const stages = {
  archive: [...copy, file('CreateDirectory'), read, file('CreateArchive'), file('ExtractArchive'), read],
  backup: [backup('RefreshBackupList'), backup('TakeBackup')],
  inventory: [],
  chunks: [...copy, file('RenameDirectory'), read, file('WriteFileChunk'), file('WriteFileChunk'),
    read, read, file('TrashFile'), read, file('TrashDirectory')],
  inspect: [read],
  restore: [read, read, file('RenameFile'), read, backup('RestoreBackup'), read, read],
  sticky: [pinOperation, pinOperation],
};
const mutations = new Set(Object.values(stages).flat().filter(op => op !== read));
export const storageOnly = new Set([...mutations].filter(op =>
  ![file('CreateDirectory'), file('RenameFile'), file('WriteFileChunk')].includes(op)));

function requireProof(condition) {
  if (!condition) throw new Error('Expected linked storage reports with verified local backups, restoration and intact originals.');
}

export const transferOnly = new Set(['ReleaseFileUploadLock', 'ChangeExclusion', 'DownloadFolderAsZip'].map(file));
export const transferEvents = {
  resumepart: ['upload-close-requested', 'upload-partial-verified', 'upload-resume-requested',
    'upload-resume-verified', 'upload-closed'],
  exclusion: ['exclude-requested', 'exclude-verified', 'include-requested', 'include-verified', 'inclusion-rechecked'],
  zipfolder: ['folder-zip-requested', 'folder-zip-verified'],
};

// All three drills require fresh scratch space and an exact marker read
// after the last action. Never count legacy append or a download link.
function validateTransfer(rows, result) {
  const kind = result.exercise;
  const idle = [state, tasks, 'Core/GetUserList'];
  const checked = [...idle, list, read];
  const write = file('WriteFileChunk');
  const change = file('ChangeExclusion');
  const expected = ['Core/Login', 'Core/GetModuleInfo', 'Core/GetAPISpec', state, list, list, read, read,
    ...idle, list, file('CreateDirectory'), list, list, ...idle, list, write];
  const upload = kind === 'resumepart' ? { partial: true, resumed: true, closed: true, verified: true } : { verified: true };
  requireProof(isDeepStrictEqual(result.upload, upload) && result.priorMarker === undefined &&
    !result.appendObservation && !result.uploadObservation);
  if (kind === 'resumepart') {
    expected.push(file('ReleaseFileUploadLock'), list, read, ...checked, write, list, read);
  } else if (kind === 'zipfolder') {
    const type = result.folderZip?.kind;
    requireProof(['inline', 'sibling'].includes(type) && result.folderZip.verified === true);
    expected.push(list, read, ...checked, list, file('DownloadFolderAsZip'));
    if (type === 'sibling') expected.push(list, read);
  } else {
    requireProof(kind === 'exclusion' && isDeepStrictEqual(result.exclusion,
      { originalIncluded: true, excluded: true, restored: true }));
    expected.push(list, read, ...checked, change, ...checked);
    // Some versions expose a separate rule file on both reads. Others
    // expose the exclusion on the marker's directory entry.
    const ruleRead = rows[expected.length]?.operation === read;
    if (ruleRead) expected.push(read);
    expected.push(...checked);
    if (ruleRead) expected.push(read);
    expected.push(change, ...checked, ...checked);
  }
  expected.push(...checked, state, list, list, read, read, state, tasks, 'Core/Logout');
  requireProof(isDeepStrictEqual(rows.map(r => r.operation), expected));
  for (const row of rows) {
    const action = row.operation === file('CreateDirectory') || row.operation === write || transferOnly.has(row.operation);
    requireProof(row.ok === true && !row.failure && !row.skipped && (action
      ? row.acknowledged === true && row.confirmed === true
      : row.acknowledged === undefined && row.confirmed === undefined));
  }
}

// The two previews must bracket a verified apply. Preserve the exact readbacks
// before trash and after the move, even though they add no new method names.
export function validateSyncCalls(rows, result) {
  const checked = result.sync?.seedTargetsChecked === true;
  requireProof(result.exercise === 'sync' && result.originalsIntact === true && isDeepStrictEqual(result.sync,
    { ...(checked ? { seedTargetsChecked: true } : {}), seeded: true, preview: true, applied: true,
      converged: true, moved: true, downloaded: true }));
  const create = file('CreateDirectory'), write = file('WriteFileChunk');
  const trash = file('TrashFile'), move = file('RenameDirectory');
  const idle = [state, tasks, 'Core/GetUserList', list];
  const tree = [list, list], layout = [...tree, list];
  const inventory = [...layout, read, read, read];
  const put = [...idle, ...tree, write, ...tree, read];
  const operations = [
    'Core/Login', 'Core/GetModuleInfo', 'Core/GetAPISpec', state, list, list, read, read,
    // Create a fresh folder, create its empty child, then seed and verify three files.
    // Current transports also check the destination before creating the child.
    list, ...idle, list, create, ...tree, list, ...tree, ...(checked ? tree : []), ...idle, ...tree, create, ...layout,
    ...put, ...put, ...put, ...inventory,
    // Preview, recompute, upload, update, check both changed files, then trash the obsolete marker.
    ...inventory, ...inventory, ...put, ...idle, ...tree, read, write, ...tree, read,
    ...layout, read, read, ...tree, read, ...idle, ...inventory, read, trash, ...tree, ...tree,
    // Preview again, move with verified contents, download and recheck the final layout.
    ...inventory, list, ...idle, ...inventory, move, ...inventory, list,
    ...inventory, read, read, read, ...layout,
    state, list, list, read, read, state, tasks, 'Core/Logout',
  ];
  requireProof(isDeepStrictEqual(rows.map(row => row.operation), operations));
  for (const row of rows) {
    const action = [create, write, trash, move].includes(row.operation);
    requireProof(action ? row.acknowledged === true && row.confirmed === true :
      row.acknowledged === undefined && row.confirmed === undefined);
  }
}

function validateCalls(rows, result, delayed) {
  const kind = result.exercise;
  const calls = rows.map(row => row.operation);
  const prior = result.priorMarker;
  if (prior !== undefined) {
    requireProof(['archive', 'chunks'].includes(kind) &&
      ['unchanged', 'appended', 'replaced', 'encoded-text', 'different', 'multiple', 'absent'].includes(prior));
  }
  const priorRead = prior && !['multiple', 'absent'].includes(prior);
  if (kind === 'sticky') {
    const check = [state, tasks, 'Core/GetUserList', inventory];
    requireProof(isDeepStrictEqual(calls.slice(8, -8), [...check, pinOperation, ...check, ...check, pinOperation, ...check]));
  }
  const comparable = calls.filter(op => !statusReads.has(op) && !(kind === 'sticky' && op === 'Core/GetUserList') &&
    !(['inspect', 'restore'].includes(kind) && op === file('CalculateFileMD5Sum')));
  const expected = ['Core/Login', 'Core/GetModuleInfo', 'Core/GetAPISpec', read, read,
    ...(priorRead ? [read] : []), ...stages[kind], ...(delayed ? [] : [read, read]), 'Core/Logout'];
  requireProof(isDeepStrictEqual(comparable, expected)
    && isDeepStrictEqual(calls.slice(0, 8), ['Core/Login', 'Core/GetModuleInfo', 'Core/GetAPISpec', state, list, list, read, read])
    && (delayed || isDeepStrictEqual(calls.slice(-8, -3), [state, list, list, read, read]))
    && isDeepStrictEqual(calls.slice(-3), [state, tasks, 'Core/Logout']));
  const backups = calls.filter(op => op === inventory).length;
  if (kind === 'backup') {
    const refresh = calls.indexOf(backup('RefreshBackupList')), take = calls.indexOf(backup('TakeBackup'));
    requireProof(calls[refresh - 1] === inventory && calls.slice(refresh + 1, take).includes(inventory)
      && calls[take + 1] === inventory && calls.slice(take + 1).includes(tasks));
    requireProof(result.backupFields?.id === 'Id' && result.backupFields.label === 'Name');
    if (delayed) requireProof(result.backupFields.size === undefined && result.backup === undefined);
    else requireProof(result.backup === true && ['CompressedSizeBytes', 'TotalSizeBytes'].includes(result.backupFields.size));
  } else {
    const counts = { archive: 0, chunks: 0, inventory: 1, inspect: 1, restore: 2, sticky: 4 };
    requireProof(backups === counts[kind]);
    if (kind === 'restore') requireProof(calls[calls.indexOf(backup('RestoreBackup')) - 1] === inventory);
  }

  let firstPart = true;
  for (const row of rows) {
    if (delayed && row.operation === backup('TakeBackup')) {
      requireProof(row.ok === false && row.failure === 'lab-backup-unconfirmed'
        && row.acknowledged === true && row.confirmed === false && !row.skipped);
      continue;
    }
    requireProof(row.ok === true && !row.failure && !row.skipped && row.confirmed !== false && row.acknowledged !== false);
    if (!mutations.has(row.operation)) continue;
    // AMP verifies multipart content only after the final chunk closes the file.
    if (firstPart && row.operation === file('WriteFileChunk')) {
      requireProof(row.acknowledged === undefined && row.confirmed === undefined);
      firstPart = false;
    } else requireProof(row.acknowledged === true && row.confirmed === true);
  }
}

function validateChain(chain) {
  const { archive, chunks, inventory, inspect, restore } = chain;
  const shape = inventory.recheck.structure;
  requireProof(archive.recheck.copied === true && archive.recheck.archived === true && archive.recheck.extracted === true
    && chunks.recheck.copied === true && chunks.recheck.multipart === true && chunks.recheck.trashed === true
    && inventory.recheck.localRecord === true && shape?.TotalSizeBytes === 'positive' && shape.CompressedSizeBytes === 'positive'
    && shape.StoredLocally === true && shape.StoredRemotely === false && shape.Sticky === false
    && shape.Failed !== true && shape.Cancelled !== true && shape.Complete !== false);
  const sources = Object.fromEntries(['archive', 'backup', 'inventory', 'chunks'].map(stage => [stage, digest(chain[stage])]));
  for (const { recheck } of [inspect, restore]) {
    requireProof(recheck.verifiedRoot === true && recheck.smallFixture === true && recheck.window === 'matched'
      && isDeepStrictEqual(recheck.sourceReports, sources)
      && ['source', 'backup', 'root', 'fixture'].every(k => sha256(recheck.fingerprints?.[k]))
      && recheck.restoreSource === digest(recheck.fingerprints));
  }
  requireProof(restore.recheck.inspectionReport === digest(inspect) && restore.recheck.backupRestored === true
    && isDeepStrictEqual(inspect.recheck.fingerprints, restore.recheck.fingerprints));
  if (chain.sticky) {
    const pin = chain.sticky.recheck.backupPin;
    requireProof(pin?.restoreReport === digest(restore) && pin.fingerprint === restore.recheck.fingerprints.backup &&
      pin.originalUnpinned === true && pin.pinned === true && pin.restored === true);
  }
}

export function verifyStorage(reports, validateRestart) {
  const groups = { A: {}, B: {} };
  const laterConfirmed = [];
  for (const report of reports) {
    const result = report?.recheck;
    requireProof(['A', 'B'].includes(result?.slot) && typeof result.exercise === 'string'
      && (Object.hasOwn(stages, result.exercise) || Object.hasOwn(transferEvents, result.exercise)) && !Object.hasOwn(groups[result.slot], result.exercise));
    const delayed = result.exercise === 'backup' && report.failure === 'lab-backup-unconfirmed';
    const rows = validateRestart(report, delayed);
    requireProof(delayed ? result.originalsIntact === undefined : result.originalsIntact === true);
    if (Object.hasOwn(transferEvents, result.exercise)) validateTransfer(rows, result);
    else validateCalls(rows, result, delayed);
    if (delayed) laterConfirmed.push({ scope: 'lab-' + result.slot, operation: backup('TakeBackup') });
    groups[result.slot][result.exercise] = report;
  }
  const pins = Boolean(groups.A.sticky || groups.B.sticky);
  const transfers = Object.keys(transferEvents).some(step => groups.A[step] || groups.B[step]);
  for (const group of Object.values(groups)) {
    if (transfers) requireProof(Object.keys(transferEvents).every(stage => Object.hasOwn(group, stage)));
    requireProof(Object.keys(stages).every(stage => (stage === 'sticky' && !pins) || Object.hasOwn(group, stage)));
    validateChain(group);
  }
  return { groups, laterConfirmed, pins, transfers };
}
