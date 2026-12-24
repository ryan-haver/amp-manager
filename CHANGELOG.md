# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [4.0.0] - 2026-12-23

Initial public release of **AMP Manager**, a TypeScript MCP stdio server monorepo for CubeCoders AMP.

### Core Platform & Architecture

- **11-Package TypeScript Monorepo (`@amp-manager/*`):**
  - `@amp-manager/types`: Canonical domain interfaces, `IGameAdapter` contract, and Agent-First MCP telemetry envelope with `nextSuggestedActions`.
  - `@amp-manager/amp-client`: Typed CubeCoders AMP REST client (`ADSModule`, `Core`, `LocalFileBackupPlugin`, `FileManagerPlugin`, `StorePlugin`, `AnalyticsPlugin`, `EmailSenderPlugin`, `WebhookPlugin`) covering 229 unique SDK methods across the bundled 179-method export, 206 controller 2.8.0.8 methods, and 160 Minecraft 2.8.0.10 manager methods, with Bearer header sessions by default (`AMP_SESSION_TRANSPORT=bearer`), optional `legacy-body` fallback, service-login support, and source-safe `AmpApiError` sanitization.
  - `@amp-manager/sync-engine`: `CredentialVault` (AES-256-GCM requiring external `AMP_CREDENTIALS_SECRET`), `ProfileManager` (explicit `transport: "local" | "amp"`), `DeltaSyncEngine` (SHA-256 delta sync with orphan pruning), `SaveBackupManager` (streaming tar.gz + SHA-256 manifests with v3 directory inventory), and lossless `ConfigEngine` (JSONC, YAML, TOML, INI, `.properties`, XML, Lua).
  - `@amp-manager/diagnostics`: `UniversalLogAnalyzer` (15 error categories, dual client+server correlation), `UniversalHealthProbe` (`A2S_INFO`, Minecraft SLP, Source RCON, TCP), and `RconClient`.
  - **5 Pluggable Game Family Adapters:** `@amp-manager/adapter-minecraft`, `@amp-manager/adapter-steam-ue`, `@amp-manager/adapter-bepinex`, `@amp-manager/adapter-source-zomboid`, and `@amp-manager/adapter-generic`.
  - `@amp-manager/orchestrator`: `AdapterRegistry`, persistent `ActionLedger` with encrypted configuration rollback snapshots, 7-stage transactional `DeploymentPipeline` / `RemoteDeployment` with automatic rollback, `AcceptanceRunner`, and static/runtime `AmpRuntimeBisector`.
  - `@amp-manager/mcp-server`: 26 Agent-First MCP stdio tools (including `amp_api_catalog` and `amp_api_call`), 4 MCP resources, and 4 MCP prompts.

### MCP 2.x Protocol

- Built on the MCP TypeScript SDK 2.5.0. The same stdio command accepts `2026-07-28` discovery and legacy `initialize`, so existing clients keep working.
- [MCP 2.x workflows](docs/MCP_V2.md): structured results alongside the JSON text, audit links, tool annotations, private cache hints, resource templates and subscriptions, completions, signed form replies, four skills, progress, and cancellable background reads.
- Applications can opt into OpenTelemetry and embed an authenticated Streamable HTTP handler. Neither is enabled by default.

### Security, Reliability & Verification

- **Source-safe AMP error handling:** Raw AMP provider diagnostics and response bodies are withheld from `AmpApiError.message`, `AmpApiError.details`, password login parse failures, MCP tool responses, sync errors, deployment stages, runtime bisection recovery, and CLI reports; `Core/Login` refusals classify into a closed set of fixed labels (`classifyLoginFailure`), and local `amp_create_instance` GUID guidance remains actionable.
- **Credentials & encrypted rollback:** External `AMP_CREDENTIALS_SECRET` is required for `CredentialVault` and encrypted configuration rollback snapshots (no machine-derived keys); legacy plaintext snapshot migration is provided via `scripts/migrate-history.mjs`.
- **100% per-file V8 source coverage gates:** `npm run verify:offline` enforces 100% line/function/branch/statement coverage across all 69 workspace files, 65 operator/lab/Docker scripts, and 15 optional Mineflayer bot files, plus 128 MiB backup and 134 MB AMP transfer memory checks under a 64 MiB V8 heap limit.
- **Cross-platform CI & launcher gates:** GitHub Actions verifies Windows/Linux × Node 22/24, 100% Python branch coverage on both `scripts/amp-lab.py` and `scripts/amp-docker-runtime.py` under `shell: bash`, 100% Windows Pester command coverage (`scripts/check-launcher-coverage.ps1`), root + optional bot `npm audit` (0 advisories, Vite `^8.4.4`), and multi-arch (`linux/amd64`, `linux/arm64`) non-root Alpine Docker images.

### Operator Notes

- Native MCP execution covers 149 bundled operations (166 controller methods and 127 Minecraft manager methods) when explicitly granted via `AMP_NATIVE_OPERATIONS`. Native writes require explicit confirmation and do not create automatic rollback snapshots.
- Review [deployment, migration and recovery](docs/27_DEPLOYMENT_GUIDE.md), [release evidence](docs/RELEASE_EVIDENCE.md), and [security policy](SECURITY.md) before deployment.
