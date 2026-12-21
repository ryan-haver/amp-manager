// Exercises the actual stdio protocol, not direct dispatcher method calls.
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';

const docker = process.argv[2] === '--docker';
if (docker && !process.argv[3]) throw new Error('Supply a locally built image after --docker');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'amp-protocol-'));
const join = docker ? path.posix.join : path.join;
const workspace = docker ? '/workspace' : root;
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^AMP_/i.test(key)));
env.AMP_PROFILES_PATH = join(workspace, 'profiles.json');
env.AMP_CREDENTIALS_SECRET = randomBytes(32).toString('hex');
env.AMP_STATE_DIR = docker ? '/data' : join(root, 'state');
const transport = new StdioClientTransport({
  command: docker ? 'docker' : process.execPath,
  args: docker
    ? ['run', '--rm', '-i', '--pull=never', '--network=none', '-e', 'AMP_PROFILES_PATH', '-e', 'AMP_CREDENTIALS_SECRET', process.argv[3]]
    : ['packages/mcp-server/dist/index.js'],
  env,
  stderr: 'inherit',
});
const client = new Client({ name: 'amp-protocol-test', version: '1.0.0' });
const deadline = setTimeout(() => {
  console.error('MCP smoke test timed out');
  process.exitCode = 1;
  void client.close();
}, 30000);

async function call(name, args) {
  const result = await client.callTool({ name, arguments: args });
  assert.equal(result.content[0].type, 'text');
  const body = JSON.parse(result.content[0].text);
  assert.equal(result.isError, false, body.summary);
  assert.equal(body.ok, true, body.summary);
  return body;
}

try {
  await client.connect(transport);
  assert.equal((await client.listTools()).tools.length, 26);
  const inventory = await call('amp_api_catalog', {});
  assert.equal(inventory.data.bundled, 179);
  assert.equal(inventory.data.total, 229);
  assert.equal(inventory.data.minecraft28, 160);
  const schedule = await call('amp_api_catalog', { operation: 'Core/AddIntervalTrigger' });
  assert.equal(schedule.data.operations[0].access, 'write');
  assert.deepEqual(schedule.data.operations[0].parameterSchema.required,
    ['months', 'days', 'hours', 'minutes', 'daysOfMonth', 'description']);
  assert.equal(schedule.data.operations[0].parameterSchema.properties.hours.items.type, 'integer');
  const before = (await call('get_action_history', {})).data.entries.length;
  const preview = await call('amp_api_call', { operation: 'Core/AddIntervalTrigger', instanceId: 'example',
    parameters: { months: [], days: [], hours: [2], minutes: [30], daysOfMonth: [], description: 'example' } });
  assert.equal(preview.dryRun, true);
  const denied = await client.callTool({ name: 'amp_api_call', arguments: { operation: 'Core/Stop',
    instanceId: 'example', dryRun: false, confirm: 'Core/Stop' } });
  assert.equal(denied.isError, true);
  assert.equal((await call('get_action_history', {})).data.entries.length, before);
  assert.equal((await client.listResources()).resources.length, 4);
  assert.equal((await client.listPrompts()).prompts.length, 4);
  const invalid = await client.callTool({ name: 'amp_control_instance', arguments: { instanceId: 'fake', action: 'invalid' } });
  assert.equal(invalid.isError, true);
  const disconnected = await client.callTool({ name: 'amp_list_instances', arguments: {} });
  assert.equal(disconnected.isError, true, 'unconfigured AMP must fail rather than fabricate a fleet');
  // Exercise the same paths over stdio inside the disposable container and on the host.
  const world = join(workspace, 'world'), copy = join(workspace, 'copy');
  const config = dir => ({ filePath: join(dir, 'settings.json'), gameFamily: 'generic-amp' });
  const inspect = async dir => (await call('inspect_config', config(dir))).data.parsedData;
  const sentinel = 'fixture-only-value';
  await call('patch_config', { ...config(world), updates: { level: 1, password: sentinel } });
  const backup = await call('backup_save', { sourcePath: world, backupDir: join(workspace, 'backups'), gameFamily: 'generic-amp' });
  assert.equal(backup.data.manifest.totalFiles, 1);
  const archive = backup.data.manifest.archivePath;
  await call('patch_config', { ...config(world), updates: { level: 2 } });
  await call('restore_save', { backupIdOrPath: archive, targetPath: world, dryRun: true });
  assert.equal((await inspect(world)).level, 2);
  const restored = await call('restore_save', { backupIdOrPath: archive, targetPath: copy });
  assert.equal(restored.data.restoreResult.restoredFiles, 1);
  const copied = await inspect(copy);
  assert.equal(copied.level, 1);
  assert.ok(!JSON.stringify(copied).includes(sentinel));
  await call('rollback_action', { actionId: backup.actionId, dryRun: true });
  assert.equal((await inspect(world)).level, 2);
  await call('rollback_action', { actionId: backup.actionId });
  assert.equal((await inspect(world)).level, 1);
  const history = await call('get_action_history', { last: 50 });
  assert.equal(history.data.entries.find(entry => entry.actionId === backup.actionId)?.status, 'rolled_back');
  assert.ok(!JSON.stringify(history).includes(sentinel));
  console.log('MCP stdio handshake, catalogs, native preview and denial, validation, unconfigured AMP, config redaction, backup, preview, restore and rollback passed.');
} finally {
  clearTimeout(deadline);
  try { await client.close(); }
  finally { fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }); }
}
