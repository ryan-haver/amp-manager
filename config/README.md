# Configuration

Copy `server_profiles.example.json` to `server_profiles.json` and replace the example instance ID, paths and probe settings. Run the CLI from the repository root so its default profile loader finds this file. Library users can set `profilesFilePath` explicitly.

Deployment profiles must enable the profile and declare `transport: "local"` or `"amp"`. The remote example uses AMP virtual directory paths instead of local target paths. For local transport, paths must refer to files visible to the manager, including mounted remote storage. `$SCRIPTROOT` expands to the project working directory. Keep staging, live mods and saves disjoint, with backups outside those trees. Discovery does not automatically opt a server into local deployment.

AMP authentication comes from `AMP_API_URL`, `AMP_USERNAME` and `AMP_PASSWORD`; do not place passwords in committed profiles. Configure `AMP_STATE_DIR` for persistent private history and `AMP_CREDENTIALS_SECRET` for the credential vault. See [environment examples](../.env.mcp.example) and [deployment and recovery](../docs/27_DEPLOYMENT_GUIDE.md).


Mark only disposable instances with `purpose: "staging"`; runtime bisection and acceptance require that designation. RCON profile probes use `rconPasswordEnv` to name the secret environment variable. Run `npm run doctor -- --profile <name>` to check prerequisites.
