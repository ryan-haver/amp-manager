#!/usr/bin/env node

/**
 * Mineflayer Bot: Mod Validator
 * 
 * Purpose: Validates that specified mods are loaded on server
 * Tests:
 *   - Executes /mods command (Forge/Fabric/NeoForge)
 *   - Parses mod list from chat response
 *   - Validates expected mods are present
 *   - Checks mod versions (if provided)
 * 
 * Environment Variables:
 *   MC_EXPECTED_MODS: Comma-separated list of mod names (e.g., "jei,create,geckolib")
 *   MC_MOD_VERSIONS: Optional comma-separated versions (e.g., "15.2.0.27,0.5.1f,4.4.9")
 * 
 * Exit Codes:
 *   0 = Success (all mods validated)
 *   1 = Mod validation failed
 *   2 = Connection/timeout error
 * 
 * Output: JSON results to stdout
 */

const mineflayer = require('mineflayer');
const { parseModListMessage, evaluateExpectedMods } = require('./lib/mod-list');
const { kickReasonText } = require('./lib/kick-reasons');

const expected = (process.env.MC_EXPECTED_MODS || '').split(',').map(name => name.trim());
const versions = (process.env.MC_MOD_VERSIONS || '').split(',').map(version => version.trim());
const config = {
  host: process.env.MC_SERVER_HOST || 'localhost',
  port: parseInt(process.env.MC_SERVER_PORT || '25565'),
  username: process.env.MC_BOT_USERNAME || 'ModValidator',
  version: process.env.MC_VERSION || '1.20.1',
  timeout: 30000,
  expectedMods: expected.filter(Boolean),
  // Removing a blank mod must remove its version slot as well.
  modVersions: expected.flatMap((name, index) => name ? [versions[index]] : [])
};

const results = {
  timestamp: new Date().toISOString(),
  botName: config.username,
  server: `${config.host}:${config.port}`,
  expectedMods: config.expectedMods,
  foundMods: [],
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

const timeoutId = setTimeout(() => {
  addTest('Mod Validation Timeout', false, `No response after ${config.timeout}ms`);
  results.error = 'Validation timeout';
  outputResults(2, true);
}, config.timeout);

const MAX_CHAT_LOG_LINES = 500;
let collectingModList = false;

bot.on('error', (err) => {
  clearTimeout(timeoutId);
  addTest('Connection Error', false, err.message);
  results.error = err.message;
  outputResults(2);
});

bot.on('kicked', (reason) => {
  clearTimeout(timeoutId);
  const reasonStr = kickReasonText(reason);
  addTest('Kicked from Server', false, reasonStr);
  results.error = `Kicked: ${reasonStr}`;
  outputResults(2);
});

bot.on('messagestr', (message, position) => {
  // A mod list usually spans several chat lines (one per mod, or a count line
  // followed by the list), so keep parsing every line until validation runs.
  if (!collectingModList || position !== 'system') return;
  results.chatLog = results.chatLog || [];
  if (results.chatLog.length < MAX_CHAT_LOG_LINES) results.chatLog.push(message);

  const parsed = parseModListMessage(message);
  if (parsed.modCount !== undefined) results.modCount = parsed.modCount;
  results.foundMods.push(...parsed.mods);
});

bot.once('spawn', () => {
  addTest('Bot Spawned', true, 'Successfully connected to server');

  // Wait 2 seconds for server to settle, then execute /mods command
  setTimeout(() => {
    collectingModList = true;
    bot.chat('/mods');
    addTest('Execute /mods Command', true, 'Command sent to server');

    // Wait 5 seconds for response
    setTimeout(() => {
      validateMods();
    }, 5000);
  }, 2000);
});

function validateMods() {
  clearTimeout(timeoutId);

  if (config.expectedMods.length === 0) {
    addTest('No Expected Mods', true, 'No mods specified for validation (set MC_EXPECTED_MODS)');
    results.summary = { message: 'No validation performed' };
    outputResults(0, true);
    return;
  }

  // Exact (case-insensitive) name matching: "create_deco" must not satisfy "create".
  const evaluation = evaluateExpectedMods(results.foundMods, config.expectedMods, config.modVersions);
  results.foundModNames = evaluation.foundModNames;
  results.tests.push(...evaluation.tests);

  // Calculate results
  const passed = results.tests.filter(t => t.passed).length;
  const total = results.tests.length;
  
  results.summary = {
    passed,
    failed: total - passed,
    total,
    successRate: `${Math.round((passed / total) * 100)}%`,
    modsValidated: config.expectedMods.length,
    modsFound: results.foundModNames.length
  };

  outputResults(evaluation.allPassed ? 0 : 1, true);
}

bot.on('end', () => {
  if (!results.summary) {
    addTest('Unexpected Disconnect', false, 'Connection ended before validation completed');
    results.error = 'Unexpected disconnect';
    outputResults(2);
  }
});
