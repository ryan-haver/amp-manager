// Run after building with npm run test:amp-transfer-memory.
// The loopback peer reconstructs each chunk from its position. Neither side needs a file-sized buffer.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { getHeapStatistics } from 'node:v8';
import { AmpClient } from '@amp-manager/amp-client';
import { AmpMcpDispatcher } from '@amp-manager/mcp-server';
import { ActionLedger } from '@amp-manager/orchestrator';
import { AmpFileManagerTransport, assertDiskCapacity, computeFileSha256 } from '@amp-manager/sync-engine';

const block = 256 * 1024;
const total = 128 * 1024 * 1024 + 37;
const parts = Math.ceil(total / block);
assert(getHeapStatistics().heap_size_limit <= 64 * 1024 * 1024, 'Use npm run test:amp-transfer-memory for the 64 MiB heap limit');
for (const key of Object.keys(process.env)) if (key.startsWith('AMP_')) delete process.env[key];

function content(offset) {
  const bytes = Buffer.alloc(Math.min(total - offset, block), (offset / block * 7) % 251);
  bytes.writeUInt32LE(offset);
  return bytes;
}

function createSource(dir) {
  fs.mkdirSync(dir);
  const hash = createHash('sha256');
  const fd = fs.openSync(path.join(dir, 'data.bin'), 'wx', 0o600);
  try {
    for (let offset = 0; offset < total; offset += block) {
      const bytes = content(offset);
      hash.update(bytes);
      assert.equal(fs.writeSync(fd, bytes), bytes.length);
    }
  } finally { fs.closeSync(fd); }
  return hash.digest('hex');
}

const prefix = '/API/ADSModule/Servers/fixture/API/FileManagerPlugin/';
const entry = (Filename, SizeBytes) => ({ Filename, SizeBytes, IsDirectory: false });
const chunk = bytes => ({ Status: true, Result: bytes.toString('base64') });
const old = Buffer.from('previous');
const upload = createHash('sha256');
let accepted = 0, readOffset = 0, writes = 0, reads = 0, oldReads = 0;
let trashed = false, fault;

function fileRequest(operation, { Dir, Filename, Offset, ChunkSize, Data, FinalChunk }) {
  switch (operation) {
    case 'GetDirectoryListing':
      assert.equal(Dir, 'mods');
      return [...(trashed ? [] : [entry('old.jar', old.length)]), ...(accepted === total ? [entry('data.bin', total)] : [])];
    case 'WriteFileChunk': {
      assert.equal(Filename, 'mods/data.bin');
      assert(accepted < total);
      assert.equal(Offset, accepted);
      const bytes = Buffer.from(Data, 'base64');
      assert(bytes.equals(content(accepted)));
      upload.update(bytes);
      accepted += bytes.length;
      assert.equal(FinalChunk, accepted === total);
      writes++;
      return { Status: true };
    }
    case 'ReadFileChunk': {
      if (Filename === 'mods/old.jar') {
        assert(!trashed);
        assert.equal(Offset, 0);
        oldReads++;
        return chunk(old);
      }
      assert.equal(accepted, total);
      assert.equal(Filename, 'mods/data.bin');
      assert.equal(Offset, readOffset);
      const bytes = content(Offset);
      assert.equal(ChunkSize, bytes.length);
      readOffset = (readOffset + bytes.length) % total;
      reads++;
      return chunk(bytes);
    }
    case 'TrashFile':
      assert(!trashed);
      assert.equal(Filename, 'mods/old.jar');
      assert.equal(reads, parts, 'Verify the entire upload before cleanup');
      assert.equal(oldReads, 3, 'Check the old file during preview, planning and immediately before cleanup');
      trashed = true;
      return { Status: true };
    default:
      throw new Error('Unexpected loopback method');
  }
}

const peer = createServer(async (request, response) => {
  response.setHeader('Content-Type', 'application/json');
  try {
    assert.equal(request.method, 'POST');
    assert(request.url.startsWith(prefix));
    const buffers = [];
    let length = 0;
    for await (const bytes of request) {
      length += bytes.length;
      assert(length <= block * 2, 'FileManager request exceeded the chunk budget');
      buffers.push(bytes);
    }
    const body = JSON.parse(Buffer.concat(buffers).toString('utf8'));
    response.end(JSON.stringify(fileRequest(request.url.slice(prefix.length), body)));
  } catch (error) {
    fault ??= error;
    response.end(JSON.stringify({ Status: false, Reason: 'Unexpected loopback request' }));
  }
});

const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'amp-transfer-memory-'));
try {
  process.env.AMP_STATE_DIR = path.join(root, 'state');
  assertDiskCapacity(root, total * 3 + 8192);
  const sourceDir = path.join(root, 'source');
  const download = path.join(root, 'download');
  const expected = createSource(sourceDir);
  peer.listen(0, '127.0.0.1');
  await once(peer, 'listening');
  const client = new AmpClient({ baseUrl: 'http://127.0.0.1:' + peer.address().port, sessionId: 'fixture' });
  const dispatcher = new AmpMcpDispatcher({
    ampClient: client, nativeOperations: [], actionLedger: new ActionLedger(), profilesFilePath: path.join(root, 'profiles.json'),
  });
  async function sync(dryRun) {
    const reply = await dispatcher.callTool('sync_files', {
      instanceId: 'fixture', sourceDir, targetDir: 'mods', useAmpFileManager: true, dryRun, deleteOrphans: true,
    });
    if (fault) throw fault;
    assert(reply.ok && reply.data?.success, reply.summary);
    return reply.data;
  }
  const preview = await sync(true);
  assert.equal(preview.plan.totalTransferBytes, total);
  assert.deepEqual(preview.plan.toDelete, ['old.jar']);
  assert.equal(writes, 0);
  assert(!trashed);
  const applied = await sync(false);
  assert.equal(applied.uploadedCount, 1);
  assert.equal(applied.deletedCount, 1);
  assert(trashed);
  assert.equal(writes, parts);
  assert.equal(upload.digest('hex'), expected);

  const repeat = await sync(true);
  assert.equal(repeat.plan.totalTransferBytes, 0);
  assert.equal(repeat.plan.unchangedCount, 1);
  assert.deepEqual(repeat.plan.toDelete, []);
  assert.equal(reads, 2 * parts);
  await new AmpFileManagerTransport({ client, instanceId: 'fixture' }).downloadDirectory('mods', download);
  if (fault) throw fault;
  assert.equal(reads, 4 * parts);
  assert.equal(await computeFileSha256(path.join(download, 'data.bin')), expected);
  console.log(`AMP loopback passed. Verified ${total} bytes, ${writes} writes, ${reads} data reads and ${oldReads} orphan reads.`);
} finally {
  if (peer.listening) await new Promise(resolve => { peer.close(resolve); peer.closeAllConnections(); });
  fs.rmSync(root, { recursive: true, force: true });
}
