// A one-shot label check for a verified, stopped template manager. Both
// writes use its immutable ID. Neither an arbitrary label nor a route can
// be supplied by a caller on the command line.
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { invalid } from './amp-evidence.mjs';
import { checkLabManager } from './amp-lab.mjs';
import { inventorySuspension } from './amp-lab-controls.mjs';

const properties = ['InstanceID', 'InstanceName', 'Module', 'IP', 'Port', 'SFTPPort',
  'Description', 'StartOnBoot', 'DaemonAutostart', 'Suspended', 'IsSuspended', 'ExcludeFromFirewall',
  'RunInContainer', 'ContainerMemory', 'ContainerSwap', 'MemoryPolicy', 'ContainerMaxCPU', 'ContainerCPUSet',
  'ContainerImage', 'WelcomeMessage', 'DisplayGroup', 'CustomMountBindings', 'ExtraContainerPackages',
  'IsMultiIPAware', 'UseHostModeNetwork'];
const normalized = value => String(value ?? '').trim().toLowerCase();
const op = 'ADSModule/UpdateInstanceInfo';

export async function checkLabLabel({ source, item, view, controller, note, execute, result, pause = delay }) {
  const { items, target, sourceSHA256 } = source;
  if (!/^[a-f0-9]{64}$/.test(sourceSHA256) || !items.includes(item) || items.length !== 2 ||
      items.some((peer, i) => peer.slot !== ['A', 'B'][i] ||
        !new RegExp('^MMLab[A-Z0-9]{4,10}' + peer.slot + '-[0-9a-f]{12}$').test(peer.friendly))) {
    invalid('unverified-lab-label');
  }
  const original = item.friendly;
  const fingerprint = createHash('sha256').update(JSON.stringify(['display-label', sourceSHA256, item.id])).digest('hex');
  const temporary = 'MMLabCheck' + item.slot + '-' + fingerprint.slice(0, 12);
  const protectedNames = [original, temporary].map(normalized);
  const summary = result.label = {};
  let baseline;
  const inspect = async () => {
    const current = await view();
    const name = current.all.find(({ row }) => normalized(row.InstanceID) === item.id)?.row.FriendlyName;
    if (name !== original && name !== temporary) invalid('unexpected-lab-label');
    const observed = items.map(peer => {
      const row = checkLabManager(current, peer === item ? { ...peer, friendly: name } : peer, target, false);
      if (inventorySuspension(row) !== false) invalid('unverified-lab-label-state');
      return Object.fromEntries(properties.map(field => [field, row[field]]));
    });
    if (current.all.some(({ row }) => protectedNames.includes(normalized(row.InstanceName)) ||
        (normalized(row.InstanceID) !== item.id && protectedNames.includes(normalized(row.FriendlyName))))) {
      invalid('lab-label-collision');
    }
    if (!baseline) baseline = structuredClone(observed);
    if (!isDeepStrictEqual(baseline, observed)) invalid('lab-label-settings-changed');
    return name;
  };
  const confirm = async expected => {
    // Poll inventory only. An acknowledgement never proves the new name.
    for (let n = 0; n < 6; n++) {
      if (await inspect() === expected) {
        if (await inspect() !== expected) invalid('unstable-lab-label');
        return;
      }
      if (n < 5) await pause(400);
    }
    invalid('lab-label-unconfirmed');
  };
  const change = name => controller(op, { InstanceId: item.id, FriendlyName: name, SaveOnly: true }, () => confirm(name));
  if (await inspect() !== original || await inspect() !== original) invalid('unexpected-lab-label');
  summary.ready = true;
  if (!execute) return;

  note('label-change-requested', item);
  try {
    await change(temporary);
    summary.changed = true;
    note('label-change-verified', item);
  } finally {
    // Even if the response was lost, revert an observed change once.
    // A foreign name, drift or stopped-state mismatch blocks all writes.
    let observed = await inspect();
    for (let n = 0; !summary.changed && observed === original && n < 5; n++) {
      await pause(400);
      observed = await inspect();
    }
    if (observed === temporary) {
      if (await inspect() !== temporary) invalid('unstable-lab-label');
      try { note('label-restore-requested', item); }
      finally { await change(original); }
      summary.restored = true;
      note('label-restore-verified', item);
    }
  }
  if (!summary.restored) invalid('lab-label-restoration-unconfirmed');
  return async () => {
    if (await inspect() !== original) invalid('unexpected-lab-label');
    summary.verified = true;
    note('label-persistence-verified', item);
  };
}
