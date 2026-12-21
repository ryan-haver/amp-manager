import { AMP_OPERATIONS, ampOperationInfo, type AmpModule, type AmpOperation } from "@amp-manager/amp-client";

export const NATIVE_AREAS = ["datastores", "templates", "inventory", "instances", "targets", "files", "store", "notifications",
  "backups", "diagnostics", "settings", "roles", "schedules", "users", "identity", "tasks", "system",
  "minecraft", "analytics"] as const;
type Area = (typeof NATIVE_AREAS)[number];
export type NativeAccess = "read" | "restricted" | "write" | "client";
interface Policy { readonly area: Area; readonly access: NativeAccess }
const policies = new Map<AmpOperation, Policy>();
type Method<G extends AmpModule> = Extract<AmpOperation, `${G}/${string}`> extends `${G}/${infer M}` ? M : never;
function classify<G extends AmpModule>(module: G, area: Area, access: NativeAccess, ...methods: Method<G>[]): void {
  for (const method of methods) {
    const { operation } = ampOperationInfo(module + "/" + method);
    if (policies.has(operation)) throw new Error("Duplicate AMP policy for " + operation);
    policies.set(operation, Object.freeze({ area, access }));
  }
}

// Explicit review per method. In particular, GetTargetPairingCode isn't a harmless inventory read.
classify("ADSModule", "datastores", "restricted",
  "GetDatastores", "GetDatastore", "GetDatastoreInstances");
classify("ADSModule", "datastores", "write",
  "AddDatastore", "DeleteDatastore", "UpdateDatastore", "RequestDatastoreSizeCalculation",
  "RepairDatastore", "MoveInstanceDatastore");
classify("ADSModule", "templates", "restricted",
  "GetDeploymentTemplates", "GetProvisionArguments");
classify("ADSModule", "templates", "write",
  "CreateDeploymentTemplate", "UpdateDeploymentTemplate", "DeleteDeploymentTemplate", "CloneTemplate",
  "ApplyTemplate", "DeployTemplate");
classify("ADSModule", "inventory", "read",
  "GetInstances", "GetInstance", "GetInstanceStatuses", "GetLocalInstances",
  "GetSupportedApplications", "GetSupportedAppSummaries");
classify("ADSModule", "inventory", "restricted",
  "GetApplicationEndpoints", "GetInstanceNetworkInfo", "GetGroup", "GetProvisionFitness");
// Live settings and transfer grants may contain secrets. Cloning can delete
// the source and provision a new administrator in the same call.
classify("ADSModule", "instances", "client",
  "GetInstanceLiveSettings", "PrepareFileTransfer", "CloneInstance");
classify("ADSModule", "inventory", "write",
  "RefreshAppCache", "RefreshRemoteConfigStores", "RefreshGroup");
classify("ADSModule", "instances", "write",
  "ReactivateInstance", "ReactivateLocalInstances", "ModifyCustomFirewallRule",
  "SetInstanceNetworkInfo", "ApplyInstanceConfiguration", "CreateLocalInstance",
  "CreateInstanceFromSpec", "CreateInstance", "SetInstanceConfig", "RefreshInstanceConfig",
  "HandoutInstanceConfigs", "UpdateInstanceInfo", "SetInstanceSuspended", "UpgradeInstance",
  "StartAllInstances", "StopAllInstances", "UpgradeAllInstances", "StartInstance", "RestartInstance",
  "StopInstance", "DeleteInstanceUsers", "DeleteInstance", "ExtractEverywhere");
classify("ADSModule", "targets", "restricted",
  "GetTargetInfo");
classify("ADSModule", "targets", "write",
  "CancelPairing", "AttachADS", "DetachTarget", "UpdateTargetInfo", "UpdateTarget");
classify("ADSModule", "targets", "client",
  "GetTargetPairingCode", "AttachADSWithPairingCode", "RegisterTargetWithCode", "RegisterTarget",
  "ManageInstance", "Servers");
classify("FileManagerPlugin", "files", "restricted",
  "CalculateFileMD5Sum", "GetDirectoryListing");
classify("FileManagerPlugin", "files", "client",
  "GetFileChunk", "ReadFileChunk", "DownloadFolderAsZip", "UploadFolder");
classify("FileManagerPlugin", "files", "write",
  "ChangeExclusion", "CreateArchive", "ExtractArchive", "AppendFileChunk", "ReleaseFileUploadLock",
  "WriteFileChunk", "DownloadFileFromURL", "RenameFile", "CopyFile", "TrashFile", "TrashDirectory",
  "EmptyTrash", "CreateDirectory", "RenameDirectory");
classify("FileManagerPlugin", "files", "read",
  "Dummy");
classify("StorePlugin", "store", "restricted",
  "GetAvailableStores", "GetStoreFilterKeys", "GetStoreFilterValues", "GetStoreCategories",
  "GetStoreEntriesForCategory", "SearchStore", "GetStoreEntry", "GetStoreFilterSelections");
classify("StorePlugin", "store", "write",
  "InstallStoreEntry", "UninstallStoreEntry", "UpdateStoreEntry", "SetStoreEntryDisabled",
  "SetStoreEntryAutoUpdate", "ClearStoreData", "UpdateStoreEntries", "UpdateEverything", "SetStoreFilterSelections");
classify("EmailSenderPlugin", "notifications", "write",
  "TestSMTPSettings");
classify("WebhookPlugin", "notifications", "write",
  "TriggerWebhookEvent");
classify("LocalFileBackupPlugin", "backups", "restricted",
  "GetBackups", "BackupWillStopServer");
classify("LocalFileBackupPlugin", "backups", "write",
  "TakeBackup", "RestoreBackup", "DeleteBackup", "RefreshBackupList", "UploadToS3", "DownloadFromS3",
  "DeleteFromS3", "DeleteLocalBackup", "SetBackupSticky");
classify("AnalyticsPlugin", "analytics", "restricted", "GetUserDetails", "GetAnalyticsSummary");
classify("MinecraftModule", "minecraft", "restricted", "GetFailureReason");
classify("MinecraftModule", "minecraft", "write", "RefreshVersionListsIfStale", "RefreshVersionLists",
  "BanUserByID", "KickUserByID", "ClearInventoryByID", "KillByID", "SmiteByID");
// An explicit operator decision is required for the game license.
classify("MinecraftModule", "minecraft", "client", "AcceptEULA", "RejectEULA");
classify("Core", "diagnostics", "restricted",
  "GetAuditLogEntries", "RunSecurityCheck", "GetPortSummaries", "GetDiagnosticsInfo", "GetUpdates");
classify("Core", "diagnostics", "client", "GetStructuredDiagnostics");
classify("Core", "system", "client", "UpdateTools");
classify("Core", "settings", "restricted",
  "GetSettingsSpec", "GetSettingValues", "GetProvisionSpec", "GetConfig", "GetConfigs");
classify("Core", "settings", "write",
  "RefreshSettingValueList", "RefreshSettingsSourceCache", "SetConfigs", "SetConfig");
classify("Core", "settings", "client",
  "ActivateAMPLicence");
classify("Core", "roles", "restricted",
  "GetRoleData", "GetRoleIds", "GetRole", "GetAMPRolePermissions", "GetPermissionsSpec",
  "CurrentSessionHasPermission");
classify("Core", "roles", "write",
  "CreateRole", "DeleteRole", "RenameRole", "SetAMPRolePermission", "SetAMPUserRoleMembership");
classify("Core", "schedules", "restricted",
  "GetScheduleData", "GetTimeIntervalTrigger");
classify("Core", "schedules", "write",
  "AddEventTrigger", "RunEventTriggerImmediately", "AddIntervalTrigger", "EditIntervalTrigger",
  "SetTriggerEnabled", "AddTask", "EditTask", "ChangeTaskOrder", "DeleteTask", "DeleteTrigger");
classify("Core", "users", "restricted",
  "GetAMPUsersSummary", "GetAMPUserInfo", "GetAllAMPUserInfo", "GetUserList", "GetUserInfo");
classify("Core", "users", "write",
  "CreateUser", "DeleteUser", "UpdateUserInfo", "DeleteInstanceUsers");
classify("Core", "identity", "client",
  "UpdateOIDCSub", "ConvertUserToOIDC", "RevertUserFromOIDC",
  "GetActiveAMPSessions", "EndUserSession", "GetWebauthnChallenge", "GetWebauthnCredentialIDs",
  "WebauthnRegister", "GetWebauthnCredentialSummaries", "RevokeWebauthnCredential",
  "UpdateAccountInfo", "UpdatePublicKey", "EnableTwoFactor", "ConfirmTwoFactorSetup",
  "DisableTwoFactor", "ResetUserPassword", "ChangeUserPassword", "GetOIDCLoginURL", "GetOIDCLogoutUrl",
  "OIDCLogin", "GetAuthenticationRequirements", "Login", "GetRemoteLoginToken", "Logout");
classify("Core", "tasks", "restricted",
  "GetTasks");
classify("Core", "tasks", "write",
  "CancelTask", "DismissTask", "DismissAllTasks", "CreateTestTask");
classify("Core", "system", "read",
  "GetNewGuid", "GetStatus", "GetModuleInfo", "GetUpdateInfo", "AsyncTest");
classify("Core", "system", "restricted",
  "GetAPISpec", "GetUserActionsSpec");
classify("Core", "system", "write",
  "Start", "Suspend", "Resume", "Stop", "Restart", "Kill", "Sleep", "UpdateApplication",
  "AcknowledgeAMPUpdate", "SendConsoleMessage", "UpdateAMPInstance", "RestartAMP", "UpgradeAMP");

export function nativePolicy(operation: AmpOperation): Policy {
  const policy = policies.get(operation);
  if (!policy) throw new Error("Missing AMP operation policy for " + operation);
  return policy;
}
for (const operation of AMP_OPERATIONS) nativePolicy(operation);

/** Only the launcher or embedding application supplies grants. No wildcard or request-time overrides. */
export function nativeGrants(allowed: readonly string[] | undefined): ReadonlySet<AmpOperation> {
  const names = allowed ?? (process.env.AMP_NATIVE_OPERATIONS?.trim() ? process.env.AMP_NATIVE_OPERATIONS.split(",") : []);
  const grants = new Set<AmpOperation>();
  for (const name of names) {
    const { operation } = ampOperationInfo(name.trim());
    if (nativePolicy(operation).access === "client") throw new Error("Client-only AMP operations cannot be enabled for MCP");
    grants.add(operation);
  }
  return grants;
}

export function nativePermission(operation: AmpOperation, grants: ReadonlySet<AmpOperation>) {
  const { access } = nativePolicy(operation);
  if (access === "client") return "client-only";
  return access === "read" || grants.has(operation) ? "enabled" : "requires-grant";
}
