import path from 'node:path';
import { ProfileManager, releaseRecoveryAction, operationStateDir } from '../packages/sync-engine/dist/index.js';
import { AmpClient } from '../packages/amp-client/dist/index.js';
import { ActionLedger, pruneRemoteRecovery } from '../packages/orchestrator/dist/index.js';
import { readFlags } from './lib/cli-args.mjs';

const { profile: profileName, days = 7, execute, 'release-action': releaseId, history } = readFlags(['profile', 'days', 'release-action', 'history'], ['execute']);
const profile = profileName ? new ProfileManager().getProfile(profileName, true) : null;
const serviceLoginToken = process.env.AMP_SERVICE_LOGIN_TOKEN || undefined;
if (!profile?.paths.localBackupDir || !process.env.AMP_API_URL || !process.env.AMP_USERNAME
    || (!process.env.AMP_PASSWORD && !serviceLoginToken)) throw new Error('Explicit AMP profile and credentials required');
if (profile.transport !== 'amp' || !profile.amp?.instanceId) throw new Error('Explicit AMP profile required');
if (releaseId && !execute) throw new Error('Releasing recovery evidence requires --execute');
const historyPath = path.resolve(history || path.join(operationStateDir(), 'action-history.json'));
const ledger = new ActionLedger(historyPath);
const client = new AmpClient({ baseUrl: process.env.AMP_API_URL, username: process.env.AMP_USERNAME,
  password: process.env.AMP_PASSWORD, serviceLoginToken });

// Releasing a pin is irreversible, so validate first: the dry-run plan checks the
// profile/controller match, logs in, takes the instance lease and reads the remote listing.
try {
  const plan = await pruneRemoteRecovery(ledger, client, profile, { execute: false, olderThanDays: days });
  if (!execute) console.log(JSON.stringify(plan, null, 2));
  else {
    if (releaseId) {
      const action = ledger.getAction(releaseId);
      if (!action) throw new Error(`Action '${releaseId}' is not recorded in ${historyPath}`);
      const owner = action.details?.profile?.amp;
      if (action.instanceId !== profile.amp.instanceId || owner?.instanceId !== profile.amp.instanceId ||
          owner.apiUrl !== profile.amp.apiUrl) throw new Error('Recovery action does not belong to the selected AMP instance');
      if (!['success', 'rolled_back'].includes(action.status)) throw new Error('Recovery action is not complete');
      if ((await client.getStatus(profile.amp.instanceId)).appState !== 'Stopped') throw new Error('Remote cleanup requires a stopped instance');
      // Scoped to this ledger: the same action id in another ledger keeps its pin.
      releaseRecoveryAction(releaseId, historyPath);
    }
    console.log(JSON.stringify(await pruneRemoteRecovery(ledger, client, profile, { execute: true, olderThanDays: days }), null, 2));
  }
} finally {
  if (client.getSessionId()) {
    try { await client.api.Core.Logout(); }
    catch { console.error('AMP logout could not be confirmed. Check the temporary session in AMP.'); }
  }
}
