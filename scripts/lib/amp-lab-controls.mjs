// Never hold a manager session across a controller-side setting change.
// AMP can invalidate that session even if the request returns success.
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { invalid } from './amp-evidence.mjs';
import { verifyStoppedWorld } from './amp-lab-world.mjs';

export const viewNode = 'MinecraftModule.Minecraft.ViewDistance';

export function inventorySuspension(row) {
  const fields = [row.Suspended, row.IsSuspended].filter(value => value != null);
  if (fields.length && fields.every(value => typeof value === 'boolean' && value === fields[0])) return fields[0];
}

// A setting change can invalidate the managed login. A fresh controller
// session may restore only the original lab value, never replay the change.
export function interruptedView(source, slot, read) {
  const refuse = () => invalid('unverified-view-interruption');
  try {
    const { history, saved } = read('adsview-' + slot);
    const events = history.trimEnd().split('\n').map(line => JSON.parse(line));
    const report = JSON.parse(saved), row = report.recheck, scope = 'lab-' + slot;
    const writes = report.checks.filter(c => c.operation === 'ADSModule/SetInstanceConfig');
    const retryLogin = report.managerAuthentication?.length === 2;
    const expectedSessions = retryLogin
      ? [{ scope, signedIn: true, logout: 'confirmed' }, { scope: scope + '-after', signedIn: true, logout: 'failed' }]
      : [{ scope, signedIn: true, logout: 'failed' }];
    const steps = ['start-requested', 'manager-started', 'persistence-verified', ...(retryLogin ? ['originals-verified'] : []),
      'manager-change-requested', 'result'];
    if (!isDeepStrictEqual(events.at(-1)?.report, report) ||
        !isDeepStrictEqual(events.map(e => e.event), steps) ||
        events.slice(0, -1).some(e => e.slot !== slot) ||
        report.mode !== 'execute' || report.requireFullCatalog !== true || report.success !== false || report.reportError ||
        !isDeepStrictEqual(report.authentication, { scope: 'controller', signedIn: true, logout: 'confirmed' }) ||
        !isDeepStrictEqual(report.managerAuthentication, expectedSessions) ||
        row.exercise !== 'adsview' || row.slot !== slot || row.sourceSHA256 !== source.sourceSHA256 ||
        !isDeepStrictEqual(row.gameProof, source.gameProof) || row.started !== true || row.stopped !== false ||
        row.persisted !== true || row.packageVerified !== true || row.worldVerified !== true ||
        row.managerControl?.initial !== true || Object.keys(row.managerControl).some(key => !['initial', 'readinessAttempts'].includes(key)) ||
        writes.length !== 1 || writes[0].ok !== false ||
        writes[0].scope !== 'controller' || writes[0].acknowledged !== true || writes[0].confirmed !== false ||
        report.checks.some(c => (c.scope !== 'controller' && !expectedSessions.some(entry => entry.scope === c.scope)) || c.skipped ||
          (c.scope !== 'controller' && !/^(?:Core\/(?:Login|Logout|GetModuleInfo|GetAPISpec|GetStatus|GetTasks|GetUserList|GetConfigs?)|FileManagerPlugin\/(?:GetDirectoryListing|ReadFileChunk|CalculateFileMD5Sum))$/.test(c.operation)))) refuse();
    const control = report.checks.filter(c => c.scope === 'controller' && !['Core/GetTasks', 'ADSModule/GetInstances'].includes(c.operation));
    if (!isDeepStrictEqual(control.map(c => c.operation), ['Core/Login', 'Core/GetModuleInfo', 'Core/GetAPISpec',
      'ADSModule/GetInstance', 'ADSModule/StartInstance', 'ADSModule/ManageInstance', 'ADSModule/SetInstanceConfig',
      ...(retryLogin ? ['ADSModule/ManageInstance'] : []), 'Core/Logout']) ||
      control[4].confirmed !== true || control.some(c => c !== writes[0] && !c.ok)) refuse();
    return createHash('sha256').update(JSON.stringify(report)).digest('hex');
  } catch { refuse(); }
}

async function readView({ local, stopped, lookup }) {
  await stopped();
  if (inventorySuspension(await lookup(true)) !== false || (await local('Core/GetTasks')).length ||
      Object.keys(await local('Core/GetUserList')).length) invalid('game-not-idle');
  const setting = await local('Core/GetConfig', { node: viewNode });
  if (setting?.Node !== viewNode || setting.ReadOnly === true ||
      ![4, 5, '4', '5'].includes(setting.CurrentValue)) invalid('unexpected-lab-setting');
  return Number(setting.CurrentValue);
}

export async function inspectManagerControl(options, after) {
  const { item, exercise, source, result, local, lookup, note } = options;
  if (!source.gameProof?.reload) invalid('invalid-game-evidence');
  if (exercise === 'recoverview') {
    if (!source.interruptedView || after) invalid('unverified-view-interruption');
    result.interruptedView = source.interruptedView;
    result.managerControl = {};
  } else if (inventorySuspension(await lookup(true)) !== false) {
    invalid('unverified-manager-state');
  } else if (!after) {
    await verifyStoppedWorld(options);
    if (exercise === 'adsview' && await readView(options) !== 4) invalid('unexpected-lab-setting');
    result.managerControl = { initial: true };
    return;
  }

  const status = result.managerControl;
  if (exercise !== 'adspause') {
    // The post-change login reads the actual manager value before writing.
    // Never repeat the controller action. Refuse unrelated or invalid values.
    status.changed = (await readView(options)) === 5;
    if (status.changed) {
      // A failed local journal must not strand the verified temporary value.
      try { note('manager-restore-requested', item); }
      finally {
        await local('Core/SetConfig', { node: viewNode, value: '4' }, async () => {
          if (await readView(options) !== 4) invalid('manager-restore-unconfirmed');
        });
      }
    }
    if (await readView(options) !== 4) invalid('manager-restore-unconfirmed');
    status.restored = true;
    note('manager-restore-verified', item);
  }
  await verifyStoppedWorld(options);
  status.reverified = true;
  note('manager-control-verified', item);
}

export async function applyManagerControl({ item, lookup, result, note, controller, verifyAgain }) {
  const status = result.managerControl;
  const InstanceName = item.name;
  if (!status?.initial || inventorySuspension(await lookup(true)) !== false) invalid('unverified-manager-state');
  note('manager-change-requested', item);
  if (result.exercise === 'adsview') {
    let attempted = false;
    try {
      await controller('ADSModule/SetInstanceConfig', { InstanceName, SettingNode: viewNode, Value: '5' }, async () => {
        attempted = true;
        await verifyAgain();
        if (!status.changed || !status.restored || !status.reverified) invalid('manager-change-unconfirmed');
      });
    } finally {
      // A lost acknowledgement can still leave the change applied.
      if (!attempted) await verifyAgain();
    }
    return;
  }
  if (result.exercise !== 'adspause') invalid('invalid-command-options');

  const suspended = async () => {
    const value = inventorySuspension(await lookup());
    if (value === undefined) invalid('unverified-manager-state');
    return value;
  };
  const observe = async wanted => {
    for (let attempt = 0; attempt <= 20; attempt++) {
      if ((await suspended()) === wanted) return true;
      if (attempt < 20) await delay(250);
    }
    return false;
  };
  const apply = async Suspended => {
    await controller('ADSModule/SetInstanceSuspended', { InstanceName, Suspended }, async () => {
      if (!await observe(Suspended)) invalid(Suspended ? 'manager-change-unconfirmed' : 'manager-restore-unconfirmed');
      status[Suspended ? 'changed' : 'restored'] = true;
      note(Suspended ? 'manager-change-verified' : 'manager-restore-verified', item);
    });
  };
  try {
    await apply(true);
  } finally {
    // Include the final state read in the recovery decision. AMP can finish
    // a delayed suspension just as the recovery poll window expires.
    if (status.changed || await observe(true) || await suspended()) {
      if (!await suspended()) invalid('manager-state-changed');
      try {
        try { note('manager-restore-requested', item); }
        finally { await apply(false); }
      } finally {
        // The controller can complete the unsuspension even if its response
        // is lost. Recheck the same manager without repeating the request.
        if (status.restored || await observe(false)) await verifyAgain();
      }
    } else await verifyAgain();
  }
  if (!status.restored || !status.reverified) invalid('manager-restore-unconfirmed');
}
