import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual as same } from 'node:util';
import { checkInterval } from './amp-lab-interval.mjs';
import { eventually, guid, object, populated, requireProof as check } from './amp-docker-proof.mjs';

const metric = 'Core.Monitoring.MetricsPollInterval';
const theme = 'Core.AMP.Theme';

export async function ready({ call, counts }) {
  // QuickStart can accept sign-ins while ADS is still cloning its template
  // repository. Wait for the local checkout and two consecutive idle samples.
  let previous;
  await eventually(async () => {
    const { catalog } = await counts();
    const idle = !(await call('Core/GetTasks')).length;
    const settled = idle && catalog > 0 && previous === catalog;
    previous = idle ? catalog : undefined;
    return settled;
  }, 240, 500);
}

export async function deploymentReads({ call, self }) {
  const instanceId = self.InstanceID;
  const target = await call('ADSModule/GetTargetInfo');
  check(Array.isArray(target.Datastores) && target.DeploysInContainers === false);
  const stores = await call('ADSModule/GetDatastores');
  const id = stores[0]?.Id;
  check(stores.length === 1 && Number.isSafeInteger(id) && stores[0].Active === true);
  check((await call('ADSModule/GetDatastore', { id })).Id === id);
  check((await call('ADSModule/GetDatastoreInstances', { datastoreId: id })).some(r => r.InstanceID === instanceId));
  for (const method of ['GetLocalInstances', 'GetInstanceStatuses']) {
    const rows = await call('ADSModule/' + method);
    check(rows.length === 1 && rows[0].InstanceID === instanceId && rows[0].Running);
  }
  check((await call('ADSModule/GetInstance', { InstanceId: instanceId })).InstanceID === instanceId);
  check((await call('ADSModule/GetGroup', { GroupId: instanceId })).InstanceId === instanceId);
  check((await call('ADSModule/GetApplicationEndpoints', { instanceId })).length);
  check(populated(await call('ADSModule/GetInstanceLiveSettings', { instanceId })));
  check((await call('ADSModule/GetInstanceNetworkInfo', { InstanceName: self.InstanceName })).length);
  check((await call('ADSModule/GetProvisionArguments', { ModuleName: 'Minecraft' })).length);
  check((await call('ADSModule/GetDeploymentTemplates')).length === 0);
  const sample = await call('ADSModule/GetProvisionFitness');
  check(sample === null || object(sample));
  for (const method of ['GetSupportedApplications', 'GetSupportedAppSummaries']) {
    check((await call('ADSModule/' + method)).length);
  }
}

export async function controllerReads({ call }) {
  for (const op of ['GetUpdateInfo', 'GetStatus', 'GetUpdates', 'GetDiagnosticsInfo',
    'GetStructuredDiagnostics', 'GetUserActionsSpec', 'GetSettingsSpec', 'GetScheduleData']) {
    check(populated(await call('Core/' + op)));
  }
  for (const op of ['GetProvisionSpec', 'GetPermissionsSpec', 'GetPortSummaries']) {
    check((await call('Core/' + op)).length);
  }
  check((await call('Core/GetAuditLogEntries', { Before: null, Count: 5 })).length <= 5);
  check(guid(await call('Core/GetNewGuid')));
  check(typeof await call('Core/AsyncTest') === 'string');
  check(!(await call('Core/GetTasks')).length && !Object.keys(await call('Core/GetUserList')).length);
  // The fresh installation has no connected game player. Only an explicit
  // null proves the absence of these generated IDs.
  for (let index = 0; index < 2; index++) check(await call('Core/GetUserInfo', { UID: randomUUID() }) === null);
  await call('FileManagerPlugin/Dummy');
}

export async function ownerReads({ call }) {
  check(await call('Core/CurrentSessionHasPermission', { PermissionNode: 'Core.Scheduler.ViewSchedule' }) === true);
  const username = 'LabOwner';
  const user = await call('Core/GetAMPUserInfo', { Username: username });
  check(user.Name === username && guid(user.ID));
  for (const [method, name] of [['GetAMPUsersSummary', 'Username'], ['GetAllAMPUserInfo', 'Name']]) {
    const users = await call('Core/' + method);
    check(users.length === 1 && users[0][name] === username && users[0].ID === user.ID);
  }
  const sessions = await call('Core/GetActiveAMPSessions');
  check(sessions.length === 1 && sessions[0].Username === username);
  check(!(await call('Core/GetAuthenticationRequirements', { username })).length);
  const ids = await call('Core/GetWebauthnCredentialIDs', { username });
  check(Array.isArray(ids.Ids) && !ids.Ids.length && !(await call('Core/GetWebauthnCredentialSummaries')).length);
  const roles = await call('Core/GetRoleData'), names = await call('Core/GetRoleIds');
  check(roles.length && roles.length === Object.keys(names).length);
  for (const { ID: RoleId, Name } of roles) {
    check(guid(RoleId) && names[RoleId] === Name);
    check((await call('Core/GetRole', { RoleId })).Name === Name);
    check(Array.isArray(await call('Core/GetAMPRolePermissions', { RoleId })));
  }
}

export async function settings({ call }) {
  const setting = async () => {
    const item = await call('Core/GetConfig', { node: metric });
    const rows = await call('Core/GetConfigs', { nodes: [metric] });
    check(!item.ReadOnly && !item.RequiresRestart && item.Node === metric && rows.length === 1
      && rows[0].Node === metric && item.CurrentValue === rows[0].CurrentValue);
    return item.CurrentValue;
  };
  const old = await setting();
  check(Number.isSafeInteger(old) && old === 1000);
  try {
    await call('Core/SetConfig', { node: metric, value: '1500' });
    check(await setting() === 1500);
  } finally {
    if ((await setting()) !== old) {
      check(await call('Core/SetConfigs', { data: { [metric]: String(old) } }) === true);
    }
    check(await setting() === old, 'setting-restore');
  }
}

export async function metadata({ call }) {
  const names = async () => Object.values(await call('Core/GetSettingsSpec')).flat().map(row => row.Node).sort();
  const choices = () => call('Core/GetSettingValues', { SettingNode: theme });
  const before = await names(), values = await choices();
  check(before.includes(theme) && populated(values));
  await call('Core/RefreshSettingValueList', { Node: theme });
  check(same(values, await choices()));
  await call('Core/RefreshSettingsSourceCache');
  check(same(before, await names()) && same(values, await choices()));
}

export async function intervals({ call, inventory }) {
  for (const exercise of ['taskplace', 'emptystamp']) {
    const result = {};
    await checkInterval({ item: {}, local: call, result, note() {}, stopped: inventory, exercise });
    check(result.intervalTrial.deleted);
  }
}

// AMP's own diagnostic task stays at 50% until an operator terminates it.
// Never issue a bulk dismissal against anything except the two fresh tasks.
export async function diagnosticTasks({ call, inventory }) {
  const read = () => call('Core/GetTasks');
  for (const [op, count] of [['CancelTask', 1], ['DismissTask', 1], ['DismissAllTasks', 2]]) {
    await inventory();
    check(!(await read()).length, 'busy');
    const owned = new Set();
    while (owned.size < count) {
      await call('Core/CreateTestTask');
      const rows = await read();
      const added = rows.filter(row => !owned.has(row.Id));
      check(rows.length === owned.size + 1 && added.length === 1 && guid(added[0].Id)
        && rows.every(row => row.IsCancellable === true && row.ProgressPercent === 50 && !row.EndTime), 'task-creation');
      owned.add(added[0].Id);
    }
    const active = await read();
    check(active.length === count && active.every(row => owned.has(row.Id)), 'task-identity');
    await call('Core/' + op, count === 2 ? {} : { TaskId: active[0].Id });
    await eventually(async () => {
      const now = await read();
      check(now.every(row => owned.has(row.Id)), 'unrelated-task');
      return now.length === 0;
    });
  }
}

// A local ADS also appears as its own instance. Exercise only that row on
// the new controller, before any manager exists. Use the immutable ID for an
// edit and verify both its original and temporary names in fresh inventory.
export async function instanceLabel({ call, inventory, self }) {
  const stable = row => [row.InstanceID, row.InstanceName, row.Module, row.IP, row.Port, row.SFTPPort,
    row.StartOnBoot, row.DaemonAutostart, row.Suspended, row.IsSuspended, row.Description,
    row.TargetID, row.TargetId, row.ExcludeFromFirewall, row.IsContainerInstance];
  await settleInstance(call);
  const original = await inventory();
  check(original.InstanceID === self.InstanceID && original.InstanceName === 'ADS01', 'controller-changed');
  const baseline = stable(original);
  const before = original.FriendlyName;
  const label = 'MMController' + randomUUID().split('-')[0];
  check(typeof before === 'string' && before.length && label !== before, 'initial-name');
  const read = async () => {
    const row = await inventory();
    check(same(stable(row), baseline) && [before, label].includes(row.FriendlyName), 'instance-changed');
    return row.FriendlyName;
  };
  const edit = async (expected, next) => {
    check(await read() === expected, 'label-precondition');
    await call('ADSModule/UpdateInstanceInfo', { InstanceId: self.InstanceID, FriendlyName: next, SaveOnly: true });
    await eventually(async () => await read() === next, 20, 400);
    await settleInstance(call);
    check(await read() === next, 'label-unstable');
  };
  try {
    await edit(before, label);
  } finally {
    if (await read() === label) await edit(label, before);
    check(await read() === before, 'label-restore');
  }
}

async function settleInstance(call) {
  let idle = false;
  await eventually(async () => {
    const rows = await call('Core/GetTasks');
    check(!rows.some(task => task.EndTime && task.Status === false), 'instance-task');
    const done = idle && rows.length === 0;
    idle = rows.length === 0;
    return done;
  }, 120, 500);
}
