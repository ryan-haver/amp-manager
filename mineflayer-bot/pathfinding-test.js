#!/usr/bin/env node

/**
 * Mineflayer Bot: Pathfinding & Movement Test
 * 
 * Purpose: Tests bot navigation and pathfinding capabilities
 * Tests:
 *   - Pathfinder plugin loads
 *   - Bot can calculate paths
 *   - Bot can navigate to target positions
 *   - Movement validation
 * 
 * Requires:
 *   - mineflayer-pathfinder plugin
 *   - Flat/navigable world
 * 
 * Environment Variables:
 *   MC_TARGET_X: Target X coordinate (default: 10 blocks from spawn)
 *   MC_TARGET_Y: Target Y coordinate (default: same as spawn)
 *   MC_TARGET_Z: Target Z coordinate (default: 10 blocks from spawn)
 *   MC_MAX_DISTANCE: Maximum pathfinding distance (default: 100)
 * 
 * Exit Codes:
 *   0 = Success (pathfinding validated)
 *   1 = Test failed
 *   2 = Connection/timeout error
 * 
 * Output: JSON results to stdout
 */

const mineflayer = require('mineflayer');
const { pathfinder, Movements, goals } = require('mineflayer-pathfinder');

const config = {
  host: process.env.MC_SERVER_HOST || 'localhost',
  port: parseInt(process.env.MC_SERVER_PORT || '25565'),
  username: process.env.MC_BOT_USERNAME || 'PathfinderBot',
  version: process.env.MC_VERSION || '1.20.1',
  timeout: 90000, // 90 seconds for pathfinding
  maxDistance: Number(process.env.MC_MAX_DISTANCE ?? '100')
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

// Load pathfinder plugin
bot.loadPlugin(pathfinder);

const timeoutId = setTimeout(() => {
  addTest('Pathfinding Test Timeout', false, `No completion after ${config.timeout}ms`);
  results.error = 'Test timeout';
  outputResults(2, true);
}, config.timeout);

bot.on('error', (err) => {
  clearTimeout(timeoutId);
  addTest('Connection Error', false, err.message);
  results.error = err.message;
  outputResults(2);
});

bot.on('kicked', (reason) => {
  clearTimeout(timeoutId);
  addTest('Kicked from Server', false, reason);
  results.error = `Kicked: ${reason}`;
  outputResults(2);
});

function coordinate(value, fallback) {
  if (value === undefined) return fallback;
  if (!value.trim() || !Number.isFinite(Number(value))) throw new Error('Invalid navigation coordinate');
  return Number(value);
}

bot.once('spawn', async () => {
  addTest('Bot Spawned', true, 'Successfully connected to server');

  // Wait for world to load
  await new Promise(resolve => setTimeout(resolve, 3000));

  try {
    // Test 1: Pathfinder plugin loaded
    const hasPathfinder = bot.pathfinder !== undefined;
    addTest('Pathfinder Plugin', hasPathfinder, hasPathfinder ? 'Plugin loaded successfully' : 'Plugin not found');

    if (!hasPathfinder) {
      finishTests();
      return;
    }

    // Test 2: Get current position
    // Mineflayer updates its Vec3 in place as the bot moves.
    const { x, y, z } = bot.entity.position;
    if (![x, y, z].every(Number.isFinite)) throw new Error('Invalid starting position');
    const startPos = { x, y, z };
    results.startPosition = {
      x: Math.round(startPos.x * 10) / 10,
      y: Math.round(startPos.y * 10) / 10,
      z: Math.round(startPos.z * 10) / 10
    };
    addTest('Position Query', true, `Starting at (${results.startPosition.x}, ${results.startPosition.y}, ${results.startPosition.z})`);

    // Test 3: Configure movements
    const mcData = require('minecraft-data')(bot.version);
    const defaultMove = new Movements(bot, mcData);
    defaultMove.canDig = false; // Don't break blocks during test
    defaultMove.allowParkour = false; // Simple movement only
    bot.pathfinder.setMovements(defaultMove);
    addTest('Movement Configuration', true, 'Movements configured (no digging, no parkour)');

    // Test 4: Calculate target position
    const targetX = coordinate(process.env.MC_TARGET_X, startPos.x + 10);
    const targetY = coordinate(process.env.MC_TARGET_Y, startPos.y);
    const targetZ = coordinate(process.env.MC_TARGET_Z, startPos.z + 10);

    results.targetPosition = {
      x: Math.round(targetX * 10) / 10,
      y: Math.round(targetY * 10) / 10,
      z: Math.round(targetZ * 10) / 10
    };

    const distance = Math.sqrt(
      Math.pow(targetX - startPos.x, 2) +
      Math.pow(targetY - startPos.y, 2) +
      Math.pow(targetZ - startPos.z, 2)
    );
    results.targetDistance = Math.round(distance * 10) / 10;
    if (!Number.isFinite(config.maxDistance) || config.maxDistance <= 0 || distance > config.maxDistance) {
      throw new Error('Target requires a valid MC_MAX_DISTANCE covering the route');
    }

    addTest('Target Calculation', true, `Target: (${results.targetPosition.x}, ${results.targetPosition.y}, ${results.targetPosition.z}), Distance: ${results.targetDistance} blocks`);

    // Test 5: Pathfinding
    const goal = new goals.GoalBlock(
      Math.floor(targetX),
      Math.floor(targetY),
      Math.floor(targetZ)
    );

    const pathStartTime = Date.now();
    let failure;
    try {
      await require('./lib/navigation').navigate(bot, goal, 30000, update => {
        results.pathUpdate = { status: update.status, pathLength: update.path?.length ?? 0 };
      });
    } catch (error) { failure = error; }
    const pathDuration = Date.now() - pathStartTime;
    results.pathfindingDuration = `${pathDuration}ms`;

    if (!failure) {
      const finalPos = bot.entity.position;
      results.finalPosition = {
        x: Math.round(finalPos.x * 10) / 10,
        y: Math.round(finalPos.y * 10) / 10,
        z: Math.round(finalPos.z * 10) / 10
      };

      const finalDistance = Math.sqrt(
        Math.pow(targetX - finalPos.x, 2) +
        Math.pow(targetY - finalPos.y, 2) +
        Math.pow(targetZ - finalPos.z, 2)
      );
      results.finalDistance = Math.round(finalDistance * 10) / 10;

      const success = finalDistance < 2.0; // Within 2 blocks is acceptable
      addTest(
        'Navigation to Target',
        success,
        success 
          ? `Reached target in ${pathDuration}ms (final distance: ${results.finalDistance} blocks)` 
          : `Navigation incomplete (final distance: ${results.finalDistance} blocks, expected <2.0)`
      );

      // Test 6: Movement distance
      const totalMoved = Math.sqrt(
        Math.pow(finalPos.x - startPos.x, 2) +
        Math.pow(finalPos.y - startPos.y, 2) +
        Math.pow(finalPos.z - startPos.z, 2)
      );
      results.totalMoved = Math.round(totalMoved * 10) / 10;
      addTest('Movement Distance', totalMoved > 0, `Bot moved ${results.totalMoved} blocks`);

    } else {
      addTest('Navigation to Target', false, failure.message);
    }

  } catch (testError) {
    addTest('Test Execution', false, `Test error: ${testError.message}`);
  }

  finishTests();
});

function finishTests() {
  clearTimeout(timeoutId);

  // Stop pathfinding
  if (bot.pathfinder) {
    try { bot.pathfinder.setGoal(null); }
    catch { addTest('Stop Navigation', false, 'Could not release navigation goal'); }
  }

  // Calculate results
  const passed = results.tests.filter(t => t.passed).length;
  const total = results.tests.length;
  
  results.summary = {
    passed,
    failed: total - passed,
    total,
    successRate: `${Math.round((passed / total) * 100)}%`
  };

  outputResults(passed === total ? 0 : 1, true);
}

bot.on('end', () => {
  if (!results.summary) {
    addTest('Unexpected Disconnect', false, 'Connection ended before tests completed');
    results.error = 'Unexpected disconnect';
    outputResults(2);
  }
});
