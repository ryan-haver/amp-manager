// A save larger than the V8 heap must round-trip without whole-world JSON buffering.
import fs from 'node:fs';
import os from 'node:os';
import { getHeapStatistics } from 'node:v8';
import path from 'node:path';
import crypto from 'node:crypto';
import assert from 'node:assert/strict';
import { SaveBackupManager, computeFileSha256 } from '../packages/sync-engine/dist/index.js';
// Check the effective heap. Limiting only the old generation leaves a larger young generation on some Node versions.
assert(getHeapStatistics().heap_size_limit <= 64 * 1024 * 1024, 'Use npm run test:backup-memory for the 64 MiB heap limit');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'amp-backup-memory-'));
process.env.AMP_STATE_DIR = path.join(root, 'state');
try {
  const source = path.join(root, 'world');
  fs.mkdirSync(source);
  const file = path.join(source, 'region.dat');
  const fd = fs.openSync(file, 'wx');
  const block = crypto.randomBytes(1024 * 1024);
  try { for (let i = 0; i < 128; i++) fs.writeSync(fd, block); } finally { fs.closeSync(fd); }
  const manager = new SaveBackupManager();
  const manifest = await manager.createBackup({ sourcePath: source, backupDir: path.join(root, 'backups') });
  await manager.restoreBackup({ backupIdOrPath: manifest.archivePath, expectedManifest: manifest, targetPath: path.join(root, 'restored') });
  assert.equal(await computeFileSha256(path.join(root, 'restored', 'region.dat')), await computeFileSha256(file));
  console.log('128 MiB save backed up and restored under a 64 MiB V8 heap limit.');
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}
