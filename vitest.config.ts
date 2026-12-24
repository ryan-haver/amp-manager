import { defineConfig } from "vitest/config";
import { availableParallelism } from "node:os";

export default defineConfig({
  test: {
    include: ["packages/**/test/**/*.test.ts"],
    environment: "node",
    globals: false,
    setupFiles: ["scripts/test-environment.ts"],
    // The save-streaming tests share disk bandwidth with many fsync-heavy
    // integration fixtures. A worker per core on large hosts causes timeouts.
    maxWorkers: Math.min(6, availableParallelism()),
    // Hosted Windows runners can be several times slower than usual. These limits
    // only stop runaway tests. Timing behavior is asserted inside the tests.
    testTimeout: 180000,
  },
});
