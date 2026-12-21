#!/usr/bin/env node

/**
 * Check the server's JEI command response and the installed Minecraft data.
 * This client can verify recipe metadata and inventory access. A graphical
 * JEI client is required to check the in-game interface.
 *
 * The configured server must allow the /jei command.
 * 
 * Environment Variables:
 *   MC_TEST_ITEM: Item to search in JEI (default: "diamond")
 *   MC_RECIPE_COUNT: Expected minimum recipe count (default: 100)
 * 
 * Exit Codes:
 *   0 = Command and recipe checks passed
 *   1 = Test failed
 *   2 = Connection/timeout error
 * 
 * Output: JSON results to stdout
 */

const mineflayer = require('mineflayer');
const { countRecipes, recipesForItem, ingredientCount } = require('./lib/recipes');
const { kickReasonText } = require('./lib/kick-reasons');

const config = {
  host: process.env.MC_SERVER_HOST || 'localhost',
  port: parseInt(process.env.MC_SERVER_PORT || '25565'),
  username: process.env.MC_BOT_USERNAME || 'JEI_Tester',
  version: process.env.MC_VERSION || '1.20.1',
  timeout: 60000, // 60 seconds
  testItem: process.env.MC_TEST_ITEM || 'diamond',
  expectedRecipeCount: Number(process.env.MC_RECIPE_COUNT ?? '100')
};

const results = {
  timestamp: new Date().toISOString(),
  botName: config.username,
  server: `${config.host}:${config.port}`,
  testItem: config.testItem,
  tests: []
};

function addTest(name, passed, message) {
  results.tests.push({ name, passed, message });
}

const bot = mineflayer.createBot(config);
const outputResults = require('./lib/report').createReporter(process, bot, results);

const timeoutId = setTimeout(() => {
  addTest('JEI Test Timeout', false, `No completion after ${config.timeout}ms`);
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
  const reasonStr = kickReasonText(reason);
  addTest('Kicked from Server', false, reasonStr);
  results.error = `Kicked: ${reasonStr}`;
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
    if (!Number.isSafeInteger(config.expectedRecipeCount) || config.expectedRecipeCount < 1) {
      throw new Error('Invalid MC_RECIPE_COUNT');
    }
    // Test the version's local recipe data independently of the command.
    const mcData = require('minecraft-data')(bot.version);
    // minecraft-data keys recipes by result item id ({ [itemId]: Recipe[] }), not as a flat array.
    const totalRecipes = countRecipes(mcData.recipes);

    results.recipeRegistry = {
      source: 'minecraft-data', totalRecipes,
      hasData: totalRecipes > 0
    };

    addTest(
      'Recipe Registry',
      results.recipeRegistry.totalRecipes >= config.expectedRecipeCount,
      `Found ${results.recipeRegistry.totalRecipes} recipes (expected >= ${config.expectedRecipeCount})`
    );

    // Test 2: Execute /jei command
    chatMessages = []; // Clear previous messages
    bot.chat('/jei');
    addTest('JEI Command Sent', true, 'Sent /jei command to server');

    // Wait for response
    await new Promise(resolve => setTimeout(resolve, 2000));

    // Some servers echo the command on its own line after a rejection.
    // Require the product name outside a slash command and reject refusals.
    const jeiResponse = chatMessages.filter(text =>
      /(?:^|[^\w/])(?:jei|just enough items)\b/i.test(text) &&
      !/\b(?:unknown|unrecognized|incomplete|denied|forbidden|disabled|permissions?|not allowed|not installed|not found|not available|not permitted)\b/i.test(text)
    );

    const jeiCommandExists = jeiResponse.length > 0;
    addTest(
      'JEI Command Response',
      jeiCommandExists,
      jeiCommandExists 
        ? `JEI responded with ${jeiResponse.length} message(s)` 
        : 'No JEI response detected (command may not exist or JEI not loaded)'
    );

    if (jeiCommandExists) {
      results.jeiResponse = jeiResponse;
    }

    // Test 3: Item lookup via registry
    const itemType = mcData.itemsByName[config.testItem];
    
    if (itemType) {
      results.testItemLookup = {
        name: itemType.name,
        id: itemType.id,
        displayName: itemType.displayName,
        stackSize: itemType.stackSize
      };

      addTest(
        'Item Lookup',
        true,
        `Found ${config.testItem} in registry (ID: ${itemType.id}, Display: ${itemType.displayName})`
      );

      // Test 4: Find recipes for test item
      const itemRecipes = recipesForItem(mcData.recipes, itemType.id);

      results.testItemRecipes = {
        count: itemRecipes.length,
        types: itemRecipes.map(r => r.result?.count || 1)
      };

      addTest(
        'Recipe Search',
        itemRecipes.length > 0,
        itemRecipes.length > 0
          ? `Found ${itemRecipes.length} recipe(s) for ${config.testItem}`
          : `No recipes found for ${config.testItem}`
      );

      // Test 5: Validate recipe ingredients
      if (itemRecipes.length > 0) {
        const sampleRecipe = itemRecipes[0];
        const sampleIngredientCount = ingredientCount(sampleRecipe);
        const hasIngredients = sampleIngredientCount > 0;

        results.sampleRecipe = {
          resultCount: sampleRecipe.result?.count || 1,
          hasIngredients,
          ingredientCount: sampleIngredientCount
        };

        addTest(
          'Recipe Ingredients',
          hasIngredients,
          hasIngredients
            ? `Recipe has ${results.sampleRecipe.ingredientCount} ingredient(s)`
            : 'Recipe missing ingredient data'
        );
      }

    } else {
      addTest(
        'Item Lookup',
        false,
        `Item "${config.testItem}" not found in registry`
      );
    }

    // Preserve the response totals without counting the same assertion twice.
    results.jeiChatActivity = { messageCount: jeiResponse.length, detected: jeiCommandExists };

    // Test 6: Inventory access
    const inventory = bot.inventory;
    const hasInventory = inventory !== null && inventory !== undefined;
    
    if (hasInventory) {
      results.inventoryAccess = {
        slotCount: inventory.slots.length,
        itemCount: inventory.items().length,
        emptySlots: inventory.emptySlotCount()
      };

      addTest(
        'Inventory Access',
        true,
        `Inventory accessible with ${inventory.slots.length} slots`
      );
    } else {
      addTest(
        'Inventory Access',
        false,
        'Cannot access inventory'
      );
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
    successRate: `${Math.round((passed / total) * 100)}%`,
    jeiVerdict: passed === total ? 'Command and recipe checks passed' : 'JEI checks incomplete'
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
