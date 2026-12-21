// Inventory only the verified game save. Keep paths, settings, backup
// identifiers, account data and file contents out of the public report.
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { AmpFileManagerTransport, DeltaSyncEngine, SaveBackupManager, assertSafeTarget, operationStateDir } from '@amp-manager/sync-engine';
import { createHash } from 'node:crypto';
import { invalid } from './amp-evidence.mjs';
import { entry as filename, linked } from './amp-lab-storage.mjs';
import { verifyRetainedBackup } from './amp-lab-local-copy.mjs';
import { runWorld, verifyStoppedWorld } from './amp-lab-world.mjs';

const backupKeys = /(?:retention|limit|maximum|^max|quota|size|keep|count|number|s3enabled|backupsonly|backupsdisabled)/i;
function localLimits(spec) {
  const values = {};
  for (const field of Object.values(spec).flat()) {
    const key = field.Node;
    if (typeof key !== 'string' || !/^(?:LocalFileBackupPlugin|LocalFileBackup|BackupPlugin)\.[a-z0-9_]{1,50}\.[a-z0-9_]{1,50}$/i.test(key)
        || /password|key|credential|auth|token|user|secret|url|bucket|endpoint|path/i.test(key)) continue;
    const fieldName = key.split('.').at(-1);
    if (!backupKeys.test(fieldName) || Object.keys(values).length >= 30) continue;
    const value = field.CurrentValue;
    if (typeof value === 'boolean') values[key] = value;
    else if (/^\d{1,10}$/.test(String(value))) values[key] = Number(value);
  }
  return values;
}

const fingerprint = rows => createHash('sha256').update(JSON.stringify(rows)).digest('hex');
const allowed = /^[a-z0-9_+-][a-z0-9_.+-]{0,125}$/i;
const forbidden = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;

export async function measureSave(local, root = 'world', layout = []) {
  if (layout.length) invalid('unexpected-world-entry');
  const counts = { bytes: 0, files: 0, directories: 0, regionFiles: 0, scoreboard: false };
  async function visit(relative, depth) {
    if (depth > 15 || relative.length > 380) invalid('world-depth-limit');
    const rows = await local('FileManagerPlugin/GetDirectoryListing', { Dir: relative ? root + '/' + relative : root });
    const names = new Set();
    for (const row of rows) {
      const name = filename(row);
      const dir = row.IsDirectory ?? row.isDirectory;
      if (typeof name !== 'string' || !allowed.test(name) || name.endsWith('.') || forbidden.test(name) ||
          names.has(name.toLowerCase()) || typeof dir !== 'boolean' || linked(row)) invalid('unexpected-world-entry');
      names.add(name.toLowerCase());
      const path = relative ? relative + '/' + name : name;
      if (dir) {
        if (++counts.directories > 160) invalid('world-directory-limit');
        layout.push([path, null]);
        await visit(path, depth + 1);
      } else {
        const bytes = row.SizeBytes ?? row.sizeBytes ?? row.Size;
        if (!Number.isSafeInteger(bytes) || bytes < 0 || bytes > 64 * 1024 ** 2 ||
            ++counts.files > 512 || (counts.bytes += bytes) > 128 * 1024 ** 2) invalid('world-file-limit');
        if (/(^|\/)(?:playerdata|players|stats|advancements)\//i.test(path)) invalid('unexpected-game-users');
        if (/^r\.-?\d+\.-?\d+\.mca$/i.test(name)) counts.regionFiles++;
        if (name === 'scoreboard.dat' && bytes > 0) counts.scoreboard = true;
        layout.push([path, bytes]);
      }
    }
  }
  await visit('', 0);
  // Keep the digest in ordinal order independent of the machine locale.
  layout.sort(([a], [b]) => Number(a > b) - Number(a < b));
  if (!layout.some(([name, size]) => name === 'level.dat' && size > 0)) invalid('unverified-save-layout');
  return { ...counts, digest: fingerprint(layout) };
}

export async function worldPlan(options) {
  const { item, result, note, local, stopped } = options;
  await verifyStoppedWorld(options);
  result.worldPlan = await measureSave(local);
  const backups = await local('LocalFileBackupPlugin/GetBackups');
  const first = backups[0];
  result.backupPlan = { count: backups.length, priorFixture: backups.length === 1 &&
    /^AMP Manager [a-f0-9]{16}$/.test(first.Name ?? first.Title) && first.Description === 'Disposable manager fixture verification'
    && first.StoredLocally === true && first.StoredRemotely === false && first.Sticky === false &&
    first.CompressedSizeBytes > 0 && first.TotalSizeBytes > 0, limits: localLimits(await local('Core/GetSettingsSpec')) };
  await stopped();
  if ((await local('Core/GetTasks')).length) invalid('game-not-idle');
  note('world-inventoried', item);
}

function requireContent(current, expected) {
  if (!isDeepStrictEqual(current, expected)) invalid('save-content-changed');
}

const shotId = ({ item, source }) => 'world-' + source.sourceSHA256.slice(0, 24) + '-' + item.slot;
const recoveryFolder = () => assertSafeTarget(path.join(operationStateDir(), 'lab-recovery'));

async function privateWork(run) {
  const directory = assertSafeTarget(await fs.mkdtemp(path.join(os.tmpdir(), 'amp-lab-save-')));
  const before = await fs.stat(directory);
  try { return await run(directory); }
  finally {
    // Remove only this call's own, uniquely created staging directory.
    const after = await fs.lstat(assertSafeTarget(directory));
    if (after.isDirectory() && before.dev === after.dev && before.ino === after.ino &&
        path.dirname(directory) === path.resolve(os.tmpdir()) && /^amp-lab-save-[A-Za-z0-9]{6}$/.test(path.basename(directory))) {
      await fs.rm(directory, { recursive: true, force: false, maxRetries: 3 });
    } else invalid('save-staging-directory-changed');
  }
}

// Expose only the measured names and lengths to the product's file
// transport. Validate each new directory reply before traversing it.
function worldTransport(options, root, content, writable = false) {
  const { manager, checkedFile } = options;
  const files = new Map(content.filter(([, length]) => length !== null));
  const folders = new Set(content.filter(([, length]) => length === null).map(([name]) => name));
  const relative = name => {
    if (name === root) return '';
    if (!name.startsWith(root + '/')) invalid('unexpected-world-entry');
    return name.slice(root.length + 1);
  };
  const client = {
    listDirectory: async dir => {
      if (dir !== root && !folders.has(relative(dir))) invalid('unexpected-world-entry');
      const entries = await checkedFile('GetDirectoryListing', () => manager.listDirectory(dir));
      const names = new Set();
      for (const row of entries) {
        if (!allowed.test(row.Filename) || names.has(row.Filename) || linked(row)) invalid('unexpected-world-entry');
        const name = relative(dir + '/' + row.Filename);
        if (row.IsDirectory ? !folders.has(name) : !files.has(name) || files.get(name) !== row.SizeBytes) invalid('save-content-changed');
        names.add(row.Filename);
      }
      return entries;
    },
    readFileChunk: async (name, offset, length) => {
      const size = files.get(relative(name));
      if (size === undefined || !Number.isSafeInteger(offset) || !Number.isSafeInteger(length) ||
          offset < 0 || length < 1 || offset + length > size) invalid('unexpected-world-entry');
      return checkedFile('ReadFileChunk', () => manager.readFileChunk(name, offset, length));
    },
  };
  if (writable) {
    if (root !== namesFor(options).stage) invalid('unexpected-upload-target');
    const offsets = new Map(), completed = new Set(), created = new Set();
    client.createDirectory = async dir => {
      const child = relative(dir);
      if (!folders.has(child) || created.has(child)) invalid('unexpected-upload-target');
      created.add(child);
      return checkedFile('CreateDirectory', () => manager.createDirectory(dir));
    };
    client.writeFileChunk = async (name, data, offset, instanceId, final) => {
      const child = relative(name), length = files.get(child);
      const next = offset + Buffer.from(data, 'base64').length;
      if (instanceId !== undefined || length === undefined || completed.has(child) || offset !== (offsets.get(child) ?? 0)
          || next > length || final !== (next === length)) invalid('unexpected-upload-target');
      offsets.set(child, next);
      if (final) completed.add(child);
      return checkedFile('WriteFileChunk', () => manager.writeFileChunk(name, data, offset, undefined, final));
    };
  }
  return new AmpFileManagerTransport({ client });
}

// An already running game writes to its working save on the first stop.
// Compare the stopped copy before and after acceptance, before the final
// launch can change it again. The archived original always stays separate.
export function saveDigest(fileHashes, directoryPaths) {
  return fingerprint([Object.keys(fileHashes).sort().map(key => [key, fileHashes[key]]), [...directoryPaths].sort()]);
}

export async function workingSaveDigest(options) {
  const content = [];
  const plan = await measureSave(options.local, 'world', content);
  const transport = worldTransport(options, 'world', content);
  const files = await transport.listFiles('world');
  const directories = await transport.listDirectories('world');
  if (files.size !== plan.files || directories.length !== plan.directories) invalid('save-content-changed');
  requireContent(await measureSave(options.local), plan);
  return saveDigest(Object.fromEntries([...files].map(([key, row]) => [key, row.sha256])), directories);
}

function layoutOf(manifest) {
  return { files: manifest.totalFiles, bytes: manifest.uncompressedBytes, directories: manifest.directoryPaths.length,
    archiveBytes: manifest.compressedBytes, manifest: fingerprint(manifest), digest: manifest.archiveSha256 };
}

async function verifyDownload(transport, root, manifest) {
  const files = await transport.listFiles(root);
  if (files.size !== manifest.totalFiles ||
      [...files].some(([name, metadata]) => manifest.fileHashes[name] !== metadata.sha256)) invalid('save-content-changed');
  requireContent(await transport.listDirectories(root), manifest.directoryPaths);
}

async function extractVerified(saves, directory, manifest) {
  const target = path.join(directory, 'restored');
  await saves.restoreBackup({ backupIdOrPath: manifest.archivePath, expectedManifest: manifest, targetPath: target });
  const files = await new DeltaSyncEngine().scanLocalDirectory(target);
  if (files.size !== manifest.totalFiles ||
      [...files].some(([name, metadata]) => manifest.fileHashes[name] !== metadata.sha256)) invalid('save-extraction-mismatch');
  const folders = [];
  async function visit(relative) {
    for (const child of await fs.readdir(path.join(target, relative), { withFileTypes: true })) {
      if (child.isSymbolicLink() || !(child.isFile() || child.isDirectory())) invalid('save-extraction-mismatch');
      if (child.isDirectory()) {
        const name = relative ? relative + '/' + child.name : child.name;
        folders.push(name);
        await visit(name);
      }
    }
  }
  await visit('');
  requireContent(folders.sort(), manifest.directoryPaths);
  return target;
}

async function currentWorld(options) {
  const { source, local, item, note } = options;
  const content = [];
  const port = await verifyStoppedWorld(options);
  const plan = await measureSave(local, 'world', content);
  requireContent(plan, source.worldPlan);
  note('world-layout-verified', item);
  return { content, plan, port, transport: worldTransport(options, 'world', content) };
}

export async function captureWorld(options) {
  const { result, item, local, stopped, note } = options;
  const { plan, transport } = await currentWorld(options);
  const backupDir = recoveryFolder(), backupId = shotId(options);
  const saves = new SaveBackupManager();
  await fs.mkdir(backupDir, { recursive: true, mode: 0o700 });
  await privateWork(async directory => {
    const sourcePath = path.join(directory, 'capture');
    note('save-download-requested', item);
    await transport.downloadDirectory('world', sourcePath);
    await stopped();
    if ((await local('Core/GetTasks')).length) invalid('game-not-idle');
    const manifest = await saves.createBackup({ sourcePath, backupDir, backupId, gameFamily: 'minecraft', worldOrSaveName: 'world' });
    const layout = result.snapshot = layoutOf(manifest);
    if (layout.files !== plan.files || layout.bytes !== plan.bytes || layout.directories !== plan.directories) invalid('save-content-changed');
    note('local-save-published', item);
    await extractVerified(saves, directory, manifest);
    result.extractedSave = true;
    await verifyDownload(transport, 'world', manifest);
    requireContent(await measureSave(local), plan);
    result.downloadVerified = true;
    note('save-roundtrip-verified', item);
  });
}

// Preserve the original names. Later drills get independent working, held,
// played and package folders even when they start from the same snapshot.
export function deploymentKey(snapshot, run) {
  if (run === undefined) return snapshot.digest.slice(0, 16);
  if (!Number.isInteger(run) || run < 2 || run > 99) invalid('invalid-deployment-run');
  return fingerprint([snapshot.digest, run]).slice(0, 16);
}

function namesFor({ source, exercise }) {
  const key = deploymentKey(source.snapshot, source.deploymentRun);
  if (exercise === 'scorepulse') return { stage: 'mm-p-stage-' + key, held: 'mm-p-held-' + key, played: 'mm-p-played-' + key };
  if (exercise === 'sleepcycle') return { stage: 'mm-c-stage-' + key, held: 'mm-c-held-' + key, played: 'mm-c-played-' + key };
  if (exercise === 'forceexit') return { stage: 'mm-x-stage-' + key, held: 'mm-x-held-' + key, played: 'mm-x-played-' + key };
  if (exercise === 'deployrunning') return { stage: 'mm-r-stage-' + key, held: 'mm-r-held-' + key, played: 'mm-r-played-' + key };
  if (exercise === 'deploy') return { stage: 'mm-d-stage-' + key, held: 'mm-d-held-' + key, played: 'mm-d-played-' + key };
  return { stage: 'mm-stage-' + key, held: 'mm-held-' + key, played: 'mm-played-' + key };
}

export function hasFolder(entries, name) {
  const hits = entries.filter(row => String(filename(row)).trim().toLowerCase() === name.toLowerCase());
  if (!hits.length) return false;
  const [row] = hits;
  if (hits.length !== 1 || filename(row) !== name || (row.IsDirectory ?? row.isDirectory) !== true ||
      linked(row)) invalid('unexpected-world-entry');
  return true;
}

export async function idleRoot({ stopped, local }) {
  await stopped();
  if ((await local('Core/GetTasks')).length || Object.keys(await local('Core/GetUserList')).length) invalid('game-not-idle');
  return local('FileManagerPlugin/GetDirectoryListing', { Dir: '' });
}

export async function loadArchive(options) {
  const saves = new SaveBackupManager({ maxFiles: 672, maxBytes: 128 * 1024 ** 2 });
  const name = shotId(options), folder = recoveryFolder();
  const archive = assertSafeTarget(path.join(folder, name + '.tar.gz'));
  const metadata = assertSafeTarget(path.join(folder, name + '.manifest.json'));
  const data = await fs.lstat(archive), sidecar = await fs.lstat(metadata);
  if (!data.isFile() || data.size !== options.source.snapshot.archiveBytes ||
      !sidecar.isFile() || sidecar.size > 2 * 1024 ** 2) invalid('unverified-world-archive');
  const { valid, manifest } = await saves.verifyBackupIntegrity(archive);
  if (!valid || manifest?.archivePath !== archive || manifest.backupId !== name || manifest.gameFamily !== 'minecraft' ||
      manifest.worldOrSaveName !== 'world') invalid('unverified-world-archive');
  requireContent(layoutOf(manifest), options.source.snapshot);
  return { saves, manifest };
}

// Verify all archive entries using the same path and manifest checks as
// live staging, without extracting a world or creating a staging directory.
export async function checkSavedArchive(options) {
  const { manifest } = await loadArchive(options);
  return saveDigest(manifest.fileHashes, manifest.directoryPaths);
}

// Reopen a stopped pair after recovery. Compare the actual remote file
// hashes and empty directories with the archived world, independently of
// any previous stage's reported success. Keep the game stopped throughout.
export async function verifyRetainedWorld(options) {
  const { source, result, local, gameEndpoint, note, item } = options;
  const { manifest } = await loadArchive(options);
  const { plan, port, transport } = await currentWorld(options);
  const proof = result.integrity = {};
  const idleEndpoint = async () => {
    const root = await idleRoot(options);
    if (!hasFolder(root, 'world') || root.some(entry =>
      /^mm-(?:[a-z]-)?(?:stage|held)-[a-f0-9]{16}$/i.test(String(filename(entry)).trim()))) invalid('unexpected-staged-world');
    const position = result.portChecks?.length ?? 0;
    const endpoint = await gameEndpoint(port);
    if (!endpoint || endpoint.port !== port || result.portChecks?.[position] !== false) invalid('unconfirmed-idle-endpoint');
    return endpoint;
  };
  const before = await idleEndpoint();
  await verifyDownload(transport, 'world', manifest);
  requireContent(await measureSave(local), plan);
  proof.content = saveDigest(manifest.fileHashes, manifest.directoryPaths);
  proof.snapshot = source.snapshot.digest;
  proof.files = plan.files;
  proof.directories = plan.directories;
  proof.bytes = plan.bytes;
  proof.matched = true;
  note('retained-world-verified', item);
  proof.backup = await verifyRetainedBackup(options);
  proof.backupMatched = true;
  note('retained-backup-verified', item);
  requireContent(await idleEndpoint(), before);
  proof.idle = true;
  note('idle-game-verified', item);
}

export async function stageWorld(options) {
  const { result, item, note, local } = options;
  const { saves, manifest } = await loadArchive(options);
  const { content, plan, transport } = await currentWorld(options);
  await verifyDownload(transport, 'world', manifest);
  result.entryVerified = true;
  const { stage, held, played } = namesFor(options);
  await privateWork(async directory => {
    const source = await extractVerified(saves, directory, manifest);
    result.extractedSave = true;
    const root = await idleRoot(options);
    if (!hasFolder(root, 'world') || [stage, held, played].some(name => hasFolder(root, name))) invalid('save-name-conflict');
    note('world-stage-requested', item);
    await local('FileManagerPlugin/CreateDirectory', { NewPath: stage }, async () => {
      if (!hasFolder(await idleRoot(options), stage) ||
          (await local('FileManagerPlugin/GetDirectoryListing', { Dir: stage })).length) invalid('save-stage-not-empty');
    });
    const staging = worldTransport(options, stage, content, true);
    await staging.uploadDirectory(source, stage);
    requireContent(await measureSave(local, stage), plan);
    await verifyDownload(staging, stage, manifest);
    result.uploadVerified = true;
    note('world-stage-verified', item);
    await verifyDownload(transport, 'world', manifest);
    result.originalWorldIntact = true;
    note('world-entry-verified', item);
  });
}

// Swap only the two verified copies. Keep the entry save unchanged while
// the restored copy is played. Refuse to overwrite any folder or to act
// on a missing, changed or ambiguous original.
export async function playRestoredWorld(options, runCopy = runWorld) {
  const { item, result, local, note } = options;
  const { manifest } = await loadArchive(options);
  const { plan, content } = await currentWorld(options);
  const { stage, held, played } = namesFor(options);
  const verify = async name => {
    if (!hasFolder(await idleRoot(options), name)) invalid('expected-save-missing');
    requireContent(await measureSave(local, name), plan);
    await verifyDownload(worldTransport(options, name, content), name, manifest);
  };
  let holdRequested = false, recoveryError;
  const recoveryNote = event => {
    // Keep the failure visible, but never abandon a verified original just
    // because the journal cannot record the next step.
    try { note(event, item); } catch (error) { recoveryError ??= error; }
  };
  const move = async (from, to, recovering = false) => {
    const root = await idleRoot(options);
    if (!hasFolder(root, from) || hasFolder(root, to)) invalid('save-name-conflict');
    if (to === held) holdRequested = true;
    try {
      await local('FileManagerPlugin/RenameDirectory', { oldDirectory: from, NewDirectoryName: to }, async () => {
        const after = await idleRoot(options);
        if (hasFolder(after, from) || !hasFolder(after, to)) invalid('save-transition-unconfirmed');
      });
    } catch (error) {
      if (!recovering) throw error;
      // A lost reply can still have moved the folder. Continue only after
      // independently confirming the transition, without sending it twice.
      const after = await idleRoot(options);
      if (hasFolder(after, from) || !hasFolder(after, to)) throw error;
      recoveryError ??= error;
    }
  };
  await verify('world');
  await verify(stage);
  const initial = await idleRoot(options);
  if ([held, played].some(name => hasFolder(initial, name))) invalid('save-name-conflict');
  result.entryVerified = result.uploadVerified = true;
  note('world-pair-verified', item);
  let restoredActive = false;
  try {
    note('holding-entry-world', item);
    await move('world', held);
    await verify(held);
    result.entryHeld = true;
    note('entry-world-held', item);
    await move(stage, 'world');
    restoredActive = true;
    await verify('world');
    result.restoredWorldActive = true;
    note('restored-world-active', item);
    await runCopy({ ...options, acceptEula: false });
    if (options.exercise === 'deploy') {
      await verify('world');
      result.deployment.copyRestored = true;
      note('deployment-copy-restored', item);
    } else if (options.exercise === 'deployrunning') {
      // A successful final boot has already changed the restored working
      // save. Its exact contents must have been confirmed before resuming.
      if (!result.deployment.copyRestored || !result.deployment.resumed) invalid('deployment-copy-unconfirmed');
    }
    result.restoredScoreVerified = true;
    note('restored-score-verified', item);
  } finally {
    if (options.exercise === 'sleepcycle' && result.manualSleep?.owned && !result.manualSleep.closed) {
      invalid('sleep-port-unverified');
    }
    const root = await idleRoot(options);
    if (holdRequested && hasFolder(root, held)) {
      await verify(held);
      if (hasFolder(root, 'world')) {
        // If AMP lost the response to a rename, confirm the actual state
        // before preserving the staged data under a different name.
        if (hasFolder(root, stage) || hasFolder(root, played)) invalid('save-name-conflict');
        if (!restoredActive) await verify('world');
        recoveryNote('retaining-played-world');
        await move('world', played, true);
        result.playedCopyHeld = true;
      }
      recoveryNote('returning-entry-world');
      await move(held, 'world', true);
      await verify('world');
      result.originalWorldIntact = true;
      recoveryNote('entry-world-restored');
    } else if (result.entryHeld || !hasFolder(root, 'world')) invalid('unconfirmed-entry-world');
    if (recoveryError) throw recoveryError;
  }
  if (!result.originalWorldIntact || !result.playedCopyHeld || !result.gameStopped) invalid('unconfirmed-entry-world');
}
