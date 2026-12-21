// A single named batch can exceed the explicit path limit on Windows.
// Keep selection local to the lab report directory and open one file at a
// time. An operator may also select earlier, individual controller reports.
import fs from 'node:fs';
import path from 'node:path';
import { assertSafeTarget, canonicalLocalPath, operationStateDir } from '@amp-manager/sync-engine';

const maxFile = 2 * 1024 * 1024;
const maxBatch = 64 * 1024 * 1024;

export function readReport(file, observe) {
  try {
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.size > maxFile) throw new Error();
    const data = fs.readFileSync(file);
    const report = JSON.parse(data.toString('utf8'));
    observe?.(data);
    return report;
  } catch { throw new Error('Expected a private AMP report in a regular local JSON file of at most 2 MiB.'); }
}

export function* controllerBatch(label, additional = [], recorded) {
  if (typeof label !== 'string' || !/^[a-zA-Z0-9]{4,10}$/.test(label)) throw new Error('Use --review-batch with a 4 to 10 character alphanumeric label.');
  try {
    const prefix = label.toUpperCase() + '.';
    const root = assertSafeTarget(path.join(operationStateDir(), 'lab-reports'));
    const selected = new Set();
    const files = [];
    let bytes = 0;
    const include = (file, named) => {
      const target = assertSafeTarget(file);
      const key = canonicalLocalPath(target);
      const stat = fs.lstatSync(target);
      bytes += stat.size;
      if (selected.has(key) || !stat.isFile() || stat.nlink !== 1 || !stat.size || stat.size > maxFile ||
          selected.size >= 512 || bytes > maxBatch) throw new Error();
      selected.add(key);
      files.push({ target, named });
    };
    const directory = fs.opendirSync(root);
    try {
      for (let row; (row = directory.readSync());) {
        const name = row.name;
        if (!name.startsWith(prefix) || !name.endsWith('.json') || (recorded && !recorded.include(name))) continue;
        const stage = name.slice(prefix.length, -5);
        if (stage === 'preview' || stage.endsWith('-preview')) continue;
        if (!/^[a-z0-9]+(?:-[a-zA-Z0-9]+){0,3}$/.test(stage)) throw new Error();
        include(path.join(root, name), true);
      }
    } finally { directory.closeSync(); }
    if (!files.length) throw new Error();
    for (const file of additional) include(file, false);
    for (const { target, named } of files) {
      const report = readReport(target, data => recorded?.report(path.basename(target), named, data));
      if ((named && !['execute', 'reconcile'].includes(report.mode)) || (recorded && report.mode === 'preview')) throw new Error();
      yield report;
    }
  } catch {
    // A malformed report or a filesystem exception may include private data.
    throw new Error('Expected a complete controller batch with distinct reports, at most 512 files of 2 MiB each and 64 MiB in total.');
  }
}
