// Separate, opt-in provisioning drill. A preview is authenticated but read-only.
import fs from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { assertSafeTarget, operationStateDir, withPathOperation } from '@amp-manager/sync-engine';
import { readFlags } from './lib/cli-args.mjs';
import { loginSwitches, temporaryClient, validateLoginMode } from './lib/amp-sign-in.mjs';
import { createEvidence, failureCode, invalid } from './lib/amp-evidence.mjs';
import { attachGameEvidence, rejectedGameAttempt, retainedAgreement } from './lib/amp-lab-game.mjs';
import { checkSavedArchive } from './lib/amp-lab-save.mjs';
import { interruptedView } from './lib/amp-lab-controls.mjs';
import { deploymentNumber, deploymentSuffix, preflightDeployment } from './lib/amp-lab-deploy.mjs';
import { attachCapacitySource, attachPreviousDeployments, attachRestoreEvidence, checkPreviousRestore, completedPair, priorCycle, recheckLab } from './lib/amp-lab-recheck.mjs';
import { restoredEventSource } from './lib/amp-lab-event.mjs';
import { transferMethods } from './lib/amp-lab-transfers.mjs';
import { interruptedPair, labOptions, labRequests, reconcileLab, runLab, verifiedProbe } from './lib/amp-lab.mjs';

const exercises = ['files', 'sync', 'chunks', 'uploadstatus', ...Object.keys(transferMethods), 'archive', 'backup', 'inventory', 'inspect', 'restore', 'sticky',
  'gameplan', 'gameconfig', 'configure', 'layout', 'metadata', 'install', 'release',
  'boot', 'reload', 'resources', 'store', 'storefilters', 'scheduleplan', 'auditwindow', 'emptyhistory', 'emptyplayer', 'manageraccess', 'intervaltrial', 'taskplace', 'runwait', 'runstamp', 'emptystamp', 'eventempty', 'eventreturn', 'protocol', 'worldplan', 'snapshot', 'stageworld', 'playback', 'deploy', 'deployrunning', 'diagnostics', 'versions', 'settingscache', 'manifest', 'backupspace', 'backupcopy', 'integrity', 'forceexit', 'sleepcycle', 'scorepulse', 'pause', 'cycle', 'adslabel', 'adsview', 'adspause', 'recoverview'];

const evidence = createEvidence();
const { report, check } = evidence;
let output;

function reportPath(batch, mode) {
  const directory = assertSafeTarget(path.join(operationStateDir(), 'lab-reports'));
  return assertSafeTarget(path.join(directory, batch.toUpperCase() + '.' + mode + '.json'));
}

function reserveOutput(batch, mode) {
  const file = reportPath(batch, mode);
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    return fs.openSync(file, 'wx', 0o600);
  } catch { invalid('cannot-reserve-lab-report'); }
}

async function lab() {
  let flags;
  try {
    flags = readFlags(['batch', 'target', 'first-port', 'check-prior', 'recheck', 'exercise', 'checkpoint', 'deployment-run'], ['execute', 'reconcile', 'private-panel', 'java-template', 'managed-login', 'manager-reads',
      ...loginSwitches, 'signatures', 'require-full-catalog', 'save-report', 'resume', 'accept-minecraft-eula', 'observe', 'mcp']);
  } catch { invalid('invalid-command-options'); }
  validateLoginMode(flags);
  const deploymentRun = deploymentNumber(flags['deployment-run']);
  if (deploymentRun > 1 && !['deploy', 'deployrunning'].includes(flags.exercise)) invalid('invalid-deployment-run');
  if (flags.reconcile && ['execute', 'target', 'first-port', 'private-panel', 'java-template', 'managed-login', 'manager-reads', 'check-prior', 'resume', 'recheck'].some(name => flags[name] !== undefined)) {
    invalid('reconcile-cannot-provision');
  }
  if (flags.resume && (!flags['java-template'] || !flags['managed-login'] || !flags['save-report']
      || !flags['require-full-catalog'] || flags['check-prior'] || flags.target)) invalid('invalid-resume-options');
  if (Boolean(flags['accept-minecraft-eula']) !== (flags.exercise === 'boot')) invalid('explicit-minecraft-agreement-required');
  if (flags.checkpoint && (!['inspect', 'restore', 'sticky', 'scheduleplan', 'emptyhistory', 'backupspace', 'backupcopy', 'integrity'].includes(flags.exercise) ||
      !/^[a-zA-Z0-9]{4,10}$/.test(flags.checkpoint))) invalid('invalid-inspection-label');
  if (flags.exercise && (!flags.recheck || !exercises.includes(flags.exercise))) invalid('invalid-storage-exercise');
  if (flags.mcp && (!flags.observe || flags['managed-login'])) invalid('invalid-observation-options');
  if (flags.observe && (!flags.recheck || flags.exercise || flags.execute || flags['save-report'])) invalid('invalid-observation-options');
  if (flags.recheck && (!['A', 'B'].includes(flags.recheck) || (!flags.observe && (!flags['managed-login'] || !flags['save-report'])) ||
      !flags['require-full-catalog'] || ['check-prior', 'resume', 'target', 'first-port', 'private-panel', 'java-template', 'manager-reads']
        .some(name => flags[name] !== undefined))) invalid('invalid-recheck-options');
  const items = labOptions(flags);
  const previous = flags['check-prior'];
  if (previous && (!/^[a-zA-Z0-9]{4,10}$/.test(previous) || previous.toUpperCase() === flags.batch.toUpperCase())) {
    invalid('invalid-prior-batch');
  }
  // Provisioning and first startup can outlast an ordinary metadata read.
  // Allow time for one response. A timeout never triggers a second write.
  const client = temporaryClient(flags.execute ? 120_000 : undefined);
  report.mode = flags.reconcile ? 'reconcile' : flags.execute ? 'execute' : 'preview';
  report.requireFullCatalog = Boolean(flags['require-full-catalog']);
  if (!flags.reconcile && !flags.recheck) report.pair = items.map(({ slot, name, port }) => ({ slot, name, port, created: false, restored: false, stopped: false }));
  const directory = assertSafeTarget(path.join(operationStateDir(), 'lab'));
  const journalPath = (batch, stage = '') => assertSafeTarget(path.join(directory, 'pair-' + batch.toUpperCase() + (stage ? '.' + stage : '') + '.jsonl'));
  const stages = ['', 'resume', 'resume-2'];
  const readPrivate = file => {
    if (!fs.existsSync(file)) invalid('missing-lab-journal');
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.size > 2 * 1024 * 1024) invalid('invalid-lab-journal');
    return fs.readFileSync(file, 'utf8');
  };
  const loadRequests = (batch = flags.batch) => {
    const records = [readPrivate(journalPath(batch))];
    for (const stage of stages.slice(1)) {
      const file = journalPath(batch, stage);
      if (fs.existsSync(file)) records.push(readPrivate(file));
    }
    return labRequests(records.map(text => text.trimEnd()).join('\n'), batch);
  };
  const loadResume = () => {
    if (fs.existsSync(journalPath(flags.batch, 'resume-2'))) invalid('existing-lab-journal');
    const proof = interruptedPair(readPrivate(journalPath(flags.batch)), readPrivate(reportPath(flags.batch, 'execute')), flags.batch);
    const first = journalPath(flags.batch, 'resume');
    if (fs.existsSync(first)) {
      proof.probe = verifiedProbe(readPrivate(first), readPrivate(reportPath(flags.batch, 'resume')), proof);
    }
    return proof;
  };
  const loadCompleted = async () => {
    const runs = [];
    for (const stage of stages) {
      const file = journalPath(flags.batch, stage);
      if (stage && !fs.existsSync(file)) continue;
      if (stage === 'resume-2' && runs.length !== 2) invalid('unverified-completed-pair');
      runs.push({ history: readPrivate(file), saved: readPrivate(reportPath(flags.batch, stage || 'execute')) });
    }
    const completed = completedPair(flags.batch, runs);
    if (flags.exercise === 'restore') {
      // Inspection labels permit a fresh snapshot after a pre-write mismatch.
      // Never permit a second restore or replay any uncertain manager action.
      const prefix = 'pair-' + flags.batch.toUpperCase() + '.restore-' + flags.recheck;
      for (const file of fs.readdirSync(directory).filter(name => name.startsWith(prefix) && name.endsWith('.jsonl'))) {
        const previousStage = file.slice(('pair-' + flags.batch + '.').length, -6);
        if (!/^restore-[AB](?:-[A-Z0-9]{4,10})?$/.test(previousStage)) invalid('existing-lab-journal');
        const lines = readPrivate(journalPath(flags.batch, previousStage)).trimEnd().split('\n').map(line => JSON.parse(line));
        const receipt = JSON.parse(readPrivate(reportPath(flags.batch, previousStage)));
        checkPreviousRestore(completed, flags.recheck, lines, receipt);
      }
    }
    const loadStage = stage => ({
      history: readPrivate(journalPath(flags.batch, stage)), saved: readPrivate(reportPath(flags.batch, stage)),
    });
    attachRestoreEvidence(completed, flags, loadStage);
    if (flags.exercise === 'eventreturn') completed.priorEvent = restoredEventSource(completed, flags.recheck, loadStage);
    for (const [stage, key] of [['configure', 'previousConfig'], ['install', 'previousInstall']]) {
      const file = stage + '-' + flags.recheck;
      if ((flags.exercise === stage && fs.existsSync(journalPath(flags.batch, file))) ||
          fs.existsSync(journalPath(flags.batch, file + '-2'))) {
        completed[key] = rejectedGameAttempt(completed, flags, stage, loadStage);
      }
    }
    if (['boot', 'reload', 'protocol', 'worldplan', 'snapshot', 'stageworld', 'playback', 'deploy', 'deployrunning', 'versions', 'settingscache', 'manifest', 'backupspace', 'backupcopy', 'integrity', 'forceexit', 'sleepcycle', 'scorepulse', 'pause', 'cycle', 'adslabel', 'adsview', 'adspause', 'recoverview'].includes(flags.exercise)) {
      const bootKey = 'boot-' + flags.recheck;
      if ((flags.exercise === 'boot' && fs.existsSync(journalPath(flags.batch, bootKey))) ||
          fs.existsSync(journalPath(flags.batch, bootKey + '-2'))) retainedAgreement(completed, flags.recheck, loadStage);
    }
    attachGameEvidence(completed, flags, loadStage);
    if (flags.exercise === 'backupcopy') attachCapacitySource(completed, flags.recheck, loadStage);
    if (['backupspace', 'backupcopy', 'integrity', 'forceexit', 'sleepcycle', 'scorepulse'].includes(flags.exercise)) {
      await checkSavedArchive({ item: { slot: flags.recheck }, source: completed });
    }
    if (deploymentRun > 1) await attachPreviousDeployments(completed, flags.recheck, flags.exercise, deploymentRun, loadStage);
    if (flags.exercise === 'recoverview') completed.interruptedView = interruptedView(completed, flags.recheck, loadStage);
    if (flags.exercise === 'cycle' && fs.existsSync(journalPath(flags.batch, 'cycle-' + flags.recheck))) {
      completed.previousCycle = priorCycle(completed, flags.recheck, loadStage);
    }
    return completed;
  };
  if (flags.reconcile) loadRequests();
  else if (!flags.recheck && !flags.resume && stages.some(stage => fs.existsSync(journalPath(flags.batch, stage)))) invalid('existing-lab-journal');
  const resume = flags.resume && loadResume();
  if (previous) loadRequests(previous);
  const recheck = flags.recheck && await loadCompleted();
  const another = { configure: recheck?.previousConfig, install: recheck?.previousInstall, boot: recheck?.previousAgreement,
    cycle: recheck?.previousCycle }[flags.exercise];
  // An existing restore checkpoint cannot authorize a second write.
  const checkpoint = flags.checkpoint && ['inspect', 'restore', 'scheduleplan', 'emptyhistory'].includes(flags.exercise) ? '-' + flags.checkpoint.toUpperCase() : '';
  const suffix = deploymentRun > 1 ? deploymentSuffix(deploymentRun) : another ? '-2' : checkpoint;
  const stage = recheck ? (flags.exercise ?? 'recheck') + '-' + flags.recheck + suffix : resume ? (resume.probe ? 'resume-2' : 'resume') : '';
  const journal = journalPath(flags.batch, stage);
  if (recheck && !flags.observe && fs.existsSync(journal)) invalid('existing-lab-journal');
  if (['deploy', 'deployrunning'].includes(flags.exercise)) await preflightDeployment(recheck, flags.recheck, flags.exercise);
  const mode = stage ? stage + (flags.execute ? '' : '-preview') : report.mode;
  if (flags['save-report']) output = reserveOutput(flags.batch, mode);
  let fd;
  function note(event, item, target) {
    if (fd === undefined) {
      fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
      fd = fs.openSync(journal, 'wx', 0o600);
    }
    const entry = { at: new Date().toISOString(), event, slot: item?.slot };
    if (event === 'interval-add-requested') entry.marker = target;
    if (event === 'template-requested') Object.assign(entry, { target, friendly: item.name });
    if (event === 'create-requested' || event === 'identity-assigned') Object.assign(entry, { target, id: item.id, name: item.name, port: item.port,
      ...(item.friendly ? { friendly: item.friendly } : {}),
      ...(item.binding ? { binding: item.binding } : {}) });
    if (event === 'result') entry.report = evidence.finish();
    fs.writeFileSync(fd, JSON.stringify(entry) + '\n');
    fs.fsyncSync(fd);
  }
  try {
    await evidence.signIn(client, flags);
    try {
      // Login can take several minutes. Read the current slots again while
      // holding the same lock as a provisioning run.
      const run = async () => {
        if (flags.reconcile) return reconcileLab(client, evidence, flags, loadRequests());
        if (recheck) {
          if (!isDeepStrictEqual(recheck, await loadCompleted()) || (!flags.observe && fs.existsSync(journal))) invalid('recheck-evidence-changed');
          return recheckLab(client, evidence, flags, recheck, note);
        }
        if (resume && !isDeepStrictEqual(resume, loadResume())) invalid('resume-evidence-changed');
        const prior = previous && loadRequests(previous);
        if (prior) await reconcileLab(client, evidence, flags, prior);
        return runLab(client, evidence, flags, items, note, prior?.target, resume);
      };
      if (flags.observe) await run();
      else if (flags.execute || flags.reconcile || previous || resume || recheck) await withPathOperation(directory, run);
      else await run();
    } finally {
      if (client.getSessionId()) await check('controller', 'Core/Logout', () => client.api.Core.Logout());
    }
    report.success = evidence.passed();
  } catch (error) {
    report.failure = failureCode(error);
  } finally {
    if (fd !== undefined) {
      try { note('result'); }
      finally { fs.closeSync(fd); }
    }
  }
}

try { await lab(); }
catch (error) { report.success = false; report.failure = failureCode(error); }
evidence.finish();
if (output !== undefined) {
  try {
    fs.writeFileSync(output, JSON.stringify(report, null, 2) + '\n');
    fs.fsyncSync(output);
  } catch {
    report.success = false;
    report.reportError = 'lab-report-write-failed';
  } finally { fs.closeSync(output); }
}
console.log(JSON.stringify(report, null, 2));
if (!report.success) process.exitCode = 1;
