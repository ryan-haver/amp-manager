# AMP API coverage

<!-- Generated with npm run docs:amp. Edit scripts/amp-coverage.mjs and the native policy instead. -->

Counts compare parameter declarations, return types and named SDK methods with the MCP catalog. Each method has local validation and transport tests. [Live validation](AMP_LIVE_VALIDATION.md) records which operations actually succeeded on AMP.

| Snapshot | Methods | Parameters | Default reads | Restricted reads | Writes | MCP executable | Client only |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| [Bundled](../config/AMP_API_Spec.json) | 179/179 | 285/285 | 12 | 38 | 99 | 149 | 30 |
| [Signed-in controller 2.8.0.8](../packages/amp-client/spec/2.8.0.8-controller.json) | 206/206 | 347/347 | 12 | 46 | 108 | 166 | 40 |
| [Minecraft manager 2.8.0.10](../packages/amp-client/spec/2.8.0.10-minecraft.json) | 160/160 | 209/209 | 6 | 41 | 80 | 127 | 33 |

The controller includes all 179 bundled names, 27 more methods and 12 revised signatures. The Minecraft manager also exposes game, analytics and backup methods. The SDK retains four legacy backup helpers and covers 229 unique names in total. Overlapping names count only once in that total.

| Module | Bundled matches | Controller matches | Minecraft matches | Controller MCP executable | Controller client only |
| --- | ---: | ---: | ---: | ---: | ---: |
| ADSModule | 65 | 68 | 0 | 59 | 9 |
| FileManagerPlugin | 19 | 21 | 21 | 17 | 4 |
| EmailSenderPlugin | 1 | 1 | 1 | 1 | 0 |
| WebhookPlugin | 1 | 1 | 1 | 1 | 0 |
| StorePlugin | 0 | 17 | 17 | 17 | 0 |
| Core | 93 | 98 | 98 | 71 | 27 |
| MinecraftModule | 0 | 0 | 10 | 0 | 0 |
| LocalFileBackupPlugin | 0 | 0 | 10 | 0 | 0 |
| AnalyticsPlugin | 0 | 0 | 2 | 0 | 0 |
| **Total** | **179** | **206** | **160** | **166** | **40** |

## Signed-in controller execution

The [recorded outcomes](../packages/amp-client/spec/2.8.0.8-execution.json) cover 42 successful methods on 2026-12-15. The SDK made these calls. Access levels describe how MCP would handle the same names. Unverified methods have no successful or declined call recorded in this check. The optional backup plugin is outside the controller inventory.

| MCP access | Declared | Succeeded | Declined | Unverified |
| --- | ---: | ---: | ---: | ---: |
| read | 12 | 12 | 0 | 0 |
| restricted | 46 | 19 | 0 | 27 |
| write | 108 | 7 | 1 | 100 |
| client | 40 | 4 | 0 | 36 |
| **Total** | **206** | **42** | **1** | **163** |

### Execution by area

Each controller method belongs to one area. The [acceptance plan](AMP_LIVE_VALIDATION.md#remaining-acceptance-work) describes where to test the remaining methods. Calls on a game manager count only in its own report.

| Area | Declared | Succeeded | Declined | Unverified |
| --- | ---: | ---: | ---: | ---: |
| datastores | 9 | 3 | 0 | 6 |
| diagnostics | 6 | 1 | 0 | 5 |
| files | 21 | 1 | 0 | 20 |
| identity | 24 | 2 | 0 | 22 |
| instances | 26 | 8 | 1 | 17 |
| inventory | 13 | 9 | 0 | 4 |
| notifications | 2 | 0 | 0 | 2 |
| roles | 11 | 2 | 0 | 9 |
| schedules | 12 | 1 | 0 | 11 |
| settings | 10 | 2 | 0 | 8 |
| store | 17 | 1 | 0 | 16 |
| system | 21 | 7 | 0 | 14 |
| targets | 12 | 2 | 0 | 10 |
| tasks | 5 | 1 | 0 | 4 |
| templates | 8 | 2 | 0 | 6 |
| users | 9 | 0 | 0 | 9 |

## Isolated Docker controller execution

The [Docker record](../packages/amp-client/spec/2.8.0.10-docker-execution.json) covers 126 of 206 methods across 2 clean runs of ADS 2.8.0.10 on 2026-12-15. All 347 parameters matched the earlier controller catalog. Of the 80 remaining methods, 1 returned an acknowledgement without a verified effect. See the [Docker procedure](AMP_DOCKER_LAB.md) for checks and limitations.

| Area | Declared | Succeeded | Declined | Unverified |
| --- | ---: | ---: | ---: | ---: |
| datastores | 9 | 8 | 0 | 1 |
| diagnostics | 6 | 5 | 0 | 1 |
| files | 21 | 20 | 0 | 1 |
| identity | 24 | 7 | 0 | 17 |
| instances | 26 | 2 | 0 | 24 |
| inventory | 13 | 13 | 0 | 0 |
| notifications | 2 | 1 | 0 | 1 |
| roles | 11 | 11 | 0 | 0 |
| schedules | 12 | 12 | 0 | 0 |
| settings | 10 | 9 | 0 | 1 |
| store | 17 | 10 | 0 | 7 |
| system | 21 | 8 | 0 | 13 |
| targets | 12 | 1 | 0 | 11 |
| tasks | 5 | 5 | 0 | 0 |
| templates | 8 | 6 | 0 | 2 |
| users | 9 | 8 | 0 | 1 |

### Remaining Docker checks

Each outstanding method appears once in this plan. The JSON report lists the exact methods in `liveDocker.remainingByRequirement`. A requirement is a testing prerequisite and does not authorize running a test on a shared system.

| Test area | Open methods | What the test needs |
| --- | ---: | --- |
| One licensed manager | 12 | Verify creation, management, file transfer preparation, settings and deletion against a single new instance. The optional runner starts with direct creation. |
| Provisioning variants | 7 | Use fresh instances for each creation and template path. Reserve capacity for a clone and compare files on both sides of a move. |
| Dedicated fleet | 12 | Use independent disposable targets with reserved capacity. Verify target membership, settings and lifecycle effects without involving the shared controller. |
| Upgrade and reactivation | 9 | Use a restorable earlier build and a separately approved entitlement. Verify each version and activation transition. |
| Identity | 19 | Use disposable identities, an isolated identity provider and an operator with appropriate authenticators. Verify resulting state and restoration. |
| Store packages | 7 | Use a populated store with a trusted, disposable package. Verify contents, state and removal. |
| Webhook | 1 | Use an eligible runtime edition and confirm one delivery to the local receiver. |
| Legacy file append | 1 | Require a byte-for-byte result on a scratch file. The tested server acknowledged the operation without adding bytes. |
| Controller applicability | 10 | Establish whether ADS supports the advertised application operations and direct server route. Manager calls and proxy traffic alone do not prove them. |
| Host administration | 2 | Leave host and firewall administration to a separately reviewed disposable system. |
| **Total** | **80** | |

## Minecraft manager execution

The [Minecraft results](../packages/amp-client/spec/2.8.0.10-execution.json) count the 89 methods that succeeded on **each** disposable manager on 2026-12-14. Each manager used a separate sign-in. The [restart check](AMP_LAB.md#verify-files-after-a-manager-restart) verifies both synthetic files after the AMP manager starts. The [game test](AMP_LAB.md#verify-a-live-minecraft-world) separately checks stable release installation, first boot, a saved scoreboard value, manager reload, game restart and shutdown.

Both managers passed the [local backup and restore drill](AMP_LAB.md#verify-archives-and-local-backup-restoration) and verified multipart writes. Each manager also pinned its local fixture backup temporarily and confirmed the original flag after restoration. Both also passed the [transfer checks](AMP_LAB.md#check-interrupted-uploads-exclusions-and-zip-downloads). The legacy append remains unverified. For `UploadFolder`, both managers accepted `RelativePath` and `Base64Data` and returned the expected bytes twice. See the [schedule checks](AMP_LIVE_VALIDATION.md#schedule-and-upload-checks) for the interval, task and event results.

| MCP access | Declared | Succeeded | Declined | Unverified |
| --- | ---: | ---: | ---: | ---: |
| read | 6 | 6 | 0 | 0 |
| restricted | 41 | 33 | 0 | 8 |
| write | 80 | 42 | 0 | 38 |
| client | 33 | 8 | 0 | 25 |
| **Total** | **160** | **89** | **0** | **71** |

### Manager execution by area

| Area | Declared | Succeeded | Declined | Unverified |
| --- | ---: | ---: | ---: | ---: |
| analytics | 2 | 2 | 0 | 0 |
| backups | 10 | 7 | 0 | 3 |
| diagnostics | 6 | 5 | 0 | 1 |
| files | 21 | 19 | 0 | 2 |
| identity | 24 | 2 | 0 | 22 |
| minecraft | 10 | 4 | 0 | 6 |
| notifications | 2 | 0 | 0 | 2 |
| roles | 11 | 2 | 0 | 9 |
| schedules | 12 | 12 | 0 | 0 |
| settings | 10 | 9 | 0 | 1 |
| store | 17 | 9 | 0 | 8 |
| system | 21 | 15 | 0 | 6 |
| tasks | 5 | 1 | 0 | 4 |
| users | 9 | 2 | 0 | 7 |

## Access levels

- **read** is enabled by default.
- **restricted** requires an exact launcher grant.
- **write** requires a grant and explicit confirmation.
- **client** requires the trusted SDK. MCP can describe and validate the request offline.

MCP previews are the default. A question mark marks an optional parameter. A nullable field can be required. Use the exact casing shown here.

A settings refresh with `Core/GetSettingValues` requires write confirmation. Secret-bearing inputs require the trusted client. Preview the request to check its effective access.

## Alternate signatures observed 2026-12-12

The module tables use the original signatures for shared names. Select `2026-12-12` for the following signatures after a [live check](AMP_API_GUIDE.md#check-a-live-controller). The date identifies the observation. The source column below marks when a method first appeared in the catalog.

| Operation | Parameters | Returns | Access |
| --- | --- | --- | --- |
| `ADSModule/SetInstanceNetworkInfo` | `InstanceId Guid`, `PortMappings Dictionary<String, Int32>`, `ApplicationIP? String`, `mustStop? Boolean`, `AdvertisedAddress? String`, `AdvertisedAddressIncludesPort? Boolean` | `ActionResult` | write |
| `ADSModule/SetInstanceSuspended` | `InstanceName String`, `Suspended Boolean`, `SuspendReason? String` | `ActionResult` | write |
| `ADSModule/UpdateInstanceInfo` | `InstanceId String`, `FriendlyName? String`, `Description? String`, `StartOnBoot? Nullable<Boolean>`, `Suspended? Nullable<Boolean>`, `ExcludeFromFirewall? Nullable<Boolean>`, `RunInContainer? Nullable<Boolean>`, `ContainerMemory? Nullable<Int32>`, `ContainerSwap? Nullable<Int32>`, `MemoryPolicy? Nullable<ContainerMemoryPolicy>`, `ContainerMaxCPU? Nullable<Single>`, `ContainerCPUSet? String`, `ContainerImage? String`, `WelcomeMessage? String`, `DisplayGroup? String`, `CustomMountBindings? Dictionary<String, String>`, `ExtraContainerPackages? List<String>`, `IsMultiIPAware? Nullable<Boolean>`, `UseHostModeNetwork? Nullable<Boolean>`, `SaveOnly? Boolean` | `ActionResult` | write |
| `ADSModule/UpgradeInstance` | `InstanceName String`, `RestartIfRunning? Boolean` | `ActionResult` | write |
| `Core/CreateUser` | `Username String`, `IsOIDCUser? Boolean`, `OIDCSub? String` | `ActionResult<Guid>` | write |
| `Core/GetOIDCLoginURL` | `redirect_uri? String` | `String` | client |
| `Core/OIDCLogin` | `code String`, `state String`, `redirect_uri String`, `serverId Nullable<Guid>` | `JObject` | client |
| `Core/RestartAMP` | None | `ActionResult` | write |
| `Core/UpdateAMPInstance` | None | `ActionResult` | write |
| `Core/UpgradeAMP` | None | `ActionResult` | write |
| `FileManagerPlugin/CreateArchive` | `PathToArchive String`, `OverwriteExisting? Boolean` | `ActionResult` | write |
| `WebhookPlugin/TriggerWebhookEvent` | `payload? String`, `data? String` | `Void` | write |

## Alternate signatures observed 2026-12-13

The module tables use the original signatures for shared names. Select `2026-12-13` for the following signatures after a [live check](AMP_API_GUIDE.md#check-a-live-controller). The date identifies the observation. The source column below marks when a method first appeared in the catalog.

| Operation | Parameters | Returns | Access |
| --- | --- | --- | --- |
| `Core/CreateUser` | `Username String`, `IsOIDCUser? Boolean`, `OIDCSub? String` | `ActionResult<Guid>` | write |
| `Core/GetOIDCLoginURL` | `redirect_uri? String` | `String` | client |
| `Core/OIDCLogin` | `code String`, `state String`, `redirect_uri String`, `serverId Nullable<Guid>` | `JObject` | client |
| `Core/RestartAMP` | None | `ActionResult` | write |
| `Core/UpdateAMPInstance` | None | `ActionResult` | write |
| `Core/UpgradeAMP` | None | `ActionResult` | write |
| `FileManagerPlugin/CreateArchive` | `PathToArchive String`, `OverwriteExisting? Boolean` | `ActionResult` | write |
| `LocalFileBackupPlugin/RestoreBackup` | `BackupId Guid`, `DeleteExistingData? Boolean` | `ActionResult` | write |
| `LocalFileBackupPlugin/TakeBackup` | `Title String`, `Description String`, `Sticky Boolean`, `Local? Boolean`, `S3? Boolean`, `WasCreatedAutomatically? Boolean`, `DirtyOnly? Boolean`, `BackupWhileRunning? Nullable<Boolean>` | `ActionResult` | write |
| `WebhookPlugin/TriggerWebhookEvent` | `payload? String`, `data? String` | `Void` | write |

## ADSModule

| Operation | Area | Parameters | Returns | Access | Source | Live controller | Docker ADS | Live Minecraft |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `ADSModule/AddDatastore` | datastores | `newDatastore InstanceDatastore` | `ActionResult` | write | bundled | Unverified | Succeeded | Outside scope |
| `ADSModule/ApplyInstanceConfiguration` | instances | `InstanceID Guid`, `Args Dictionary<String, String>`, `RebuildConfiguration? Boolean` | `ActionResult` | write | bundled | Unverified | Unverified | Outside scope |
| `ADSModule/ApplyTemplate` | templates | `InstanceID Guid`, `TemplateID Int32`, `NewFriendlyName? String`, `Secret? String`, `RestartIfPreviouslyRunning? Boolean` | `ActionResult` | write | bundled | Unverified | Unverified | Outside scope |
| `ADSModule/AttachADS` | targets | `Friendly String`, `IsHTTPS Boolean`, `Host String`, `Port Int32`, `InstanceID Guid` | `ActionResult` | write | bundled | Unverified | Unverified | Outside scope |
| `ADSModule/AttachADSWithPairingCode` | targets | `PairingCode String`, `Friendly String`, `IsHTTPS Boolean`, `Host String`, `Port Int32`, `InstanceID Guid` | `ActionResult` | client | bundled | Unverified | Unverified | Outside scope |
| `ADSModule/CancelPairing` | targets | None | `Void` | write | bundled | Unverified | Unverified | Outside scope |
| `ADSModule/CloneInstance` | instances | `SourceInstanceId Guid`, `TargetADSInstance Guid`, `NewFriendlyName? String`, `PostCreate? PostCreateAppActions`, `StartOnBoot? Boolean`, `TargetDatastore? Int32`, `LicenceKey? String`, `NewInstanceUsername? String`, `NewInstancePassword? String`, `DeleteSource? Boolean`, `CopyFiles? Boolean` | `RunningTask` | client | controller-2.8 | Unverified | Unverified | Outside scope |
| `ADSModule/CloneTemplate` | templates | `Id Int32`, `NewName String` | `ActionResult` | write | bundled | Unverified | Succeeded | Outside scope |
| `ADSModule/CreateDeploymentTemplate` | templates | `Name String` | `ActionResult` | write | bundled | Unverified | Succeeded | Outside scope |
| `ADSModule/CreateInstance` | instances | `TargetADSInstance Guid`, `NewInstanceId Guid`, `Module String`, `InstanceName String`, `FriendlyName String`, `IPBinding String`, `PortNumber Int32`, `AdminUsername String`, `AdminPassword String`, `ProvisionSettings Dictionary<String, String>`, `AutoConfigure? Boolean`, `PostCreate? PostCreateAppActions`, `StartOnBoot? Boolean`, `DisplayImageSource? String`, `TargetDatastore? Int32`, `Group? String` | `ActionResult` | write | bundled | Declined | Unverified | Outside scope |
| `ADSModule/CreateInstanceFromSpec` | instances | `SpecId Guid`, `TargetADSInstance Guid`, `FriendlyName String`, `PostCreate? PostCreateAppActions`, `StartOnBoot? Boolean`, `TargetDatastore? Int32`, `Group? String` | `ActionResult` | write | bundled | Succeeded | Unverified | Outside scope |
| `ADSModule/CreateLocalInstance` | instances | `Instance LocalAMPInstance`, `PostCreate? PostCreateAppActions` | `ActionResult` | write | bundled | Unverified | Unverified | Outside scope |
| `ADSModule/DeleteDatastore` | datastores | `id Int32` | `ActionResult` | write | bundled | Unverified | Succeeded | Outside scope |
| `ADSModule/DeleteDeploymentTemplate` | templates | `Id Int32` | `ActionResult` | write | bundled | Unverified | Succeeded | Outside scope |
| `ADSModule/DeleteInstance` | instances | `InstanceName String` | `RunningTask` | write | bundled | Unverified | Unverified | Outside scope |
| `ADSModule/DeleteInstanceUsers` | instances | `InstanceId Guid` | `ActionResult` | write | bundled | Unverified | Unverified | Outside scope |
| `ADSModule/DeployTemplate` | templates | `TemplateID Int32`, `NewUsername? String`, `NewPassword? String`, `NewEmail? String`, `RequiredTags? List<String>`, `Tag? String`, `FriendlyName? String`, `Secret? String`, `PostCreate? PostCreateAppActions`, `ExtraProvisionSettings? Dictionary<String, String>` | `RunningTask` | write | bundled | Unverified | Unverified | Outside scope |
| `ADSModule/DetachTarget` | targets | `Id Guid` | `ActionResult` | write | bundled | Unverified | Unverified | Outside scope |
| `ADSModule/ExtractEverywhere` | instances | `SourceArchive String` | `ActionResult` | write | bundled | Unverified | Unverified | Outside scope |
| `ADSModule/GetApplicationEndpoints` | inventory | `instanceId Guid` | `IEnumerable<JObject>` | restricted | bundled | Succeeded | Succeeded | Outside scope |
| `ADSModule/GetDatastore` | datastores | `id Int32` | `JObject` | restricted | bundled | Succeeded | Succeeded | Outside scope |
| `ADSModule/GetDatastoreInstances` | datastores | `datastoreId Int32` | `IEnumerable<JObject>` | restricted | bundled | Succeeded | Succeeded | Outside scope |
| `ADSModule/GetDatastores` | datastores | None | `IEnumerable<JObject>` | restricted | bundled | Succeeded | Succeeded | Outside scope |
| `ADSModule/GetDeploymentTemplates` | templates | None | `IEnumerable<JObject>` | restricted | bundled | Succeeded | Succeeded | Outside scope |
| `ADSModule/GetGroup` | inventory | `GroupId Guid` | `JObject` | restricted | bundled | Unverified | Succeeded | Outside scope |
| `ADSModule/GetInstance` | inventory | `InstanceId Guid` | `JObject` | read | bundled | Succeeded | Succeeded | Outside scope |
| `ADSModule/GetInstanceLiveSettings` | instances | `instanceId Guid` | `Dictionary<String, String>` | client | controller-2.8 | Succeeded | Succeeded | Outside scope |
| `ADSModule/GetInstanceNetworkInfo` | inventory | `InstanceName String` | `IEnumerable<JObject>` | restricted | bundled | Succeeded | Succeeded | Outside scope |
| `ADSModule/GetInstanceStatuses` | inventory | None | `IEnumerable<JObject>` | read | bundled | Succeeded | Succeeded | Outside scope |
| `ADSModule/GetInstances` | inventory | `ForceIncludeSelf? Boolean` | `IEnumerable<JObject>` | read | bundled | Succeeded | Succeeded | Outside scope |
| `ADSModule/GetLocalInstances` | inventory | None | `IEnumerable<JObject>` | read | bundled | Succeeded | Succeeded | Outside scope |
| `ADSModule/GetProvisionArguments` | templates | `ModuleName String` | `IEnumerable<ProvisionSettingInfo>` | restricted | bundled | Succeeded | Succeeded | Outside scope |
| `ADSModule/GetProvisionFitness` | inventory | None | `JObject` | restricted | bundled | Succeeded | Succeeded | Outside scope |
| `ADSModule/GetSupportedAppSummaries` | inventory | None | `IEnumerable<JObject>` | read | bundled | Succeeded | Succeeded | Outside scope |
| `ADSModule/GetSupportedApplications` | inventory | None | `IEnumerable<JObject>` | read | bundled | Succeeded | Succeeded | Outside scope |
| `ADSModule/GetTargetInfo` | targets | None | `JObject` | restricted | bundled | Succeeded | Succeeded | Outside scope |
| `ADSModule/GetTargetPairingCode` | targets | None | `ActionResult<String>` | client | bundled | Unverified | Unverified | Outside scope |
| `ADSModule/HandoutInstanceConfigs` | instances | `ForModule String`, `SettingNode String`, `Values List<String>` | `ActionResult` | write | bundled | Unverified | Unverified | Outside scope |
| `ADSModule/ManageInstance` | targets | `InstanceId Guid` | `ActionResult<String>` | client | bundled | Succeeded | Unverified | Outside scope |
| `ADSModule/ModifyCustomFirewallRule` | instances | `instanceId Guid`, `PortNumber Int32`, `Range Int32`, `Protocol PortProtocol`, `Description String`, `Open Boolean` | `ActionResult` | write | bundled | Unverified | Unverified | Outside scope |
| `ADSModule/MoveInstanceDatastore` | datastores | `instanceId Guid`, `datastoreId Int32` | `RunningTask` | write | bundled | Unverified | Unverified | Outside scope |
| `ADSModule/PrepareFileTransfer` | instances | `instanceId Guid` | `ActionResult<String>` | client | controller-2.8 | Unverified | Unverified | Outside scope |
| `ADSModule/ReactivateInstance` | instances | `instanceId Guid` | `RunningTask` | write | bundled | Unverified | Unverified | Outside scope |
| `ADSModule/ReactivateLocalInstances` | instances | None | `RunningTask` | write | bundled | Unverified | Unverified | Outside scope |
| `ADSModule/RefreshAppCache` | inventory | None | `Void` | write | bundled | Unverified | Succeeded | Outside scope |
| `ADSModule/RefreshGroup` | inventory | `GroupId Guid` | `ActionResult` | write | bundled | Unverified | Succeeded | Outside scope |
| `ADSModule/RefreshInstanceConfig` | instances | `InstanceId String` | `ActionResult` | write | bundled | Unverified | Unverified | Outside scope |
| `ADSModule/RefreshRemoteConfigStores` | inventory | `force? Boolean` | `Void` | write | bundled | Unverified | Succeeded | Outside scope |
| `ADSModule/RegisterTarget` | targets | `controllerUrl String`, `myUrl String`, `username String`, `password String`, `twoFactorToken String`, `friendlyName String` | `ActionResult` | client | bundled | Unverified | Unverified | Outside scope |
| `ADSModule/RegisterTargetWithCode` | targets | `controllerUrl String`, `myUrl String`, `code String`, `friendlyName String` | `ActionResult` | client | bundled | Unverified | Unverified | Outside scope |
| `ADSModule/RepairDatastore` | datastores | `id Int32` | `RunningTask` | write | bundled | Unverified | Succeeded | Outside scope |
| `ADSModule/RequestDatastoreSizeCalculation` | datastores | `datastoreId Int32` | `RunningTask` | write | bundled | Unverified | Succeeded | Outside scope |
| `ADSModule/RestartInstance` | instances | `InstanceName String` | `ActionResult` | write | bundled | Succeeded | Unverified | Outside scope |
| `ADSModule/Servers` | targets | `Data JObject`, `RealIP IPAddress` | `JSONRawResponse` | client | bundled | Unverified | Unverified | Outside scope |
| `ADSModule/SetInstanceConfig` | instances | `InstanceName String`, `SettingNode String`, `Value String` | `ActionResult` | write | bundled | Succeeded | Unverified | Outside scope |
| `ADSModule/SetInstanceNetworkInfo` | instances | `InstanceId Guid`, `PortMappings Dictionary<String, Int32>`, `ApplicationIP? String`, `mustStop? Boolean` | `ActionResult` | write | bundled | Unverified | Unverified | Outside scope |
| `ADSModule/SetInstanceSuspended` | instances | `InstanceName String`, `Suspended Boolean` | `ActionResult` | write | bundled | Succeeded | Unverified | Outside scope |
| `ADSModule/StartAllInstances` | instances | `TargetADSInstance Guid` | `ActionResult` | write | bundled | Unverified | Unverified | Outside scope |
| `ADSModule/StartInstance` | instances | `InstanceName String` | `ActionResult` | write | bundled | Succeeded | Unverified | Outside scope |
| `ADSModule/StopAllInstances` | instances | `TargetADSInstance Guid` | `ActionResult` | write | bundled | Unverified | Unverified | Outside scope |
| `ADSModule/StopInstance` | instances | `InstanceName String` | `ActionResult` | write | bundled | Succeeded | Unverified | Outside scope |
| `ADSModule/UpdateDatastore` | datastores | `updatedDatastore InstanceDatastore` | `ActionResult` | write | bundled | Unverified | Succeeded | Outside scope |
| `ADSModule/UpdateDeploymentTemplate` | templates | `templateToUpdate DeploymentTemplate` | `ActionResult` | write | bundled | Unverified | Succeeded | Outside scope |
| `ADSModule/UpdateInstanceInfo` | instances | `InstanceId String`, `FriendlyName? String`, `Description? String`, `StartOnBoot? Nullable<Boolean>`, `Suspended? Nullable<Boolean>`, `ExcludeFromFirewall? Nullable<Boolean>`, `RunInContainer? Nullable<Boolean>`, `ContainerMemory? Nullable<Int32>`, `ContainerSwap? Nullable<Int32>`, `MemoryPolicy? Nullable<ContainerMemoryPolicy>`, `ContainerMaxCPU? Nullable<Single>`, `ContainerImage? String`, `WelcomeMessage? String`, `DisplayGroup? String`, `CustomMountBindings? Dictionary<String, String>`, `ExtraContainerPackages? List<String>`, `IsMultiIPAware? Nullable<Boolean>`, `UseHostModeNetwork? Nullable<Boolean>`, `SaveOnly? Boolean` | `ActionResult` | write | bundled | Succeeded | Succeeded | Outside scope |
| `ADSModule/UpdateTarget` | targets | `TargetID Guid` | `Void` | write | bundled | Unverified | Unverified | Outside scope |
| `ADSModule/UpdateTargetInfo` | targets | `Id Guid`, `FriendlyName String`, `Url Uri`, `Description String`, `Tags List<String>` | `ActionResult` | write | bundled | Unverified | Unverified | Outside scope |
| `ADSModule/UpgradeAllInstances` | instances | `TargetADSInstance Guid`, `RestartRunning Boolean` | `ActionResult` | write | bundled | Unverified | Unverified | Outside scope |
| `ADSModule/UpgradeInstance` | instances | `InstanceName String` | `ActionResult` | write | bundled | Unverified | Unverified | Outside scope |

## AnalyticsPlugin

| Operation | Area | Parameters | Returns | Access | Source | Live controller | Docker ADS | Live Minecraft |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `AnalyticsPlugin/GetAnalyticsSummary` | analytics | `PeriodDays? Int32`, `StartDate? Nullable<DateTime>`, `Filters? Dictionary<String, String>`, `PlayerCount? Int32` | `Object` | restricted | manager-2.8 | Outside scope | Outside scope | Succeeded |
| `AnalyticsPlugin/GetUserDetails` | analytics | `Username String` | `Object` | restricted | manager-2.8 | Outside scope | Outside scope | Succeeded |

## Core

| Operation | Area | Parameters | Returns | Access | Source | Live controller | Docker ADS | Live Minecraft |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `Core/AcknowledgeAMPUpdate` | system | None | `Void` | write | bundled | Unverified | Unverified | Unverified |
| `Core/ActivateAMPLicence` | settings | `LicenceKey String`, `QueryOnly? Boolean` | `ActionResult<JObject>` | client | bundled | Unverified | Unverified | Unverified |
| `Core/AddEventTrigger` | schedules | `triggerId Guid` | `ActionResult` | write | bundled | Unverified | Succeeded | Succeeded |
| `Core/AddIntervalTrigger` | schedules | `months Int32[]`, `days Int32[]`, `hours Int32[]`, `minutes Int32[]`, `daysOfMonth Int32[]`, `description String` | `ActionResult` | write | bundled | Unverified | Succeeded | Succeeded |
| `Core/AddTask` | schedules | `TriggerID Guid`, `MethodID String`, `ParameterMapping Dictionary<String, String>` | `ActionResult` | write | bundled | Unverified | Succeeded | Succeeded |
| `Core/AsyncTest` | system | None | `String` | read | bundled | Succeeded | Succeeded | Succeeded |
| `Core/CancelTask` | tasks | `TaskId Guid` | `ActionResult` | write | bundled | Unverified | Succeeded | Unverified |
| `Core/ChangeTaskOrder` | schedules | `TriggerID Guid`, `TaskID Guid`, `NewOrder Int32` | `ActionResult` | write | bundled | Unverified | Succeeded | Succeeded |
| `Core/ChangeUserPassword` | identity | `Username String`, `OldPassword String`, `NewPassword String`, `TwoFactorPIN String` | `ActionResult` | client | bundled | Unverified | Unverified | Unverified |
| `Core/ConfirmTwoFactorSetup` | identity | `Username String`, `TwoFactorCode String` | `ActionResult` | client | bundled | Unverified | Unverified | Unverified |
| `Core/ConvertUserToOIDC` | identity | `Username String`, `OIDCSub? String` | `ActionResult` | client | controller-2.8 | Unverified | Unverified | Unverified |
| `Core/CreateRole` | roles | `Name String`, `AsCommonRole? Boolean` | `ActionResult<Guid>` | write | bundled | Unverified | Succeeded | Unverified |
| `Core/CreateTestTask` | tasks | None | `Void` | write | bundled | Unverified | Succeeded | Unverified |
| `Core/CreateUser` | users | `Username String` | `ActionResult<Guid>` | write | bundled | Unverified | Succeeded | Unverified |
| `Core/CurrentSessionHasPermission` | roles | `PermissionNode String` | `Boolean` | restricted | bundled | Succeeded | Succeeded | Succeeded |
| `Core/DeleteInstanceUsers` | users | `InstanceId Guid` | `ActionResult` | write | bundled | Unverified | Unverified | Unverified |
| `Core/DeleteRole` | roles | `RoleId Guid` | `ActionResult` | write | bundled | Unverified | Succeeded | Unverified |
| `Core/DeleteTask` | schedules | `TriggerID Guid`, `TaskID Guid` | `ActionResult` | write | bundled | Unverified | Succeeded | Succeeded |
| `Core/DeleteTrigger` | schedules | `TriggerID Guid` | `ActionResult` | write | bundled | Unverified | Succeeded | Succeeded |
| `Core/DeleteUser` | users | `Username String` | `ActionResult` | write | bundled | Unverified | Succeeded | Unverified |
| `Core/DisableTwoFactor` | identity | `Password String`, `TwoFactorCode String` | `ActionResult` | client | bundled | Unverified | Unverified | Unverified |
| `Core/DismissAllTasks` | tasks | None | `ActionResult` | write | bundled | Unverified | Succeeded | Unverified |
| `Core/DismissTask` | tasks | `TaskId Guid` | `ActionResult` | write | bundled | Unverified | Succeeded | Unverified |
| `Core/EditIntervalTrigger` | schedules | `Id Guid`, `months Int32[]`, `days Int32[]`, `hours Int32[]`, `minutes Int32[]`, `daysOfMonth Int32[]`, `description String` | `ActionResult` | write | bundled | Unverified | Succeeded | Succeeded |
| `Core/EditTask` | schedules | `TriggerID Guid`, `TaskID Guid`, `ParameterMapping Dictionary<String, String>` | `ActionResult` | write | bundled | Unverified | Succeeded | Succeeded |
| `Core/EnableTwoFactor` | identity | `Username String`, `Password String` | `ActionResult<TwoFactorSetupInfo>` | client | bundled | Unverified | Unverified | Unverified |
| `Core/EndUserSession` | identity | `Id Guid` | `Void` | client | bundled | Unverified | Unverified | Unverified |
| `Core/GetAMPRolePermissions` | roles | `RoleId Guid` | `IEnumerable<String>` | restricted | bundled | Unverified | Succeeded | Unverified |
| `Core/GetAMPUserInfo` | users | `Username String` | `UserInfo` | restricted | bundled | Unverified | Succeeded | Unverified |
| `Core/GetAMPUsersSummary` | users | None | `IEnumerable<UserInfoSummary>` | restricted | bundled | Unverified | Succeeded | Unverified |
| `Core/GetAPISpec` | system | None | `Dictionary<String, Dictionary<String, JObject>>` | restricted | bundled | Succeeded | Succeeded | Succeeded |
| `Core/GetActiveAMPSessions` | identity | None | `IEnumerable<JObject>` | client | bundled | Unverified | Succeeded | Unverified |
| `Core/GetAllAMPUserInfo` | users | None | `IEnumerable<UserInfo>` | restricted | bundled | Unverified | Succeeded | Unverified |
| `Core/GetAuditLogEntries` | diagnostics | `Before Nullable<DateTime>`, `Count Int32` | `IEnumerable<IAuditLogEntry>` | restricted | bundled | Unverified | Succeeded | Succeeded |
| `Core/GetAuthenticationRequirements` | identity | `username String` | `IEnumerable<AuthenticationRequirement>` | client | bundled | Unverified | Succeeded | Unverified |
| `Core/GetConfig` | settings | `node String` | `JObject` | restricted | bundled | Unverified | Succeeded | Succeeded |
| `Core/GetConfigs` | settings | `nodes String[]` | `IEnumerable<JObject>` | restricted | bundled | Unverified | Succeeded | Succeeded |
| `Core/GetDiagnosticsInfo` | diagnostics | None | `Dictionary<String, String>` | restricted | bundled | Unverified | Succeeded | Succeeded |
| `Core/GetModuleInfo` | system | None | `JObject` | read | bundled | Succeeded | Succeeded | Succeeded |
| `Core/GetNewGuid` | system | None | `Guid` | read | bundled | Succeeded | Succeeded | Succeeded |
| `Core/GetOIDCLoginURL` | identity | `state? String`, `redirect_uri? String` | `String` | client | bundled | Unverified | Unverified | Unverified |
| `Core/GetOIDCLogoutUrl` | identity | `redirect_uri? String` | `String` | client | bundled | Unverified | Unverified | Unverified |
| `Core/GetPermissionsSpec` | roles | None | `IList<IPermissionsTreeNode>` | restricted | bundled | Succeeded | Succeeded | Succeeded |
| `Core/GetPortSummaries` | diagnostics | None | `IEnumerable<ListeningPortSummary>` | restricted | bundled | Unverified | Succeeded | Succeeded |
| `Core/GetProvisionSpec` | settings | None | `List<JObject>` | restricted | bundled | Succeeded | Succeeded | Succeeded |
| `Core/GetRemoteLoginToken` | identity | `Description? String`, `IsTemporary? Boolean` | `String` | client | bundled | Unverified | Unverified | Unverified |
| `Core/GetRole` | roles | `RoleId Guid` | `AuthRoleSummary` | restricted | bundled | Unverified | Succeeded | Unverified |
| `Core/GetRoleData` | roles | None | `IEnumerable<AuthRoleSummary>` | restricted | bundled | Unverified | Succeeded | Unverified |
| `Core/GetRoleIds` | roles | None | `IDictionary<Guid, String>` | restricted | bundled | Unverified | Succeeded | Unverified |
| `Core/GetScheduleData` | schedules | None | `JObject` | restricted | bundled | Succeeded | Succeeded | Succeeded |
| `Core/GetSettingValues` | settings | `SettingNode String`, `WithRefresh? Boolean` | `IDictionary<String, String>` | restricted | bundled | Unverified | Succeeded | Succeeded |
| `Core/GetSettingsSpec` | settings | None | `Dictionary<String, IEnumerable<JObject>>` | restricted | bundled | Succeeded | Succeeded | Succeeded |
| `Core/GetStatus` | system | None | `JObject` | read | bundled | Succeeded | Succeeded | Succeeded |
| `Core/GetStructuredDiagnostics` | diagnostics | None | `Dictionary<String, Object>` | client | controller-2.8 | Unverified | Succeeded | Succeeded |
| `Core/GetTasks` | tasks | None | `IEnumerable<RunningTask>` | restricted | bundled | Succeeded | Succeeded | Succeeded |
| `Core/GetTimeIntervalTrigger` | schedules | `Id Guid` | `JObject` | restricted | bundled | Unverified | Succeeded | Succeeded |
| `Core/GetUpdateInfo` | system | None | `JObject` | read | bundled | Succeeded | Succeeded | Succeeded |
| `Core/GetUpdates` | diagnostics | None | `JObject` | restricted | bundled | Succeeded | Succeeded | Succeeded |
| `Core/GetUserActionsSpec` | system | None | `Object` | restricted | bundled | Succeeded | Succeeded | Succeeded |
| `Core/GetUserInfo` | users | `UID String` | `SimpleUser` | restricted | bundled | Unverified | Succeeded | Succeeded |
| `Core/GetUserList` | users | None | `Dictionary<String, String>` | restricted | bundled | Unverified | Succeeded | Succeeded |
| `Core/GetWebauthnChallenge` | identity | None | `ActionResult<String>` | client | bundled | Unverified | Unverified | Unverified |
| `Core/GetWebauthnCredentialIDs` | identity | `username String` | `JObject` | client | bundled | Unverified | Succeeded | Unverified |
| `Core/GetWebauthnCredentialSummaries` | identity | None | `IEnumerable<WebauthnCredentialSummary>` | client | bundled | Unverified | Succeeded | Unverified |
| `Core/Kill` | system | None | `Void` | write | bundled | Unverified | Unverified | Succeeded |
| `Core/Login` | identity | `username String`, `password String`, `token String`, `rememberMe Boolean` | `JObject` | client | bundled | Succeeded | Succeeded | Succeeded |
| `Core/Logout` | identity | None | `Void` | client | bundled | Succeeded | Succeeded | Succeeded |
| `Core/OIDCLogin` | identity | `code String`, `redirect_uri String`, `serverId Nullable<Guid>` | `JObject` | client | bundled | Unverified | Unverified | Unverified |
| `Core/RefreshSettingValueList` | settings | `Node String` | `ActionResult` | write | bundled | Unverified | Succeeded | Succeeded |
| `Core/RefreshSettingsSourceCache` | settings | None | `Void` | write | bundled | Unverified | Succeeded | Succeeded |
| `Core/RenameRole` | roles | `RoleId Guid`, `NewName String` | `ActionResult` | write | bundled | Unverified | Succeeded | Unverified |
| `Core/ResetUserPassword` | identity | `Username String`, `NewPassword String` | `ActionResult` | client | bundled | Unverified | Unverified | Unverified |
| `Core/Restart` | system | None | `ActionResult` | write | bundled | Unverified | Unverified | Succeeded |
| `Core/RestartAMP` | system | None | `Void` | write | bundled | Unverified | Succeeded | Unverified |
| `Core/Resume` | system | None | `Void` | write | bundled | Unverified | Unverified | Succeeded |
| `Core/RevertUserFromOIDC` | identity | `Username String` | `ActionResult` | client | controller-2.8 | Unverified | Unverified | Unverified |
| `Core/RevokeWebauthnCredential` | identity | `ID Int32` | `ActionResult` | client | bundled | Unverified | Unverified | Unverified |
| `Core/RunEventTriggerImmediately` | schedules | `triggerId Guid` | `ActionResult` | write | bundled | Unverified | Succeeded | Succeeded |
| `Core/RunSecurityCheck` | diagnostics | None | `IEnumerable<JObject>` | restricted | bundled | Unverified | Unverified | Unverified |
| `Core/SendConsoleMessage` | system | `message String` | `Void` | write | bundled | Unverified | Unverified | Succeeded |
| `Core/SetAMPRolePermission` | roles | `RoleId Guid`, `PermissionNode String`, `Enabled Nullable<Boolean>` | `ActionResult` | write | bundled | Unverified | Succeeded | Unverified |
| `Core/SetAMPUserRoleMembership` | roles | `UserId Guid`, `RoleId Guid`, `IsMember Boolean` | `ActionResult` | write | bundled | Unverified | Succeeded | Unverified |
| `Core/SetConfig` | settings | `node String`, `value String` | `ActionResult` | write | bundled | Unverified | Succeeded | Succeeded |
| `Core/SetConfigs` | settings | `data Dictionary<String, String>` | `Boolean` | write | bundled | Unverified | Succeeded | Succeeded |
| `Core/SetTriggerEnabled` | schedules | `Id Guid`, `Enabled Boolean` | `ActionResult` | write | bundled | Unverified | Succeeded | Succeeded |
| `Core/Sleep` | system | None | `ActionResult` | write | bundled | Unverified | Unverified | Unverified |
| `Core/Start` | system | None | `ActionResult` | write | bundled | Unverified | Unverified | Succeeded |
| `Core/Stop` | system | None | `Void` | write | bundled | Unverified | Unverified | Succeeded |
| `Core/Suspend` | system | None | `Void` | write | bundled | Unverified | Unverified | Succeeded |
| `Core/UpdateAMPInstance` | system | None | `Void` | write | bundled | Unverified | Unverified | Unverified |
| `Core/UpdateAccountInfo` | identity | `EmailAddress String`, `TwoFactorPIN String` | `ActionResult` | client | bundled | Unverified | Succeeded | Unverified |
| `Core/UpdateApplication` | system | None | `ActionResult` | write | bundled | Unverified | Unverified | Succeeded |
| `Core/UpdateOIDCSub` | identity | `Username String`, `OIDCSub? String` | `ActionResult` | client | controller-2.8 | Unverified | Unverified | Unverified |
| `Core/UpdatePublicKey` | identity | `PubKey String` | `ActionResult` | client | bundled | Unverified | Unverified | Unverified |
| `Core/UpdateTools` | system | None | `ActionResult<String>` | client | controller-2.8 | Unverified | Unverified | Unverified |
| `Core/UpdateUserInfo` | users | `Username String`, `Disabled Boolean`, `PasswordExpires Boolean`, `CannotChangePassword Boolean`, `MustChangePassword Boolean`, `EmailAddress? String` | `ActionResult` | write | bundled | Unverified | Succeeded | Unverified |
| `Core/UpgradeAMP` | system | None | `Void` | write | bundled | Unverified | Unverified | Unverified |
| `Core/WebauthnRegister` | identity | `attestationObject String`, `clientDataJSON String`, `description? String` | `ActionResult` | client | bundled | Unverified | Unverified | Unverified |

## EmailSenderPlugin

| Operation | Area | Parameters | Returns | Access | Source | Live controller | Docker ADS | Live Minecraft |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `EmailSenderPlugin/TestSMTPSettings` | notifications | None | `ActionResult` | write | bundled | Unverified | Succeeded | Unverified |

## FileManagerPlugin

| Operation | Area | Parameters | Returns | Access | Source | Live controller | Docker ADS | Live Minecraft |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `FileManagerPlugin/AppendFileChunk` | files | `Filename String`, `Data String`, `Delete Boolean` | `Void` | write | bundled | Unverified | Unconfirmed | Unverified |
| `FileManagerPlugin/CalculateFileMD5Sum` | files | `FilePath String` | `ActionResult<String>` | restricted | bundled | Unverified | Succeeded | Succeeded |
| `FileManagerPlugin/ChangeExclusion` | files | `ModifyPath String`, `AsDirectory Boolean`, `Exclude Boolean` | `ActionResult` | write | bundled | Unverified | Succeeded | Succeeded |
| `FileManagerPlugin/CopyFile` | files | `Origin String`, `TargetDirectory String` | `ActionResult` | write | bundled | Unverified | Succeeded | Succeeded |
| `FileManagerPlugin/CreateArchive` | files | `PathToArchive String` | `ActionResult` | write | bundled | Unverified | Succeeded | Succeeded |
| `FileManagerPlugin/CreateDirectory` | files | `NewPath String` | `ActionResult` | write | bundled | Unverified | Succeeded | Succeeded |
| `FileManagerPlugin/DownloadFileFromURL` | files | `Source Uri`, `TargetDirectory String` | `ActionResult` | write | bundled | Unverified | Succeeded | Succeeded |
| `FileManagerPlugin/DownloadFolderAsZip` | files | `DirectoryPath String` | `ActionResult<String>` | client | controller-2.8 | Unverified | Succeeded | Succeeded |
| `FileManagerPlugin/Dummy` | files | None | `Void` | read | bundled | Succeeded | Succeeded | Succeeded |
| `FileManagerPlugin/EmptyTrash` | files | `TrashDirectoryName String` | `ActionResult` | write | bundled | Unverified | Succeeded | Unverified |
| `FileManagerPlugin/ExtractArchive` | files | `ArchivePath String`, `DestinationPath? String` | `ActionResult` | write | bundled | Unverified | Succeeded | Succeeded |
| `FileManagerPlugin/GetDirectoryListing` | files | `Dir String` | `IEnumerable<JObject>` | restricted | bundled | Unverified | Succeeded | Succeeded |
| `FileManagerPlugin/GetFileChunk` | files | `Filename String`, `Position Int64`, `Length Int32` | `JObject` | client | bundled | Unverified | Succeeded | Succeeded |
| `FileManagerPlugin/ReadFileChunk` | files | `Filename String`, `Offset Int64`, `ChunkSize? Int64` | `ActionResult<String>` | client | bundled | Unverified | Succeeded | Succeeded |
| `FileManagerPlugin/ReleaseFileUploadLock` | files | `Filename String` | `ActionResult` | write | bundled | Unverified | Succeeded | Succeeded |
| `FileManagerPlugin/RenameDirectory` | files | `oldDirectory String`, `NewDirectoryName String` | `ActionResult` | write | bundled | Unverified | Succeeded | Succeeded |
| `FileManagerPlugin/RenameFile` | files | `Filename String`, `NewFilename String` | `ActionResult` | write | bundled | Unverified | Succeeded | Succeeded |
| `FileManagerPlugin/TrashDirectory` | files | `DirectoryName String` | `ActionResult` | write | bundled | Unverified | Succeeded | Succeeded |
| `FileManagerPlugin/TrashFile` | files | `Filename String` | `ActionResult` | write | bundled | Unverified | Succeeded | Succeeded |
| `FileManagerPlugin/UploadFolder` | files | `TargetDirectory String`, `Files List<FolderUploadFile>` | `ActionResult` | client | controller-2.8 | Unverified | Succeeded | Succeeded |
| `FileManagerPlugin/WriteFileChunk` | files | `Filename String`, `Data String`, `Offset Int64`, `FinalChunk Boolean` | `ActionResult` | write | bundled | Unverified | Succeeded | Succeeded |

## LocalFileBackupPlugin

The Minecraft manager uses the 2026-12-13 backup signatures above. The older DeleteBackup helper remains available for legacy installations.

| Operation | Area | Parameters | Returns | Access | Source | Live controller | Docker ADS | Live Minecraft |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `LocalFileBackupPlugin/BackupWillStopServer` | backups | None | `Boolean` | restricted | manager-2.8 | Outside scope | Outside scope | Succeeded |
| `LocalFileBackupPlugin/DeleteBackup` | backups | `BackupId String` | `JObject` | write | backup-plugin | Outside scope | Outside scope | Outside scope |
| `LocalFileBackupPlugin/DeleteFromS3` | backups | `BackupId Guid` | `ActionResult` | write | manager-2.8 | Outside scope | Outside scope | Unverified |
| `LocalFileBackupPlugin/DeleteLocalBackup` | backups | `BackupId Guid` | `ActionResult` | write | manager-2.8 | Outside scope | Outside scope | Succeeded |
| `LocalFileBackupPlugin/DownloadFromS3` | backups | `BackupId Guid` | `RunningTask` | write | manager-2.8 | Outside scope | Outside scope | Unverified |
| `LocalFileBackupPlugin/GetBackups` | backups | None | `IEnumerable<JObject>` | restricted | backup-plugin | Outside scope | Outside scope | Succeeded |
| `LocalFileBackupPlugin/RefreshBackupList` | backups | None | `Void` | write | manager-2.8 | Outside scope | Outside scope | Succeeded |
| `LocalFileBackupPlugin/RestoreBackup` | backups | `BackupId String` | `JObject` | write | backup-plugin | Outside scope | Outside scope | Succeeded |
| `LocalFileBackupPlugin/SetBackupSticky` | backups | `BackupId Guid`, `Sticky Boolean` | `ActionResult` | write | manager-2.8 | Outside scope | Outside scope | Succeeded |
| `LocalFileBackupPlugin/TakeBackup` | backups | `Title String`, `Description String`, `Sticky? Boolean` | `JObject` | write | backup-plugin | Outside scope | Outside scope | Succeeded |
| `LocalFileBackupPlugin/UploadToS3` | backups | `BackupId Guid` | `RunningTask` | write | manager-2.8 | Outside scope | Outside scope | Unverified |

## MinecraftModule

| Operation | Area | Parameters | Returns | Access | Source | Live controller | Docker ADS | Live Minecraft |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `MinecraftModule/AcceptEULA` | minecraft | None | `Boolean` | client | manager-2.8 | Outside scope | Outside scope | Succeeded |
| `MinecraftModule/BanUserByID` | minecraft | `ID String` | `Void` | write | manager-2.8 | Outside scope | Outside scope | Unverified |
| `MinecraftModule/ClearInventoryByID` | minecraft | `ID String` | `Void` | write | manager-2.8 | Outside scope | Outside scope | Unverified |
| `MinecraftModule/GetFailureReason` | minecraft | None | `String` | restricted | manager-2.8 | Outside scope | Outside scope | Succeeded |
| `MinecraftModule/KickUserByID` | minecraft | `ID String` | `Void` | write | manager-2.8 | Outside scope | Outside scope | Unverified |
| `MinecraftModule/KillByID` | minecraft | `ID String` | `Void` | write | manager-2.8 | Outside scope | Outside scope | Unverified |
| `MinecraftModule/RefreshVersionLists` | minecraft | None | `ActionResult` | write | manager-2.8 | Outside scope | Outside scope | Succeeded |
| `MinecraftModule/RefreshVersionListsIfStale` | minecraft | None | `Task` | write | manager-2.8 | Outside scope | Outside scope | Succeeded |
| `MinecraftModule/RejectEULA` | minecraft | None | `Boolean` | client | manager-2.8 | Outside scope | Outside scope | Unverified |
| `MinecraftModule/SmiteByID` | minecraft | `ID String` | `Void` | write | manager-2.8 | Outside scope | Outside scope | Unverified |

## StorePlugin

| Operation | Area | Parameters | Returns | Access | Source | Live controller | Docker ADS | Live Minecraft |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `StorePlugin/ClearStoreData` | store | `StoreName String` | `ActionResult` | write | controller-2.8 | Unverified | Unverified | Unverified |
| `StorePlugin/GetAvailableStores` | store | None | `IEnumerable<JObject>` | restricted | controller-2.8 | Succeeded | Succeeded | Succeeded |
| `StorePlugin/GetStoreCategories` | store | `StoreName String` | `IEnumerable<JObject>` | restricted | controller-2.8 | Unverified | Succeeded | Succeeded |
| `StorePlugin/GetStoreEntriesForCategory` | store | `StoreName String`, `CategoryId String`, `CategoryType? String`, `page? Int32`, `pageSize? Int32` | `PagedRecords<JObject>` | restricted | controller-2.8 | Unverified | Succeeded | Succeeded |
| `StorePlugin/GetStoreEntry` | store | `StoreName String`, `EntryId String` | `JObject` | restricted | controller-2.8 | Unverified | Unverified | Succeeded |
| `StorePlugin/GetStoreFilterKeys` | store | `StoreName String` | `IEnumerable<String>` | restricted | controller-2.8 | Unverified | Succeeded | Succeeded |
| `StorePlugin/GetStoreFilterSelections` | store | `StoreName String` | `Dictionary<String, String>` | restricted | controller-2.8 | Unverified | Succeeded | Succeeded |
| `StorePlugin/GetStoreFilterValues` | store | `StoreName String`, `FilterKey String` | `IEnumerable<String>` | restricted | controller-2.8 | Unverified | Succeeded | Succeeded |
| `StorePlugin/InstallStoreEntry` | store | `StoreName String`, `EntryId String` | `RunningTask` | write | controller-2.8 | Unverified | Unverified | Unverified |
| `StorePlugin/SearchStore` | store | `StoreName String`, `SearchQuery String`, `page? Int32`, `pageSize? Int32` | `PagedRecords<JObject>` | restricted | controller-2.8 | Unverified | Succeeded | Succeeded |
| `StorePlugin/SetStoreEntryAutoUpdate` | store | `StoreName String`, `EntryId String`, `AutoUpdate Boolean` | `Task` | write | controller-2.8 | Unverified | Unverified | Unverified |
| `StorePlugin/SetStoreEntryDisabled` | store | `StoreName String`, `EntryId String`, `Disabled Boolean` | `Task` | write | controller-2.8 | Unverified | Unverified | Unverified |
| `StorePlugin/SetStoreFilterSelections` | store | `StoreName String`, `Filters Dictionary<String, String>` | `Void` | write | controller-2.8 | Unverified | Succeeded | Succeeded |
| `StorePlugin/UninstallStoreEntry` | store | `StoreName String`, `EntryId String` | `ActionResult` | write | controller-2.8 | Unverified | Unverified | Unverified |
| `StorePlugin/UpdateEverything` | store | None | `RunningTask` | write | controller-2.8 | Unverified | Succeeded | Unverified |
| `StorePlugin/UpdateStoreEntries` | store | `StoreName String` | `RunningTask` | write | controller-2.8 | Unverified | Succeeded | Unverified |
| `StorePlugin/UpdateStoreEntry` | store | `StoreName String`, `EntryId String` | `RunningTask` | write | controller-2.8 | Unverified | Unverified | Unverified |

## WebhookPlugin

| Operation | Area | Parameters | Returns | Access | Source | Live controller | Docker ADS | Live Minecraft |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `WebhookPlugin/TriggerWebhookEvent` | notifications | `payload String` | `Void` | write | bundled | Unverified | Unverified | Unverified |
