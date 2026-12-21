// Compare local retention limits and the original, already restored archive
// before any disposable backup test. Never accept a backup ID from the user.
import { createHash } from 'node:crypto';
import { invalid } from './amp-evidence.mjs';
import { setTimeout as delay } from 'node:timers/promises';
import { localArchive, nonce, quiet } from './amp-lab-storage.mjs';

const prefix = 'LocalFileBackupPlugin.Limits.';
const limitNames = ['MaxBackupCount', 'MaxTotalSizeMB', 'MaxIndividualSizeMB'];
const hash = /^[a-f0-9]{64}$/;
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const positive = n => Number.isSafeInteger(n) && n > 0;

async function idle({ local, stopped }) {
  await quiet(stopped, local);
  if (Object.keys(await local('Core/GetUserList')).length) invalid('unexpected-game-users');
}


function checkOriginal(record, prior) {
  const archive = localArchive(record);
  if (!/^AMP Manager [a-f0-9]{16}$/.test(archive.title) || archive.description !== 'Disposable manager fixture verification' ||
      archive.totalSizeBytes > 8 * 1024 ** 2 || digest(archive) !== prior.fingerprint) invalid('restore-source-changed');
  return archive;
}

export async function verifyRetainedBackup({ source, local }) {
  const prior = source.pinSource;
  if (!hash.test(prior?.fingerprint) || !hash.test(prior?.restoreReport)) invalid('unverified-restore-source');
  const rows = await local('LocalFileBackupPlugin/GetBackups');
  if (rows.length !== 1) invalid('unexpected-lab-backup');
  checkOriginal(rows[0], prior);
  return { ...prior };
}

function capacity(settings, prior, archive) {
  const rows = Object.values(settings).flat();
  const [count, total, individual] = limitNames.map(name => {
    const node = prefix + name;
    const entries = rows.filter(row => row?.Node === node);
    const value = entries[0]?.CurrentValue;
    if (entries.length !== 1 || !/^\d{1,9}$/.test(String(value)) || !positive(Number(value)) ||
        Number(value) !== prior.limits?.[node]) invalid('unverified-local-retention');
    return Number(value);
  });
  // Budget for a new archive as large as the configured per-backup limit.
  if (count < 2 || individual >= total || Math.max(archive.compressedSizeBytes, archive.totalSizeBytes) >
      (total - individual) * 1000000) invalid('insufficient-local-retention');
  return { count, total, individual };
}

// Restrict the check to one explicitly declared local backup permission of
// the authenticated manager session. No user assignments or role data.
const identifiers = ['PermissionNode', 'FullNode', 'Node', 'NodeName', 'Permission', 'FullName'];
const children = ['Children', 'ChildNodes', 'SubNodes', 'Nodes', 'Permissions', 'SubPermissions'];
const operation = /^(?:LocalFileBackupPlugin|LocalFileBackup|BackupPlugin|Backups|Backup)\.(?:[A-Za-z]\w*\.){0,3}(?:TakeBackups?|CreateBackups?|CreateLocalBackups?|Create|Take)$/i;
function declaredPermission(tree, proof) {
  const fields = [...identifiers, ...children, 'Name', 'Key', 'Description', 'Id', 'IsLeaf', 'DisplayName'];
  const seen = new Set();
  const known = [];
  let count = 0;
  function inspect(rows, depth) {
    if (depth > 10 || !Array.isArray(rows)) invalid('invalid-backup-capability');
    for (const row of rows) {
      if (++count > 8192 || !row || typeof row !== 'object' || Array.isArray(row)) invalid('invalid-backup-capability');
      for (const field of fields) if (Object.hasOwn(row, field)) seen.add(field);
      const names = identifiers.map(key => row[key]).filter(value => typeof value === 'string' && value.includes('.'));
      const matches = names.filter(name => operation.test(name));
      if (matches.length) {
        if (new Set(names).size !== 1) invalid('ambiguous-backup-capability');
        known.push(matches[0]);
      }
      for (const field of children) if (Array.isArray(row[field])) inspect(row[field], depth + 1);
    }
  }
  inspect(tree, 0);
  proof.fields = fields.filter(field => seen.has(field));
  if (known.length > 1) invalid('ambiguous-backup-capability');
  return known[0];
}

export async function inspectLocalSpace(options) {
  const { result, local, item, note, source } = options;
  const prior = source.pinSource, plan = source.backupPlan;
  if (!hash.test(prior?.fingerprint) || !hash.test(prior?.restoreReport) || !hash.test(source.gameProof?.playback) ||
      plan?.priorFixture !== true || plan.count !== 1) invalid('unverified-restore-source');
  const proof = result.backupSpace = { ...prior };
  await idle(options);
  const backups = await local('LocalFileBackupPlugin/GetBackups');
  if (backups.length !== 1) invalid('unexpected-lab-backup');
  const original = checkOriginal(backups[0], prior);
  proof.original = true;
  proof.limits = capacity(await local('Core/GetSettingsSpec'), plan, original);
  proof.capacity = true;
  const PermissionNode = declaredPermission(await local('Core/GetPermissionsSpec'), proof);
  proof.allowed = false;
  if (PermissionNode) {
    await local('Core/CurrentSessionHasPermission', { PermissionNode }, value => {
      if (value !== true) invalid('backup-capability-unconfirmed');
      proof.allowed = true;
    });
  }
  note('local-capacity-reviewed', item);
  return original;
}

// A single new, local-only archive may be removed after two independent
// matches. An uncertain creation or a changed record is left for review.
// No retention setting, prior archive or remote storage is ever modified.
export async function checkTemporaryBackup(options) {
  const { local, item, source, note, result, stopped } = options;
  if (!hash.test(source.spaceReport)) invalid('unverified-capacity-report');
  const original = await inspectLocalSpace(options);
  if (!result.backupSpace.allowed) invalid('backup-capability-unconfirmed');
  const proof = result.temporaryBackup = { spaceReport: source.spaceReport };
  const list = () => local('LocalFileBackupPlugin/GetBackups');
  const single = rows => {
    if (rows.length !== 1) invalid('unexpected-lab-backup');
    checkOriginal(rows[0], source.pinSource);
  };
  const poll = async (field, test) => {
    const observations = proof[field] = [];
    for (let i = 0; i < 91; i++) {
      await stopped();
      if ((await local('Core/GetTasks')).length) observations.push('busy');
      else if (test(await list())) {
        observations.push('ready');
        return;
      } else observations.push('waiting');
      if (i < 90) await delay(1000);
    }
    invalid('temporary-backup-unconfirmed');
  };
  await idle(options);
  single(await list());
  const Title = 'AMP Manager temporary ' + nonce();
  const Description = 'Disposable local copy for archive lifecycle verification';
  const started = Date.now();
  const pair = rows => {
    if (rows.length !== 2) invalid('unexpected-lab-backup');
    const archives = rows.map(row => localArchive(row));
    const index = archives.findIndex(row => row.id === original.id);
    if (index < 0) invalid('restore-source-changed');
    checkOriginal(rows[index], source.pinSource);
    const copy = archives[1 - index], when = Date.parse(copy.createdAt);
    if (copy.id.toLowerCase() === original.id.toLowerCase() || copy.title !== Title || copy.description !== Description ||
        when < started - 60000 || when > Date.now() + 60000 ||
        Math.max(copy.totalSizeBytes, copy.compressedSizeBytes) > result.backupSpace.limits.individual * 1000000 ||
        (proof.copy && digest(copy) !== proof.copy)) invalid('temporary-backup-identity-changed');
    return copy;
  };
  note('temporary-backup-requested', item);
  await local('LocalFileBackupPlugin/TakeBackup', { Title, Description, Sticky: false, Local: true, S3: false,
    WasCreatedAutomatically: false, DirtyOnly: false, BackupWhileRunning: false }, async () => {
    await poll('creation', rows => {
      if (rows.length === 1) { single(rows); return false; }
      proof.copy = digest(pair(rows));
      proof.created = true;
      return true;
    });
  });
  note('temporary-backup-verified', item);
  await idle(options);
  const verified = pair(await list());
  note('temporary-removal-requested', item);
  await local('LocalFileBackupPlugin/DeleteLocalBackup', { BackupId: verified.id }, async () => {
    await poll('removal', rows => {
      if (rows.length === 2) { pair(rows); return false; }
      single(rows);
      proof.deleted = true;
      return true;
    });
    await idle(options);
    single(await list());
    proof.retained = true;
  });
  note('original-backup-verified', item);
}
