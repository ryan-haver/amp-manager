# AMP Manager

A TypeScript MCP server for CubeCoders AMP. It exposes 26 tools through **stdio** for fleet operations, local diagnostics, configuration changes, backups, file synchronization and deployment through local storage or AMP FileManager.

**Release status** is tracked in the [release readiness plan](RELEASE_PLAN.md) and [verification record](docs/RELEASE_EVIDENCE.md). Production sign-off still requires hosted CI on the published revision and acceptance on a disposable AMP instance with a representative modded save.

## Install and verify

Use Node.js 24 LTS (minimum 22.12). Install the locked dependencies once, then run the local checks.

```sh
npm ci
npm run verify:offline
```

`npm run verify:offline` builds all workspaces, runs fixture and loopback tests and enforces [100% per-file coverage](docs/AMP_API_GUIDE.md#measure-amp-source-coverage) for package, operator and bot code. It checks generated files and bot syntax, exercises MCP stdio and restores a 128 MiB save under a 64 MiB heap. It needs no controller, account or game server. Installing dependencies with `npm ci` can require registry access. With network access, `npm run verify` also audits both lockfiles.

See the [launcher tests](docs/AMP_LAB.md#check-the-launchers-offline) for both Python launchers (`amp-lab.py` and `amp-docker-runtime.py`) and PowerShell coverage, and the [optional client checks](docs/AMP_API_GUIDE.md#check-the-optional-minecraft-clients-locally) for Minecraft protocol tests.

## AMP API coverage

The [coverage matrix](docs/AMP_API_COVERAGE.md) covers 229 distinct SDK methods across the [179-method export](config/AMP_API_Spec.json), the controller and the Minecraft manager. The SDK retains four legacy backup helpers.

| AMP snapshot | Method signatures matched | Parameters matched | Successful live methods | Default reads passed |
| --- | ---: | ---: | ---: | ---: |
| Controller 2.8.0.8 | 206/206 | 347/347 | 42/206 | 12/12 |
| Minecraft 2.8.0.10, each of two managers | 160/160 | 209/209 | 89/160 | 6/6 |

[Live checks](docs/AMP_LIVE_VALIDATION.md) verified both restored Minecraft worlds after deployment, rollback and forced exits on copies. Both managers ended stopped. Full live coverage remains open. The lab excludes shared operations, game status requests from the workstation timed out and a modded player session still needs a matching client. See the [remaining checks](docs/AMP_LIVE_VALIDATION.md#remaining-acceptance-work).

- `amp_api_catalog` lists operations and gives the parameter schema and access rules for any method.
- `amp_api_call` validates requests locally by default. With suitable grants MCP can execute 166 controller methods and 127 Minecraft manager methods. The remaining 40 and 33 respectively require the trusted TypeScript client.
- After building, run `npm run coverage:amp` to check all three snapshots. Use `npm run coverage:amp -- --spec /private/controller-api.json` to check your own saved export offline. Installed versions and plugins can differ.

See the [native API guide](docs/AMP_API_GUIDE.md) for examples, grants and write confirmation. Use the managed deployment tools when you need recovery snapshots.

An [opt-in live check](docs/AMP_API_GUIDE.md#check-a-live-controller) compares the methods visible on an authorized controller and separately reports the calls executed. After setting `AMP_API_URL`, use `npm run test:amp-live -- --public` for anonymous metadata. For a two-factor account, set `AMP_USERNAME` and run `node scripts/amp-live.mjs --authenticated --prompt --two-factor --sample-running` to check the controller and up to two running managers without changing their files or lifecycle.

## Configure an MCP client

Build with `npm run build`, then configure your client to launch:

```json
{
  "mcpServers": {
    "amp-manager": {
      "command": "node",
      "args": ["/absolute/path/to/amp-manager/packages/mcp-server/dist/index.js"],
      "env": {
        "AMP_API_URL": "https://amp.example.com",
        "AMP_USERNAME": "your-user",
        "AMP_PASSWORD": "your-password",
        "AMP_STATE_DIR": "/absolute/path/to/persistent-state"
      }
    }
  }
}
```

For a service account, keep `AMP_USERNAME`, remove `AMP_PASSWORD` and supply the token alone through `AMP_SERVICE_LOGIN_TOKEN` in the launcher's secret manager. Use verified HTTPS. The [lab launcher](docs/AMP_LAB.md#reuse-a-service-login) can also keep a test login in Windows Credential Manager.

Without AMP configuration, local tools remain available and fleet operations fail explicitly. API outages never activate simulation. Library tests can opt into `demoMode: true`. Demo tool responses carry a warning.

## Supported workflows and limits

- Fleet lifecycle and console calls use AMP's API. Failed HTTP or unsuccessful ActionResult responses are errors.
- Five adapters provide game-family-specific parsing and metadata checks. A generic adapter is a fallback, not a certification that every game or mod ecosystem has been tested.
- `deploy_pipeline` requires explicit `transport: "local"` or `"amp"` and staging, target and backup paths. It stops a configured AMP instance before capturing saves, polls state transitions, snapshots to disk, syncs, then restores the original running/stopped state. Failed recovery retains operation locks and recovery records.
- AMP file sync is explicitly selected with `useAmpFileManager: true` and `instanceId`. It never falls back to local files. AMP deployment uses verified local recovery archives and remote sibling replacements; SFTP transport is not implemented.
- Backups are standard streaming tar.gz archives with SHA256 sidecars and v3 directory inventories, including empty directories. Restore verifies all entries and extracts to a private sibling directory before replacing the target. Previous target data is retained as `.previous-*` for recovery.
- The MCP bisection tool defaults to **static suspects**. Use `mode: "runtime"` with a configured `purpose: "staging"` local/mounted profile and an expected `crashSignature` for actual start/stop/health trials. Original mods and saves are restored afterward. Cross-version results describe metadata constraints; `null` means unknown.
- Update checks distinguish comparable results from missing metadata and provider errors. A partial lookup cannot establish that every mod is up to date. The generic adapter has no update provider. `stream_instance_logs` retrieves and filters a finite log snapshot.
- Persistent config rollback snapshots require an external `AMP_CREDENTIALS_SECRET`; history and patch responses omit configuration values. See the migration and cleanup commands in [release evidence](docs/RELEASE_EVIDENCE.md).
- History persists by default in `AMP_STATE_DIR/action-history.json`, or `~/.amp-manager/action-history.json`. Pending operations and recovery references survive process restarts. Writes fail visibly if persistence is unavailable.
- Config patches support JSONC objects, YAML mappings, TOML tables, game properties and INI settings. For repeated Unreal Engine directives, specify the literal `+Key` to replace an additive list. See the [format limits](docs/27_DEPLOYMENT_GUIDE.md#configuration-edits) before changing XML, Lua or structured settings.
- Conflict rollback restores only checksum-verified entries from its recorded journal and refuses destination conflicts. Quarantine copies remain as recovery evidence. Legacy journals without checksums require manual recovery; the manager never guesses by sweeping a quarantine directory.

To check a configured staging profile offline, run `npm run doctor -- --profile staging --acceptance`. It checks local prerequisites, including the presence of AMP environment settings, without contacting the controller. The separate [staging drill](docs/27_DEPLOYMENT_GUIDE.md#release-acceptance) stops the game and replaces files. Use it only on a disposable instance.

If a staging drill was interrupted, `npm run acceptance -- --profile staging --pending` [checks its local recovery evidence](docs/27_DEPLOYMENT_GUIDE.md#find-an-interrupted-drill) without credentials or a controller connection.

See [deployment and recovery](docs/27_DEPLOYMENT_GUIDE.md), [tool reference](docs/MCP_TOOLS_REFERENCE.md), [architecture](docs/03_ARCHITECTURE.md), and [security policy](SECURITY.md).

## Containers and optional bots

```sh
docker build --target runtime -t amp-manager:local .
docker run --rm -i -e AMP_API_URL -e AMP_USERNAME -e AMP_PASSWORD -v amp-state:/data amp-manager:local
```

For a service login, replace `-e AMP_PASSWORD` with `-e AMP_SERVICE_LOGIN_TOKEN`. Mount your server files separately when using local/mounted tools. The runtime is non-root and contains production dependencies. It has no HTTP listener or PowerShell health check. Use `docker compose run --rm -T mcp-server` for Compose stdio operation. The sample mounts `./workspace` at `/workspace`, reads profiles from `/workspace/server_profiles.json` unless `AMP_PROFILES_PATH` is set, and passes `AMP_CREDENTIALS_SECRET`, `AMP_REMOTE_WORKING_BYTES` and `AMP_NATIVE_OPERATIONS` through from the shell or Compose `.env`.

Mineflayer is optional and has its own lockfile:

```sh
npm ci --prefix mineflayer-bot
npm audit --prefix mineflayer-bot
npm run test:imports --prefix mineflayer-bot
npm run test:protocol --prefix mineflayer-bot
docker build --target with-bots -t amp-manager:bots .
```

Forge handshakes use the published legacy `minecraft-protocol-forge` package. Import checks do not establish compatibility with modern Forge/NeoForge versions; validate an actual staging server before relying on bot-based probes. No bot or live server connection is made by the default test suite.

## Security migration

CredentialVault now requires `secretKey` or `AMP_CREDENTIALS_SECRET`; old machine-derived keys are no longer implicitly accepted. Re-enter saved credentials using a random secret held outside the credential directory. Existing legacy JSON/gzip backups can be imported up to 64 MiB compressed/decompressed; migrate larger legacy backups offline. Integrity checking and staged replacement cannot be disabled.

The earlier PowerShell utilities and client-automation framework are not part of this TypeScript MCP repository.

MIT license; see [LICENSE](LICENSE).
