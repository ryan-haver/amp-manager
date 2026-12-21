// Deploy one inert text file on a verified, player-free copy of the lab save.
// The game answers through its own AMP console. This never dials a game port.
import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { AcceptanceRunner, ActionLedger } from '@amp-manager/orchestrator';
import { assertSafeTarget, operationStateDir, remoteWorkingBudget, SaveBackupManager } from '@amp-manager/sync-engine';
import { invalid } from './amp-evidence.mjs';
import { linked } from './amp-lab-storage.mjs';
import { deploymentKey, hasFolder, idleRoot, loadArchive, measureSave, playRestoredWorld, saveDigest, stageWorld, workingSaveDigest } from './amp-lab-save.mjs';
import { awaitReady, checkScore, readLaunchFiles, stopGame } from './amp-lab-world.mjs';

const marker = 'amp-deployment-check.txt';
const payload = Buffer.from('AMP Manager staging verification\n');
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const validChild = /^[a-zA-Z0-9_+-][a-zA-Z0-9_.+-]{0,125}$/;
const sibling = /^\.(?:(?:previous|staged)-remote-\d{10,16}-|failed-|acceptance-(?:staged|previous)-)[0-9a-f-]{36}$/;

const packageFolder = (snapshot, running, run) => (running ? 'mm-running-' : 'mm-deploy-') + deploymentKey(snapshot, run);

export function deploymentNumber(raw) {
  if (raw === undefined) return 1;
  if (typeof raw !== 'string' || !/^(?:[2-9]|[1-9][0-9])$/.test(raw)) invalid('invalid-deployment-run');
  return Number(raw);
}

export function deploymentSuffix(run = 1) {
  if (!Number.isInteger(run) || run < 1 || run > 99) invalid('invalid-deployment-run');
  return run === 1 ? '' : '-run' + run;
}

export function deploymentLink(report, slot, exercise, run, previous) {
  const row = report.recheck;
  if (row?.slot !== slot || row.exercise !== exercise || row.deploymentRun !== (run === 1 ? undefined : run) ||
      row.previousDeployment !== previous) invalid('unverified-prior-deployment');
  return sha(JSON.stringify(report));
}

export function deploymentRoot(source, slot, exercise) {
  if (!['deploy', 'deployrunning'].includes(exercise)) invalid('invalid-game-evidence');
  const suffix = (exercise === 'deployrunning' ? '-running' : '') + deploymentSuffix(source.deploymentRun);
  if (!/^[a-f0-9]{64}$/.test(source.sourceSHA256) || !['A', 'B'].includes(slot)) invalid('invalid-game-evidence');
  return assertSafeTarget(path.join(operationStateDir(), 'lab-deployments', source.sourceSHA256.slice(0, 24) + '-' + slot + suffix));
}

// Check local prerequisites before the first request, even for a preview.
// Recheck the archive while staging under the instance lease.
export async function preflightDeployment(source, slot, exercise) {
  if (!source.gameProof?.playback || !source.snapshot) invalid('invalid-game-evidence');
  const size = source.worldPlan?.bytes;
  if (!Number.isSafeInteger(size) || size < 1 || 8 * (size + payload.length) > remoteWorkingBudget()) invalid('deployment-working-budget');
  const folder = deploymentRoot(source, slot, exercise);
  try { await fs.lstat(folder); invalid('existing-deployment-folder'); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  await loadArchive({ item: { slot }, source });
}

// Keep the regular AmpClient transport and bind every call to the selected
// manager and the two staging targets. Never expose the held original to the runner.
function scopedClient(options, mods) {
  const { item, manager, local, checkedFile, check, scope, note, result } = options;
  const proof = result.deployment;
  const running = result.exercise === 'deployrunning';
  const same = id => { if (item.id !== id) invalid('unexpected-deployment-manager'); };
  const reserved = new Set(), staging = new Set();
  let lastStop = 0;
  const permitted = name => name === mods || name === 'world' || reserved.has(name);
  const checkSibling = name => {
    if (![mods, 'world'].some(base => name.startsWith(base) && sibling.test(name.slice(base.length)))) {
      invalid('unexpected-deployment-sibling');
    }
  };
  const validate = (name, id, writable = false) => {
    same(id);
    const [root, ...children] = name.split('/');
    if (!permitted(root) || (writable && !staging.has(root)) || children.length > 16 ||
        (root.startsWith(mods) && children.length && (children.length !== 1 || children[0] !== marker)) ||
        children.some(child => !validChild.test(child) || child.endsWith('.'))) invalid('unexpected-deployment-path');
  };
  return {
    getApiUrl: () => manager.getApiUrl(),
    getStatus: id => {
      same(id);
      return check(scope, 'Core/GetStatus', () => manager.getStatus(id));
    },
    startInstance: async id => {
      same(id);
      if (proof.starts >= (running ? 6 : 4) || !result.restoredWorldActive || !hasFolder(await idleRoot(options), 'world')) invalid('unsafe-deployment-start');
      await readLaunchFiles(local, result);
      if (running && [1, 5].includes(proof.starts)) {
        await checkMarker(local, mods, false);
        const digest = await workingSaveDigest(options);
        if (proof.starts === 1) {
          if (!proof.entry || !result.gameStopped) invalid('deployment-entry-unconfirmed');
          proof.entryDigest = digest;
          note('deployment-entry-captured', item);
        } else {
          if (!proof.rollback || !result.gameStopped || digest !== proof.entryDigest) invalid('deployment-copy-mismatch');
          proof.copyRestored = true;
          note('deployment-copy-restored', item);
        }
      } else await measureSave(local);
      note('deployment-start-requested', item);
      proof.starts++;
      result.gameStopped = false;
      await check(scope, 'Core/Start', () => manager.startInstance(id), () => awaitReady(options, false));
      result.gameReady = true;
      note('deployment-game-ready', item);
    },
    stopInstance: async id => {
      same(id);
      await stopGame({ ...options, local: (op, ...args) => {
        if (op === 'Core/Stop') {
          if (lastStop === proof.starts) invalid('deployment-stop-needs-review');
          lastStop = proof.starts;
        }
        return local(op, ...args);
      } });
    },
    listDirectory: async (name, id) => {
      if (name === '') same(id);
      else validate(name, id);
      const rows = await checkedFile('GetDirectoryListing', () => manager.listDirectory(name, id));
      if (name === '') return rows.filter(row => permitted(row.Filename));
      return rows;
    },
    readFileChunk: (name, offset, length, id) => {
      validate(name, id);
      return checkedFile('ReadFileChunk', () => manager.readFileChunk(name, offset, length, id));
    },
    writeFileChunk: (name, data, offset, id, final) => {
      validate(name, id, true);
      return checkedFile('WriteFileChunk', () => manager.writeFileChunk(name, data, offset, id, final));
    },
    createDirectory: async (name, id) => {
      same(id);
      if (name.includes('/')) {
        validate(name, id, true);
        return checkedFile('CreateDirectory', () => manager.createDirectory(name, id));
      }
      checkSibling(name);
      if (!/\.(?:staged-remote-|acceptance-staged-)/.test(name) ||
          hasFolder(await idleRoot(options), name)) invalid('deployment-name-conflict');
      // A failed request or name collision never grants access to a sibling.
      const created = await checkedFile('CreateDirectory', () => manager.createDirectory(name, id));
      reserved.add(name);
      staging.add(name);
      return created;
    },
    renameDirectory: async (from, to, id) => {
      same(id);
      if (!permitted(from) || from.includes('/') || to.includes('/')) invalid('unexpected-deployment-path');
      if (!permitted(to)) checkSibling(to);
      const base = name => name.split('.')[0];
      if (base(from) !== base(to)) invalid('unexpected-deployment-path');
      const before = await idleRoot(options);
      if (!hasFolder(before, from) || hasFolder(before, to)) invalid('deployment-name-conflict');
      staging.delete(from);
      await check(scope, 'FileManagerPlugin/RenameDirectory', () => manager.renameDirectory(from, to, id), async () => {
        const after = await idleRoot(options);
        if (hasFolder(after, from) || !hasFolder(after, to)) invalid('deployment-transition-unconfirmed');
        reserved.add(to);
        reserved.delete(from);
      });
    },
  };
}

async function checkMarker(local, mods, installed) {
  const entries = await local('FileManagerPlugin/GetDirectoryListing', { Dir: mods });
  if (!installed) {
    if (entries.length) invalid('deployment-folder-not-empty');
    return;
  }
  const [row] = entries;
  if (entries.length !== 1 || (row.Filename ?? row.filename ?? row.Name) !== marker ||
      (row.IsDirectory ?? row.isDirectory) !== false || linked(row) ||
      (row.SizeBytes ?? row.sizeBytes ?? row.Size) !== payload.length) invalid('deployment-marker-mismatch');
  const { Result } = await local('FileManagerPlugin/ReadFileChunk', { Filename: mods + '/' + marker, Offset: 0, ChunkSize: payload.length });
  if (!Buffer.from(Result, 'base64').equals(payload)) invalid('deployment-marker-mismatch');
}

async function checkedEndpoint(options) {
  const { local, result, gameEndpoint } = options;
  const port = await readLaunchFiles(local, result);
  const endpoint = await gameEndpoint(port);
  if (!endpoint || endpoint.port !== port) invalid('game-endpoint-unconfirmed');
  return endpoint;
}

async function runAcceptance(options, profile, history) {
  const { item, note, local, result } = options;
  const proof = result.deployment;
  const mods = profile.paths.remoteMods;
  const running = result.exercise === 'deployrunning';
  const probes = running ? ['entry', 'baseline', 'deployed', 'rollback', 'resumed'] : ['baseline', 'deployed', 'rollback'];
  const boots = running ? [1, 2, 3, 5, 6] : [1, 2, 4];
  // Check the exact declared game address and use the manager's existing
  // console connection for the health check. Never substitute an open TCP
  // port, a cached log entry or a manager's Ready flag for the in-game score.
  const healthProbe = { probe: async ({ host, port }) => {
    const current = await checkedEndpoint(options);
    if (current.host !== host || current.port !== port) invalid('game-endpoint-changed');
    const step = probes[proof.scores];
    if (!step || proof.starts !== boots[proof.scores]) invalid('unexpected-deployment-order');
    await checkMarker(local, mods, ['deployed', 'rollback'].includes(step));
    await checkScore(options);
    proof[step] = true;
    proof.scores++;
    note('deployment-' + step + '-verified', item);
    return { online: true, host, port };
  } };
  const ampClient = scopedClient(options, mods);
  const runner = new AcceptanceRunner({ ampClient, healthProbe, ledger: new ActionLedger(history) },
    { readinessTimeoutMs: 180000, pollIntervalMs: 1000 });
  let report;
  try {
    if (running) {
      // Boot only the new staged copy. Give the production runner a real
      // Ready game and require it to prove health again after cleanup.
      await ampClient.startInstance(item.id);
      await healthProbe.probe(profile.healthProbe);
    }
    note('deployment-acceptance-requested', item);
    report = await runner.run(profile);
    if (running && report.success && (await ampClient.getStatus(item.id)).appState !== 'Ready') {
      invalid('deployment-resume-unconfirmed');
    }
  } finally {
    // An aborted run can leave the disposable copy active. Only stop an
    // observed game, never restart it or resubmit an uncertain swap.
    if (proof.starts && !result.gameStopped) await ampClient.stopInstance(item.id);
  }
  const passed = name => report.checks.some(c => c.name === name && c.ok === true);
  proof.cleanup = passed('cleanup') && !report.recoveryError;
  proof.injected = passed('injected-failure');
  const failed = report.checks.find(c => !c.ok);
  if (failed) proof.failedCheck = failed.name;
  if (!report.success || !proof.cleanup || !proof.injected || !passed('deploy') ||
      !passed('initial-state') || !passed('baseline-health') || proof.scores !== probes.length ||
      proof.starts !== boots.at(-1) || (running && (!passed('final-health') || !proof.resumed || !proof.copyRestored)) ||
      !result.gameStopped || report.deploymentIds.length !== 2) invalid('deployment-acceptance-unconfirmed');
  await checkMarker(local, mods, false);
  const ledger = new ActionLedger(history);
  const final = ledger.getAction(report.actionId);
  if (running) {
    const entry = final?.details?.recovery?.[2];
    if (entry?.target !== 'world' || entry.remote !== true ||
        saveDigest(entry.backup.fileHashes, entry.backup.directoryPaths) !== proof.entryDigest) {
      invalid('deployment-history-unconfirmed');
    }
  }
  if (final?.status !== 'rolled_back' || final.details?.cleanupVerified !== true ||
      final.instanceId !== item.id || final.details.initial !== (running ? 'Ready' : 'Stopped') ||
      report.deploymentIds.some(id => {
        const record = ledger.getAction(id);
        return record?.type !== 'deploy' || record.instanceId !== item.id || record.status !== 'rolled_back' ||
          record.details?.restoredByAcceptance !== report.actionId || record.details.recovery?.length !== 2 ||
          record.details.recovery.some(entry => entry.swapIntent !== true);
      })) invalid('deployment-history-unconfirmed');
  proof.historyDigest = sha(await fs.readFile(history));
  proof.historyVerified = true;
  note('deployment-history-verified', item);
}

export async function deployCopy(options) {
  const { source, item, note, result, manager, local } = options;
  if (!source.gameProof?.playback || !source.snapshot || !['deploy', 'deployrunning'].includes(result.exercise)) invalid('invalid-game-evidence');
  const proof = result.deployment = { starts: 0, scores: 0, probe: 'console-score' };
  const folder = deploymentRoot(source, item.slot, result.exercise);
  const mods = packageFolder(source.snapshot, result.exercise === 'deployrunning', source.deploymentRun);
  const profile = {
    profileName: 'lab-staging-' + item.slot, displayName: 'AMP lab staging', purpose: 'staging',
    enabled: true, transport: 'amp', gameFamily: 'minecraft',
    amp: { apiUrl: manager.getApiUrl(), instanceId: item.id }, healthProbe: await checkedEndpoint(options),
    paths: { localStagingMods: path.join(folder, 'staging'), remoteMods: mods, remoteSavePath: 'world',
      localBackupDir: path.join(folder, 'backups') },
  };
  if (hasFolder(await idleRoot(options), mods)) invalid('deployment-name-conflict');
  await fs.mkdir(path.dirname(folder), { recursive: true, mode: 0o700 });
  await fs.mkdir(folder, { mode: 0o700 });
  await fs.mkdir(profile.paths.localStagingMods, { mode: 0o700 });
  await fs.mkdir(profile.paths.localBackupDir, { mode: 0o700 });
  await fs.writeFile(path.join(profile.paths.localStagingMods, marker), payload, { flag: 'wx', mode: 0o600 });
  const history = path.join(folder, 'acceptance-history.json');
  await stageWorld(options);
  if (!result.originalWorldIntact || !result.uploadVerified || hasFolder(await idleRoot(options), mods)) invalid('deployment-stage-unconfirmed');
  note('deployment-folder-requested', item);
  await local('FileManagerPlugin/CreateDirectory', { NewPath: mods }, async () => {
    if (!hasFolder(await idleRoot(options), mods)) invalid('deployment-folder-unconfirmed');
    await checkMarker(local, mods, false);
  });
  // A successful stage is distinct from restoring the original after play.
  delete result.originalWorldIntact;
  await playRestoredWorld(options, active => runAcceptance(active, profile, history));
  if (!proof.copyRestored || !proof.historyVerified) invalid('deployment-acceptance-unconfirmed');
  note('deployment-verified', item);
}

// Validate the evidence as plain data. Opening a live ActionLedger here can
// repair recovery pins, which is inappropriate for an offline review.
export async function verifyDeploymentHistory(source, item, snapshot, events, report) {
  const { slot, id } = item;
  const proof = report.recheck.deployment;
  const running = report.recheck.exercise === 'deployrunning';
  const folder = deploymentRoot(source, slot, report.recheck.exercise);
  const history = assertSafeTarget(path.join(folder, 'acceptance-history.json'));
  const requireHistory = condition => { if (!condition) invalid('deployment-history-unconfirmed'); };
  const stat = await fs.lstat(history);
  requireHistory(stat.isFile() && stat.size > 0 && stat.size <= 2 * 1024 * 1024);
  const bytes = await fs.readFile(history);
  requireHistory(sha(bytes) === proof.historyDigest);
  const entries = JSON.parse(bytes.toString('utf8'));
  const [parent, , failed] = entries;
  const mods = packageFolder(snapshot, running, source.deploymentRun);
  const staging = path.join(folder, 'staging'), backups = path.join(folder, 'backups');
  const flags = parent.details;
  requireHistory(entries.length === 3 && new Set(entries.map(entry => entry.actionId)).size === 3 &&
    parent.type === 'test' && flags.kind === 'acceptance' && flags.initial === (running ? 'Ready' : 'Stopped') &&
    flags.cleanupVerified === true && flags.captureComplete === true && flags.operationOwner &&
    flags.touched === true && flags.recovery.length === 3 && flags.recovery[0].target === staging &&
    flags.recovery[0].remote === false && flags.profile.amp.instanceId === id &&
    flags.profile.purpose === 'staging' && flags.profile.transport === 'amp' &&
    flags.profile.paths.localStagingMods === staging && flags.profile.paths.remoteMods === mods &&
    flags.profile.paths.remoteSavePath === 'world' && flags.profile.paths.localBackupDir === backups);
  const checked = new Set(), saves = new SaveBackupManager({ maxFiles: 672, maxBytes: 128 * 1024 ** 2 });
  for (const entry of entries) {
    const details = entry.details;
    requireHistory(entry.instanceId === id && entry.status === 'rolled_back' && !entry.dryRun &&
      details.operationOwner === flags.operationOwner && isDeepStrictEqual(details.profile, flags.profile));
    if (entry !== parent) {
      requireHistory(entry.type === 'deploy' && details.restoredByAcceptance === parent.actionId &&
        details.transport === 'amp' && details.wasRunning === true && !details.recoveryFailed &&
        details.recovery.length === 2 && details.recovery.every(row => row.swapIntent === true));
    }
    const [packageCopy, world] = details.recovery.slice(-2);
    requireHistory(packageCopy.target === mods && world.target === 'world');
    if (entry === failed) requireHistory(isDeepStrictEqual(packageCopy.backup.fileHashes, { [marker]: sha(payload) }));
    else requireHistory(packageCopy.backup.totalFiles === 0);
    for (const { backup } of details.recovery) {
      requireHistory(/^[a-z0-9_.-]+$/i.test(backup.backupId) && !checked.has(backup.backupId) &&
        backup.gameFamily === 'minecraft' && backup.archivePath === path.join(backups, backup.backupId + '.tar.gz'));
      assertSafeTarget(backup.archivePath);
      assertSafeTarget(path.join(backups, backup.backupId + '.manifest.json'));
      requireHistory((await saves.verifySnapshot(backup)).valid);
      checked.add(backup.backupId);
    }
  }
  requireHistory(checked.size === 7 && isDeepStrictEqual(flags.recovery[0].backup.fileHashes, { [marker]: sha(payload) }));
  const original = await loadArchive({ source: { ...source, snapshot }, item });
  const restored = flags.recovery[2].backup;
  requireHistory(flags.recovery[2].remote === true);
  if (running) {
    requireHistory(saveDigest(restored.fileHashes, restored.directoryPaths) === proof.entryDigest);
  } else {
    requireHistory(isDeepStrictEqual(restored.fileHashes, original.manifest.fileHashes) &&
      isDeepStrictEqual(restored.directoryPaths, original.manifest.directoryPaths));
  }
  const steps = ['start-requested', 'manager-started', 'persistence-verified',
    'world-layout-verified', 'world-stage-requested', 'world-stage-verified', 'world-entry-verified',
    'deployment-folder-requested', 'world-layout-verified', 'world-pair-verified', 'holding-entry-world',
    'entry-world-held', 'restored-world-active'];
  if (running) steps.push('deployment-start-requested', 'deployment-game-ready', 'deployment-entry-verified');
  steps.push('deployment-acceptance-requested');
  if (running) steps.push('game-stop-requested', 'game-stopped', 'deployment-entry-captured');
  for (const verified of ['baseline', 'deployed', undefined, 'rollback']) {
    steps.push('deployment-start-requested', 'deployment-game-ready');
    if (verified) steps.push('deployment-' + verified + '-verified');
    steps.push('game-stop-requested', 'game-stopped');
  }
  if (running) steps.push('deployment-copy-restored', 'deployment-start-requested', 'deployment-game-ready',
    'deployment-resumed-verified', 'game-stop-requested', 'game-stopped');
  steps.push('deployment-history-verified', ...(running ? [] : ['deployment-copy-restored']), 'restored-score-verified',
    'retaining-played-world', 'returning-entry-world', 'entry-world-restored', 'deployment-verified',
    'originals-verified', 'stop-requested', 'manager-stopped');
  requireHistory(events.every(event => event.slot === slot) && isDeepStrictEqual(events.map(event => event.event), steps));
  return checked.size;
}
