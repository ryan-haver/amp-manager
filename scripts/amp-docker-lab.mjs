// Opt-in only. The default is an offline plan and never invokes Docker.
import { runLocalLab } from './lib/amp-docker-driver.mjs';
import { exerciseController, operations, version } from './lib/amp-docker-proof.mjs';
import { controllerReads, deploymentReads, diagnosticTasks, instanceLabel, intervals, metadata, ownerReads, ready, settings } from './lib/amp-docker-controller.mjs';
import { datastores, refresh, target, templates, themeStore } from './lib/amp-docker-deployment.mjs';
import { fileChecks } from './lib/amp-docker-files.mjs';
import { syntheticUser } from './lib/amp-docker-identities.mjs';
import { eventCheck, mailCheck } from './lib/amp-docker-notifications.mjs';

function suite(counts) {
  return {
    ready, ownerReads, controllerReads, deploymentReads, settings, metadata, instanceLabel, intervals,
    event: eventCheck(counts), files: fileChecks(counts), diagnosticTasks, templates,
    target, datastores, syntheticUser, smtp: mailCheck(counts), themeStore, refresh,
    restart: ({ restart }) => restart(),
  };
}

const argv = process.argv.slice(2);
const valid = argv.every(flag => ['--execute', '--require-all'].includes(flag)) && new Set(argv).size === argv.length;
if (!valid || (argv.includes('--require-all') && !argv.includes('--execute'))) {
  console.error('Usage: node scripts/amp-docker-lab.mjs [--execute [--require-all]]');
  process.exitCode = 2;
} else if (!argv.includes('--execute')) {
  console.log(JSON.stringify({ mode: 'plan', version, declared: operations.length, groups: Object.keys(suite()),
    target: 'new Docker Desktop Linux container', cpu: 1, memoryMiB: 2048, ports: [], hostMounts: [],
    cleanup: 'stop and remove owned container and network' }, null, 2));
} else {
  const result = await runLocalLab(({ client, counts }) => exerciseController(client, suite(counts), counts));
  const complete = result.phase === 'complete' && result.proof?.ok === true && result.removed === true;
  console.log(JSON.stringify({ ...result, asOf: new Date().toISOString().slice(0, 10),
    suitePassed: complete, allMethodsVerified: complete && result.proof.remaining.length === 0 }, null, 2));
  if (!complete || (argv.includes('--require-all') && result.proof.remaining.length)) process.exitCode = 1;
}
