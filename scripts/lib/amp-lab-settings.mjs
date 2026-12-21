// Refresh source metadata only on a previously installed, stopped game.
// Keep settings values and trigger definitions in memory for comparison.
// The receipt certifies the API call and the post-refresh reads, not an
// internal cache eviction that the provider does not expose.
import { isDeepStrictEqual } from 'node:util';
import { verifyStoppedWorld } from './amp-lab-world.mjs';
import { compareScheduleSource } from './amp-lab-schedule.mjs';
import { invalid } from './amp-evidence.mjs';

const releaseNode = 'MinecraftModule.Minecraft.SpecificVersion';

async function snapshot(local, version, shape) {
  const all = Object.values(await local('Core/GetSettingsSpec')).flat();
  const available = all.filter(row => typeof row?.Node === 'string' && row.Node.length);
  const release = available.filter(row => row.Node === releaseNode);
  if (available.length !== all.length || release.length !== 1) invalid('incomplete-settings-source');
  if (release[0].CurrentValue !== version + ' (release)') invalid('settings-release-mismatch');
  const names = available.map(row => row.Node).sort();
  const triggers = compareScheduleSource(await local('Core/GetScheduleData'), shape);
  return { names, triggers };
}

export async function refreshSettingsCache(options) {
  const { item, note, stopped, local, result, source } = options;
  if (!/^\d+\.\d+(?:\.\d+)?$/.test(source.version)) invalid('game-version-unconfirmed');
  await verifyStoppedWorld(options);
  const state = result.settingsCache = { schedule: {} };
  const before = await snapshot(local, source.version, state.schedule);
  state.before = before.names.length;
  await stopped();
  if ((await local('Core/GetTasks')).length || Object.keys(await local('Core/GetUserList')).length) invalid('game-not-idle');
  note('settings-refresh-requested', item);
  await local('Core/RefreshSettingsSourceCache', {}, async () => {
    await stopped();
    if ((await local('Core/GetTasks')).length || Object.keys(await local('Core/GetUserList')).length) invalid('game-not-idle');
    const shape = {};
    const after = await snapshot(local, source.version, shape);
    state.after = after.names.length;
    if (!isDeepStrictEqual(before.names, after.names)) invalid('settings-source-mismatch');
    if (!isDeepStrictEqual(before.triggers, after.triggers) ||
        !isDeepStrictEqual(state.schedule, shape)) invalid('schedule-inventory-changed');
    state.schedulesIntact = true;
    await verifyStoppedWorld(options);
    state.retained = true;
  });
  state.refreshed = true;
  note('settings-source-verified', item);
}
