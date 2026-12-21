#!/usr/bin/env node

/**
 * Check Create block and item metadata, search the nearby world and
 * corroborate the mod ID with the server's list. Interacting with a
 * contraption still needs a compatible modded client.
 * 
 * Environment Variables:
 *   MC_CREATE_BLOCK: Create block to search for (default: "cogwheel")
 *   MC_SEARCH_RADIUS: Search radius in blocks (default: 64)
 * 
 * Exit Codes:
 *   0 = Registry and command checks passed
 *   1 = Test failed
 *   2 = Connection/timeout error
 * 
 * Output: JSON results to stdout
 */

const mineflayer = require('mineflayer');
const { parseModListMessage } = require('./lib/mod-list');
const config = {
  host: process.env.MC_SERVER_HOST || 'localhost',
  port: parseInt(process.env.MC_SERVER_PORT || '25565'),
  username: process.env.MC_BOT_USERNAME || 'CreateTester',
  version: process.env.MC_VERSION || '1.20.1',
  timeout: 90000, // 90 seconds
  createBlock: process.env.MC_CREATE_BLOCK || 'cogwheel',
  searchRadius: Number(process.env.MC_SEARCH_RADIUS ?? '64')
};

const results = {
  timestamp: new Date().toISOString(),
  botName: config.username,
  server: `${config.host}:${config.port}`,
  createBlock: config.createBlock,
  tests: []
};

function addTest(name, passed, message) {
  results.tests.push({ name, passed, message });
}

const bot = mineflayer.createBot(config);
const outputResults = require('./lib/report').createReporter(process, bot, results);

const timeoutId = setTimeout(() => {
  addTest('Create Test Timeout', false, `No completion after ${config.timeout}ms`);
  results.error = 'Test timeout';
  outputResults(2, true);
}, config.timeout);

let chatMessages = [];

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

bot.on('messagestr', (message, position) => {
  if (position === 'system' && chatMessages.length < 500) chatMessages.push(message);
});

bot.once('spawn', async () => {
  addTest('Bot Spawned', true, 'Successfully connected to server');

  // Wait for world to load
  await new Promise(resolve => setTimeout(resolve, 3000));

  try {
    if (!Number.isSafeInteger(config.searchRadius) || config.searchRadius <= 0) throw new Error('Invalid MC_SEARCH_RADIUS');

    // Test 1: Check for Create mod blocks in registry
    const createBlockPatterns = [
      'cogwheel',
      'large_cogwheel',
      'shaft',
      'gearbox',
      'mechanical_bearing',
      'mechanical_piston',
      'drill',
      'mechanical_saw',
      'deployer',
      'water_wheel',
      'windmill_bearing',
      'belt_connector'
    ];

    const foundCreateBlocks = createBlockPatterns.filter(pattern => {
      // Try with "create:" prefix (modded namespace)
      const modBlock = bot.registry.blocksByName[`create:${pattern}`];
      const vanillaBlock = bot.registry.blocksByName[pattern];
      return modBlock !== undefined || vanillaBlock !== undefined;
    });

    results.createBlockRegistry = {
      searchedPatterns: createBlockPatterns.length,
      foundBlocks: foundCreateBlocks.length,
      blocks: foundCreateBlocks
    };

    addTest(
      'Create Block Registry',
      foundCreateBlocks.length > 0,
      foundCreateBlocks.length > 0
        ? `Found ${foundCreateBlocks.length} Create mod blocks in registry`
        : 'No Create mod blocks found in registry (mod may not be loaded)'
    );

    // Test 2: Check for Create mod items in registry
    const createItemPatterns = [
      'wrench',
      'goggles',
      'super_glue',
      'schematic',
      'empty_schematic',
      'andesite_alloy',
      'brass_ingot',
      'crushed_iron',
      'electron_tube'
    ];

    const foundCreateItems = createItemPatterns.filter(pattern => {
      const modItem = bot.registry.itemsByName[`create:${pattern}`];
      const vanillaItem = bot.registry.itemsByName[pattern];
      return modItem !== undefined || vanillaItem !== undefined;
    });

    results.createItemRegistry = {
      searchedPatterns: createItemPatterns.length,
      foundItems: foundCreateItems.length,
      items: foundCreateItems
    };

    addTest(
      'Create Item Registry',
      foundCreateItems.length > 0,
      foundCreateItems.length > 0
        ? `Found ${foundCreateItems.length} Create mod items in registry`
        : 'No Create mod items found in registry'
    );

    // Test 3: Search for Create blocks in world
    const targetBlockName = `create:${config.createBlock}`;
    const targetBlock = bot.registry.blocksByName[targetBlockName] || bot.registry.blocksByName[config.createBlock];

    if (targetBlock) {
      const nearbyBlocks = bot.findBlocks({
        matching: targetBlock.id,
        maxDistance: config.searchRadius,
        count: 100
      });

      results.worldBlocks = {
        searchedBlock: config.createBlock,
        searchRadius: config.searchRadius,
        foundCount: nearbyBlocks.length,
        positions: nearbyBlocks.slice(0, 5).map(pos => ({
          x: pos.x,
          y: pos.y,
          z: pos.z
        }))
      };

      // This search is optional. A valid registry entry can exist without
      // any nearby builds using that block.
      results.worldBlocks.observed = nearbyBlocks.length > 0;

    } else {
      addTest(
        'Create Blocks in World',
        false,
        `Block "${config.createBlock}" not found in registry (cannot search world)`
      );
    }

    // Test 4: Check inventory for Create items
    const inventory = bot.inventory;
    const createItemsInInventory = inventory.items().filter(item => 
      item.name.startsWith('create:') || 
      createItemPatterns.includes(item.name)
    );

    results.inventoryCreateItems = {
      count: createItemsInInventory.length,
      items: createItemsInInventory.map(item => ({
        name: item.name,
        count: item.count,
        slot: item.slot
      }))
    };

    addTest(
      'Create Items in Inventory',
      true, // Informational, not a failure
      createItemsInInventory.length > 0
        ? `Found ${createItemsInInventory.length} Create item(s) in inventory`
        : 'No Create items in inventory (bot spawned without items)'
    );

    // Test 5: Execute /mods command to verify Create mod loaded
    chatMessages = [];
    bot.chat('/mods');
    await new Promise(resolve => setTimeout(resolve, 2000));

    const createModDetected = chatMessages.some(message =>
      parseModListMessage(message).mods.some(mod => mod.name === 'create')
    );

    results.modCommand = {
      executed: true,
      createDetected: createModDetected,
      chatMessages: chatMessages.slice(-5)
    };

    addTest(
      'Create Mod via /mods',
      createModDetected,
      createModDetected
        ? 'Create mod detected via /mods command'
        : 'Create mod not detected in /mods output (may not support command)'
    );

    // Test 6: Test wrench item existence
    const wrenchItem = bot.registry.itemsByName['create:wrench'] || bot.registry.itemsByName['wrench'];
    
    if (wrenchItem) {
      results.wrenchItem = {
        name: wrenchItem.name,
        id: wrenchItem.id,
        displayName: wrenchItem.displayName,
        stackSize: wrenchItem.stackSize
      };

      addTest(
        'Wrench Tool',
        true,
        `Wrench tool found in registry (ID: ${wrenchItem.id}, Display: ${wrenchItem.displayName})`
      );
    } else {
      addTest(
        'Wrench Tool',
        false,
        'Wrench tool not found in registry (critical Create item missing)'
      );
    }

    // Test 7: Mechanical components validation
    const mechanicalComponents = [
      'cogwheel',
      'large_cogwheel',
      'shaft',
      'gearbox'
    ];

    const foundMechanicalComponents = mechanicalComponents.filter(comp => {
      const block = bot.registry.blocksByName[`create:${comp}`] || bot.registry.blocksByName[comp];
      return block !== undefined;
    });

    results.mechanicalComponents = {
      total: mechanicalComponents.length,
      found: foundMechanicalComponents.length,
      components: foundMechanicalComponents
    };

    addTest(
      'Mechanical Components',
      foundMechanicalComponents.length >= 3, // At least 3 of 4 core components
      `Found ${foundMechanicalComponents.length}/${mechanicalComponents.length} core mechanical components`
    );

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
    successRate: `${Math.round((passed / total) * 100)}%`,
    createVerdict: passed === total ? 'Create registry and command checks passed' : 'Create checks incomplete'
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
