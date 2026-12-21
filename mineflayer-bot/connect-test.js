#!/usr/bin/env node

/**
 * Mineflayer Bot: Basic Connection Test
 * 
 * Purpose: Validates basic server connectivity
 * Tests:
 *   - Spawn event received
 *   - Server version matches
 *   - Player entity created
 *   - World loaded
 * 
 * Exit Codes:
 *   0 = Success (connection validated)
 *   1 = Connection failed
 *   2 = Timeout (30 seconds)
 * 
 * Output: JSON results to stdout
 */

const mineflayer = require('mineflayer');
const { kickReasonText, isModRequirementKick } = require('./lib/kick-reasons');

const config = {
  host: process.env.MC_SERVER_HOST || process.argv[2] || 'localhost',
  port: parseInt(process.env.MC_SERVER_PORT || process.argv[3] || '25565'),
  username: process.env.MC_BOT_USERNAME || 'TestBot',
  version: process.env.MC_VERSION || '1.20.1',
  auth: 'offline', // Use offline mode for local servers
  timeout: 30000 // 30 seconds
};

const results = {
  timestamp: new Date().toISOString(),
  botName: config.username,
  server: `${config.host}:${config.port}`,
  tests: []
};

function addTest(name, passed, message) {
  results.tests.push({ name, passed, message });
}

const bot = mineflayer.createBot(config);
const outputResults = require('./lib/report').createReporter(process, bot, results);

// Attach Forge handshake plugin if available and not explicitly disabled
if (process.env.MC_FORGE_HANDSHAKE !== 'false') {
  try {
    const autoVersionForge = require('minecraft-protocol-forge/src/client/autoVersionForge');
    autoVersionForge(bot._client);
    results.forgeHandshakePlugin = true;
  } catch {
    results.forgeHandshakePlugin = false;
  }
}

// Timeout safety
const timeoutId = setTimeout(() => {
  addTest('Connection Timeout', false, `No spawn and server position after ${config.timeout}ms`);
  results.error = 'Connection timeout';
  outputResults(2, true);
}, config.timeout);

bot.on('error', (err) => {
  clearTimeout(timeoutId);
  addTest('Connection Error', false, err.message);
  results.error = err.message;
  outputResults(1);
});

bot.on('kicked', (reason) => {
  clearTimeout(timeoutId);
  const reasonStr = kickReasonText(reason);
  results.kicked = true;
  results.kickReason = reasonStr;

  // Opt-in only: a mod-requirement kick proves the server is up, not that a client can join.
  if (isModRequirementKick(reasonStr) && process.env.MC_ALLOW_FORGE_KICK === 'true') {
    addTest('Server Reachability', true, 'TCP & Minecraft protocol handshake succeeded');
    addTest('Forge Mod Enforcement', true, `Server actively enforced Forge mod requirements: ${reasonStr}`);
    results.summary = {
      passed: 2,
      failed: 0,
      total: 2,
      successRate: '100%'
    };
    outputResults(0);
    return;
  }

  addTest('Kicked from Server', false, reasonStr);
  results.error = `Kicked: ${reasonStr}`;
  outputResults(1);
});

require('./lib/spawn').onPositionedSpawn(bot, () => {
  clearTimeout(timeoutId);

  // Test 1: Spawn event received
  addTest('Spawn Event', true, 'Bot spawned successfully');

  // Test 2: Server version
  const serverVersion = bot.version;
  const versionMatches = serverVersion === config.version;
  addTest(
    'Server Version',
    versionMatches,
    `Expected ${config.version}, got ${serverVersion}`
  );

  // Test 3: Player entity exists
  const playerExists = bot.entity !== null && bot.entity !== undefined;
  addTest(
    'Player Entity',
    playerExists,
    playerExists ? `Entity ID: ${bot.entity.id}` : 'Entity not found'
  );

  // Test 4: World loaded
  const worldLoaded = bot.game?.dimension != null;
  addTest(
    'World Loaded',
    worldLoaded,
    worldLoaded ? `Dimension: ${bot.game.dimension}` : 'World not loaded'
  );

  // Test 5: Position data
  const pos = bot.entity?.position;
  const hasPosition = Boolean(pos && [pos.x, pos.y, pos.z].every(Number.isFinite));
  if (hasPosition) {
    results.position = {
      x: Math.round(bot.entity.position.x),
      y: Math.round(bot.entity.position.y),
      z: Math.round(bot.entity.position.z)
    };
  }
  addTest(
    'Position Data',
    hasPosition,
    hasPosition ? `Spawned at ${results.position.x}, ${results.position.y}, ${results.position.z}` : 'No position data'
  );

  // Test 6: Server properties
  results.serverInfo = {
    maxPlayers: bot.game?.maxPlayers,
    difficulty: bot.game?.difficulty,
    gameMode: bot.game?.gameMode,
    levelType: bot.game?.levelType
  };
  addTest('Server Properties', Boolean(bot.game), bot.game
    ? `Max players: ${bot.game.maxPlayers}, Difficulty: ${bot.game.difficulty}` : 'Server properties unavailable');

  // Calculate success rate
  const passed = results.tests.filter(t => t.passed).length;
  const total = results.tests.length;
  results.summary = {
    passed,
    failed: total - passed,
    total,
    successRate: `${Math.round((passed / total) * 100)}%`
  };

  // Disconnect gracefully
  outputResults(passed === total ? 0 : 1, true);
});

bot.on('end', () => {
  // If we get here without outputting results, something went wrong
  if (!results.summary) {
    addTest('Unexpected Disconnect', false, 'Connection ended before tests completed');
    results.error = 'Unexpected disconnect';
    outputResults(1);
  }
});
