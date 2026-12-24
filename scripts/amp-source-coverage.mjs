// Enforce per-file source coverage across the workspace or a focused subset.
// Live behavior is tracked independently by scripts/amp-coverage.mjs.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const args = process.argv.slice(2);
const shared = ['mod-version', 'workshop-updates'];
// npm test separately runs the compiled subprocess suites. Their child
// processes cannot contribute to Vitest's in-process source counters.
const compiled = [
  'amp-client/test/lab-cli', 'amp-client/test/live-cli', 'orchestrator/test/acceptance-cli',
  'orchestrator/test/maintenance-cli', 'mcp-server/test/native-stdio',
];
const withoutCompiled = names => names.flatMap(name => ['--exclude', 'packages/' + name + '.test.ts']);
const operators = [
  'scripts/amp-lab.mjs', 'scripts/amp-live.mjs', 'scripts/amp-coverage.mjs',
  'scripts/amp-docker-lab.mjs', 'scripts/amp-docker-runtime.mjs',
  'scripts/acceptance.mjs', 'scripts/doctor.mjs', 'scripts/migrate-history.mjs',
  'scripts/recovery-storage.mjs', 'scripts/remote-recovery-storage.mjs',
  'scripts/generate-amp-contracts.mjs', 'scripts/generate-tool-reference.mjs',
];
const suites = {
  '--all': {
    label: 'Workspace',
    tests: ['packages', ...withoutCompiled(compiled)],
    includes: ['packages/**/src/**/*.ts'],
  },
  '--adapters': {
    label: 'Adapter',
    tests: [
      'packages/adapters', 'packages/orchestrator/test/duplicate-survivors.test.ts',
      ...shared.map(name => 'packages/sync-engine/test/' + name + '.test.ts'),
    ],
    includes: ['packages/adapters/*/src/**/*.ts', ...shared.map(name => 'packages/sync-engine/src/' + name + '.ts')],
  },
  '--lab': {
    label: 'AMP lab',
    tests: [
      'packages/amp-client/test/lab-', 'packages/amp-client/test/docker-', 'packages/amp-client/test/live-cli.test.ts', 'packages/amp-client/test/cli-',
      'packages/orchestrator/test/maintenance-cli.test.ts', 'packages/orchestrator/test/acceptance-cli.test.ts',
      'packages/orchestrator/test/operation-commands.test.ts', '--testTimeout', '180000',
    ],
    includes: ['scripts/lib/**/*.mjs', ...operators],
  },
  '--bots': {
    label: 'Minecraft bot',
    tests: ['packages/adapters/minecraft/test/bot-'],
    includes: ['mineflayer-bot/*.js', 'mineflayer-bot/acceptance.cjs', 'mineflayer-bot/lib/**/*.js'],
  },
  '--amp': {
    label: 'AMP',
    tests: [
      'packages/amp-client/test', 'packages/mcp-server/test/native-amp.test.ts',
      'packages/mcp-server/test/native-profiles.test.ts', 'packages/mcp-server/test/native-decisions.test.ts',
      ...withoutCompiled(compiled.filter(name => name.startsWith('amp-client/'))),
    ],
    includes: ['packages/amp-client/src/**/*.ts', 'packages/mcp-server/src/native-*.ts'],
  },
};
const mode = args[0] ?? '--amp';
assert(args.length <= 1 && Object.hasOwn(suites, mode),
  'Usage: amp-source-coverage.mjs [--amp | --adapters | --all | --lab | --bots]');
const { label, tests, includes } = suites[mode];
const adapters = mode === '--adapters';
const all = mode === '--all';
const lab = mode === '--lab';
const bots = mode === '--bots';

// Keep the inventory broader than the V8 globs. A new command or source
// extension must be measured or the gate must explain which record is missing.
const implementation = name => /\.[cm]?[jt]sx?$/.test(name) && !/\.d\.[cm]?ts$/.test(name);
const tooling = new Set([
  'amp-source-coverage.mjs', 'amp-transfer-memory-smoke.mjs', 'backup-memory-smoke.mjs',
  'check-bot-syntax.mjs', 'mcp-smoke.mjs', 'test-environment.ts',
]);
function directories(parent) {
  return readdirSync(path.join(root, parent), { withFileTypes: true })
    .filter(entry => entry.isDirectory() && entry.name !== 'node_modules').map(entry => entry.name);
}
const adapterPackages = directories('packages/adapters').map(name => 'adapters/' + name);
const packages = lab || bots ? [] : all
  ? [...directories('packages').filter(name => name !== 'adapters'), ...adapterPackages]
  : adapters ? adapterPackages : ['amp-client', 'mcp-server'];
const expected = [];
if (bots) {
  const directory = path.join(root, 'mineflayer-bot');
  const commands = readdirSync(directory).filter(name => implementation(name) && !name.endsWith('-smoke.cjs'));
  const modules = readdirSync(path.join(directory, 'lib'), { recursive: true }).filter(implementation);
  assert(commands.includes('acceptance.cjs') && modules.length > 0, 'Missing bot sources');
  expected.push(...commands.map(name => path.join(directory, name)), ...modules.map(name => path.join(directory, 'lib', name)));
} else if (lab) {
  const library = path.join(root, 'scripts/lib');
  const modules = readdirSync(library, { recursive: true }).filter(implementation);
  const commands = readdirSync(path.join(root, 'scripts')).filter(name => implementation(name) && !tooling.has(name));
  assert(modules.length > 0 && operators.every(file => commands.includes(path.basename(file))),
    'Missing AMP operator sources');
  expected.push(...modules.map(name => path.join(library, name)), ...commands.map(name => path.join(root, 'scripts', name)));
} else {
  assert(packages.length > 0, 'No source packages found');
}
for (const pkg of packages) {
  const directory = path.join(root, 'packages', pkg, 'src');
  const sources = readdirSync(directory, { recursive: true }).filter(name =>
    implementation(name) && (all || pkg !== 'mcp-server' || name.startsWith('native-')));
  assert(sources.length > 0, 'No source files found for ' + pkg);
  expected.push(...sources.map(name => path.join(directory, name)));
}
if (adapters) expected.push(...shared.map(name => path.join(root, 'packages/sync-engine/src', name + '.ts')));

const temporary = mkdtempSync(path.join(tmpdir(), 'amp-source-coverage-'));
try {
  const reports = path.join(temporary, 'reports');
  // Only this extra pass runs noninteractive loopback fixtures in-process.
  // The ordinary test suite keeps the real CLI subprocesses and timers.
  const env = { ...process.env };
  if (lab) env.AMP_TEST_SCRIPT_COVERAGE = '1';
  else delete env.AMP_TEST_SCRIPT_COVERAGE;
  const run = spawnSync(process.execPath, [
    'node_modules/vitest/vitest.mjs', 'run', ...tests,
    '--coverage.enabled', '--coverage.provider=v8', '--coverage.thresholds.100', '--coverage.thresholds.perFile',
    ...includes.map(pattern => '--coverage.include=' + pattern),
    '--coverage.reporter=json-summary', '--coverage.reporter=text', '--coverage.reportsDirectory=' + reports,
  ], { cwd: root, env, stdio: 'inherit', windowsHide: true });
  if (run.error) throw run.error;
  if (run.status !== 0) process.exitCode = run.status ?? 1;
  else {
    // An empty or partial coverage report must never satisfy the gate.
    const { total, ...files } = JSON.parse(readFileSync(path.join(reports, 'coverage-summary.json'), 'utf8'));
    const reported = Object.keys(files).map(name => path.resolve(root, name));
    const missing = expected.filter(file => !reported.includes(file)).map(file => path.relative(root, file));
    assert.deepEqual(reported.sort(), expected.sort(), 'Expected a coverage record for every ' + label +
      ' source file' + (missing.length ? '. Missing ' + missing.join(', ') : ''));
    const counts = ['lines', 'functions', 'branches', 'statements'].map(kind => {
      let measured = 0;
      for (const [file, metrics] of Object.entries(files)) {
        const { covered, total: count } = metrics[kind];
        assert(Number.isSafeInteger(count) && count >= 0 && covered === count, 'Incomplete ' + kind + ' coverage for ' + file);
        measured += count;
      }
      const { covered, total: count } = total[kind];
      assert.equal(measured, count, 'Unexpected ' + kind + ' total');
      assert(Number.isSafeInteger(count) && count > 0 && covered === count, 'Incomplete ' + label + ' ' + kind + ' coverage');
      return covered + '/' + count + ' ' + kind;
    });
    console.log(label + ' source coverage passed for ' + expected.length + ' files with ' + counts.join(', ') + '.');
  }
} finally {
  rmSync(temporary, { recursive: true, force: true });
}
