// These checks consume only the loopback CLI's private, temporary receipts.
// Each case edits an independent copy or an in-memory journal.
import { readFileSync } from "node:fs";
import path from "node:path";
import { expect } from "vitest";
import { digest, type Report } from "./lab-receipt-fixtures.js";

const recheck = "../../../scripts/lib/amp-lab-recheck.mjs";
const { completedPair, attachRestoreEvidence, attachCapacitySource, attachPreviousDeployments, priorCycle } = await import(recheck);

interface Event {
  event: string;
  slot?: string;
  report?: Report;
  at?: string;
  port?: number;
  binding?: string;
}
type RecordPair = { history: string; saved: string };
type Change = (report: Report, events: Event[]) => void;

function fixture(root: string) {
  const load = (step: string, change?: Change): RecordPair => {
    const suffix = step === "execute" ? "" : "." + step;
    const journal = path.join(root, "lab", "pair-TRIAL1" + suffix + ".jsonl");
    const history = readFileSync(journal, "utf8");
    const saved = readFileSync(path.join(root, "lab-reports", "TRIAL1." + step + ".json"), "utf8");
    if (!change) return { history, saved };
    const events: Event[] = history.trimEnd().split("\n").map(s => JSON.parse(s));
    const report = JSON.parse(saved);
    events.at(-1)!.report = report;
    change(report, events);
    return { history: events.map(e => JSON.stringify(e)).join("\n") + "\n", saved: JSON.stringify(report) };
  };
  const source = () => completedPair("TRIAL1", [load("execute")]);
  const edited = (name: string, change?: Change) => (stage: string) => {
    if (stage !== name) return load(stage);
    return change ? load(name, change) : { saved: "invalid", history: "invalid" };
  };
  return { load, source, edited };
}

export function checkCompletion(root: string, resumed = false) {
  const { load, source } = fixture(root);
  if (resumed) {
    const runs = ["execute", "resume", "resume-2"].map(name => load(name));
    expect(completedPair("TRIAL1", runs).items.map((item: { slot: string }) => item.slot)).toEqual(["A", "B"]);
    return;
  }
  const result = source();
  expect(result.items).toHaveLength(2);
  const refused = "unverified-completed-pair";
  expect(() => completedPair("TRIAL1", [])).toThrow(refused);
  const reject = (change: Change) => expect(() => completedPair("TRIAL1", [load("execute", change)])).toThrow(refused);
  reject((_r, rows) => { rows.pop(); });
  reject((_r, rows) => {
    for (const e of rows) if (e.slot === "B" && ["template-requested", "identity-assigned"].includes(e.event)) e.event = "other";
  });
  reject((r) => { r.catalogs["lab-A"].version = "other"; });
  reject((_r, rows) => { rows.find(e => e.event === "identity-assigned")!.port = 80; });
  reject((_r, rows) => {
    const [a, b] = rows.filter(e => e.event === "identity-assigned");
    b.port = a.port;
  });
  reject((_r, rows) => { rows.splice(rows.findIndex(e => e.event === "start-requested"), 1); });
  const running = load("execute", (r, rows) => {
    r.checks = r.checks.filter(c => c.operation !== "ADSModule/StartInstance");
    for (let i = rows.length - 1; i >= 0; i--) if (rows[i].event === "start-requested") rows.splice(i, 1);
  });
  expect(completedPair("TRIAL1", [running]).items).toEqual(result.items);
}

export function checkRestoreSources(root: string) {
  const { load, source, edited } = fixture(root);
  const fresh = source();
  const flags = { recheck: "A", checkpoint: "Safe1", exercise: "sticky" };
  const run = (reader: (stage: string) => RecordPair) => attachRestoreEvidence({ ...fresh }, flags, reader);
  const valid = run(load);
  expect(valid.pinSource.restoreReport).toBe(digest(JSON.parse(load("restore-A-SAFE1").saved)));
  const bad = "invalid-storage-evidence", stale = "unverified-restore-source";
  const cases: [string, Change | undefined, string][] = [
    ["archive-A", undefined, bad], ["inspect-A-SAFE1", undefined, bad], ["restore-A-SAFE1", undefined, bad],
    ["archive-A", (r) => { r.recheck.extracted = false; }, bad],
    ["archive-A", (_r, rows) => { rows.find(e => e.event === "extraction-verified")!.at = "invalid"; }, bad],
    ["backup-A", (r) => { r.recheck.backup = false; }, bad],
    ["backup-A", (r) => { r.checks.find(c => c.operation.endsWith("/TakeBackup"))!.ok = false; }, bad],
    ["chunks-A", (r) => { r.recheck.trashed = false; }, bad],
    ["inventory-A", (r) => { r.recheck.structure.StoredRemotely = true; }, bad],
    ["inventory-A", (_r, rows) => { rows.find(e => e.event === "local-record-verified")!.at = new Date(0).toISOString(); }, bad],
    ["inspect-A-SAFE1", (r) => { r.recheck.window = "outside"; }, stale],
    ["restore-A-SAFE1", (r) => { delete r.checks.find(c => c.operation.endsWith("/RestoreBackup"))!.confirmed; }, stale],
  ];
  for (const [name, change, failure] of cases) expect(() => run(edited(name, change)), name).toThrow(failure);
  const delay = (ack: boolean) => edited("backup-A", r => {
    r.success = false;
    r.failure = "lab-backup-unconfirmed";
    r.execution.failed = 1;
    delete r.recheck.originalsIntact;
    delete r.recheck.backup;
    delete r.recheck.backupFields.size;
    Object.assign(r.checks.find(c => c.operation.endsWith("/TakeBackup"))!, {
      ok: false, acknowledged: ack, confirmed: false, failure: r.failure,
    });
  });
  const inspect = (ack: boolean) => attachRestoreEvidence({ ...fresh }, { ...flags, exercise: "inspect" }, delay(ack));
  expect(inspect(true).restore.backup).not.toBe(valid.restore.backup);
  expect(() => inspect(false)).toThrow(bad);
  expect(() => priorCycle(fresh, "A", () => ({ saved: "", history: "" }))).toThrow("existing-lab-journal");
}

const game = "../../../scripts/lib/amp-lab-game.mjs";
const { attachGameEvidence, rejectedGameAttempt, retainedAgreement } = await import(game);

function checkGameSources(root: string) {
  const { source, load, edited } = fixture(root);
  const flags = { recheck: "A", exercise: "integrity" };
  const validate = (read: (stage: string) => RecordPair, extra = {}) =>
    attachGameEvidence({ ...source(), ...extra }, flags, read);
  expect(validate(load).gameProof).toHaveProperty("playback");
  const changes: [string, Change][] = [
    ["gameplan", r => { r.recheck.gamePlan.users = 1; }],
    ["gameconfig", r => { r.recheck.gameConfig.same = false; }],
    ["configure", r => { r.recheck.previousConfig = "different"; }],
    ["configure", r => { r.checks = r.checks.filter(c => c.operation !== "Core/SetConfigs"); }],
    ["install", r => { r.recheck.previousInstall = "different"; }],
    ["install", r => { r.recheck.jar.size = 9; }],
    ["install", r => { r.checks.splice(3, 0, { scope: "controller", operation: "ADSModule/StopInstance", ok: true }); }],
    ["boot", r => { r.recheck.previousAgreement = null; }],
    ["boot", r => { r.recheck.gameVersion = "different"; }],
    ["boot", r => { r.recheck.gameReady = false; }],
    ["reload", r => { r.recheck.gameProof.boot = "unrelated"; }],
    ["worldplan", r => { r.recheck.worldPlan.bytes = 0; }],
    ["snapshot", r => { r.recheck.downloadVerified = false; }],
    ["stageworld", r => { r.checks = r.checks.filter(c => c.operation !== "FileManagerPlugin/CreateDirectory"); }],
    ["playback", r => { r.recheck.originalWorldIntact = false; }],
    ["playback", r => { r.checks.find(c => c.operation === "FileManagerPlugin/RenameDirectory")!.confirmed = false; }],
    ["playback", (_r, trace) => { trace.splice(3, 0, { event: "entry-world-restored", slot: "A" }); }],
    ["playback", (_r, trace) => { trace[0].event = "manager-started"; }],
  ];
  for (const [key, change] of changes) {
    expect(() => validate(edited(key + "-A", change)), key).toThrow("invalid-game-evidence");
  }
  expect(() => validate(edited("gameplan-A"))).toThrow("invalid-game-evidence");
  expect(() => validate(load, { previousAgreement: "unrelated", priorGameProof: {} })).toThrow("invalid-game-evidence");
  expect(() => rejectedGameAttempt(source(), flags, "other", load)).toThrow("invalid-game-evidence");
  expect(() => rejectedGameAttempt(source(), flags, "install", edited("install-A"))).toThrow("invalid-game-evidence");
  expect(() => retainedAgreement(source(), "A", edited("boot-A"))).toThrow("invalid-game-evidence");
}

export function checkRejectedControllerCalls(root: string, stage: "configure" | "boot") {
  const { source, edited } = fixture(root);
  const read = edited(stage + "-A", report => {
    report.checks.splice(1, 0, { scope: "controller", operation: "ADSModule/StopInstance", ok: true });
  });
  expect(() => stage === "boot" ? retainedAgreement(source(), "A", read)
    : rejectedGameAttempt(source(), { recheck: "A" }, stage, read)).toThrow("existing-lab-journal");
}

export async function checkPriorReports(root: string) {
  checkGameSources(root);
  const { source, edited } = fixture(root);
  const selected = source();
  for (const change of [
    (_r: Report, events: Event[]) => { events.pop(); },
    (r: Report) => { r.catalogs["lab-A"].minecraft28.matched--; },
  ]) {
    expect(() => attachCapacitySource(selected, "A", edited("backupspace-A", change))).toThrow("unverified-capacity-report");
    await expect(attachPreviousDeployments(selected, "A", "deploy", 2, edited("deploy-A", change)))
      .rejects.toThrow("unverified-prior-deployment");
  }
  expect(selected).not.toHaveProperty("previousDeployment");
}
