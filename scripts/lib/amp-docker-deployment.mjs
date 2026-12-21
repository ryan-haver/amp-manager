import { randomBytes } from 'node:crypto';
import { isDeepStrictEqual as same } from 'node:util';
import { eventually, guid, requireProof as check } from './amp-docker-proof.mjs';

const tag = () => 'MM' + randomBytes(8).toString('hex');

// A returned task is only a receipt. Observe that exact ID reach the AMP
// completed state with a successful result before looking for side effects.
export async function completeTask(call, task, seconds = 30) {
  check(guid(task?.Id), 'task-id');
  const result = await eventually(async () => {
    const row = (await call('Core/GetTasks')).find(value => value.Id === task.Id);
    return row?.EndTime ? row : task.EndTime && task;
  }, seconds * 4);
  check(result.Status === true && result.State === 4, 'task-outcome');
  await eventually(async () => !(await call('Core/GetTasks')).some(row => row.Id === task.Id));
}

// ADS accounts for registered instances. An empty datastore can complete the
// task while continuing to return -1. Measure the sole populated datastore
// and require the same new, positive value on both independent read paths.
export async function measureUsage({ call, self }, initial) {
  const id = initial.Id;
  check(initial.Active === true && Number.isSafeInteger(id) && initial.CurrentUsageMB === -1, 'size-baseline');
  const verifyOwner = async () => {
    const instances = await call('ADSModule/GetDatastoreInstances', { datastoreId: id });
    check(instances.length === 1 && instances[0].InstanceID === self.InstanceID, 'size-ownership');
  };
  await verifyOwner();
  await completeTask(call, await call('ADSModule/RequestDatastoreSizeCalculation', { datastoreId: id }), 90);
  const stores = await call('ADSModule/GetDatastores');
  const detail = await call('ADSModule/GetDatastore', { id });
  await verifyOwner();
  check(stores.length === 1 && Number.isSafeInteger(detail.CurrentUsageMB) && detail.CurrentUsageMB > 0
    && [stores[0], detail].every(row => row.Id === id && row.Active === true
      && row.Directory === initial.Directory && row.CurrentUsageMB === detail.CurrentUsageMB), 'size-unconfirmed');
}

export async function datastores({ call, self }) {
  const stores = () => call('ADSModule/GetDatastores');
  const initial = await stores();
  check(initial.length === 1 && initial[0].Active === true && !(await call('Core/GetTasks')).length, 'busy');
  await measureUsage({ call, self }, initial[0]);
  const FriendlyName = tag(), Directory = '/home/amp/' + FriendlyName;
  const data = { FriendlyName, Directory, Description: 'Docker test', SoftLimitMB: 256,
    InstanceLimit: 1, Priority: 0, Active: true, Tags: [] };
  const owned = row => row.FriendlyName === FriendlyName && row.Directory === Directory
    && row.Id !== initial[0].Id && Number.isSafeInteger(row.Id);
  const verify = async id => {
    const rows = await stores();
    const current = await call('ADSModule/GetDatastore', { id });
    check(rows.length === 2 && rows.some(row => row.Id === initial[0].Id && row.Directory === initial[0].Directory)
      && owned(current) && current.Id === id && current.Active && current.InstanceLimit === 1, 'datastore-ownership');
    check(!(await call('ADSModule/GetDatastoreInstances', { datastoreId: id })).length, 'datastore-in-use');
    return current;
  };
  await call('ADSModule/AddDatastore', { newDatastore: data });
  const [added] = (await stores()).filter(owned);
  check(added, 'datastore-creation');
  const id = added.Id;
  try {
    await verify(id);
    const Description = 'Updated Docker test';
    await call('ADSModule/UpdateDatastore', { updatedDatastore: { ...data, Id: id, Description } });
    check((await verify(id)).Description === Description);
    await completeTask(call, await call('ADSModule/RepairDatastore', { id }));
    check((await verify(id)).Description === Description);
  } finally {
    await verify(id);
    check(!(await call('Core/GetTasks')).length, 'busy');
    await call('ADSModule/DeleteDatastore', { id });
    const final = await stores();
    check(final.length === 1 && final[0].Id === initial[0].Id && final[0].Directory === initial[0].Directory
      && final[0].Active === true, 'datastore-restore');
  }
}

export async function templates({ call }) {
  const read = () => call('ADSModule/GetDeploymentTemplates');
  const Name = tag(), NewName = Name + 'Copy', Description = 'Copy this description';
  check(!(await read()).length, 'nonempty-templates');
  await call('ADSModule/CreateDeploymentTemplate', { Name });
  const rows = await read(), [row] = rows;
  check(rows.length === 1 && row.Name === Name && Number.isSafeInteger(row.Id), 'template-creation');
  const { Id } = row;
  try {
    await call('ADSModule/UpdateDeploymentTemplate', { templateToUpdate: { ...row, Description } });
    const updated = await read();
    check(updated.length === 1 && updated[0].Id === Id && updated[0].Description === Description);
    await call('ADSModule/CloneTemplate', { Id, NewName });
    const copies = await read();
    const clone = copies.find(item => item.Name === NewName);
    check(copies.length === 2 && clone && Number.isSafeInteger(clone.Id) && clone.Id !== Id
      && clone.Description === Description, 'template-clone');
    await call('ADSModule/DeleteDeploymentTemplate', { Id: clone.Id });
  } finally {
    const left = await read();
    check(left.length === 1 && left[0].Id === Id && left[0].Name === Name, 'template-ownership');
    await call('ADSModule/DeleteDeploymentTemplate', { Id });
    check(!(await read()).length, 'template-restore');
  }
}

export async function target({ call, self }) {
  const GroupId = self.InstanceID;
  const read = async () => {
    const row = await call('ADSModule/GetGroup', { GroupId });
    check(row.InstanceId === GroupId && row.IsRemote === false && /^http:\/\/localhost:8080\/?$/.test(row.URL)
      && row.AvailableInstances.length === 1 && row.AvailableInstances[0].InstanceID === GroupId, 'local-only');
    return { Id: GroupId, FriendlyName: row.FriendlyName, Url: row.URL, Description: row.Description, Tags: row.Tags };
  };
  const original = await read();
  await call('ADSModule/RefreshGroup', { GroupId });
  check(same(original, await read()), 'refresh');
}

export async function refresh({ call, counts }) {
  const catalog = async () => {
    const apps = await call('ADSModule/GetSupportedApplications');
    const summaries = await call('ADSModule/GetSupportedAppSummaries');
    check(apps.some(app => app.ModuleName === 'Minecraft') && same(apps.map(a => a.Id), summaries.map(a => a.Id)),
      'application-catalog');
  };
  await catalog();
  check(!(await call('Core/GetTasks')).length, 'busy');
  await call('ADSModule/RefreshAppCache');
  await catalog();
  const before = (await counts()).catalog;
  check(before > 0, 'missing-template-cache');
  await call('ADSModule/RefreshRemoteConfigStores', { force: true });
  const tasks = await eventually(async () => {
    const now = await call('Core/GetTasks');
    return now.length && now;
  });
  check(tasks.length === 1 && /remote.*source|config|refresh|store/i.test(tasks[0].Name), 'refresh-job');
  // This task vanishes without a final task update. Observe a newly
  // populated checkout in this container and a consistent application list.
  await eventually(async () => {
    const active = await call('Core/GetTasks');
    check(active.every(row => row.Id === tasks[0].Id && row.Status !== false), 'refresh-task');
    return !active.length && (await counts()).catalog > before;
  }, 360);
  await catalog();
}

export async function themeStore({ call, inventory }) {
  const sources = () => call('StorePlugin/GetAvailableStores');
  const stores = await sources();
  const StoreName = 'AmpThemesStore';
  check(stores.length === 1 && stores[0].Id === StoreName && stores[0].Unavailable === false
    && stores[0].CanUpdate === false && !stores[0].CanUninstall, 'expected-fresh-theme-store');
  const store = (action, params) => call('StorePlugin/' + action, { StoreName, ...params });
  const selection = () => store('GetStoreFilterSelections');
  const filters = await selection();
  check(!Object.keys(filters).length, 'nonempty-filters');
  const keys = await store('GetStoreFilterKeys');
  for (const FilterKey of keys) check(Array.isArray(await store('GetStoreFilterValues', { FilterKey })));
  // This store accepts a per-user selection dictionary even with an empty catalog.
  try {
    const Filters = { Category: tag() };
    await store('SetStoreFilterSelections', { Filters });
    check(same(Filters, await selection()), 'filter-change');
    // This empty store exposes no keys. Query the selection that AMP just
    // persisted, and check that it has no values in the catalog.
    if (!keys.length) {
      const values = await store('GetStoreFilterValues', { FilterKey: 'Category' });
      check(Array.isArray(values) && values.length === 0 && same(Filters, await selection()), 'filter-values');
    }
  } finally {
    await store('SetStoreFilterSelections', { Filters: filters });
    check(same(filters, await selection()), 'filter-restore');
  }
  const pages = async () => {
    const categories = await store('GetStoreCategories');
    const page = { page: 1, pageSize: 3 };
    const results = await store('SearchStore', { SearchQuery: 'AMP', ...page });
    const listing = await store('GetStoreEntriesForCategory', { CategoryId: String(categories[0]?.Id ?? ''), ...page });
    for (const group of [results, listing]) check(group.Records.length <= 3);
  };
  await pages();
  await inventory();
  check(!(await call('Core/GetTasks')).length, 'busy');
  await completeTask(call, await store('UpdateStoreEntries'));
  await pages();
  const current = await sources();
  check(current.length === 1 && current[0].Id === StoreName && current[0].CanUpdate === false, 'store-change');
  await completeTask(call, await call('StorePlugin/UpdateEverything'));
  await pages();
}
