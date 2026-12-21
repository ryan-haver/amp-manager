// One local ADS and, at most, one newly allocated Minecraft manager. No
// fallback to shared instances, credentials, hosts or provisioning methods.
import { randomBytes, randomUUID } from 'node:crypto';
import { ownerReads, ready } from './amp-docker-controller.mjs';
import { completeTask } from './amp-docker-deployment.mjs';
import { eventCheck } from './amp-docker-notifications.mjs';
import { manageGame } from './amp-docker-game.mjs';
import { checkInventory, eventually, exerciseController, requireProof as check, version } from './amp-docker-proof.mjs';
import { checkLabManager, inventory as parseFleet, validateLabDetail } from './amp-lab.mjs';

const loopback = '127.0.0.1';
const grades = ['Standard', 'Professional', 'Advanced', 'Enterprise'];

export function runtimeKey(value) {
  check(typeof value === 'string' && /^[a-zA-Z0-9-]{16,128}$/.test(value), 'invalid-runtime-input');
  return value;
}

export async function activate({ call, inventory }, key) {
  await inventory();
  check(!(await call('Core/GetTasks')).length, 'before-activation');
  const LicenceKey = runtimeKey(key);
  const request = async QueryOnly => {
    const reply = await call('Core/ActivateAMPLicence', { LicenceKey, QueryOnly });
    const grade = reply?.Result?.GradeName;
    check(reply?.Status === true && grades.includes(grade), 'runtime-edition');
    return grade;
  };
  // A Developer entitlement alone cannot activate a new game manager.
  const grade = await request(true);
  await inventory();
  check(await request(false) === grade, 'activation-unconfirmed');
  const data = { 'ADSModule.Defaults.NewInstanceKey': LicenceKey, 'ADSModule.Network.DefaultIPBinding': loopback };
  check(await call('Core/SetConfigs', { data }) === true, 'defaults-unconfirmed');
  const node = 'ADSModule.Network.DefaultIPBinding';
  const config = await call('Core/GetConfig', { node });
  check(config.Node === node && config.CurrentValue === loopback, 'binding');
  await inventory();
  return grade;
}

export function ownedManager(rows, controllerId, item) {
  check(rows.length === 1 && rows[0]?.AvailableInstances?.length === 2, 'unexpected-fleet');
  const group = rows[0];
  const self = group.AvailableInstances.filter(row => row.InstanceID === controllerId);
  checkInventory({ InstanceId: controllerId, AMPVersion: version, ModuleName: 'ADSModule' },
    [{ ...group, AvailableInstances: self }]);
  check(item.id !== controllerId && !group.Disabled, 'target');
  const instance = checkLabManager(parseFleet(rows), item, controllerId);
  check(instance.FriendlyName === item.name && instance.IsContainerInstance === false
    && instance.Port === item.port && instance.IP === loopback, 'manager-identity');
  return instance;
}

export async function provision({ call, inventory, self }, { manager, acceptEula }) {
  const target = self.InstanceID;
  const info = { InstanceId: target, ModuleName: 'ADSModule', AMPVersion: version };
  const item = Object.freeze({ id: randomUUID(), name: 'MMDocker' + randomBytes(4).toString('hex'),
    slot: 'A', port: 8284, binding: loopback });
  const fleet = () => call('ADSModule/GetInstances');
  const idle = () => eventually(async () => !(await call('Core/GetTasks')).length, 180, 500);
  await idle();
  await inventory();
  const stores = await call('ADSModule/GetDatastores');
  check(stores.length === 1 && stores[0].Active === true && Number.isSafeInteger(stores[0].Id), 'datastore');
  const before = await fleet();
  checkInventory(info, before);
  const view = parseFleet(before);
  check(view.capacity.get(target) === 'accepted' && !view.ports.get(target).has(item.port), 'capacity');

  try {
    const created = await call('ADSModule/CreateInstance', {
      TargetADSInstance: target, NewInstanceId: item.id, Module: 'Minecraft',
      InstanceName: item.name, FriendlyName: item.name, IPBinding: loopback, PortNumber: item.port,
      AdminUsername: null, AdminPassword: null, ProvisionSettings: {}, AutoConfigure: false,
      PostCreate: 0, StartOnBoot: false, TargetDatastore: stores[0].Id,
    });
    check(created?.Status === true, 'creation-response');
  } catch {
    // Resolve only whether there is immediate inventory evidence. Do not
    // reissue creation, try another API, or touch a partially created row.
    const after = await fleet();
    checkInventory(info, after);
    check(!(await call('Core/GetTasks')).length, 'creation-pending');
    check(false, 'creation-unconfirmed');
  }

  const current = async () => ownedManager(await fleet(), target, item);
  const requireState = async running => check((await current()).Running === running, 'manager-state');
  const wait = running => eventually(async () => (await current()).Running === running, 180, 500);
  await eventually(async () => {
    const rows = await fleet();
    if (rows[0]?.AvailableInstances?.length === 1) {
      checkInventory(info, rows);
      return false;
    }
    return ownedManager(rows, target, item);
  }, 240, 500);
  await idle();
  const detail = () => call('ADSModule/GetInstance', { InstanceId: item.id });
  validateLabDetail(await detail(), item, target);
  const InstanceName = item.name;
  if (!(await current()).Running) {
    await requireState(false);
    await call('ADSModule/StartInstance', { InstanceName });
    await wait(true);
  }
  const proof = await manageGame({ item, call, manager, running: () => requireState(true), acceptEula });
  // manageGame returns only after verifying idle, no players and logout.
  await requireState(true);
  await call('ADSModule/StopInstance', { InstanceName });
  await wait(false);
  await idle();
  validateLabDetail(await detail(), item, target);
  await requireState(false);
  await completeTask(call, await call('ADSModule/DeleteInstance', { InstanceName }), 90);
  await eventually(async () => {
    const rows = await fleet();
    if (rows[0]?.AvailableInstances?.length === 2) {
      check(ownedManager(rows, target, item).Running === false, 'deletion-state');
      return false;
    }
    return checkInventory(info, rows);
  });
  await inventory();
  const remaining = await call('ADSModule/GetLocalInstances');
  check(remaining.length === 1 && remaining[0].InstanceID === target && remaining[0].Running, 'deletion');
  return proof;
}

export async function licensedSuite({ client, manager, counts, installJava }, key, acceptEula) {
  let grade, game;
  const cases = {
    ready, ownerReads,
    runtime: async context => {
      if (acceptEula === true) await installJava();
      grade = await activate(context, key);
    },
    minecraft: async context => { game = await provision(context, { manager, acceptEula }); },
    event: context => eventCheck(counts, grades.indexOf(grade) >= 1)(context),
  };
  const controller = await exerciseController(client, cases, counts);
  return { ...controller, game };
}
