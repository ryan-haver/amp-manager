import { publicErrorMessage } from '@amp-manager/amp-client';
import { ProfileManager, profilePreflight } from '../packages/sync-engine/dist/index.js';
import { stateStorageAvailable, supportsNodeVersion } from './lib/amp-doctor.mjs';
import { ampEntryState } from '../packages/orchestrator/dist/index.js';
import { readFlags } from './lib/cli-args.mjs';
import { hasAmpSettings, loginSwitches, usesLoginSwitch, withProfileClient } from './lib/amp-sign-in.mjs';

const flags = readFlags(['profile'], ['acceptance', 'live', 'managed-login', ...loginSwitches]);
const { profile: profileName, acceptance = false, live = false } = flags;
if ((acceptance || live) && !profileName) throw new Error('--acceptance and --live require --profile <name>');
if (!live && usesLoginSwitch(flags)) throw new Error('Sign-in options require --live');
const checks = [];
const check = (name, ok, message) => checks.push({ name, ok, message });
const profiles = new ProfileManager();
const profile = profileName ? profiles.getProfile(profileName, true) : null;
// Default: the prerequisites a deployment of this profile needs (by its transport).
// --acceptance adds what `npm run acceptance` requires: a staging profile with an AMP instance, a save path and a game probe.
const usesAmp = !profile || acceptance || live || profile.transport === 'amp' || Boolean(profile.amp);
check('node', supportsNodeVersion(process.versions.node), `Node ${process.versions.node}. Use Node 22.12 or later.`);
// A local-only profile (no AMP instance) deploys without controller credentials.
if (usesAmp) check('amp-environment', hasAmpSettings(flags), 'Set AMP_API_URL and AMP_USERNAME with either AMP_PASSWORD or AMP_SERVICE_LOGIN_TOKEN. Select --service-login for live service checks. Interactive alternatives include --live --prompt and --live --prompt-service-login.');
if (profileName) {
  // profilePreflight reports its own 'profile' check; only report a missing profile here.
  if (!profile) check('profile', false, `Profile '${profileName}' must exist in AMP_PROFILES_PATH or the default profile file.`);
  if (profile) {
    checks.push(...profilePreflight(profile, { apiUrl: usesAmp ? process.env.AMP_API_URL : undefined, requireAmp: acceptance, requireSave: acceptance, requireProbe: acceptance, requireBackupDir: acceptance, stagingOnly: acceptance, existingTargets: true }));
    if (live && !profile.amp?.instanceId) check('amp-status', false, '--live requires a profile with an AMP instance.');
    else if (live && checks.every(c => c.ok)) {
      try {
        const state = await withProfileClient(flags, client => client.getStatus(profile.amp.instanceId), profile.amp.instanceId);
        ampEntryState(state.appState);
        check('amp-status', true, `AMP reports ${state.appState}. This read-only check sent no lifecycle commands.`);
      } catch (error) { check('amp-status', false, publicErrorMessage(error)); }
    }
  }
}
const available = stateStorageAvailable();
check('state-storage', available, available
  ? 'State directory or its existing parent is writable. Persist it across upgrades. Remote managers must share this directory.'
  : 'State storage requires an available writable directory and a safe path.');
console.log(JSON.stringify({ success: checks.every(c => c.ok), profileName: profileName ?? null, level: acceptance ? 'acceptance' : 'deployment', checks }, null, 2));
process.exitCode = checks.every(c => c.ok) ? 0 : 1;
