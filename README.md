# AMP Manager

A multi-game **Model Context Protocol (MCP)** stdio server and TypeScript SDK for **CubeCoders AMP**. The command line uses **stdio**; trusted applications can also embed an [authenticated Streamable HTTP handler](docs/MCP_V2.md#optional-streamable-http).

Manage game server fleets, analyze crash logs, safely edit configuration files, take checksum-verified backups, delta-sync mods and plugins, and run transactional deployments with automatic rollback across any game hosted in AMP.

## Supported Games

AMP Manager works with **all 100+ game server templates hosted in CubeCoders AMP** through a shared AMP API client and five pluggable game-family adapters:

| Adapter | Games | Specialized Capabilities |
| --- | --- | --- |
| **Minecraft** | Forge, NeoForge, Fabric, Quilt, Paper, Vanilla, Bedrock | In-memory JAR/ZIP and mixin inspection, mod conflict detection, Modrinth v2 updates, SLP/RCON probes, optional Mineflayer test bot |
| **Steam / Unreal Engine** | Palworld, ARK, Satisfactory, Enshrouded, Conan Exiles | Unreal crash stack analysis, `.pak` conflict resolution, additive `+Key` INI config patching, Steam Workshop updates, Valve `A2S_INFO` / RCON probes |
| **BepInEx** | Valheim, V Rising, 7 Days to Die, Lethal Company | BepInEx/Harmony log analysis, Thunderstore updates, `.db`/`.fwl` and large-save validation |
| **Source / Zomboid** | Project Zomboid, Rust (Oxide/uMod/Carbon), CS2, GMod, DayZ | `mod.info` and `tiledef=` conflict checks, `servertest.ini` and `SandboxVars.lua` validation, uMod/Workshop updates |
| **Generic AMP** | Factorio, Terraria, Space Engineers, Vintage Story, BeamMP, and any other AMP `GenericModule` template | Fleet lifecycle, log triage, config editing, verified backups, delta sync, and transactional deployments |

> **Validation note:** All five adapters are verified offline with 100% unit and contract test coverage. Live AMP controller validation so far has been run against AMP ADS 2.8.x and Minecraft Java; non-Minecraft adapters are currently verified against offline fixtures and should be tested on a disposable staging server before production use.

## Quick Start

### Option 1: Docker / GitHub Container Registry (Recommended)

Multi-architecture images (`linux/amd64` and `linux/arm64`) are published to GitHub Container Registry:

```sh
docker pull ghcr.io/ryan-haver/amp-manager:latest
```

Use a version tag such as `:4.0.0` instead of `:latest` to stay on one release.

Configure your MCP client (Claude Desktop, Cursor, Windsurf, etc.) to launch the container over stdio:

```json
{
  "mcpServers": {
    "amp-manager": {
      "command": "docker",
      "args": [
        "run", "--rm", "-i",
        "-e", "AMP_API_URL=https://amp.example.com",
        "-e", "AMP_USERNAME=your-user",
        "-e", "AMP_PASSWORD=your-password",
        "-e", "AMP_CREDENTIALS_SECRET=replace-with-random-secret",
        "-v", "amp-state:/data",
        "ghcr.io/ryan-haver/amp-manager:latest"
      ]
    }
  }
}
```

Or run locally with Docker Compose:

```sh
docker compose run --rm -T mcp-server
```

The container runs as a non-root user (`node`), exposes no network ports, drops all Linux capabilities, and stores persistent state in `/data` (with optional local server files mounted at `/workspace`).

### Option 2: Run Locally with Node.js

Requires **Node.js 24 LTS** (minimum `22.12`).

```sh
git clone https://github.com/ryan-haver/amp-manager.git
cd amp-manager
npm ci
npm run build
```

Configure your MCP client to launch Node directly (avoid `npm run` in MCP configs, as npm prints banner text to stdout):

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
        "AMP_CREDENTIALS_SECRET": "replace-with-random-secret",
        "AMP_STATE_DIR": "/absolute/path/to/persistent-state"
      }
    }
  }
}
```

**Authentication options:**
- **Password login:** Set `AMP_API_URL`, `AMP_USERNAME`, and `AMP_PASSWORD`.
- **Service login token:** Set `AMP_API_URL`, `AMP_USERNAME`, and `AMP_SERVICE_LOGIN_TOKEN` (UUID token alone over verified HTTPS, without `AMP_PASSWORD`).
- **Session transport:** Bearer header sessions (`AMP_SESSION_TRANSPORT=bearer`) are used by default; set `AMP_SESSION_TRANSPORT=legacy-body` only for older controllers that still require JSON `SESSIONID` fields.
- **Offline / local-only mode:** Without AMP credentials, local log analysis, config inspection/patching, backup/restore, and dry-run previews still work, while live fleet tools fail explicitly without falling back to mock data.

## Capabilities at a Glance

AMP Manager exposes **26 MCP tools**, **4 MCP resources** (`amp://instances`, `amp://adapters`, `amp://profiles`, `amp://history`), and **4 MCP prompts** (`triage-crash`, `safe-mod-upgrade`, `clone-staging-to-prod`, `tune-server-performance`):

- **MCP 2.x Protocol:** Structured results, tool safety annotations, progress, cancellation, live resource updates, guided prompts, four verified skills and optional background reads. The same stdio command serves `2026-07-28` clients and older ones that send `initialize`. See the [MCP 2.x guide](docs/MCP_V2.md).
- **Fleet & Lifecycle:** List, create, start, stop, restart, suspend, monitor, schedule, and run console commands across AMP instances.
- **Native AMP API Access:** `amp_api_catalog` inspects schemas and permissions for 229 typed AMP operations offline; `amp_api_call` previews requests by default and gates live execution behind explicit `AMP_NATIVE_OPERATIONS` grants and write confirmation.
- **Diagnostics & Crash Triage:** Multi-game log analyzer covering 15 error categories (mixins, missing dependencies, Unreal crashes, Harmony patches, OOM, port conflicts, save corruption), dual client+server correlation, and static or staging runtime crash bisection (`bisect_crashing_mods`).
- **Config Management:** Lossless inspection, validation, and patching for JSONC, YAML, TOML, INI (including additive `+Key` Unreal lists), `.properties`, XML, and Lua, with encrypted rollback snapshots.
- **Verified Backups & Sync:** Streaming `.tar.gz` backups with SHA-256 manifests and empty-directory tracking, verified staged restores, and SHA-256 delta file synchronization over mounted paths or AMP FileManager.
- **Transactional Deployments:** 7-stage `deploy_pipeline` that checks conflicts, stops the instance, snapshots mods and saves, syncs files, validates readiness via game probes (`A2S_INFO`, Minecraft SLP, RCON, TCP), and automatically rolls back on failure.

See the complete [MCP Tool Reference](docs/MCP_TOOLS_REFERENCE.md) for every tool's schema and parameters.

## Safety & Design Principles

- **Explicit encryption secret:** `CredentialVault` and persistent configuration rollback snapshots require an external `AMP_CREDENTIALS_SECRET`; machine-derived keys are never used.
- **No silent fallbacks:** Deployment profiles must declare `transport: "local"` or `"amp"` explicitly. AMP FileManager sync never silently falls back to local disk, and API outages never activate demo data.
- **Safe error boundaries:** Raw AMP provider diagnostics and response bodies are withheld from public MCP tool output, sync errors, deployment stages, and CLI reports.
- **Recoverable mutations:** Operation leases prevent overlapping writes, action history persists to `AMP_STATE_DIR/action-history.json`, and failed restores preserve recovery snapshots and locks until resolved.

## Native AMP API & Optional Minecraft Bot

- **Full AMP API Matrix:** The typed SDK (`@amp-manager/amp-client`) covers 229 distinct methods across AMP Core, ADSModule, FileManagerPlugin, LocalFileBackupPlugin, StorePlugin, AnalyticsPlugin, EmailSenderPlugin, and WebhookPlugin. See the [Native API Guide](docs/AMP_API_GUIDE.md) and [AMP API Coverage Matrix](docs/AMP_API_COVERAGE.md) to grant native operations or compare your own controller's API export offline (`npm run coverage:amp -- --spec /private/controller-api.json`).
- **Optional Mineflayer Bot (`mineflayer-bot/`):** Isolated with its own `package-lock.json` and optional container target (`docker build --target with-bots -t amp-manager:bots .`) for scripted Minecraft join/spawn acceptance checks. Not installed or contacted by the core runtime.

## Development & Verification

```sh
npm ci
npm run verify:offline
```

`npm run verify:offline` builds all 11 workspaces, type-checks sources and tests, enforces **100% per-file V8 coverage** across workspace packages, operator scripts, and bot helpers, verifies generated schemas/docs, runs an end-to-end MCP stdio smoke test, and verifies 128 MiB save backup/restore and 134 MB AMP transfer memory bounds under a 64 MiB V8 heap. Run `npm run verify` with network access to also audit both lockfiles.

## Documentation

| Document | Contents |
| --- | --- |
| [Quick Start](docs/28_QUICK_START.md) | Setup, storage layouts, and staging profile checks |
| [MCP Tool Reference](docs/MCP_TOOLS_REFERENCE.md) | Generated reference for all 26 tools, schemas, and parameters |
| [MCP 2.x Guide](docs/MCP_V2.md) | Protocol features, background reads, subscriptions, tracing and the embeddable HTTP handler |
| [Deployment, Migration & Recovery](docs/27_DEPLOYMENT_GUIDE.md) | Production deployment, upgrades, config limits, and failure recovery |
| [Architecture](docs/03_ARCHITECTURE.md) | Monorepo packages, adapter contracts, and data flow |
| [Native AMP API Guide](docs/AMP_API_GUIDE.md) | `amp_api_catalog`, `amp_api_call`, service logins, and offline spec checks |
| [AMP API Coverage Matrix](docs/AMP_API_COVERAGE.md) | Per-module method and policy coverage table |
| [Release Evidence & Live Validation](docs/RELEASE_EVIDENCE.md) | Verification results, operating boundaries, and [live validation details](docs/AMP_LIVE_VALIDATION.md) |
| [Security Policy](SECURITY.md) | Private vulnerability reporting and security boundaries |
| [Contributing](CONTRIBUTING.md) | Development workflow, testing standards, and PR guidelines |

## License

MIT — see [LICENSE](LICENSE).
