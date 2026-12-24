# Deployment, migration and recovery

See [current release evidence](RELEASE_EVIDENCE.md) for remediation status, supported scope, encryption migration, cleanup commands and outstanding environment gates.

## Runtime setup

Use Node.js 24 LTS. Run `npm ci` to install dependencies and `npm run verify:offline` to exercise the local checks. Launch `node packages/mcp-server/dist/index.js` from your MCP client over stdio. The application reads environment variables from its parent. To load an env file explicitly, put Node's `--env-file=/absolute/path/.env.mcp` before the script argument.

After upgrading, restart the MCP process in the host. See the [MCP 2.x guide](MCP_V2.md) for discovery, subscriptions, task lifetimes, optional tracing and the library-only HTTP adapter. The image launches stdio and requires no inbound port.

Set `AMP_API_URL` and `AMP_USERNAME` for fleet operations. Supply one of `AMP_PASSWORD` or `AMP_SERVICE_LOGIN_TOKEN` through the launcher. A service token must be the UUID alone. Use verified HTTPS outside loopback fixtures. Bearer header sessions are the default; set `AMP_SESSION_TRANSPORT=legacy-body` only for older controllers that require the deprecated JSON `SESSIONID` body field. The MCP server, Compose and the remote recovery storage command accept the same environment. The [diagnostic commands](AMP_API_GUIDE.md#use-an-approved-service-login) require an explicit `--service-login` for live service checks.

Set `AMP_STATE_DIR` to persistent writable storage. Its default is `~/.amp-manager`. Restrict permissions to the account running the manager. In containers this directory is `/data`. Persist it with a volume. No HTTP port needs to be published.

Paths the manager writes to must not pass through a symbolic link or junction, so that a managed tree cannot redirect a write. Links at or above the home directory, the temporary directory and `AMP_STATE_DIR` are part of the host layout and are accepted (for example `/var` and `/tmp` on macOS, or a relocated home). If server files live behind another operator-controlled link, such as a data volume mounted through a symlink, list that directory in `AMP_TRUSTED_ROOTS` (separated by `:` on Linux/macOS, `;` on Windows). Everything below a trusted root is still checked strictly.

Use `config/server_profiles.example.json` for mounted paths or `config/server_profiles.remote.example.json` for AMP FileManager. Save your private file outside version control and set `AMP_PROFILES_PATH` to its location. Configure `transport` explicitly.

### Native API access

Use `amp_api_catalog` to inspect the [local operation matrix](AMP_API_COVERAGE.md). The launcher can grant individual native operations through `AMP_NATIVE_OPERATIONS`. Keep this list empty unless additional access is needed. `amp_api_call` previews by default and requires separate confirmation for writes. A native mutation does not take a recovery snapshot. Review the [native API guide](AMP_API_GUIDE.md) before granting access.

Before a drill, use the [read-only live API check](AMP_API_GUIDE.md#check-a-live-controller) with an authorized account. Verify the selected instance separately and review any contract differences. This check does not establish that a deployment or restore will succeed.

### Preview profile discovery

To preview a local snapshot, supply the instance file and set `AMP_API_URL` to the controller that owns those instances. The file-based preview needs no network connection.

```sh
node packages/mcp-server/dist/index.js --discover --dry-run --instances-file=/private/AMP_Instances.json
```

Review `planned.create` and `planned.update`. Remove `--dry-run` to save that merge. Bare `--instances-file` selects the default `config/AMP_Instances.json`. Omitting the option entirely queries the live controller and requires credentials. A named file that cannot be read fails discovery.

New profiles start disabled. Set paths, purpose and transport before enabling them. Existing profiles keep their deployment settings. A save uses a file lock and atomic replacement. If the file changed since it was loaded, reopen it and repeat the preview before saving.

## Upgrade from earlier installations

Before upgrading an installation from earlier pre-publication builds, apply these required configuration changes:

1. **Supply `AMP_CREDENTIALS_SECRET` and re-enter saved credentials:** Machine-derived vault keys are removed. Generate a random secret outside `AMP_STATE_DIR`, set `AMP_CREDENTIALS_SECRET`, and re-enter stored vault entries. To migrate legacy plaintext configuration snapshots in `action-history.json`, run:

   ```sh
   node --env-file=/private/amp.env scripts/migrate-history.mjs --history /private/state/action-history.json
   ```

2. **Check AMP session transport:** Bearer header authentication is now the default (`AMP_SESSION_TRANSPORT=bearer`). If your controller only accepts the deprecated JSON `SESSIONID` field, set `AMP_SESSION_TRANSPORT=legacy-body`.
3. **Add explicit `transport` to deployment profiles:** Every profile used with `deploy_pipeline` must explicitly declare `"transport": "local"` or `"transport": "amp"`.
4. **Update Docker Compose volume mounts:** Replace legacy `./mods` and `./logs` bind mounts with `./workspace` mounted at `/workspace` and a persistent `amp-state` volume mounted at `/data`.

## Deployment behavior

1. Validate the enabled profile, explicit local transport, disjoint paths, configs and current instance state. Acquire locks.
2. Inspect staging conflicts.
3. Optionally resolve conflicts, retaining a verified staging snapshot first. Unresolved blocking conflicts abort.
4. Stop the AMP instance and poll until Stopped. Failed stop aborts before target sync or save backup.
5. Capture and verify disk snapshots of mods and configured saves while the game is stopped. Persist recovery references.
6. Sync files. Failed uploads prevent orphan deletion. Mutation intent is persisted before synchronization.
7. If initially running, start and poll Ready, then retry the configured game probe until the readiness deadline. Initially stopped instances remain stopped, with no fabricated online result.

The default readiness deadline is 120 seconds with 1-second polling. Library callers can set `readinessTimeoutMs` and `pollIntervalMs`. Live deployment using only filesystem paths cannot stop an external game process; the operator must quiesce it first. AMP transport uses the remote deployment sequence described below.

`sync_files` supports local/mounted paths and explicit AMP FileManager selection. It is not an atomic remote deployment. Use a staging instance and a backup before a standalone remote sync. Never use local filesystem paths as guesses for an AMP server path.

## Recovery after a failure or interrupted process

Read `get_action_history` or the private `action-history.json` under `AMP_STATE_DIR`. Deployment records include original running state, stage, target paths, snapshot manifests and mutation flags. Do not assume a pending action completed.

1. Confirm the owner PID in each `.amp-operation.lock` file is no longer operating on the target.
2. Stop the affected instance and verify it is stopped before restoration.
3. Inspect the deployment recovery records and verify each recorded archive with `verifyBackupIntegrity` or `restore_save` with `dryRun: true`.
4. After confirming no active owner, remove only the matching stale lock files. Restore each mutated target from its corresponding snapshot. A target that did not previously exist should be moved aside for inspection.
5. Check the retained `.previous-*` targets and `.amp-restore-*` directories if interruption occurred during replacement. Never delete the only surviving copy.
6. Start only if the original instance was running, verify AMP Ready and game health, then retain or prune recovery artifacts according to your own retention policy.

Recovery failures are reported as failures and leave locks in place. There is no automatic stale-lock removal or automatic restart-time replay. Bisection sessions use unique sibling `.bisect-*` directories with a `recovery.json` manifest; restore the listed files before resolving their lock. The old `.bisect-disabled` directory is never used or deleted.

### What `rollback_action` restores for a deployment

The scope depends on how the deployment ended, for local and AMP deployments alike:

- **Completed.** Only the mods directory is put back. The save/world is left as it is now, because restoring it would discard everything played since the deployment. `rollback_action` has no option to restore it.
- **Interrupted or failed.** Every target the deployment had started to change is returned to its pre-deployment state. That can include the save/world and the local staging directory. A rollback that was itself interrupted resumes with the scope it recorded.

A dry run (`dryRun: true`) states which of these applies and names the targets.

To return the world of a completed **local or mounted** deployment as well, stop the instance and call `restore_save` with the save archive recorded in the deployment's recovery list, `dryRun: true` first. The replaced world is retained as `<target>.previous-<uuid>`, but play since the deployment is gone from the live world.

`restore_save` works on local or mounted paths only. It cannot restore a directory inside an AMP instance, and a local path must never be guessed for one. Returning the world of a completed **AMP** deployment is an operator-led recovery with the instance stopped, from the retained remote `<target>.previous-<id>` sibling or from the local archive under `localBackupDir`. The manager does not automate it, and the procedure has not been verified against a live controller.

Successful restores retain the old destination as `<target>.previous-<uuid>`. Review and explicitly prune those directories after validating recovery; they are not removed by archive retention. Rename-based replacement protects the old copy but is not a filesystem-wide transaction or a guarantee against disk failure.

## Configuration edits

Use `inspect_config` to confirm the format and key path. Submit `patch_config` with `dryRun: true` and review validation before applying the same updates. The preview contains key names and validation results. Keep the original update values available for the real request. Back up `AMP_CREDENTIALS_SECRET` separately from the state directory for encrypted rollback.

| Format | Supported edits and limits |
| --- | --- |
| JSON and JSONC | Use an object root. Existing token edits preserve surrounding comments. A new JSON file starts from an empty object. An existing empty or malformed file must be repaired first. |
| YAML | Use a mapping root. Edits to ordinary scalars retain surrounding spacing and comments. New keys, collection changes and block scalars can cause the YAML writer to reformat other lines. |
| TOML | Use `server.port` to address a key under `[server]`. A bare key addresses the root. For `[[mods]]`, use `mods.1.enabled` for the second entry. Ambiguous edits fail. |
| INI and properties | Use `ServerSettings.+Mods` with a list to replace repeated `+Mods=` entries in that INI section. Mixed operators for the same key require manual editing. Avoid multiline properties and ambiguous continuations. |
| XML and Lua | XML edits cover supported scalar elements and property tags. Lua edits cover simple settings tables and identifier paths. Complex documents, expressions and scripts need manual review. |

## Backup compatibility and limits

New `.tar.gz` archives are gzip-compressed tar files with a `.manifest.json` sidecar (`archiveFormat: tar-gzip-v3`, including nested empty directories). Transfer both files together. The default limit is 1,000,000 combined file and directory entries and 100 GiB of uncompressed data. Library callers can lower these limits through `SaveBackupManager` options. Keep enough disk space for the archive, extraction and the previous target. v2 archives retain their file-only guarantees. Backups omit ownership, ACLs and platform-specific attributes.

`restore_save` checks the archive selected by the caller. Preview with `dryRun: true` and use a target outside the backup location. Rolling back a `backup_save` action also compares the selected archive to the original action's digest and metadata when available. A different valid backup cannot stand in for that recorded action.

Archive retention (`SaveBackupManager.applyRetentionPolicy`) is a library call; the manager's tools and deployments never run it. Its `maxCount` applies to every backup in the directory whichever world it came from, so give each world its own backup directory, or the world backed up more often pushes the other's backups out. It qualifies a backup by its manifest and the presence of the archive file without hashing the archive: verify the archives you intend to rely on (`verifyBackupIntegrity`, or `restore_save` with `dryRun: true`) before pruning.

Legacy `amp-save-bundle-v1` JSON/gzip archives remain readable up to 64 MiB compressed and decompressed. Larger legacy archives need an offline migration with adequate memory. Restore verifies checksums and safe paths even for legacy bundles. Links, devices, traversal, duplicate names and unsafe Windows path components are rejected. `verifyFirst: false` and `cleanTarget: false` are rejected; use a separate target for a merge workflow.

## Credentials

Persistent configuration snapshots require `AMP_CREDENTIALS_SECRET`; history stores opaque snapshot IDs instead of plaintext values. `CredentialVault` requires an explicit `secretKey` or `AMP_CREDENTIALS_SECRET`. Use a randomly generated secret held separately from encrypted credential files. Existing machine-derived vaults must be re-entered with the new secret; do not overwrite your only existing credential copy before confirming access. There is no silent legacy decryption fallback.

## Containers

`docker build --target runtime -t amp-manager:local .` builds the core runtime. `docker compose run --rm -T mcp-server` starts the stdio service using environment values from the shell or Compose `.env`. The sample mounts `./workspace` at `/workspace` and a named state volume at `/data`; grant the non-root container user access to mounted files.

From the host checkout with development dependencies installed, run `node scripts/mcp-smoke.mjs --docker amp-manager:local`. It starts isolated containers for `2026-07-28` discovery and legacy initialization. Both runs check tool calls, resource reads, prompt rendering, validation, missing-AMP errors and save recovery. No HTTP port or AMP credentials are needed.

The optional `with-bots` target installs a separately locked Mineflayer tree. Its uuid override pins the compatible CommonJS 11.1.1 release to remove inherited security advisories; import checks cover Mineflayer, legacy Forge handshake loading and authentication-client construction. Actual Microsoft authentication and modern Forge/NeoForge support are not certified by import tests.

## AMP directory deployment

Use `config/server_profiles.remote.example.json` as the starting point. Set `transport: "amp"`, an existing AMP instance ID, its controller API URL, local staging and backup directories, and AMP virtual directories such as `mods` and `world`. Targets must already exist and be disjoint directories. The profile URL must match the connected client. Remote individual-file save targets and SFTP are not supported; select the containing save directory.

The manager stops the instance, downloads and verifies mods/saves into local recovery archives, uploads replacements to unique remote siblings, verifies hashes, and renames the originals to `.previous-*` before installing replacements. World directories are cloned so that an unsuccessful start can restore the untouched original. No original directory is trashed. Blocking staging conflicts must be resolved first. Uploads/downloads use bounded chunks, reject truncation and enforce file/directory/byte limits.

All managers controlling the same AMP instance must share `AMP_STATE_DIR` and the same controller URL. Locks coordinate these managers, not external AMP users or game processes. During deployment, do not change the same instance through another controller. Each directory rename is separate; the journal supports recovery from interruption between renames, not an atomic multi-directory transaction.

For a completed or interrupted AMP deployment, use `rollback_action` with its deployment ID; what it restores is described under [What `rollback_action` restores for a deployment](#what-rollback_action-restores-for-a-deployment). For an interrupted operation, first stop the owning manager and follow the stale-lock procedure above. Recovery verifies the original files after restoring retained siblings. If originals have been manually removed, use the local archives for operator-led recovery. Recovery records contain no credential values. RCON probes use `rconPasswordEnv` to resolve their secret at runtime; keep the matching profile available when recovering.

## Actual runtime bisection

Use a disposable local/mounted staging profile with `purpose: "staging"`, explicit AMP instance, disjoint staging/mods/world/backup directories and a health probe. Production profiles and remote AMP-only paths are rejected for runtime bisection. Call `bisect_crashing_mods` with `mode: "runtime"`, `profileName`, matching staging `modsDir`, and a literal `crashSignature` copied from the failure being investigated.

A candidate-free control must first pass; keep mandatory base mods outside `candidateFiles` when needed. Each trial resets the captured save, installs the active candidate subset, starts AMP, watches fresh console entries and observes health. A stopped/failed process with the expected new signature is a reproduced crash. A timeout or unrelated crash is inconclusive. Passing requires stable health over the observation period (default 15 seconds within a 120-second startup deadline). All candidates, original server files and original running/stopped state are restored on completion. Recovery failures retain locks and archives.

This identifies a reproducible single-candidate failure when possible. Interactions, nondeterministic crashes and missing dependencies can remain inconclusive. A filename hint alone is never runtime evidence.

## Release acceptance

Only use a disposable staging instance with authorization to stop the game and replace files. For a local check, run `npm run doctor -- --profile staging --acceptance`. It checks local paths and configuration, the presence of controller settings, and a game probe. A staging drill requires an explicit `localBackupDir` on either transport. `AMP_REMOTE_WORKING_BYTES`, if set for AMP transport, must be a positive integer. The doctor does not measure free space on the controller.

For an authorized live check, load credentials through the launcher environment or an explicit env file. The first command below queries AMP status. The second runs the destructive drill.

```sh
node --env-file=/private/amp.env scripts/doctor.mjs --profile staging --acceptance --live
node --env-file=/private/amp.env scripts/acceptance.mjs --profile staging --execute
```

For an interactive account, set `AMP_API_URL` and `AMP_USERNAME` and append `--prompt --two-factor` to each live command, including an authorized recovery. You can omit `AMP_PASSWORD` and the env file when the other settings are already in the launcher. Enter a password and a current numeric authenticator code at the [hidden prompts](AMP_API_GUIDE.md#check-a-live-controller). Each command uses one temporary login over verified HTTPS or a loopback fixture, refuses redirects and attempts logout on exit. An expired session requires a fresh sign-in. Inspect the journal before attempting recovery. Local inspection with `--pending` never accepts sign-in options.

The drill locks the instance and local paths, stops the game and captures staging, mods and saves before the first start. It checks baseline health, deploys, then runs a second deployment with an injected health failure. The report requires evidence that the planned failure occurred and rollback succeeded. A real startup failure fails the drill. Cleanup verifies files and empty directories before returning the game to its original running or stopped state. An initially crashed game returns to a stopped state. Normal game writes after resuming are outside the byte-identity guarantee.

Keep the JSON report, `acceptance-history.json` and archives in `localBackupDir`. To choose a report path, use `--report <new-file>` outside the managed game directories and recovery metadata. The command reserves a new file before stopping the game and refuses existing paths.

### Find an interrupted drill

If the process exited before completing its report, use the same staging profile and original backup directory to inspect the local journal.

```sh
npm run acceptance -- --profile staging --pending
```

This reads `acceptance-history.json` and verifies local snapshots for pending drills on the selected controller and instance. It works without AMP credentials and leaves locks, recovery records and reports alone. Use `--pending` only with `--profile`. A missing journal returns `historyFound: false` and a nonzero exit code. An existing journal with no matching drill returns an empty `pending` list.

| `localEvidence` | Meaning |
| --- | --- |
| `verified` | The captured target list and local archives match the journal. The game and remote directories still require separate checks. |
| `incomplete` | The drill stopped before recording a complete capture. Preserve all evidence for manual review. |
| `profile_mismatch` | The selected profile differs from the recorded targets or settings. Check the original profile. |
| `invalid` | The record or an archive failed verification. Preserve the journal, sidecars and all copies for review. |

An incomplete, mismatched or invalid result returns a nonzero exit code. A pending drill may still be running. Check that the owner has exited before following the [stale lock procedure](#recovery-after-a-failure-or-interrupted-process). A new drill cannot replace a pending one.

### Retry cleanup

When authorized for recovery, use the action ID from the original report or the verified pending entry. The recovery command repeats the checks under the operation locks.

```sh
node --env-file=/private/amp.env scripts/acceptance.mjs --profile staging --execute --recover acceptance-ACTION-ID
```

Recovery checks the controller, instance ID, transport, game family, target directories and backup location. It verifies the recorded snapshots before stopping the instance. A changed profile, missing archive or incomplete capture requires operator review. Preserve the original journal. Use a fresh report path on every attempt. Keep `--bot` for a new drill.

For a player spawn check, install the bot with `npm ci --prefix mineflayer-bot` and add `--bot` to the staging command. Set `MC_AUTH` to `offline` or `microsoft` and supply `MC_BOT_USERNAME`. Set `MC_SERVER_PORT` to the game port when the probe uses a query or RCON port. With `MC_VERSION` set, run `node mineflayer-bot/acceptance.cjs --check-version` to check the installed libraries offline. Staging rejects unsupported explicit versions before contacting AMP or changing files. Leave `MC_VERSION` unset for automatic detection on vanilla. `MC_LOADER=forge-legacy` requires a supported 1.7–1.12 patch release. Modern Forge and NeoForge need a matching modded client. Microsoft authentication may require device authorization. Use `MC_AUTH_CACHE` for private storage. Acceptance requires a spawn event and a valid server position in the same world. Run `npm run test:protocol --prefix mineflayer-bot` to exercise the real client against a loopback fixture without an account or external network.

After building the workspaces, run `npm run test:staging --prefix mineflayer-bot` for two local staging drills with the real bot, a simulated AMP endpoint and synthetic files. Both cases verify the injected deployment failure, rollback, restored files and logout. The CLI writes one JSON report to stdout, including a `bot-spawn` result when it runs the bot. Bot output and any interactive prompts go to stderr.
