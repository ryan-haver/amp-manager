#!/usr/bin/env node

/**
 * Mineflayer Bot: Inventory & Item Interaction Test
 * 
 * Purpose: Tests inventory management and item collection
 * Tests:
 *   - Bot can access inventory
 *   - collectBlock plugin works
 *   - Items can be picked up
 *   - Inventory slot management
 * 
 * Requires:
 *   - mineflayer-collectblock plugin
 *   - Flat world with collectible blocks nearby
 * 
 * Environment Variables:
 *   MC_TEST_BLOCK: Block type to collect (default: "dirt")
 *   MC_COLLECT_COUNT selects how many matching blocks to collect (default 1).
 * 
 * Exit Codes:
 *   0 = Success (inventory operations validated)
 *   1 = Test failed
 *   2 = Connection/timeout error
 * 
 * Output: JSON results to stdout
 */

const mineflayer = require('mineflayer');
const { pathfinder, Movements } = require('mineflayer-pathfinder');
const collectBlock = require('mineflayer-collectblock').plugin;

const config = {
  host: process.env.MC_SERVER_HOST || 'localhost',
  port: parseInt(process.env.MC_SERVER_PORT || '25565'),
  username: process.env.MC_BOT_USERNAME || 'InventoryBot',
  version: process.env.MC_VERSION || '1.20.1',
  timeout: 60000, // 60 seconds for collection
  testBlock: process.env.MC_TEST_BLOCK || 'dirt',
  collectCount: Number(process.env.MC_COLLECT_COUNT ?? '1')
};

const results = {
  timestamp: new Date().toISOString(),
  botName: config.username,
  server: `${config.host}:${config.port}`,
  testBlock: config.testBlock,
  tests: []
};

function addTest(name, passed, message) {
  results.tests.push({ name, passed, message });
}

const bot = mineflayer.createBot(config);
const outputResults = require('./lib/report').createReporter(process, bot, results);

// Load plugins
bot.loadPlugin(pathfinder);
bot.loadPlugin(collectBlock);

const timeoutId = setTimeout(() => {
  addTest('Inventory Test Timeout', false, `No completion after ${config.timeout}ms`);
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

bot.once('spawn', async () => {
  addTest('Bot Spawned', true, 'Successfully connected to server');

  // Wait for world to load
  await new Promise(resolve => setTimeout(resolve, 2000));

  try {
    // Test 1: Inventory access
    const inventory = bot.inventory;
    const hasInventory = inventory !== null && inventory !== undefined;
    addTest('Inventory Access', hasInventory, hasInventory ? `${inventory.slots.length} slots available` : 'Inventory not accessible');

    if (!hasInventory) {
      finishTests();
      return;
    }

    // Test 2: Count initial inventory
    const initialItems = inventory.items();
    // Inventory stacks can grow in place, so capture the requested quantity
    // before giving control to the collection plugin.
    const quantity = items => items.reduce((total, item) => total + (item.name === config.testBlock ? item.count : 0), 0);
    const before = quantity(initialItems);
    results.initialInventory = {
      itemCount: initialItems.length,
      emptySlots: inventory.emptySlotCount()
    };
    addTest('Inventory Query', true, `${initialItems.length} items, ${inventory.emptySlotCount()} empty slots`);

    // Test 3: collectBlock plugin loaded
    const hasCollectBlock = typeof bot.collectBlock?.collect === 'function';
    addTest('collectBlock Plugin', hasCollectBlock, hasCollectBlock ? 'Plugin loaded successfully' : 'Plugin not found');

    if (!hasCollectBlock) {
      finishTests();
      return;
    }

    // Test 4: Find target blocks
    if (!Number.isSafeInteger(config.collectCount) || config.collectCount < 1) throw new Error('Invalid MC_COLLECT_COUNT');
    const blockType = bot.registry.blocksByName[config.testBlock];
    if (!blockType) {
      addTest('Block Type', false, `Block type "${config.testBlock}" not found in registry`);
      finishTests();
      return;
    }

    const blocks = bot.findBlocks({
      matching: blockType.id,
      maxDistance: 32,
      count: config.collectCount
    });

    const enough = blocks.length >= config.collectCount;
    addTest('Find Blocks', enough, `Found ${blocks.length} of ${config.collectCount} requested ${config.testBlock} blocks within 32 blocks`);

    if (!enough) {
      finishTests();
      return;
    }

    // Test 5: Collect blocks
    const mcData = require('minecraft-data')(bot.version);
    const defaultMove = new Movements(bot, mcData);
    bot.pathfinder.setMovements(defaultMove);

    const targets = blocks.slice(0, config.collectCount).map(position => bot.blockAt(position));
    if (targets.some(block => block?.type !== blockType.id)) throw new Error('Target block changed before collection');

    try {
      await bot.collectBlock.collect(targets);
      const finalItems = inventory.items();
      const itemsCollected = quantity(finalItems) - before;
      
      results.finalInventory = {
        itemCount: finalItems.length,
        emptySlots: inventory.emptySlotCount(),
        itemsCollected
      };

      addTest(
        'Block Collection',
        itemsCollected >= config.collectCount,
        `Gained ${itemsCollected} ${config.testBlock} item(s), expected at least ${config.collectCount}`
      );

      // Test 6: Verify specific item
      const collectedItem = finalItems.find(item => item.name === config.testBlock);
      if (collectedItem) {
        addTest(
          'Item Verification',
          true,
          `${config.testBlock} found in inventory (${collectedItem.count} items, slot ${collectedItem.slot})`
        );
        results.collectedItem = {
          name: collectedItem.name,
          count: collectedItem.count,
          slot: collectedItem.slot
        };
      } else {
        addTest('Item Verification', false, `${config.testBlock} not found in inventory after collection`);
      }

    } catch (collectError) {
      addTest('Block Collection', false, `Collection failed: ${collectError.message}`);
    }

  } catch (testError) {
    addTest('Test Execution', false, `Test error: ${testError.message}`);
  }

  finishTests();
});

function finishTests() {
  clearTimeout(timeoutId);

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
