# Release evidence and operating boundaries

Updated 2026-12-23. The TypeScript server includes regression coverage across all 16 architecture and safety areas (R01–R16), source-safe AMP provider error handling, Vite `^8.4.4` (`GHSA-p4f5-76q4-ffq7` resolved), 100% per-file V8 coverage across **63 workspace, 65 lab/operator/Docker and 15 optional bot files**, 100% Python branch coverage across both launchers, and 100% Windows Pester command coverage. Hosted CI on the public repository, container image publication and live modded staging acceptance remain external sign-off gates. The [local verification matrix](AMP_LIVE_VALIDATION.md#local-verification-matrix) records the exact offline results.

## December changes

| Area | Verification |
| --- | --- |
| Minecraft update checks | Mocked responses check the [Modrinth file update request](https://docs.modrinth.com/api/operations/getlatestversionfromhash/) and [project version filters](https://docs.modrinth.com/api/operations/getprojectversions/). The tests cover a missing hash, a provider failure, malformed metadata and incomparable versions within a batch. |
| Configuration | The MCP workflow previews, applies and inspects JSONC, YAML, TOML and additive INI settings, then rolls back through a fresh manager reading the saved history. Separate fixtures cover comments, byte-order marks and line endings. |
| Save recovery | Tests substitute a different valid archive and sidecar under the original name, check that the recorded action refuses it and verify preview behavior when the destination contains the archive. |
| Large saves | A 256 MiB V Rising fixture exercises streaming validation twice. Tests cover exact byte budgets, a small limit, concatenated gzip members, truncation and a damaged final trailer. |
| Staging | Both mounted and AMP FileManager CLI runs use a local HTTP fixture. Tests interrupt final cleanup, retry from a fresh process, reject a changed save path and reject a second replay. A real startup error cannot satisfy the planned-failure check. |
| Interrupted drill | With an empty report, `--pending` finds the correct action ID and verifies local archives. Both transports leave the fixture inventory and bytes unchanged and send zero requests during inspection. Tests distinguish absent history, incomplete capture, profile mismatch, substituted evidence and damaged archives. |
| Profile discovery | Explicit local file previews list proposed names. Tests cover invalid options, stale or locked profiles, an interrupted rename, preserved settings and an isolated demo fleet. |
| Protocol | The MCP SDK 2.5.0 client runs the stdio workflow twice, once pinned to `2026-07-28` and once with legacy `initialize`. Each run checks 26 tools, four static resources, four prompts, four skills, structured responses, progress, completion, elicitation, subscriptions, redaction, restore and rollback. A separate fixture sends discovery and legacy initialization on one pipe and calls the `get_history` alias. |
| Streamable HTTP | Web-standard requests use an in-memory verifier. Fixtures cover private cache lifetimes, SSE updates, scope challenges on canonical tools and aliases, routing headers, signed form retries, opt-in tracing, task ownership, expiry and cancellation. |
| Native AMP contracts | The coverage gate compares the export, generated table, SDK bindings, MCP operation names, access policy and [method reference](AMP_API_COVERAGE.md). Tests cover response decoding, request shapes, preview, confirmation, expiry without replay, overlapping mutations and history. |

The workspace build runs before the full test type check. The default suite uses temporary state, profiles and fixture credentials. Its AMP simulations and provider tests require no external accounts. Run `npm run verify:offline` after installing the locked dependencies. With network access, `npm run verify` also checks the core and optional bot lockfiles against the registry.

## Findings and remediation

| Finding | Implemented policy | Regression evidence |
| --- | --- | --- |
| R01: overlapping sync paths | Canonical, disjoint source/target checks before mutation; links rejected | sync-engine review regressions and MCP safety tests |
| R02: unsafe backup retention | Enumerated immediate-child archives, validated manifests, locked revalidation and preview | sync-engine review regressions/security tests |
| R03: structured config corruption | YAML document and JSONC token edits; parsed semantic preservation; duplicates rejected | config-review tests |
| R04: config injection | Unsafe keys, control characters, continuations and unsupported INI tuple values rejected before writes | config-review and MCP safety tests |
| R05: inconsistent locking | Shared instance identity and hierarchical local path leases; operation-owned nesting; no boolean bypass | cross-process and parent/child lease tests, MCP lifecycle admission tests |
| R06: quarantine scope | Shared exact journal recovery with hashes, collision checks and retained evidence | quarantine-recovery and adapter tests |
| R07: acceptance entry state | Quiesced snapshots before first start, session-wide leases, persisted recovery and verified final restoration | local/AMP CLI startup mutations, baseline-health failure, interrupted recovery and missing staging target |
| R08: permissive validation | Strict YAML/TOML parsers; ambiguous patches refused | config-review tests through library and MCP |
| R09: missing empty directories | v3 manifest directory inventory, archive verification and staged restoration | nested empty-directory and tampered-manifest tests; CLI acceptance |
| R10: plaintext configuration history | External-key encrypted snapshots; history/resources/results omit config values; explicit legacy migration | secret canaries, restart rollback, wrong-key refusal, dry-run and migration tests |
| R11: malformed AMP success | Endpoint-specific ActionResult/void/state/list contracts; invalid JSON rejected | AMP boundaries and bundled-spec contract tests |
| R12: unbounded inputs | Request/body deadlines, response/archive/log/config/probe/regex budgets | hung transport/body, oversized response/JAR/packet and log/regex tests |
| R13: recovery storage | Free-space preflight, pinned archives/artifacts, explicit preview/release/prune, bounded scratch/trial storage, remote sibling journal cleanup | ENOSPC, unresolved pins, local prune and remote retention tests |
| R14: publication gates | Reusable full verification matrix precedes publication; manifests use tested platform image digests | workflow regression; hosted execution still pending |
| R15: preflight drift | Shared profile/identity/path/probe checks used by doctor, deployment, runtime trials and acceptance | shared-preflight fixtures plus orchestration/CLI tests |
| R16: coupled policies and stale claims | Extracted coordination, preflight, recovery storage, quarantine recovery, encrypted snapshots, acceptance, HTTP budgets and response contracts; consolidated evidence here | common modules exercised across entry points; generated tool reference check |

## Live controller observations

In December 2026, an authorized HTTPS check reached an AMP 2.8.0.8 test controller. The [live checker](AMP_API_GUIDE.md#check-a-live-controller) distinguishes catalog matching from successful execution.

| Check | Observation |
| --- | --- |
| Public service | The AMP landing page returned HTTP 200. The SDK successfully called `Core/GetModuleInfo` and `Core/GetAPISpec`. The public module information did not establish the installed version. |
| Public catalog | The controller exposed 12 of the 179 bundled methods before login. The original declarations matched nine. Three observed changes affected the webhook arguments and the OpenID Connect `state` argument. With the dated signatures, all 12 visible methods and all 27 visible parameters matched. No webhook or OpenID Connect flow was triggered. |
| Full catalog requirement | `node scripts/amp-live.mjs --public --require-full-catalog` exited with status 1 and `incomplete-bundled-catalog`. The check executed two metadata methods and could not compare 167 hidden methods. |
| Authentication | A separate `Core/GetAuthenticationRequirements` request returned an empty list. AMP declined a password login. An approved service login subsequently succeeded at the controller. |
| Signed-in API | The [live validation record](AMP_LIVE_VALIDATION.md) documents 206 of 206 declarations and 347 of 347 parameters on 2.8.0.8. The SDK exercised 42 distinct controller operations successfully, including all 12 default reads and seven writes. A read-only check confirmed access to both stopped lab managers. Both temporary display labels were restored. A setting change on A interrupted the initial manager session. A fresh login restored the original value, and the complete check passed on B. An early status request returned HTTP 401 on an existing manager. Separate managed logins succeeded on both new managers. |
| Session format | The controller's API documentation specifies bearer authentication. The [AMP 2.6.2 release notes](https://discourse.cubecoders.com/t/amp-phobos-2-6-2-release-notes/28134) describe the older JSON session field as deprecated. Public metadata checks matched 12 methods and 27 parameters without opening a session. |
| Operational scope | [Log review](AMP_LIVE_VALIDATION.md#provisioning-diagnosis) confirmed administrator username errors with empty strings on December 12 and JSON null on December 13. With generated administrator values the controller accepted the request, then failed to bind the advertised private address. No manager appeared from that manual request. The Java template later created two new managers with controller-assigned bindings. |
| Disposable pair | Each Minecraft 2.8.0.10 manager matched 160 methods and 209 parameters. Each passed 89 methods including all six default reads. The [additional checks](AMP_LIVE_VALIDATION.md#additional-live-checks-on-december-14) verified interval details, settings refresh, store selection, a manifest download, a backup permission, deletion of a new local test backup and forced exit on a copy. Both also passed [all 12 schedule methods, folder upload, a historical audit query and two missing player lookups](AMP_LIVE_VALIDATION.md#schedule-and-upload-checks). Legacy append and sleep remain unverified. Both managers ended stopped. |
| Live saves | Both new official Minecraft Java 26.4 servers saved a test score. Each loaded the exact score after an AMP manager restart and again after a game restart. Both also started from locally archived and re-uploaded saves, returned the expected scores and stopped gracefully. The restored entry worlds matched all 52 file hashes and 34 directories. Status requests from the workstation timed out on both endpoints despite a listening port on the second manager. |

No controller address, instance identifiers, credentials, session material or raw service payloads are recorded here. Both [lab managers](AMP_LAB.md) passed deployment and rollback on fresh copies of the saved worlds with [stopped](AMP_LIVE_VALIDATION.md#live-deployment-and-rollback) and [running](AMP_LIVE_VALIDATION.md#deployment-with-a-running-entry) games. The [game acceptance drill](27_DEPLOYMENT_GUIDE.md#release-acceptance) still needs a representative modded deployment, a reachable game and a compatible client.

## Local verification

### MCP SDK 2.5.0 and the 2026-07-28 protocol

The [MCP 2.x guide](MCP_V2.md) describes the supported features and the operator setup. These checks ran on 2026-12-12 in the local working tree with fixture data. No hosted deployment, external OAuth provider or live controller was exercised for this migration.

| Check | Result |
| --- | --- |
| Windows, Node 22.23.4, 24.22.2 and 26.15.0 | `npm run verify:offline` passed on each version. Each run passed 2,022 tests in 94 files with two skips. |
| Linux, Node 24.24.0 Alpine | Docker validation passed 2,019 tests in 94 files with five skips. The stdio checks use an explicit progress token so a single buffered pipe read can contain all notifications and the final result. |
| Production image | The non-root runtime ran with networking disabled, without the MCP test client, SDK v1 or TypeScript source. Both stdio workflows passed. An in-process HTTP check completed a Tasks v2 read and listed all four skills. |
| Additional verification | The generated catalog matched 179 bundled methods and 285 parameter signatures. The checks included the four backup methods, the generated tool reference, a 128 MiB save round trip under a 64 MiB heap and syntax checks for 13 bot entry points and helpers. |

On 2026-12-23 this work was merged with the later adapter and error-handling fixes and checked again on Windows with Node 26.15.1. The workspace coverage run passed 5,647 tests with two skips and covered every line, branch, function and statement in 69 source files. Both stdio handshakes, the type check, the tool reference, the AMP contracts and the backup and transfer memory checks also passed. The hosted release run covers Windows and Linux on Node 22 and 24 and both container platforms.

The protocol tests distinguish completed tool errors from failed requests. They also verify that one interrupted registry request leaves a second read on the same adapter active. The HTTP verifier, target operator, OpenTelemetry provider and any network listener belong to the embedding application.

### Authenticated workflows and lab provisioning

Pre-publication integration checks verified interactive and [service login](AMP_API_GUIDE.md#use-an-approved-service-login), separate lab provisioning, bearer sessions and distinct counts for the default reads. All credentials, sessions and instances used for the following checks were synthetic.

| Check | Result |
| --- | --- |
| Session formats | All 179 exported methods and four backup operations ran through a loopback HTTP server in both bearer and legacy modes. Public calls and login sent no existing session. Compose selected bearer by default and accepted both explicit settings. |
| Windows terminal | A real terminal accepted two hidden inputs, preserved a leading zero, avoided echoing either value and signed out. The paired simulation completed one login and logout, verified restoration and stopped both new managers. It executed 25 distinct methods, including 12 of 12 default MCP reads. |
| Service login | A launcher supplied a test token for a temporary login with an empty password. Tests covered the controller check, pair workflow, doctor and acceptance commands. Missing tokens, inline tokens and conflicting login options failed before contact. Reports omitted the token. |
| Refusals | The fixtures covered invalid input, redirect refusal, denied calls, changed declarations, unavailable reads, ambiguous targets, occupied names and ports, missing create confirmation, a changed identity, an active game, a file collision and corrupted contents. |
| Recovery | A separate staging simulation exercised a health check, interrupted cleanup and fresh-process recovery with two-factor prompts. Private login data was absent from the reports. |

**Isolated Windows verification (pre-publication baseline).** Isolated offline installations on Node 22, 24 and 26 verified `npm run verify:offline`, bundled method/parameter matching, MCP stdio workflows, 128 MiB save round trips under a 64 MiB heap, generated docs and bot syntax. Exact current-revision coverage counts are recorded in the [local verification matrix](AMP_LIVE_VALIDATION.md#local-verification-matrix). Hosted checks on the published revision remain an external gate.

### Live checker regression tests

The read-only checker was verified against isolated loopback fixtures exercising public and authenticated results, alternate signatures, incomplete catalogs, target selection, failure reporting, refused redirects, logout and omitted private values. A separate interactive Windows fixture received a synthetic password containing punctuation unchanged and confirmed that the prompt did not echo it. No real account was used for that fixture.

### Native AMP contracts

The contract baseline is the [bundled export](../config/AMP_API_Spec.json) (Git blob `96401e4b3d1562a7df245160d78452da986e8212`).

| Check | Observed result |
| --- | --- |
| Windows, Node 22.23.4, 24.22.2 and 26.15.0 | Each `npm run verify:offline` run passed 1,950 tests in 90 files. The two Windows skips cover case-sensitive trusted roots and filenames Windows cannot represent. No native AMP test was skipped. |
| Contract comparison | `npm run coverage:amp` matched 179 of 179 methods and 285 of 285 parameter declarations. Tests also detected missing methods and changes to names, types, optional flags, enums and return signatures in alternate exports. |
| Trusted client | All 179 methods and four separate backup methods round-tripped through a local HTTP peer. Independent fixtures checked method names, target routing, request bodies, wrapped responses and failure cases. |
| MCP | All 183 parameter schemas compiled and all methods previewed locally. A compiled stdio server with explicit grants sent 149 bundled operations and four backup calls to a local peer. Its history recorded 102 writes. It refused execution of all 30 client-only methods without sending a request for them. |
| Operator instructions | Both [guide](AMP_API_GUIDE.md) TypeScript examples compiled. The JSON catalog and preview calls completed with empty history. The documented command compared the saved export in JSON mode. |
| Packaging | The production dependency graph resolved and all 11 compiled workspaces imported. Optional bot import checks passed on Node 22, 24 and 26. Compose rendered the default empty grant list and two exact read grants with no controller settings. |

All controller responses were synthetic. No live service, login, user profile, game files or production data were used. Native API coverage counts methods in the selected export. It does not certify game adapters, client compatibility, unspecified class members, installed plugins or production access. A different export can be [compared locally](AMP_API_GUIDE.md#check-coverage-offline). Hosted jobs, image builds, fresh registry audits and live acceptance remain separate release checks.

### Earlier December verification

Pre-publication baseline checks verified Windows Node 22/24/26 offline runs, optional bot imports, production-only dependency installs (`npm ci --omit=dev`), and Compose configuration validation. The release pipeline must verify the exact published revision.

| Check | Result |
| --- | --- |
| Windows, Node 22.23.4, 24.22.2 and 26.15.0 | `npm run verify:offline` passed separately on all three versions. Each run passed all 85 test files with 1,200 tests and two platform skips. |
| Optional bot | `npm run test:imports --prefix mineflayer-bot` passed on all three versions after a cached installation. Imports, authentication client construction, recipes and UUID checks used no live connections. |
| Production dependency install | A separate Node 24 installation used the lockfile and workspace package manifests with `npm ci --offline --omit=dev --ignore-scripts --no-audit --no-fund --no-bin-links`. It installed 111 packages. The dependency tree and all 11 workspace imports resolved locally without Vite, Vitest or TypeScript. |
| Compiled runtime | The production installation ran the MCP stdio workflow and the memory-limited backup check with compiled JavaScript, runtime scripts and example configurations. The read-only pending-drill check distinguished a missing journal, a valid capture and a damaged archive without credentials. |
| Containers | Compose configuration passed with an empty env file. The Docker daemon was unavailable. No December image, Linux runtime or ARM64 emulation result is claimed here. |

Every successful `verify:offline` run builds the 11 workspaces, type-checks the tests, runs Vitest, compares the generated tool reference, exercises the compiled stdio server, backs up and restores 128 MiB under a 64 MiB V8 heap limit and checks the syntax of 13 optional bot files. Windows skips two cases that depend on case-sensitive trusted roots and filenames that Windows cannot represent.

The original dependency review found two advisories in the root tree (`tar` and `cross-spawn`), and a subsequent December 2026 check flagged `vite` 8.3.5 (`GHSA-p4f5-76q4-ffq7`). After updating to `vite` `^8.4.4`, both root and optional-bot `npm audit` checks returned zero reported advisories on 2026-12-21. Repeat both audits on the exact release revision in hosted CI. The optional legacy Forge dependency still brings deprecated `core-js` 1.x.

The first local checks exposed implicit loading of a local instance export during server construction. Ordinary startup and demo mode now skip that file. File-based discovery requires `--instances-file`. The explicit `--health` command still reads the local inventory. No live AMP controller, real game server or authenticated player was used in those offline tests.

## Historical verification from November

The following measurements and image identifiers describe the earlier 2026-11-04 build. They do not establish Linux or container coverage for the December work.

| Environment | Evidence |
| --- | --- |
| Windows host, Node 26.13.0 | Full `npm run verify`: 283 tests in 27 files, docs/protocol/memory checks and both audits passed |
| Linux/amd64, Node 22.22.1 | Clean Docker validation build: 283 tests, docs/protocol/memory checks passed |
| Linux/amd64, Node 24.22.2 | Clean Docker validation build: 283 tests, docs/protocol/memory checks passed |
| Windows Node 22.23.4 and 24.22.2 | Full `npm run verify` passed independently on both: all 283 tests and supporting checks |
| Production container with optional bots, Linux/amd64 | Build, actual MCP stdio and bot import/auth-construction checks passed; non-root `node` user verified; Compose config passed |
| Linux/arm64 | Hosted QEMU execution pending; local host previously rejected execution |

Both root and optional-bot dependency audits reported zero advisories during these runs. Validation images are local tags `amp-manager:all-findings-node22` and `amp-manager:all-findings-node24`; the production image with optional bots is `amp-manager:all-findings-bots` (`sha256:4ccec25aa9b392dd435c81b739dbb7a40f704932f6854c264945ff800d0b96ce`). `git diff --check` passes. The read-only doctor still reports missing AMP credentials, unset explicit transport and a missing staging directory in the existing private profile; no lifecycle calls were made.

## Supported scope

| Game family | Adapter coverage | Update check boundary |
| --- | --- | --- |
| `minecraft` | Java and Bedrock server identification. Java archive metadata includes Fabric, Quilt, Forge, NeoForge and plugin descriptors. | Modrinth lookups use available identities and compatibility filters. A metadata match cannot establish that a modded client will join. |
| `steam-ue` | SteamCMD and Unreal Engine games, including ARK and Palworld. | Steam Workshop checks require numeric item IDs. A loose package name is insufficient. |
| `bepinex` | Unity plugins, including Valheim and V Rising. | Thunderstore checks require a matching package. Private or unmatched plugins can remain unknown. |
| `source-zomboid` | Source, Project Zomboid and Rust. | Workshop items and uMod metadata for Oxide or Carbon. Standalone SourceMod plugins have no configured registry. |
| `generic-amp` | Fallback for other AMP modules. | No update provider. A nonempty update check returns an unsupported-operation error. |

Local/mounted and AMP FileManager directory deployment are implemented. Managers coordinating the same instance must share the same persistent `AMP_STATE_DIR`. Leases coordinate participating managers on that host/shared filesystem; they cannot prevent an external AMP operator or game process from writing. Lifecycle access uses the profile's configured AMP identity. Direct low-level client calls are not a substitute for orchestration admission.

Backup v3 preserves file bytes and relative directory structure, including empty directories. It does not promise ownership, ACLs, timestamps, hard links or platform-specific attributes. Links and special files are rejected. v2 archives remain readable with their original file-only limitations; bounded legacy JSON bundles remain supported.

Configuration editing supports the [documented parser subset](27_DEPLOYMENT_GUIDE.md#configuration-edits), including simple XML and Lua settings. JSON/JSONC roots must be objects and YAML roots mappings. Duplicate keys, unsafe properties continuations, ambiguous TOML edits and unsupported INI tuple values require manual editing.

Runtime bisection requires disposable local/mounted staging. SFTP, remote-only runtime bisection, universal game/mod compatibility and modern Forge/NeoForge bot certification are outside the supported scope. TCP health establishes reachability only; use the appropriate game protocol and actual save/client checks for deployment acceptance.

## State, secrets and recovery

Set `AMP_STATE_DIR` to private persistent storage. All participating managers must use it for the instance and path registry, history pins and artifact inventory. Keep the state directory, backup sidecars, journals and encryption key across upgrades.

Persistent config rollback requires an external `AMP_CREDENTIALS_SECRET`. Store and back up that key separately from ciphertext/state. Losing it makes encrypted rollback snapshots unrecoverable. A dry-run patch returns changed key names and validation; it stores no config snapshot or values. Suggested follow-up arguments omit update values, and parser diagnostics are withheld from patch responses because they can quote secret-bearing lines. Existing plaintext history is redacted in public views, but requires migration to remove plaintext on disk:

```sh
node --env-file=/private/amp.env scripts/migrate-history.mjs --history /private/state/action-history.json
```

With the key supplied, ledger loading also performs migration. Verify rollback with the configured key before retiring separately retained legacy history backups. Old copies outside this history file are not erased by migration.

After an interrupted mutation, inspect the journal, registry owner/token/PID and corresponding sibling `.amp-operation.lock` files. Confirm every owner has stopped and quiesce the instance. Remove only the reviewed stale sibling leases. Registry entries whose sibling lease was explicitly removed are reconciled on the next acquisition. A stale `operation-locks/.gate` requires the same owner inspection before removal. There is no automatic PID/age-based takeover.

For an acceptance session, its report and `acceptance-history.json` are stored in the profile's `localBackupDir`. Retry persisted cleanup after reviewing the retained leases:

```sh
node --env-file=/private/amp.env scripts/acceptance.mjs --profile staging --execute --recover acceptance-ACTION-ID
```

Normal acceptance snapshots staging, mods and saves while stopped before any start. Initially stopped targets are restored before reporting success. For an initially running game, the guarantee is the quiesced snapshot verified before restarting; normal gameplay can change it afterward. Any cleanup/health failure fails the report and retains recovery evidence/leases. Entry-capture failures precede deployment and do not provide a complete snapshot to replay automatically.

## Storage lifecycle and budgets

Backups and extracted copies require free local space plus a 64 MiB reserve. Pending/failed recovery records pin their referenced archives and owner artifacts. Successful actions with rollback evidence remain pinned until explicitly released; verified rolled-back actions release their pins. Archive retention honors these pins. Cleanup and pin changes share an exclusive lease.

Local cleanup only considers registered artifacts strictly inside the explicitly provided root. It defaults to a preview and a seven-day minimum age. Review the exact paths and byte estimate before executing. Releasing an action relinquishes its rollback retention guarantee:

```sh
node scripts/recovery-storage.mjs --root /private/recovery --days 7
node scripts/recovery-storage.mjs --root /private/recovery --days 7 --execute --release-action COMPLETED-ACTION-ID
```

Run without `--release-action` to prune already unpinned evidence. Current targets and unregistered directories are never inferred as cleanup candidates. Ordinary archive retention and artifact cleanup are separate operations. Runtime bisection discards replaced per-trial copies only after its entry snapshots are safely retained.

AMP cleanup requires the matching profile/history and a stopped instance for execution. It only trashes recorded staged/previous/failed siblings of configured mods/save targets:

```sh
node --env-file=/private/amp.env scripts/remote-recovery-storage.mjs --profile staging --history /private/recovery/acceptance-history.json --days 7
node --env-file=/private/amp.env scripts/remote-recovery-storage.mjs --profile staging --history /private/recovery/acceptance-history.json --days 7 --execute --release-action COMPLETED-ACTION-ID
```

Trashing is not physical space reclamation. Review and purge only the corresponding AMP trash bins through AMP. This command never empties unrelated bins. AMP does not expose trustworthy free capacity through the used API: verify remote free space separately. `AMP_REMOTE_WORKING_BYTES` caps the deployment estimate (default 100 GiB), not actual remote disk usage.

Other defaults: HTTP requests include response consumption in a 15-second deadline; AMP bodies are capped at 32 MiB and provider bodies at 8 MiB. JARs are capped at 128 MiB compressed, 20,000 entries, 16 MiB per inflated entry and 128 MiB aggregate inflation. Config/full log inputs are capped at 8 MiB; file log queries use a bounded tail. Minecraft status packets are capped at 1 MiB. Alert matching allows at most 32 patterns of 256 characters and rejects grouping, alternation and repetition operators. Remote enumeration/transfer is capped at 100,000 files/directories and 100 GiB; directory depth is bounded. Budget errors fail explicitly.

## External release gates

1. When authorized for live testing, select an explicitly disposable staging profile and provide credentials through the launcher or a private env file. Keep production profiles and saves separate.
2. Run doctor, then acceptance against that target; load a representative real save and verify the actual game protocol. Test the required authenticated client/loader combination separately if bots are needed. Retain the report and recovery drill evidence.
3. Run the full GitHub matrix on the exact release revision: Windows/Linux Node 22/24, AMD64/ARM64 runtime protocol, optional bot imports and dependency audits. The workflow now gates publication, but configuring it is not execution evidence. Branch protection remains an external repository setting.
4. Review the release commit and platform digests recorded by publishing. No publish, push or production deployment was performed in this remediation session.

Do not infer production certification from a passed mock/loopback fixture or from a configured workflow.
