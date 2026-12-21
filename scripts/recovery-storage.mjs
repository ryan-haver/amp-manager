import path from 'node:path';
import { pruneRecoveryArtifacts, releaseRecoveryAction } from '../packages/sync-engine/dist/index.js';
import { readFlags } from './lib/cli-args.mjs';

const usage = 'Usage: node scripts/recovery-storage.mjs --root <explicit-directory> [--days 7] [--execute] [--release-action <completed-id> [--history <ledger.json>]]';
const { root, days = 7, execute, 'release-action': releaseId, history } = readFlags(['root', 'days', 'release-action', 'history'], ['execute']);
if (!root) throw new Error(usage);
if (releaseId && !execute) throw new Error('Releasing rollback evidence requires --execute and a completed action ID');

// Releasing a pin is irreversible, so everything that can fail is validated
// first: the plan below rejects an unusable root or state before any pin changes.
const plan = await pruneRecoveryArtifacts(root, { execute: false, olderThanDays: days });
if (!execute) console.log(JSON.stringify(plan, null, 2));
else {
  // A ledger path scopes the release to that ledger's pin; without it every ledger's pin for the id is released.
  if (releaseId) releaseRecoveryAction(releaseId, ...(history ? [path.resolve(history)] : []));
  console.log(JSON.stringify(await pruneRecoveryArtifacts(root, { execute: true, olderThanDays: days }), null, 2));
}
