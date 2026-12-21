'use strict';

// Test the real player checks against a tiny protocol fixture. Bind
// to loopback and pass no caller credentials, cache, server or auth options.
const assert = require('node:assert/strict');
const path = require('node:path');
const { once } = require('node:events');
const { execFile } = require('node:child_process');
const { createServer } = require('minecraft-protocol');
const host = '127.0.0.1', version = '1.12.2';

async function withProtocolServer(order, run, onJoin, gameVersion = version) {
  const joined = new WeakSet();
  let protocolError, joins = 0, timer;
  const server = createServer({
    host, port: 0, version: gameVersion, 'online-mode': false, keepAlive: false,
    errorHandler(client, error) {
      // A finished child can reset its socket on Windows. The default handler
      // would try to send that Error object as a text component on the dead
      // connection. Every child still has to pass the packet and exit checks.
      if (joined.has(client) && error.code === 'ECONNRESET' && error.syscall === 'read') return;
      protocolError ??= error;
      client.socket.destroy();
    },
  });
  server.on('playerJoin', client => {
    joins++;
    joined.add(client);
    assert.equal(client.username, 'FixturePlayer');
    const position = () => client.write('position', { x: 8, y: 75, z: 3, yaw: 0, pitch: 0,
      dx: 0, dy: 0, dz: 0, flags: gameVersion === '26.1' ? {} : 0, teleportId: 12 });
    const health = () => client.write('update_health', { health: 20, food: 20, foodSaturation: 4 });
    const login = gameVersion === version ? {
      gameMode: 0, dimension: 0, difficulty: 1, levelType: 'default', reducedDebugInfo: false,
    } : require('minecraft-data')(gameVersion).loginPacket;
    client.write('login', { ...login, entityId: 7, maxPlayers: 1 });
    if (order === 'kick') return client.end('Fixture rejects this login');
    onJoin?.(client);
    if (order === 'cross-world') {
      position();
      client.write('respawn', { dimension: -1, difficulty: 1, gamemode: 0, levelType: 'default' });
      health();
    } else if (order === 'position-first' || order === 'position-only') position();
    else health();
    timer = setTimeout(() => {
      if (order === 'health-first') position();
      else if (order === 'position-first') health();
      else client.end('Incomplete login');
    }, 150);
  });

  await once(server, 'listening');
  try {
    const address = server.socketServer.address();
    assert.equal(address.address, host);
    await run({ MC_SERVER_HOST: host, MC_SERVER_PORT: String(address.port), MC_VERSION: gameVersion,
      MC_AUTH: 'offline', MC_BOT_USERNAME: 'FixturePlayer' });
    assert.equal(joins, 1, order);
  } finally {
    clearTimeout(timer);
    for (const client of Object.values(server.clients || {})) {
      client.socket?.destroy();
    }
    const closed = once(server, 'close');
    server.close();
    await closed;
  }
  assert.ifError(protocolError);
}

async function execute(script, env, expected) {
  const answer = await new Promise(resolve => {
    execFile(process.execPath, [path.join(__dirname, script)],
      { env: { ...env, MC_FORGE_HANDSHAKE: 'false' }, windowsHide: true, timeout: 25000, maxBuffer: 65536, encoding: 'utf8' },
      (error, stdout, stderr) => resolve({ code: error ? error.code : 0, stdout, stderr }));
  });
  assert.equal(answer.code, expected, script + ': ' + (answer.stderr || answer.stdout).slice(-600));
  return answer.stdout;
}

async function scenario(script, order, expected, gameVersion = version) {
  await withProtocolServer(order, async env => {
    const result = JSON.parse(await execute(script, env, expected ? 0 : 1));
    if (script === 'connect-test.js') {
      assert.equal(result.botName, 'FixturePlayer');
      if (expected) {
        assert.equal(result.summary.failed, 0);
        assert.deepEqual(result.position, { x: 8, y: 75, z: 3 });
      } else assert.ok(result.tests.some(row => !row.passed));
      return;
    }
    assert.equal(result.success, expected, order);
    assert.equal(result.auth, 'offline');
    assert.equal(result.version, gameVersion);
    if (!expected) assert.match(result.message, /rejected|ended/i);
  }, undefined, gameVersion);
}

// A server may send the same apparent reply as player chat, an action bar
// or a system message. Only the last one should count as command evidence.
async function diagnostic(script, options, expected, command, replies, noise) {
  const sent = [];
  let result;
  await withProtocolServer('position-first', async env => {
    result = JSON.parse(await execute(script, { ...env, ...options }, expected));
    assert.equal(result.botName, 'FixturePlayer');
    assert.deepEqual(sent, command ? [command] : []);
  }, client => {
    client.on('chat', packet => {
      sent.push(packet.message);
      if (!command || packet.message !== command) return;
      const send = (text, position) => client.write('chat', { message: JSON.stringify({ text }), position });
      send(noise, 0);
      send(noise, 2);
      for (const text of replies) send(text, 1);
    });
  });
  return result;
}

const failedChecks = result => result.tests.filter(test => !test.passed).map(test => test.name);

async function validateMods(matches) {
  const replies = ['2 mods loaded', '[JEI] v15.2.0.27', matches ? 'create (0.5.1f)' : 'create (0.5.1e)'];
  const result = await diagnostic('mod-validator.js', {
    MC_EXPECTED_MODS: 'create, ,JEI', MC_MOD_VERSIONS: '0.5.1f,,15.2.0.27',
  }, matches ? 0 : 1, '/mods', replies, 'Mods: create@0.5.1f, jei@15.2.0.27');
  assert.equal(result.modCount, 2);
  assert.deepEqual(result.chatLog, replies);
  assert.deepEqual(result.foundModNames, ['jei', 'create']);
  assert.equal(result.summary.modsValidated, 2);
  assert.deepEqual(failedChecks(result), matches ? [] : ['Mod: create (version)']);
}

async function recipes(allowed) {
  const replies = allowed ? ['Just Enough Items recipes'] : ['You do not have permission to use /jei', '/jei<--[HERE]'];
  const result = await diagnostic('jei-client-test.js', { MC_TEST_ITEM: 'diamond_sword' },
    allowed ? 0 : 1, '/jei', replies, 'Just Enough Items recipes');
  assert.deepEqual(failedChecks(result), allowed ? [] : ['JEI Command Response']);
  assert.equal(result.jeiChatActivity.detected, allowed);
  assert.equal(result.recipeRegistry.source, 'minecraft-data');
  assert.ok(result.testItemRecipes.count > 0 && result.sampleRecipe.hasIngredients);
  assert.ok(result.inventoryAccess.slotCount > 0);
}

async function vanilla() {
  // Neither a mod name in chat nor a successful plugin import is enough to
  // certify a world interaction. The fixture never sends a modded registry.
  const create = await diagnostic('create-mechanics-test.js', {}, 1, '/mods', ['Mods: create@0.5.1f'], 'Mods: create_deco');
  assert.equal(create.modCommand.createDetected, true);
  assert.deepEqual(failedChecks(create), ['Create Block Registry', 'Create Item Registry', 'Create Blocks in World', 'Wrench Tool', 'Mechanical Components']);
  const inventory = await diagnostic('inventory-test.js', { MC_TEST_BLOCK: 'absent_fixture_block' }, 1);
  assert.deepEqual(failedChecks(inventory), ['Block Type']);
  const route = await diagnostic('pathfinding-test.js', { MC_TARGET_X: '0', MC_MAX_DISTANCE: '1' }, 1);
  assert.deepEqual(failedChecks(route), ['Test Execution']);
  assert.match(route.tests.at(-1).message, /MC_MAX_DISTANCE/);
}

// The floor and inventory updates are server fixtures. The installed bot
// plugins perform the path search, physics ticks and dig sequence themselves.
function floor(client, resources = []) {
  const load = require('node:module').createRequire(require.resolve('mineflayer'));
  const Chunk = load('prismarine-chunk')(version);
  const { Vec3 } = load('vec3');
  const blocks = require('minecraft-data')(version).blocksByName;
  const chunk = new Chunk();
  for (let x = 0; x < 16; x++) {
    for (let z = 0; z < 16; z++) chunk.setBlockType(new Vec3(x, 74, z), blocks.stone.id);
  }
  for (const { x, y, z } of resources) chunk.setBlockType(new Vec3(x, y, z), blocks.dirt.id);
  client.write('map_chunk', { x: 0, z: 0, groundUp: true, bitMap: chunk.getMask(), chunkData: chunk.dump(), blockEntities: [] });
}

async function walk() {
  const positions = [];
  let digs = 0;
  await withProtocolServer('position-first', async env => {
    const result = JSON.parse(await execute('pathfinding-test.js', {
      ...env, MC_TARGET_X: '11', MC_TARGET_Y: '75', MC_TARGET_Z: '6',
    }, 0));
    assert.deepEqual(failedChecks(result), []);
    assert.deepEqual(result.startPosition, { x: 8, y: 75, z: 3 });
    assert.ok(result.totalMoved > 2 && result.finalDistance < 2);
    assert.ok(positions.some(p => Math.hypot(p.x - 11, p.y - 75, p.z - 6) < 2));
    assert.equal(digs, 0);
  }, client => {
    floor(client);
    for (const name of ['position', 'position_look']) client.on(name, packet => positions.push(packet));
    client.on('block_dig', () => { digs++; });
  });
}

async function collect() {
  const blocks = [{ x: 9, y: 75, z: 3 }, { x: 9, y: 75, z: 4 }];
  const remaining = new Set(blocks.map(p => p.z));
  await withProtocolServer('position-first', async env => {
    const result = JSON.parse(await execute('inventory-test.js', {
      ...env, MC_TEST_BLOCK: 'dirt', MC_COLLECT_COUNT: '2',
    }, 0));
    assert.deepEqual(failedChecks(result), []);
    assert.equal(remaining.size, 0);
    assert.equal(result.finalInventory.itemsCollected, 2);
    assert.equal(result.collectedItem.count, 5);
  }, client => {
    floor(client, blocks);
    const dirt = require('minecraft-data')(version).itemsByName.dirt.id;
    // Use the selected hotbar slot so the client can equip this stack
    // without moving it through a second inventory window.
    client.write('held_item_slot', { slot: 0 });
    const update = itemCount => client.write('set_slot', { windowId: 0, slot: 36,
      item: { blockId: dirt, itemCount, itemDamage: 0, nbtData: undefined } });
    update(3);
    client.on('block_dig', ({ status, location }) => {
      if (status !== 2) return;
      assert.equal(location.x, 9);
      assert.equal(location.y, 75);
      assert.ok(remaining.delete(location.z));
      client.write('block_change', { location, type: 0 });
      update(5 - remaining.size);
    });
  });
}

async function guide() {
  const messages = [];
  await withProtocolServer('position-first', async env => {
    const output = await execute('adventure-guide-bot.js', env, 1);
    assert.match(output, /Guide bot spawned/);
    assert.ok(messages.includes('!tour list - Show available tours'));
    assert.ok(messages.includes('!stop - Stop current activity'));
  }, client => {
    client.on('chat', ({ message }) => {
      messages.push(message);
      if (message === 'Type !tour list to see available tours!') {
        client.write('chat', { message: JSON.stringify({ text: '<Visitor> !help' }), position: 0 });
      }
      if (message === '!stop - Stop current activity') client.end('Fixture complete');
    });
  });
}

async function main() {
  for (const script of ['acceptance.cjs', 'connect-test.js']) {
    await scenario(script, 'health-only', false);
    await scenario(script, 'position-only', false);
    await scenario(script, 'kick', false);
    await scenario(script, 'cross-world', false);
    await scenario(script, 'health-first', true);
    await scenario(script, 'position-first', true);
    await scenario(script, 'position-first', true, '1.20.1');
    await scenario(script, 'health-first', true, '26.1');
  }
  await validateMods(true);
  await validateMods(false);
  await recipes(true);
  await recipes(false);
  await vanilla();
  await walk();
  await collect();
  await guide();
  console.log('Bot loopback protocol passed 26 scenarios across all eight clients and three Java versions.');
}

module.exports = { withProtocolServer };
if (require.main === module) main().catch(error => { console.error(error); process.exitCode = 1; });
