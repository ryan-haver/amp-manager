import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { gameManager, gameSpec } from "./docker-game-fixture.js";
import { markerZip } from "./lab-zip-fixture.js";

const controllerPath = "../../../scripts/lib/amp-docker-controller.mjs";
const deploymentPath = "../../../scripts/lib/amp-docker-deployment.mjs";
const filesPath = "../../../scripts/lib/amp-docker-files.mjs";
const gamePath = "../../../scripts/lib/amp-docker-game.mjs";
const identitiesPath = "../../../scripts/lib/amp-docker-identities.mjs";
const notificationsPath = "../../../scripts/lib/amp-docker-notifications.mjs";
const proofPath = "../../../scripts/lib/amp-docker-proof.mjs";
const runtimePath = "../../../scripts/lib/amp-docker-runtime.mjs";

const controllerMod = await import(controllerPath);
const deploymentMod = await import(deploymentPath);
const filesMod = await import(filesPath);
const gameMod = await import(gamePath);
const identitiesMod = await import(identitiesPath);
const notificationsMod = await import(notificationsPath);
const proofMod = await import(proofPath);
const runtimeMod = await import(runtimePath);

const spec = JSON.parse(readFileSync(new URL("../spec/2.8.0.8-controller.json", import.meta.url), "utf8"));
const b64 = (text: string) => Buffer.from(text, "utf8").toString("base64");
type Data = Record<string, any>;

describe("amp-docker-controller coverage", () => {
  it("exercises ready, deploymentReads, controllerReads, ownerReads, settings, metadata, intervals and diagnosticTasks", async () => {
    const id = randomUUID();
    const roleId = randomUUID();
    const self = { InstanceID: id, InstanceName: "ADS01", FriendlyName: "Docker ADS", Module: "ADS",
      IP: "127.0.0.1", Port: 8080, Running: true, IsContainerInstance: false };

    // ready: transitions from busy -> catalog=1 -> catalog=2 -> catalog=2 (settled)
    let readyStep = 0;
    const catalogs = [0, 1, 2, 2];
    await controllerMod.ready({
      counts: async () => ({ catalog: catalogs[Math.min(readyStep, catalogs.length - 1)] }),
      call: async (op: string) => {
        expect(op).toBe("Core/GetTasks");
        return readyStep++ === 0 ? [{ Id: randomUUID() }] : [];
      },
    });
    expect(readyStep).toBe(4);

    // deploymentReads with both null and object GetProvisionFitness
    for (const fitness of [null, { Score: 1 }]) {
      await controllerMod.deploymentReads({
        self,
        call: async (op: string) => {
          switch (op) {
            case "ADSModule/GetTargetInfo": return { Datastores: [], DeploysInContainers: false };
            case "ADSModule/GetDatastores": return [{ Id: 1, Active: true }];
            case "ADSModule/GetDatastore": return { Id: 1 };
            case "ADSModule/GetDatastoreInstances": return [{ InstanceID: id }];
            case "ADSModule/GetLocalInstances":
            case "ADSModule/GetInstanceStatuses": return [{ InstanceID: id, Running: true }];
            case "ADSModule/GetInstance": return { InstanceID: id };
            case "ADSModule/GetGroup": return { InstanceId: id };
            case "ADSModule/GetApplicationEndpoints":
            case "ADSModule/GetInstanceNetworkInfo":
            case "ADSModule/GetProvisionArguments":
            case "ADSModule/GetSupportedApplications":
            case "ADSModule/GetSupportedAppSummaries": return [{ Id: 1 }];
            case "ADSModule/GetInstanceLiveSettings": return { a: "1" };
            case "ADSModule/GetDeploymentTemplates": return [];
            case "ADSModule/GetProvisionFitness": return fitness;
            default: throw new Error(op);
          }
        },
      });
    }

    // controllerReads
    await controllerMod.controllerReads({
      call: async (op: string) => {
        switch (op) {
          case "Core/GetUpdateInfo":
          case "Core/GetStatus":
          case "Core/GetUpdates":
          case "Core/GetDiagnosticsInfo":
          case "Core/GetStructuredDiagnostics":
          case "Core/GetUserActionsSpec":
          case "Core/GetSettingsSpec":
          case "Core/GetScheduleData": return { ok: true };
          case "Core/GetProvisionSpec":
          case "Core/GetPermissionsSpec":
          case "Core/GetPortSummaries": return [{}];
          case "Core/GetAuditLogEntries": return [];
          case "Core/GetNewGuid": return randomUUID();
          case "Core/AsyncTest": return "ok";
          case "Core/GetTasks": return [];
          case "Core/GetUserList": return {};
          case "Core/GetUserInfo": return null;
          case "FileManagerPlugin/Dummy": return undefined;
          default: throw new Error(op);
        }
      },
    });

    // ownerReads
    const ownerId = randomUUID();
    await controllerMod.ownerReads({
      call: async (op: string) => {
        switch (op) {
          case "Core/CurrentSessionHasPermission": return true;
          case "Core/GetAMPUserInfo": return { Name: "LabOwner", ID: ownerId };
          case "Core/GetAMPUsersSummary": return [{ Username: "LabOwner", ID: ownerId }];
          case "Core/GetAllAMPUserInfo": return [{ Name: "LabOwner", ID: ownerId }];
          case "Core/GetActiveAMPSessions": return [{ Username: "LabOwner" }];
          case "Core/GetAuthenticationRequirements": return [];
          case "Core/GetWebauthnCredentialIDs": return { Ids: [] };
          case "Core/GetWebauthnCredentialSummaries": return [];
          case "Core/GetRoleData": return [{ ID: roleId, Name: "Super Admins" }];
          case "Core/GetRoleIds": return { [roleId]: "Super Admins" };
          case "Core/GetRole": return { Name: "Super Admins" };
          case "Core/GetAMPRolePermissions": return [];
          default: throw new Error(op);
        }
      },
    });

    // settings (normal + already-restored branch when SetConfig throws before mutation)
    let metricValue = 1000;
    const settingsCall = (failSet = false) => async (op: string, args?: Data) => {
      switch (op) {
        case "Core/GetConfig": return { Node: args!.node, ReadOnly: false, RequiresRestart: false, CurrentValue: metricValue };
        case "Core/GetConfigs": return [{ Node: args!.nodes[0], CurrentValue: metricValue }];
        case "Core/SetConfig":
          if (failSet) throw new Error("fail");
          metricValue = Number(args!.value);
          return { Status: true };
        case "Core/SetConfigs":
          metricValue = Number(Object.values(args!.data)[0]);
          return true;
        default: throw new Error(op);
      }
    };
    await controllerMod.settings({ call: settingsCall(false) });
    expect(metricValue).toBe(1000);
    await expect(controllerMod.settings({ call: settingsCall(true) })).rejects.toThrow("fail");

    // metadata
    await controllerMod.metadata({
      call: async (op: string) => {
        switch (op) {
          case "Core/GetSettingsSpec": return { Core: [{ Node: "Core.AMP.Theme" }] };
          case "Core/GetSettingValues": return { default: "Default" };
          case "Core/RefreshSettingValueList":
          case "Core/RefreshSettingsSourceCache": return { Status: true };
          default: throw new Error(op);
        }
      },
    });

    // intervals (exercises taskplace and emptystamp)
    let triggers: Data[] = [];
    const baseSpec = {
      AvailableTriggers: [],
      AvailableMethods: [{ Id: "Event.CommonCorePlugin.Wait", Name: "Wait", ParameterSpecs: [{ Name: "Seconds", ValueType: "Int32" }] }],
    };
    const cloneTriggers = () => structuredClone(triggers);
    await controllerMod.intervals({
      inventory: async () => self,
      call: async (op: string, args: Data = {}, verify?: (v: unknown) => Promise<void>) => {
        let reply: unknown = { Status: true };
        switch (op) {
          case "Core/GetTasks": reply = []; break;
          case "Core/GetUserList": reply = {}; break;
          case "Core/GetScheduleData": reply = { ...baseSpec, PopulatedTriggers: cloneTriggers() }; break;
          case "Core/AddIntervalTrigger": {
            const triggerId = randomUUID();
            triggers.push({ Id: triggerId, Description: args.description, EnabledState: 0, Tasks: [], LastRun: null,
              TriggerType: "TimeIntervalTrigger", Months: args.months, Days: args.days, Hours: args.hours,
              Minutes: args.minutes, DaysOfMonth: args.daysOfMonth });
            break;
          }
          case "Core/GetTimeIntervalTrigger": {
            const t = triggers.find(x => x.Id === args.Id);
            reply = structuredClone(t);
            break;
          }
          case "Core/SetTriggerEnabled": {
            const t = triggers.find(x => x.Id === args.Id)!;
            t.EnabledState = args.Enabled ? 1 : 0;
            break;
          }
          case "Core/EditIntervalTrigger": {
            const t = triggers.find(x => x.Id === args.Id)!;
            t.Description = args.description;
            break;
          }
          case "Core/AddTask": {
            const t = triggers.find(x => x.Id === args.TriggerID)!;
            t.Tasks.push({ Id: randomUUID(), TaskMethodName: args.MethodID, ParameterMapping: { ...args.ParameterMapping },
              Order: t.Tasks.length * 10 });
            break;
          }
          case "Core/EditTask": {
            const t = triggers.find(x => x.Id === args.TriggerID)!;
            const task = t.Tasks.find((x: Data) => x.Id === args.TaskID)!;
            task.ParameterMapping = { ...args.ParameterMapping };
            break;
          }
          case "Core/ChangeTaskOrder": {
            const t = triggers.find(x => x.Id === args.TriggerID)!;
            const idx = t.Tasks.findIndex((x: Data) => x.Id === args.TaskID);
            const [moved] = t.Tasks.splice(idx, 1);
            t.Tasks.splice(args.NewOrder, 0, moved);
            t.Tasks.forEach((x: Data, i: number) => { x.Order = i * 10; });
            break;
          }
          case "Core/DeleteTask": {
            const t = triggers.find(x => x.Id === args.TriggerID)!;
            t.Tasks = t.Tasks.filter((x: Data) => x.Id !== args.TaskID);
            break;
          }
          case "Core/RunEventTriggerImmediately": {
            const t = triggers.find(x => x.Id === args.triggerId)!;
            t.LastRun = new Date().toISOString();
            break;
          }
          case "Core/DeleteTrigger": {
            triggers = triggers.filter(x => x.Id !== args.TriggerID);
            break;
          }
          default: throw new Error(op);
        }
        if (verify) await verify(reply);
        return reply;
      },
    });

    // diagnosticTasks
    let tasks: Data[] = [];
    let pendingCancelId: string | undefined;
    await controllerMod.diagnosticTasks({
      inventory: async () => self,
      call: async (op: string, args: Data = {}) => {
        switch (op) {
          case "Core/GetTasks": {
            const snap = structuredClone(tasks);
            if (pendingCancelId) {
              tasks = tasks.filter(t => t.Id !== pendingCancelId);
              pendingCancelId = undefined;
            }
            return snap;
          }
          case "Core/CreateTestTask":
            tasks.push({ Id: randomUUID(), IsCancellable: true, ProgressPercent: 50, EndTime: null });
            return undefined;
          case "Core/CancelTask":
            pendingCancelId = args.TaskId;
            return { Status: true };
          case "Core/DismissTask":
            tasks = tasks.filter(t => t.Id !== args.TaskId);
            return { Status: true };
          case "Core/DismissAllTasks":
            tasks = [];
            return { Status: true };
          default: throw new Error(op);
        }
      },
    });
  });
});

describe("amp-docker-deployment coverage", () => {
  it("exercises completeTask polling, datastores, templates, target, refresh and themeStore", async () => {
    const id = randomUUID();
    const self = { InstanceID: id, InstanceName: "ADS01", FriendlyName: "Docker ADS", Port: 8080 };

    // completeTask: polls once while pending, sees EndTime, then waits for removal
    const pendingTaskId = randomUUID();
    let poll = 0;
    await deploymentMod.completeTask(async (op: string) => {
      expect(op).toBe("Core/GetTasks");
      poll++;
      if (poll === 1) return [{ Id: pendingTaskId, EndTime: null, Status: false, State: 2 }];
      if (poll === 2) return [{ Id: pendingTaskId, EndTime: "done", Status: true, State: 4 }];
      if (poll === 3) return [{ Id: pendingTaskId, EndTime: "done", Status: true, State: 4 }];
      return [];
    }, { Id: pendingTaskId });
    expect(poll).toBe(4);

    // datastores
    const stores: Data[] = [{ Id: 1, FriendlyName: "Default", Directory: "/home/amp/default", Active: true, CurrentUsageMB: -1 }];
    let nextId = 2;
    await deploymentMod.datastores({
      self,
      call: async (op: string, args: Data = {}) => {
        switch (op) {
          case "Core/GetTasks": return [];
          case "ADSModule/GetDatastores": return structuredClone(stores);
          case "ADSModule/GetDatastore": return structuredClone(stores.find(s => s.Id === args.id));
          case "ADSModule/GetDatastoreInstances": return args.datastoreId === 1 ? [{ InstanceID: id }] : [];
          case "ADSModule/RequestDatastoreSizeCalculation":
            stores[0].CurrentUsageMB = 128;
            return { Id: randomUUID(), EndTime: "done", Status: true, State: 4 };
          case "ADSModule/AddDatastore":
            stores.push({ ...args.newDatastore, Id: nextId++ });
            return { Status: true };
          case "ADSModule/UpdateDatastore": {
            const idx = stores.findIndex(s => s.Id === args.updatedDatastore.Id);
            stores[idx] = { ...args.updatedDatastore };
            return { Status: true };
          }
          case "ADSModule/RepairDatastore":
            return { Id: randomUUID(), EndTime: "done", Status: true, State: 4 };
          case "ADSModule/DeleteDatastore": {
            const idx = stores.findIndex(s => s.Id === args.id);
            stores.splice(idx, 1);
            return { Status: true };
          }
          default: throw new Error(op);
        }
      },
    });
    expect(stores).toHaveLength(1);

    // templates
    const tpls: Data[] = [];
    let tplId = 10;
    await deploymentMod.templates({
      call: async (op: string, args: Data = {}) => {
        switch (op) {
          case "ADSModule/GetDeploymentTemplates": return structuredClone(tpls);
          case "ADSModule/CreateDeploymentTemplate":
            tpls.push({ Id: tplId++, Name: args.Name, Description: "" });
            return { Status: true };
          case "ADSModule/UpdateDeploymentTemplate": {
            const idx = tpls.findIndex(t => t.Id === args.templateToUpdate.Id);
            tpls[idx] = { ...args.templateToUpdate };
            return { Status: true };
          }
          case "ADSModule/CloneTemplate": {
            const src = tpls.find(t => t.Id === args.Id)!;
            tpls.push({ ...src, Id: tplId++, Name: args.NewName });
            return { Status: true };
          }
          case "ADSModule/DeleteDeploymentTemplate": {
            const idx = tpls.findIndex(t => t.Id === args.Id);
            tpls.splice(idx, 1);
            return { Status: true };
          }
          default: throw new Error(op);
        }
      },
    });
    expect(tpls).toHaveLength(0);

    // target
    await deploymentMod.target({
      self,
      call: async (op: string) => {
        if (op === "ADSModule/GetGroup") {
          return { InstanceId: id, IsRemote: false, URL: "http://localhost:8080/", FriendlyName: "Local",
            Description: "", Tags: [], AvailableInstances: [{ InstanceID: id }] };
        }
        if (op === "ADSModule/RefreshGroup") return { Status: true };
        throw new Error(op);
      },
    });

    // refresh
    let catalogCount = 5;
    let refreshPoll = 0;
    const refreshTaskId = randomUUID();
    await deploymentMod.refresh({
      counts: async () => ({ catalog: catalogCount }),
      call: async (op: string) => {
        switch (op) {
          case "ADSModule/GetSupportedApplications": return [{ Id: 1, ModuleName: "Minecraft" }];
          case "ADSModule/GetSupportedAppSummaries": return [{ Id: 1 }];
          case "ADSModule/RefreshAppCache": return undefined;
          case "ADSModule/RefreshRemoteConfigStores": refreshPoll = 1; return undefined;
          case "Core/GetTasks":
            if (refreshPoll === 0) return [];
            if (refreshPoll === 1) { refreshPoll = 2; return [{ Id: refreshTaskId, Name: "Refresh remote config stores", Status: true }]; }
            if (refreshPoll === 2) { refreshPoll = 3; return [{ Id: refreshTaskId, Name: "Refresh remote config stores", Status: true }]; }
            catalogCount = 6;
            return [];
          default: throw new Error(op);
        }
      },
    });

    // themeStore (both empty keys/categories and populated keys/categories)
    for (const populatedKeys of [false, true]) {
      let filters: Data = {};
      await deploymentMod.themeStore({
        inventory: async () => self,
        call: async (op: string, args: Data = {}) => {
          switch (op) {
            case "StorePlugin/GetAvailableStores":
              return [{ Id: "AmpThemesStore", Unavailable: false, CanUpdate: false, CanUninstall: false }];
            case "StorePlugin/GetStoreFilterSelections": return structuredClone(filters);
            case "StorePlugin/GetStoreFilterKeys": return populatedKeys ? ["Category"] : [];
            case "StorePlugin/GetStoreFilterValues": return populatedKeys ? ["Dark"] : [];
            case "StorePlugin/SetStoreFilterSelections": filters = structuredClone(args.Filters); return { Status: true };
            case "StorePlugin/GetStoreCategories": return populatedKeys ? [{ Id: "themes" }] : [];
            case "StorePlugin/SearchStore":
            case "StorePlugin/GetStoreEntriesForCategory": return { Records: [] };
            case "StorePlugin/UpdateStoreEntries":
            case "StorePlugin/UpdateEverything": return { Id: randomUUID(), EndTime: "done", Status: true, State: 4 };
            case "Core/GetTasks": return [];
            default: throw new Error(op);
          }
        },
      });
    }
  });
});

describe("amp-docker-files coverage", () => {
  it.each([false, true])("exercises fileChecks with appendApplied=%s", async appendApplied => {
    const files = new Map<string, Buffer>();
    const dirs = new Set<string>([".trash"]);
    const partials = new Map<string, Buffer>();
    const excluded = new Set<string>();
    const unconfirmed = vi.fn();
    let fileCount = 0;

    const listDir = (dir: string) => {
      const prefix = dir ? dir + "/" : "";
      const entries: Data[] = [];
      const seenDirs = new Set<string>();
      for (const [k, v] of files) {
        if (!k.startsWith(prefix)) continue;
        const rest = k.slice(prefix.length);
        if (!rest.includes("/")) entries.push({ Filename: rest, SizeBytes: v.length, IsDirectory: false,
          ...(excluded.has(k) ? { IsExcludedFromBackups: true } : {}) });
        else seenDirs.add(rest.split("/")[0]);
      }
      for (const d of dirs) {
        if (!d.startsWith(prefix) || d === dir) continue;
        const rest = d.slice(prefix.length);
        if (rest && !rest.includes("/")) seenDirs.add(rest);
      }
      for (const name of seenDirs) entries.push({ Filename: name, SizeBytes: 0, IsDirectory: true });
      return entries;
    };

    const call = async (op: string, args: Data = {}, verify?: (v: unknown) => Promise<void>) => {
      let reply: unknown = { Status: true };
      switch (op) {
        case "Core/GetTasks": reply = []; break;
        case "Core/GetUserList": reply = {}; break;
        case "FileManagerPlugin/GetDirectoryListing": reply = listDir(args.Dir); break;
        case "FileManagerPlugin/CreateDirectory": dirs.add(args.NewPath); break;
        case "FileManagerPlugin/WriteFileChunk": {
          const chunk = Buffer.from(args.Data, "base64");
          const prev = partials.get(args.Filename) ?? Buffer.alloc(0);
          const merged = Buffer.alloc(Math.max(prev.length, args.Offset + chunk.length));
          prev.copy(merged);
          chunk.copy(merged, args.Offset);
          if (args.FinalChunk) {
            files.set(args.Filename, merged);
            partials.delete(args.Filename);
            files.delete(args.Filename + ".partial");
          } else {
            partials.set(args.Filename, merged);
            files.set(args.Filename + ".partial", merged);
          }
          break;
        }
        case "FileManagerPlugin/ReleaseFileUploadLock": {
          const prev = partials.get(args.Filename);
          if (prev) files.set(args.Filename + ".partial", prev);
          break;
        }
        case "FileManagerPlugin/ReadFileChunk": {
          const data = files.get(args.Filename);
          if (!data) throw new Error("missing " + args.Filename);
          reply = { Result: data.subarray(args.Offset, args.Offset + args.ChunkSize).toString("base64") };
          break;
        }
        case "FileManagerPlugin/GetFileChunk": {
          const data = files.get(args.Filename)!;
          const slice = data.subarray(args.Position, args.Position + args.Length);
          reply = { Base64Data: slice.toString("base64"), BytesLength: slice.length };
          break;
        }
        case "FileManagerPlugin/CalculateFileMD5Sum":
          reply = { Result: createHash("md5").update(files.get(args.FilePath)!).digest("hex") };
          break;
        case "FileManagerPlugin/CopyFile": {
          const base = args.Origin.split("/").at(-1)!;
          files.set(args.TargetDirectory + "/" + base, Buffer.from(files.get(args.Origin)!));
          break;
        }
        case "FileManagerPlugin/CreateArchive": {
          const src = args.PathToArchive;
          const archive = src + ".zip";
          const prefix = src + "/";
          const entries = [...files.entries()].filter(([k]) => k.startsWith(prefix));
          files.set(archive, Buffer.from(JSON.stringify(entries.map(([k, v]) => [k.slice(prefix.length), v.toString("base64")]))));
          break;
        }
        case "FileManagerPlugin/ExtractArchive": {
          const entries = JSON.parse(files.get(args.ArchivePath)!.toString("utf8")) as [string, string][];
          for (const [name, data] of entries) {
            files.set(args.DestinationPath + "/" + name, Buffer.from(data, "base64"));
          }
          break;
        }
        case "FileManagerPlugin/RenameFile": {
          const parent = args.Filename.slice(0, args.Filename.lastIndexOf("/") + 1);
          files.set(parent + args.NewFilename, files.get(args.Filename)!);
          files.delete(args.Filename);
          break;
        }
        case "FileManagerPlugin/RenameDirectory": {
          const oldPrefix = args.oldDirectory + "/";
          const parent = args.oldDirectory.includes("/") ? args.oldDirectory.slice(0, args.oldDirectory.lastIndexOf("/") + 1) : "";
          const next = parent + args.NewDirectoryName;
          dirs.delete(args.oldDirectory);
          dirs.add(next);
          for (const [k, v] of [...files.entries()]) {
            if (k.startsWith(oldPrefix)) {
              files.set(next + "/" + k.slice(oldPrefix.length), v);
              files.delete(k);
            }
          }
          for (const d of [...dirs]) {
            if (d.startsWith(oldPrefix)) {
              dirs.add(next + "/" + d.slice(oldPrefix.length));
              dirs.delete(d);
            }
          }
          break;
        }
        case "FileManagerPlugin/TrashFile": {
          const data = files.get(args.Filename)!;
          files.set(".trash/" + args.Filename, data);
          files.delete(args.Filename);
          break;
        }
        case "FileManagerPlugin/TrashDirectory": {
          const oldPrefix = args.DirectoryName + "/";
          dirs.delete(args.DirectoryName);
          dirs.add(".trash/" + args.DirectoryName);
          for (const [k, v] of [...files.entries()]) {
            if (k.startsWith(oldPrefix)) {
              files.set(".trash/" + k, v);
              files.delete(k);
            }
          }
          for (const d of [...dirs]) {
            if (d.startsWith(oldPrefix)) {
              dirs.add(".trash/" + d);
              dirs.delete(d);
            }
          }
          break;
        }
        case "FileManagerPlugin/EmptyTrash": {
          for (const k of [...files.keys()]) if (k.startsWith(".trash/")) files.delete(k);
          for (const d of [...dirs]) if (d.startsWith(".trash/")) dirs.delete(d);
          break;
        }
        case "FileManagerPlugin/UploadFolder": {
          for (const item of args.Files) {
            files.set(args.TargetDirectory + "/" + item.RelativePath, Buffer.from(item.Base64Data, "base64"));
          }
          break;
        }
        case "FileManagerPlugin/ChangeExclusion": {
          if (args.Exclude) excluded.add(args.ModifyPath);
          else excluded.delete(args.ModifyPath);
          break;
        }
        case "FileManagerPlugin/DownloadFolderAsZip": {
          const prefix = args.DirectoryPath + "/";
          const [[k, v]] = [...files.entries()].filter(([name]) => name.startsWith(prefix));
          reply = { Result: markerZip(k.slice(prefix.length), v).toString("base64") };
          break;
        }
        case "FileManagerPlugin/DownloadFileFromURL":
          files.set(args.TargetDirectory + "/marker.txt", Buffer.from("AMP Docker test file\n"));
          fileCount++;
          break;
        case "FileManagerPlugin/AppendFileChunk":
          if (appendApplied) {
            files.set(args.Filename, Buffer.concat([files.get(args.Filename)!, Buffer.from(args.Data, "base64")]));
          }
          reply = undefined;
          break;
        default: throw new Error(op);
      }
      if (verify) await verify(reply);
      return reply;
    };

    const run = filesMod.fileChecks(async () => ({ file: fileCount }));
    await run({ call, inventory: async () => ({}), unconfirmed });
    expect(unconfirmed).toHaveBeenCalledTimes(appendApplied ? 0 : 1);
  });
});

describe("amp-docker-identities coverage", () => {
  it("creates, updates, assigns and removes synthetic role and user", async () => {
    const ownerId = randomUUID();
    const adminRoleId = randomUUID();
    const roles = new Map<string, Data>([[adminRoleId, { ID: adminRoleId, Name: "Super Admins", IsCommonRole: true, Members: [], Permissions: [] }]]);
    const users = new Map<string, Data>([["LabOwner", { ID: ownerId, Name: "LabOwner", IsSuperUser: true, IsOIDCUser: false, Roles: [adminRoleId] }]]);

    await identitiesMod.syntheticUser({
      inventory: async () => ({}),
      call: async (op: string, args: Data = {}) => {
        switch (op) {
          case "Core/GetRoleIds": return Object.fromEntries([...roles.values()].map(r => [r.ID, r.Name]));
          case "Core/GetAMPUsersSummary": return [...users.values()].map(u => ({ ID: u.ID, Username: u.Name }));
          case "Core/CreateRole": {
            const id = randomUUID();
            roles.set(id, { ID: id, Name: args.Name, IsCommonRole: args.AsCommonRole, Members: [], Permissions: [] });
            return { Result: id };
          }
          case "Core/GetRole": return structuredClone(roles.get(args.RoleId));
          case "Core/GetAMPRolePermissions": return [...roles.get(args.RoleId)!.Permissions];
          case "Core/RenameRole": roles.get(args.RoleId)!.Name = args.NewName; return { Status: true };
          case "Core/SetAMPRolePermission": {
            const r = roles.get(args.RoleId)!;
            r.Permissions = args.Enabled ? [args.PermissionNode] : [];
            return { Status: true };
          }
          case "Core/DeleteRole": roles.delete(args.RoleId); return { Status: true };
          case "Core/CreateUser": {
            const id = randomUUID();
            users.set(args.Username, { ID: id, Name: args.Username, IsSuperUser: false, IsOIDCUser: false,
              Disabled: false, EmailAddress: "", PasswordExpires: false, CannotChangePassword: false, MustChangePassword: false, Roles: [] });
            return { Result: id };
          }
          case "Core/GetAMPUserInfo": return structuredClone(users.get(args.Username));
          case "Core/UpdateUserInfo": {
            const u = users.get(args.Username)!;
            u.Disabled = args.Disabled;
            u.EmailAddress = args.EmailAddress;
            return { Status: true };
          }
          case "Core/SetAMPUserRoleMembership": {
            const u = [...users.values()].find(x => x.ID === args.UserId)!;
            const r = roles.get(args.RoleId)!;
            if (args.IsMember) {
              u.Roles.push(args.RoleId);
              r.Members.push({ ID: u.ID, Name: u.Name });
            } else {
              u.Roles = u.Roles.filter((id: string) => id !== args.RoleId);
              r.Members = r.Members.filter((m: Data) => m.ID !== u.ID);
            }
            return { Status: true };
          }
          case "Core/DeleteUser": users.delete(args.Username); return { Status: true };
          default: throw new Error(op);
        }
      },
    });
    expect(roles.size).toBe(1);
    expect(users.size).toBe(1);
  });
});

describe("amp-docker-notifications coverage", () => {
  it("exercises mailCheck normal and pre-email-failure restore", async () => {
    const baseCfg = {
      "EmailSenderPlugin.SMTP.Host": "localhost",
      "EmailSenderPlugin.SMTP.Port": "25",
      "EmailSenderPlugin.SMTP.UseSSL": "false",
      "EmailSenderPlugin.SMTP.EmailFrom": "",
    };
    for (const failOnEmail of [false, true]) {
      const cfg: Data = { ...baseCfg };
      let email: string | undefined = undefined;
      let mail = 0;
      const run = notificationsMod.mailCheck(async () => ({ mail }));
      const promise = run({
        reconnect: async () => {},
        call: async (op: string, args: Data = {}) => {
          switch (op) {
            case "Core/GetConfigs": return args.nodes.map((Node: string) => ({ Node, CurrentValue: cfg[Node] }));
            case "Core/SetConfigs": Object.assign(cfg, args.data); return true;
            case "Core/GetAMPUserInfo": return { Name: "LabOwner", IsTwoFactorEnabled: false, EmailAddress: email };
            case "Core/UpdateAccountInfo":
              if (failOnEmail && args.EmailAddress) throw new Error("blocked");
              email = args.EmailAddress;
              return { Status: true };
            case "EmailSenderPlugin/TestSMTPSettings": mail++; return { Status: true };
            default: throw new Error(op);
          }
        },
      });
      if (failOnEmail) await expect(promise).rejects.toThrow("blocked");
      else { await promise; expect(mail).toBe(1); }
      expect(cfg).toEqual(baseCfg);
    }
  });

  it.each(["disabled", "webhook-ok", "webhook-unobserved"])("exercises eventCheck (%s)", async mode => {
    vi.useFakeTimers();
    try {
      const triggerId = randomUUID();
      let events = 0;
      let populated: Data[] = [];
      let available: Data[] = [{ Id: triggerId, TriggerType: "EventTrigger", Tasks: [], Emits: ["Payload", "Data"], EnabledState: 1 }];
      const unconfirmed = vi.fn();
      const run = notificationsMod.eventCheck(async () => ({ event: events }), mode !== "disabled");
      const taskPromise = run({
        unconfirmed,
        call: async (op: string, args: Data = {}) => {
          switch (op) {
            case "Core/GetScheduleData":
              return {
                AvailableTriggers: structuredClone(available),
                PopulatedTriggers: structuredClone(populated),
                AvailableMethods: [{ Id: "Event.WebRequestPlugin.MakeGETRequest" }],
              };
            case "Core/AddEventTrigger":
              populated = [{ ...available[0], EnabledState: mode === "webhook-ok" ? 1 : 0 }];
              available = [];
              return { Status: true };
            case "Core/SetTriggerEnabled":
              populated[0].EnabledState = args.Enabled ? 1 : 0;
              return { Status: true };
            case "Core/AddTask":
              populated[0].Tasks.push({ Id: randomUUID(), TaskMethodName: args.MethodID,
                ParameterMapping: { ...args.ParameterMapping }, EnabledState: 1 });
              return { Status: true };
            case "Core/RunEventTriggerImmediately":
              events++;
              populated[0].LastRun = "2026-12-15T00:00:00Z";
              return { Status: true };
            case "WebhookPlugin/TriggerWebhookEvent":
              if (mode === "webhook-ok") events++;
              return undefined;
            case "Core/DeleteTask":
              populated[0].Tasks = [];
              return { Status: true };
            case "Core/DeleteTrigger":
              available = [{ Id: randomUUID(), TriggerType: "EventTrigger", Tasks: [], Emits: ["Payload", "Data"], EnabledState: 64 }];
              populated = [];
              return { Status: true };
            default: throw new Error(op);
          }
        },
      });
      await vi.runAllTimersAsync();
      await taskPromise;
      expect(unconfirmed).toHaveBeenCalledTimes(mode === "webhook-unobserved" ? 1 : 0);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("amp-docker-proof, game, and runtime branch coverage", () => {
  it("exercises eventually timeout, reconnect, restart, and verify callback", async () => {
    vi.useFakeTimers();
    try {
      const failPromise = proofMod.eventually(async () => false, 2, 10);
      const assertion = expect(failPromise).rejects.toThrow("timeout");
      await vi.runAllTimersAsync();
      await assertion;

      const id = randomUUID();
      const info = { InstanceId: id, ModuleName: "ADSModule", AMPVersion: "2.8.0.10", LocalLoginEnabled: true };
      const row = { InstanceID: id, Module: "ADS", InstanceName: "ADS01", Running: true,
        IP: "127.0.0.1", Port: 8080, IsContainerInstance: false };
      const group = { InstanceId: id, CreatesInContainers: false, IsRemote: false, AvailableInstances: [row] };
      let loggedIn = false, restarted = false, publicPoll = 0;
      const client = {
        getApiUrl: () => "http://127.0.0.1:8080",
        getSessionId: () => loggedIn ? "session" : undefined,
        login: async () => { loggedIn = true; },
        readPublic: async () => {
          publicPoll++;
          if (publicPoll === 1) throw new Error("offline");
          return info;
        },
        executeOperation: async (method: string) => {
          switch (method) {
            case "Core/GetModuleInfo": return info;
            case "ADSModule/GetInstances": return [group];
            case "Core/GetAPISpec": return spec;
            case "Core/GetStatus": return { Uptime: restarted ? "0:00:00:05" : "0:00:00:25" };
            case "Core/GetTasks": return [];
            case "Core/RestartAMP": restarted = true; loggedIn = false; return undefined;
            case "Core/GetActiveAMPSessions": return [{ Username: "LabOwner" }];
            case "Core/Logout": loggedIn = false; return undefined;
            case "Core/AsyncTest": return "ok";
            default: throw new Error(method);
          }
        },
      };
      const verified = vi.fn();
      const runPromise = proofMod.exerciseController(client, {
        ops: async ({ call, reconnect, restart }: any) => {
          await call("Core/AsyncTest", {}, verified);
          await reconnect();
          await restart();
        },
      });
      await vi.runAllTimersAsync();
      const result = await runPromise;
      expect(result.ok).toBe(true);
      expect(verified).toHaveBeenCalledWith("ok");
      expect(result.successful).toContain("Core/RestartAMP");

      // Invalid uptime format
      const badUptime = await proofMod.exerciseController({
        ...client,
        getSessionId: () => loggedIn ? "session" : undefined,
        executeOperation: async (method: string) => {
          if (method === "Core/GetStatus") return { Uptime: "0:99:00:00" };
          return client.executeOperation(method);
        },
      }, { bad: ({ restart }: any) => restart() });
      expect(badUptime.ok).toBe(false);
      expect(badUptime.failure.kind).toBe("uptime-value");
    } finally {
      vi.useRealTimers();
    }
  });

  it("exercises amp-docker-game readPublic retries, field aliases and failed login", async () => {
    vi.useFakeTimers();
    try {
      const id = randomUUID();
      const item = { id, name: "MMDocker1234", slot: "A", port: 8284, binding: "127.0.0.1" };
      const calls: string[] = [];
      let publicCalls = 0, statusCalls = 0;
      const base = gameManager(id, calls, "");
      const stateShapes = [{ AppState: "Stopped" }, { state: "Stopped" }, { appState: "Stopped" }];
      const manager = () => ({
        ...base,
        readPublic: async () => {
          publicCalls++;
          if (publicCalls === 1) throw Object.assign(new Error("unavailable"), { statusCode: 503 });
          if (publicCalls === 2) return {};
          return { ModuleName: "MinecraftModule", AMPVersion: "2.8.0.10", InstanceId: id };
        },
        executeOperation: async (name: string, args: Data, route: unknown, contract: string) => {
          if (name === "Core/GetModuleInfo") {
            return { ModuleName: "MinecraftModule", AMPVersion: "2.8.0.10", InstanceID: id };
          }
          if (name === "Core/GetStatus" && statusCalls < stateShapes.length) {
            return stateShapes[statusCalls++];
          }
          return base.executeOperation(name, args, route, contract);
        },
      });
      const promise = gameMod.manageGame({
        item,
        call: async () => ({ Result: "fixture-only" }),
        manager,
        running: async () => {},
        acceptEula: false,
      });
      await vi.runAllTimersAsync();
      const result = await promise;
      expect(publicCalls).toBe(3);
      expect(result.fileRestored).toBe(true);

      // Login failure before session exists exercises the finally branch without session
      await expect(gameMod.manageGame({
        item,
        call: async () => ({ Result: "fixture-only" }),
        manager: () => ({
          getApiUrl: () => "http://127.0.0.1:8080",
          getSessionId: () => undefined,
          readPublic: async () => ({ ModuleName: "", AMPVersion: "" }),
          api: { Core: { Login: async () => { throw new Error("login-failed"); } } },
        }),
        running: async () => {},
        acceptEula: false,
      })).rejects.toThrow("login-failed");
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([false, true])("exercises amp-docker-runtime polling retries and licensedSuite (acceptEula=%s)", async acceptEula => {
    vi.useFakeTimers();
    try {
      const target = randomUUID();
      const self = { InstanceID: target, InstanceName: "ADS01", IP: "127.0.0.1", Module: "ADS",
        IsContainerInstance: false, Running: true, Port: 8080 };
      let row: Data | undefined;
      let createPolls = 0, deletePolls = 0, loggedIn = false, events = 0;
      let available: Data[] = [{ Id: randomUUID(), TriggerType: "EventTrigger", Tasks: [], Emits: ["Payload", "Data"], EnabledState: 1 }];
      let populated: Data[] = [];
      const ownerId = randomUUID(), roleId = randomUUID();
      const installJava = vi.fn(async () => {});
      const gameCalls: string[] = [];
      const manager = (id: string) => gameManager(id, gameCalls, "");

      const client = {
        getApiUrl: () => "http://127.0.0.1:8080",
        getSessionId: () => loggedIn ? "session" : undefined,
        login: async () => { loggedIn = true; },
        executeOperation: async (op: string, args: Data = {}) => {
          switch (op) {
            case "Core/GetModuleInfo": return { InstanceId: target, ModuleName: "ADSModule", AMPVersion: "2.8.0.10" };
            case "Core/GetAPISpec": return spec;
            case "Core/Logout": loggedIn = false; return undefined;
            case "Core/GetTasks": return [];
            case "Core/CurrentSessionHasPermission": return true;
            case "Core/GetAMPUserInfo": return { Name: "LabOwner", ID: ownerId };
            case "Core/GetAMPUsersSummary": return [{ Username: "LabOwner", ID: ownerId }];
            case "Core/GetAllAMPUserInfo": return [{ Name: "LabOwner", ID: ownerId }];
            case "Core/GetActiveAMPSessions": return [{ Username: "LabOwner" }];
            case "Core/GetAuthenticationRequirements": return [];
            case "Core/GetWebauthnCredentialIDs": return { Ids: [] };
            case "Core/GetWebauthnCredentialSummaries": return [];
            case "Core/GetRoleData": return [{ ID: roleId, Name: "Super Admins" }];
            case "Core/GetRoleIds": return { [roleId]: "Super Admins" };
            case "Core/GetRole": return { Name: "Super Admins" };
            case "Core/GetAMPRolePermissions": return [];
            case "Core/ActivateAMPLicence": return { Status: true, Result: { GradeName: acceptEula ? "Professional" : "Standard" } };
            case "Core/SetConfigs": return true;
            case "Core/GetConfig": return { Node: args.node, CurrentValue: "127.0.0.1" };
            case "ADSModule/GetDatastores": return [{ Active: true, Id: 1 }];
            case "ADSModule/GetLocalInstances": return [self];
            case "ADSModule/GetInstances": {
              let list: Data[] = [self];
              if (row && createPolls > 0) {
                if (createPolls === 1) { createPolls++; list = [self]; }
                else if (deletePolls === 1) { deletePolls++; list = [self, row]; }
                else if (deletePolls === 2) { row = undefined; list = [self]; }
                else list = [self, row];
              }
              return [{ InstanceId: target, AvailableInstances: list, IsRemote: false, CreatesInContainers: false, CanCreate: true }];
            }
            case "ADSModule/CreateInstance":
              createPolls = 1;
              row = { ...self, InstanceID: args.NewInstanceId, InstanceName: args.InstanceName, FriendlyName: args.FriendlyName,
                Module: "Minecraft", Running: false, Port: 8284, TargetID: target };
              return { Status: true };
            case "ADSModule/GetInstance": return row;
            case "ADSModule/StartInstance": row!.Running = true; return { Status: true };
            case "ADSModule/ManageInstance": return { Result: "fixture-only" };
            case "ADSModule/StopInstance": row!.Running = false; return { Status: true };
            case "ADSModule/DeleteInstance":
              deletePolls = 1;
              return { Id: randomUUID(), EndTime: "done", Status: true, State: 4 };
            case "Core/GetScheduleData":
              return { AvailableTriggers: structuredClone(available), PopulatedTriggers: structuredClone(populated),
                AvailableMethods: [{ Id: "Event.WebRequestPlugin.MakeGETRequest" }] };
            case "Core/AddEventTrigger":
              populated = [{ ...available[0], EnabledState: 1 }]; available = []; return { Status: true };
            case "Core/SetTriggerEnabled":
              populated[0].EnabledState = args.Enabled ? 1 : 0; return { Status: true };
            case "Core/AddTask":
              populated[0].Tasks.push({ Id: randomUUID(), TaskMethodName: args.MethodID,
                ParameterMapping: { ...args.ParameterMapping }, EnabledState: 1 });
              return { Status: true };
            case "Core/RunEventTriggerImmediately":
              events++; populated[0].LastRun = "2026-12-15T00:00:00Z"; return { Status: true };
            case "WebhookPlugin/TriggerWebhookEvent":
              events++; return undefined;
            case "Core/DeleteTask":
              populated[0].Tasks = []; return { Status: true };
            case "Core/DeleteTrigger":
              available = [{ Id: randomUUID(), TriggerType: "EventTrigger", Tasks: [], Emits: ["Payload", "Data"], EnabledState: 64 }];
              populated = []; return { Status: true };
            default: throw new Error(op);
          }
        },
      };

      const promise = runtimeMod.licensedSuite({
        client, manager, installJava,
        counts: async () => ({ catalog: 10, event: events }),
      }, "valid-runtime-key-1234", acceptEula);
      await vi.runAllTimersAsync();
      const result = await promise;
      expect(result.ok).toBe(true);
      expect(result.game.worldReloaded).toBe(acceptEula);
      expect(installJava).toHaveBeenCalledTimes(acceptEula ? 1 : 0);
    } finally {
      vi.useRealTimers();
    }
  });
});
