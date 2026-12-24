# Architecture

The active runtime is a Node.js/TypeScript workspace monorepo. The default stdio server runs without a web listener, database daemon or PowerShell runtime.

```text
MCP client --stdio--> mcp-server <--- optional authenticated HTTPS host
                       | schemas, validation, durable operation admission
                       +--> amp-client --> AMP HTTPS API
                       +--> orchestrator --> adapter registry / deployment / ledger
                       +--> sync-engine --> configs / local or AMP sync / backups
                       +--> diagnostics --> logs / network probes
                       +--> adapters --> Minecraft / Steam UE / BepInEx / Source / generic
```

## MCP boundary

The [SDK 2.x protocol layer](MCP_V2.md) registers tools from the same JSON schemas used by the direct dispatcher. It exposes resources, templates, completion, guided prompts and four in-memory workflow skills. A stdio pipe owns one dispatcher. An embedded HTTP handler creates a fresh protocol server per request and scopes task receipts, event subscriptions and signed continuations to one trusted operator.

Only selected read operations support background execution. A task receipt expires in memory. Durable action history and recovery continue to use the ledger. No prompt, skill, cancellation or HTTP scope overrides the underlying AMP and filesystem checks.

## Native API contracts

The public [AMP API export](../config/AMP_API_Spec.json) generates a table of method names, parameter types, optional fields, enum values, return types and descriptions. The SDK binds that table to `AmpClient.api` and checks inputs before dispatch. Its dynamic entry point accepts only known methods. Optional backup plugin contracts are maintained separately. The SDK exposes native data to trusted applications.

The MCP dispatcher applies a separate, explicit [policy for each method](AMP_API_COVERAGE.md). Catalog queries and previews stay local. Before sending a write it verifies the launcher grant and confirmation, takes a lease covering the instance registry and records a pending request. Calls that replace files also check the application state. The receipt describes AMP's immediate response. An asynchronous job can still be running when the lease is released. Managed deployment and recovery retain their own state machines and snapshots.

## Safety boundaries

The MCP client and configured filesystem paths are trusted administrative inputs. Tool schemas are validated before dispatch. Credentials and incoming arbitrary tool arguments are not echoed in error responses. Demo instances are available only through explicit library configuration, never as an outage fallback.

Deployment transport is explicitly selected as local/mounted or AMP. AMP deployment uses verified recovery archives and remote sibling renames. A profile's `amp.instanceId` identifies the lifecycle target; transport determines filesystem access. Local/mounted deployment without an AMP instance requires the operator to ensure the game process is stopped and no other writers exist.

Deployment serializes staging/mods/save targets using exclusive lock files. It persists initial state, snapshot locations and mutation intent before applying changes. Recovery stops the game before restoration and restores initial running state only after file recovery. Unrecoverable errors retain locks and snapshots for operator-led recovery. These locks coordinate this application, not unrelated external writers.

Backup capture streams to disk. The v3 manifest records file hashes and directory paths, including empty directories. Both count toward the entry limit. Verification rejects links, devices, traversal, duplicate names and entries outside the inventory. Recovery checks a private copy against the recorded snapshot, extracts into scratch space and verifies file hashes before installation. Replacement uses renames and normally retains the previous target for recovery. A crash between renames can require manual recovery from retained directories.

The JSON action ledger uses exclusive write locks, fsync and atomic file replacement. Multiple ledger instances reload under the lock before writing. Pending and recovery-bearing records are retained rather than evicted by ordinary history retention. Corrupt/unwritable ledgers are errors.

## Diagnostic evidence

Static metadata, filenames and log patterns are not runtime proof. MCP bisection defaults to static inspection; explicit runtime mode runs lifecycle and health trials against a configured disposable local/mounted staging instance. Version compatibility uses declared supported semantic-version ranges and otherwise returns unknown. Adapter save validation checks structure, not full game-engine loadability.

## Verification

After dependency installation, `npm run verify:offline` builds the workspaces, type-checks tests, runs isolated fixtures and enforces 100% per-file V8 source coverage across workspace packages, operator/lab/Docker scripts and optional bot code. An SDK client launches the compiled server over stdio and exercises configuration, backup, restoration and rollback. The checks also cover AMP contracts, generated tool documentation, backup and AMP transfer memory limits (64 MiB V8 heap) and bot syntax.

CI adds Windows and Linux jobs (Node 22 and 24), Python and Windows Pester launcher coverage, dependency audits, AMD64/ARM64 container builds and image checks. The optional bot image verifies imports, loopback protocol checks and staging drills under `--network none`. AMP contract tests use the bundled API specification and mocked responses. Live AMP and real-game validation require a separately configured staging environment. See [release evidence](RELEASE_EVIDENCE.md) for completed checks.

Remote deployment uses `RemoteDeployment`: local verified recovery archives, bounded AMP FileManager transfers, preverified remote siblings and durable rename intent. `AmpRuntimeBisector` wraps library bisection with real staging AMP lifecycle, expected fresh crash evidence, save reset between trials and final restoration. Both coordinate through instance locks under `AMP_STATE_DIR`. Setup and release checks are exposed by `scripts/doctor.mjs` and `scripts/acceptance.mjs`.
