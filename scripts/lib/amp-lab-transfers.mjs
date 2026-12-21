// Small, independent transfers on stopped disposable games. Never accept
// an operator path or fetch a download reference from an API reply.
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { tryOpenZipArchive } from '@amp-manager/sync-engine';
import { invalid } from './amp-evidence.mjs';
import { base64, entry, find, nonce, quiet } from './amp-lab-storage.mjs';

export const transferMethods = {
  closeupload: ['WriteFileChunk', 'ReleaseFileUploadLock'],
  resumepart: ['WriteFileChunk', 'ReleaseFileUploadLock'],
  legacyappend: ['WriteFileChunk', 'AppendFileChunk', 'ReleaseFileUploadLock'],
  appendtrial: ['AppendFileChunk', 'ReleaseFileUploadLock'],
  appendopen: ['WriteFileChunk', 'AppendFileChunk', 'ReleaseFileUploadLock'],
  uploadfolder: ['UploadFolder'],
  folderbase64: ['UploadFolder'],
  exclusion: ['WriteFileChunk', 'ChangeExclusion'],
  zipfolder: ['WriteFileChunk', 'DownloadFolderAsZip'],
};

// Only the original unconfirmed close can authorize this observation.
// It grants no permission to release, finalize or replace the old file.
export function attachUploadSource(source, slot, read) {
  const { history, saved } = read('closeupload-' + slot);
  let events, report;
  try {
    events = history.trimEnd().split('\n').map(line => JSON.parse(line));
    report = JSON.parse(saved);
  } catch { invalid('invalid-upload-evidence'); }
  const row = report?.recheck, scope = 'lab-' + slot;
  const expected = ['start-requested', 'manager-started', 'persistence-verified', 'upload-folder-requested',
    'upload-chunk-requested', 'upload-close-requested', 'stop-requested', 'manager-stopped', 'result'];
  if (!row || row.slot !== slot || row.sourceSHA256 !== source.sourceSHA256 || row.exercise !== 'closeupload' ||
      report.mode !== 'execute' || report.requireFullCatalog !== true || report.success !== false || report.reportError ||
      report.failure !== 'unexpected-lab-entry' || report.execution?.failed !== 2 || report.execution.skipped !== 0 ||
      row.started !== true || row.persisted !== true || row.stopped !== true || !isDeepStrictEqual(row.upload, {}) ||
      !isDeepStrictEqual(events.map(e => e?.event), expected) || events.slice(0, -1).some(e => e.slot !== slot) ||
      !isDeepStrictEqual(events.at(-1).report, report) ||
      !isDeepStrictEqual(report.authentication, { scope: 'controller', signedIn: true, logout: 'confirmed' }) ||
      !isDeepStrictEqual(report.managerAuthentication, [{ scope, signedIn: true, logout: 'confirmed' }]) ||
      !Array.isArray(report.checks) || report.checks.some(c => ![scope, 'controller'].includes(c?.scope) || c.skipped)) {
    invalid('invalid-upload-evidence');
  }
  const writes = report.checks.filter(c => c.scope === scope && c.acknowledged);
  if (!isDeepStrictEqual(writes.map(c => c.operation), ['FileManagerPlugin/CreateDirectory',
    'FileManagerPlugin/WriteFileChunk', 'FileManagerPlugin/ReleaseFileUploadLock']) ||
      writes[0].ok !== true || writes[0].confirmed !== true ||
      !isDeepStrictEqual(report.checks.filter(c => c.ok !== true), writes.slice(1)) ||
      writes.slice(1).some(c => c.ok !== false || c.acknowledged !== true || c.confirmed !== false ||
        c.failure !== report.failure)) invalid('invalid-upload-evidence');
  source.uploadSource = createHash('sha256').update(JSON.stringify(report)).digest('hex');
}

// Inspect a single interrupted marker. The receipt does not contain paths,
// so refuse an ambiguous parent and never follow arbitrary returned names.
export async function inspectUpload({ item, local, stopped, note, result, source }) {
  const base = 'amp-manager-' + item.id;
  await quiet(stopped, local);
  if (Object.keys(await local('Core/GetUserList')).length) invalid('unexpected-game-users');
  const list = Dir => local('FileManagerPlugin/GetDirectoryListing', { Dir });
  const parents = await list(base);
  const matches = parents.filter(row => /^upload-[a-f0-9]{16}$/.test(entry(row)));
  if (matches.length !== 1) invalid('ambiguous-lab-upload');
  const name = entry(matches[0]), tag = name.slice(7);
  const folder = base + '/' + name, marker = 'marker-' + tag + '.txt';
  find(parents, name, true);
  const rows = await list(folder);
  if (rows.length > 1) invalid('lab-upload-inventory-mismatch');
  const proof = result.uploadObservation = { sourceReport: source.uploadSource, count: rows.length };
  if (rows.length) {
    const file = entry(rows[0]);
    if (typeof file !== 'string') invalid('unexpected-lab-entry');
    const row = find(rows, file, false);
    const size = row.SizeBytes ?? row.sizeBytes ?? row.Size;
    const expected = 'AMP Manager ' + tag;
    proof.size = Number.isSafeInteger(size) && size >= 0 && size <= 256 ? size : 'other';
    const suffixes = ['.tmp', '.temp', '.upload', '.part', '.partial', '.amp', '.pending', '.uploading', '.ampupload',
      '.ampfile', '.amptmp', '.uploadtmp', '.amp-upload', '.filepart', '.incomplete', '.ampnew', '.ampdownload'];
    proof.shape = file === marker ? 'final' : file === '.' + marker ? 'hidden' :
      suffixes.find(s => file === marker + s || file === '.' + marker + s) ??
      (file.startsWith(marker) ? 'other-suffix' : file.endsWith(marker) ? 'other-prefix' :
        file.includes(tag) ? 'tagged' : 'unknown');
    if (file.includes(marker) && /^[a-zA-Z0-9_.-]{1,96}$/.test(file) && !file.includes('..') &&
        size === Buffer.byteLength(expected)) {
      const read = await local('FileManagerPlugin/ReadFileChunk', { Filename: folder + '/' + file, Offset: 0, ChunkSize: size });
      proof.markerMatched = read.Result === base64(expected);
    }
  }
  note('upload-observed', item);
}

// AMP exclusions are per directory. Only target the scratch file we just
// verified. Empty or wildcard exclusion files must never count as success.
async function checkExclusion({ item, local, note, result, idle, list, folder, marker, initial }) {
  const Filename = folder + '/' + marker;
  const rule = '.backupExclude';
  const proof = result.exclusion = {};
  const current = async () => {
    await idle();
    const rows = await list(folder);
    const file = find(rows, marker, false);
    const config = find(rows, rule, false, false);
    if (rows.length !== (config ? 2 : 1) ||
        (file.SizeBytes ?? file.sizeBytes ?? file.Size) !== Buffer.byteLength(initial)) invalid('unexpected-exclusion-tree');
    const bytes = await local('FileManagerPlugin/ReadFileChunk', { Filename, Offset: 0, ChunkSize: 256 });
    if (bytes.Result !== base64(initial)) invalid('lab-upload-content-mismatch');
    const flag = file.IsExcludedFromBackups ?? file.IsBackupExcluded ?? file.ExcludedFromBackup ??
      file.IsExcludedFromBackup ?? file.IsExcluded ?? file.Excluded;
    if (flag !== undefined && typeof flag !== 'boolean') invalid('invalid-exclusion-flag');
    if (!config) return flag ?? false;
    const size = config.SizeBytes ?? config.sizeBytes ?? config.Size;
    if (!Number.isSafeInteger(size) || size < 1 || size > 256) invalid('unexpected-exclusion-rule');
    const ruleBytes = await local('FileManagerPlugin/ReadFileChunk', {
      Filename: folder + '/' + rule, Offset: 0, ChunkSize: 256,
    });
    const text = Buffer.from(ruleBytes.Result, 'base64');
    if (text.length !== size || text.toString('utf8').replace(/^\uFEFF/, '').replace(/\r?\n$/, '') !== marker) {
      invalid('unexpected-exclusion-rule');
    }
    return true;
  };
  const change = async Exclude => {
    const step = Exclude ? 'exclude' : 'include';
    const apply = () => local('FileManagerPlugin/ChangeExclusion', { ModifyPath: Filename, AsDirectory: false, Exclude }, async () => {
      if (await current() !== Exclude) invalid('exclusion-change-unconfirmed');
      proof[Exclude ? 'excluded' : 'restored'] = true;
    });
    if (Exclude) {
      note('exclude-requested', item);
      await apply();
    } else {
      // Failure to journal the rollback must not strand a known exclusion.
      try { note('include-requested', item); } finally { await apply(); }
    }
    note(step + '-verified', item);
  };
  if (await current()) invalid('unexpected-initial-exclusion');
  proof.originalIncluded = true;
  try {
    await change(true);
  } finally {
    // A lost response can still have applied. Read first and never replay.
    if (await current()) await change(false);
    else if (proof.excluded) invalid('exclusion-changed');
  }
  if (await current()) invalid('exclusion-restore-unconfirmed');
  note('inclusion-rechecked', item);
}

// The only permitted inputs are inline archive bytes or a new archive at
// the expected sibling path. Never follow a provider URL or report its value.
async function checkFolderZip({ item, local, note, result, idle, list, folder, base, name, marker, initial, exact }) {
  const archiveName = name + '.zip', Filename = folder + '.zip';
  const proof = result.folderZip = {};
  await idle();
  await exact(initial);
  if (find(await list(base), archiveName, false, false)) invalid('lab-file-already-exists');
  note('folder-zip-requested', item);
  await local('FileManagerPlugin/DownloadFolderAsZip', { DirectoryPath: folder }, async reply => {
    const value = reply?.Result;
    if (typeof value !== 'string' || !value) invalid('missing-lab-zip-result');
    let data;
    if (value.startsWith('UEsDB') && value.length <= 32768) {
      proof.kind = 'inline';
      data = value;
    } else if ([archiveName, Filename, '/' + Filename].includes(value)) {
      proof.kind = 'sibling';
      const row = find(await list(base), archiveName, false);
      const size = row.SizeBytes ?? row.sizeBytes ?? row.Size;
      if (!Number.isSafeInteger(size) || size < 22 || size > 16384) invalid('unexpected-lab-zip-size');
      const chunk = await local('FileManagerPlugin/ReadFileChunk', { Filename, Offset: 0, ChunkSize: size });
      data = chunk.Result;
      if (Buffer.from(data, 'base64').length !== size) invalid('unexpected-lab-zip-size');
    } else {
      proof.kind = value.startsWith('/') || /^https?:\/\//i.test(value) ? 'link' :
        /\.zip$/i.test(value) ? 'archive-reference' : 'opaque';
      invalid('lab-zip-bytes-unavailable');
    }
    const buffer = Buffer.from(data, 'base64');
    if (buffer.toString('base64') !== data || buffer.length > 16384) invalid('invalid-lab-zip');
    const opened = tryOpenZipArchive(buffer, { maxEntries: 2, maxCentralDirectoryBytes: 4096, maxEntryBytes: 256 });
    if (!opened.ok) invalid('invalid-lab-zip');
    const archive = opened.archive;
    try {
      const files = archive.fileNames();
      if (files.length !== 1 || ![marker, name + '/' + marker].includes(files[0]) ||
          archive.entries.some(e => e.isDirectory && e.name !== name + '/') ||
          !archive.readEntry(files[0]).equals(Buffer.from(initial))) invalid('lab-zip-content-mismatch');
    } finally { archive.close(); }
    proof.verified = true;
  });
  note('folder-zip-verified', item);
}

// A new fixed-size text marker per run. Never release a lock from a
// previous request, operate on a caller-provided path or replay a write.
export async function checkUpload({ item, exercise, local, stopped, note, result }) {
  if (!Object.hasOwn(transferMethods, exercise)) invalid('invalid-upload-exercise');
  const base = 'amp-manager-' + item.id;
  const tag = nonce(), name = 'upload-' + tag, marker = 'marker-' + tag + '.txt';
  const folder = base + '/' + name, Filename = folder + '/' + marker;
  const list = Dir => local('FileManagerPlugin/GetDirectoryListing', { Dir });
  const initial = 'AMP Manager ' + tag;
  const legacyStart = exercise === 'appendtrial';
  const append = legacyStart || exercise === 'legacyappend', whole = exercise === 'uploadfolder' || exercise === 'folderbase64';
  const appendOpen = exercise === 'appendopen', resume = exercise === 'resumepart' || appendOpen;
  const suffix = ' verified', tail = appendOpen ? '.' : suffix;
  const finished = appendOpen ? initial + suffix + tail : append || resume ? initial + suffix : initial;
  const exact = async (expected, partial = false) => {
    const rows = await list(folder);
    if ((append || (appendOpen && partial)) && expected !== initial && rows.length <= 2) {
      const outcome = [];
      for (const candidate of rows) {
        const name = entry(candidate);
        if (typeof name !== 'string' || !name.startsWith(marker) || !/^[a-zA-Z0-9_.-]{1,96}$/.test(name) ||
            name.includes('..')) invalid('unexpected-lab-entry');
        const row = find(rows, name, false), size = row.SizeBytes ?? row.sizeBytes ?? row.Size;
        const final = name === marker;
        // No extra read on the ordinary complete path.
        if (rows.length === 1 && (final || partial) && size === Buffer.byteLength(expected)) break;
        let bytes = 'other';
        if ([initial, suffix, expected].some(text => Buffer.byteLength(text) === size)) {
          const chunk = await local('FileManagerPlugin/ReadFileChunk', {
            Filename: folder + '/' + name, Offset: 0, ChunkSize: size,
          });
          bytes = chunk.Result === base64(initial) ? 'original' : chunk.Result === base64(suffix) ? 'suffix' :
            chunk.Result === base64(expected) ? 'combined' : 'different';
        }
        outcome.push({ final, bytes });
      }
      if (outcome.length) result.appendObservation = outcome;
    }
    if (rows.length !== 1) invalid('lab-upload-inventory-mismatch');
    const file = partial ? entry(rows[0]) : marker;
    if (partial && (typeof file !== 'string' || file === marker || !file.startsWith(marker) ||
        !/^[a-zA-Z0-9_.-]{1,96}$/.test(file) || file.includes('..'))) invalid('unexpected-lab-partial');
    const row = find(rows, file, false);
    const length = Buffer.byteLength(expected);
    if ((row.SizeBytes ?? row.sizeBytes ?? row.Size) !== length) invalid('lab-upload-size-mismatch');
    const read = await local('FileManagerPlugin/ReadFileChunk', {
      Filename: folder + '/' + file, Offset: 0, ChunkSize: length,
    });
    if (read.Result !== base64(expected)) invalid('lab-upload-content-mismatch');
    return file;
  };
  const idle = async () => {
    await quiet(stopped, local);
    if (Object.keys(await local('Core/GetUserList')).length) invalid('unexpected-game-users');
  };
  await idle();
  if (find(await list(base), name, true, false)) invalid('lab-file-already-exists');
  note('upload-folder-requested', item);
  await local('FileManagerPlugin/CreateDirectory', { NewPath: folder }, async () => {
    find(await list(base), name, true);
    if ((await list(folder)).length) invalid('lab-directory-not-empty');
  });
  await idle();
  if ((await list(folder)).length) invalid('lab-directory-not-empty');
  const proof = result.upload = {};
  if (exercise === 'exclusion' || exercise === 'zipfolder') {
    note('upload-chunk-requested', item);
    await local('FileManagerPlugin/WriteFileChunk', {
      Filename, Data: base64(initial), Offset: 0, FinalChunk: true,
    }, () => exact(initial));
    const opts = { item, local, note, result, idle, list, folder, base, name, marker, initial, exact };
    if (exercise === 'exclusion') await checkExclusion(opts);
    else await checkFolderZip(opts);
  } else if (whole) {
    note('folder-upload-requested', item);
    await local('FileManagerPlugin/UploadFolder', {
      TargetDirectory: folder, Files: [{ RelativePath: marker, Base64Data: base64(initial) }],
    }, () => exact(initial));
    proof.folder = true;
  } else {
    let releaseRequested = false;
    const release = async expected => {
      note('upload-close-requested', item);
      releaseRequested = true;
      await local('FileManagerPlugin/ReleaseFileUploadLock', { Filename }, async () => {
        if (resume) {
          // Releasing a lock should make the incomplete file readable,
          // without publishing the target or modifying any previous upload.
          const temporary = await exact(expected, true);
          proof.partial = true;
          note('upload-partial-verified', item);
          await idle();
          if (await exact(expected, true) !== temporary) invalid('unexpected-lab-partial');
          note('upload-resume-requested', item);
          await local('FileManagerPlugin/WriteFileChunk', {
            Filename, Data: base64(tail), Offset: Buffer.byteLength(expected), FinalChunk: true,
          }, () => exact(finished));
          proof.resumed = true;
          note('upload-resume-verified', item);
        } else await exact(expected);
        proof.closed = true;
      });
      note('upload-closed', item);
    };
    if (appendOpen) {
      // Distinguish appending to an active upload from writing a published
      // file. Only the legacy method supplies the middle bytes. Confirm them
      // twice in the temporary file before publishing a one-byte terminator.
      note('upload-chunk-requested', item);
      await local('FileManagerPlugin/WriteFileChunk', {
        Filename, Data: base64(initial), Offset: 0, FinalChunk: false,
      }, async () => {
        try {
          await idle();
          note('open-append-requested', item);
          await local('FileManagerPlugin/AppendFileChunk', { Filename, Data: base64(suffix), Delete: false },
            () => release(initial + suffix));
          if (!proof.closed || !proof.resumed) invalid('unconfirmed-open-append');
          proof.appended = true;
        } finally {
          // We own this new lock after a confirmed open. Release it once
          // even on an interrupted append. Never replay an uncertain close.
          if (!releaseRequested) await local('FileManagerPlugin/ReleaseFileUploadLock', { Filename });
        }
      });
    } else if (legacyStart) {
      // Use Delete only on the absent, newly generated name in this run's
      // twice-checked empty directory. Never reset a previous upload.
      note('legacy-open-requested', item);
      await local('FileManagerPlugin/AppendFileChunk', { Filename, Data: base64(initial), Delete: true }, async () => {
        await idle();
        const partial = await list(folder);
        proof.openEntries = partial.length;
        if (partial.length > 1) invalid('lab-upload-inventory-mismatch');
        if (partial.length) {
          const file = entry(partial[0]);
          if (typeof file !== 'string' || !file.startsWith(marker) || !/^[a-zA-Z0-9_.-]{1,96}$/.test(file) ||
              file.includes('..')) invalid('unexpected-lab-partial');
          find(partial, file, false);
        }
        note('legacy-append-requested', item);
        await local('FileManagerPlugin/AppendFileChunk', { Filename, Data: base64(suffix), Delete: false },
          () => release(initial + suffix));
        proof.appended = true;
      });
    } else {
      note('upload-chunk-requested', item);
      await local('FileManagerPlugin/WriteFileChunk', {
        Filename, Data: base64(initial), Offset: 0, FinalChunk: append,
      }, append ? () => exact(initial) : () => release(initial));
      if (append) {
        await idle();
        await exact(initial);
        note('legacy-append-requested', item);
        await local('FileManagerPlugin/AppendFileChunk', { Filename, Data: base64(suffix), Delete: false },
          () => release(initial + suffix));
        proof.appended = true;
      }
    }
  }
  await idle();
  await exact(finished);
  proof.verified = true;
  note('upload-verified', item);
}
