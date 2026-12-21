import { expect } from "vitest";
import { digest, validateReceipts, type Report, type ReceiptReader } from "./lab-receipt-fixtures.js";

const storage = "../../../scripts/lib/amp-storage-evidence.mjs";
const files = "../../../scripts/lib/amp-file-evidence.mjs";
const exits = "../../../scripts/lib/amp-exit-evidence.mjs";
const settings = "../../../scripts/lib/amp-resource-evidence.mjs";
const { verifyStorage } = await import(storage);
const { verifySpaceReceipt, verifyCopyReceipt } = await import(files);
const { verifyRestoredExit } = await import(exits);
const { verifyManagerSettings } = await import(settings);
const scope = "lab-A";
const status = "Core/GetStatus", tasks = "Core/GetTasks", updates = "Core/GetUpdates";
const ok = (operation: string) => ({ scope, operation, ok: true });
const readChunk = "FileManagerPlugin/ReadFileChunk";
const backups = "LocalFileBackupPlugin/GetBackups";

function checkStorage(read: ReceiptReader) {
  const validate = validateReceipts(read);
  const grouped = (slot: string) => Object.fromEntries([
    "archive", "backup", "inventory", "chunks", "inspect", "restore", "sticky", "resumepart", "exclusion", "zipfolder",
  ].map(step => [step, read(step + "-" + slot + (["inspect", "restore"].includes(step) ? "-SAFE1" : ""))]));
  const first = grouped("A"), second = grouped("B");
  const run = () => verifyStorage([...Object.values(first), ...Object.values(second)], validate);
  expect(run().transfers).toBe(true);

  // A sibling ZIP requires a listing and a complete content read after the request.
  const zip = first.zipfolder;
  const download = zip.checks.findIndex(c => c.operation === "FileManagerPlugin/DownloadFolderAsZip");
  expect(zip.recheck.folderZip.kind).toBe("inline");
  zip.recheck.folderZip.kind = "sibling";
  expect(run).toThrow("linked storage reports");
  zip.checks.splice(download + 1, 0, ok("FileManagerPlugin/GetDirectoryListing"), ok(readChunk));
  expect(run().transfers).toBe(true);

  // A single earlier marker must be read. If there are none or several,
  // evidence cannot claim a read from one of them.
  const { archive, chunks, inspect, restore, sticky } = first;
  archive.recheck.priorMarker = "unchanged";
  chunks.recheck.priorMarker = "multiple";
  expect(run).toThrow("linked storage reports");
  archive.checks.splice(archive.checks.findIndex(c => c.operation === readChunk), 0, ok(readChunk));
  for (const item of [inspect, restore]) {
    Object.assign(item.recheck.sourceReports, { archive: digest(archive), chunks: digest(chunks) });
  }
  restore.recheck.inspectionReport = digest(inspect);
  sticky.recheck.backupPin.restoreReport = digest(restore);
  expect(run().pins).toBe(true);
  chunks.recheck.priorMarker = "unrecognized";
  expect(run).toThrow("linked storage reports");
}

function checkSettings(read: ReceiptReader) {
  const validate = validateReceipts(read), reports: Report[] = [];
  const games = Object.fromEntries(["A", "B"].map(slot => [
    slot, Object.fromEntries(["gameplan", "gameconfig", "configure", "install", "boot", "reload"].map(step =>
      [step, read(step + "-" + slot)])),
  ]));
  for (const slot of ["A", "B"]) {
    const cache = read("settingscache-" + slot), interval = read("scheduleplan-" + slot + "-READ1");
    const summary = interval.recheck.schedulePlan;
    const counts = { [slot === "A" ? "Triggers" : "triggers"]: 0 };
    cache.recheck.settingsCache.schedule = { counts };
    Object.assign(summary, { counts, configured: 0, active: 0, unknown: 0, attached: 0, intervals: 0, inspected: 0 });
    delete summary.fields;
    delete summary.detailFields;
    const lookup = interval.checks.findIndex(c => c.operation === "Core/GetTimeIntervalTrigger");
    expect(lookup).toBeGreaterThan(0);
    interval.checks.splice(lookup, 2);
    reports.push(cache, interval, read("storefilters-" + slot));
  }
  const review = () => verifyManagerSettings(reports, games, validate);
  expect(review).not.toThrow();
  reports[1].recheck.schedulePlan.inspected = 1;
  expect(review).toThrow();
}

function checkBackups(read: ReceiptReader) {
  const validate = validateReceipts(read);
  const space = read("backupspace-A"), copy = read("backupcopy-A"), row = space.recheck;
  const restore = read("restore-A-SAFE1");
  const source = { gameProof: row.gameProof, version: row.gameVersion, inspectionReport: digest(read("inspect-A-SAFE1")),
    backupPlan: read("worldplan-A").recheck.backupPlan,
    pinSource: { fingerprint: restore.recheck.fingerprints.backup, restoreReport: digest(restore) },
    spaceReport: digest(space) };
  const inspect = () => verifySpaceReceipt(space, validate(space), source);
  expect(inspect()).toBe(source.spaceReport);
  row.backupSpace.allowed = false;
  expect(inspect).toThrow();
  space.checks = space.checks.filter(c => c.operation !== "Core/CurrentSessionHasPermission");
  expect(inspect()).toBe(digest(space));
  delete row.backupSpace.limits;
  expect(inspect).toThrow("Unverified manager file");

  const review = () => verifyCopyReceipt(copy.recheck, validate(copy), source);
  expect(review).not.toThrow();
  const start = copy.checks.findIndex(c => c.operation === "LocalFileBackupPlugin/TakeBackup");
  copy.recheck.temporaryBackup.creation.unshift("busy", "waiting");
  expect(review).toThrow();
  copy.checks.splice(start + 1, 0, ...[status, tasks, status, tasks, backups].map(ok));
  expect(review).not.toThrow();
}

function checkDelayedExits(read: ReceiptReader) {
  const validate = validateReceipts(read);
  const worlds = Object.fromEntries(["worldplan", "stageworld", "playback"].map(step => [step, read(step + "-A")]));
  const forced = read("forceexit-A"), sleep = read("sleepcycle-A");
  const exit = () => verifyRestoredExit(forced, worlds, validate);
  const close = () => verifyRestoredExit(sleep, worlds, validate, "sleepcycle");
  expect(exit).not.toThrow();
  expect(close).not.toThrow();
  const command = forced.checks.findIndex(c => c.operation === "Core/SendConsoleMessage");
  // The score can arrive after a periodic status check. A read is still
  // required immediately after that check.
  forced.checks.splice(command + 1, 0, ...[...Array<string>(6).fill(updates), status].map(ok));
  expect(exit).not.toThrow();
  forced.checks.splice(command + 8, 0, ok(status));
  expect(exit).toThrow();
  const stop = sleep.checks.findIndex(c => c.operation === "Core/Stop");
  sleep.checks.splice(stop + 1, 0, ok(status));
  expect(close).not.toThrow();
}

export function checkStorageReceipts(read: ReceiptReader) {
  checkStorage(read);
  checkSettings(read);
  checkBackups(read);
  checkDelayedExits(read);
}
