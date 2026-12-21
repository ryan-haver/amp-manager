// A kicked or merely reachable connection is never a successful game acceptance check.
const { acceptanceOptions, supportsBotVersion } = require('./lib/acceptance-options');
const args = process.argv.slice(2);
const checkOnly = args.length === 1 && args[0] === '--check-version';
if (args.length && !checkOnly) throw new Error('Expected no arguments or --check-version.');
if (checkOnly && !process.env.MC_VERSION) throw new Error('Set MC_VERSION to check an explicit game version.');
const selected = checkOnly ? undefined : acceptanceOptions(process.env);
const mineflayer = require('mineflayer');
if (process.env.MC_VERSION && !supportsBotVersion(process.env.MC_VERSION, mineflayer, require('minecraft-data'))) {
  console.log(JSON.stringify({ success: false, message: 'The installed bot does not support the selected MC_VERSION.' }));
  process.exitCode = 2;
} else if (checkOnly) {
  console.log(JSON.stringify({ success: true, message: 'The installed bot recognizes the selected Java release.' }));
} else {
  connect(selected);
}

function connect({ options, loader }) {
  const { auth } = options;
  let done = false;
  const bot = mineflayer.createBot(options);
  if (loader === 'forge-legacy') require('minecraft-protocol-forge/src/client/autoVersionForge')(bot._client);
  const finish = (success, message) => {
    if (done) return; done = true; clearTimeout(timer);
    console.log(JSON.stringify({ success, message, version: bot.version, loader, auth }));
    bot.quit(); setTimeout(() => process.exit(success ? 0 : 1), 250).unref(); process.exitCode = success ? 0 : 1;
  };
  const timer = setTimeout(() => finish(false, 'Timed out waiting for player spawn and position'), 120000);
  require('./lib/spawn').onPositionedSpawn(bot, () => {
    const pos = bot.entity?.position;
    if (!pos || ![pos.x, pos.y, pos.z].every(Number.isFinite)) {
      finish(false, 'The server did not supply a valid player position');
      return;
    }
    finish(true, 'Player spawn and server position observed');
  });
  bot.once('death', () => finish(false, 'Player died before acceptance'));
  bot.once('kicked', () => finish(false, 'Server rejected the bot; reachability is not acceptance'));
  bot.once('error', () => finish(false, 'Client connection or protocol error before acceptance'));
  bot.once('end', () => finish(false, 'Connection ended before acceptance'));
}
