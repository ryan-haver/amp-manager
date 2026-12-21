// Offline journal inspection is separate from the explicit staging drill and recovery.
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { spawn, spawnSync } from 'node:child_process';
import { publicErrorMessage } from '@amp-manager/amp-client';
import { ProfileManager, assertProfilePreflight, assertDisjointLocalPaths, assertSafeTarget, operationStateDir } from '../packages/sync-engine/dist/index.js';
import { hasAmpSettings, loginSwitches, usesLoginSwitch, withProfileClient } from './lib/amp-sign-in.mjs';
import { botProcessEnv } from '../packages/adapters/minecraft/dist/index.js';
import { ActionLedger, AcceptanceRunner, inspectPendingAcceptance } from '../packages/orchestrator/dist/index.js';
import { readFlags } from './lib/cli-args.mjs';

function prepareBot(probe) {
  const script = fileURLToPath(new URL('../mineflayer-bot/acceptance.cjs', import.meta.url));
  const fromBot = createRequire(script);
  if (!fs.existsSync(script)) throw new Error('Optional bot files are missing. Use the with-bots image or a checkout with the bot installed.');
  if (!process.env.MC_SERVER_PORT && !['tcp', 'mineflayer'].includes(probe.protocol ?? 'tcp')) throw new Error('Set MC_SERVER_PORT to the game port for --bot.');
  const env = { ...botProcessEnv(), MC_SERVER_HOST: process.env.MC_SERVER_HOST || probe.host, MC_SERVER_PORT: process.env.MC_SERVER_PORT || String(probe.port) };
  for (const name of Object.keys(env)) if (name.toUpperCase() === probe.rconPasswordEnv?.toUpperCase()) delete env[name];
  const { loader, options } = fromBot('./lib/acceptance-options').acceptanceOptions(env);
  try {
    fromBot.resolve('mineflayer');
    if (loader === 'forge-legacy') fromBot.resolve('minecraft-protocol-forge/src/client/autoVersionForge');
  } catch { throw new Error('Install the optional bot dependencies with npm ci --prefix mineflayer-bot before using --bot.'); }
  if (options.version) {
    // Load the optional game libraries in a child without AMP or bot
    // credentials. Reject incompatible versions before reserving a report.
    const check = spawnSync(process.execPath, [script, '--check-version'], {
      env: { MC_VERSION: options.version }, stdio: 'ignore', windowsHide: true, timeout: 15000,
    });
    if (check.status === 2) throw new Error('The installed bot does not support the selected MC_VERSION.');
    if (check.status !== 0) throw new Error('Could not verify MC_VERSION with the installed bot dependencies.');
  }
  return async () => {
    const code = await new Promise((resolve, reject) => {
      // Reserve stdout for the one acceptance report. Keep interactive bot prompts visible.
      const child = spawn(process.execPath, [script], { stdio: ['inherit', 2, 2], env, windowsHide: true, timeout: 135000 });
      child.on('error', reject);
      child.on('exit', resolve);
    });
    if (code !== 0) throw new Error('Bot did not verify player spawn and position');
  };
}

function reserveReport(reportPath, historyPath, profile, profilesPath) {
  const paths = profile.paths;
  const managed = [profilesPath, historyPath, historyPath + '.recovery', paths.localStagingMods, ...(paths.configFiles ?? [])];
  if (profile.transport === 'local') managed.push(paths.remoteMods, paths.remoteSavePath);
  for (const name of ['recovery-pins', 'recovery-artifacts', 'operation-locks', 'instance-locks', 'action-history.json', 'action-history.json.recovery']) {
    managed.push(path.join(operationStateDir(), name));
  }
  for (const target of managed) assertDisjointLocalPaths(reportPath, target);
  if (/\.(?:manifest\.json|tar\.gz|amp-operation\.lock)$/i.test(reportPath)) throw new Error('Choose a report name outside backup and lock namespaces.');
  fs.mkdirSync(path.dirname(reportPath), { recursive: true });
  // Hold the new file open throughout the drill. Never truncate an existing report or a replacement at this path.
  return fs.openSync(reportPath, 'wx', 0o600);
}

const flags = readFlags(['profile', 'report', 'recover'], ['execute', 'bot', 'pending', 'managed-login', ...loginSwitches]);
if (!flags.profile || (!flags.pending && !flags.execute)) throw new Error('Run npm run acceptance -- --profile <disposable-staging> --pending or use --execute [--bot | --recover <acceptance-action-id>] [--report <new-file>]');
if (flags.pending && (flags.execute || flags.bot || flags.report || flags.recover || usesLoginSwitch(flags))) {
  throw new Error('--pending takes only --profile and cannot execute a drill or write a report');
}
if (flags.recover && flags.bot) throw new Error('--bot cannot be combined with --recover');
const profiles = new ProfileManager();
const profile = profiles.getProfile(flags.profile, true);
if (!profile) throw new Error('The selected --profile does not exist.');
if (flags.pending) {
  const result = await inspectPendingAcceptance(profile);
  const success = result.historyFound && result.pending.every(entry => entry.localEvidence === 'verified');
  console.log(JSON.stringify({ success, ...result }, null, 2));
  process.exitCode = success ? 0 : 1;
} else {
  await execute();
}

async function execute() {
  if (!hasAmpSettings(flags)) throw new Error('Set AMP_API_URL. Use --prompt-service-login or set AMP_USERNAME and supply AMP_PASSWORD, --prompt or AMP_SERVICE_LOGIN_TOKEN with --service-login.');
  assertProfilePreflight(profile, {
    apiUrl: process.env.AMP_API_URL, requireAmp: true, requireSave: true, requireProbe: true, requireBackupDir: true,
    stagingOnly: true, existingTargets: !flags.recover, recovering: Boolean(flags.recover),
  });
  const bot = flags.bot ? prepareBot(profile.healthProbe) : undefined;
  const historyPath = assertSafeTarget(path.join(profile.paths.localBackupDir, 'acceptance-history.json'));
  const reportPath = assertSafeTarget(flags.report ?? path.join(profile.paths.localBackupDir, 'acceptance-' + randomUUID() + '.json'));
  const file = reserveReport(reportPath, historyPath, profile, profiles.getConfigFilePath());
  let report;
  try {
    try {
      report = await withProfileClient(flags, async client => {
        const runner = new AcceptanceRunner({ ampClient: client, ledger: new ActionLedger(historyPath) });
        if (!flags.recover) return runner.run(profile, bot);
        await runner.recover(flags.recover, profile);
        return { success: true, actionId: flags.recover, checks: [{ name: 'recovery', ok: true, message: 'Entry snapshot and original lifecycle restored' }] };
      }, profile.amp.instanceId);
    } catch (error) {
      report = { success: false, actionId: flags.recover, error: publicErrorMessage(error), checks: [] };
    }
    fs.writeFileSync(file, JSON.stringify(report, null, 2));
    fs.fsyncSync(file);
  } catch (error) {
    console.error(JSON.stringify({ ...report, reportError: 'Unable to save the acceptance report' }));
    throw error;
  } finally { fs.closeSync(file); }
  console.log(JSON.stringify({ ...report, reportPath }, null, 2));
  process.exitCode = report.success ? 0 : 1;
}
