// Exercise a deliberate process exit only on a restored working copy.
// Never use this operation for ordinary cleanup or as a stop retry.
import { setTimeout as delay } from 'node:timers/promises';
import { normalizeAppState } from '@amp-manager/amp-client';
import { invalid } from './amp-evidence.mjs';

function restoredChecks({ exercise, result, source, local }, required) {
  if (exercise !== required || result.exercise !== exercise || !source?.gameProof?.playback ||
      !source.snapshot || !source.worldPlan || result.forcedExit !== undefined || result.manualSleep !== undefined || result.gameStopped ||
      !['entryVerified', 'entryHeld', 'uploadVerified', 'extractedSave', 'restoredWorldActive', 'scoreReloaded',
        'gameReady', 'existingWorld', 'packageVerified', 'onlineMode', 'allowlistEnabled', 'allowlistEnforced', 'eulaFile']
        .every(field => result[field] === true)) invalid('unverified-restored-copy');
  const status = async () => {
    const row = await local('Core/GetStatus');
    return normalizeAppState(row.State ?? row.AppState ?? row.state ?? row.appState);
  };
  const idle = async () => {
    if ((await local('Core/GetTasks')).length || Object.keys(await local('Core/GetUserList')).length) {
      invalid('game-not-idle');
    }
  };
  return { status, idle };
}

export async function stopRestoredCopy(options, pause = delay) {
  const { item, local, result, note, verifyManager } = options;
  const { status, idle } = restoredChecks(options, 'forceexit');
  const proof = result.forcedExit = { polls: 0, stoppedReads: 0 };
  await verifyManager();
  if (await status() !== 'Ready') invalid('game-no-longer-ready');
  await idle();
  proof.owned = true;
  note('forced-exit-requested', item);
  await local('Core/Kill', {}, async () => {
    for (let i = 0; i < 60; i++) {
      const state = await status();
      proof.polls++;
      if (state === 'Stopped') {
        await idle();
        if (++proof.stoppedReads === 3) {
          result.gameStopped = true;
          proof.confirmed = true;
          return;
        }
      } else if (proof.stoppedReads || !['Ready', 'Stopping'].includes(state)) {
        invalid('forced-exit-unexpected-state');
      }
      if (i < 59) await pause(1000);
    }
    invalid('forced-exit-unconfirmed');
  });
  if (!proof.confirmed) invalid('forced-exit-unconfirmed');
  note('forced-exit-verified', item);
}

const limits = ['SleepMode', 'SleepOnStart', 'SleepDelayMinutes'].map(name => 'MinecraftModule.Limits.' + name);
const boolean = value => /^(true|false)$/i.test(String(value)) ? String(value).toLowerCase() === 'true' : undefined;

async function readMode(local) {
  const rows = await local('Core/GetConfigs', { nodes: limits });
  if (!Array.isArray(rows) || rows.length !== limits.length) invalid('unexpected-sleep-settings');
  const [mode, onStart, delay] = limits.map(name => {
    const selected = rows.filter(r => r.Node === name);
    if (selected.length !== 1) invalid('unexpected-sleep-settings');
    return selected[0];
  });
  const enabled = boolean(mode.CurrentValue), minutes = Number(delay.CurrentValue);
  if (typeof enabled !== 'boolean' || mode.ReadOnly === true || boolean(onStart.CurrentValue) !== false ||
      !/^[1-9][0-9]{0,4}$/.test(String(delay.CurrentValue)) || !Number.isSafeInteger(minutes)) invalid('unexpected-sleep-settings');
  return { enabled, minutes };
}

// Normal lab boots keep sleep off. Temporarily enable only the verified
// manager's Minecraft sleep feature for one isolated launch. Leave the
// timer, wake mode, sleep-on-start and network settings alone.
export async function withEnabledSleep(options, launch) {
  const { exercise, item, local, stopped, result, note, source } = options;
  if (exercise !== 'sleepcycle' || result.exercise !== exercise || result.sleepMode || !source.gameProof?.playback ||
      !['entryVerified', 'entryHeld', 'uploadVerified', 'extractedSave', 'restoredWorldActive', 'endpointVerified',
        'existingWorld', 'packageVerified', 'onlineMode', 'allowlistEnabled', 'allowlistEnforced', 'eulaFile']
        .every(field => result[field] === true)) invalid('unverified-restored-copy');
  const idle = async () => {
    await stopped();
    if ((await local('Core/GetTasks')).length || Object.keys(await local('Core/GetUserList')).length) invalid('game-not-idle');
  };
  await idle();
  const prior = await readMode(local);
  if (prior.enabled) invalid('unexpected-sleep-settings');
  const proof = result.sleepMode = { initialOff: true };
  const observe = async () => {
    const current = await readMode(local);
    if (current.minutes !== prior.minutes) invalid('sleep-timer-changed');
    return current.enabled;
  };
  const set = enabled => local('Core/SetConfig', { node: limits[0], value: String(enabled) }, async () => {
    if (await observe() !== enabled || await observe() !== enabled) invalid('sleep-setting-unconfirmed');
  });
  note('sleep-setting-requested', item);
  try {
    await set(true);
    proof.enabled = true;
    note('sleep-setting-verified', item);
    await idle();
    await launch();
  } finally {
    await idle();
    if (await observe()) {
      try { note('sleep-setting-restore-requested', item); }
      finally { await set(false); }
    }
    if (await observe()) invalid('sleep-setting-restore-unconfirmed');
    proof.restored = true;
    note('sleep-setting-restored', item);
  }
}

async function listening({ gameEndpoint, result }, destination) {
  const n = result.portChecks.length;
  const current = await gameEndpoint(destination.port);
  if (current?.host !== destination.host || current.port !== destination.port ||
      result.portChecks.length !== n + 1 || typeof result.portChecks[n] !== 'boolean') invalid('game-endpoint-changed');
  return result.portChecks[n];
}

// The manual request must follow a real launch and a matching console score.
export async function sleepRestoredCopy(options, destination, pause = delay) {
  const { local, item, result, note, verifyManager } = options;
  const { status, idle } = restoredChecks(options, 'sleepcycle');
  if (result.sleepMode?.enabled !== true || result.sleepMode.restored || !destination?.host || !Number.isSafeInteger(destination.port) || result.portChecks?.length !== 1 ||
      result.portChecks[0] !== false) invalid('unconfirmed-sleep-endpoint');
  const proof = result.manualSleep = { polls: 0, sleepingReads: 0, closedReads: 0 };
  const info = await verifyManager();
  if (info?.CanSleep === false || info?.SupportsSleep === false) invalid('game-sleep-unavailable');
  if (!await listening(options, destination) || await status() !== 'Ready') invalid('game-no-longer-ready');
  await idle();
  proof.owned = true;
  note('manual-sleep-requested', item);
  await local('Core/Sleep', {}, async () => {
    for (let i = 0; i < 90; i++) {
      const state = await status();
      proof.polls++;
      if (state === 'Sleeping') {
        await idle();
        if (++proof.sleepingReads === 2) {
          proof.confirmed = true;
          return;
        }
      } else if (proof.sleepingReads || !['Ready', 'PreparingForSleep', 'Stopping', 'Stopped'].includes(state)) {
        invalid('manual-sleep-unexpected-state');
      }
      if (i < 89) await pause(1000);
    }
    invalid('manual-sleep-unconfirmed');
  });
  if (!proof.confirmed) invalid('manual-sleep-unconfirmed');
  note('manual-sleep-verified', item);
}

// Do not ping a sleeping Minecraft server. Check the same port through the
// authenticated manager even after an interrupted sleep request.
export async function confirmSleepClosed(options, destination, pause = delay) {
  const { local, result, note, item } = options;
  const proof = result.manualSleep;
  if (!proof?.owned || proof.closed) invalid('unconfirmed-sleep-endpoint');
  for (let i = 0; i < 15; i++) {
    const row = await local('Core/GetStatus');
    if (normalizeAppState(row.State ?? row.AppState ?? row.state ?? row.appState) !== 'Stopped') {
      invalid('manual-sleep-unexpected-state');
    }
    proof.closedReads++;
    if (!await listening(options, destination)) {
      proof.closed = true;
      note('sleep-port-released', item);
      return;
    }
    if (i < 14) await pause(1000);
  }
  invalid('sleep-port-still-active');
}
