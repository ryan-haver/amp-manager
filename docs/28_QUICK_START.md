# Quick start

Use Node.js 24 LTS or a supported Node release from 22.12 onward. Run these commands from the repository root.

```sh
npm ci
npm run verify:offline
```

Installation can require the package registry. Once dependencies are installed, the offline checks use temporary files and loopback services. They cover configuration, saves, deployment, recovery, the MCP protocol and the optional bot scripts. For release checks with registry access, run `npm run verify` to include both dependency audits.

## Use local tools

Configure your MCP client to launch `node /absolute/path/to/amp-manager/packages/mcp-server/dist/index.js` as shown in the [README](../README.md). Launch Node directly because npm prints a banner on the stdio channel used for JSON-RPC. No AMP connection is needed to inspect local files.

Use `npm run test:stdio` to exercise modern and legacy clients. The [MCP 2.x guide](MCP_V2.md) shows how to request a local AMP contract and use skills, prompts, progress and background reads.

Keep `AMP_STATE_DIR` on private persistent storage. Set an external `AMP_CREDENTIALS_SECRET` before writing configuration changes that require encrypted recovery. Use `inspect_config` first, then preview `patch_config` with `dryRun: true`. Read [deployment and recovery](27_DEPLOYMENT_GUIDE.md) before changing game files.

To explore the AMP API offline, call `amp_api_catalog` with `{"operation":"Core/GetTasks"}`. Use the same arguments with `amp_api_call` to preview the request. See the [native API guide](AMP_API_GUIDE.md) for execution permissions and the [coverage matrix](AMP_API_COVERAGE.md) for supported methods.

## Choose the storage layout

Copy the example for your transport to a private profile file such as `config/server_profiles.json` and replace its placeholder values.

| Transport | Example | Target paths |
| --- | --- | --- |
| `local` | [Mounted profile](../config/server_profiles.example.json) | Paths visible to the manager process |
| `amp` | [AMP profile](../config/server_profiles.remote.example.json) | AMP FileManager directories relative to the instance |

Staging and backups remain local in either layout. Use `AMP_PROFILES_PATH` to point to a different profile file. For controller access, set `AMP_API_URL` and `AMP_USERNAME` in the launcher and supply either `AMP_PASSWORD` or `AMP_SERVICE_LOGIN_TOKEN` through its secret manager. For [service login](AMP_API_GUIDE.md#use-an-approved-service-login), provide the UUID alone over verified HTTPS. The server does not automatically load an env file.

## Check a disposable staging profile

1. Set `purpose` to `staging` on an enabled, disposable profile. Configure a matching controller, instance ID, game probe, staging directory, mods directory, save directory and separate local backup directory.
2. Run `npm run doctor -- --profile staging --acceptance` for local checks. Add `--live` only when authorized to query the real controller. The default doctor check without `--acceptance` checks deployment prerequisites for the selected transport.
3. Follow the [staging drill](27_DEPLOYMENT_GUIDE.md#release-acceptance) only when authorized to stop the game and replace its files. Keep the report, journal and snapshots for review.
