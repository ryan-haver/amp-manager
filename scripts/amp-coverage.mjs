// Compare concrete SDK bindings, parameter shapes and MCP policy with an offline API export.
import fs from 'node:fs';
import { parseArgs } from 'node:util';
import { recordedDockerProof } from './lib/amp-docker-proof.mjs';
import { dockerPlan } from './lib/amp-docker-plan.mjs';
import { prepareRecordedReview } from './lib/amp-recorded-review.mjs';
import { controllerBatch, readReport } from './lib/amp-report-input.mjs';
import { AMP_CONTRACT_PROFILES, AMP_CONTROLLER_OPERATIONS, AMP_CONTROLLER_REVISIONS, AMP_OPERATIONS,
  AMP_MINECRAFT_OPERATIONS, AMP_MINECRAFT_REVISIONS, ampOperationInfo } from '../packages/amp-client/dist/index.js';
import { nativePolicy } from '../packages/mcp-server/dist/native-policy.js';
import { compareAmpContracts, compareControllerExecution, compareDockerExecution, compareMinecraftExecution, reviewControllerReports, reviewLabPair, reviewMinecraftPair } from './lib/amp-contracts.mjs';
const { values: input, tokens } = parseArgs({ tokens: true, options: {
  'save-review': { type: 'string' }, 'verify-recorded': { type: 'string' },
  spec: { type: 'string' }, json: { type: 'boolean' },
  'verify-lab': { type: 'string' }, 'verify-controls': { type: 'boolean' }, 'verify-deployments': { type: 'boolean' },
  'verify-access': { type: 'boolean' }, 'verify-player': { type: 'boolean' }, 'verify-history': { type: 'boolean' }, 'history-checkpoint': { type: 'string' },
  'verify-immediate': { type: 'boolean' }, 'verify-score': { type: 'boolean' }, 'verify-audit': { type: 'boolean' }, 'verify-folders': { type: 'boolean' }, 'verify-events': { type: 'boolean' }, 'verify-intervals': { type: 'boolean' }, 'verify-tasks': { type: 'boolean' },
  'verify-integrity': { type: 'boolean' }, 'verify-sleep': { type: 'boolean' }, 'verify-exits': { type: 'boolean' }, 'verify-labels': { type: 'boolean' }, 'verify-files': { type: 'boolean' }, 'verify-settings': { type: 'boolean' }, 'schedule-checkpoint': { type: 'string' },
  'verify-running': { type: 'boolean' }, 'verify-sync': { type: 'boolean' }, checkpoint: { type: 'string' }, 'deployment-run': { type: 'string' },
  'review-batch': { type: 'string' }, 'review-report': { type: 'string', multiple: true }, 'verify-pair': { type: 'string' }, 'resume-from': { type: 'string' },
  'verify-recheck': { type: 'string', multiple: true }, 'verify-storage': { type: 'string', multiple: true },
  'verify-game': { type: 'string', multiple: true }, 'verify-resources': { type: 'string', multiple: true },
  'verify-world': { type: 'string', multiple: true }, 'verify-maintenance': { type: 'string', multiple: true },
  'require-live-minecraft': { type: 'boolean' }, 'require-live-docker': { type: 'boolean' },
  'write-docs': { type: 'boolean' }, 'check-docs': { type: 'boolean' }, 'require-live-controller': { type: 'boolean' },
} });
const singleOptions = tokens.filter(t => t.kind === 'option' && !['review-report', 'verify-recheck', 'verify-storage', 'verify-game', 'verify-resources', 'verify-world', 'verify-maintenance'].includes(t.name));
if (new Set(singleOptions.map(t => t.name)).size !== singleOptions.length) {
  throw new Error('Supply each coverage option only once.');
}
const recorded = prepareRecordedReview(input);
const flags = recorded?.flags ?? input;
const batch = flags['verify-lab'];
if (flags.checkpoint !== undefined && batch === undefined) throw new Error('Use --checkpoint only with --verify-lab.');
if (flags['verify-controls'] && batch === undefined) throw new Error('Use --verify-controls only with --verify-lab.');
if (flags['schedule-checkpoint'] !== undefined && !flags['verify-settings']) throw new Error('Use --schedule-checkpoint with --verify-settings.');
if (flags['history-checkpoint'] !== undefined && !flags['verify-history']) throw new Error('Use --history-checkpoint with --verify-history.');
if (flags['verify-access'] && batch === undefined) throw new Error('Use --verify-access only with --verify-lab.');
if (flags['verify-player'] && batch === undefined) throw new Error('Use --verify-player only with --verify-lab.');
if (flags['verify-history'] && batch === undefined) throw new Error('Use --verify-history only with --verify-lab.');
if (flags['verify-immediate'] && batch === undefined) throw new Error('Use --verify-immediate only with --verify-lab.');
if (flags['verify-score'] && batch === undefined) throw new Error('Use --verify-score only with --verify-lab.');
if (flags['verify-audit'] && batch === undefined) throw new Error('Use --verify-audit only with --verify-lab.');
if (flags['verify-folders'] && batch === undefined) throw new Error('Use --verify-folders only with --verify-lab.');
if (flags['verify-events'] && batch === undefined) throw new Error('Use --verify-events only with --verify-lab.');
if (flags['verify-tasks'] && batch === undefined) throw new Error('Use --verify-tasks only with --verify-lab.');
if (flags['verify-intervals'] && batch === undefined) throw new Error('Use --verify-intervals only with --verify-lab.');
if (flags['verify-integrity'] && batch === undefined) throw new Error('Use --verify-integrity only with --verify-lab.');
if (flags['verify-sleep'] && batch === undefined) throw new Error('Use --verify-sleep only with --verify-lab.');
if (flags['verify-exits'] && batch === undefined) throw new Error('Use --verify-exits only with --verify-lab.');
if (flags['verify-labels'] && batch === undefined) throw new Error('Use --verify-labels only with --verify-lab.');
if (flags['verify-files'] && batch === undefined) throw new Error('Use --verify-files only with --verify-lab.');
if (flags['verify-settings'] && batch === undefined) throw new Error('Use --verify-settings only with --verify-lab.');
if (flags['verify-sync'] && batch === undefined) throw new Error('Use --verify-sync only with --verify-lab.');
if (flags['verify-running'] && batch === undefined) throw new Error('Use --verify-running only with --verify-lab.');
if (flags['verify-deployments'] && batch === undefined) throw new Error('Use --verify-deployments only with --verify-lab.');
if (flags['deployment-run'] !== undefined && !(flags['verify-deployments'] || flags['verify-running'])) {
  throw new Error('Use --deployment-run with --verify-deployments or --verify-running.');
}
if (batch !== undefined && !recorded && Object.keys(flags).some(key => !['verify-lab', 'deployment-run', 'verify-controls', 'verify-deployments', 'verify-running', 'verify-sync', 'verify-settings', 'verify-files', 'verify-labels', 'verify-exits', 'verify-sleep', 'verify-integrity', 'verify-intervals', 'verify-tasks', 'verify-events', 'verify-folders', 'verify-audit', 'verify-score', 'verify-immediate', 'verify-access', 'verify-player', 'verify-history', 'history-checkpoint', 'schedule-checkpoint', 'checkpoint', 'json',
    'require-live-controller', 'require-live-minecraft', 'require-live-docker'].includes(key))) {
  throw new Error('Review a complete lab separately from report selection, specification and documentation options.');
}
const reviewBatch = flags['review-batch'];
const selected = flags['review-report'];
const reviewing = reviewBatch !== undefined || selected;
const pairFile = flags['verify-pair'];
const original = flags['resume-from'];
const rechecks = flags['verify-recheck'];
const storage = flags['verify-storage'];
const games = flags['verify-game'];
const resources = flags['verify-resources'];
const recovery = flags['verify-world'];
const maintenance = flags['verify-maintenance'];
if (maintenance && (!games || maintenance.length !== 6)) {
  throw new Error('Use --verify-maintenance with the game reports plus diagnostics, versions and pause for both slots.');
}
if (recovery && (!games || recovery.length !== 8)) {
  throw new Error('Use --verify-world with all four recovery steps per manager and the game reports.');
}
if (resources && (!rechecks || resources.length !== 4)) {
  throw new Error('Use --verify-resources with inventory and store reports for both managers and both --verify-recheck reports.');
}
if (games && (!rechecks || games.length < 12 || games.length > 18)) {
  throw new Error('Use --verify-game with both --verify-recheck reports, all game stages and any linked interruptions.');
}
if (storage && (!rechecks || ![12, 14, 18, 20].includes(storage.length))) {
  throw new Error('Use --verify-storage with six exercises and a recheck per manager. Include sticky and the three transfer reports in complete groups for both managers.');
}
if (rechecks && (pairFile === undefined || rechecks.length !== 2)) {
  throw new Error('Use --verify-recheck once for each manager with --verify-pair.');
}
if (original !== undefined && pairFile === undefined) throw new Error('Use --resume-from only with --verify-pair.');
if (pairFile !== undefined && (reviewing || flags.spec !== undefined || flags['write-docs'] || flags['check-docs'])) {
  throw new Error('Verify one private pair report separately from other reports, specifications and documentation.');
}
if (reviewing && (selected?.length > 128 || flags.spec !== undefined || flags['write-docs'] || flags['check-docs'])) {
  throw new Error('Review at most 128 individual reports and one named batch against the pinned controller without documentation options.');
}
if ((flags['write-docs'] || flags['check-docs']) && (flags.spec !== undefined || flags.json || (flags['check-docs'] && flags['write-docs']))) {
  throw new Error('Documentation generation uses the bundled specification and a single documentation flag.');
}
if ((flags['require-live-controller'] || flags['require-live-docker']) && (flags.spec !== undefined || flags['write-docs'] || flags['check-docs'])) {
  throw new Error('Recorded live execution applies only to the pinned controller. Omit --spec and documentation options.');
}
if (flags['require-live-minecraft'] && (flags.spec !== undefined || flags['write-docs'] || flags['check-docs'])) {
  throw new Error('Recorded manager execution applies only to the pinned Minecraft manager.');
}
const source = flags.spec ?? new URL('../config/AMP_API_Spec.json', import.meta.url);
const controllerSource = new URL('../packages/amp-client/spec/2.8.0.8-controller.json', import.meta.url);
const minecraftSource = new URL('../packages/amp-client/spec/2.8.0.10-minecraft.json', import.meta.url);
const executionSource = new URL('../packages/amp-client/spec/2.8.0.8-execution.json', import.meta.url);
const dockerExecutionSource = new URL('../packages/amp-client/spec/2.8.0.10-docker-execution.json', import.meta.url);
const managerExecutionSource = new URL('../packages/amp-client/spec/2.8.0.10-execution.json', import.meta.url);
const docs = new URL('../docs/AMP_API_COVERAGE.md', import.meta.url);
const catalog = new Map(AMP_OPERATIONS.map(name => [name, ampOperationInfo(name)]));
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
function readExport(source) {
  try {
    const stat = fs.statSync(source);
    if (!stat.isFile() || stat.size > 32 * 1024 * 1024) throw new Error();
    const value = JSON.parse(fs.readFileSync(source, 'utf8').replace(/^\uFEFF/, ''));
    if (!record(value)) throw new Error();
    if (Object.keys(value).length === 1 && record(value.result ?? value.Result)) return value.result ?? value.Result;
    return value;
  } catch { throw new Error('Expected a readable AMP API specification in a local JSON file of at most 32 MiB.'); }
}

const report = compareAmpContracts(readExport(source), { bundledOnly: flags.spec === undefined });
const pinned = flags.spec === undefined ? readExport(controllerSource) : undefined;
const controller = pinned && compareAmpContracts(pinned);
const pinnedManager = pinned && readExport(minecraftSource);
const minecraft = pinnedManager && compareAmpContracts(pinnedManager);
const liveMinecraft = pinnedManager && compareMinecraftExecution(pinnedManager, readExport(managerExecutionSource));
const liveController = pinned && compareControllerExecution(pinned, readExport(executionSource));
const dockerRecord = pinned && readExport(dockerExecutionSource);
const dockerExecution = pinned && compareDockerExecution(pinned, recordedDockerProof(dockerRecord));
const liveDocker = pinned && {
  ...dockerExecution, remainingByRequirement: dockerPlan([...dockerExecution.unverified, ...dockerExecution.declined]),
  parameters: dockerRecord.parameters, verifiedRuns: dockerRecord.verifiedRuns, unconfirmed: dockerRecord.unconfirmed,
};
function* readReports(files) {
  for (const file of files) yield readReport(file);
}
const reportReview = reviewing && reviewControllerReports(
  reviewBatch === undefined ? readReports(selected) : controllerBatch(reviewBatch, selected, recorded), controller, liveController, recorded?.success);
const sourceReport = original === undefined ? undefined : readReport(original);
const pair = pairFile === undefined ? undefined : readReport(pairFile);
let batchReview;
if (batch !== undefined) {
  const { reviewLabBatch } = await import('./lib/amp-lab-review.mjs');
  batchReview = await reviewLabBatch(batch, flags.checkpoint, { controller, liveController, minecraft, liveMinecraft,
    onJournal: recorded?.journal,
    verifyManagerControls: flags['verify-controls'], verifyStaging: flags['verify-deployments'], verifyRunning: flags['verify-running'],
    verifyAccess: flags['verify-access'], verifyPlayer: flags['verify-player'], verifyHistory: flags['verify-history'], historyCheckpoint: flags['history-checkpoint'],
    verifyImmediate: flags['verify-immediate'], verifyScore: flags['verify-score'], verifyAudit: flags['verify-audit'], verifyFolders: flags['verify-folders'], verifyEvents: flags['verify-events'], verifyIntervals: flags['verify-intervals'], verifyTasks: flags['verify-tasks'],
    verifyIntegrity: flags['verify-integrity'], verifySleep: flags['verify-sleep'], verifyExits: flags['verify-exits'], verifyLabels: flags['verify-labels'], verifyFiles: flags['verify-files'], verifySettings: flags['verify-settings'], scheduleCheckpoint: flags['schedule-checkpoint'],
    verifySync: flags['verify-sync'], deploymentRun: flags['deployment-run'] });
}
const { pairReview, managerReview, labReview } = batchReview ?? (rechecks
  ? reviewMinecraftPair(pair, readReports(rechecks), controller, liveController, minecraft, liveMinecraft, sourceReport,
    storage && readReports(storage), games && readReports(games), resources && readReports(resources), recovery && readReports(recovery), maintenance && readReports(maintenance))
  : { pairReview: pairFile === undefined ? undefined : reviewLabPair(pair, controller, liveController, sourceReport) });
function printReport(label, result) {
  const { declaredParameters, matchedParameters, access: counts, byModule, missing, changed, differences, additional } = result;
  console.log(`${label} named client bindings and MCP catalog entries matched ${result.matched}/${result.declared} (${result.percent}%).`);
  console.log(`Matched ${matchedParameters}/${declaredParameters} declared parameter signatures.`);
  console.log(`MCP can execute ${result.mcpExecutable} with appropriate grants. ${counts.client} require the trusted client.`);
  for (const [name, group] of Object.entries(byModule)) console.log(`  ${name}  ${group.matched}/${group.declared}`);
  for (const [label, names] of [['Missing', missing], ['Changed signature', changed], ['Outside this specification', additional]]) {
    if (names.length) console.log(label + ' (' + names.length + ') ' + names.join(', '));
  }
  for (const [name, issues] of Object.entries(differences)) console.log('  ' + name + '  ' + issues.join(' / '));
  for (const [name, profile] of Object.entries(result.overrides)) console.log('  ' + name + ' requires contract ' + profile);
}
function printLiveAccess(label, { byAccess, outstanding }) {
  const counts = group => group.succeeded + '/' + group.total;
  console.log('Recorded live successes for ' + label + ' include default reads ' + counts(byAccess.read)
    + ', restricted reads ' + counts(byAccess.restricted) + ', writes ' + counts(byAccess.write)
    + ', client-only operations ' + counts(byAccess.client) + '. ' + outstanding + ' methods still need verification.');
}
const contractsDiffer = [report, controller, minecraft].some(item => item && (item.missing.length || item.changed.length))
  || (controller && (report.additional.some(name => catalog.get(name).source === 'bundled')
    || controller.additional.some(name => AMP_CONTROLLER_OPERATIONS.includes(name))
    || minecraft.additional.some(name => AMP_MINECRAFT_OPERATIONS.includes(name))
    || controller.declared !== AMP_CONTROLLER_OPERATIONS.length || minecraft.declared !== AMP_MINECRAFT_OPERATIONS.length
    || AMP_CONTROLLER_REVISIONS.some(name => controller.overrides[name] !== '2026-12-12')
    || AMP_MINECRAFT_REVISIONS.some(name => minecraft.overrides[name] !== '2026-12-13')));
const recordedReview = recorded?.finish(reportReview, managerReview, labReview, !contractsDiffer);
if (flags.json) console.log(JSON.stringify(controller ? { ...report, controller28: controller, minecraft28: minecraft,
  liveController, liveDocker, liveMinecraft, reportReview, pairReview, managerReview, labReview, recordedReview } : report, null, 2));
else {
  printReport(controller ? 'Bundled AMP' : 'AMP', report);
  if (controller) {
    printReport('AMP 2.8.0.8 controller', controller);
    printReport('AMP 2.8.0.10 Minecraft manager', minecraft);
    console.log(`Recorded live controller execution on ${liveController.asOf} succeeded for ${liveController.succeeded}/${liveController.declared} methods. ${liveController.declined.length} declined, ${liveController.unverified.length} unverified.`);
    printLiveAccess('the controller', liveController);
    console.log(`Docker ADS ${liveDocker.version} verified ${liveDocker.succeeded}/${liveDocker.declared} methods in ${liveDocker.verifiedRuns} clean runs on ${liveDocker.asOf}.`);
    printLiveAccess('the isolated controller', liveDocker);
    console.log(`Recorded live Minecraft execution on ${liveMinecraft.asOf} succeeded for ${liveMinecraft.succeeded}/${liveMinecraft.declared} methods on both managers. ${liveMinecraft.declined.length} declined, ${liveMinecraft.unverified.length} unverified.`);
    printLiveAccess('each Minecraft manager', liveMinecraft);
    if (labReview) {
      console.log(`Verified ${labReview.reports} selected manager reports against their journals and checked both local world archives.`);
      if (labReview.controls) {
        const { restarts, repeatedPreflights, suspensions, viewChanges, recoveredViews } = labReview.controls;
        console.log(`Verified ${restarts} individual restarts and ${suspensions} suspension cycles. Repeated preflights: ${repeatedPreflights}.`);
        console.log(`Confirmed view changes with restoration: ${viewChanges}. Separate recoveries after interrupted changes: ${recoveredViews}.`);
      }
      if (labReview.access) console.log('The signed-in controller confirmed access to both stopped lab managers.');
      if (labReview.labels) console.log(`Verified temporary display labels and restoration on ${labReview.labels} managers.`);
      if (labReview.deployments) {
        console.log(`Verified ${labReview.deployments.histories} deployment and rollback drills, ${labReview.deployments.histories * 3} console score checks and ${labReview.deployments.archives} staging archives.`);
      }
      if (labReview.runningDeployments) {
        console.log(`Verified ${labReview.runningDeployments.histories} running-game drills, ${labReview.runningDeployments.histories * 5} console score checks and ${labReview.runningDeployments.archives} staging archives.`);
      }
      for (const { slot, files, directories, bytes } of labReview.archives) {
        console.log(`Archive ${slot} verified ${files} files in ${directories} directories and ${bytes} uncompressed bytes.`);
      }
    }
    if (managerReview) {
      console.log(`Both restart reports confirmed persistence. ${managerReview.succeededOnBoth} methods succeeded on each manager across the selected reports.`);
      if (managerReview.gameVerified) console.log('Both games passed configuration, installation, first boot, saved marker, reload, restart and shutdown checks.');
      if (managerReview.maintenanceVerified) console.log('Both managers returned diagnostics, kept the installed release and resumed after suspension.');
      if (managerReview.recoveryVerified) console.log('Both restored save copies loaded the expected score and both original worlds were verified after shutdown.');
      if (managerReview.resourcesVerified) console.log('Both managers verified store availability, filters, categories, search and matching entry IDs.');
      if (managerReview.backupPinsVerified) console.log('Both local fixture backups were temporarily pinned and returned to their original unpinned state.');
      if (managerReview.intervalsVerified) console.log('Both managers created, edited, toggled and removed empty intervals and recovered their original schedules.');
      if (managerReview.tasksVerified) console.log('Both managers added, edited, reordered and deleted two waits on a disabled interval and restored their schedules.');
      if (managerReview.eventsVerified) console.log('Both managers removed empty player events and matched their original schedules after restart.');
      if (managerReview.immediateVerified) console.log('Both managers ran an empty interval once, confirmed the new time twice and restored their schedules.');
      if (managerReview.scoreVerified) console.log('Both restored copies returned the saved score from a scheduled read and the original worlds were restored.');
      if (managerReview.playerVerified) console.log('Both managers returned explicit JSON null for two generated game player IDs each.');
      if (managerReview.historyVerified) console.log('Both managers returned explicit JSON null for two synthetic player history lookups each.');
      if (managerReview.auditVerified) console.log('Both managers returned two empty audit pages for dates before the lab existed.');
      if (managerReview.foldersVerified) console.log('Both managers uploaded a folder marker and read its complete bytes twice.');
      if (managerReview.integrityVerified) console.log('Both stopped saves matched their archives and original backup records. Both game ports were idle.');
      if (managerReview.sleepVerified) console.log('Both copies slept and stopped, released their original ports and returned the original saves.');
      if (managerReview.exitsVerified) console.log('Both restored copies stopped after a single forced exit. Both original saves matched the archives.');
      if (managerReview.filesVerified) console.log('Both managers verified the pinned release manifest, removed only the new local backup and retained the original archive.');
      if (managerReview.settingsVerified) console.log('Both managers retained game settings and schedules and restored the initial store selection.');
      if (managerReview.syncVerified) console.log('Both managers verified incremental sync, an empty second plan, a directory move and the downloaded contents.');
      if (managerReview.transfersVerified) console.log('Both managers resumed an upload, restored an exclusion and verified the downloaded ZIP.');
      if (managerReview.storageVerified) {
        console.log('Both managers passed linked archive, multipart transfer, local backup and restore checks.');
        for (const row of managerReview.laterConfirmed) console.log(row.scope, row.operation, 'confirmed by subsequent inventory and restore.');
      }
      for (const key of ['newSuccesses', 'missingSuccesses']) if (managerReview[key].length) console.log(key, managerReview[key].join(', '));
    }
    if (pairReview) console.log('Both managers passed creation, managed login, file restoration, logout and stopped-state checks.');
    if (recordedReview) {
      const { batchReports, batchSucceeded, additionalReports, additionalSuccesses, status } = recordedReview;
      console.log('Private review ' + status + '. ' + batchReports + ' batch reports verified ' + batchSucceeded +
        ' controller methods. ' + additionalReports + ' earlier reports added ' + additionalSuccesses.length + ' distinct methods.');
      if (additionalSuccesses.length) console.log('Additional methods ' + additionalSuccesses.join(', '));
    }
    if (reportReview) {
      console.log(`Reviewed ${reportReview.reports} reports with ${reportReview.succeeded} distinct successful controller methods.`);
      for (const key of ['failed', 'unconfirmed', 'skipped', 'newSuccesses', 'missingSuccesses']) {
        if (reportReview[key].length) console.log(key, reportReview[key].join(', '));
      }
    }
  }
}
if (flags['require-live-controller'] && liveController.outstanding) process.exitCode = 1;
if (flags['require-live-docker'] && liveDocker.outstanding) process.exitCode = 1;
if (flags['require-live-minecraft'] && liveMinecraft.outstanding) process.exitCode = 1;
if (reportReview && !reportReview.matchesRecordedSuccesses) process.exitCode = 1;
if (managerReview && !managerReview.matchesSelectedStages) process.exitCode = 1;
if (labReview && !managerReview.matchesRecordedSuccesses) process.exitCode = 1;
if (contractsDiffer) process.exitCode = 1;

function documentation() {
  const code = value => '`' + value + '`';
  const row = (label, value) => {
    const { matched, declared, matchedParameters, declaredParameters, mcpExecutable, access } = value;
    return `| ${label} | ${matched}/${declared} | ${matchedParameters}/${declaredParameters} | ${access.read} | ${access.restricted} | ${access.write} | ${mcpExecutable} | ${access.client} |`;
  };
  const modules = [...new Set([...Object.keys(controller.byModule), ...Object.keys(minecraft.byModule)])]
    .filter(name => controller.byModule[name]?.declared || minecraft.byModule[name]?.declared);
  const results = (table, key) => {
    const { total, succeeded, declined, unverified } = table[key];
    return `| ${key} | ${total} | ${succeeded} | ${declined} | ${unverified} |`;
  };
  const field = (name, source, key) => source.byModule[name]?.[key] ?? 0;
  const outcome = (info, source) => {
    if (source.successful.includes(info.operation)) return 'Succeeded';
    if (source.declined.includes(info.operation)) return 'Declined';
    if (source.unconfirmed?.some(row => row.method === info.operation)) return 'Unconfirmed';
    return source.unverified.includes(info.operation) ? 'Unverified' : 'Outside scope';
  };
  const lines = [
    '# AMP API coverage', '',
    '<!-- Generated with npm run docs:amp. Edit scripts/amp-coverage.mjs and the native policy instead. -->', '',
    'Counts compare parameter declarations, return types and named SDK methods with the MCP catalog. Each method has local validation and transport tests. [Live validation](AMP_LIVE_VALIDATION.md) records which operations actually succeeded on AMP.', '',
    '| Snapshot | Methods | Parameters | Default reads | Restricted reads | Writes | MCP executable | Client only |',
    '| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |',
    row('[Bundled](../config/AMP_API_Spec.json)', report),
    row('[Signed-in controller 2.8.0.8](../packages/amp-client/spec/2.8.0.8-controller.json)', controller),
    row('[Minecraft manager 2.8.0.10](../packages/amp-client/spec/2.8.0.10-minecraft.json)', minecraft), '',
    `The controller includes all ${report.declared} bundled names, ${controller.declared - report.declared} more methods and ${AMP_CONTROLLER_REVISIONS.length} revised signatures. The Minecraft manager also exposes game, analytics and backup methods. The SDK retains four legacy backup helpers and covers ${catalog.size} unique names in total. Overlapping names count only once in that total.`, '',
    '| Module | Bundled matches | Controller matches | Minecraft matches | Controller MCP executable | Controller client only |',
    '| --- | ---: | ---: | ---: | ---: | ---: |',
    ...modules.map(name => `| ${name} | ${field(name, report, 'matched')} | ${field(name, controller, 'matched')} | ${field(name, minecraft, 'matched')} | ${field(name, controller, 'mcpExecutable')} | ${field(name, controller, 'clientOnly')} |`),
    `| **Total** | **${report.matched}** | **${controller.matched}** | **${minecraft.matched}** | **${controller.mcpExecutable}** | **${controller.access.client}** |`, '',
    '## Signed-in controller execution', '',
    `The [recorded outcomes](../packages/amp-client/spec/2.8.0.8-execution.json) cover ${liveController.succeeded} successful methods on ${liveController.asOf}. The SDK made these calls. Access levels describe how MCP would handle the same names. Unverified methods have no successful or declined call recorded in this check. The optional backup plugin is outside the controller inventory.`, '',
    '| MCP access | Declared | Succeeded | Declined | Unverified |', '| --- | ---: | ---: | ---: | ---: |',
    ...['read', 'restricted', 'write', 'client'].map(access => results(liveController.byAccess, access)),
    `| **Total** | **${liveController.declared}** | **${liveController.succeeded}** | **${liveController.declined.length}** | **${liveController.unverified.length}** |`, '',
    '### Execution by area', '',
    'Each controller method belongs to one area. The [acceptance plan](AMP_LIVE_VALIDATION.md#remaining-acceptance-work) describes where to test the remaining methods. Calls on a game manager count only in its own report.', '',
    '| Area | Declared | Succeeded | Declined | Unverified |', '| --- | ---: | ---: | ---: | ---: |',
    ...Object.keys(liveController.byArea).sort().map(area => results(liveController.byArea, area)), '',
    '## Isolated Docker controller execution', '',
    `The [Docker record](../packages/amp-client/spec/2.8.0.10-docker-execution.json) covers ${liveDocker.succeeded} of ${liveDocker.declared} methods across ${liveDocker.verifiedRuns} clean runs of ADS ${liveDocker.version} on ${liveDocker.asOf}. All ${liveDocker.parameters} parameters matched the earlier controller catalog. Of the ${liveDocker.outstanding} remaining methods, ${liveDocker.unconfirmed.length} returned an acknowledgement without a verified effect. See the [Docker procedure](AMP_DOCKER_LAB.md) for checks and limitations.`, '',
    '| Area | Declared | Succeeded | Declined | Unverified |', '| --- | ---: | ---: | ---: | ---: |',
    ...Object.keys(liveDocker.byArea).sort().map(area => results(liveDocker.byArea, area)), '',
    '### Remaining Docker checks', '',
    'Each outstanding method appears once in this plan. The JSON report lists the exact methods in `liveDocker.remainingByRequirement`. A requirement is a testing prerequisite and does not authorize running a test on a shared system.', '',
    '| Test area | Open methods | What the test needs |', '| --- | ---: | --- |',
    ...liveDocker.remainingByRequirement.map(row => `| ${row.name} | ${row.methods.length} | ${row.requirement} |`),
    `| **Total** | **${liveDocker.outstanding}** | |`, '',
    '## Minecraft manager execution', '',
    `The [Minecraft results](../packages/amp-client/spec/2.8.0.10-execution.json) count the ${liveMinecraft.succeeded} methods that succeeded on **each** disposable manager on ${liveMinecraft.asOf}. Each manager used a separate sign-in. The [restart check](AMP_LAB.md#verify-files-after-a-manager-restart) verifies both synthetic files after the AMP manager starts. The [game test](AMP_LAB.md#verify-a-live-minecraft-world) separately checks stable release installation, first boot, a saved scoreboard value, manager reload, game restart and shutdown.`, '',
    'Both managers passed the [local backup and restore drill](AMP_LAB.md#verify-archives-and-local-backup-restoration) and verified multipart writes. Each manager also pinned its local fixture backup temporarily and confirmed the original flag after restoration. Both also passed the [transfer checks](AMP_LAB.md#check-interrupted-uploads-exclusions-and-zip-downloads). The legacy append remains unverified. For `UploadFolder`, both managers accepted `RelativePath` and `Base64Data` and returned the expected bytes twice. See the [schedule checks](AMP_LIVE_VALIDATION.md#schedule-and-upload-checks) for the interval, task and event results.', '',
    '| MCP access | Declared | Succeeded | Declined | Unverified |', '| --- | ---: | ---: | ---: | ---: |',
    ...['read', 'restricted', 'write', 'client'].map(access => results(liveMinecraft.byAccess, access)),
    `| **Total** | **${liveMinecraft.declared}** | **${liveMinecraft.succeeded}** | **${liveMinecraft.declined.length}** | **${liveMinecraft.unverified.length}** |`, '',
    '### Manager execution by area', '',
    '| Area | Declared | Succeeded | Declined | Unverified |', '| --- | ---: | ---: | ---: | ---: |',
    ...Object.keys(liveMinecraft.byArea).sort().map(area => results(liveMinecraft.byArea, area)), '',
    '## Access levels', '',
    '- **read** is enabled by default.',
    '- **restricted** requires an exact launcher grant.',
    '- **write** requires a grant and explicit confirmation.',
    '- **client** requires the trusted SDK. MCP can describe and validate the request offline.', '',
    'MCP previews are the default. A question mark marks an optional parameter. A nullable field can be required. Use the exact casing shown here.', '',
    'A settings refresh with `Core/GetSettingValues` requires write confirmation. Secret-bearing inputs require the trusted client. Preview the request to check its effective access.', '',
  ];
  for (const profile of AMP_CONTRACT_PROFILES.filter(name => name !== 'bundled')) {
    lines.push('## Alternate signatures observed ' + profile, '',
      'The module tables use the original signatures for shared names. Select ' + code(profile) + ' for the following signatures after a [live check](AMP_API_GUIDE.md#check-a-live-controller). The date identifies the observation. The source column below marks when a method first appeared in the catalog.', '',
      '| Operation | Parameters | Returns | Access |', '| --- | --- | --- | --- |');
    for (const operation of profile === '2026-12-13' ? AMP_MINECRAFT_REVISIONS : AMP_CONTROLLER_REVISIONS) {
      const info = ampOperationInfo(operation, profile);
      const params = info.parameters.map(p => code(p.name + (p.optional ? '?' : '') + ' ' + p.type)).join(', ') || 'None';
      lines.push('| ' + code(operation) + ' | ' + params + ' | ' + code(info.returns) + ' | ' + nativePolicy(operation).access + ' |');
    }
    lines.push('');
  }
  for (const group of [...new Set(AMP_OPERATIONS.map(k => catalog.get(k).module))]) {
    const methods = [...catalog.values()].filter(item => item.module === group);
    lines.push('## ' + group, '');
    if (group === 'LocalFileBackupPlugin') lines.push('The Minecraft manager uses the 2026-12-13 backup signatures above. The older DeleteBackup helper remains available for legacy installations.', '');
    lines.push('| Operation | Area | Parameters | Returns | Access | Source | Live controller | Docker ADS | Live Minecraft |', '| --- | --- | --- | --- | --- | --- | --- | --- | --- |');
    for (const info of methods) {
      const { access, area } = nativePolicy(info.operation);
      const parameters = info.parameters.map(p => code(p.name + (p.optional ? '?' : '') + ' ' + p.type)).join(', ') || 'None';
      lines.push(`| ${code(info.operation)} | ${area} | ${parameters} | ${code(info.returns)} | ${access} | ${info.source} | ${outcome(info, liveController)} | ${outcome(info, liveDocker)} | ${outcome(info, liveMinecraft)} |`);
    }
    lines.push('');
  }
  return lines.join('\n');
}
if (!process.exitCode && flags['write-docs']) fs.writeFileSync(docs, documentation());
if (flags['check-docs'] && (!fs.existsSync(docs) || fs.readFileSync(docs, 'utf8').replace(/\r\n/g, '\n') !== documentation())) {
  throw new Error('AMP coverage reference is stale. Run npm run docs:amp after building.');
}
