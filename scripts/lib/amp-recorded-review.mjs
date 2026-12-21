// Reproduce the current two-manager acceptance suite and the exact controller
// inputs together. The private manifest checks consistency within trusted files.
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { assertSafeTarget, canonicalLocalPath, operationStateDir } from '@amp-manager/sync-engine';

const label = value => typeof value === 'string' && /^[a-zA-Z0-9]{4,10}$/.test(value);
const hash = data => createHash('sha256').update(data).digest('hex');
const reportName = s => typeof s === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9.-]{0,122}\.json$/.test(s) &&
  !s.includes('..') && !/[.-]preview\.json$/.test(s);
const stages = ['controls', 'labels', 'deployments', 'running', 'sync', 'settings', 'files', 'exits', 'integrity',
  'intervals', 'tasks', 'immediate', 'events', 'folders', 'audit', 'player', 'history'];
const problem = 'Expected a valid private review with matching controller reports and manager journals.';
const ensure = valid => { if (!valid) throw new Error(problem); };

function readSelection(file) {
  const stat = fs.lstatSync(file);
  ensure(stat.isFile() && stat.nlink === 1 && stat.size <= 128 * 1024);
  const value = JSON.parse(fs.readFileSync(file, 'utf8'));
  ensure([1, 2].includes(value?.version) && Array.isArray(value.named) && value.named.length > 0 &&
    Array.isArray(value.additional) && value.named.length + value.additional.length <= 512);
  return value;
}

export function prepareRecordedReview(input) {
  const save = input['save-review'], load = input['verify-recorded'];
  if (save === undefined && load === undefined) return;
  const saving = save !== undefined;
  const allowed = saving ? ['save-review', 'verify-lab', 'review-report', 'checkpoint', 'schedule-checkpoint',
    'history-checkpoint', 'deployment-run', 'json'] :
    ['verify-recorded', 'json', 'require-live-controller', 'require-live-minecraft', 'require-live-docker'];
  if (!label(saving ? save : load) || Object.keys(input).some(k => !allowed.includes(k))) {
    throw new Error('Use a 4 to 10 character alphanumeric review label and only the corresponding review options.');
  }
  try {
    const state = operationStateDir();
    const directory = assertSafeTarget(path.join(state, 'lab-reviews'));
    const file = assertSafeTarget(path.join(directory, 'review-' + (saving ? save : load).toUpperCase() + '.json'));
    const root = assertSafeTarget(path.join(state, 'lab-reports'));
    const selection = saving ? undefined : readSelection(file);
    // The first saved reviews predate the paired controller access check.
    const version = saving ? 2 : selection.version;
    const params = saving ? {
      batch: input['verify-lab'], checkpoint: input.checkpoint, scheduleCheckpoint: input['schedule-checkpoint'],
      historyCheckpoint: input['history-checkpoint'], deploymentRun: input['deployment-run'],
    } : selection.params;
    const { batch, checkpoint, scheduleCheckpoint, historyCheckpoint, deploymentRun } = params;
    ensure(label(batch) && [checkpoint, scheduleCheckpoint, historyCheckpoint].every(s => s === undefined || label(s)) &&
      (deploymentRun === undefined || (typeof deploymentRun === 'string' && /^(?:[2-9]|[1-9][0-9])$/.test(deploymentRun))));
    const prefix = batch.toUpperCase() + '.';
    const additional = saving ? (input['review-report'] ?? []).map(name => {
      const target = assertSafeTarget(name);
      ensure(canonicalLocalPath(path.dirname(target)) === canonicalLocalPath(root));
      return path.basename(target);
    }) : selection.additional;
    ensure(additional.length <= 128 && additional.every(name => reportName(name) && !name.toUpperCase().startsWith(prefix)));
    const pinned = saving ? undefined : new Set(selection.named);
    ensure(saving || selection.named.every(name => reportName(name) && name.startsWith(prefix)));
    const flags = {
      ...Object.fromEntries(stages.map(s => ['verify-' + s, true])),
      'verify-access': version === 2, 'verify-lab': batch, checkpoint, 'schedule-checkpoint': scheduleCheckpoint,
      'history-checkpoint': historyCheckpoint, 'deployment-run': deploymentRun,
      'review-batch': batch, 'review-report': additional.map(name => path.join(root, name)),
      json: input.json, 'require-live-controller': input['require-live-controller'],
      'require-live-minecraft': input['require-live-minecraft'], 'require-live-docker': input['require-live-docker'],
    };
    const named = [], digests = new Map(), journals = new Map(), batchMethods = new Set();
    let inBatch = false;
    return {
      flags,
      include: name => saving || pinned.has(name),
      report(name, member, raw) {
        ensure(reportName(name) && !digests.has(name));
        inBatch = member;
        if (member) named.push(name);
        digests.set(name, hash(raw));
      },
      success(operation) { if (inBatch) batchMethods.add(operation); },
      journal(stage, history, saved) {
        const name = prefix + stage + '.json';
        ensure(digests.get(name) === hash(saved) && !journals.has(name));
        journals.set(name, hash(history));
      },
      finish(review, managers, lab, contractsMatch) {
        ensure(named.length + additional.length === review.reports && journals.size === lab.journals);
        const summary = { batchReports: named.length, batchSucceeded: batchMethods.size, additionalReports: additional.length,
          additionalSuccesses: review.successful.filter(op => !batchMethods.has(op)) };
        // Sort names for repeatability across filesystems. Fingerprint the bytes
        // used in both verifiers, never re-read files after verification.
        const config = Object.fromEntries(Object.entries({ batch, checkpoint, scheduleCheckpoint, historyCheckpoint, deploymentRun })
          .filter(([, value]) => value !== undefined));
        const record = { version, params: config, named: named.sort(), additional: [...additional].sort() };
        const digest = hash(JSON.stringify([record, [...digests].sort(), [...journals].sort()]));
        const current = { ...record, digest };
        ensure(saving || isDeepStrictEqual(current, selection));
        if (!contractsMatch || !review.matchesRecordedSuccesses || !managers.matchesRecordedSuccesses ||
            !managers.matchesSelectedStages) return { ...summary, status: 'incomplete' };
        if (saving) {
          try {
            fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
            fs.writeFileSync(assertSafeTarget(file), JSON.stringify(current, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
          } catch { throw new Error('Could not save the private review. Use a new label in a writable state directory.'); }
        }
        return { ...summary, status: saving ? 'saved' : 'verified' };
      },
    };
  } catch { throw new Error(problem); }
}
