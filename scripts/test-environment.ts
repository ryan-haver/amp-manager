import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll } from "vitest";
const state = fs.mkdtempSync(path.join(os.tmpdir(), "amp-test-state-"));
// A developer's service environment must not select a real controller, profile store
// or storage budget for fixture tests and the CLI subprocesses they start.
const keys = ["AMP_STATE_DIR", "AMP_PROFILES_PATH", "AMP_API_URL", "AMP_USERNAME", "AMP_PASSWORD", "AMP_SESSION_TRANSPORT", "AMP_SERVICE_LOGIN_TOKEN",
  "AMP_CREDENTIALS_SECRET", "AMP_TRUSTED_ROOTS", "AMP_REMOTE_WORKING_BYTES", "AMP_INSTANCES_FILE", "AMP_NATIVE_OPERATIONS", "AMP_MCP_OTEL"];
const inherited = keys.map(key => [key, process.env[key]] as const);
for (const key of keys) delete process.env[key];
process.env.AMP_STATE_DIR = state;
process.env.AMP_PROFILES_PATH = path.join(state, "profiles.json");
process.env.AMP_CREDENTIALS_SECRET = "test-fixture-key-not-a-production-secret";
afterAll(() => {
  fs.rmSync(state, { recursive: true, force: true });
  for (const [key, value] of inherited) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});
