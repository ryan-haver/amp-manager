// Only synthetic lookups on the selected disposable manager. No account,
// player ID, arbitrary lookup or returned payload enters a receipt.
import { randomBytes, randomUUID } from 'node:crypto';
import { invalid } from './amp-evidence.mjs';

export const playerHistory = 'AnalyticsPlugin/GetUserDetails';
export const playerInfo = 'Core/GetUserInfo';

export function checkEmptyHistory(options) {
  // Deliberately outside the Java player name format.
  const prefix = 'MMLab-' + randomBytes(8).toString('hex');
  return confirmAbsent(options, playerHistory, [1, 2].map(n => ({ Username: prefix + '-' + n })),
    'emptyHistory', 'empty-history-verified');
}

export function checkEmptyPlayer(options) {
  // Core/GetUserInfo looks up an in-game UID. Never accept one as input.
  return confirmAbsent(options, playerInfo, [{ UID: randomUUID() }, { UID: randomUUID() }],
    'emptyPlayer', 'empty-player-verified');
}

async function confirmAbsent({ item, stopped, local, result, note }, operation, queries, field, event) {
  const proof = result[field] = { checked: 0 };
  for (const [index, args] of queries.entries()) {
    await stopped();
    if ((await local('Core/GetTasks')).length || Object.keys(await local('Core/GetUserList')).length) invalid('game-not-idle');
    await local(operation, args, value => {
      if (value !== null) invalid('unexpected-player-detail');
      proof.checked++;
    });
    if (proof.checked !== index + 1) invalid('player-response-unconfirmed');
  }
  proof.explicitNull = true;
  proof.verified = true;
  note(event, item);
}
