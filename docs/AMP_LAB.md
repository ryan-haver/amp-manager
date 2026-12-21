# Test two new AMP managers

Use this procedure on an authorized ADS target with room and license capacity for **two additional Minecraft instances**. The test creates two new AMP managers, checks their API catalogs and exercises file replacement and restoration. It leaves the managers stopped and retains both test files for inspection. It operates only on managers created by the selected batch and never deletes an instance.

The [read-only checker](AMP_API_GUIDE.md#check-a-live-controller) works without any new instances. The optional [game test](#verify-a-live-minecraft-world) installs the official Java server on these new managers. Use the [game acceptance procedure](27_DEPLOYMENT_GUIDE.md#release-acceptance) separately when a game is installed, configured and approved for testing. Creating an empty manager does not establish that a game boots or loads a save.

## Check the launchers offline

Run the [Python tests](../scripts/test_amp_lab.py) and the [Docker runtime launcher tests](../scripts/test_amp_docker_runtime.py) on Python 3.12 with `coverage==7.10.7` installed in the test environment. Both suites use synthetic service replies and a simulated credential store. Set `COVERAGE_FILE` to a fresh temporary path to keep the report outside the checkout.

```sh
python -P -B -m coverage run --branch --include=scripts/amp-lab.py scripts/test_amp_lab.py -q
python -P -B -m coverage report --show-missing --fail-under=100
python -P -B -m coverage run --branch --include=scripts/amp-docker-runtime.py scripts/test_amp_docker_runtime.py -q
python -P -B -m coverage report --show-missing --fail-under=100
```

On Windows, use PowerShell 7.4 or newer with Pester 5.7.1 or newer. The [Pester suite](../scripts/amp-lab-session.Tests.ps1) uses a test directory and synthetic child programs. It requires no saved login.

```powershell
pwsh -NoProfile -NonInteractive -File scripts/check-launcher-coverage.ps1
```

The [PowerShell check](../scripts/check-launcher-coverage.ps1) requires every measured command in both launcher files to run. It rejects skipped tests, missing files and incomplete command counts. Pester counts commands, while the Python check measures statements and branches. The [CI workflow](../.github/workflows/ci-tests.yml) runs the Python checks on both platforms and Pester on Windows alongside Node 24.

## Preview the pair

Build the checkout with `npm run build`. Set `AMP_API_URL` and, for password or unattended login, `AMP_USERNAME` in the launcher. Use the same persistent, access-controlled `AMP_STATE_DIR` for all commands and managers. The default is `~/.amp-manager`. Use a fresh batch name of four to ten letters or digits.

In PowerShell, replace the example hostname with your controller and keep the assignment on one line.

```powershell
$env:AMP_API_URL = 'https://' + 'amp.example.org'
```

If the prompt changes to `>>` while typing the address, cancel the unfinished input with Ctrl+C. The error `controller-url-must-be-one-line` means a line break was pasted into the URL. That launch stops before login, report reservation or any request. Correct the URL before running again.

### Reuse a service login

For repeated checks, use [the Python launcher](../scripts/amp-lab.py) with Python 3.11 or later and the built Node workspace. A secret launcher can supply `AMP_API_URL`, `AMP_USERNAME` and `AMP_SERVICE_LOGIN_TOKEN` to the process on any platform. Each check gets a fresh AMP session. The launcher passes the login only to the selected Node process and prints a summary without names or IDs. Do not put secrets in a shell command, a project file or a shared environment.

On Windows, the optional `pywin32` package lets you use Windows Credential Manager. Set the HTTPS controller URL as above, then run setup once.

```sh
python -P -B scripts/amp-lab.py setup
```

Enter the AMP service account name and its service token in the Windows dialog. The password field also accepts the combined `username:token` service login. Leave **Save** selected to keep the login for this Windows user on this PC. The launcher verifies AMP sign-in and logout before writing the entry and checks that it can read back the same login. An unchecked Save box runs the checks once. Cancel closes the prompt without making an AMP request.

Setup reports `"saved": true` after verifying the Windows entry. To check availability from a fresh process, run `python -P -B scripts/amp-lab.py status`. It checks the login format and account match locally and prints only the source or a failure label. It opens no dialog and makes no request. Use `controller` to verify that AMP still accepts the login.

The saved entry is `AMP Manager Lab/<controller-url>` under **Windows Credentials → Generic Credentials**. Keep the URL, including any base path, the same. A supplied environment token takes precedence. Invalid input or a refused login never triggers a retry with a different credential. Use `setup --replace` after rotating the service token. Remove the entry in Credential Manager and revoke the service login in AMP when retiring it.

If the setup prompt is unavailable, open Credential Manager on the PC running the launcher. Select **Windows Credentials**, then scroll down to the **Generic Credentials** heading. Choose **Add a generic credential** beside that heading. The separate **Add a Windows credential** link at the top creates a network login that AMP cannot use.

| Field | Entry for the example controller |
| --- | --- |
| Internet or network address | `AMP Manager Lab/https://amp.example.org` with the exact configured controller URL after the slash |
| User name | AMP service account name |
| Password | AMP service token |

Windows saves a manually added entry before contacting AMP. Check `status` and then run `controller` to verify it. The launcher never reads a Windows network password.

If an existing **generic** entry is dedicated to AMP but named only for the hostname, add `--windows-host-login` to each launcher command, including `status`. Set `AMP_USERNAME` to the exact account and leave `AMP_SERVICE_LOGIN_TOKEN` unset. This explicit option works only with a root HTTPS URL without a port or base path. It reads one generic entry and never updates it or tries another login. Setup always uses the full application label.

The following commands check the controller and preview a new pair. Both save results privately. The launcher defaults to the Java application and separate manager logins.

```sh
python -P -B scripts/amp-lab.py controller
python -P -B scripts/amp-lab.py preview --batch Check01
```

Use `execute --batch Check01` only when ready to create the pair. Add `--mode loopback` to both preview and execution for manual provisioning on loopback. Use `reconcile --batch Check01` to investigate an interruption. For a new batch after a failed request, add `--prior Check01` to both preview and execution to check the previous journal first. No command automatically resubmits a write.

For a configured disposable [staging profile](27_DEPLOYMENT_GUIDE.md#release-acceptance) behind ADS, `doctor --profile <name>` checks prerequisites and manager status. The separate `acceptance --profile <name> --execute` command changes the game and files. It saves the full report in the profile's backup directory. Use `--recover <acceptance-action-id>` only for a reviewed pending action. Both commands require an instance GUID. A `logoutUnconfirmed` warning after successful restoration calls for reviewing the session in AMP. Do not repeat the drill solely to retry logout.

For a short session without a saved entry, [the optional PowerShell launcher](../scripts/amp-lab-session.ps1) accepts `Open` with a hidden service login, then `Controller`, `Preview -Batch Check01`, `Execute -Batch Check01` or `Close` from another PowerShell 7.4 or later shell. Both shells need the same Windows account, elevation level, desktop session, checkout and state directory. The launcher accepts requests for one hour or until closed. Any process running with that access can request a test during that time.

### Use the Node CLI directly

```sh
node scripts/amp-lab.mjs --batch Check01 --prompt --two-factor --signatures --save-report
```

The hidden prompts take a password and a current numeric code. Omit `--two-factor` for a password-only account. A launcher supplying `AMP_PASSWORD` can omit `--prompt`. The checker uses a temporary login, refuses redirects, requires verified HTTPS outside loopback fixtures and attempts logout on exit. Never paste credentials or authenticator setup material into a command or chat.

For an [AMP service login](AMP_API_GUIDE.md#use-an-approved-service-login), replace `--prompt --two-factor` in both commands. Use `--prompt-service-login` to enter a combined `username:token` at a hidden terminal prompt or `--service-login` for a dedicated secret launcher. The preview and execution each use one login. Do not combine login methods.

The default preview checks the signed-in controller catalog, inventory and Minecraft support. It reads local inventory, status summaries, application summaries, the number of deployment templates, available stores and provisioning fitness when compatible methods are advertised. No server is created. `--save-report` reserves a new private summary file before login. Without that flag a preview writes no report file.

- The batch above requests `MMLabCHECK01A` and `MMLabCHECK01B`. Both names must be unused. A new GUID is assigned to each creation request. Preview and execution check the fleet, status and local inventories for collisions. Execution checks again before each request. If an advertised inventory read fails or reports a conflicting identity, creation stops.
- A single visible ADS target is selected automatically. With several targets supply `--target` and the intended target GUID. The checker refuses an unlisted or ambiguous target.
- The panel listeners use `127.0.0.1` and consecutive ports beginning at 8280. Use `--first-port 8320` for ports 8320 and 8321. The checker rejects known collisions with panel, SFTP and application ports on the selected target. On a local target it checks the separate local inventory too. It cannot determine whether other processes hold these ports.
- `capacity` reflects the target's creation flags and any explicit fitness result. A null fitness result produces `fitness: "no-sample"`. An explicit refusal blocks creation. A positive signal does not establish license availability. Check memory and [license capacity](https://discourse.cubecoders.com/t/licencing-and-activations-faq/38539) separately.
- For a local target advertising one datastore and a compatible lookup method, the checker confirms its active status and rejects a reported storage or instance limit that prevents the pair. It verifies the datastore again before each request.

### Optional provisioning modes

Choose a mode in advance and use it for both the preview and execution. A rejected request never triggers a different provisioning mode.

- `--private-panel` uses the single private IPv4 address advertised by an explicitly local target. It refuses missing, ambiguous or changed addresses. A private listener can be reached from other machines on that network. Use it only where that is intended.
- `--java-template` uses `ADSModule/CreateInstanceFromSpec` on a local target that explicitly allows creation. The checker requires exactly one eligible Minecraft Java application with no overrides. ADS assigns the management name, ID, address and port. A random suffix on each friendly name lets the checker identify the assignment. Preview and execution use different suffixes. This mode cannot be combined with `--private-panel` or `--first-port`.
- `--managed-login` requests separate sign-ins for the two new managers. Use it when the controller session alone cannot access the managed API. The checker requires an advertised `ADSModule/ManageInstance` and requests authorization only after verifying a new manager's identity. It signs out of the manager before stopping it. The controller login remains separate.
- `--manager-reads` adds read checks after byte restoration on each new manager. ADS returns application endpoints and network information for that manager. The manager checks advertised tasks, schedules, settings, user action and permission definitions, backup listings, the backup stop policy, the last Minecraft failure diagnostic and the restored fixture's MD5 checksum. The report keeps only outcomes. A checksum mismatch fails that check while preserving the result of the independent byte comparison. This flag also works with the Python launcher.
- `--check-prior Check01` checks the named previous batch from its private journal while holding the provisioning lock. The new batch must have a different name and use the same target. The command checks all three inventory views and current tasks before provisioning. It halts if a request might still be active or the journal is missing or malformed.

An ADS-managed panel may use a wildcard listener. The checker accepts that assignment only when every existing manager on that local target already uses the same wildcard. It also recognizes loopback and private IPv4 assignments. These checks happen **after** creation. Confirm the controller's binding policy before choosing this mode.

## Execute once

Keep the same batch, target and port selection. The following command makes changes on the selected target.

```sh
node scripts/amp-lab.mjs --batch Check01 --prompt --two-factor --execute --signatures --save-report
```

A run holds a local provisioning lock and acquires a lease for each new instance ID. Manual creation records the intended name, target, GUID and port before dispatch. The SDK generates a separate random administrator name and password for each disposable manager. These values are discarded. Use ADS to manage the new instances. Template creation records the unique friendly name and target in `template-requested`, then logs `identity-assigned` only after a fresh inventory confirms the new identity and listener. Both modes request no game update or startup after creation and no automatic start at boot. The checker never sends a game start, game stop, console command or firewall change.

The checker processes one manager at a time. It verifies the new name, GUID, parent target, module and panel binding in inventory. It also checks the individual instance record when the controller advertises a matching signature. It starts the AMP manager if needed. With `--managed-login`, the checker polls anonymous metadata at one-second intervals for up to 30 seconds while the manager starts. It checks inventory again before requesting a grant. Login, authorization and writes are never retried automatically. `readinessAttempts` records how many anonymous checks the manager needed. A game that is running, pending configuration or in an unknown state prevents file writes. All file requests use the verified instance GUID.

On the new managers the checker also calls the advertised `Core/GetNewGuid`, `Core/GetUpdateInfo`, `Core/AsyncTest` and `FileManagerPlugin/Dummy` methods. These are fixed reads. A newly installed plugin cannot add actions to the workflow. An unavailable optional method counts as skipped. A rejected optional read fails the final result even when the file checks succeed.

The test creates `amp-manager-<new-guid>` at the manager's file root and writes a synthetic `fixture.txt`. It verifies the original bytes, renames the file to `baseline.txt`, writes a replacement and verifies that copy. It then moves the replacement to `trial.txt`, restores `fixture.txt` and reads both files again. It stops the manager only after confirming ownership and a stopped game. Successful completion leaves `fixture.txt` and `trial.txt` on each test manager.

## Interpret results and recover from interruptions

Review the JSON summary even if the command exits with an error.

| Field | How to interpret it |
| --- | --- |
| `pair` | Each slot has its own `created`, `restored` and `stopped` confirmations. A false value can mean that the outcome is unknown. |
| `catalogs` | Each scope lists visible operations, supported variants, missing bindings and signature differences. `--signatures` adds structural details about mismatches. |
| `authentication`, `managerAuthentication` | Shows sign-in and logout results for the controller and any separate manager sessions. |
| `coverage` | `visibleDistinct` counts unique method names. `matchedEverywhere` counts names compatible in every scope where seen. `bundledMatched` counts bundled signatures matched in at least one selected scope. |
| `execution` | Counts each successful method once. `controllerSucceeded` counts controller operations across the 206 names. `defaultReadsSucceeded` counts default reads across all scopes. `controllerDefaultReadsSucceeded` counts those at the controller alone. |
| `execution.byScope` | Separates controller, lab A and lab B results. Each scope has a distinct method count, counts of skipped and failed requests, and the fraction of advertised methods exercised successfully (`visibleSucceeded` out of `visibleTotal`). Both visibility counts stay null if a catalog could not be read. |
| `checks[].acknowledged`, `checks[].confirmed` | Creation, manager start and manager stop only count as successful after fresh inventory confirms the expected identity and state. An accepted request can fail later on the host. |
| `failure` | A fixed label for the failing condition. Check individual `checks` for the affected scope and operation. |

`--require-full-catalog` checks all 179 bundled methods on the controller before provisioning. For a 2.8.0.8 controller it also requires all 206 exact controller declarations. A 2.8.0.10 Minecraft manager must match all 160 pinned declarations before fixture creation. A manager catalog discrepancy or failed logout can produce a nonzero exit after both file checks have succeeded.

The optional summary goes to `AMP_STATE_DIR/lab-reports/CHECK01.preview.json` or `CHECK01.execute.json`. Existing summaries are never overwritten. Execution also writes `AMP_STATE_DIR/lab/pair-CHECK01.jsonl` before the first create request. This journal contains the new IDs and target identity. Keep it private. A report can be empty after a crash.

**Inspect the journal before retrying.** A lost response can leave a new instance even when `created` is false. The command refuses to reuse a journal or an occupied name. Check the recorded GUID, target, name and port in AMP. If identity is uncertain, leave the manager untouched. If it matches and `stopped` is false, inspect its game state before stopping the test manager. Preserve any `baseline.txt` alongside the trial files until the original contents are verified. A failed test never authorizes deletion of other managers, saves, logs or recovery evidence.

### Continue after an interrupted first startup

If the controller confirmed creation of slot A but the first managed sign-in returned `unexpected-login-response`, review the interruption before continuing. A fresh manager can be marked running while its API is still starting. For a Java template run with `--managed-login --require-full-catalog --save-report` on the pinned controller, the following commands preview and then continue the same batch. Use the same service login source and state directory.

```sh
python -P -B scripts/amp-lab.py preview --batch Check01 --resume --manager-reads
python -P -B scripts/amp-lab.py execute --batch Check01 --resume --manager-reads
```

The original journal and report must agree on one confirmed creation, a single unsuccessful manager sign-in, controller logout and no file operations or second request. The checker verifies slot A's target, name, random label, ID, panel and running state in live inventory. Any pending controller task blocks the run. The second label must still be free. Execution checks the individual record under a lease, verifies the authenticated manager and requires a stopped game and absent fixture directory. It can request slot B only after restoring the original bytes on A and confirming A has stopped. No slot A creation or start is repeated.

The original files stay unchanged. The new reports end in `.resume-preview.json` and `.resume.json`. A separate `pair-CHECK01.resume.jsonl` records the continuation. After a failed anonymous readiness check, one more explicit `--resume` is possible only when the journal and report prove that no grant, manager login or change was attempted. It uses the `resume-2` suffix and repeats the live identity checks. Reconciliation includes all journals. A continuation that reached manager sign-in or any write cannot be repeated. Other kinds of interruption require review.

### Verify a saved pair report

For a managed run on the pinned AMP 2.8.0.8 controller, verify the private report offline after execution.

```sh
node scripts/amp-coverage.mjs --verify-pair /private/CHECK01.execute.json --json
```

For the specific startup interruption above, include the original execution report. Its SHA-256 digest and both randomized labels must match the continuation.

```sh
node scripts/amp-coverage.mjs --verify-pair /private/CHECK01.resume.json --resume-from /private/CHECK01.execute.json --json
```

The checker requires a successful run with two separately authenticated managers. It reviews creation and shutdown confirmations, manager catalogs, the ordered file operations and readbacks, restoration flags, logouts and any optional checksum results. It rejects incomplete runs and unexpected writes. The `pairReview` result contains only fixed scope labels, counts and outcomes. It never modifies an instance or a report.

Use trusted reports from the intended installation. This check can verify consistency within the selected evidence. It cannot authenticate the report's origin, inspect the current files, prove a game boots or satisfy the separate [controller execution requirement](AMP_API_GUIDE.md#check-coverage-offline).

### Verify access to a stopped manager

For an existing completed pair, use `manageraccess` to check the current login's permission to manage a selected instance. Both managers must be stopped and the controller task list must be clear. Preview the result on one slot before executing. Repeat on the other slot after logout.

```sh
python -P -B scripts/amp-lab.py recheck --batch Check01 --slot A --exercise manageraccess
python -P -B scripts/amp-lab.py recheck --batch Check01 --slot A --exercise manageraccess --execute
```

Preview requires exactly one declared Manage permission bound to the manager ID from the verified pair. Execution rechecks both identities and the selected manager's detail before and after the read. Only a confirmed true response counts. Neither mode starts a manager, changes an account or accepts a caller-supplied permission. Use `--verify-access` with the [offline batch review](AMP_API_GUIDE.md#review-a-complete-manager-batch) to check the two journals.

### Verify a manager through MCP

For a completed template pair, run this check once per slot. It works with a stopped manager and uses the same login source as the other lab checks.

```sh
python -P -B scripts/amp-lab.py observe --batch Check01 --slot A --mcp
python -P -B scripts/amp-lab.py observe --batch Check01 --slot B --mcp
```

The checker verifies the private journal and report and opens one temporary controller session. After checking the controller version and declarations, it passes that client to the compiled MCP dispatcher with an in-memory history and no extra grants. It checks `amp_api_catalog`, previews `amp_api_call` locally and executes one `ADSModule/GetInstance` read for the recorded ID. It compares the returned identity with the original record before signing out.

Look for `mcpCatalog`, `mcpPreview`, `mcpIdentity` and `loggedOut` to be true. An absent `managerRunning` means the reply omitted a Boolean running state. No second manager login, fleet listing, lifecycle request or journal change is needed. Use `--manager-status` separately for a running game. This check exercises the dispatcher in process. The protocol and process shutdown tests use loopback fixtures.

### Verify files after a manager restart

A completed template pair can undergo a separate persistence check. This requires the pinned controller and Minecraft versions, both private journals and reports for a resumed run, and both managers stopped. Run the preview and execution for one slot at a time. Use the same login source as before.

```sh
python -P -B scripts/amp-lab.py recheck --batch Check01 --slot A
python -P -B scripts/amp-lab.py recheck --batch Check01 --slot A --execute
```

Repeat with `--slot B`. The equivalent Node options are `--batch Check01 --recheck A --managed-login --require-full-catalog --save-report` plus your login selection and, for execution, `--execute`. A slot must come from a verified two-manager report. The checker accepts no operator-supplied manager name, ID or file path.

The preview checks both identities and stopped states in inventory and reads the selected manager's individual record. Execution acquires the instance lease and starts the AMP manager once. After anonymous readiness and a separate managed login, the checker requires the same authenticated Minecraft ID and a stopped game. It verifies both synthetic files byte for byte. It also checks available updates, provisioning declarations, the empty game player list and a one-day analytics summary. Raw responses stay in memory. The checker signs out and stops the manager after rechecking identity, game state and tasks.

Inspect `recheck.started`, `recheck.persisted`, `recheck.stopped` and the individual results. The evidence includes a digest of the original pair report. Reports use the suffixes `.recheck-A-preview.json` and `.recheck-A.json`. The separate `.recheck-A.jsonl` journal records transitions. Existing files are never replaced. If the manager starts but its identity, session or stopped game cannot be confirmed, inspect it before taking further action.

### Verify archives and local backup restoration

Use only the empty, disposable Java template managers from a completed pair. Keep the originals, private reports and journals together. Complete the restart checks above first. Each exercise starts only the selected AMP manager, verifies the original two files and requires Minecraft to stay stopped. Review each preview before executing that exercise once. Wait for the manager to stop before moving on.

```sh
python -P -B scripts/amp-lab.py recheck --batch Check01 --slot A --exercise archive
python -P -B scripts/amp-lab.py recheck --batch Check01 --slot A --exercise archive --execute
```

Change the exercise in the two commands for each row in order. Complete both slots separately.

| Exercise | What the checker verifies |
| --- | --- |
| `archive` | Copy the baseline to a new directory, create a ZIP with overwrite disabled and extract it to a second new directory. Compare the extracted bytes with the baseline. |
| `backup` | Require an empty local backup list before and after refreshing it. Request one local, non-sticky backup, with remote storage disabled. Check the generated title, ID and size. |
| `inventory` | After a restart, verify that the single backup exists locally with nonzero stored and original sizes. Keep structural flags only. |
| `chunks` | Copy and rename a new scratch directory. Write a new file in two chunks with explicit byte offsets and verify the complete contents. Move only the verified scratch file and directory to AMP trash. |
| `inspect` | Match the earlier reports and journals, the backup time window, the empty game layout, a maximum original size of 8 MiB and the extracted marker. Save fingerprints of the backup and file state. |
| `restore` | Recheck the inspected state, move the extracted marker to a unique held name, and request `RestoreBackup` with `DeleteExistingData` set to `false`. Verify the restored marker, held copy and both original files. |
| `sticky` | Check that the only local backup matches the restored fixture, temporarily pin it, read back its pin, return it to unpinned and verify the flag again. The game must stay stopped. |

An optional `--checkpoint Trial02` labels an inspection. Use the same label for `restore` and `sticky`. Labels must contain 4 to 10 letters or digits. A new inspection can follow an earlier refusal before any file change. The checker blocks replay after a marker move or restore request. If any write is uncertain, preserve the evidence and investigate it before doing anything else. Never submit another backup to resolve an ambiguous result.

The pin check can also run after game testing if the same local fixture backup is still the only one. It rejects an existing pin, another backup, a different fingerprint, a remote copy, a player or a pending task. If the pin reply fails, the checker reads the same record again and restores the original flag only when the backup still matches. The report uses `CHECK01.sticky-A.json` regardless of the inspection label. A new checkpoint cannot repeat the operation. If the original state is unconfirmed, preserve the evidence and review the test backup before further changes.

Reports use names such as `CHECK01.archive-A.json` and `CHECK01.inspect-A-TRIAL02.json`. Preview reports end in `-preview.json`. The separate legacy `files` exercise tests `AppendFileChunk` and is excluded from the seven exercises. In the [live test](AMP_LIVE_VALIDATION.md#archives-and-local-backups) the legacy append left a scratch marker unchanged. The multipart check uses `WriteFileChunk` and verifies the final bytes.

The drill keeps the stopped managers, synthetic backup, scratch archives, held files and trash for review. It never empties trash, deletes backups or installs a game. It cannot demonstrate game boot or world recovery.

### Check interrupted uploads, exclusions and ZIP downloads

These three exercises use fresh text files under the manager's test directory. They work before or after the game drills. They start only the selected AMP manager, require the game to remain stopped with no players or pending tasks, and finish by checking the two original files. Preview and execute each exercise once per slot. Wait for the manager to stop before switching slots.

```sh
python -P -B scripts/amp-lab.py recheck --batch Check01 --slot A --exercise resumepart
python -P -B scripts/amp-lab.py recheck --batch Check01 --slot A --exercise resumepart --execute
```

| Exercise | Required evidence |
| --- | --- |
| `resumepart` | Write a nonfinal chunk. Release its upload lock. Read the temporary file twice. Continue at the verified byte offset with a final chunk. Require only the finished file and compare its bytes twice. |
| `exclusion` | Confirm the fresh marker is included. Exclude just that file, observe its exclusion twice, restore its inclusion and verify it again. An interrupted response triggers a fresh state check before any reversal. |
| `zipfolder` | Download a folder containing one test file. Check the entry name, size, CRC and bytes with the bounded ZIP reader. The checker accepts inline ZIP data or a new archive at the exact expected sibling path. It never follows a returned URL. |

The [offline review](AMP_API_GUIDE.md#review-a-complete-manager-batch) requires all six matching reports and journals. The check preserves the small test files and never modifies an existing upload. AMP supports [per-directory backup exclusions](https://discourse.cubecoders.com/t/backup-exclusions/2282). The exclusion test checks the marker's own flag or the exact single-file rule. A wildcard, unexpected entry or ambiguous file stops the check.

#### Additional transfer diagnostics

These optional diagnostics do not supply evidence for the three exercises. Use them only on a fresh disposable fixture to investigate a specific behavior.

- `closeupload` checks whether releasing a nonfinal upload publishes the destination immediately. On the tested version it left a temporary file. If this produces `unexpected-lab-entry`, `uploadstatus` can inspect the marker without writing to it. It requires the matching stopped-manager receipt and exactly one upload folder. Run this observation before any other transfer exercise.
- `legacyappend` checks the published bytes after a legacy append and explicit lock release. The tested build left the file unchanged.
- `appendtrial` starts a legacy upload using a new absent name in a twice-checked empty directory, then appends a second chunk. AMP acknowledged both calls but did not produce a verified file on A.
- `appendopen` writes a nonfinal 28-byte chunk into a new scratch directory. Only the legacy append can add the middle nine bytes. It releases the lock once and requires two matching partial reads before writing the final byte with an explicit offset. On A the partial contained just the original bytes. The checker stopped before the final write and left the evidence untouched.
- `uploadfolder` now uses the verified `RelativePath` and `Base64Data` fields. Use [`folderbase64`](#verify-schedule-changes-and-folder-uploads) for a new batch so that the reviewer selects the correct receipt and preserves any earlier failed `uploadfolder` report.

### Verify incremental sync through MCP

The `sync` exercise uses an existing verified manager pair. Start with both managers stopped. Substitute the batch recorded in the original pair journal. Use the approved service login for that controller. The preview checks the controller records without starting the manager. Execution starts only the selected manager and requires the game to stay stopped.

```sh
python -P -B scripts/amp-lab.py recheck --batch Check01 --slot A --exercise sync
python -P -B scripts/amp-lab.py recheck --batch Check01 --slot A --exercise sync --execute
```

The drill creates a fresh test folder under the selected manager's existing fixture directory. It uploads three small text files and an empty directory. It then calls `sync_files` through the MCP dispatcher. The preview and apply must agree on one new file, one update, one unchanged file and one obsolete marker. Only the marker created by this run can move to trash. The runner verifies that the marker still matches the planning snapshot. The checker reads back all four files before the trash request. A second preview must find no remaining changes.

The drill moves only its own folder to a fresh sibling name, downloads the result and verifies all three files and the empty directory. It checks both original markers again and stops the manager. A successful run leaves the small final fixture on the disposable manager. Local scratch files are removed. The journal and report contain the outcomes. No game start, world replacement or EULA acceptance is part of this exercise.

Confirm `syncDownloaded`, `originalsIntact` and `stopped` before repeating the two commands with slot B. If interrupted, preserve the journal and any scratch folders. Do not replay a write. After both slots succeed, use [the offline evidence check](AMP_API_GUIDE.md#review-a-complete-manager-batch) with `--verify-sync`. This exercise tests an application workflow built from methods already covered in the original storage checks.

### Verify a live Minecraft world

These optional exercises install and start Minecraft Java on the disposable pair. They require permission to download the official server and create test worlds. Complete the empty-manager [storage checks](#verify-archives-and-local-backup-restoration) first if you want both sets of evidence. An installed game makes that empty-manager restore ineligible.

Use the original batch and the same login source. For each step, preview the selected slot, inspect the result, then execute that step once. Keep the other manager stopped. For example, start with the settings review.

```sh
python -P -B scripts/amp-lab.py recheck --batch Check01 --slot A --exercise gameplan
python -P -B scripts/amp-lab.py recheck --batch Check01 --slot A --exercise gameplan --execute
```

| Step | Checks and changes |
| --- | --- |
| `gameplan` | Check for a fresh manager, no connected players and no existing world, JAR or EULA. Verify the old file read against the baseline bytes. |
| `gameconfig` | Compare the settings declaration, individual read and batch read for the official server. Inspect version choices without refreshing the settings source. |
| `configure` | Require a stopped, empty game. Enable the whitelist and enforcement, limit the server to one player, set view and simulation distances to four and turn off sleep. Check every change. No network binding is changed. |
| `install` | Recheck the settings and original files. When the default is a snapshot, select the highest numbered official release offered by the same manager. Update the game, verify the resulting JAR size and checksum and confirm the settings again. |
| `boot` | Require explicit EULA authorization. Check the package and initial layout, verify the agreement file, wait for the game to become ready and inspect online mode, empty player lists and whitelist enforcement. Create a test scoreboard entry, read it back, flush the save and stop. Verify the compressed world metadata. |
| `reload` | Start the existing world in a separate manager session and verify the original score. Restart the running game, require an observed transition back to ready, and verify the same value again. Stop the game and manager. |

Read the [Minecraft EULA](https://www.minecraft.net/en-us/eula) and obtain the owner's authorization before using the first-boot option. It applies only to `boot`. A preview contacts only the controller and does not accept the agreement.

```sh
python -P -B scripts/amp-lab.py recheck --batch Check01 --slot A --exercise boot --accept-minecraft-eula
python -P -B scripts/amp-lab.py recheck --batch Check01 --slot A --exercise boot --accept-minecraft-eula --execute
```

The read-only `layout` and `release` exercises help explain configuration and version refusals. During a long boot, the following command reads the selected manager's status in a separate session. Omit `--manager-status` to limit the check to the controller. A running AMP process alone cannot prove that Minecraft is ready.

```sh
python -P -B scripts/amp-lab.py observe --batch Check01 --slot A --manager-status
```

Keep all journals and receipts. One continuation can follow a verified pre-write layout or release check failure. A first boot that accepted the agreement and remained at `AwaitingUserInput` requires a confirmed timeout and graceful shutdown with no game commands. A continuation must verify the saved agreement and never resubmits it. These continuations use the `-2` suffix, preserve the first attempt and require a separate preview. Any other uncertain action needs investigation.

The test retains the new save, scoreboard entry, server files and settings on the stopped manager. It demonstrates a new vanilla world load. Use [release acceptance](27_DEPLOYMENT_GUIDE.md#release-acceptance) for a representative deployment, rollback, loader and compatible network client.

### Verify the store and the game endpoint

After `reload`, the optional `resources` and `store` exercises stop at the manager level. They leave the game stopped. Run a preview and inspect it before executing each exercise for each slot.

```sh
python -P -B scripts/amp-lab.py recheck --batch Check01 --slot A --exercise resources
python -P -B scripts/amp-lab.py recheck --batch Check01 --slot A --exercise resources --execute
```

`resources` compares the configured port with manager summaries and inspects the published endpoints, store inventory and schedule. `store` reads metadata through the manager's Modrinth integration. It selects a returned filter and category, requests up to three entries per page, searches for Minecraft and verifies an entry ID. No installation, filter change or refresh is requested. The [offline review](AMP_API_GUIDE.md#check-coverage-offline) requires complete receipts for both managers.

Use `--exercise protocol` only where the workstation is allowed to contact the disposable Java server. It checks the signed-in inventory, official installed release, saved world and exact score. It requires a single advertised private target address, matching port summary, matching game endpoint and the same game port in `server.properties`. It rechecks the destination after launch and makes one Java Server List Ping with a three-second timeout. A successful result requires the installed version, a positive protocol number, zero online players and a one-player limit. No player joins. The client never tries another address or port. AMP Ready and a listening socket alone do not demonstrate a valid response. Preserve the receipt even after a timeout and confirm shutdown before any further work.

### Restore a save and boot the recovered copy

These exercises apply only to a verified, stopped pair after `reload`. The operator must be authorized to capture the test saves, stage recovered copies, briefly change the active world and start the games. Use one slot at a time. Preview each step first, check the result, then execute that step once. Start with the inventory.

```sh
python -P -B scripts/amp-lab.py recheck --batch Check01 --slot A --exercise worldplan
python -P -B scripts/amp-lab.py recheck --batch Check01 --slot A --exercise worldplan --execute
```

| Step | Required result |
| --- | --- |
| `worldplan` | Confirm the installed package, game settings, empty user lists, compressed level data and bounded world inventory. Inspect backup count and limits without changing retention. Reject player files, links and ambiguous names. The lab limit is 512 files, 160 directories and 128 MiB in total. |
| `snapshot` | Download the stopped world using the AMP file transport. Publish a local save archive and manifest in the private state directory under `lab-recovery`. Restore into an empty temporary directory. Verify all SHA-256 hashes and the complete directory inventory against the stopped manager. |
| `stageworld` | Verify the local archive and manifest against the previous receipt. Extract again, upload to a new sibling folder, read back the uploaded bytes and compare the full inventory. Confirm the original is unchanged. |
| `playback` | Verify both copies against the manifest. Hold the original under a sibling name. Temporarily name the staged copy `world`, start the game, read the recorded score and stop. Retain the played copy separately. Put the original back and verify all its files and directories again. |

The original remains in place through `stageworld`. The last step makes four checked directory renames. It returns the original after a failed start when the manager is idle and the held data still matches. A missing response never authorizes replay of a write. If the operation was interrupted, keep the game stopped. Inspect the private journal, the root listing and the archived hashes before doing anything else. The names `mm-stage-`, `mm-held-` and `mm-played-` end in the first 16 characters of the snapshot archive digest. Preserve all copies until the original has been identified and verified. Do not merge them, overwrite a directory or start a game against a missing world.

Keep the local `.tar.gz`, its `.manifest.json` and all receipts private. The [complete manager review](AMP_API_GUIDE.md#review-a-complete-manager-batch) checks the evidence chain and revalidates both local archives. Selecting the individual world reports alone checks only the receipts. This test is separate from the native marker restore, full deployment rollback and a network client joining the game.

### Deploy and roll back against a playable save

Run this [staging drill](../scripts/lib/amp-lab-deploy.mjs) only after successful `playback` on the selected slot. It requires authorization to stage another copy, start and stop the disposable game four times, replace the test directories, and retain backups and recovery siblings. It uses the AMP console and never connects to a player port. No mod or plugin is installed. Confirm capacity for the world copies, action history and local backups. `AMP_REMOTE_WORKING_BYTES` can bound the estimated working set. The estimate cannot measure free space on the remote server.

Preview one slot. Check the result, then execute it once. The same steps apply to B after A has stopped.

```sh
python -P -B scripts/amp-lab.py recheck --batch Check01 --slot A --exercise deploy
python -P -B scripts/amp-lab.py recheck --batch Check01 --slot A --exercise deploy --execute
```

1. Verify the game receipts, manager identity, installed version, enforced empty allowlist and archive. Confirm the game endpoint matches its configuration and the manager's port summary. Keep the original world under a separate name and activate a verified copy.
2. Run the production `AcceptanceRunner` and AMP remote deployment against the copy and a fresh, empty `mm-deploy-` directory. Stage a single inert text file. Check the saved scoreboard value at baseline and again with the deployed file present.
3. Inject the planned failure after the second deployment starts. Check the rollback, the exact test file and the scoreboard after recovery. Stop the game, check the empty package directory, compare the restored copy with the archive and put the untouched original back. Verify every original file and directory. Sign out and stop the manager.
4. Review the private reports and the action history under `AMP_STATE_DIR/lab-deployments`. An [offline deployment review](AMP_API_GUIDE.md#review-a-complete-manager-batch) checks both slots, their seven staging archives each, and both original saves. Keep the histories, manifests, archives and retained directories together.

For the original drill, the names `mm-d-stage-`, `mm-d-held-` and `mm-d-played-` end with the first 16 characters of the original archive digest. The held world is outside the deployment runner's targets. If the drill stops unexpectedly, do not repeat the command. Keep the game stopped, inspect the journal and identify the original by its manifest before moving anything. The action ledger describes work on the disposable copy. Replaying cleanup against an original already returned to `world` could change it.

#### Verify an already running game

Use `deployrunning` after `playback` to test the other entry state on the same disposable managers. The lab starts from a stopped manager with no players, activates a fresh copy and boots that copy before starting the production runner. The runner receives a playable game and must return one. This exercise uses six game starts and six stops on each slot. It leaves the game and manager stopped after the final check.

```sh
python -P -B scripts/amp-lab.py recheck --batch Check01 --slot A --exercise deployrunning
python -P -B scripts/amp-lab.py recheck --batch Check01 --slot A --exercise deployrunning --execute
```

1. Verify the working copy and load the original score. The runner records `Ready`, stops the game and archives the files that the game saved during shutdown.
2. Compare the working save with the captured entry by hashing the sorted file hashes and directory names. Check the score again at baseline, after deployment and after rollback.
3. Require the empty package directory and the same working save digest before the final restart. Verify the fifth score on the resumed game and confirm `Ready` again before the lab shuts it down.
4. Retain the played copy and put the untouched original back. Compare the entire original with its archive. The working copy can legitimately change when the resumed game saves again.

This mode uses distinct `mm-r-stage-`, `mm-r-held-`, `mm-r-played-` and `mm-running-` names. Its original history directory ends in `-running`. It never reuses the stopped-game drill's working directories. Follow the same interruption procedure described above. Repeat on B only after A's original and stopped state have been confirmed.

#### Run a new deployment after a successful drill

Use a new number only when repeating a completed drill on the same disposable slot. Omit `--deployment-run` for the original run. Each exercise and slot has its own sequence from 2 through 99. For example, after the original stopped-game drill on A passed, preview run 2 and inspect the result before executing it.

```sh
python -P -B scripts/amp-lab.py recheck --batch Check01 --slot A --exercise deploy --deployment-run 2
python -P -B scripts/amp-lab.py recheck --batch Check01 --slot A --exercise deploy --deployment-run 2 --execute
```

The launcher checks every earlier run before contacting AMP and checks again under the operation lock. It verifies the journals, manager and game shutdowns, restored originals, rollback, logouts, action histories and seven backup archives per run. Each new report records its number and the previous report's SHA-256 digest. The report, journal and history directory use a `-run2` suffix for the second run. The remote staging, held, played and package folder names use a new digest derived from the snapshot and run number. Keep the original archive and all earlier evidence in place.

Check `stopped`, `gameStopped`, `originalWorldIntact`, `deploymentCopyRestored` and `deploymentHistoryVerified` before changing slots. Use `--exercise deployrunning` for the running entry. An interrupted run needs recovery review. A different number cannot skip a failed or missing receipt. Use the [batch review](AMP_API_GUIDE.md#review-a-complete-manager-batch) to verify the complete sequence offline.

### Check maintenance and individual restarts

Use a completed disposable pair. Finish the [game checks](#verify-a-live-minecraft-world) through `reload` before refreshing versions, suspending the idle game or restarting its manager. Each run starts only the selected manager, verifies both original files and stops the manager after the game is idle. Preview each exercise first. Replace `diagnostics` in both commands with one exercise from the table and change the slot to check B separately.

```powershell
python -P -B scripts/amp-lab.py recheck --batch Check01 --slot A --exercise diagnostics
python -P -B scripts/amp-lab.py recheck --batch Check01 --slot A --exercise diagnostics --execute
```

| Exercise | What the checker verifies |
| --- | --- |
| `diagnostics` | Count fields in live instance settings and both diagnostic formats. Keep private values out of the report. |
| `versions` | Refresh the Minecraft choices, the specific release setting and the stale version list. Verify the selected version after each request and the installed package again afterward. |
| `pause` | Suspend the idle game, observe suspension, resume and observe the original stopped state. Check for suspension even if the first response is lost. |
| `adsview` | With the game stopped and no players, verify view distance 4. Sign out of the manager, set only this manager's view distance to 5 through the controller and open a fresh session. Read 5 from the manager, restore 4 there and verify it again. |
| `adspause` | Confirm that the manager is unsuspended and the game is idle. Sign out, ask the controller to suspend only this manager, observe its suspension flag, clear it and verify the flag again. Use a fresh login to recheck the game and files. The response may take more than a minute. |
| `cycle` | Sign out of the manager and wait for the controller task list to clear. Request one restart of this manager, observe it going offline and returning, then use a fresh login to recheck the files, package and world. Both sessions must sign out. |

A successful restart requires both transitions. The checker never repeats a restart request. A second `cycle` preflight is possible only if the first run stopped at the task check with `lab-tasks-need-review` and the saved report and journal prove that no restart was requested, the manager signed out and it stopped. An explicit continuation uses a separate `-2` receipt. Preserve all earlier files. When the state is ambiguous, inspect the saved evidence before making changes.

A change through `ADSModule/SetInstanceConfig` can interrupt an open manager session. Use `observe --batch Check01 --slot A --manager-status` to check a running lab manager without starting a game. When the game is idle it reports a view distance only if it equals 4 or 5. If a previous `adsview` run lost its manager session after an acknowledged write, keep its report and journal. Use `recoverview` with the original batch and slot, first in preview and then with `--execute`. The checker requires the same running manager and stopped peer. It can return 5 to 4 through the manager. At 4 it verifies the original without writing. An unrelated value stops recovery. The checker verifies the world and fixture files and stops the manager. It cannot repeat the controller change.

When both managers have completed these checks, [review the whole batch with `--verify-controls`](AMP_API_GUIDE.md#review-a-complete-manager-batch). The review reads the local evidence and does not start either manager.

### Verify settings and backup retention

Run the following checks only on the original disposable pair with its saved evidence. Start with both managers stopped. Use the [service login](#reuse-a-service-login) configured for this workstation. The examples use the environment or the default saved entry. Add `--windows-host-login` when using the saved hostname entry. Run a preview first, check the slot and only then use `--execute` once. Finish A and check its shutdown and logout before selecting B.

```powershell
python -P -B scripts/amp-lab.py recheck --batch Check01 --slot A --exercise scheduleplan --checkpoint Read14
python -P -B scripts/amp-lab.py recheck --batch Check01 --slot A --exercise scheduleplan --checkpoint Read14 --execute
```

Replace the exercise and checkpoint together. The schedule label selects a distinct read-only review. The backup label selects the original inspection and restore evidence. Omit a backup label only when those original reports used the default name.

| Exercise and options | Prerequisites and verified result |
| --- | --- |
| `scheduleplan --checkpoint Read14` | Read the configured triggers and attached tasks. If there is exactly one recognized interval, read its details and compare the ID and a second inventory. Missing enable flags count as unknown. No trigger or task is changed or run. |
| `settingscache` | After `reload`, check the installed version, refresh the settings source, then compare the setting names, configured triggers, game package and saved world. |
| `storefilters` | With a single supported Modrinth store and no existing selections, choose one advertised filter. Verify it, restore the empty selection and recheck it. No package is installed. |
| `manifest` | After `reload`, download the pinned Minecraft 26.4 release JSON into a fresh fixture directory. Confirm the byte count and SHA-256 twice, then move only that directory to AMP trash. Unknown content is left for review. |
| `backupspace --checkpoint Stable1` | After `playback`, confirm the original restored backup, local retention limits and headroom. Check the current session's declared backup permission when AMP provides an unambiguous node. |
| `backupcopy --checkpoint Stable1` | Require the successful capacity report, recheck capacity and confirm permission. Create one local-only test backup. Remove only its verified new ID and compare the original record again. The checker cannot delete the earlier backup or a remote copy. |
| `adslabel` | Verify the pair is stopped. Use `ADSModule/UpdateInstanceInfo` with `SaveOnly` for a temporary display label and then the original. Verify both values through inventory reads and recheck the original after manager startup and shutdown. |

A successful schedule inventory with no recognized interval cannot confirm `Core/GetTimeIntervalTrigger`. A capacity check with no advertised permission node cannot authorize a copy. Inspect the report on failure. Retain all uncertain records, backup copies and trash entries.

### Verify schedule changes and folder uploads

Use the same pair, slot selection and preview procedure as the [settings checks](#verify-settings-and-backup-retention). Use a checkpoint only for the read-only `emptyhistory` exercise in this table. Run each exercise once on A, verify the stop and logout, then repeat on B. Start with an idle controller and both managers stopped. The game must stay stopped with no users or running jobs.

| Exercise | What the verifier requires |
| --- | --- |
| `emptyplayer` | Check for idle status and an empty player list before each `Core/GetUserInfo` call. Use two generated UUIDs and require explicit JSON null both times. No AMP account lookup is involved. |
| `emptyhistory --checkpoint Data14` | Confirm the game is idle before each of two `AnalyticsPlugin/GetUserDetails` calls. Use fresh, generated labels outside the Java player name format. Require a bare JSON null twice. Keep only a count and verification flags. |
| `auditwindow` | On the selected manager only, request one entry at each of two fixed dates before the managers existed. Require empty arrays both times. Store only the number of confirmed empty pages. |
| `intervaltrial` | Identify one new empty interval by its unique marker and ID. Compare inventory and details after editing its description and after each disable, enable and disable request. Delete only the tracked empty interval. |
| `emptystamp` | Create and edit a new empty interval for a month far from the test. Disable and enable it. Confirm the empty task list and null `LastRun` twice. Request one immediate run and verify a current timestamp twice. Disable and delete the interval, then compare the original schedule. |
| `taskplace` | Confirm a single built-in Wait method. Create a separate interval and verify that it is disabled. Add two waits, change one duration and move the first task beyond the last sort key. Verify the reversed task IDs twice, remove both waits and delete the empty interval. No task is executed. |
| `eventempty` | Select a previously unconfigured player event with no tasks. Confirm exactly one new matching entry and that all existing triggers are intact. Remove it while empty and check the returned definition. Never fire the event. |
| `eventreturn` | After `eventempty`, start the manager again and compare the original schedule and every available event definition, including the enable state. This read-only follow-up links its result to the preceding report. |
| `folderbase64` | Create a unique empty directory. Submit a new text marker using `RelativePath` and `Base64Data`. Read it twice and require exactly the expected filename, byte length and contents each time. Keep the small marker as evidence. |

The optional `runwait` diagnostic requests immediate execution of a single three-second Wait on a separate disabled interval. It requires two observations of that exact running job followed by an idle state. On A, all seven polls returned empty lists. The task and interval were removed. A second diagnostic, `runstamp`, used a new disabled interval with a one-second Wait and checked `LastRun` five times. All five values stayed null. Cleanup restored the original schedule in both cases. Neither diagnostic contributes a success. Do not repeat them on B.

The schedule exercises compare original triggers and tasks in memory. The interval test compares each task ID and all its fields between the inventory and the interval detail. If a cleanup journal entry fails, the checker still verifies ownership, attempts the remaining cleanup and reports failure. Reports omit task inputs, IDs and descriptions. The interval journal records a generated marker for recovery. If a call times out, the interval changes owner, or cleanup cannot be confirmed, preserve the report and inspect the schedule. Do not replay a mutation or remove a task of uncertain origin.

Use `--verify-intervals --verify-tasks --verify-immediate --verify-events --verify-folders --verify-audit --verify-player --verify-history --history-checkpoint Data14` in the [offline batch review](AMP_API_GUIDE.md#review-a-complete-manager-batch). Use the same history checkpoint as the original lookup. Omit `--history-checkpoint` for unlabelled results. An event addition requires the corresponding reload receipt. Only matching results on both managers count.

### Verify a scheduled score on a restored copy

The optional `scorepulse` exercise requires approval to boot the game on a fresh copy. The [successful empty trigger](#verify-schedule-changes-and-folder-uploads) covers the immediate API method separately. The disabled Wait tests did not establish that AMP runs tasks on a disabled interval. Keep this game test separate and leave the interval disabled. Complete [playback](#restore-a-save-and-boot-the-recovered-copy) first. Check `scheduleplan` on each manager for `scoreRead: true`. This reports that the manager advertises the required method and input. It does not prove that a task ran.

Preview the selected slot. Only use `--execute` for an approved run. Check the resulting game stop, original save, schedule and manager stop before moving to the second slot.

```powershell
python -P -B scripts/amp-lab.py recheck --batch Check01 --slot A --exercise scorepulse
python -P -B scripts/amp-lab.py recheck --batch Check01 --slot A --exercise scorepulse --execute
```

The runner verifies the archive, holds the original world separately and starts the uploaded copy with an enforced empty allowlist and online mode. It checks the manager identity, game state, players and active tasks before changing the schedule. It adds one task to a new disabled interval. Its only input reads the score set by the earlier saved-game test. Operators cannot supply commands, task IDs or trigger IDs.

After draining old console output, the runner requests one immediate execution. Within 20 polls it must receive a fresh response matching the exact player, score and objective. It sends no direct console command. Cleanup checks the task and interval before removing them, compares the original schedule, stops the game and restores the original save. Preserve the journal and both saves if a reply is lost or any check fails. Do not replay the exercise.

Add `--verify-score` to the [offline review](AMP_API_GUIDE.md#review-a-complete-manager-batch) only when both complete sets of reports and journals are available.

### Verify recovery after a forced exit

Finish [playback](#restore-a-save-and-boot-the-recovered-copy) first. The optional `forceexit` exercise starts a new copy restored from the verified archive. It holds the original separately, checks the saved score, verifies the manager ID and requires a ready game with no players or pending tasks. It requests one forced process exit and requires three stopped observations before returning the original. It never retries that request as cleanup.

```powershell
python -P -B scripts/amp-lab.py recheck --batch Check01 --slot A --exercise forceexit
python -P -B scripts/amp-lab.py recheck --batch Check01 --slot A --exercise forceexit --execute
```

The separate `sleepcycle` exercise uses another fresh copy and checks the initial sleep settings and assigned game port. It enables sleep mode temporarily. It requires two observations of `Sleeping`, a graceful stop, an idle port and restoration of the original setting and save. Neither an accepted request nor a successful cleanup counts as a sleep transition. The [live check](AMP_LIVE_VALIDATION.md#sleep-and-retained-saves) ended without confirmation. Preserve its report and avoid repeating the request.

### Verify retained worlds

After recovery, use `integrity` with the original inspection label. This starts just the selected AMP manager. The game stays stopped. The checker verifies the local archive, the live directory tree including empty folders, file hashes, the original AMP backup record and both original fixture files. It checks the game port and idle state before and after reading the save. It rejects outstanding staging or held directories.

```powershell
python -P -B scripts/amp-lab.py recheck --batch Check01 --slot A --exercise integrity --checkpoint Stable1
python -P -B scripts/amp-lab.py recheck --batch Check01 --slot A --exercise integrity --checkpoint Stable1 --execute
```

Once both slots have completed each selected exercise, use the [offline review](AMP_API_GUIDE.md#review-a-complete-manager-batch) to verify their reports and journals without another sign-in.

### Reconcile an interrupted or rejected request

Use the original batch, state directory and controller. This command reads the private journal and checks the controller without making any provisioning or instance requests.

```sh
node scripts/amp-lab.mjs --batch Check01 --reconcile --prompt-service-login --save-report
```

The report lists counts per requested slot from `GetInstances`, `GetInstanceStatuses` and `GetLocalInstances`, plus the number of current controller tasks. A match in any view or any pending task requires operator review and makes this command exit nonzero. Tasks can be unrelated. `no-match-observed` applies only to the visible inventory at that time. It cannot establish that a delayed request will never complete. Reconciliation leaves the original journal and every server untouched. Omit `--save-report` for repeat checks because the first summary is preserved.

Creation failures carry a fixed label and, when available, the HTTP status. AMP can return an unsuccessful action over HTTP 200. The labels summarize the response without storing provider text.

| Label | Interpretation |
| --- | --- |
| `creation-admin-username`, `creation-admin-password` | AMP identified an administrator field. Check the request shape before changing permissions. |
| `creation-instance-limit` | The message explicitly reports a reached or exceeded instance limit. |
| `creation-license-missing`, `creation-license-rejected`, `creation-activation-failed` | The response describes a missing key, a rejected key or a failed activation. Check the deployment defaults in AMP. |
| `creation-license-reference` or historical `creation-license-or-limit` | The message referred to a license, activation or quota. Check the controller log for that time before drawing a conclusion. |
| `lab-creation-not-confirmed`, `template-assignment-not-confirmed` | ADS accepted the request but the expected manager did not appear. Reconcile the batch and inspect the controller log at the request timestamp. In containers, an advertised panel address might belong to the host instead of the container. |

Never put a license key into a report. The [live validation record](AMP_LIVE_VALIDATION.md#provisioning-diagnosis) explains the earlier attempts.
