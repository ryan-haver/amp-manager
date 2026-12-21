# Native AMP API guide

Use the [method matrix](AMP_API_COVERAGE.md) to find a method by module, name, parameter or access level. It covers the [bundled API](../config/AMP_API_Spec.json), [signed-in controller](../packages/amp-client/spec/2.8.0.8-controller.json) and [Minecraft manager](../packages/amp-client/spec/2.8.0.10-minecraft.json). The [live record](AMP_LIVE_VALIDATION.md) lists the operations that ran successfully. Other releases, accounts, game modules and plugins can expose different methods.

## Check coverage offline

From an installed checkout, run the following commands. The checker reads local files. It requires no login.

```sh
npm run build
npm run coverage:amp
npm run coverage:amp -- --spec /private/controller-api.json
npm run --silent coverage:amp -- --spec /private/controller-api.json --json
```

The checker compares each snapshot independently. With `--json`, the bundled counts stay at the top level. `controller28` and `minecraft28` hold the signed-in comparisons. Separate `liveController` and `liveMinecraft` objects list successful, declined and unverified methods. Each object's `byArea` and `byAccess` counts group its outcomes by [functional area](AMP_API_COVERAGE.md#execution-by-area) and MCP access level. Supplying `--spec` checks only that file and never attaches live results from another installation.

Use `npm run coverage:amp -- --require-live-controller` to require successful execution evidence for every method on the recorded controller. Use `--require-live-minecraft` for the paired managers and `--require-live-docker` for the [isolated controller](AMP_DOCKER_LAB.md). Combine the flags to check all three scopes. Each full-live requirement currently exits with status 1. They never submit requests. Each evidence file is tied to its declaration snapshot by a SHA-256 digest of its parsed JSON. Update it only from reviewed, scoped results. Keep denied operations and methods that were never run out of the successful list.

### Measure AMP source coverage

After `npm ci` and `npm run build`, run `npm run test:source-coverage`. The [source gate](../scripts/amp-source-coverage.mjs) uses V8 to measure every TypeScript implementation under the workspace packages' `src` directories. It requires 100% line, function, statement and branch coverage for each file. It independently enumerates files and checks the totals, so a missing file or an empty report fails the run. It removes its own temporary report directory.

| Command | Scope |
| --- | --- |
| `npm run test:source-coverage` | All workspace packages, including shared libraries and adapters |
| `npm run test:amp-coverage` | AMP client and native MCP modules |
| `npm run test:adapter-coverage` | Game adapters and the shared mod version and Workshop helpers |
| `npm run test:lab-coverage` | AMP lab, Docker lab/runtime, live and review commands, maintenance, staging, shared helpers and the contract and tool reference generators (excluding the in-container helper scripts `scripts/lib/amp-docker-peer.py`, `amp-docker-receivers.py` and `amp-docker-install.sh`) |
| `npm run test:bot-coverage` | Optional Minecraft bot commands and their runtime helpers |
| `npm run verify:offline` | Build, full test suite, contracts, package, operator and bot coverage, documentation, stdio, memory checks and bot syntax |

The three coverage runs in `verify:offline` use the same 100% requirement for every file. The [gate tests](../packages/orchestrator/test/source-coverage.test.ts) check that missing, duplicated and inconsistent results fail even when the test runner exits successfully. Tests, test utilities, dependency trees and compiled output are outside these source totals. The [Python and PowerShell launchers](AMP_LAB.md#check-the-launchers-offline) have separate checks.

The full suite runs compiled subprocesses with real timers. V8 only measures code loaded by the test worker. The additional passes exercise [stdio routing](../packages/mcp-server/test/stdio-routing.test.ts), [startup](../packages/mcp-server/test/startup.test.ts) and the same noninteractive CLI fixtures inside that worker. The [CLI harness](../packages/amp-client/test/cli-terminal.ts) shortens polling intervals for this pass. Terminal prompts still run in child processes. The [generator tests](../packages/amp-client/test/cli-generators.test.ts) capture writes in memory and check generated files against the checkout.

Check [live results](AMP_LIVE_VALIDATION.md#what-ran-on-amp) before relying on an operation on a particular release. The recorded default reads are under `liveController.byAccess.read` and `liveMinecraft.byAccess.read` in the JSON report. Both use the access policy for their own module. A complete set of default reads leaves restricted calls, writes and client-only operations to verify separately.

### Check the optional Minecraft clients locally

The bot coverage run uses [scripted client events](../packages/adapters/minecraft/test/bot-command-fixture.ts) and needs only the root dependencies. For protocol checks, install the locked optional dependencies and use the following commands after the workspace build.

```sh
npm ci --prefix mineflayer-bot
npm run test:imports --prefix mineflayer-bot
npm run test:protocol --prefix mineflayer-bot
npm run test:staging --prefix mineflayer-bot
```

The [protocol fixture](../mineflayer-bot/protocol-smoke.cjs) runs the installed clients on loopback with offline authentication. It checks both login clients on Java 1.12.2, 1.20.1 and 26.1. The 1.12.2 fixture also sends a flat chunk and inventory updates, then checks the movement and dig packets. The [staging fixture](../mineflayer-bot/staging-smoke.cjs) checks deployment, failure, cleanup and logout with a local AMP substitute. A live modded save and a matching player client still need [release acceptance](27_DEPLOYMENT_GUIDE.md#release-acceptance).

| Diagnostic | How to interpret the result |
| --- | --- |
| Login | The acceptance and connection checks require a spawn and a server position from the same world. A partial login or a kick fails. |
| Inventory | `MC_COLLECT_COUNT` defaults to one. Use a positive integer and a block that drops the selected item. The test compares the quantity before and after collection, including changes to existing stacks. |
| Navigation | Zero is a valid target coordinate. `MC_MAX_DISTANCE` limits the requested route from the spawn point. Cancelling a tour releases the assigned goal. |
| Mod list | Only system replies after `/mods` count. Match names exactly, ignoring case. Keep the same positions in `MC_EXPECTED_MODS` and `MC_MOD_VERSIONS`. A missing reported version is marked unverified. A mismatched version fails. |
| JEI and Create | The checks use command replies, local recipe data and registry entries. `MC_RECIPE_COUNT` must be a positive integer. Testing the JEI interface or a working Create build requires a compatible game client and world. |

### Exercise all method profiles locally

After `npm run build`, run the SDK and MCP tests against the local HTTP fixture.

```sh
node node_modules/vitest/vitest.mjs run packages/amp-client/test/native-http.test.ts packages/amp-client/test/native-operations.test.ts packages/mcp-server/test/native-profiles.test.ts
```

The default SDK has 229 unique names. The 206 controller declarations and 160 manager declarations give **595 method and profile combinations** including the default set. The [HTTP tests](../packages/amp-client/test/native-http.test.ts) check each combination with required and full parameter sets, bare and wrapped replies, and both session formats. That makes 4,760 requests to a loopback server. The [dispatcher tests](../packages/mcp-server/test/native-profiles.test.ts) separately check 480 allowed combinations and 115 client-only combinations with each session format. They also verify that previews, missing grants and unsigned writes produce no requests. These fixtures never modify an AMP installation or contribute to the live totals.

### Review a complete manager batch

From the original workstation and state directory, use one command to verify a completed pair, both restarts, storage, [transfers](AMP_LAB.md#check-interrupted-uploads-exclusions-and-zip-downloads), games, resources, world recovery and maintenance. Use the same batch and inspection checkpoint that created the evidence. Omit `--checkpoint` if both inspections used the default name. Use the label from the schedule review for `--schedule-checkpoint`. Omit it for the original unnamed schedule check.

The published 89-method set requires [settings and file checks](AMP_LAB.md#verify-settings-and-backup-retention), [schedule changes and folder uploads](AMP_LAB.md#verify-schedule-changes-and-folder-uploads) and [forced exits](AMP_LAB.md#verify-recovery-after-a-forced-exit) on both managers. The settings option includes interval details, cache refresh and store filter restoration. The files option includes the pinned download, capacity review and temporary backup lifecycle. `--verify-immediate` requires a new, stable last-run time on an enabled empty interval and the original schedule after cleanup. `--verify-audit` requires two confirmed empty pages per manager for fixed dates before lab creation. It does not read the current audit log. `--verify-player` requires two confirmed game player lookups with generated UUIDs. `--verify-history` requires two confirmed lookups of generated player names per manager. Use `--history-checkpoint` to select the corresponding `emptyhistory` reports.

```sh
node scripts/amp-coverage.mjs --verify-lab Check01 --checkpoint Stable1 --verify-settings --schedule-checkpoint Read14 --verify-files --verify-exits --verify-intervals --verify-tasks --verify-immediate --verify-events --verify-folders --verify-audit --verify-player --verify-history --history-checkpoint Data14
```

This command needs a local build and the original reports, journals, archives and manifests. It opens no AMP session. It reads only the expected files for the selected stages under `AMP_STATE_DIR` (default `~/.amp-manager`). It includes interrupted startup, configuration, installation and boot reports when the selected stages have continuations. It checks each journal's final report, verifies links between stages and streams both local archives through the same integrity checks used before staging. It does not extract files or contact the game.

With `--json`, inspect `labReview` for report counts and verified archive sizes and `managerReview` for methods confirmed on both slots. A missing, misnamed, damaged or mismatched file fails the review. Success means the recorded manager checks and the archives agree. Individual controller actions have an additional check below. Game protocol and player connections require separate checks. Use the individual selectors below for partial stages or for different inspection labels on A and B. Keep private inputs outside Git.

If you omit a required set, `matchesSelectedStages` can be true while `matchesRecordedSuccesses` is false. A whole-batch review returns status 1 until all recorded successes are reproduced. Check `missingSuccesses` and `newSuccesses`. Each distinct method must pass on both managers. Repeating a check on one cannot fill a gap on the other.

After running both individual restarts, both suspension cycles and both view distance tests, include their evidence with the same command.

```sh
node scripts/amp-coverage.mjs --verify-lab Check01 --checkpoint Stable1 --verify-settings --schedule-checkpoint Read14 --verify-files --verify-exits --verify-intervals --verify-tasks --verify-immediate --verify-events --verify-folders --verify-audit --verify-player --verify-history --history-checkpoint Data14 --verify-controls
```

This option checks each action against the same pair and game records. It verifies the order of the requests, fresh logins, restoration and final shutdown. A second restart preflight needs the earlier journal showing no restart request. A recovered view change needs both the interrupted session and a separate record of the restoration. The `labReview.controls` counts distinguish a confirmed change from a recovery. The original interruption stays unconfirmed. Neither this review nor a successful recovery changes the full live coverage gates.

Once both [live staging drills](AMP_LAB.md#deploy-and-roll-back-against-a-playable-save) have finished, include the deployments as well. The two optional checks can be selected independently.

```sh
node scripts/amp-coverage.mjs --verify-lab Check01 --checkpoint Stable1 --verify-settings --schedule-checkpoint Read14 --verify-files --verify-exits --verify-intervals --verify-tasks --verify-immediate --verify-events --verify-folders --verify-audit --verify-player --verify-history --history-checkpoint Data14 --verify-controls --verify-deployments
```

The deployment review checks both signed-in manager reports against the prior save playback, ordered game starts, console reads, swaps and shutdowns. It checks two private action histories against the recorded digests, verifies the entry snapshots and both deployments' recovery archives, and compares each entry world to the original archive. The JSON field `labReview.deployments` gives the number of histories and additional archives verified. These checks use the local files without reopening AMP or repairing history.

To check the [running-game drill](AMP_LAB.md#verify-an-already-running-game), add `--verify-running`. It can be used independently or with the other checks.

```sh
node scripts/amp-coverage.mjs --verify-lab Check01 --checkpoint Stable1 --verify-settings --schedule-checkpoint Read14 --verify-files --verify-exits --verify-intervals --verify-tasks --verify-immediate --verify-events --verify-folders --verify-audit --verify-player --verify-history --history-checkpoint Data14 --verify-controls --verify-deployments --verify-running
```

For each running entry the checker requires a `Ready` entry in the action history, an additional game start before the runner, a verified working save before resumption, five score checks, six graceful stops and intact originals. It recalculates the working save digest from the verified entry archive. The two histories and 14 archives in `labReview.runningDeployments` are distinct from the stopped-game evidence.

To check the [incremental sync drill](AMP_LAB.md#verify-incremental-sync-through-mcp), add `--verify-sync` after both slots have completed it. The checker requires both journals to match their saved reports, the source pair, the ordered calls and the confirmed writes. It also checks the readbacks before deletion, the empty second plan, the move, the downloaded contents and the original markers. A successful review adds `managerReview.syncVerified` to the JSON output. Omitting the flag leaves existing batches reviewable.

```sh
node scripts/amp-coverage.mjs --verify-lab Check01 --checkpoint Stable1 --verify-settings --schedule-checkpoint Read14 --verify-files --verify-exits --verify-intervals --verify-tasks --verify-immediate --verify-events --verify-folders --verify-audit --verify-player --verify-history --history-checkpoint Data14 --verify-sync
```

For [numbered deployment runs](AMP_LAB.md#run-a-new-deployment-after-a-successful-drill), include the highest completed number with `--verify-deployments`, `--verify-running` or both. This command checks both slots from the original run through run 2 for both exercises.

```sh
node scripts/amp-coverage.mjs --verify-lab Check01 --checkpoint Stable1 --verify-settings --schedule-checkpoint Read14 --verify-files --verify-exits --verify-intervals --verify-tasks --verify-immediate --verify-events --verify-folders --verify-audit --verify-player --verify-history --history-checkpoint Data14 --verify-integrity --verify-controls --verify-labels --verify-access --verify-sync --verify-deployments --verify-running --deployment-run 2
```

The final example also verifies the signed-in controller's [access to each manager](AMP_LAB.md#verify-access-to-a-stopped-manager) (`--verify-access`), two reversible labels (`--verify-labels`) and [both retained saves](AMP_LAB.md#verify-retained-worlds) (`--verify-integrity`). The latter compares the recorded per-file and directory digest to the verified archive, checks the expected number and order of reads, and confirms the original backup and two idle port observations. These options need their own completed reports. Omit any checks that were never run when reviewing a smaller batch.

Use `--verify-sleep` only for a pair with verified transitions into the sleeping state and restored settings. The recorded lab did not reach that state. An acknowledgement alone provides no sleep coverage.

Use `--verify-score` to check the optional [scheduled score exercise](AMP_LAB.md#verify-a-scheduled-score-on-a-restored-copy) on both slots. It requires matching playback histories and journals, a single confirmed immediate trigger on each restored game, no direct console command, a verified score and restoration of the schedules and saves. The command fails when either receipt is missing. A capability check or an acknowledged Wait does not qualify.

The review requires consecutive runs, an exact link to each previous report, matching journals and a separate verified history with seven archives for every drill. The example returns `labReview.deploymentRuns` of 2, four histories and 28 archives for each entry state. The original world archives count separately. Repeating the same calls leaves the distinct method counts unchanged. Omitting the number selects only the original deployment runs.

### Save and replay a verified batch

A named review combines the [complete manager checks](#review-a-complete-manager-batch) with the controller results. It reads only local evidence. Use the original state directory and a trusted set of reports from one installation.

To save a selection, specify the batch and any checkpoints used during collection. Set `--deployment-run` to the last consecutive run number if there was more than one. Add an explicit `--review-report` for each earlier controller report. In this mode each extra file must be a direct child of the same `lab-reports` directory. The example assumes a second deployment run and one earlier controller report.

```sh
node scripts/amp-coverage.mjs --save-review Review1 --verify-lab Check01 --checkpoint Stable1 --schedule-checkpoint Read14 --history-checkpoint Data14 --deployment-run 2 --review-report /private/amp/lab-reports/earlier.json
```

The preset requires both stopped-manager access checks. It selects both manager slots, all the checks in the final complete-batch example, and all non-preview reports for that controller batch. It excludes optional sleep and scheduled score trials. It writes a new private manifest only when both recorded method sets match and the catalog, journal, archive and deployment checks pass. An incomplete review returns exit code 1 and creates no manifest. Choose a fresh label of 4 to 10 letters or digits. Existing labels cannot be overwritten.

Replay a saved selection without signing in or entering file paths.

```sh
node scripts/amp-coverage.mjs --verify-recorded Review1
node scripts/amp-coverage.mjs --verify-recorded Review1 --json --require-live-controller --require-live-minecraft
```

The first command verifies the saved evidence. The second also requires a confirmed live result for every declared method on the controller and both managers. The JSON `recordedReview` separates the batch count and its successful methods from the distinct methods added by earlier reports. A matching selection can still fail either full-live requirement.

Keep `AMP_STATE_DIR/lab-reviews/review-REVIEW1.json` private alongside the evidence. It contains the selection, report filenames and a SHA-256 digest covering the chosen reports and journals. Replay ignores later additions, checks the original files again and fails if a selected input is missing or changed. Older selections that predate the controller permission check keep their original inputs. They can return `incomplete` after the published method set grows. The digest detects drift within trusted local evidence. It cannot prove who created the files or establish the current state of a server.

### Select individual reports

To reproduce the published set of successful methods from your own private checks, select up to 128 local reports, each up to 2 MiB. Only use reports you trust from the same installation.

```sh
node scripts/amp-coverage.mjs --review-report /private/controller.json --review-report /private/Check01.execute.json --json
```

For a large lab on the original workstation, `--review-batch` reads the selected batch's execution and reconciliation reports under `AMP_STATE_DIR/lab-reports`. It omits preview filenames. Use `--review-report` to include earlier standalone reports from the same controller. This is a read-only review and opens no AMP session.

```sh
node scripts/amp-coverage.mjs --review-batch Check01 --review-report /private/controller.json --json
```

Select one batch label of 4 to 10 letters or digits and up to 128 explicit files, with a combined limit of 512 reports and 64 MiB. Reports must be distinct regular files, each at most 2 MiB. An empty batch, a malformed report, a link or a missing logout fails the review. A batch selection covers the reports present on disk. Use the [complete manager review](#review-a-complete-manager-batch) to check the expected journals and recovery archives separately.

`reportReview` counts distinct successful controller methods from individual checks. It requires a signed-in session, confirmed logout and an exact match to the pinned controller catalog. It ignores child-manager calls and summary counters. A creation, start or stop needs both an acknowledgment and inventory confirmation. For an individual manager restart, include the successful `cycle` report. The review also requires observed offline and online states, two ordered manager logins and logouts, and verification of the game and files. For a display label, select both `adslabel` reports and verify the temporary name and the restored value. For individual configuration and suspension changes, select the completed `adsview` and `adspause` reports. Each needs two separate sessions, a read after the change and evidence of restoration. An interrupted setting change and its recovery remain distinct from a successful run. A method can appear under `failed` or `unconfirmed` in one run and succeed in another. No raw error, credentials or file names appear in the result.

The command exits nonzero if a report is invalid or if the success set differs from the published one. Inspect `newSuccesses` and `missingSuccesses` before updating the record. Reports cannot establish their own provenance. Reviewing them never changes the published list, rewrites a report or bypasses `--require-live-controller`.

To validate a [two-manager recovery report](AMP_LAB.md#verify-a-saved-pair-report), use `--verify-pair` separately. It checks that both managers completed the same run. A manager's file operations never count toward controller execution. To reproduce the manager results across the pair and both [restart checks](AMP_LAB.md#verify-files-after-a-manager-restart), include one report per slot.

```sh
node scripts/amp-coverage.mjs --json --verify-pair /private/CHECK01.execute.json --verify-recheck /private/CHECK01.recheck-A.json --verify-recheck /private/CHECK01.recheck-B.json
```

For a resumed batch, use the successful continuation as `--verify-pair` and the original execution report as `--resume-from`. The checker verifies each restart against the digest of the successful pair and the matching slot. `managerReview.successful` is the intersection of successful methods on both managers. The restart-only check reports `storageVerified: false` and compares the selected stages separately from the full record.

For the complete [storage drill](AMP_LAB.md#verify-archives-and-local-backup-restoration), add all 20 execution reports. For example, this PowerShell review uses an uninterrupted pair with the default inspection label.

```powershell
$reports = Join-Path $HOME '.amp-manager/lab-reports'
$pair = Join-Path $reports 'CHECK01.execute.json'
$options = @('--json', '--verify-pair', $pair)
foreach ($slot in 'A', 'B') {
    $options += '--verify-recheck', (Join-Path $reports "CHECK01.recheck-$slot.json")
    foreach ($step in 'archive', 'backup', 'inventory', 'chunks', 'inspect', 'restore', 'sticky', 'resumepart', 'exclusion', 'zipfolder') {
        $options += '--verify-storage', (Join-Path $reports "CHECK01.$step-$slot.json")
    }
}
node scripts/amp-coverage.mjs @options
```

For named checkpoints, include the uppercase label after the slot in the inspection and restore filenames only. For earlier runs, you can omit `sticky` on both slots or omit the three transfer steps together on both slots. `backupPinsVerified` checks that both backups returned to their original unpinned state. `transfersVerified` checks that both slots resumed an upload, reversed the exclusion and verified the ZIP contents. The complete `--verify-lab` review requires both groups.

The checker matches the ordered operations, source report digests, local backup evidence, restored file and original byte checks for each slot. `laterConfirmed` identifies an acknowledged backup whose initial size check failed and whose linked inventory and successful restore supplied the missing proof. Missing or additional successes for the selected stages cause a nonzero exit. `matchesRecordedSuccesses` compares against the entire published set. No review command contacts AMP or changes the evidence.

To review the [game runs](AMP_LAB.md#verify-a-live-minecraft-world), append the following options to the pair and restart selection. Keep the storage options for a combined review. The example assumes no interruptions.

```powershell
foreach ($slot in 'A', 'B') {
    foreach ($step in 'gameplan', 'gameconfig', 'configure', 'install', 'boot', 'reload') {
        $options += '--verify-game', (Join-Path $reports "CHECK01.$step-$slot.json")
    }
}
node scripts/amp-coverage.mjs @options
```

For a verified continuation, include both the original file and the successful `-2.json` file for that step. The review checks the ordered actions and cross-report digests. It requires a confirmed application start, verified in-game value across a manager reload and game restart, a saved world and shutdown on both slots. Earlier confirmed EULA calls appear under `earlierAgreements`. The initial timed-out start cannot supply a successful start. Inspect `gameVerified`, `storageVerified`, `matchesSelectedStages` and `matchesRecordedSuccesses` together.

To include [resource checks](AMP_LAB.md#verify-the-store-and-the-game-endpoint), add all four reports to the pair and restart selection. The verifier requires a complete ordered store query, verified entry identity and the original files on each manager. Check `resourcesVerified` alongside the other stage flags. Game network reachability is separate from AMP method execution.

```powershell
foreach ($slot in 'A', 'B') {
    foreach ($step in 'resources', 'store') {
        $options += '--verify-resources', (Join-Path $reports "CHECK01.$step-$slot.json")
    }
}
node scripts/amp-coverage.mjs @options
```

Append the following reports to verify the [save round trip](AMP_LAB.md#restore-a-save-and-boot-the-recovered-copy) after the game steps. The checker matches both four-step chains to the earlier game runs and checks transfer counts, confirmed directory transitions, the saved score and original-world verification. A complete review sets `recoveryVerified`. Review the archives separately before any further restore.

```powershell
foreach ($slot in 'A', 'B') {
    foreach ($step in 'worldplan', 'snapshot', 'stageworld', 'playback') {
        $options += '--verify-world', (Join-Path $reports "CHECK01.$step-$slot.json")
    }
}
node scripts/amp-coverage.mjs @options
```

To include [maintenance](AMP_LAB.md#check-maintenance-and-individual-restarts), append all six files to the game review options. Check `maintenanceVerified`. Use the separate controller review above for `cycle` because the restart request goes to the controller.

```powershell
foreach ($slot in 'A', 'B') {
    foreach ($step in 'diagnostics', 'versions', 'pause') {
        $options += '--verify-maintenance', (Join-Path $reports "CHECK01.$step-$slot.json")
    }
}
node scripts/amp-coverage.mjs @options
```

The optional file can be a saved native specification or a single `result` or `Result` envelope. Each module maps method names to `Parameters` and `ReturnTypeName`. The checker compares case-sensitive names, required fields, types, enum mappings, return types and the `IsComplexType` flag when present. It also checks for a callable SDK method, MCP catalog registration and an explicit access policy.

A nonzero exit status indicates a missing operation, a signature mismatch, invalid input or an internal consistency error. The JSON report lists unmatched methods under `missing` and `changed`. Check `differences` for the affected fields. Changes in parameter order or help text do not affect a match. `additional` lists local bindings absent from the supplied export. Those extras cannot increase its coverage. The bundled controller export omits `LocalFileBackupPlugin`. Its `additional` list includes all 11 backup method names in the SDK. The tested Minecraft manager exposed ten of them. Only the legacy `DeleteBackup` helper is absent from its backup catalog. Keep private exports outside Git.

## Check a live controller

Use a controller you are authorized to test. The following opt-in command reads public module information and the anonymous API catalog. It sends no credentials. Set `AMP_API_URL` to the controller's HTTPS base URL using your launcher or shell. A loopback HTTP address is also allowed for fixtures.

```sh
npm run test:amp-live -- --public
```

For authenticated checks, supply `AMP_USERNAME` through the launcher and enter the password at the hidden terminal prompt. An approved launcher that already supplies `AMP_PASSWORD` can omit `--prompt`. Keep credentials out of command arguments, chat, issue trackers and Git. The check uses a temporary login, refuses redirects, makes no account changes and tries to log out in a `finally` block. A failed login ends the run. Review the account setup before trying again.

Add `--two-factor` when the account requires an authenticator. Enter the current numeric code at the second hidden prompt. Each prompt times out after two minutes. Press Ctrl+C to cancel. The checker accepts six or eight digits, preserves leading zeroes and ignores grouping spaces. It takes no code from the command line or environment. Keep the reusable setup key in your authenticator.

```sh
node scripts/amp-live.mjs --authenticated --prompt
node scripts/amp-live.mjs --authenticated --prompt --two-factor --sample-running --signatures
node scripts/amp-live.mjs --authenticated --prompt --instance "Approved test server" --require-full-catalog
```

### Use an approved service login

For interactive checks, set `AMP_API_URL` and run the command below. Enter the complete `username:token` value at the hidden terminal prompt. This mode expects a hyphenated UUID for the token. The CLI separates the account name and token for a single login. It keeps them out of the shell command, environment and report. If you set `AMP_USERNAME`, the name must match exactly. Leave `AMP_PASSWORD` and `AMP_SERVICE_LOGIN_TOKEN` unset.

```sh
node scripts/amp-live.mjs --authenticated --prompt-service-login --signatures
```

For unattended checks, an approved secret launcher can supply the token alone through `AMP_SERVICE_LOGIN_TOKEN` alongside `AMP_USERNAME` and `AMP_API_URL`. Leave `AMP_PASSWORD` unset. The [CubeCoders Node client](https://github.com/CubeCoders/ampapi-node) describes this login using the token parameter with an empty password. Keep the token private and use an account scoped to the intended operations.

```sh
node scripts/amp-live.mjs --authenticated --service-login --signatures
```

For the MCP server, Compose and remote recovery storage, set `AMP_USERNAME` and `AMP_SERVICE_LOGIN_TOKEN` in the launcher and omit `AMP_PASSWORD`. A service token must be a hyphenated UUID. In an SDK application, pass `serviceLoginToken` and `username` to `AmpClient`. Service logins require verified HTTPS or a loopback fixture. The first authenticated request signs in. Concurrent first requests share one sign-in. On session expiry the client fails the affected request and can sign in again on the next independent call. Check the outcome of an interrupted write before sending a new one.

The standalone MCP server signs out of its own AMP session on a normal stdio exit after pending requests finish. The discovery CLI also signs out after a successful or failed lookup. A preview alone opens no session. If logout fails, the CLI warns on standard error and preserves the command result. A forced process termination can interrupt cleanup. Embedded callers keep responsibility for the lifetime of their clients.

Use the [read-only lab check](AMP_LAB.md#verify-a-manager-through-mcp) to check the catalog, preview and live lookup through the MCP dispatcher on either disposable manager.

A failed `Core/Login` check records the HTTP status when one is available. The Python launcher's controller summary calls this `loginHttpStatus`. A provider refusal can arrive in an HTTP 200 response. The following labels describe what the provider reported. They omit the original text and never trigger an automatic retry.

| Failure | How to interpret it |
| --- | --- |
| `login-token-address-mismatch` | AMP explicitly reports that the token is bound to a different IP. Stop using that token. Have the operator issue a service login for the approved connection, keeping address restrictions in place. |
| `login-token-locked` | AMP reports a token binding without confirming an IP mismatch. Check the matching authentication event for the specific reason. |
| `login-lock-ambiguous` | The refusal mentions a possible lock or lists alternative explanations. It does not establish that the account is locked. |
| `login-lock-unspecified` | The refusal mentions a lock without clearly identifying what is locked. |
| `login-locked`, `login-account-temporarily-locked`, `login-account-attempt-limit` | The refusal names the account or user. The last two labels distinguish a temporary lock and a stated attempt limit. |
| `login-service-locked`, `login-address-locked` | The message names a service login or network address as the subject of the lock. |
| `login-rate-limited`, `login-blocked`, `login-limited` | Respectively, HTTP 429 or a stated rate limit, an explicit block, or an unspecified “too many” refusal. |

Reports from earlier pre-publication revisions used `login-locked` for any standalone mention of “locked” or “lockout”. Leave those reports unchanged. A historical label alone cannot establish an account lock.

Choose one service login mode. Both work with `amp-lab.mjs`, `doctor.mjs --live` and `acceptance.mjs --execute`. Combining either with `--prompt` or `--two-factor` fails before login. These commands never create service credentials or change authentication settings. The CLI does not accept a token as a command argument. An authenticator setup key must stay in the authenticator.

The [Python lab launcher](AMP_LAB.md#reuse-a-service-login) can reuse a service login from a process environment or Windows Credential Manager for controller and disposable manager checks.

### Choose the scope

The default authenticated check reads the controller's module information, catalog, instance list and available status summary. Add `--default-reads` to test all 12 default MCP reads on that controller. It uses one visible instance ID for `ADSModule/GetInstance`. A missing instance or unavailable method makes this check incomplete. The command uses a fixed list and never executes arbitrary operations from a remote catalog.

Add `--deployment-reads` to check advertised deployment, datastore, schedule, task, update, store, settings and permission definitions. This reads no user assignments. Datastore detail reads require one active store. The report counts skipped reads separately. Add `--save-report` to save a new summary under `AMP_STATE_DIR/lab-reports/live-<uuid>.json`. The default state directory is `~/.amp-manager`. The report excludes the returned data and login values.

Choose at most one instance mode.

- `--sample-running` reads module information, API declarations and status for up to two running AMP managers of different modules. A stopped game can still have a running manager. The check fails if the inventory has no eligible manager.
- `--all-running` repeats those three reads once per distinct running manager, excluding ADS itself. Both modes leave stopped managers alone.
- `--instance` selects one exact instance ID, name or friendly name. Ambiguous selections fail. This mode also checks advertised tasks, schedules, setting definitions, directory listings and backups.
- Add `--managed-login` to `--instance` for a separate manager session through ADS. The selected manager must be running, have a unique GUID and be distinct from ADS. The checker asks ADS for authorization with `ManageInstance` and signs into the manager at the same controller origin. Only the manager login receives the one-time authorization. The controller's password, service token and bearer session stay out of that request. This option requires an explicit single target.
- `--direct-instance` performs the same instance reads against a separately configured instance base URL. Set `AMP_API_URL` and the approved login for that endpoint in a separate launcher. The command does not use an ADS inventory or forward a controller login. It refuses ADS and the controller-only `--default-reads`, `--deployment-reads` and `--require-full-catalog` options.

For a profile behind ADS, `doctor.mjs --live` and `acceptance.mjs --execute` also accept `--managed-login` with a temporary controller login. Set the profile's AMP instance ID to the manager GUID. The client checks that exactly one such manager is running, signs into that manager and binds every subsequent request to its GUID. A failed sign-out after recovery is reported separately so the operator does not repeat a completed restoration.

Example commands for two separate launcher configurations follow. Run the first against ADS and the second only against an authorized instance endpoint.

```sh
node scripts/amp-live.mjs --authenticated --service-login --default-reads --all-running --require-full-catalog
node scripts/amp-live.mjs --authenticated --service-login --direct-instance --signatures
```

The checker never starts or stops a game, sends a command, edits files, creates a backup or performs a restore. The [staging acceptance drill](27_DEPLOYMENT_GUIDE.md#release-acceptance) is separate and requires a disposable target.

Read the following fields together.

| Field | Meaning |
| --- | --- |
| `authentication`, `managerAuthentication` | Login scope, sign-in result and logout confirmation for the primary client and each separate manager session. A 401 clears the affected client locally. An unconfirmed logout warrants checking the session in AMP. |
| `catalogs` | Each scope reports the signatures visible to that caller. `overrides` names supported alternate contracts. `controller.controller28` counts exact matches for controller 2.8.0.8. Each verified Minecraft scope has a separate `minecraft28` comparison. |
| `coverage` | `visibleDistinct` counts unique names across the catalogs. `matchedEverywhere` counts names compatible in every scope where visible. `--require-full-catalog` requires every bundled method to match across the selected catalogs. It also requires 206 exact matches at a 2.8.0.8 controller and 160 at each selected Minecraft 2.8.0.10 manager. |
| `execution` | `controllerSucceeded` and `controllerDefaultReadsSucceeded` count successful controller methods only. `bundledSucceeded` and `defaultReadsSucceeded` count distinct successes across the chosen scopes. Skips and failed calls are separate. A signature comparison never counts as execution. |

`success` applies to the selected checks. The result excludes login data, network addresses, instance identifiers and application payloads. `--signatures` adds structural details for missing or changed methods. Keep the output private if the installation contains custom plugin names or fields. Installed modules, account privileges and server state affect what can be checked.

For a separate provisioning and file restoration check, follow the [two-manager lab procedure](AMP_LAB.md). It requires authorization to create two new Minecraft instances.

## Select the session format

The client sends the active AMP session in the HTTP `Authorization` header by default. CubeCoders [deprecated the JSON session field in AMP 2.6.2](https://discourse.cubecoders.com/t/amp-phobos-2-6-2-release-notes/28134). Anonymous metadata requests and sign-in requests omit the active session. The built-in HTTP client refuses redirects.

If an older controller requires the JSON `SESSIONID` field, set `AMP_SESSION_TRANSPORT=legacy-body` in its launcher, including Compose. For a specific SDK client, configure `sessionTransport: "legacy-body"` or `sessionTransport: "bearer"` in its constructor. The constructor option takes precedence. Invalid values stop client creation. No operation is repeated to try another session format.

## Choose a signature

The default contract is `bundled`. The signed-in 2.8.0.8 controller exposed 27 additional methods, including all 17 StorePlugin methods, and [12 revised signatures](AMP_API_COVERAGE.md#alternate-signatures-observed-2026-12-12). The date identifies the observation. Three differences were visible before login. The webhook accepts optional `payload` and `data` strings, the OpenID Connect login URL omits `state` and its callback requires it. Authenticated differences include ADS networking, suspension, updates and upgrades, account creation, archive overwrite and three Core methods that now return `ActionResult`.

The Minecraft 2.8.0.10 profile uses [ten revised signatures](AMP_API_COVERAGE.md#alternate-signatures-observed-2026-12-13), including the local backup operations. Use `client.apiFor("2026-12-13")` when the manager comparison selects this profile. A directory listing at the manager's file root uses `{ Dir: "" }`. A slash failed on the tested release.

For `ADSModule/CreateInstance`, AMP 2.8.0.8 [rejected both empty strings and JSON null](AMP_LIVE_VALIDATION.md#provisioning-diagnosis). The client sends two non-empty strings. Choose the administrator behavior before creating an instance.

- For a disposable, ADS-managed instance, pass both `AdminUsername` and `AdminPassword` as null to this SDK or its MCP wrapper. This is an explicit request for fresh credentials. Only the final dispatch generates the strings. They are discarded after use. The `client.createInstance` convenience method also generates them when both options are omitted.
- If local access must be retained, supply both non-empty strings from a trusted application to the SDK. Keep them out of MCP and command arguments. The client rejects a mixed or blank pair. For a controller-managed application specification use `CreateInstanceFromSpec`, which takes neither field.

Use the profile named in the comparison report's `overrides` for the affected operation. For MCP, supply the same `contract` to `amp_api_catalog` and `amp_api_call`. For a typed application, use `client.apiFor("2026-12-12")`. The corresponding dynamic methods accept the contract as the fourth argument to `prepareAmpOperation` or `client.executeOperation`. Choosing a contract leaves routing, confirmation, access rules and the default client unchanged.

## Look up a method through MCP

Call `amp_api_catalog` with an empty object to list the operations. Filter by `module`, `area` or `access`, or request details for an exact operation.

```json
{
  "operation": "Core/AddIntervalTrigger"
}
```

The result includes names and types, required and optional fields, enum values where defined, the return type, routing, the server's access policy and whether the operation requires a stopped application. `parameterSchema` is a machine-readable JSON Schema for the `parameters` object. Runtime validation additionally checks calendar dates, IP addresses, URLs, file paths and request size. The catalog never queries AMP. An enabled policy does not establish that the controller allows the action or has the relevant plugin.

## Preview a change

The following `amp_api_call` request validates a schedule without logging in, taking a lease, changing files or writing history. Omission of `dryRun` also means preview.

```json
{
  "operation": "Core/AddIntervalTrigger",
  "instanceId": "example-staging",
  "parameters": {
    "months": [],
    "days": [],
    "hours": [2],
    "minutes": [30],
    "daysOfMonth": [],
    "description": "Staging maintenance"
  },
  "dryRun": true
}
```

Use the controller's actual instance ID when executing a supported instance method. Omit `instanceId` to address the configured controller directly. ADS methods run at the controller. An instance identifier inside `parameters` belongs to the native method and remains separate from the top-level routing field.

For a non-mutating request such as `Core/GetStatus`, supply `"dryRun": false` to contact the configured AMP server. For a write, also supply `confirm` equal to the exact operation, such as `"confirm": "Core/AddIntervalTrigger"`. Confirm only after reviewing the target and all parameters. A write can overwrite or delete data, trigger an external action or stop a service. The controller's own rules still apply.

## Limit access

The six dedicated fleet tools and the existing managed workflows keep their previous interfaces. Native calls have separate controls.

| Access | Behavior of `amp_api_call` |
| --- | --- |
| `read` | Execution is available by default on a configured server. |
| `restricted` | The launcher must name the read in `AMP_NATIVE_OPERATIONS`. |
| `write` | Requires an exact launcher grant, `dryRun: false` and a matching `confirm` value. |
| `client` | Catalog and local validation only. Use the trusted SDK for these operations. |

For example, a launcher can enable two extra reads without authorizing writes.

```text
AMP_NATIVE_OPERATIONS=Core/GetTasks,ADSModule/GetDatastores
```

Use comma-separated, case-sensitive operation names. A wildcard, unknown operation or client-only grant prevents startup. Code embedding the server can supply `nativeOperations` as an explicit list instead. An empty list overrides the launcher. Restart the process after changing grants.

The access column lists the ordinary case. `Core/GetSettingValues` with `WithRefresh: true` can refresh server data. It requires write confirmation in addition to the read grant and appears in history. A preview reports the effective access and any required confirmation for the parameters supplied.

Never send credentials through an agent prompt. Use placeholder values for offline contract checks. Identity workflows, pairing material, native session handling, raw routing and file-content reads belong to the trusted client. Secret-bearing settings also require the trusted client. The MCP layer masks recognizable secrets in responses and excludes submitted arguments and provider error bodies from native audit records. Treat controller data as private even after masking.

Review grants for console, notifications, diagnostics and user administration carefully. These methods can act on external systems or expose personal information. The manager cannot identify every secret embedded in free text or a plugin's custom fields.

## Operational boundaries

- Native writes take the parent instance lease under `AMP_STATE_DIR`. This also blocks writes targeting multiple instances while a managed deployment or recovery holds an instance lease. Managers need shared state for this coordination.
- File replacement, native backup restoration and store operations that install, remove, disable, clear or update content require a stopped application. The manager checks the state before dispatch. A preview cannot predict its future value.
- Creating an OpenID Connect identity or supplying an identity subject through `Core/CreateUser` requires the trusted client. An ordinary account creation grant does not authorize linking.
- The [bundled specification](../config/AMP_API_Spec.json) describes `Core/CreateTestTask` as a test that stays at 50% indefinitely. It has a `Void` return type. The catalog and preview warn that the caller receives no task ID for cleanup. Use an isolated target where recovery is already verified.
- A native write gets a durable request record. Its success means AMP accepted the request. A returned task ID can refer to unfinished background work. Check `Core/GetTasks` and the relevant instance state before retrying an interrupted request.
- Native writes are direct AMP operations. They do not create automatic rollback snapshots. Use `deploy_pipeline` for managed replacement and recovery, and [review the recovery guide](27_DEPLOYMENT_GUIDE.md) before changing a live installation.
- `LocalFileBackupPlugin` operates on AMP's backup service. Select the [matching signatures](AMP_API_COVERAGE.md#localfilebackupplugin) for the installed manager. The tested manager distinguishes `DeleteLocalBackup` from `DeleteFromS3`. The live check removed only a newly created local test backup and verified that the earlier backup remained. S3 deletion is unverified. `backup_save` and `restore_save` use the project's own archives.

For multipart uploads, use `FileManagerPlugin/WriteFileChunk` with the byte offset of each chunk. Set `FinalChunk` only on the last chunk. Verify the resulting bytes with the trusted client. On the tested release, `ReleaseFileUploadLock` left a readable temporary file. Only the final chunk published the intended name. The [transfer tests](AMP_LIVE_VALIDATION.md#upload-recovery-exclusions-and-zip-downloads) confirmed the resume offset and final contents on both managers.

The [live storage checks](AMP_LIVE_VALIDATION.md#archives-and-local-backups) found that `AppendFileChunk` returned successfully on a 2.8.0.10 manager while leaving the file unchanged. The [active upload check](AMP_LIVE_VALIDATION.md#schedule-and-upload-checks) also found the original partial file unchanged after an acknowledged append and lock release. The MCP catalog and preview flag this issue. The receipt reports `effectVerified: false` and never retries or substitutes another operation.

An initial trial of `UploadFolder` with `Path` and `Data` fields was rejected because the API declaration names `List<FolderUploadFile>` without defining its properties. Later live checks on both Minecraft managers passed using `RelativePath` and `Base64Data` (verified by two read-backs; see [schedule and upload checks](AMP_LIVE_VALIDATION.md#schedule-and-upload-checks)). To deploy a directory with verified recovery snapshots, use the [staging workflow](27_DEPLOYMENT_GUIDE.md#release-acceptance). It transfers files individually, verifies hashes and checks recovery.

### Verify AMP file transfers

Use `sync_files` with `useAmpFileManager: true` and an explicit `instanceId` for an incremental transfer. Start with `dryRun: true` to inspect the plan. Set `deleteOrphans: false` to preserve files that exist only on the target.

The AMP preview and apply both check for sibling names that differ only in letter case or Unicode normalization. A manager can treat these names as the same path. If its inventory does not already show the distinct spellings, give the entries distinct names before retrying.

For an applied sync, the manager reads a fresh directory listing and compares the size and SHA-256 of each file it wrote. If the batch cannot be verified, it reports a failure and leaves old paths in place. A failed batch may have written some data. Inspect the target and preview again before retrying.

Before deleting an orphan, the runner compares its size and SHA-256 with the version seen when planning the transfer. This check covers mounted directories and AMP. For AMP it also verifies the exact file name and type, then checks that the removed file disappeared. Earlier changes can remain after a failed deletion. The final read and deletion are separate requests. Pause other writers during sync.

Use `deploy_pipeline` for a recoverable replacement. It snapshots the stopped server, verifies staging and retains the originals as sibling directories. It checks that each directory move removed the source name and created the destination. It then verifies the installed file hashes and directory names, including empty directories, before restarting the game. These checks require permission to list the parent directory and read back the contents. Allow time for these reads when planning downtime.

A rollback checks retained originals before stopping a running instance. If recovery fails after replacement began, keep the lock, journal, archives and remote siblings for inspection. Review [the recovery procedure](27_DEPLOYMENT_GUIDE.md) before resuming. When rolling back a completed deployment, the runner restores only the mods by default. Restoring a save requires an explicit selection and discards later game progress.

### Test large transfers offline

After building, run both memory checks with the installed dependencies. No AMP login or live server is needed.

```sh
npm run test:backup-memory
npm run test:amp-transfer-memory
```

The [save check](../scripts/backup-memory-smoke.mjs) backs up and restores a 128 MiB file. The [transfer check](../scripts/amp-transfer-memory-smoke.mjs) uses a local HTTP server and a synthetic file of 128 MiB plus 37 bytes. It previews and applies `sync_files` through MCP, verifies the upload before removing a marker, checks an empty second plan and compares the downloaded hash. Both checks require an effective V8 heap limit of 64 MiB or less. The limit covers the JavaScript heap. Native buffers and temporary files use additional resources. Allow 1 GiB of free space in the temporary directory for the fixtures and recovery space checks.

## Use the typed client

Each operation has an exact method at `client.api.Module.Method`. The second argument selects a proxied instance for methods that allow it. The following example only prepares a request locally.

```ts
import { ampOperationInfo, prepareAmpOperation, type AmpParameters } from "@amp-manager/amp-client";

const query: AmpParameters<"Core/GetAuditLogEntries"> = { Before: null, Count: 20 };
const contract = ampOperationInfo("Core/GetAuditLogEntries");
const preview = prepareAmpOperation(contract.operation, query);
```

For an authorized connection, an application can call a named method on its existing `AmpClient`.

```ts
import type { AmpClient, AmpResult } from "@amp-manager/amp-client";

async function listTasks(client: AmpClient, instanceId: string): Promise<AmpResult<"Core/GetTasks">> {
  return client.api.Core.GetTasks({}, instanceId);
}
```

For `Core/GetUserInfo` and `AnalyticsPlugin/GetUserDetails`, the 2.8.0.10 manager returned a bare JSON `null` for an unknown player. The typed `Core/GetUserInfo` result now includes `null`. The SDK returns `null` in this case. An empty response, a wrapped null or a failed operation raises an error. The tests did not validate a connected player's details or a populated history.

A dynamic caller can use `client.executeOperation(name, parameters, instanceId)` to invoke a known contract. These SDK methods return native data including any private fields. They run in the caller's trust boundary, outside the MCP grant, lease, redaction and history layers. Keep native client results out of public logs.

Native methods do not replay commands after a failed request. If AMP reports expiry, the next authenticated method can log in using the client's configured credentials. A session-only client needs a new login. Inspect the affected target before retrying a write.

Required nullable fields must be supplied and can be `null`. Optional fields can be omitted. Use numeric enum values from the catalog, ISO timestamps for date inputs, safe JavaScript integers for `Int64`, HTTP(S) addresses for URI fields and ordinary JSON objects for named complex classes. The snapshot does not specify the inner fields of classes such as `InstanceDatastore`, `DeploymentTemplate` and `LocalAMPInstance`. Their inner semantics require confirmation against the selected AMP installation.

## Maintain the contract

After reviewing a new public specification, run `npm run generate:amp`, review the access policy, rebuild and run `npm run docs:amp` and `npm run docs:tools`. Update independent fixtures and run `npm run verify:offline`. See the [release evidence](RELEASE_EVIDENCE.md) for the tested environment and the outstanding live checks.
