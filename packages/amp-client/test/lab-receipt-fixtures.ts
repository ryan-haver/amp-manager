// Exercise the offline reviewers on copies of the loopback server's receipts.
// None of the mutations below are written back to the lab under review.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { expect } from "vitest";
import { controllerSpec, minecraftSpec } from "./native-fixtures.js";

const contracts = "../../../scripts/lib/amp-contracts.mjs";
const game = "../../../scripts/lib/amp-game-evidence.mjs";
const { compareAmpContracts, compareControllerExecution, compareMinecraftExecution, reviewControllerReports,
  startupProof, restartValidator, reviewLabPair, reviewMinecraftPair } = await import(contracts);
const { acceptedBeforeTimeout, verifyGame, verifyWorldRecovery } = await import(game);
const controller = compareAmpContracts(controllerSpec);
const minecraft = compareAmpContracts(minecraftSpec);
const snapshot = (version: string) => JSON.parse(readFileSync(new URL("../spec/" + version + "-execution.json", import.meta.url), "utf8"));
const published = compareControllerExecution(controllerSpec, snapshot("2.8.0.8"));
const live = compareMinecraftExecution(minecraftSpec, snapshot("2.8.0.10"));

export interface Check {
  scope: string;
  operation: string;
  ok?: boolean;
  acknowledged?: boolean;
  confirmed?: boolean;
  skipped?: boolean;
  failure?: string;
}
export type Report = Record<string, any> & { checks: Check[] };
export type ReceiptReader = (name: string) => Report;
export const digest = (data: unknown) => createHash("sha256").update(JSON.stringify(data)).digest("hex");
const ok = (operation: string, scope = "controller"): Check => ({ scope, operation, ok: true });

export function checkInterruptedStartup(report: Report) {
  expect(startupProof(report, "Trial1")).toEqual({ slot: "A", sourceSHA256: digest(report) });
  for (const key of ["login", "scope", "ack"]) {
    const changed = structuredClone(report);
    if (key === "login") changed.checks.at(-2)!.failure = "other";
    if (key === "scope") changed.checks[1].scope = "lab-A";
    if (key === "ack") delete changed.checks.find(c => c.operation === "ADSModule/CreateInstanceFromSpec")!.confirmed;
    expect(startupProof(changed, "Trial1"), key).toBeUndefined();
  }
}

export function timedOutBoot(input: Report) {
  const report = structuredClone(input), scope = "lab-A";
  const old = report.recheck;
  report.recheck = { slot: "A", sourceSHA256: old.sourceSHA256, started: true, stopped: true, persisted: true, exercise: "boot",
    gameProof: old.gameProof, packageVerified: true, agreementRequested: true, agreementAccepted: true, gameStopped: true,
    startStates: ["AwaitingUserInput"] };
  report.failure = "game-start-timeout";
  report.success = false;
  report.execution.failed = 1;
  const before = report.checks.findIndex((c: { scope: string }) => c.scope === scope);
  const last = report.checks.map(c => c.scope).lastIndexOf(scope);
  const ok = (operation: string) => ({ scope, operation, ok: true });
  const verified = (operation: string) => ({ ...ok(operation), acknowledged: true, confirmed: true });
  const read = "FileManagerPlugin/ReadFileChunk";
  const calls = ["Core/Login", "Core/GetModuleInfo", "Core/GetAPISpec", "Core/GetStatus",
    "FileManagerPlugin/GetDirectoryListing", "FileManagerPlugin/GetDirectoryListing", read, read,
    "Core/GetConfigs", "FileManagerPlugin/CalculateFileMD5Sum", "Core/GetConfig"].map(ok);
  report.checks.splice(before, last - before + 1, ...calls,
    { ...verified("Core/Start"), ok: false, failure: report.failure, confirmed: false },
    ok("Core/GetStatus"), verified("MinecraftModule/AcceptEULA"), ok("Core/GetStatus"),
    verified("Core/Stop"), ok("Core/GetStatus"), ok("Core/GetTasks"), ok("Core/Logout"));
  return report;
}

const login = "Core/Login", logout = "Core/Logout";
const list = "ADSModule/GetInstances", get = "Core/GetConfig", set = "Core/SetConfig";

export function checkControllerReceipts(read: ReceiptReader) {
  const result = (report: Report) => reviewControllerReports([report], controller, published);
  const label = "ADSModule/UpdateInstanceInfo";
  const cycle = "ADSModule/RestartInstance";
  const view = "ADSModule/SetInstanceConfig";
  const pause = "ADSModule/SetInstanceSuspended";
  const check = (name: string, operation: string, corruptions: ((report: Report) => void)[]) => {
    const report = read(name);
    expect(result(report).successful).toContain(operation);
    for (const change of corruptions) {
      const bad = structuredClone(report);
      change(bad);
      const reviewed = result(bad);
      expect(reviewed.successful, name + " " + change).not.toContain(operation);
      expect(reviewed.unconfirmed).toContain(operation);
    }
  };
  check("adslabel-A", label, [
    r => { delete r.recheck.gameProof; },
    r => { r.checks.find(c => c.scope === "lab-A")!.skipped = true; },
    r => { r.checks.find(c => c.scope === "lab-A")!.acknowledged = true; },
    r => {
      const first = r.checks.findIndex(c => c.scope === "lab-A");
      expect(r.checks[first + 3].operation).toBe(list);
      r.checks.splice(first + 3, 1);
    },
  ]);
  check("cycle-A", cycle, [
    r => { delete r.recheck.cycle.down; },
    r => { r.checks.find(c => c.scope === "lab-A")!.ok = false; },
    r => { r.checks.find(c => c.scope === "lab-A")!.operation = "Core/GetSettingsSpec"; },
    r => { delete r.checks.find(c => c.operation === "ADSModule/StopInstance")!.confirmed; },
    r => { r.checks = r.checks.filter(c => c.scope !== "lab-A" || c.operation !== logout); },
  ]);
  check("adsview-B", view, [
    r => { r.checks.splice(r.checks.findIndex(c => c.operation === view) - 1, 1, ok("Core/GetTasks")); },
    r => { delete r.checks.find(c => c.operation === set)!.confirmed; },
    r => { r.checks = r.checks.filter(c => c.scope !== "lab-B" || c.operation !== get); },
    r => {
      const index = r.checks.findIndex(c => c.operation === set);
      r.checks = r.checks.filter((c, i) => i < index || c.operation !== get);
    },
  ]);
  check("adspause-B", pause, [
    r => { r.checks.splice(r.checks.findIndex(c => c.scope === "lab-B-after") + 1, 0, ok(set, "lab-B-after")); },
    r => { r.checks.splice(r.checks.findIndex(c => c.operation === pause) + 1, 1, ok("Core/GetTasks")); },
  ]);
}

export const validateReceipts = (read: ReceiptReader) => restartValidator(digest(read("execute")), controller, published);

export function checkPairReceipts(read: ReceiptReader) {
  const pair = read("execute"), a = read("recheck-A"), b = read("recheck-B");
  const pairOnly = (report: Report) => reviewLabPair(report, controller, published);
  const combined = (reports: Report[], options: Record<string, unknown> = {}, original = pair) =>
    reviewMinecraftPair(original, reports, controller, published, minecraft, live, undefined,
      undefined, options.games, undefined, options.recovery, undefined, options.deployments, options.sync, undefined, options.files);
  const validate = restartValidator(digest(pair), controller, published);
  const both = [a, b];
  expect(pairOnly(pair).confirmed).toBe(true);
  const legacy = structuredClone(pair);
  const beforeRename = (row: Check, index: number, checks: Check[]) =>
    row.operation === "FileManagerPlugin/ReadFileChunk" && checks[index + 1]?.operation === "FileManagerPlugin/RenameFile";
  expect(legacy.checks.filter(beforeRename)).toHaveLength(6);
  const mixed = structuredClone(pair);
  mixed.checks = mixed.checks.filter((row, i, rows) => row.scope !== "lab-B" || !beforeRename(row, i, rows));
  expect(() => pairOnly(mixed)).toThrow("complete managed lab pair");
  legacy.checks = legacy.checks.filter((row, i, rows) => !beforeRename(row, i, rows));
  expect(pairOnly(legacy).confirmed).toBe(true);
  const truncated = structuredClone(pair);
  truncated.checks.splice(truncated.checks.findIndex(beforeRename), 1);
  expect(() => pairOnly(truncated)).toThrow("complete managed lab pair");
  const startedOnCreate = structuredClone(pair);
  startedOnCreate.checks = startedOnCreate.checks.filter(c => c.operation !== "ADSModule/StartInstance");
  expect(pairOnly(startedOnCreate).confirmed).toBe(true);
  const skip = structuredClone(pair);
  skip.checks.splice(1, 0, { scope: "controller", operation: "Core/GetTasks", skipped: true });
  expect(pairOnly(skip).confirmed).toBe(true);
  for (const issue of ["no-creation", "child-controller", "extra"]) {
    const bad = structuredClone(pair);
    if (issue === "no-creation") bad.checks = bad.checks.filter(c => c.operation !== "ADSModule/CreateInstanceFromSpec");
    if (issue === "child-controller") bad.checks.splice(bad.checks.findIndex(c => c.scope === "lab-A") + 1, 0, ok(list, "lab-A"));
    if (issue === "extra") bad.checks.splice(-1, 0, ok("ADSModule/ManageInstance"));
    expect(() => pairOnly(bad)).toThrow("complete managed lab pair");
  }
  const fail = "matching Minecraft manager";
  expect(() => combined([a])).toThrow(fail);
  for (const options of [{ sync: [b, a] }, { files: [] }, { deployments: {} }, { recovery: [] }]) {
    expect(() => combined(both, options)).toThrow(fail);
  }
  const extended = { ...live, successful: [...live.successful, "Core/Sleep"],
    unverified: live.unverified.filter((name: string) => name !== "Core/Sleep") };
  const selected = reviewMinecraftPair(pair, both, controller, published, minecraft, extended).managerReview;
  expect(selected.missingSuccesses).toContain("Core/Sleep");
  expect(selected.matchesSelectedStages).toBe(true);
  for (const issue of ["polls", "before", "after"]) {
    const changed = structuredClone(a);
    if (issue === "polls") changed.checks = changed.checks.filter(c => c.scope !== "controller" || c.operation !== "Core/GetTasks");
    else {
      const adjacent = () => changed.checks.findIndex(c => c.operation === "ADSModule/StartInstance") + (issue === "before" ? -1 : 1);
      while (changed.checks[adjacent()]?.operation === list) changed.checks.splice(adjacent(), 1);
    }
    expect(() => validate(changed), issue).toThrow(fail);
  }
  const first = structuredClone(pair);
  first.checks.splice(first.checks.findIndex(c => c.scope === "lab-A" && c.operation === login) + 1, 0,
    ok("Core/GetStatus", "lab-A"));
  const missing = { ...live, successful: live.successful.filter((name: string) => name !== "Core/GetStatus"),
    unverified: [...live.unverified, "Core/Extra"] };
  expect(() => reviewMinecraftPair(first, both, controller, published, minecraft, missing)).toThrow(fail);
}

// Rebuild the proof chain for a failed release preflight, a pinned install,
// and a startup timeout after acceptance. Only the later boot runs commands.
export function checkGameReceipts(read: ReceiptReader) {
  const pair = read("execute"), both = ["recheck-A", "recheck-B"].map(read);
  const bySlot = (steps: string[]) => ["A", "B"].flatMap(slot => steps.map(step => read(step + "-" + slot)));
  const games = () => bySlot(["gameplan", "gameconfig", "configure", "install", "boot", "reload"]);
  const worlds = () => bySlot(["worldplan", "snapshot", "stageworld", "playback"]);
  const validate = restartValidator(digest(pair), controller, published);
  const review = (reports: Report[]) => reviewMinecraftPair(pair, both, controller, published, minecraft, live, undefined,
    undefined, reports).managerReview;
  const reference = review(games());

  // A different step after the restart check cannot inherit the grouped receipt.
  const swapped = (report: Report) => {
    const checks = validate(report);
    report.recheck.exercise = "other";
    return checks;
  };
  const groups = verifyGame(games(), validate).groups;
  expect(() => verifyGame(games(), swapped)).toThrow("Expected both verified");
  expect(() => verifyWorldRecovery(worlds(), groups, swapped)).toThrow("Expected both verified");

  const reports = games();
  const [, , , install, boot, reload] = reports;
  const preflight = structuredClone(install);
  preflight.success = false;
  preflight.failure = "game-release-unconfirmed";
  preflight.checks = preflight.checks.filter(c => c.scope === "controller" ||
    !["Core/UpdateApplication", "FileManagerPlugin/CalculateFileMD5Sum"].includes(c.operation));
  preflight.recheck = { slot: "A", started: true, persisted: true, stopped: true, exercise: "install",
    sourceSHA256: install.recheck.sourceSHA256, gameProof: install.recheck.gameProof };
  reports.push(preflight);
  const position = install.checks.findIndex(c => c.operation === "Core/UpdateApplication");
  expect(position).toBeGreaterThan(0);
  install.checks.splice(position, 0, { ...ok(set, "lab-A"), acknowledged: true, confirmed: true }, ok(get, "lab-A"));
  install.recheck.pinnedRelease = true;
  install.recheck.previousInstall = digest(preflight);
  boot.recheck.gameProof.install = digest(install);
  const previous = timedOutBoot(boot);
  expect(acceptedBeforeTimeout(previous)).toBe(true);
  expect(acceptedBeforeTimeout({ ...previous, managerAuthentication: [] })).toBe(false);
  expect(acceptedBeforeTimeout({ ...previous, checks: previous.checks.filter(c => c.operation !== "Core/Stop") })).toBe(false);
  reports.push(previous);
  boot.checks = boot.checks.filter(c => c.operation !== "MinecraftModule/AcceptEULA");
  delete boot.recheck.agreementAccepted;
  delete boot.recheck.agreementRequested;
  boot.recheck.agreementRetained = true;
  boot.recheck.previousAgreement = digest(previous);
  reload.recheck.gameProof = { ...boot.recheck.gameProof, boot: digest(boot) };
  const summary = review(reports);
  expect(summary.earlierAgreements).toEqual(["lab-A"]);
  expect(summary.successful).toEqual(reference.successful);
  expect(summary.successful).toContain("MinecraftModule/AcceptEULA");
  expect(() => review(reports.slice(0, -1))).toThrow("Expected both verified");
  const bad = structuredClone(preflight);
  bad.checks.splice(bad.checks.findIndex(c => c.scope === "lab-A" && c.operation === logout), 0,
    { ...ok(set, "lab-A"), acknowledged: true, confirmed: true });
  install.recheck.previousInstall = digest(bad);
  expect(() => review([...reports.filter(r => r !== preflight), bad])).toThrow("Expected both verified");
}
