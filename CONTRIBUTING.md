# Contributing

The active implementation is the TypeScript monorepo under `packages/`. Use Node.js 24 LTS and npm. See [SECURITY.md](SECURITY.md) for private vulnerability reporting.

```sh
npm ci
npm run verify:offline
```

Once dependencies are installed, this runs all local checks using isolated fixtures, including loopback HTTP servers and a disposable MCP workspace. No bot connection or controller credentials are needed. With registry access, `npm run verify` repeats the same checks and runs the core and optional bot audits required by CI. CI also runs the Python launcher branch-coverage checks (`scripts/test_amp_lab.py` and `scripts/test_amp_docker_runtime.py` at 100%) and, on Windows, the PowerShell Pester launcher gate (`scripts/check-launcher-coverage.ps1` at 100%).

`npm test` builds all workspaces and type-checks tests before running Vitest. Use `npm run typecheck` for the same compilation checks without executing tests. Add failure-path regressions for file operations, lifecycle control, credentials, parsing and API contracts. Use temporary fixtures and injected clients. The default suite must never access a real AMP instance or game server. Update the published tool schema whenever changing accepted arguments.

After changing schemas, rebuild and run `npm run docs:tools` to regenerate the tool reference. CI checks this document against the compiled catalog.

For AMP changes, compare a saved API export with `npm run coverage:amp -- --spec /private/controller-api.json` after building. Keep installation-specific exports private. When updating the bundled export, regenerate the contract table with `npm run generate:amp`, classify every new method in `packages/mcp-server/src/native-policy.ts` and update independent request and response fixtures. Rebuild, run `npm run docs:amp` and check `npm run verify:offline`. [The native API guide](docs/AMP_API_GUIDE.md) describes the access levels and comparison report.

For packaging changes run `docker compose config --quiet`, build `--target runtime`, and execute `node scripts/mcp-smoke.mjs --docker <image>`. Optional bot changes also require `npm ci --prefix mineflayer-bot`, its import check and its dependency audit. CI runs Windows/Linux and Node 22/24 matrices.

Keep API errors distinct from missing data and unsupported capabilities. Dry runs must not change managed files. Persist recoverable state before mutation, preserve the only good copy, and never silently discard recovery errors. Do not introduce machine-derived credential keys or implicit demo fallbacks.

Describe changed behavior, migration impact and verification in pull requests. Report unavailable live-server/container checks explicitly; mocked contracts do not establish live compatibility.
