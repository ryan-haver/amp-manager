'use strict';

// A spawn can precede the first server position. Only accept events from
// the same world and run the check once, in either packet order.
function onPositionedSpawn(bot, ready) {
  let spawned = false, positioned = false;
  const reset = () => { spawned = positioned = false; };
  const spawn = () => { spawned = true; check(); };
  const move = () => { positioned = true; check(); };
  function check() {
    if (!spawned || !positioned) return;
    bot.off('respawn', reset);
    bot.off('spawn', spawn);
    bot.off('forcedMove', move);
    ready();
  }
  bot.on('respawn', reset);
  bot.on('spawn', spawn);
  bot.on('forcedMove', move);
}

module.exports = { onPositionedSpawn };
