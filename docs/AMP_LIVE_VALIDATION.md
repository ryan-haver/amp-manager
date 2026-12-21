# AMP live validation

Pre-publication compatibility checks exercised an authorized AMP 2.8.0.8 controller over HTTPS. The project matched all **206 controller declarations and 347 parameters** and all **160 Minecraft manager declarations and 209 parameters**. Reviewed live reports confirmed **42 of 206 controller methods** and **89 of 160 methods on each of two disposable managers**. Both managers passed file, restart, archive, native backup and incremental sync checks. Both Minecraft 26.4 games passed deployment and recovery checks, both original worlds were restored, and both managers ended stopped.

Two [fresh Docker Desktop controllers](AMP_DOCKER_LAB.md) running 2.8.0.10 each verified **126 of 206 controller methods**. The recorded sets share 35 methods. Across the two controller builds 133 distinct names have a live success, including 91 additional methods verified in Docker. Each build has its own requirements and evidence.

## What ran on AMP

| Scope | Result | Limit |
| --- | --- | --- |
| Public controller | 12 of 12 visible signatures and 27 of 27 parameters matched after the public contract changes. | Only metadata was available to the checker before sign-in. |
| Signed-in controller | 206 of 206 signatures and 347 of 347 parameters matched. Two independent captures agreed on all structural fields. | A catalog comparison does not run the methods. |
| Controller execution | All 12 default reads, 19 restricted reads, seven writes and four trusted client operations succeeded. | Manual creation has no confirmed success. Acknowledgments without a matching inventory change are excluded. |
| Earlier existing manager | Module information and the limited catalog returned successfully. All 11 visible signatures and 21 parameters matched. | The status request returned HTTP 401. This does not identify which login or permission condition was missing. |
| Provisioning | The initial manual requests failed validation on `AdminUsername`. With generated administrator values, the controller acknowledged creation but could not bind the panel address. A subsequent Java template run created two managers. | The original refusal label alone cannot establish an invalid license or an exhausted quota. |
| Reconciliation | Before template creation, three inventory views confirmed no leftover test batches and zero current controller tasks. | A point-in-time observation cannot exclude a later asynchronous change. |
| Existing servers | No lifecycle, configuration, backup, file replacement or recovery requests were sent to existing games. | The checks used two new disposable managers. |
| New Minecraft managers | Each exposed 160 matching declarations and 209 matching parameters on version 2.8.0.10. Separate authorized logins, file checks and logout succeeded on both. | Each manager executed 23 distinct methods during the pair drill. |
| Restart and persistence | Four more methods succeeded on each manager. Both files survived a restart. | Minecraft stayed stopped. No game protocol or world load was tested. |
| Storage and backup restoration | Nine more methods succeeded on each manager. AMP restored a missing marker and preserved the held copy and two original files. | The data was synthetic. A separate legacy append failed its content check. |
| Game installation and world saves | Both official 26.4 games saved, reloaded and retained the correct test value through two kinds of restart. | The test used new worlds. No external player joined. |
| Manager resources | Both managers passed all eight store reads and returned matching game port summaries. | No store content was installed. |
| Maintenance | Both managers retained the installed release, suspended and resumed the idle game, and passed individual manager restarts through the controller with fresh sign-ins. | The checks targeted these two managers one at a time. Shared services and fleet operations were excluded. |
| Incremental sync | Both managers verified the upload, removal, empty second preview, move and exact downloaded tree. | The exercise used small scratch directories on stopped games. |
| Live deployment | Two rounds per manager and entry state passed with 32 console score checks. The runner verified cleanup and restored the original saves. | Each package contained inert text. Player connectivity and mod loading remain unverified. |
| [Additional live checks](#additional-live-checks-on-december-14) | Both labels were restored. Both managers passed seven additional methods and a separate integrity check. | Manual sleep remained unconfirmed on A. The second manager did not repeat it. |
| Java status probe | Both games loaded the saved marker and stopped gracefully. Direct Java status requests from the test client timed out. | A successful server list ping and client connection remain unverified. |

Early fleet checks succeeded on 20 distinct controller operations before encountering an HTTP 401 on a separate existing manager; subsequent service-login runs completed all 27 selected reads and logout cleanly. The [read-only checker](AMP_API_GUIDE.md#check-a-live-controller) reports login and logout separately.

## Provisioning diagnosis

Controller log review confirmed that `ADSModule/CreateInstance` rejected both empty-string and JSON `null` `AdminUsername` parameters. With generated non-empty administrator values, ADS acknowledged the request but could not bind an advertised address absent from the container's local interfaces, so no manager appeared. The checker therefore requires inventory confirmation before counting creation, start or stop as successful.

The SDK now supplies non-empty strings for each [disposable manager](AMP_LAB.md#execute-once) at dispatch. It recognizes specific parameter errors inside HTTP 200 exceptions and discards raw provider text. A separate, optional managed login uses the [ADS authorization flow](https://github.com/k8thekat/AMPAPI_Python/blob/main/ampapi/instance.py) to isolate the controller and manager sessions.

## Disposable Minecraft managers

Using the [Java template](AMP_LAB.md#optional-provisioning-modes), the controller provisioned two disposable Minecraft 2.8.0.10 managers (slots A and B). The checker waits for anonymous module metadata before requesting a grant, verifies the [Minecraft declarations](../packages/amp-client/spec/2.8.0.10-minecraft.json), compares baseline and replacement file bytes, checks MD5 compatibility, verifies persistence across separate restarts, and confirms managed logout and shutdown with zero failed or skipped checks.

The [manager execution table](AMP_API_COVERAGE.md#minecraft-manager-execution) lists outcomes separately. The pair and restart checks accounted for 27 successes on each manager, including the analytics summary, Minecraft failure diagnostic, backup list and backup stop policy.

### Archives and local backups

Both managers copied the baseline into an empty directory, created a ZIP and extracted the original bytes. Each also passed a directory rename, a two-part write with explicit byte offsets and final chunk confirmation, and the removal of just the newly verified scratch file and directory to AMP trash. On the first manager, a separate legacy `AppendFileChunk` call returned without a provider error but left the marker unchanged. Two later reads confirmed the original marker remained. The legacy append is excluded from the successful set.

Each manager refreshed an empty backup list and took one local backup. The first size check timed out because the checker did not recognize AMP's `TotalSizeBytes` and `CompressedSizeBytes` fields. That receipt remains unchanged. A new inventory check and the linked restore confirmed the backup. The second backup passed on the first check. The SDK now distinguishes original and stored sizes.

The first inspection checks stopped before any file change when the empty manager's default folders were unrecognized or a task remained. An early comparison also rejected directory timestamps that changed on startup. The final inspection matched the source reports, backup, file names, sizes and contents independently of directory timestamps.

At 03:55 and 03:56 UTC on December 13, each manager moved its extracted marker to a unique held name and restored its own local backup with `DeleteExistingData` set to `false`. Both restored markers, held copies and original file pairs matched the expected bytes. Both managers signed out and stopped. The check preserved test files, local backups, trash and evidence. The [storage drill](AMP_LAB.md#verify-archives-and-local-backup-restoration) raised the verified total to 36 of 160 methods on each manager. This storage stage ran before game installation.

### Live Minecraft saves

On December 13 UTC, the [game checks](AMP_LAB.md#verify-a-live-minecraft-world) compared 15 settings on each new manager. The original layout check stopped when it encountered the restored `__AMPBackupManifest.ampjson`. The updated check accepts this regular, bounded metadata file and still rejects unknown files. The legacy `GetFileChunk` method returned the correct baseline bytes on both managers.

At 04:16 UTC both test managers confirmed an enforced whitelist, a one-player limit and reduced view and simulation distances. The game address was managed by AMP and was left unchanged. The first version check refused an unrecognized selection before installation. Both managers had selected a release candidate marked as a snapshot. From the 104 numbered releases offered by the official server setting, the installer selected 26.4. At 04:20 UTC each manager verified a 64,185,881-byte server JAR. Both fingerprints matched and the test settings survived restarts.

After the [Minecraft EULA](https://www.minecraft.net/en-us/eula) was explicitly accepted for the disposable test games, both managers reached `Ready` with online mode and whitelist enforcement enabled, saved and reloaded a test scoreboard value across both manager and game restarts, verified `world/level.dat`, stopped cleanly, and confirmed logout.

The 12 additional methods brought the manager total to 48 of 160. The test covered two new vanilla saves. There was no external player login, client protocol check, modded world migration or deployment rollback in this run.

### Store and Java status

Both managers offered five stores. The Modrinth provider returned two filter keys, 50 categories, three entries on the requested page and three search results. Reading one returned entry by ID confirmed its identity on each manager. No store preferences or installed content changed. The eight store operations plus `Core/GetPortSummaries` increased the total to 57 methods on both managers.

Each manager's `server.properties`, port summaries and combined application endpoint agreed. The controller advertised one private address on the local target. Each game became ready and returned the expected saved score. A single three-second Java Server List Ping to each game's declared destination timed out from the workstation. On the second manager, AMP also showed the port changing from idle to listening. This leaves the reason for the timeout undetermined. Neither test changed routing or firewall settings. Both games and managers stopped and both sessions logged out after each check.

An [offline version check](27_DEPLOYMENT_GUIDE.md#release-acceptance) with the locked Mineflayer 4.39.0 installation recognized Java 26.1 and 26.1.1, which share a protocol number. It rejected the installed server release, 26.4. The staging launcher now checks an explicit bot version before any controller request. This check cannot establish player connectivity.

The [loopback protocol test](../mineflayer-bot/protocol-smoke.cjs) reproduced an acceptance bug with the real bot. A health update alone triggered a spawn event while the position still contained its initial placeholder. The client now waits for an actual server position and a spawn event in the same world. It accepted both packet orders and rejected a health update alone, a position alone, a kick and a position from a previous world. This fixture used the 1.12.2 protocol with offline authentication. Neither 26.4 manager received a player connection.

[Two local staging cases](../mineflayer-bot/staging-smoke.cjs) exercised the CLI and real client with a loopback AMP fixture. A successful spawn and an incomplete login each produced one JSON report with an explicit bot outcome. Both restored the original files and stopped lifecycle, and each signed out once. The tests caught mixed JSON output, a missing bot failure check and an unattended password session that was left open.

### Recovery of both saved worlds

On December 13, both [save recovery runs](AMP_LAB.md#restore-a-save-and-boot-the-recovered-copy) succeeded. The original native fixture backup was still present on each manager. The recovery drill used the project's `AmpFileManagerTransport` and `SaveBackupManager` to capture each fresh game world separately.

| Manager | Files | Directories | World bytes | Local archive bytes | Chunks written to the new folder |
| --- | --- | --- | --- | --- | --- |
| A | 26 | 17 | 2,276,758 | 263,901 | 32 |
| B | 26 | 17 | 2,276,767 | 264,942 | 32 |

The verifier checked each extracted save and the complete staged upload against the original. At 05:10 and 05:11 UTC, the game on each manager loaded its restored copy and returned the original score. After graceful shutdown, each manager retained the played copy separately and returned its untouched original to `world`. The file hashes, directories and two original fixture files matched on each slot. Both managers stopped and signed out. The local archives and manifests remain in private recovery storage. These checks used methods already counted. They did not exercise a mod loader or an authenticated player connection.

### Maintenance and individual manager restarts

Both [maintenance runs](AMP_LAB.md#check-maintenance-and-individual-restarts) returned live settings and both diagnostic formats. Only field counts were retained. Refreshing the version choices changed the list from 871 to 1,051 entries on both slots. The selected release, installed package and world checks still matched. The checker observed suspension and resumption while the game was idle on each manager. These checks added seven manager methods and one controller method.

On the first restart preflight, the controller task list was still occupied after the sign-out on A. The manager stopped without a restart request. The next run verified that history and waited for an empty task list. For each slot, one `ADSModule/RestartInstance` request caused a running manager to go offline and return. A fresh authenticated session verified the manager identity, game package, world and fixture files after each restart. All four manager sessions and both controller sessions logged out. The managers ended stopped. This added the 38th distinct controller method. Neither test restarted the controller.

### Individual controller changes

A's first `ADSModule/SetInstanceConfig` request changed the idle game's view distance from 4 to 5. Follow-up calls in the original manager session failed, including logout. A new session read 5, restored 4 through `Core/SetConfig`, verified the package, world and both test files, signed out and stopped the manager. The [recovery check](AMP_LAB.md#check-maintenance-and-individual-restarts) linked this action to the interrupted run without resending the controller change.

On B, the revised check signed out before sending the controller request. A fresh login read the new value, restored the original value of 4 and verified it. This successful run counts once for the controller. The earlier interruption on A remains unconfirmed in the report review.

For `ADSModule/SetInstanceSuspended`, the checker revalidated the manager identity and observed its suspension flag change from false to true and back to false. The controller took about 94 seconds on A and 93 seconds on B to confirm the second request. All four manager logins and both controller sessions signed out after the checks. Both managers ended stopped and unsuspended. No shared setting or other game was changed.

The [offline review with `--verify-controls`](AMP_API_GUIDE.md#review-a-complete-manager-batch) verified 60 reports against their 60 journals, including the eight records for these controls. It linked the extra restart preflight and the interrupted settings change to their follow-up checks. The original settings change on A remains unconfirmed. The confirmed result on B establishes the recorded controller success.

### Local backup pin checks

At 06:28 UTC on December 13, each manager verified its own local fixture backup against the fingerprint from the restore. Both reported an unpinned backup, acknowledged a pin and returned the pinned state twice. Each manager then confirmed the original unpinned state. The checker verified both original files, stopped the manager and signed out. The check involved no backup deletion, remote storage or shared retention change. `LocalFileBackupPlugin/SetBackupSticky` brought each manager to 65 of 160 methods.

### Live deployment and rollback

At 07:15 and 07:16 UTC on December 13, both managers completed a [live staging drill](AMP_LAB.md#deploy-and-roll-back-against-a-playable-save). Each run uploaded a fresh, verified copy of its archived world. The original and the prior playback copy remained separate. The production `AcceptanceRunner` used the AMP file transport to deploy a single inert text file in a dedicated package directory. The game returned the original scoreboard value before deployment, after deployment and after the injected failure and rollback. All six reads came from the running games through AMP's console.

| Manager | Game starts | Confirmed moves | Score reads | Staging archives | Compressed bytes | Duration |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| A | 4 | 20 | 3 | 7 | 792,107 | 80.6 s |
| B | 4 | 20 | 3 | 7 | 795,145 | 79.1 s |

The checker confirmed the deployed file's contents after rollback and the original empty package directory after cleanup. It compared each restored working copy and the untouched original with the entry manifest, including all files and empty directories. No player joined. Both games and managers stopped and both sets of sessions signed out. These checks used existing methods in the execution record.

The [offline review](AMP_API_GUIDE.md#review-a-complete-manager-batch) with `--verify-controls --verify-deployments` matched 62 reports to their journals. It verified the original two world archives and the 14 additional archives against the two private action histories. Each history contained the completed acceptance action and two deployment records marked as rolled back. The review left the evidence unchanged.

### Upload recovery, exclusions and ZIP downloads

The first lock release on A acknowledged the request but left a temporary file. A separate read-only file check found the exact 28-byte marker. The original receipt still records an unconfirmed write and release. The [revised checks](AMP_LAB.md#check-interrupted-uploads-exclusions-and-zip-downloads) used fresh markers on both managers.

| Operation | Evidence on both managers |
| --- | --- |
| `FileManagerPlugin/ReleaseFileUploadLock` | The temporary marker was readable twice. A final chunk at byte 28 produced the expected 37-byte file and left no temporary entry in its folder. Two reads matched. |
| `FileManagerPlugin/ChangeExclusion` | Only a new marker was excluded. Two observations confirmed exclusion and two confirmed the original inclusion after reversal. Its contents matched throughout. |
| `FileManagerPlugin/DownloadFolderAsZip` | The response contained an inline ZIP. Its single filename, CRC and uncompressed bytes matched the scratch file. |

These checks brought both managers to 68 of 160 methods. Both managers stopped and all six runs confirmed manager and controller logout. The complete review linked 68 reports to their journals, two original world archives, two action histories and 14 deployment archives.

Two early tests on A were excluded from the successful set. The legacy append with explicit release left only the original bytes. `UploadFolder` rejected the local fixture's `Path` and `Data` shape. The catalog does not define the fields of `FolderUploadFile`. The later checks verified the two original files. No uncertain request was repeated.

### Deployment with a running entry

At 07:50 and 07:52 UTC on December 13, both [running-game drills](AMP_LAB.md#verify-an-already-running-game) completed. The lab booted a fresh working copy before handing control to the production runner. Both action histories recorded `Ready`. The checker read the saved score before handing over the game, at baseline, after deployment, after rollback and again after the runner restored the game to `Ready`. The lab then stopped the disposable game, retained the played copy and returned its untouched original to `world`.

| Manager | Starts and stops | Confirmed moves | Score reads | Staging archives | Compressed bytes | Duration |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| A | 6 each | 20 | 5 | 7 | 792,212 | 114.3 s |
| B | 6 each | 20 | 5 | 7 | 795,249 | 112.1 s |

The first shutdown changed the working saves to 2,276,767 bytes on A and 2,276,754 bytes on B. The pre-resume file hashes and directory names matched the respective shutdown snapshots exactly. The final check verified the untouched originals against their original manifests. Both games and managers stopped, and all four logouts were confirmed. This used inert packages and the AMP console. It did not test an external player or a mod loader.

### MCP lookup and session cleanup

Service-login diagnostic refinements separated `login-token-address-mismatch`, `login-token-locked`, `login-lock-ambiguous` and `login-lock-unspecified` into fixed closed-set refusal labels (`classifyLoginFailure`) without exposing raw provider wording. With an authorized connection, the [MCP identity checks](AMP_LAB.md#verify-a-manager-through-mcp) passed on both lab slots (catalog, preview, manager ID, stopped state and confirmed controller logout).

The [CLI cleanup tests](../packages/mcp-server/test/cli-logout.test.ts) verify clean sign-out after stdio shutdown and profile discovery, with zero requests on offline previews and safe warning handling on failed logout.

## Successful controller methods

The table counts distinct methods across the service login checks, including login and logout. It excludes the initial public-only checks, unconfirmed writes, repeated calls and child-manager calls. The SDK issued the requests. The categories show the corresponding MCP access policy.

The [execution matrix](AMP_API_COVERAGE.md#signed-in-controller-execution) lists each method's status. Manual creation was declined and 163 other methods remain unverified in this record. The offline command `npm run coverage:amp -- --require-live-controller` exits nonzero with these results.

| Module | Access | Methods |
| --- | --- | --- |
| ADSModule | Default read | `GetInstance`, `GetInstances`, `GetInstanceStatuses`, `GetLocalInstances`, `GetSupportedApplications`, `GetSupportedAppSummaries` |
| Core | Default read | `AsyncTest`, `GetModuleInfo`, `GetNewGuid`, `GetStatus`, `GetUpdateInfo` |
| FileManagerPlugin | Default read | `Dummy` |
| ADSModule | Restricted read | `GetApplicationEndpoints`, `GetDatastore`, `GetDatastoreInstances`, `GetDatastores`, `GetDeploymentTemplates`, `GetInstanceNetworkInfo`, `GetProvisionArguments`, `GetProvisionFitness`, `GetTargetInfo` |
| Core | Restricted read | `CurrentSessionHasPermission`, `GetAPISpec`, `GetPermissionsSpec`, `GetProvisionSpec`, `GetScheduleData`, `GetSettingsSpec`, `GetTasks`, `GetUpdates`, `GetUserActionsSpec` |
| StorePlugin | Restricted read | `GetAvailableStores` |
| ADSModule | Write | `CreateInstanceFromSpec`, `RestartInstance`, `SetInstanceConfig`, `SetInstanceSuspended`, `StartInstance`, `StopInstance`, `UpdateInstanceInfo` |
| ADSModule | Trusted client | `GetInstanceLiveSettings`, `ManageInstance` |
| Core | Trusted client | `Login`, `Logout` |

## What changed in the client

The [signed-in declaration snapshot](../packages/amp-client/spec/2.8.0.8-controller.json) contains only method names, types, optional flags, enum values and complex-type flags. Compared with the bundled export it adds 27 methods and changes 12 signatures. The [method matrix](AMP_API_COVERAGE.md) covers all three exports. The Minecraft profile adds 19 unique names and ten revised signatures. The four older backup helpers remain available. Class names alone do not establish the nested field layout of an undocumented object.

The live controller used a target `InstanceId` alongside a numeric `Id`. Its child rows used `InstanceID`. The lab checker now distinguishes these fields, recognizes explicit null provisioning fitness as an absent sample, checks the selected datastore and records a private request before creation. The target's positive creation flag and an active datastore did not guarantee license availability.

## Local verification of the changes

Historical pre-publication verification runs on Windows and Linux x64 exercised the locked MCP SDK 1.32.2 tree across all workspaces, contracts, stdio, memory checks and optional bot suites. See the [local verification matrix](#local-verification-matrix) below for current release figures.

## Transfer and recovery verification

The tests in this section use local files and simulated AMP responses to exercise transfer integrity, installation/rollback verification, acceptance recovery, incremental sync, concurrent-edit collision handling and two-manager lab drills. No additional controller or manager method received live credit.

| Check | Result |
| --- | --- |
| [Directory transfers](../packages/sync-engine/test/amp-transfer-integrity.test.ts) | An ignored folder creation and a replacement empty folder passed the old file-only comparison. Uploads now check exact directory names. Downloads reject a changed listing, ambiguous entries, malformed chunks and inconsistent lengths. |
| [Installation and rollback](../packages/orchestrator/test/release-readiness.test.ts) | Tests reproduced a successful response with a missing live directory. A move now requires a vacant destination, disappearance of the source and a unique destination directory. Installation verifies the unfiltered tree before restart. A changed rollback copy blocks an explicit rollback before the game stops. |
| [Acceptance recovery](../packages/orchestrator/test/review-acceptance.test.ts) | A missing source blocks capture. A copy that leaves both directory names visible keeps the journal pending. After inspection, recovery proved the original bytes were back without replaying the move. |
| [Incremental sync](../packages/mcp-server/test/amp-sync.test.ts) | A loopback HTTP peer accepted a multipart upload, ignored a write, reported a wrong byte total or ignored a trash request. The dispatcher checked completed counts and action status. An unverified transfer prevented deletion of obsolete files. |
| [Concurrent edits and name collisions](../packages/sync-engine/test/amp-transfer-integrity.test.ts) | A same-length edit to an obsolete file during upload survived on both a mounted directory and an AMP peer. A Unicode-normalizing peer previously overwrote a same-looking file without reporting an error. The new preview and apply rejected the ambiguous source before any write. |
| [Two-manager drill](AMP_LAB.md#verify-incremental-sync-through-mcp) | The Python and Node launchers exercised the workflow locally. Ten scenarios cover success, missing or linked folders, a foreign file, stale bytes, ignored changes and users present before or during the drill. The offline reviewer rejected nine altered records, including a missing pre-deletion read, and required both slots. |

### Live incremental sync

Both [incremental sync drills](AMP_LAB.md#verify-incremental-sync-through-mcp) passed on the disposable lab pair. The MCP dispatcher added one file, updated one, removed one obsolete file after verifying the transfer and kept one unchanged on each manager. A second preview found no changes. The runner moved and downloaded the scratch directory, verified the bytes and empty directory, and checked both original markers; both managers stopped and confirmed logout.

### Live verification of the updated deployment runner

A [second deployment run](AMP_LAB.md#run-a-new-deployment-after-a-successful-drill) passed for both stopped and running entry states on both slots (four runs total, 16 additional console score checks, 32 across both rounds). Each run verified rollback, empty package directories, restored working copies, untouched original world archives, cleanup and confirmed logouts. An external player connection and a modded save remain separate release checks.

### Large transfers with a measured memory limit

The [revised checks](AMP_API_GUIDE.md#test-large-transfers-offline) set both old-generation and semi-space limits (`--max-old-space-size=52 --max-semi-space-size=4`) and verify V8's effective 64 MiB heap limit before starting. With a measured 64 MiB heap, the save check restored 128 MiB and the loopback FileManager check transferred 134,217,765 bytes across 513 writes, 2,052 data reads and 3 pre-deletion reads with matching SHA-256 digests.

### Checks on the updated runner

Pre-publication Windows, Linux x64 and Alpine x64/ARM64 checks verified the compiled 11-workspace production layout, MCP stdio, optional bot protocol/staging fixtures and loopback HTTP matrices. See the [local verification matrix](#local-verification-matrix) below for current release figures.

The in-progress MCP SDK 2.5 work in the shared checkout was tested separately on Node 24.22.2. Windows passed 3,039 tests with two skips. Linux x64 passed 3,035 with six different skips. Together they covered all 3,041 tests in 97 files. Both platforms passed the 2026-07-28 and 2025-11-25 protocol checks. The Alpine runtime checks also passed on both architectures using a separate development client and a production server with development and optional dependencies omitted. These results include code outside the committed revision.

## Additional live checks on December 14

The revised SDK and [lab exercises](AMP_LAB.md#verify-settings-and-backup-retention) confirmed seven more methods on each manager. The controller also confirmed a temporary display name change on each stopped test manager. The checker verified the new value and original value through separate inventory reads. It checked the restored name again after startup and shutdown. Both changes used `ADSModule/UpdateInstanceInfo` with `SaveOnly`.

| Method on both managers | Live result |
| --- | --- |
| `Core/GetTimeIntervalTrigger` | The single interval matched the configured trigger and its one attached task. This initial lookup left the state unknown. The later interval exercise verified the numeric enable flag. |
| `Core/RefreshSettingsSourceCache` | Each manager returned the same 245 setting names, selected release and schedule before and after refresh. This confirms the response and visible state. The internal cache is not observable. |
| `StorePlugin/SetStoreFilterSelections` | A temporary Modrinth filter took effect. Both selections returned to the original empty state. No package was installed. |
| `FileManagerPlugin/DownloadFileFromURL` | Both managers downloaded the [pinned release metadata](../scripts/lib/amp-release-data.mjs). Two reads on each matched the expected 47,942 bytes and SHA-256. Only the new scratch directory went to trash. |
| `Core/CurrentSessionHasPermission` | Each manager confirmed the specific permission advertised for taking local backups. The first capacity check alone could not identify that permission. |
| `LocalFileBackupPlugin/DeleteLocalBackup` | Each manager created a fresh local-only test backup. The test deleted only that new backup and verified the original backup record again. No remote backup was touched. |
| `Core/Kill` | Each isolated restored copy loaded the expected score. One forced exit per slot led to three consecutive stopped observations with no players or pending tasks. The original save returned to its active path and matched its archive. |

### Sleep and retained saves

Two separate restored copies on A tested `Core/Sleep`. The first used the original settings. The second temporarily enabled sleep mode and verified the setting by reading it back. AMP acknowledged both requests. Neither run observed a sleeping state in 90 status checks. Both games stopped, released the port and returned the original save. The second run also verified restoration of the original setting. The failed reports remain intact. B did not run this exercise and neither manager gets credit for sleep.

The final [integrity checks](AMP_LAB.md#verify-retained-worlds) started one manager at a time with the game stopped. Both live trees matched the original verified archives, including every file hash and empty directory.

| Slot | Files | Directories | Uncompressed bytes | Original backup | Game port |
| --- | ---: | ---: | ---: | --- | --- |
| A | 26 | 17 | 2,276,758 | Matched | Idle before and after |
| B | 26 | 17 | 2,276,767 | Matched | Idle before and after |

The MCP lookups verified the two original identities, both managers stopped and successful logout.

### Schedule and upload checks

Both Minecraft managers passed fourteen additional methods using the [schedule, upload and analytics exercises](AMP_LAB.md#verify-schedule-changes-and-folder-uploads). Each check started just one manager and left the game stopped. The other manager stayed offline. The [manager inventory](AMP_API_COVERAGE.md#manager-execution-by-area) now shows all 12 schedule methods verified, including two reads from earlier runs.

| Verified methods | Evidence on both managers |
| --- | --- |
| `Core/AddIntervalTrigger`, `Core/EditIntervalTrigger`, `Core/SetTriggerEnabled`, `Core/DeleteTrigger` | A fresh empty interval appeared, changed description and returned `EnabledState` values of 0, 1 and 0 across three changes. Its removal restored the original schedule. The client now interprets these two numeric values and rejects conflicting flags. |
| `Core/AddTask`, `Core/EditTask`, `Core/ChangeTaskOrder`, `Core/DeleteTask` | Two waits were added to a different disabled interval. One duration changed. AMP used sparse sort keys. The two IDs went from keys 0 and 10 to keys 20 and 10. A second read confirmed the reversal. Both tasks and the interval were removed without running the waits. |
| `Core/AddEventTrigger` | Each manager added and removed an empty, previously unconfigured player event. Its returned template temporarily had a different enable state. A fresh start restored the exact original configured schedule and all 30 available definitions, including their states. Available template IDs are excluded from the cross-start comparison. No event was run. |
| `Core/RunEventTriggerImmediately` | Each manager showed a null `LastRun` twice on a new enabled interval with no tasks. A single request produced a timestamp in the test window. The next read matched. The interval was disabled, removed and the original schedule verified. This covers immediate firing only. |
| `Core/GetUserInfo` | Two game player UUIDs generated separately on each run returned bare JSON null. Each lookup followed fresh idle and empty player list checks. No connected player or AMP account information was retrieved. |
| `AnalyticsPlugin/GetUserDetails` | Two new synthetic labels per manager returned bare JSON null. The four results establish the missing-record case only. The tests used no actual player names and kept no returned details. |
| `Core/GetAuditLogEntries` | Two requests limited to one row each returned empty arrays for fixed dates before the lab existed. The test covered the empty page boundary. It did not request recent activity or contact the controller audit endpoint. |
| `FileManagerPlugin/UploadFolder` | A single text file using `RelativePath` and `Base64Data` appeared under a new scratch directory. Both reads on each slot matched the expected name, size and bytes. This was a trusted client operation. |

The [in-game analytics feature](https://discourse.cubecoders.com/t/about-in-game-analytics-in-amp/14529) concerns game players. The first two history tests on A stopped at response validation. A diagnostic distinguished an explicit JSON null from an empty body. The revised SDK accepts that value on this lookup and continues to reject a missing body, a null in a response envelope or a provider refusal. The successful pair used fresh labels. Earlier failures are retained separately.

On A, AMP acknowledged `Core/RunEventTriggerImmediately` for a separate three-second wait on a new disabled interval. None of seven polls identified the running task. The task and interval were removed and the original schedule matched. A second test on a different disabled interval with a one-second Wait saw no timestamp in five reads. Both tests were excluded from the successful set. B did not repeat them. The successful empty-interval exercise does not establish that either Wait ran.

A subsequent read on each manager found 51 available task methods, including the action needed for a [scheduled score check](AMP_LAB.md#verify-a-scheduled-score-on-a-restored-copy). The existing interval and its task matched in both views. The managers stopped and the games stayed off. The optional game exercise has no live receipts. The offline verifier rejected the incomplete pair.

Earlier trials on A recorded unconfirmed order changes, event cleanup comparisons and rejected upload formats. None contributed to the successful set. A separate test of two legacy append calls on a new scratch name failed to produce a verified file after lock release. In a further test on A, the manager acknowledged an append to an active upload. After lock release the only temporary file still contained the original 28 bytes. The checker stopped before the final write. A signed out and stopped. B did not repeat the trial. `FileManagerPlugin/AppendFileChunk` remains unverified.

### Stopped manager permissions on December 15 UTC

The controller [access check](AMP_LAB.md#verify-access-to-a-stopped-manager) found exactly one advertised Manage permission bound to each disposable ID. The controller returned true for both `Core/CurrentSessionHasPermission` calls. Fresh inventory and detail reads verified the same targets before and after each call. Both managers remained stopped, both sessions logged out and no permissions changed. This establishes the test login's management access on these two instances only.

The [complete review](AMP_API_GUIDE.md#review-a-complete-manager-batch) checked **114 reports against 114 journals**, two original world archives, eight deployment histories and 56 additional archives. It reproduced 89 methods on each manager. Separately, the [named batch review](AMP_API_GUIDE.md#select-individual-reports) included 166 non-preview reports and six earlier controller reports. All 172 confirmed controller logout. They reproduced 42 successful methods and agreed with a split review using individual file selections. Both strict live gates remain unsatisfied.

### Reproducing the recorded methods

The [combined offline review](AMP_API_GUIDE.md#save-and-replay-a-verified-batch) reproduced 28 controller methods from 166 batch reports. With those files alone the comparison to the release record failed and no manifest was written. Six earlier reports supplied the other 14 methods. Together the 172 reports reproduced all 42 recorded controller successes. The same selection verified 114 journals and 58 archives, including both original worlds. It reproduced 89 methods on each manager.

An earlier selection reproduced only its original 41 controller successes and correctly failed comparison with the current record. Replaying the expanded selection alone returned exit code 0. Requiring the full controller set, the full manager set, or both returned exit code 1 in each case. All four runs preserved the original manifest. Focused tests for the input and selection modules covered every line, function and branch. They checked changed content, missing evidence, duplicate selections, filename restrictions and later unrelated additions.

### Focused verification after the schedule changes

On Node 24.22.2, the focused tests exercised the interval, event, wait, immediate trigger, scheduled score, schedule inventory, analytics and evidence modules. Node reported 100% of lines, functions and branches in those eight files and the separate report input module. The later run also covered both manager access modules on all three measures. The scenarios include changed task details, delayed responses, missing evidence and failed journal writes during cleanup. Another 19 transfer cases checked normal resumption, active append, interrupted calls, lock cleanup and byte mismatches. Synthetic SDK requests covered all 595 method and profile combinations with required and full parameters, bare and wrapped replies and both session formats. All 4,760 simulated requests passed. The dispatcher accepted 1,190 previews and 960 allowed calls. It blocked 230 client-only calls, 900 calls without grants and 624 writes without confirmation. These checks used an in-memory transport and did not contact AMP.

Five [simulated recovery runs](../packages/amp-client/test/lab-score-recovery.ts) used the real archive and file transfer code with an in-memory manager. The tests checked both normal runs and recovery after a lost trigger reply, a wrong score or a journal failure. Each run restored the original save. Only the two complete histories passed the score verifier.

The revised [Python launcher tests](AMP_LAB.md#check-the-launchers-offline) passed all 27 cases on Windows with Python 3.12.10 and coverage.py 7.10.7. All 351 statements and 198 branches ran. The [full platform results](#local-verification-matrix) below describe the earlier revision. They predate the schedule, analytics and report changes.

### Offline API verification

The SDK's [HTTP matrix](../packages/amp-client/test/native-http.test.ts) runs 4,760 loopback calls and the [MCP matrix](../packages/mcp-server/test/native-profiles.test.ts) checks all 595 method and profile combinations under both session formats (admitting 480 and keeping 115 client-only combinations off the wire per format).

### Workspace source coverage

The [all-package source coverage gate](AMP_API_GUIDE.md#measure-amp-source-coverage) enforces **100% per-file V8 coverage** across lines, functions, branches and statements for every measured workspace, operator/lab/Docker and optional bot file.

### Local verification matrix

On 2026-12-21, full verification (`npm run verify` with locked MCP SDK `1.32.2` and `vite ^8.4.4`) passed on Windows x64 (Node 26.15.1) and Linux x64 (Node 22.24.0 and Node 24.24.0), with zero audit advisories in both root and optional bot lockfiles:

| Scope | Files | Lines | Functions | Branches | Statements |
| --- | ---: | ---: | ---: | ---: | ---: |
| Workspace packages (`--all`) | 63 | 11,132 | 1,681 | 12,064 | 13,143 |
| Operator, lab & Docker scripts (`--lab`) | 65 | 7,523 | 1,572 | 7,976 | 9,503 |
| Optional Minecraft bot (`--bots`) | 15 | 780 | 140 | 482 | 890 |
| **Total (100% per file)** | **143** | **19,435** | **3,393** | **20,522** | **23,536** |

Additional exact-revision local checks:
- **Python 3.12 (`coverage==7.10.7`):** `scripts/amp-lab.py` 100% (`351/351` statements, `198/198` branches, `27` tests) and `scripts/amp-docker-runtime.py` 100% (`110/110` statements, `44/44` branches, `8` tests).
- **Windows Pester 6.2.0 (`scripts/check-launcher-coverage.ps1`):** 100% (`10/10` tests, `202/202` commands across `amp-lab-session.ps1` and `amp-session.ps1`).
- **Containers (`linux/amd64` & emulated `linux/arm64`):** `runtime` and `with-bots` builds passed `mcp-smoke.mjs`, `test:imports`, `test:protocol` (26 scenarios) and `test:staging` under `--network none`.
- Exact-revision hosted GitHub Actions CI and live modded staging acceptance remain external release gates.

## Remaining acceptance work

The table below tracks the original controller and game managers. The isolated Docker report separately lists [80 controller methods still open](AMP_DOCKER_LAB.md#what-remains). See the [per-method table](AMP_API_COVERAGE.md) to compare the two controller builds.

The original lab excludes operations on shared resources. The [bundled API specification](../config/AMP_API_Spec.json) also identifies `Core/CreateTestTask` as a task that stays at 50% indefinitely. Its `Void` return provides no task ID for cancellation. No such task was submitted to the shared controller or either manager. The Docker controller confirmed creation, cancellation and both forms of dismissal against a clean task list.

The [controller](AMP_API_COVERAGE.md#execution-by-area) and [manager](AMP_API_COVERAGE.md#manager-execution-by-area) inventories count methods separately. A successful call on a manager cannot fill a gap on the controller. The table counts methods without a confirmed success. It includes one declined controller method and 163 unverified controller methods. Each manager has 71 unverified methods. Some of the gaps require a player or a provider that was unavailable in this lab.

| Area | Controller | Per manager | What would establish success |
| --- | ---: | ---: | --- |
| Instances, inventory and targets | 32 | 0 | Verify manual provisioning on a target with a bindable address. Use an isolated fleet for moves, bulk operations, upgrades, reactivation and deletion. Check the resulting inventory. |
| Datastores and templates | 12 | 0 | Use scratch storage and test templates. Compare files and verify that the previous inventory can be restored. |
| Files and backups | 20 | 5 | Verify legacy append byte for byte. Use scratch files and disposable backup copies for transfers, deletion and remote storage tests. Keep recovery evidence intact. |
| Schedules and tasks | 15 | 4 | Test controller schedules on a dedicated controller. The remaining manager calls require isolated jobs for test creation, cancellation and dismissal. |
| System, settings and diagnostics | 27 | 8 | Use a restorable installation for lifecycle, update and licensing changes. Check settings before and after recovery. Keep diagnostic data private. |
| Store and notifications | 18 | 10 | Use test packages and dedicated mail and webhook receivers. Verify installation, changes, removal and delivery. |
| Identity, roles and users | 40 | 38 | Use an isolated identity service with test accounts and roles. Verify interactive sign-in, assignments and removal of test access. |
| Minecraft and analytics | 0 | 6 | Use a compatible game client and test players for player-specific actions. Keep license rejection tests separate from the accepted test installations. |
| **Total without a verified success** | **164** | **71** | Shared operations were excluded on this controller. |

For the next staging run, preserve the pair and [reconcile](AMP_LAB.md#reconcile-an-interrupted-or-rejected-request) ambiguous requests before provisioning anything. Never replay an unconfirmed creation request. A [modded staging run](27_DEPLOYMENT_GUIDE.md#release-acceptance) still needs a reachable game, a representative save and a compatible client. Check the game protocol, player spawn, installed mods and rollback of the representative deployment. Run operations that affect shared state only on a separate, restorable controller.

Review the resulting [controller reports](AMP_API_GUIDE.md#check-coverage-offline) before changing the recorded execution set. A provider refusal, an unavailable integration or an unsupported operation remains a gap. Keep the controller release, module versions and installation scope explicit.

Private execution reports, request journals and aggregate observations stay in the operator's AMP state directory. No endpoint, account, game names, server IDs, credentials or raw response payloads are included here.
