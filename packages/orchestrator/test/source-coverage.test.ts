import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it } from "vitest";

const gate = "scripts/amp-source-coverage.mjs";
const metrics = ["lines", "functions", "branches", "statements"] as const;
const amp = ["packages/amp-client/src/native.ts", "packages/mcp-server/src/native-amp.ts"];
const adapters = ["packages/adapters/game/src/index.ts", "packages/sync-engine/src/mod-version.ts", "packages/sync-engine/src/workshop-updates.ts"];
const packages = [...amp, ...adapters, "packages/mcp-server/src/index.ts", "packages/other/src/nested/support.ts"];
const bot = ["mineflayer-bot/acceptance.cjs", "mineflayer-bot/check.js", "mineflayer-bot/lib/nested/verify.js"];
const lab = ["amp-coverage", "amp-docker-lab", "amp-docker-runtime", "amp-lab", "amp-live", "acceptance", "doctor", "migrate-history", "recovery-storage",
  "remote-recovery-storage", "generate-amp-contracts", "generate-tool-reference", "lib/nested/review"].map(name => "scripts/" + name + ".mjs");

type Counts = Record<string, { covered: number; total: number }>;
const counts = (total: number): Counts => Object.fromEntries(metrics.map(metric => [metric, { covered: total, total }]));
let root: string | undefined;
afterEach(() => {
  if (root) fs.rmSync(root, { recursive: true, force: true });
  root = undefined;
});

// Run the actual gate in a miniature tree. A local reporter returns a known
// summary, so invalid data can be exercised even when the runner exits zero.
function fixture(files = amp) {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), "gate fixture-"));
  root = folder;
  const temp = path.join(folder, "temporary");
  fs.mkdirSync(temp);
  function write(name: string, content = "") {
    const file = path.join(folder, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
  }
  for (const file of [...packages, ...bot, ...lab, "packages/other/src/index.d.ts", "mineflayer-bot/protocol-smoke.cjs",
    "scripts/mcp-smoke.mjs", "scripts/test-environment.ts", "packages/other/test/feature.test.ts"]) write(file);
  write(gate, fs.readFileSync(gate, "utf8"));
  write("node_modules/vitest/vitest.mjs", [
    'import fs from "node:fs";',
    'import path from "node:path";',
    'const args = process.argv.slice(2);',
    'fs.writeFileSync("observed.json", JSON.stringify({args, lab: process.env.AMP_TEST_SCRIPT_COVERAGE}));',
    'if (process.env.EXIT_STATUS) process.exit(Number(process.env.EXIT_STATUS));',
    'const prefix = "--coverage.reportsDirectory=";',
    'const out = args.find(arg => arg.startsWith(prefix)).slice(prefix.length);',
    'fs.mkdirSync(out);',
    'fs.copyFileSync("input.json", path.join(out, "coverage-summary.json"));',
  ].join("\n"));
  const summary: Record<string, Counts> = { total: counts(files.length) };
  for (const file of files) summary[path.resolve(folder, file)] = counts(1);
  function run(args: string[] = [], exitStatus = 0) {
    write("input.json", JSON.stringify(summary));
    const result = spawnSync(process.execPath, [gate, ...args], {
      cwd: folder, encoding: "utf8", timeout: 10000, windowsHide: true,
      env: { SystemRoot: process.env.SystemRoot, TMPDIR: temp, TEMP: temp, TMP: temp,
        AMP_TEST_SCRIPT_COVERAGE: "inherited", EXIT_STATUS: exitStatus ? String(exitStatus) : undefined },
    });
    expect(result.error).toBeUndefined();
    expect(fs.readdirSync(temp)).toEqual([]);
    return result;
  }
  function invocation(): { args: string[]; lab?: string } {
    return JSON.parse(fs.readFileSync(path.join(folder, "observed.json"), "utf8"));
  }
  return { run, invocation, summary, first: path.resolve(folder, files[0]), write };
}

it.each([
  { mode: "--all", files: packages, label: "Workspace" },
  { mode: "--amp", files: amp, label: "AMP" },
  { mode: "--adapters", files: adapters, label: "Adapter" },
  { mode: "--lab", files: lab, label: "AMP lab" },
  { mode: "--bots", files: bot, label: "Minecraft bot" },
])("requires all four V8 measures for every file in $mode", ({ mode, files, label }) => {
  const { run, invocation } = fixture(files);
  const result = run([mode]);
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout).toContain(label + " source coverage passed for " + files.length + " files");
  for (const metric of metrics) expect(result.stdout).toContain(files.length + "/" + files.length + " " + metric);
  const { args, lab } = invocation();
  expect(args).toEqual(expect.arrayContaining(["run", "--coverage.enabled", "--coverage.provider=v8",
    "--coverage.thresholds.100", "--coverage.thresholds.perFile", "--coverage.reporter=json-summary"]));
  expect(lab).toBe(mode === "--lab" ? "1" : undefined);
});

it.each([
  { mode: "--lab", files: lab, added: "scripts/another-command.mjs" },
  { mode: "--lab", files: lab, added: "scripts/lib/other.cjs" },
  { mode: "--all", files: packages, added: "packages/other/src/new.mts" },
  { mode: "--bots", files: bot, added: "mineflayer-bot/lib/other.ts" },
])("rejects a new implementation missing from the runner inventory at $added", ({ mode, files, added }) => {
  const { write, run } = fixture(files);
  write(added, "export const value = 1;");
  const result = run([mode]);
  expect(result.status).toBe(1);
  expect(result.stderr).toContain("Expected a coverage record");
  expect(result.stderr).toContain(path.normalize(added));
});

it.each(metrics)("rejects uncovered %s even when the aggregate claims 100 percent", metric => {
  const { first, run, summary } = fixture();
  summary[first][metric].covered = 0;
  const result = run();
  expect(result.status).toBe(1);
  expect(result.stderr).toContain("Incomplete " + metric + " coverage");
});

it.each(["missing", "extra", "duplicate", "uncovered source", "wrong total", "partial total", "empty", "fractional"])(
  "rejects a %s summary after a successful child process", defect => {
    const { first, summary, run, write } = fixture();
    if (defect === "missing") delete summary[first];
    if (defect === "extra") summary["unexpected.ts"] = counts(1);
    if (defect === "duplicate") summary[amp[0]] = counts(1);
    if (defect === "uncovered source") write("packages/amp-client/src/nested/added.ts");
    if (defect === "wrong total") summary.total.lines = { total: 3, covered: 3 };
    if (defect === "partial total") summary.total.statements.covered = 1;
    if (defect === "empty") for (const key of Object.keys(summary)) summary[key] = counts(0);
    if (defect === "fractional") summary[first].branches = { total: 0.5, covered: 0.5 };
    const result = run();
    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(/Expected a coverage record|Unexpected lines total|Incomplete .* coverage/);
  },
);

it("retains the runner exit code without interpreting missing reports", () => {
  const result = fixture().run([], 9);
  expect(result.status).toBe(9);
  expect(result.stderr).toBe("");
});

it.each([["--unknown"], ["--lab", "--bots"], ["constructor"]])("rejects invalid selectors starting with %s", (...args) => {
  const result = fixture().run(args);
  expect(result.status).toBe(1);
  expect(result.stderr).toContain("Usage: amp-source-coverage.mjs");
});
