'use strict';

// Mineflayer emits path events on the bot. Subscribe before assigning the
// goal, and release both the timer and every listener on all exit paths.
function navigate(bot, goal, timeout, onPath) {
  return new Promise((resolve, reject) => {
    const finish = error => {
      clearTimeout(timer);
      for (const [event, listener] of Object.entries(listeners)) bot.off(event, listener);
      if (error) reject(error);
      else resolve();
    };
    const cancelled = () => finish(new Error('Navigation cancelled'));
    const listeners = {
      goal_reached: reached => { if (reached === goal) finish(); },
      goal_updated: current => { if (current !== goal) cancelled(); },
      path_update: update => {
        onPath?.(update);
        if (update.status === 'noPath' || update.status === 'timeout') finish(new Error('Path search failed'));
      },
      path_stop: cancelled,
      end: cancelled,
    };
    const timer = setTimeout(() => finish(new Error('Navigation timeout')), timeout);
    for (const [event, listener] of Object.entries(listeners)) bot.on(event, listener);
    try { bot.pathfinder.setGoal(goal); }
    catch (error) { finish(error); }
  });
}

module.exports = { navigate };
