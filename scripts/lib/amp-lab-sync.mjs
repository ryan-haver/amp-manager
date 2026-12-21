// A single incremental transfer on a fresh sibling of the two verified markers.
// No CLI-supplied paths, live world, plugin folder or existing scratch directory.
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { AmpMcpDispatcher } from '@amp-manager/mcp-server';
import { ActionLedger } from '@amp-manager/orchestrator';
import { assertSafeTarget } from '@amp-manager/sync-engine';
import { RemoteDirectories } from '../../packages/orchestrator/dist/remote-directories.js';
import { invalid } from './amp-evidence.mjs';
import { base64, entry, find, nonce, quiet } from './amp-lab-storage.mjs';

const names = files => Object.keys(files).sort();
const requireSync = (ok, code = 'sync-unconfirmed') => { if (!ok) invalid(code); };

// Only permit the exact marker bytes and the next operation of this run. Recheck the
// game, ancestry, types, lengths and links before changing anything inside the scratch tree.
function scopedFiles({ item, manager, checkedFile, stopped, local, note, result }) {
  const base = 'amp-manager-' + item.id;
  const tag = nonce(), draft = base + '/sync-' + tag, installed = base + '/synced-' + tag;
  const before = { 'keep.txt': tag + ' first', 'old.txt': tag + ' obsolete', 'same.txt': tag + ' unchanged' };
  const after = { 'keep.txt': tag + ' final', 'new.txt': tag + ' addition', 'same.txt': before['same.txt'] };
  let root = draft, empty = false, phase = 'create';
  const expected = {};
  const same = id => requireSync(id === item.id, 'unexpected-sync-manager');
  const list = Dir => local('FileManagerPlugin/GetDirectoryListing', { Dir });
  const idle = async () => {
    await quiet(stopped, local);
    if (Object.keys(await local('Core/GetUserList')).length) invalid('unexpected-game-users');
    find(await list(''), base, true);
  };
  const siblings = async () => {
    const rows = await list(base);
    return [draft, installed].map(dir => find(rows, path.posix.basename(dir), true, false)).filter(Boolean);
  };
  const tree = async () => {
    const parents = await siblings();
    requireSync(parents.length === 1 && entry(parents[0]) === path.posix.basename(root), 'sync-folder-mismatch');
    const rows = await list(root);
    requireSync(rows.length === names(expected).length + Number(empty), 'sync-inventory-mismatch');
    if (empty) find(rows, 'empty', true);
    for (const [name, content] of Object.entries(expected)) {
      const row = find(rows, name, false);
      requireSync((row.SizeBytes ?? row.sizeBytes ?? row.Size) === Buffer.byteLength(content), 'sync-size-mismatch');
    }
    return rows;
  };
  const emptyListing = async () => {
    requireSync(empty && !(await list(root + '/empty')).length, 'sync-nonempty-directory');
    return [];
  };
  const read = async name => {
    const content = expected[name];
    requireSync(Object.hasOwn(expected, name), 'unexpected-sync-path');
    const chunk = await checkedFile('ReadFileChunk', () => manager.readFileChunk(root + '/' + name, 0, Buffer.byteLength(content), item.id));
    requireSync(chunk.bytesRead === Buffer.byteLength(content) && chunk.base64Data === base64(content), 'sync-content-mismatch');
    return chunk;
  };
  const complete = async () => {
    await tree();
    await emptyListing();
    for (const name of names(expected)) await read(name);
  };
  // Keep the raw link flags until after find() has checked them, then normalize AMP's field aliases.
  const normalized = rows => rows.map(row => ({
    Filename: entry(row), IsDirectory: row.IsDirectory ?? row.isDirectory,
    SizeBytes: row.SizeBytes ?? row.sizeBytes ?? row.Size,
  }));
  const client = {
    getApiUrl: () => manager.getApiUrl(),
    listDirectory: async (dir, id) => {
      same(id);
      if (dir === base) return normalized(await siblings());
      if (dir === root) {
        const rows = normalized(await tree());
        if (phase === 'seed' && !empty) result.sync.seedTargetsChecked = true;
        return rows;
      }
      requireSync(dir === root + '/empty', 'unexpected-sync-path');
      return emptyListing();
    },
    readFileChunk: async (file, offset, length, id) => {
      same(id);
      const name = path.posix.basename(file);
      requireSync(file === root + '/' + name && Object.hasOwn(expected, name) &&
        offset === 0 && length === Buffer.byteLength(expected[name]), 'unexpected-sync-read');
      return read(name);
    },
    createDirectory: async (NewPath, id) => {
      same(id);
      await idle();
      if (phase === 'create') {
        requireSync(NewPath === draft && !(await siblings()).length, 'sync-folder-collision');
        note('sync-folder-requested', item);
      } else {
        requireSync(phase === 'seed' && !empty && NewPath === draft + '/empty', 'unexpected-sync-path');
        await tree();
      }
      await local('FileManagerPlugin/CreateDirectory', { NewPath }, async () => {
        empty = phase === 'seed';
        await tree();
        if (empty) await emptyListing();
      });
    },
    writeFileChunk: async (Filename, Data, Offset, id, FinalChunk) => {
      same(id);
      const name = path.posix.basename(Filename);
      const files = phase === 'seed' ? before : after;
      requireSync(['seed', 'apply'].includes(phase) && Filename === draft + '/' + name && Object.hasOwn(files, name) &&
        Data === base64(files[name]) && Offset === 0 && FinalChunk === true && expected[name] !== files[name] &&
        (phase === 'seed' ? !Object.hasOwn(expected, name) : ['keep.txt', 'new.txt'].includes(name)), 'unexpected-sync-write');
      await idle();
      await tree();
      if (Object.hasOwn(expected, name)) await read(name);
      await local('FileManagerPlugin/WriteFileChunk', { Filename, Data, Offset, FinalChunk }, async () => {
        expected[name] = files[name];
        await tree();
        await read(name);
      });
    },
    deleteRemotePath: async (Filename, id) => {
      same(id);
      requireSync(phase === 'apply' && Filename === draft + '/old.txt' &&
        isDeepStrictEqual(expected, { ...after, 'old.txt': before['old.txt'] }), 'unexpected-sync-delete');
      await idle();
      await complete();
      note('sync-trash-requested', item);
      await local('FileManagerPlugin/TrashFile', { Filename }, async () => {
        delete expected['old.txt'];
        await tree();
      });
    },
    renameDirectory: async (oldDirectory, NewDirectoryName, id) => {
      same(id);
      requireSync(phase === 'move' && root === draft && oldDirectory === draft &&
        NewDirectoryName === path.posix.basename(installed) && isDeepStrictEqual(expected, after), 'unexpected-sync-move');
      await idle();
      await complete();
      note('sync-move-requested', item);
      await local('FileManagerPlugin/RenameDirectory', { oldDirectory, NewDirectoryName }, async () => {
        root = installed;
        await complete();
      });
    },
  };
  return { client, draft, installed, before, after, setPhase: value => { phase = value; } };
}

export async function checkSync(options) {
  const { item, result, note } = options;
  const { client, draft, installed, before, after, setPhase } = scopedFiles(options);
  const dirs = new RemoteDirectories(client, item.id);
  const proof = result.sync = {};
  const confirmed = name => { proof[name] = true; note('sync-' + name, item); };
  const temp = await fs.mkdtemp(assertSafeTarget(path.join(os.tmpdir(), 'amp-lab-sync-')));
  const sourceDir = path.join(temp, 'source'), download = path.join(temp, 'download');
  try {
    await fs.mkdir(path.join(sourceDir, 'empty'), { recursive: true });
    for (const [name, contents] of Object.entries(before)) await fs.writeFile(path.join(sourceDir, name), contents, { flag: 'wx' });
    const ledger = new ActionLedger();
    const dispatcher = new AmpMcpDispatcher({
      ampClient: client, nativeOperations: [], profilesFilePath: path.join(temp, 'profiles.json'), actionLedger: ledger,
    });
    await dirs.create(draft);
    setPhase('seed');
    await dirs.transport.uploadDirectory(sourceDir, draft);
    confirmed('seeded');
    await fs.unlink(path.join(sourceDir, 'old.txt'));
    for (const name of ['keep.txt', 'new.txt']) await fs.writeFile(path.join(sourceDir, name), after[name]);
    for (const step of ['preview', 'apply', 'repeat']) {
      setPhase(step);
      const dryRun = step !== 'apply';
      const reply = await dispatcher.callTool('sync_files', {
        instanceId: item.id, useAmpFileManager: true, sourceDir, targetDir: draft, dryRun, deleteOrphans: true,
      });
      const data = reply.data, plan = data?.plan;
      const action = ledger.getAction(reply.actionId);
      requireSync(reply.ok && !reply.isError && !reply.warnings?.length && data?.success && data.dryRun === dryRun &&
        action?.type === 'sync' && action.status === 'success' && action.instanceId === item.id && action.dryRun === dryRun,
        'sync-mcp-unconfirmed');
      const changes = [plan.toUpload.map(f => f.relativePath), plan.toUpdate.map(f => f.relativePath), plan.toDelete, plan.unchangedCount];
      requireSync(isDeepStrictEqual(changes, step === 'repeat' ? [[], [], [], 3] : [['new.txt'], ['keep.txt'], ['old.txt'], 1]) &&
        [data.uploadedCount, data.updatedCount, data.deletedCount].every(n => n === Number(!dryRun)), 'sync-plan-mismatch');
      confirmed(step === 'apply' ? 'applied' : step === 'repeat' ? 'converged' : 'preview');
    }
    setPhase('move');
    await dirs.move(draft, installed);
    confirmed('moved');
    setPhase('download');
    await dirs.transport.downloadDirectory(installed, download);
    requireSync(isDeepStrictEqual((await fs.readdir(download)).sort(), ['empty', ...names(after)]) &&
      !(await fs.readdir(path.join(download, 'empty'))).length, 'sync-download-mismatch');
    for (const [name, text] of Object.entries(after)) {
      requireSync((await fs.readFile(path.join(download, name), 'utf8')) === text, 'sync-download-mismatch');
    }
    confirmed('downloaded');
  } finally {
    await fs.rm(temp, { recursive: true, force: true });
  }
}
