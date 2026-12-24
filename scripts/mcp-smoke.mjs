// Run the full stdio workflow on fresh servers with both protocol handshakes.
import { Client } from '@modelcontextprotocol/client';
import { SkillsClient } from '@modelcontextprotocol/client/ext/skills';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';

const docker = process.argv[2] === '--docker';
if (docker && !process.argv[3]) throw new Error('Supply a locally built image after --docker');
const join = docker ? path.posix.join : path.join;
const revision = '2026-07-28';

async function runSession(era) {
  // The SDK defaults to initialize. Pin modern discovery so it cannot silently fall back.
  const mode = era === 'modern' ? { pin: revision } : 'legacy';
  const client = new Client({ name: 'amp-protocol-test', version: '1.0.0' }, {
    versionNegotiation: { mode }, capabilities: { elicitation: { form: {} } },
  });
  client.setRequestHandler('elicitation/create', ({ params }) => {
    assert.match(params.message, /game adapter/);
    return { action: 'accept', content: { gameFamily: 'generic-amp' } };
  });
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'amp-protocol-'));
  const workspace = docker ? '/workspace' : root;
  const deadline = setTimeout(() => {
    console.error(`MCP ${era} smoke test timed out`);
    process.exitCode = 1;
    void client.close();
  }, 30000);
  try {
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^AMP_/i.test(key)));
    env.AMP_PROFILES_PATH = join(workspace, 'profiles.json');
    env.AMP_CREDENTIALS_SECRET = randomBytes(32).toString('hex');
    env.AMP_STATE_DIR = docker ? '/data' : join(root, 'state');
    await client.connect(new StdioClientTransport({
      command: docker ? 'docker' : process.execPath,
      args: docker
        ? ['run', '--rm', '-i', '--pull=never', '--network=none', '-e', 'AMP_PROFILES_PATH', '-e', 'AMP_CREDENTIALS_SECRET', process.argv[3]]
        : ['packages/mcp-server/dist/index.js'],
      env,
      stderr: 'inherit',
    }));
    assert.equal(client.getProtocolEra(), era);
    if (era === 'modern') assert.equal(client.getNegotiatedProtocolVersion(), revision);
    assert.equal(client.getServerVersion()?.name, '@amp-manager/mcp-server');
    await exercise(client, workspace);
    console.log(`MCP stdio ${client.getNegotiatedProtocolVersion()} passed. Checked structured tools, progress, skills, completions, elicitation, resource updates, native policy, config redaction, backup, restore and rollback.`);
  } finally {
    clearTimeout(deadline);
    try { await client.close(); }
    finally { fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }); }
  }
}

async function exercise(client, workspace) {
  async function call(name, args) {
    const result = await client.callTool({ name, arguments: args });
    assert.equal(result.content[0].type, 'text');
    const body = JSON.parse(result.content[0].text);
    assert.deepEqual(result.structuredContent, body);
    assert.equal(result.isError, false, body.summary);
    assert.equal(body.ok, true, body.summary);
    return body;
  }

  const tools = (await client.listTools()).tools;
  assert.equal(tools.length, 26);
  assert.ok(tools.every(tool => tool.outputSchema?.required.includes('ok') && tool.title && tool.annotations));
  assert.equal(tools.find(tool => tool.name === 'amp_api_call').annotations.destructiveHint, true);
  // A pipe can deliver all six frames plus the result in one read. The SDK's
  // request-local onprogress handler is removed synchronously on result receipt,
  // before queued notification callbacks run. Observe an explicit token instead.
  const progress = [];
  client.setNotificationHandler('notifications/progress', ({ params }) => {
    progress.push([params.progressToken, params.progress]);
  });
  const check = await client.callTool({
    name: 'check_mod_updates', arguments: { mods: [], gameFamily: 'generic-amp' }, _meta: { progressToken: 0 },
  });
  assert.equal(check.isError, false);
  assert.deepEqual(progress, [0, 10, 25, 50, 90, 100].map(value => [0, value]));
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
  assert.equal(denied.structuredContent.ok, false);
  assert.equal((await call('get_action_history', {})).data.entries.length, before);
  assert.equal((await client.listResources()).resources.length, 4);
  const operation = 'amp://operations/{module}/{method}';
  const { resourceTemplates } = await client.listResourceTemplates();
  assert.ok(resourceTemplates.some(item => item.uriTemplate === operation));
  const completion = await client.complete({ ref: { type: 'ref/resource', uri: operation },
    argument: { name: 'method', value: 'addint' }, context: { arguments: { module: 'Core' } } });
  assert.ok(completion.completion.values.includes('AddIntervalTrigger'));
  const contract = await client.readResource({ uri: 'amp://operations/Core/AddIntervalTrigger' });
  assert.deepEqual(JSON.parse(contract.contents[0].text), schedule.data);
  const adapters = await client.readResource({ uri: 'amp://adapters' });
  assert.equal(JSON.parse(adapters.contents[0].text).totalAdapters, 5);
  assert.equal((await client.listPrompts()).prompts.length, 4);
  const family = await client.complete({ ref: { type: 'ref/prompt', name: 'triage-crash' },
    argument: { name: 'gameFamily', value: 'mine' } });
  assert.deepEqual(family.completion.values, ['minecraft']);
  const prompt = await client.getPrompt({ name: 'triage-crash', arguments: { instanceId: 'smoke-instance' } });
  assert.match(prompt.messages[0].content.text, /smoke-instance/);
  assert.match(prompt.messages[0].content.text, /generic-amp/);
  const skills = new SkillsClient(client);
  assert.ok(skills.supported);
  const guides = await skills.list();
  assert.equal(guides.skills.length, 4);
  for (const entry of guides.skills) {
    const { skill } = await skills.get(entry.uri);
    const guide = await skills.read(skill);
    assert.ok(guide.verified);
    assert.match(guide.body, /Ask the operator/);
    const directory = await skills.readDirectory(entry.uri.slice(0, entry.uri.lastIndexOf('/')));
    assert.ok(directory.resources.some(child => child.uri === entry.uri));
  }
  const invalid = await client.callTool({ name: 'amp_control_instance', arguments: { instanceId: 'fake', action: 'invalid' } });
  assert.equal(invalid.isError, true);
  const disconnected = await client.callTool({ name: 'amp_list_instances', arguments: {} });
  assert.equal(disconnected.isError, true, 'unconfigured AMP must fail rather than fabricate a fleet');
  // Exercise the same paths over stdio inside the disposable container and on the host.
  const world = join(workspace, 'world'), copy = join(workspace, 'copy');
  const config = dir => ({ filePath: join(dir, 'settings.json'), gameFamily: 'generic-amp' });
  const inspect = async dir => (await call('inspect_config', config(dir))).data.parsedData;
  const sentinel = 'fixture-only-value';
  const updates = [];
  client.setNotificationHandler('notifications/resources/updated', ({ params }) => updates.push(params.uri));
  const subscription = client.getProtocolEra() === 'modern'
    ? await client.listen({ resourceSubscriptions: ['amp://history'] }) : undefined;
  if (!subscription) await client.subscribeResource({ uri: 'amp://history' });
  await call('patch_config', { ...config(world), updates: { level: 1, password: sentinel } });
  assert.deepEqual(updates, ['amp://history']);
  if (subscription) await subscription.close();
  else await client.unsubscribeResource({ uri: 'amp://history' });
  const backup = await call('backup_save', { sourcePath: world, backupDir: join(workspace, 'backups'), gameFamily: 'generic-amp' });
  assert.deepEqual(updates, ['amp://history']);
  const audit = await client.readResource({ uri: 'amp://history/' + backup.actionId });
  assert.equal(JSON.parse(audit.contents[0].text).actionId, backup.actionId);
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
}

await runSession('modern');
await runSession('legacy');
