#!/usr/bin/env node

/**
 * Mineflayer Bot: Adventure Guide
 * 
 * Purpose: Interactive tour guide bot that leads players on adventures
 * Features:
 *   - Responds to chat commands (!tour, !follow, !stop)
 *   - Navigates to points of interest using pathfinder
 *   - Explains mod features at each location
 *   - Can lead multiple players on group tours
 *   - Built-in welcome, mods and adventure routes
 * 
 * Usage:
 *   node adventure-guide-bot.js <host> <port> [tour-name]
 * 
 * Chat Commands:
 *   !tour list - Show available tours
 *   !tour start <name> - Start a guided tour
 *   !follow - Bot will follow you
 *   !stop - Stop current activity
 *   !help - Show help message
 */

const mineflayer = require('mineflayer');
const pathfinder = require('mineflayer-pathfinder').pathfinder;
const { GoalNear, GoalFollow } = require('mineflayer-pathfinder').goals;
const { navigate } = require('./lib/navigation');

// Configuration
const config = {
  host: process.argv[2] || process.env.MC_SERVER_HOST || 'localhost',
  port: parseInt(process.argv[3] || process.env.MC_SERVER_PORT || '25565'),
  username: process.env.MC_BOT_USERNAME || 'GuideBot',
  version: process.env.MC_VERSION || '1.20.1',
  auth: 'offline',
  viewDistance: 'far'
};

const tourName = process.argv[4] || 'welcome';

// Tour state management
const tourState = {
  activeTours: new Map(), // username -> tour progress
  followMode: new Map(), // username -> tracked player entity
  currentStop: null,
  isBusy: false
};

// Example tour configurations
const tours = {
  'welcome': {
    name: 'Welcome Tour',
    description: 'Introduction to the server and basic features',
    stops: [
      {
        name: 'Spawn Point',
        x: 0, y: 64, z: 0,
        radius: 5,
        message: [
          '§6Welcome to our server!§r',
          'This is the spawn point where all new players start.',
          'Let me show you around! Follow me for the tour.'
        ],
        waitTime: 5000
      },
      {
        name: 'Crafting Area',
        x: 50, y: 64, z: 0,
        radius: 3,
        message: [
          '§6Crafting Area§r',
          'Here you\'ll find crafting tables and furnaces.',
          'This is a great place to get started with basic items.'
        ],
        waitTime: 5000
      },
      {
        name: 'Shops',
        x: 100, y: 64, z: 0,
        radius: 5,
        message: [
          '§6Shopping District§r',
          'Players can trade items here.',
          'Check out the chest shops for rare items!'
        ],
        waitTime: 5000
      }
    ]
  },
  
  'mods': {
    name: 'Mod Features Tour',
    description: 'Learn about installed mods and their features',
    stops: [
      {
        name: 'JEI Introduction',
        x: 0, y: 64, z: 0,
        radius: 3,
        message: [
          '§6Just Enough Items (JEI)§r',
          'Press \'E\' to open your inventory.',
          'JEI shows all items and recipes on the right side.',
          'Search for any item to see how to craft it!'
        ],
        waitTime: 8000
      },
      {
        name: 'Create Mod Demo',
        x: 150, y: 64, z: 50,
        radius: 5,
        message: [
          '§6Create Mod Showcase§r',
          'This area demonstrates Create mod mechanics.',
          'You can see cogwheels, conveyor belts, and water wheels.',
          'Create adds amazing automation possibilities!'
        ],
        waitTime: 10000
      },
      {
        name: 'Mod Resources',
        x: 200, y: 64, z: 0,
        radius: 5,
        message: [
          '§6Modded Resources Area§r',
          'Here you\'ll find ores and materials from various mods.',
          'Use JEI to learn what each resource is used for.',
          'Happy mining!'
        ],
        waitTime: 5000
      }
    ]
  },
  
  'adventure': {
    name: 'Adventure Tour',
    description: 'Explore interesting locations around the world',
    stops: [
      {
        name: 'The Great Oak',
        x: -100, y: 75, z: 100,
        radius: 10,
        message: [
          '§6The Great Oak§r',
          'This massive tree is a server landmark.',
          'Many adventures begin here!',
          'Look around for hidden chests.'
        ],
        waitTime: 7000
      },
      {
        name: 'Mountain Peak',
        x: 300, y: 120, z: -200,
        radius: 8,
        message: [
          '§6Mountain Peak§r',
          'You made it to the highest point!',
          'Great view from up here, isn\'t it?',
          'Watch out for monsters at night!'
        ],
        waitTime: 8000
      },
      {
        name: 'Village',
        x: -150, y: 64, z: -150,
        radius: 15,
        message: [
          '§6Friendly Village§r',
          'Trade with villagers for useful items.',
          'This village is protected - no griefing!',
          'Feel free to use the facilities.'
        ],
        waitTime: 6000
      }
    ]
  }
};

// Create bot
console.log(`🤖 Starting Adventure Guide Bot: ${config.username}`);
console.log(`📍 Connecting to ${config.host}:${config.port}`);
console.log(`🗺️  Default tour: ${tourName}`);

const bot = mineflayer.createBot(config);

// Load pathfinder plugin
bot.loadPlugin(pathfinder);

// Event handlers
bot.on('error', (err) => {
  console.error('❌ Bot error:', err.message);
});

bot.on('kicked', (reason) => {
  console.log('👢 Kicked:', reason);
  process.exit(1);
});

bot.on('spawn', () => {
  console.log('✅ Guide bot spawned successfully!');
  console.log(`📍 Position: ${bot.entity.position}`);
  console.log('💬 Ready to guide players! Available commands:');
  console.log('   !tour list');
  console.log('   !tour start <name>');
  console.log('   !follow');
  console.log('   !stop');
  
  // Announce presence
  setTimeout(() => {
    bot.chat('[GuideBot] Hello! I\'m your adventure guide.');
    bot.chat('Type !tour list to see available tours!');
  }, 2000);
});

bot.on('chat', async (username, message) => {
  // Ignore own messages
  if (username === bot.username) return;
  
  const player = bot.players[username]?.entity;
  
  // Command: !help
  if (message === '!help') {
    bot.chat(`§6[Guide Commands]§r`);
    bot.chat('!tour list - Show available tours');
    bot.chat('!tour start <name> - Start a guided tour');
    bot.chat('!follow - I will follow you');
    bot.chat('!stop - Stop current activity');
    return;
  }
  
  // Command: !tour list
  if (message === '!tour list') {
    bot.chat('§6[Available Tours]§r');
    Object.entries(tours).forEach(([key, tour]) => {
      bot.chat(`§e${key}§r: ${tour.description}`);
    });
    bot.chat('Use §e!tour start <name>§r to begin!');
    return;
  }
  
  if (message === '!tour start' || message.startsWith('!tour start ')) {
    const requested = message.slice('!tour start'.length).trim() || tourName;
    if (!Object.hasOwn(tours, requested)) {
      bot.chat(`Tour "${requested}" was not found. Use !tour list to see the available tours.`);
      return;
    }
    if (tourState.isBusy) {
      bot.chat('I am already guiding another player. You can walk along with us.');
      return;
    }
    const tour = tours[requested];
    const active = { tour: requested, stopIndex: 0 };
    tourState.activeTours.set(username, active);
    tourState.isBusy = true;
    bot.chat(`Starting ${tour.name}. Follow me, ${username}!`);
    await runTour(username, tour, active);
    return;
  }

  if (message === '!follow') {
    if (!player) {
      bot.chat('I cannot see you yet. Come closer.');
      return;
    }
    if (tourState.isBusy) {
      bot.chat('I am already guiding a player.');
      return;
    }
    if (follow(username, player)) bot.chat(`Following ${username}. Type !stop when done.`);
    return;
  }

  if (message === '!stop') {
    if (stopActivity(username)) bot.chat(`Stopped guiding ${username}.`);
    return;
  }

  if (/\b(hi|hello|hey)\b.*guide/i.test(message)) {
    bot.chat(`Hello ${username}! Ready for an adventure?`);
    bot.chat('Type !tour list to see what I can show you.');
  }
});

function follow(username, player) {
  try {
    bot.pathfinder.setGoal(new GoalFollow(player, 2), true);
    tourState.followMode.set(username, player);
    tourState.isBusy = true;
    return true;
  } catch {
    tourState.followMode.delete(username);
    tourState.isBusy = false;
    bot.chat('I could not start following you.');
    return false;
  }
}

function clearGoal() {
  try { bot.pathfinder.setGoal(null); }
  catch { console.error('Could not clear the guide navigation goal'); }
}

function stopActivity(username) {
  const active = tourState.activeTours.get(username);
  if (!active && !tourState.followMode.has(username)) return false;
  tourState.activeTours.delete(username);
  tourState.followMode.delete(username);
  tourState.currentStop = null;
  tourState.isBusy = false;
  active?.resume?.();
  clearGoal();
  return true;
}

function pause(active, ms) {
  return new Promise(resolve => {
    const timer = setTimeout(finish, ms);
    function finish() {
      clearTimeout(timer);
      delete active.resume;
      resolve();
    }
    active.resume = finish;
  });
}

async function runTour(username, tour, active) {
  // A player can stop and start a new tour before an old wait settles.
  const current = () => tourState.activeTours.get(username) === active;
  let reached = 0;
  for (const [index, stop] of tour.stops.entries()) {
    active.stopIndex = index;
    tourState.currentStop = stop;
    bot.chat(`[Stop ${index + 1}/${tour.stops.length}] ${stop.name}`);
    try {
      await navigate(bot, new GoalNear(stop.x, stop.y, stop.z, stop.radius), 60000);
    } catch (error) {
      if (!current()) return;
      clearGoal();
      console.error(`Failed to reach ${stop.name}`, error.message);
      bot.chat(`I could not reach ${stop.name}. Skipping this stop.`);
      await pause(active, 2000);
      if (!current()) return;
      continue;
    }
    reached++;
    for (const line of stop.message) {
      if (!current()) return;
      bot.chat(line);
      await pause(active, 1500);
    }
    if (!current()) return;
    await pause(active, stop.waitTime);
    if (!current()) return;
  }

  bot.chat(`Tour ended. We reached ${reached} of ${tour.stops.length} stops. Thanks for joining ${tour.name}, ${username}!`);
  stopActivity(username);
}

// The plugin updates a dynamic goal as the player moves. Rebind only when
// the server replaces the player entity, such as after a respawn.
bot.on('physicsTick', () => {
  tourState.followMode.forEach((previous, username) => {
    const player = bot.players[username]?.entity;
    if (!player) stopActivity(username);
    else if (player !== previous) follow(username, player);
  });
});

bot.on('playerLeft', player => stopActivity(player.username));
function stopAll() {
  for (const username of [...tourState.activeTours.keys(), ...tourState.followMode.keys()]) stopActivity(username);
}
bot.on('end', stopAll);

// Graceful shutdown
process.on('SIGINT', () => {
  stopAll();
  console.log('\n👋 Shutting down guide bot...');
  bot.chat('§6[GuideBot]§r Going offline. See you later!');
  setTimeout(() => {
    bot.quit();
    process.exit(0);
  }, 1000);
});

// Export for PowerShell integration
module.exports = { bot, tours, tourState };
