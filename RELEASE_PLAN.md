# Release readiness plan

## Development and verification summary

This plan tracks the TypeScript MCP monorepo verification milestones and remaining external acceptance work. See [release evidence](docs/RELEASE_EVIDENCE.md) for measured results and operating limits.

| Order | Work | Outcome |
| --- | --- | --- |
| 1 | Reproduce the candidate with isolated fixtures | The initial Node 24 run passed 1,100 tests. Updated tar and cross-spawn after the audit. Verified streaming capture, integrity checks and restoration under a bounded heap. |
| 2 | Check Minecraft update lookup against the Modrinth v2 API | Corrected SHA-512 requests, filters and fallback handling. Tested mixed success, unknown and error outcomes. |
| 3 | Complete common game configuration edits | Added TOML table insertions, targeted YAML edits and explicit additive INI lists. Verified JSONC and Minecraft parser consistency and recovery through a fresh manager. |
| 4 | Exercise interruption and recovery | Both transports pass loopback deployment, deliberate failure, interrupted cleanup and fresh-process recovery. Preview and execution check save identity and path overlap. Offline inspection finds a pending drill even if its report is empty. |
| 5 | Check operator workflows and repeat verification | Added isolated offline verification, test type checks, an MCP save round trip, profile merge previews and atomic profile publication. Updated setup, recovery and release instructions. |
| 6 | Cover the bundled AMP API | Added named methods and offline contract tests for 179 operations and 285 parameter declarations, plus four optional native backup methods. [The matrix](docs/AMP_API_COVERAGE.md) distinguishes 149 operations available through MCP under policy from 30 reserved for the trusted client. |
| 7 | Perform a read-only live comparison | The [public controller check](docs/RELEASE_EVIDENCE.md#live-controller-observations) exposed 12 methods. Added support for three revised signatures. The full catalog check correctly rejected the incomplete view. |
| 8 | Validate the signed-in controller | The [live AMP 2.8.0.8 record](docs/AMP_LIVE_VALIDATION.md) covers 206 signatures and 347 parameters. Added 27 methods and 12 revised signatures in total. The initial checks passed 40 controller methods, including all 12 default reads. Steps 38 and 55 raised the total to 42. |
| 9 | Exercise two disposable managers | Added [provisioning and reconciliation](docs/AMP_LAB.md) for manual and Java application creation. The controller accepted a manual request with generated administrator values. The container could not bind the advertised private address and the manager never appeared. The Java template successfully created both test managers. Each matched 160 methods and 209 parameters, restored the original test file and retained both files after a separate manager restart. Both ended stopped. |
| 10 | Reuse a service login and audit execution | Added a [Python launcher](docs/AMP_LAB.md#reuse-a-service-login) with process environment and optional Windows credential storage, service login support in the SDK and MCP server, separate manager sessions and [private report review](docs/AMP_API_GUIDE.md#check-coverage-offline). Acknowledgments alone cannot establish successful provisioning. |
| 11 | Validate manager coverage independently | Each disposable Minecraft 2.8.0.10 manager passed 27 methods across the first drill and a separate restart. The checker now waits for startup, validates a continuation and reviews both restart reports offline. |
| 12 | Verify storage and recovery | Both managers passed nine more methods for 36 of 160 each. The [storage drill](docs/AMP_LAB.md#verify-archives-and-local-backup-restoration) verified multipart writes, archive extraction and local backup restoration. Legacy append remains unverified. |
| 13 | Test a live game save | The [game checks](docs/AMP_LIVE_VALIDATION.md#live-minecraft-saves) installed Minecraft Java 26.4 and verified a scoreboard value across a manager restart and a game restart. Both games and managers stopped. The live total reached 48 of 160 on each manager. |
| 14 | Check game ports and the store | Both managers returned a matching game port and passed eight store reads. Each manager reached 57 of 160 methods. Workstation status requests timed out on both game ports. |
| 15 | Verify recovery of a playable world | Both [local archives](docs/AMP_LIVE_VALIDATION.md#recovery-of-both-saved-worlds) passed extraction, upload, live save load and score checks. Every original file hash and directory matched after rollback. |
| 16 | Validate maintenance and restart | Both [individual restarts](docs/AMP_LIVE_VALIDATION.md#maintenance-and-individual-manager-restarts) passed with observed downtime and fresh sign-in. Diagnostics, version refreshes and suspension checks brought each manager to 64 of 160 verified methods. |
| 17 | Verify individual controller changes | [Scoped settings and suspension](docs/AMP_LIVE_VALIDATION.md#individual-controller-changes) passed with read-back and recovery. The first setting change interrupted a manager session. The checker now signs out before controller changes and verifies the result through a fresh login. |
| 18 | Check client compatibility before a drill | The [offline bot check](docs/27_DEPLOYMENT_GUIDE.md#release-acceptance) recognizes supported patch versions and rejects Java 26.4 with the locked libraries. Staging checks an explicit bot version before contacting AMP. |
| 19 | Review the complete manager batch offline | One [offline command](docs/AMP_API_GUIDE.md#review-a-complete-manager-batch) verified both archives and 58 linked reports and journals, including an interrupted change and its recovery. |
| 20 | Verify a reversible local backup pin | Both [pin checks](docs/AMP_LIVE_VALIDATION.md#local-backup-pin-checks) restored the original state of the exact local backup used for the fixture restore. At that stage the review checked 60 reports against their journals and verified 65 of 160 methods on each manager. |
| 21 | Verify the bot acceptance signal | A [loopback protocol test](mineflayer-bot/protocol-smoke.cjs) caught a false pass when only a health update arrived. The bot now verifies a server position in the same world as the spawn. Six cases run in the optional bot container job. |
| 22 | Confirm staging reports and logout | [Two loopback drills](mineflayer-bot/staging-smoke.cjs) ran the complete CLI with a real bot. Successful and rejected spawns both produced one report, restored the fixture files, stopped the game and closed the AMP session. |
| 23 | Run live deployment and injected failure | The [two live drills](docs/AMP_LIVE_VALIDATION.md#live-deployment-and-rollback) used a separate copy of each world and an inert package. Both passed deployment, injected failure, rollback and cleanup. The reviewer checked both action histories and 14 additional archives. |
| 24 | Verify additional file operations | Both [transfer checks](docs/AMP_LIVE_VALIDATION.md#upload-recovery-exclusions-and-zip-downloads) confirmed lock release and resume, exclusion reversal and inline ZIP contents. At this stage, the review checked 68 journal and report pairs and confirmed 68 of 160 methods per manager. Steps 38 and 39 raised the total to 75. |
| 25 | Return a running game to play | The [running-game drill](docs/AMP_LIVE_VALIDATION.md#deployment-with-a-running-entry) on each slot verified the shutdown snapshot, deployment, rollback, final restart, five scores and restoration of every original file. Both managers ended stopped. |
| 26 | Close sessions on normal CLI exit | Seven [process tests](packages/mcp-server/test/cli-logout.test.ts) verify sign-out after discovery, normal EOF and an interrupted read. A preview makes zero requests. A failed logout preserves the command result and warns without printing the provider response. |
| 27 | Check one disposable manager through MCP | The [MCP check](docs/AMP_LAB.md#verify-a-manager-through-mcp) uses the verified pair and sends one manager lookup after a catalog check and preview. Local tests cover both slots, a mismatched identity and absent evidence. The [sign-in diagnostics](docs/AMP_API_GUIDE.md#use-an-approved-service-login) distinguish blocked requests, account locks and rate limiting. |
| 28 | Verify remote snapshots and staged directories | [Transfer tests](packages/sync-engine/test/amp-transfer-integrity.test.ts) cover duplicate names, malformed chunks, changes during download and missing empty directories. Upload verification compares file hashes and directory names. |
| 29 | Verify installation and rollback before restart | [Deployment](packages/orchestrator/test/release-readiness.test.ts) and [acceptance](packages/orchestrator/test/review-acceptance.test.ts) tests reproduce ignored moves and changed originals. The runner checks parent listings, compares installed content with staging and verifies the recovery copy before explicit rollback. |
| 30 | Preserve old files after an unverified sync | The [HTTP tests](packages/mcp-server/test/amp-sync.test.ts) exercise the MCP dispatcher and SDK on loopback. Incremental sync verifies changed files before cleanup and confirms each deletion. The response and action history report completed counts on apply and planned counts on preview. |
| 31 | Check incremental sync on the existing pair | Both [live sync drills](docs/AMP_LIVE_VALIDATION.md#live-incremental-sync) passed. Each verified the changed files, deletion, empty second plan, directory move, downloaded contents and original markers. The offline reviewer checked both journals. |
| 32 | Preserve edits made during a transfer | The [transfer tests](packages/sync-engine/test/amp-transfer-integrity.test.ts) and [HTTP checks](packages/mcp-server/test/amp-sync.test.ts) reproduced a same-length edit and colliding names. The runner rechecks a file's contents before removal. AMP preview and apply reject ambiguous sibling names unless the target already lists both. |
| 33 | Distinguish possible and explicit locks | Twelve new [controller CLI cases](packages/amp-client/test/live-cli.test.ts) cover provider wording that previously produced the same diagnosis. Reports keep only fixed labels and the HTTP status. Each refusal sent one request. |
| 34 | Check the effective heap for large AMP transfers | The [streaming test](scripts/amp-transfer-memory-smoke.mjs) and [save check](scripts/backup-memory-smoke.mjs) now verify a 64 MiB V8 heap limit. The transfer check runs through MCP, the SDK and a local HTTP peer. It verifies the final partial chunk, pre-deletion reads, second preview and download. Both checks are in `npm run verify:offline`. |
| 35 | Identify a service token bound to another address | Added regression cases covering service-token address restriction refusal labels (`login-token-address-mismatch`) and confirmed [MCP identity checks](docs/AMP_LIVE_VALIDATION.md#mcp-lookup-and-session-cleanup) on both lab slots. |
| 36 | Verify the updated runner on both managers | Four [fresh deployment and rollback drills](docs/AMP_LIVE_VALIDATION.md#live-verification-of-the-updated-deployment-runner) passed with 16 console score checks. The [numbered runs](docs/AMP_LAB.md#run-a-new-deployment-after-a-successful-drill) retained the earlier histories, original worlds and archives. Both games and managers stopped. |
| 37 | Verify Linux and Alpine runtimes | The [local matrix](docs/AMP_LIVE_VALIDATION.md#checks-on-the-updated-runner) passed the standard offline suite on Linux x64 with Node 22, 24 and 26. The Alpine x64 and emulated ARM64 runtimes passed MCP stdio and the optional bot checks against local peers. Full hosted image builds remain pending. |
| 38 | Verify manager settings, backups and controller labels | [Both managers](docs/AMP_LIVE_VALIDATION.md#additional-live-checks-on-december-14) passed interval lookup, settings refresh, filter restoration, a pinned file download and local backup checks. ADS confirmed and reversed each temporary label. |
| 39 | Verify recovery after a forced game exit | Both forced exits on restored copies passed. The [independent check](docs/AMP_LIVE_VALIDATION.md#sleep-and-retained-saves) confirmed 52 files, 34 directories, both backup records and idle ports. Sleep remains unverified. |
| 40 | Enforce source and HTTP coverage | The [new gate](docs/AMP_API_GUIDE.md#measure-amp-source-coverage) verified all lines, branches, functions and statements in the AMP client and native MCP modules. All 595 method and profile combinations passed loopback and MCP policy checks on both session formats. |
| 41 | Enforce coverage across the workspace | The [all-package gate](docs/AMP_LIVE_VALIDATION.md#workspace-source-coverage) reached 100% of lines, functions, branches and statements in every package source file on Windows and Linux. The focused commands remain available. |
| 42 | Measure commands and generated output | The [operator and bot checks](docs/AMP_API_GUIDE.md#measure-amp-source-coverage) require every file to reach 100% on all four V8 measures. New unreported source files and incomplete summaries fail the gate. The generators reproduce both the AMP contracts and MCP reference. |
| 43 | Check the optional launchers | The [launcher tests](docs/AMP_LAB.md#check-the-launchers-offline) reached 100% of Python statements and branches and all measured PowerShell commands using synthetic inputs. |
| 44 | Exercise the installed bot clients | The [protocol fixture](mineflayer-bot/protocol-smoke.cjs) exercises player login and diagnostics with the installed clients. The [staging checks](mineflayer-bot/staging-smoke.cjs) verify rollback and cleanup for a successful spawn and a rejected login. |
| 45 | Repeat verification across supported platforms | The [local verification matrix](docs/AMP_LIVE_VALIDATION.md#local-verification-matrix) records separate results for the committed code and the working copy with the pending MCP SDK changes. |
| 46 | Verify reversible schedule operations and folder upload | Both managers [passed ten more methods](docs/AMP_LIVE_VALIDATION.md#schedule-and-upload-checks). The scheduled waits stayed disabled, the original schedules survived restart and two reads confirmed each uploaded file. |
| 47 | Check a bounded audit query on each manager | Both managers returned empty pages at two historical cutoffs. No recent activity or shared audit data was requested. |
| 48 | Reproduce controller coverage in one review | The [batch option](docs/AMP_API_GUIDE.md#select-individual-reports) checked 172 reports in one command and reproduced all 42 recorded successes. |
| 49 | Check immediate execution using a saved score | Both managers advertised the required task. Five [simulated recoveries](packages/amp-client/test/lab-score-recovery.ts) passed. The [game exercise](docs/AMP_LAB.md#verify-a-scheduled-score-on-a-restored-copy) has no live result for an attached task. |
| 50 | Verify immediate execution on an empty interval | Both managers [confirmed a fresh execution time twice](docs/AMP_LIVE_VALIDATION.md#schedule-and-upload-checks), removed the interval and matched the original schedule. All 12 schedule methods have live results on both managers. |
| 51 | Verify the empty analytics result | Each manager returned a bare JSON null for two generated player names. The [paired check](docs/AMP_LAB.md#verify-schedule-changes-and-folder-uploads) stores no player details. Populated histories remain untested. |
| 52 | Verify missing game player IDs | Both managers returned explicit JSON null for two generated IDs each. The SDK now exposes this possibility in the return type of the in-game player lookup. |
| 53 | Check whether the legacy append requires an open upload | The manager acknowledged the write but the partial still held only the original bytes. This [diagnostic](docs/AMP_LAB.md#verify-archives-and-local-backup-restoration) earned no live success. |
| 54 | [Replay a complete saved review](docs/AMP_API_GUIDE.md#save-and-replay-a-verified-batch) | The batch proved 26 controller methods. Earlier reports added 15. Four replays matched the same 170 reports, 112 journals and 58 archives. Both full-live requirements still fail. |
| 55 | [Confirm permission on the stopped pair](docs/AMP_LAB.md#verify-access-to-a-stopped-manager) | The controller confirmed the current login's permission to manage each selected instance. The expanded review checked 166 batch reports and six earlier reports. It reproduced 42 controller methods and 89 per manager. |
| 56 | Exercise a [fresh Docker Desktop controller](docs/AMP_DOCKER_LAB.md) | Two isolated ADS 2.8.0.10 installations verified the same 126 of 206 methods. Both restored, logged out and cleaned up. The client now rejects HTTP 200 exception envelopes and malformed store pages. |
| 57 | Close audit, CI and 100% Docker lab coverage gates | Updated Vite to `^8.4.4` (`GHSA-p4f5-76q4-ffq7`, 0 advisories), fixed `api-coverage.test.ts`, expanded `test:lab-coverage` to 100% across all 65 operator/lab/Docker files, added 100% Python branch coverage for `amp-docker-runtime.py` under `shell: bash` in CI, and verified AMD64/ARM64 containers and Linux Node 24. |
| 58 | Remediate multi-provider audit blockers | Made `AmpApiError` source-safe by construction (`classifyLoginFailure`, closed `KNOWN_CREATION_FAILURES`, guarded `login()` JSON parsing, stripped session-only 401/403 body details), preserved local `amp_create_instance` GUID guidance, wired `publicErrorMessage` across MCP, sync, deployment, bisector, ledger, doctor and acceptance boundaries, and serialized in-process lab coverage fixtures with compound test budgets. |

### Remaining release work

The [live gap breakdown](docs/AMP_LIVE_VALIDATION.md#remaining-acceptance-work) lists the 164 original controller and 71 per-manager methods without confirmed success. Shared operations remain excluded there. The [isolated controller](docs/AMP_DOCKER_LAB.md#what-remains) has 80 methods left. The [remaining checks](docs/AMP_API_COVERAGE.md#remaining-docker-checks) list the prerequisites. The [licensed runner](docs/AMP_DOCKER_LAB.md#optional-minecraft-test-on-windows) still needs a live run with a runtime slot.

The [offline review](docs/AMP_API_GUIDE.md#review-a-complete-manager-batch) verified 114 matching report and journal pairs, two original world archives, eight staging histories and 56 additional archives. Preserve the evidence and use the next sequential number for any later authorized deployment drill. The full-live coverage gates remain open.

1. Validate manual provisioning on an isolated target with a known bindable address. Retain the successful template and manager evidence separately. The earlier template refusal did not establish a license limit.
2. Use the [staging drill](docs/27_DEPLOYMENT_GUIDE.md#release-acceptance) with a representative modded save, a compatible player client and a reachable game port. Verify plugin-specific fields, permissions, player spawn, loaded mods and rollback. Retain the evidence.
3. Review this branch separately and select an exact revision for the hosted Windows, Linux and container jobs. Run both registry audits on that revision.
4. Review results before approving a merge or publication. Review any proposed changes to backup retention, conflicting recovery pins or the scope of world recovery separately.

A completed deployment still rolls back mods only by default. Existing
retention rules and manual world recovery stay in place.

## November implementation record

The earlier heap results below used an old-generation limit. The [December memory checks](docs/AMP_LIVE_VALIDATION.md#large-transfers-with-a-measured-memory-limit) verify the effective heap limit directly.

**Historical implementation record:** the [current release evidence](docs/RELEASE_EVIDENCE.md) supersedes the counts and completion claims below. All 16 November review findings now have repository fixes; live staging acceptance and exact-revision hosted execution remain external gates.

This extends the completed audit remediation. A successful release requires executable evidence, including real staging acceptance; mocked API tests are not live certification.

| Work | Implementation | Acceptance |
| --- | --- | --- |
| AMP deployment | Bounded streaming downloads/uploads; verified local recovery archives; upload to isolated remote siblings, verify hashes, rename while stopped; retain original directories and durable recovery intent | Success, failed upload, failed rename, readiness failure, failed recovery and originally stopped instance tests |
| Runtime bisection | Explicit staging profile; local/mounted staging and target paths; actual AMP start/stop, expected crash signature, stable health observation; restore mods/save and original lifecycle state | Real runner tests distinguish matching crash, unrelated failure and timeout; failure-path recovery tests |
| Configuration and startup | Explicit staging purpose, profile examples, read-only environment/profile doctor, documented MCP launch | Missing prerequisites produce actionable errors without revealing secrets |
| Acceptance suite | Reusable profile-driven checks for live deployment, rollback, save restoration and optional bot login | Run against an explicitly selected disposable staging instance; save machine-readable evidence |
| Release builds | Windows/Linux regression and protocol checks, container build and ARM64 smoke where available | Local matrix/container evidence; GitHub CI pending until changes are published |
| Documentation | Generated schema reference and migration/runbook updates | Documentation check passes; completed and external checks recorded separately |

Keep existing user profiles, credentials, production servers and saves unchanged. Test writes belong on newly created disposable instances. Check the returned instance identities before running the staging drill.

### Implemented in November

- `RemoteDeployment` now supports AMP directory deployments with bounded streaming transfers, verified local archives, isolated remote uploads, retained originals, persisted rename intent and explicit journal recovery through `rollback_action`. It reconciles ambiguous rename/stop responses and retains evidence on recovery failure. Managers must share `AMP_STATE_DIR`; external AMP operators are outside that lock protocol.
- `AmpRuntimeBisector` provides actual AMP trials through `bisect_crashing_mods` runtime mode. It requires a disposable local/mounted staging profile, a passing candidate-free control, matching fresh crash evidence and stable health observations. It restores saves between trials and restores original targets/lifecycle afterward. Remote-only runtime bisection and multi-mod interaction diagnosis are not implemented.
- `npm run doctor -- --profile <name> [--live]` checks configuration and optionally reads AMP state. `npm run acceptance -- --profile <staging> --execute [--bot]` exercises deployment, injected failure, rollback and final cleanup, saving an evidence report.
- Bot acceptance requires actual spawn, explicit offline/Microsoft authentication and an explicit legacy Forge version when that loader is selected. Kicks do not count as success. Modern Forge/NeoForge requires a matching real modded client; no universal compatibility claim is made.
- Local and AMP profile examples, RCON secret environment references, generated tool documentation, setup/recovery instructions and container scripts are provided. CI tests AMD64 and emulated ARM64 containers; publishing is gated by both protocol checks.

### November verification

| Environment/check | Result |
| --- | --- |
| Windows Node 22 | 196 tests passed in 16 files |
| Windows Node 24 | 196 tests passed in 16 files |
| Windows current Node 26 | Build and all 196 tests passed |
| Linux/amd64 Node 22 container | Clean install/build, 196 tests, documentation, MCP stdio and 128 MiB/64 MiB heap backup check passed |
| Linux/amd64 Node 24 container | Same checks passed |
| Acceptance tooling | Both local and AMP modes passed real subprocess + HTTP loopback integration, including injected failure and original-state restoration |
| Core release container | Built; actual MCP protocol passed; non-root user and absence of Vitest verified |
| Optional bot container | Built and import/auth-construction/UUID checks passed |
| Dependencies | Root and optional bot audits both report 0 vulnerabilities at verification time |
| Compose, generated reference, whitespace | Configuration, documentation check and `git diff --check` passed |

The HTTP fixture is not a real AMP installation or game server. No live credentials were used and no production data was changed. Images are local tags `amp-manager:release` and `amp-manager:bots-release`; changes have not been published.

### External gates recorded in November

1. **Select/configure the disposable staging instance.** The read-only doctor found the legacy `staging` profile, but current AMP environment variables are absent, transport is unset, and its local staging directory is missing/inaccessible. Existing private profiles and env files were not overwritten. The requested target and credential-file location are still pending.
2. **Run live acceptance and load a representative real save.** Use the commands above with the chosen staging profile. A game protocol probe and optional authenticated player spawn provide stronger evidence than TCP alone. Review the generated report and retained originals before pruning recovery data.
3. **Run GitHub/ARM64 release gates.** The local Docker host rejected ARM64 execution with `exec format error`; no host-wide emulation changes were installed. CI and the publishing workflow now configure QEMU and require ARM64 protocol success. GitHub-hosted jobs have not been run for these unpublished changes.
4. **Certify the actual client/loader combination if bots are required.** Microsoft account authorization and real modded-client checks depend on the selected server/version. Import tests do not certify those integrations.

Repository implementation and local acceptance tooling are complete for these supported workflows. Production acceptance remains pending the concrete staging environment and release gates above.
