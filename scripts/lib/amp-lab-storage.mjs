// These exercises run on an already authenticated, stopped game after
// confirming both original fixture files. Never accept paths from a caller.
import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { normalizeAmpBackup } from '@amp-manager/amp-client';
import { isAmpFileLink as linked } from '@amp-manager/types';
import { invalid } from './amp-evidence.mjs';

const guid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
export const entry = row => row.Filename ?? row.filename ?? row.Name;
const asKey = name => String(name ?? '').trim().toLowerCase();
export const base64 = data => Buffer.from(data).toString('base64');
export const nonce = () => randomUUID().replaceAll('-', '').slice(0, 16);

// Require the raw local-only flags as well as the normalized backup. Later
// reads must reject a conflicting identity or a failed or incomplete copy,
// even when its normalized archive fingerprint has not changed.
export function localArchive(row, allowPinned = false) {
  const archive = normalizeAmpBackup(row);
  const ids = [row.Id, row.ID, row.id, row.BackupId, row.BackupID].filter(id => id != null);
  const positive = size => Number.isSafeInteger(size) && size > 0;
  if (!guid.test(archive.id) || ids.some(id => id !== archive.id) || !Number.isFinite(Date.parse(archive.createdAt)) ||
      row.StoredLocally !== true || row.StoredRemotely !== false || typeof row.Sticky !== 'boolean' ||
      (!allowPinned && row.Sticky) || archive.remote || row.Remote === true || row.IsRemote === true ||
      row.StoredOnS3 === true || row.UploadedToS3 === true || row.S3 === true || row.StoredOffsite === true ||
      row.Failed === true || row.Cancelled === true || row.Complete === false ||
      !positive(archive.compressedSizeBytes) || !positive(archive.totalSizeBytes)) invalid('unverified-local-backup');
  return archive;
}

export { linked };

export function find(rows, name, directory, required = true) {
  const matches = rows.filter(row => asKey(entry(row)) === asKey(name));
  if (!matches.length && !required) return;
  const [row] = matches;
  if (matches.length !== 1 || entry(row) !== name || (row.IsDirectory ?? row.isDirectory) !== directory ||
      linked(row)) invalid('unexpected-lab-entry');
  return row;
}

async function waitFor(verify, failure) {
  for (let attempt = 0; attempt <= 30; attempt++) {
    if (await verify()) return;
    if (attempt < 30) await delay(1000);
  }
  invalid(failure);
}

export async function quiet(stopped, call) {
  await stopped();
  if ((await call('Core/GetTasks')).length) invalid('lab-tasks-need-review');
}

// A prior failed append can leave an isolated marker. Only classify its
// bytes. Never overwrite, move or delete artifacts from another attempt.
async function priorMarker(dir, item, call, list) {
  const previous = (await list(dir)).filter(row => /^verified-[a-f0-9]{16}$/.test(entry(row)));
  if (!previous.length) return;
  if (previous.length > 1) return 'multiple';
  const name = entry(previous[0]);
  find(previous, name, true);
  const folder = dir + '/' + name;
  const file = 'append-' + name.slice('verified-'.length) + '.txt';
  if (!find(await list(folder), file, false, false)) return 'absent';
  const { Result } = await call('ReadFileChunk', { Filename: folder + '/' + file, Offset: 0, ChunkSize: 256 });
  const original = 'amp-manager trial ' + item.id;
  const suffix = ' verified';
  if (Result === base64(original)) return 'unchanged';
  if (Result === base64(original + suffix)) return 'appended';
  if (Result === base64(suffix)) return 'replaced';
  if (Result === base64(original + base64(suffix))) return 'encoded-text';
  return 'different';
}

export async function checkStorage({ item, exercise, local, stopped, note, result }) {
  if (!['archive', 'files', 'chunks'].includes(exercise)) invalid('invalid-storage-exercise');
  const dir = 'amp-manager-' + item.id;
  const baseline = base64('amp-manager baseline ' + item.id);
  const trial = base64('amp-manager trial ' + item.id);
  const call = (op, args, verify) => local('FileManagerPlugin/' + op, args, verify);
  const list = Dir => call('GetDirectoryListing', { Dir });
  const read = async (Filename, bytes) => {
    const chunk = await call('ReadFileChunk', { Filename, Offset: 0, ChunkSize: 256 });
    if (chunk.Result !== bytes) invalid('lab-file-content-mismatch');
  };
  const available = async (parent, name) => {
    if ((await list(parent)).some(row => asKey(entry(row)) === asKey(name))) invalid('lab-file-already-exists');
  };
  const create = async name => {
    await quiet(stopped, local);
    await available(dir, name);
    const path = dir + '/' + name;
    await call('CreateDirectory', { NewPath: path }, async () => {
      find(await list(dir), name, true);
      if ((await list(path)).length) invalid('lab-directory-not-empty');
    });
    return path;
  };
  const tag = nonce();
  const origin = dir + '/fixture.txt';
  const prior = await priorMarker(dir, item, call, list);
  if (prior) result.priorMarker = prior;
  const name = 'sample-' + tag;
  note('storage-requested', item);
  const folder = await create(name);
  await quiet(stopped, local);
  await read(origin, baseline);
  await available(folder, 'fixture.txt');
  await call('CopyFile', { Origin: origin, TargetDirectory: folder }, async () => {
    find(await list(folder), 'fixture.txt', false);
    await read(folder + '/fixture.txt', baseline);
    result.copied = true;
  });
  note('copy-verified', item);
  if (exercise === 'archive') {
    const destination = await create('extracted-' + tag);
    const archive = name + '.zip';
    await quiet(stopped, local);
    await available(dir, archive);
    const child = await list(folder);
    if (child.length !== 1) invalid('unexpected-lab-entry');
    find(child, 'fixture.txt', false);
    await read(folder + '/fixture.txt', baseline);
    await call('CreateArchive', { PathToArchive: folder, OverwriteExisting: false }, async () => {
      await waitFor(async () => {
        const file = find(await list(dir), archive, false, false);
        return file && Number(file.SizeBytes ?? file.Size ?? file.sizeBytes) > 0 && !(await local('Core/GetTasks')).length;
      }, 'lab-archive-unconfirmed');
      result.archived = true;
    });
    note('archive-verified', item);
    await quiet(stopped, local);
    if ((await list(destination)).length) invalid('lab-directory-not-empty');
    await call('ExtractArchive', { ArchivePath: dir + '/' + archive, DestinationPath: destination }, async () => {
      await waitFor(async () => (await list(destination)).length > 0 && !(await local('Core/GetTasks')).length,
        'lab-extraction-unconfirmed');
      let path = destination;
      let extracted = await list(path);
      if (extracted.length === 1 && entry(extracted[0]) === name) {
        find(extracted, name, true);
        path += '/' + name;
        extracted = await list(path);
      }
      if (extracted.length !== 1) invalid('unexpected-lab-entry');
      find(extracted, 'fixture.txt', false);
      await read(path + '/fixture.txt', baseline);
      result.extracted = true;
    });
    note('extraction-verified', item);
    return;
  }

  const targetName = 'verified-' + tag;
  const target = dir + '/' + targetName;
  await quiet(stopped, local);
  await available(dir, targetName);
  await call('RenameDirectory', { oldDirectory: folder, NewDirectoryName: targetName }, async () => {
    await available(dir, name);
    find(await list(dir), targetName, true);
    await read(target + '/fixture.txt', baseline);
  });
  const marker = 'append-' + tag + '.txt';
  const file = target + '/' + marker;
  const suffix = ' verified';
  await quiet(stopped, local);
  await available(target, marker);
  if (exercise === 'chunks') {
    const offset = Buffer.from(trial, 'base64').length;
    await call('WriteFileChunk', { Filename: file, Data: trial, Offset: 0, FinalChunk: false });
    await stopped();
    await call('WriteFileChunk', { Filename: file, Data: base64(suffix), Offset: offset, FinalChunk: true }, async () => {
      await read(file, base64('amp-manager trial ' + item.id + suffix));
      result.multipart = true;
    });
    note('chunks-verified', item);
  } else {
    await call('WriteFileChunk', { Filename: file, Data: trial, Offset: 0, FinalChunk: true }, () => read(file, trial));
    await quiet(stopped, local);
    await call('AppendFileChunk', { Filename: file, Data: base64(suffix), Delete: false }, async () => {
      await read(file, base64('amp-manager trial ' + item.id + suffix));
      result.appended = true;
    });
    note('append-verified', item);
  }
  // Trash only the two fresh scratch artifacts after proving their names,
  // types and exact contents. The original pair and existing trash stay put.
  await quiet(stopped, local);
  find(await list(target), marker, false);
  await read(file, base64('amp-manager trial ' + item.id + suffix));
  await call('TrashFile', { Filename: file }, () => available(target, marker));
  await quiet(stopped, local);
  find(await list(dir), targetName, true);
  const remaining = await list(target);
  if (remaining.length !== 1) invalid('unexpected-lab-entry');
  find(remaining, 'fixture.txt', false);
  await read(target + '/fixture.txt', baseline);
  await call('TrashDirectory', { DirectoryName: target }, () => available(dir, targetName));
  result.trashed = true;
  note('trash-verified', item);
  if (exercise === 'chunks') return;
  await call('GetFileChunk', { Filename: origin, Position: 0, Length: Buffer.from(baseline, 'base64').length }, chunk => {
    const data = chunk.Base64Data ?? chunk.base64Data ?? chunk.Data ?? chunk.data ?? chunk.Result;
    if (data !== baseline) invalid('lab-file-content-mismatch');
    result.legacyRead = true;
  });
  note('legacy-read-verified', item);
}

// The marker is an expendable extracted copy. The two original files are
// never renamed or deleted. Keep the held copy beside the restored marker.
export async function checkRestore({ item, exercise, local, stopped, note, result, source }) {
  const proof = source.restore;
  if (!proof) invalid('invalid-storage-evidence');
  const dir = 'amp-manager-' + item.id;
  const expected = base64('amp-manager baseline ' + item.id);
  const listing = Dir => local('FileManagerPlugin/GetDirectoryListing', { Dir });
  const verify = async Filename => {
    const read = await local('FileManagerPlugin/ReadFileChunk', { Filename, Offset: 0, ChunkSize: 256 });
    if (read.Result !== expected) invalid('lab-file-content-mismatch');
  };
  const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
  await quiet(stopped, local);
  const [row, ...others] = await local('LocalFileBackupPlugin/GetBackups');
  if (!row || others.length) invalid('unexpected-lab-backup');
  const backup = localArchive(row);
  const recorded = Date.parse(backup.createdAt);
  result.window = recorded < proof.requestedAt - 60_000 || recorded > proof.finishedAt + 60_000 ? 'outside' : 'matched';
  if (!/^AMP Manager [a-f0-9]{16}$/.test(backup.title) ||
      backup.description !== 'Disposable manager fixture verification' || result.window !== 'matched') invalid('unverified-local-backup');
  const root = await listing('');
  find(root, dir, true);
  const other = root.filter(r => entry(r) !== dir);
  result.otherRootEntries = other.length;
  // A new empty Minecraft manager has no world or installed game. Refuse
  // to restore over a later installation or any unrecognized root entry.
  const defaults = /^(?:server\.properties|eula\.txt|ops\.json|whitelist\.json|banned-ips\.json|banned-players\.json|usercache\.json|permissions\.json|server-icon\.png)$/i;
  result.recognizedDefaults = other.filter(r => defaults.test(entry(r)) && (r.IsDirectory ?? r.isDirectory) === false).length;
  let verified = result.recognizedDefaults;
  result.emptyDirectories = 0;
  for (const row of other) {
    if ((row.IsDirectory ?? row.isDirectory) !== true || linked(row)) continue;
    const label = entry(row);
    if (typeof label !== 'string' || !/^[a-zA-Z_. -]{1,50}$/.test(label) || ['.', '..'].includes(label) || label !== label.trim()) continue;
    find(root, label, true);
    const contents = await listing(label);
    if (!contents.length) {
      result.emptyDirectories++;
      verified++;
    } else if (asKey(label) === '.trash' && proof.trashAfterBackup) {
      // The chunk exercise created this reserved trash tree after backup.
      // Restore never targets it or asks AMP to remove existing data.
      result.trashContainers = contents.length;
      if (contents.every(e => (e.IsDirectory ?? e.isDirectory) === true && !linked(e))) verified++;
    }
  }
  const files = await listing(dir);
  const extracted = files.filter(r => /^extracted-[a-f0-9]{16}$/.test(entry(r)));
  if (extracted.length !== 1) invalid('lab-extraction-not-unique');
  const name = entry(extracted[0]);
  find(files, name, true);
  const label = 'sample-' + name.slice('extracted-'.length);
  find(files, label + '.zip', false);
  let path = dir + '/' + name;
  let entries = await listing(path);
  if (entries.length === 1 && entry(entries[0]) === label) {
    find(entries, label, true);
    path += '/' + label;
    entries = await listing(path);
  }
  if (entries.length !== 1) invalid('unexpected-lab-entry');
  find(entries, 'fixture.txt', false);
  const file = path + '/fixture.txt';
  await verify(file);
  // Startup can change directory bookkeeping. Record it separately and
  // bind the restore to actual file identities, sizes and contents.
  const rootFiles = [];
  for (const row of other) {
    const name = entry(row);
    const directory = row.IsDirectory ?? row.isDirectory;
    if (directory || !defaults.test(name)) {
      rootFiles.push([name, directory]);
      continue;
    }
    const size = row.SizeBytes ?? row.sizeBytes ?? row.Size;
    find(other, name, false);
    if (!Number.isSafeInteger(size) || size < 0 || size > 1024 * 1024) invalid('unexpected-lab-entry');
    // Empty defaults need no file read. Keep only a digest in memory for
    // nonempty defaults, never configuration contents in a report.
    const hash = size ? (await local('FileManagerPlugin/CalculateFileMD5Sum', { FilePath: name })).Result : null;
    if (size && !hash) invalid('lab-checksum-mismatch');
    rootFiles.push([name, directory, size, hash]);
  }
  result.fingerprints = { source: digest([source.sourceSHA256, proof]), backup: digest(backup),
    root: digest(rootFiles.sort()), fixture: digest([file, files.map(entry).sort()]) };
  result.bookkeeping = digest(other.map(r => [entry(r), r.SizeBytes ?? r.Size, r.Modified]).sort());
  result.restoreSource = digest(result.fingerprints);
  result.sourceReports = { archive: proof.archive, backup: proof.backup, inventory: proof.inventory, chunks: proof.chunks };
  result.smallFixture = backup.totalSizeBytes <= 8 * 1024 * 1024;
  result.verifiedRoot = verified === other.length && !other.some(linked);
  if (exercise === 'inspect') {
    note('source-inspected', item);
    return;
  }
  if (exercise !== 'restore' || result.restoreSource !== source.inspection ||
      !result.verifiedRoot || !result.smallFixture) invalid('restore-source-changed');
  const heldName = 'held-' + nonce() + '.txt';
  const held = path + '/' + heldName;
  await quiet(stopped, local);
  const now = await listing(path);
  if (now.length !== 1) invalid('unexpected-lab-entry');
  find(now, 'fixture.txt', false);
  await verify(file);
  note('holding-copy', item);
  await local('FileManagerPlugin/RenameFile', { Filename: file, NewFilename: heldName }, async () => {
    const rows = await listing(path);
    if (rows.length !== 1) invalid('lab-copy-not-isolated');
    find(rows, heldName, false);
    await verify(held);
  });
  note('copy-held', item);
  await quiet(stopped, local);
  const current = await local('LocalFileBackupPlugin/GetBackups');
  if (current.length !== 1 || digest(localArchive(current[0])) !== digest(backup)) invalid('restore-source-changed');
  note('backup-restore-requested', item);
  await local('LocalFileBackupPlugin/RestoreBackup', { BackupId: backup.id, DeleteExistingData: false }, async () => {
    await waitFor(async () => {
      if ((await local('Core/GetTasks')).length) return false;
      const rows = await listing(path);
      find(rows, heldName, false);
      return Boolean(find(rows, 'fixture.txt', false, false));
    }, 'lab-backup-restore-unconfirmed');
    await verify(file);
    await verify(held);
    result.backupRestored = true;
  });
  note('backup-restore-verified', item);
}

// Temporarily pin only our own verified local marker backup. Compare the
// complete normalized record on every read, allowing only the pin to vary.
export async function checkBackupPin({ item, source, result, stopped, local, note }) {
  const prior = source.pinSource;
  if (!prior) invalid('unverified-restore-source');
  const proof = result.backupPin = { ...prior };
  const current = async () => {
    await quiet(stopped, local);
    if (Object.keys(await local('Core/GetUserList')).length) invalid('unexpected-game-users');
    const rows = await local('LocalFileBackupPlugin/GetBackups');
    if (rows.length !== 1 || typeof rows[0]?.Sticky !== 'boolean') invalid('unexpected-lab-backup');
    const backup = localArchive(rows[0], true);
    const fingerprint = createHash('sha256').update(JSON.stringify({ ...backup, sticky: false })).digest('hex');
    if (!/^AMP Manager [a-f0-9]{16}$/.test(backup.title) ||
        backup.description !== 'Disposable manager fixture verification' ||
        backup.totalSizeBytes > 8 * 1024 * 1024 || fingerprint !== prior.fingerprint) invalid('restore-source-changed');
    return backup;
  };
  const original = await current();
  if (original.sticky) invalid('lab-backup-already-pinned');
  proof.originalUnpinned = true;
  note('backup-pin-source-verified', item);
  const set = Sticky => local('LocalFileBackupPlugin/SetBackupSticky', { BackupId: original.id, Sticky }, async () => {
    if ((await current()).sticky !== Sticky) invalid('backup-pin-unconfirmed');
    proof[Sticky ? 'pinned' : 'restored'] = true;
    note(Sticky ? 'backup-pin-verified' : 'backup-unpin-verified', item);
  });
  note('backup-pin-requested', item);
  try {
    await set(true);
  } finally {
    // An interrupted reply can still leave the backup pinned. Never repeat
    // the initial request or unpin anything that changed identity.
    if ((await current()).sticky) {
      try { note('backup-unpin-requested', item); }
      finally { await set(false); }
    } else if (proof.pinned) invalid('backup-pin-changed');
  }
}

// Reopen only an existing, uniquely named fixture record. Record structural
// flags without returning the title, timestamp, instance, backup ID or path.
export async function inspectLocalBackup({ item, local, stopped, note, result }) {
  await quiet(stopped, local);
  const rows = await local('LocalFileBackupPlugin/GetBackups');
  if (rows.length !== 1) invalid('unexpected-lab-backup');
  const [row] = rows;
  const name = row.Title ?? row.Name ?? row.title;
  const id = row.Id ?? row.ID ?? row.BackupId ?? row.BackupID ?? row.id;
  if (!guid.test(id) || !/^AMP Manager [a-f0-9]{16}$/.test(name) ||
      (row.Description != null && row.Description !== 'Disposable manager fixture verification')) invalid('unexpected-lab-backup');
  const fields = ['Size', 'FileSize', 'SizeBytes', 'SizeKB', 'SizeMB', 'SizeGB', 'TotalSize', 'TotalBytes',
    'OriginalSize', 'CompressedSize', 'UncompressedSize', 'ArchiveSize', 'BackupSize', 'SourceSize', 'SizeOnDisk',
    'TotalSizeBytes', 'OriginalSizeBytes', 'CompressedSizeBytes', 'FileSizeBytes', 'StoredLocally', 'StoredRemotely',
    'StoredOnS3', 'StoredOffsite', 'Local', 'Remote', 'IsLocal', 'IsRemote', 'Sticky', 'Complete', 'Failed',
    'Cancelled', 'Status', 'Timestamp', 'Created', 'DateCreated', 'Description', 'FileCount', 'Files', 'TotalFiles'];
  result.structure = Object.fromEntries(fields.filter(field => Object.hasOwn(row, field)).map(field => {
    const value = row[field];
    const info = typeof value === 'number' ? (value > 0 ? 'positive' : 'nonpositive') :
      typeof value === 'boolean' ? value : Array.isArray(value) ? 'list' : value == null ? 'null' : typeof value;
    return [field, info];
  }));
  if ((row.StoredLocally ?? row.IsLocal ?? row.Local) !== true || row.Failed === true || row.Cancelled === true ||
      row.StoredOnS3 === true || row.StoredRemotely === true || row.UploadedToS3 === true || row.Complete === false) invalid('lab-local-backup-not-confirmed');
  const record = normalizeAmpBackup(row);
  if (record.id !== id || record.title !== name || record.remote || !(record.sizeBytes > 0)) invalid('lab-local-backup-not-confirmed');
  result.localRecord = true;
  note('local-record-verified', item);
}

// A single new local backup on an empty backup inventory. No remote copy,
// retention change, restore, credential access or deletion is part of this test.
export async function checkLocalBackup({ item, local, stopped, note, result }) {
  const plugin = (op, args, verify) => local('LocalFileBackupPlugin/' + op, args, verify);
  const list = () => plugin('GetBackups');
  await quiet(stopped, local);
  if ((await list()).length) invalid('lab-backup-inventory-not-empty');
  note('refresh-requested', item);
  await plugin('RefreshBackupList', {}, async () => {
    await waitFor(async () => !(await local('Core/GetTasks')).length, 'lab-backup-refresh-unconfirmed');
    if ((await list()).length) invalid('lab-backup-inventory-not-empty');
  });
  const title = 'AMP Manager ' + nonce();
  await quiet(stopped, local);
  note('backup-requested', item);
  await plugin('TakeBackup', { Title: title, Description: 'Disposable manager fixture verification',
    Sticky: false, Local: true, S3: false, WasCreatedAutomatically: false, DirtyOnly: false, BackupWhileRunning: false }, async () => {
    await waitFor(async () => {
      const rows = await list();
      if (rows.length > 1) invalid('unexpected-lab-backup');
      if (!rows.length || (await local('Core/GetTasks')).length) return false;
      const [row] = rows;
      const id = ['Id', 'ID', 'BackupId', 'BackupID', 'Identifier', 'id'].find(key => guid.test(row[key]));
      const label = ['Title', 'Name', 'title'].find(key => row[key] === title);
      const size = ['CompressedSizeBytes', 'TotalSizeBytes', 'SizeBytes', 'FileSize', 'Size', 'TotalBytes', 'TotalSize', 'sizeBytes'].find(key => Number(row[key]) > 0);
      result.backupFields = { id, label, size, metadata: ['CreatedAt', 'DateCreated', 'Timestamp', 'createdAt',
        'Date', 'Created', 'Sticky', 'Remote', 'Local', 'S3', 'Failed', 'Complete', 'IsLocal', 'StoredLocally', 'IsRemote',
        'AvailableLocally', 'StoredOffsite', 'UploadedToS3', 'SizeMB', 'ArchiveSize', 'StoredRemotely', 'CompressedSizeBytes', 'TotalSizeBytes'].filter(name => Object.hasOwn(row, name)) };
      if (!label || !id || row.Failed === true || row.Cancelled === true || row.S3 === true || row.Local === false ||
          row.IsLocal === false || row.Remote === true || row.UploadedToS3 === true) invalid('unexpected-lab-backup');
      const record = normalizeAmpBackup(row);
      if (record.remote || record.storedLocally === false || row.StoredOnS3 === true || row.StoredRemotely === true) invalid('unexpected-lab-backup');
      return Boolean(size) && record.sizeBytes > 0 && row.Complete !== false;
    }, 'lab-backup-unconfirmed');
    result.backup = true;
  });
  note('backup-verified', item);
}
