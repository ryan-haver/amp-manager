import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { controllerSpec, minecraftSpec, spec } from "./native-fixtures.js";
import { AMP_CONTROLLER_REVISIONS } from "@amp-manager/amp-client";

let root: string;
beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), "amp-coverage-")); });
afterEach(() => { fs.rmSync(root, { recursive: true, force: true }); });

function compare(value: unknown, args: string[] = []) {
  const file = path.join(root, "saved-api.json");
  fs.writeFileSync(file, typeof value === "string" ? value : "\uFEFF" + JSON.stringify(value));
  const before = fs.readFileSync(file);
  const result = spawnSync(process.execPath, ["scripts/amp-coverage.mjs", "--spec", file, "--json", ...args],
    { encoding: "utf8", timeout: 10000 });
  expect(result.error).toBeUndefined();
  expect(fs.readFileSync(file)).toEqual(before);
  return result;
}

it("checks both pinned snapshots by default while keeping the bundled report compatible", () => {
  const result = spawnSync(process.execPath, ["scripts/amp-coverage.mjs", "--json"], { encoding: "utf8", timeout: 10000 });
  expect(result.status, result.stderr).toBe(0);
  expect(JSON.parse(result.stdout)).toMatchObject({
    declared: 179, matched: 179, matchedParameters: 285,
    controller28: { declared: 206, matched: 206, matchedParameters: 347, missing: [], changed: [] },
    minecraft28: { declared: 160, matched: 160, declaredParameters: 209, matchedParameters: 209, missing: [], changed: [],
      mcpExecutable: 127, overrides: { "LocalFileBackupPlugin/RestoreBackup": "2026-12-13", "LocalFileBackupPlugin/TakeBackup": "2026-12-13" } },
    liveController: { scope: "controller", version: "2.8.0.8", asOf: "2026-12-15", declared: 206, succeeded: 42, outstanding: 164 },
    liveMinecraft: { scope: "minecraft", version: "2.8.0.10", asOf: "2026-12-14", declared: 160, succeeded: 89, outstanding: 71 },
  });
});

it("fails a full-execution requirement even with complete signatures and accounts for each controller method once", () => {
  const result = spawnSync(process.execPath, ["scripts/amp-coverage.mjs", "--require-live-controller", "--json"],
    { encoding: "utf8", timeout: 10000 });
  expect(result.status, result.stderr).toBe(1);
  const { controller28, liveController } = JSON.parse(result.stdout);
  expect(controller28.matched).toBe(controller28.declared);
  expect(liveController.declined).toEqual(["ADSModule/CreateInstance"]);
  expect(liveController.unverified).toHaveLength(163);
  expect(liveController.successful).toContain("Core/CurrentSessionHasPermission");
  expect(liveController.byAccess).toEqual({
    read: { total: 12, succeeded: 12, declined: 0, unverified: 0 },
    restricted: { total: 46, succeeded: 19, declined: 0, unverified: 27 },
    write: { total: 108, succeeded: 7, declined: 1, unverified: 100 },
    client: { total: 40, succeeded: 4, declined: 0, unverified: 36 },
  });
  expect(liveController.byArea.instances).toEqual({ total: 26, succeeded: 8, declined: 1, unverified: 17 });
  expect(liveController.byArea.files).toEqual({ total: 21, succeeded: 1, declined: 0, unverified: 20 });
  expect(liveController.byArea).not.toHaveProperty("backups");
  const areas: Record<string, number>[] = Object.values(liveController.byArea);
  expect(areas).toHaveLength(16);
  for (const row of areas) expect(row.total).toBe(row.succeeded + row.declined + row.unverified);
  for (const key of ["total", "succeeded", "declined", "unverified"]) {
    const expected = Object.values(liveController.byAccess as Record<string, Record<string, number>>)
      .reduce((n, row) => n + row[key], 0);
    expect(areas.reduce((n, row) => n + row[key], 0)).toBe(expected);
  }
  const operations = Object.entries(controllerSpec).flatMap(([group, methods]) => Object.keys(methods).map(name => group + "/" + name));
  expect([...liveController.successful, ...liveController.declined, ...liveController.unverified].sort()).toEqual(operations.sort());
  const other = compare(controllerSpec, ["--require-live-controller"]);
  expect(other.status).toBe(1);
  expect(other.stderr).toContain("only to the pinned controller");
});

it("requires real Minecraft execution separately and never counts controller successes toward a game module", () => {
  const result = spawnSync(process.execPath, ["scripts/amp-coverage.mjs", "--require-live-minecraft", "--json"],
    { encoding: "utf8", timeout: 10000 });
  expect(result.status, result.stderr).toBe(1);
  const { minecraft28, liveMinecraft, liveController } = JSON.parse(result.stdout);
  expect(minecraft28.matched).toBe(minecraft28.declared);
  expect(liveMinecraft.byAccess).toEqual({
    read: { total: 6, succeeded: 6, declined: 0, unverified: 0 },
    restricted: { total: 41, succeeded: 33, declined: 0, unverified: 8 },
    write: { total: 80, succeeded: 42, declined: 0, unverified: 38 },
    client: { total: 33, succeeded: 8, declined: 0, unverified: 25 },
  });
  expect(liveMinecraft.successful).toEqual(expect.arrayContaining(["Core/AddEventTrigger", "Core/AddIntervalTrigger", "Core/EditIntervalTrigger",
    "Core/SetTriggerEnabled", "Core/DeleteTrigger", "Core/AddTask", "Core/EditTask", "Core/ChangeTaskOrder", "Core/DeleteTask"]));
  expect(liveMinecraft.successful).toContain("AnalyticsPlugin/GetUserDetails");
  expect(liveMinecraft.successful).toContain("Core/GetUserInfo");
  expect(liveController.unverified).toContain("Core/GetUserInfo");
  expect(liveMinecraft.byArea.analytics).toEqual({ total: 2, succeeded: 2, declined: 0, unverified: 0 });
  expect(liveMinecraft.byArea.schedules).toEqual({ total: 12, succeeded: 12, declined: 0, unverified: 0 });
  expect(liveMinecraft.byArea.minecraft.succeeded).toBe(4);
  expect(liveMinecraft.successful).toEqual(expect.arrayContaining(["MinecraftModule/AcceptEULA", "Core/Restart",
    "Core/UpdateApplication", "Core/Start", "Core/Stop", "Core/Kill", "Core/SendConsoleMessage", "FileManagerPlugin/GetFileChunk"]));
  expect(liveMinecraft.byArea.backups.succeeded).toBe(7);
  expect(liveMinecraft.byArea.files.succeeded).toBe(19);
  expect(liveMinecraft.successful).toEqual(expect.arrayContaining(["Core/CurrentSessionHasPermission",
    "FileManagerPlugin/DownloadFileFromURL", "LocalFileBackupPlugin/DeleteLocalBackup"]));
  expect(liveMinecraft.successful).toContain("LocalFileBackupPlugin/SetBackupSticky");
  expect(liveMinecraft.successful.filter((op: string) => op.startsWith("StorePlugin/"))).toHaveLength(9);
  expect(liveMinecraft.successful).toEqual(expect.arrayContaining(["StorePlugin/SetStoreFilterSelections",
    "Core/GetTimeIntervalTrigger", "Core/RefreshSettingsSourceCache"]));
  expect(liveMinecraft.successful).toContain("Core/GetPortSummaries");
  expect(liveMinecraft.successful).toContain("Core/GetAuditLogEntries");
  expect(liveMinecraft.successful).toContain("Core/RunEventTriggerImmediately");
  expect(liveController.unverified).toContain("Core/GetAuditLogEntries");
  expect(liveMinecraft.successful).toContain("LocalFileBackupPlugin/RestoreBackup");
  expect(liveMinecraft.unverified).toContain("FileManagerPlugin/AppendFileChunk");
  expect(liveMinecraft.successful).toEqual(expect.arrayContaining(["FileManagerPlugin/WriteFileChunk",
    "FileManagerPlugin/ReleaseFileUploadLock", "FileManagerPlugin/DownloadFolderAsZip", "FileManagerPlugin/ChangeExclusion"]));
  expect(liveMinecraft.successful).toContain("FileManagerPlugin/UploadFolder");
  expect(liveController.successful).not.toContain("FileManagerPlugin/WriteFileChunk");
  expect(liveMinecraft.successful).not.toContain("ADSModule/StartInstance");
  const names = Object.entries(minecraftSpec).flatMap(([group, methods]) => Object.keys(methods).map(name => group + "/" + name));
  expect([...liveMinecraft.successful, ...liveMinecraft.declined, ...liveMinecraft.unverified].sort()).toEqual(names.sort());
  const areas: Record<string, number>[] = Object.values(liveMinecraft.byArea);
  expect(areas.reduce((count, row) => count + row.total, 0)).toBe(160);
  expect(areas.reduce((count, row) => count + row.succeeded, 0)).toBe(liveMinecraft.succeeded);
  expect(compare(minecraftSpec, ["--require-live-minecraft"]).stderr).toContain("only to the pinned Minecraft manager");
});

it("matches a wrapped export without depending on parameter order or description prose", () => {
  const copy = structuredClone(spec);
  copy.ADSModule.CreateInstance.Parameters.reverse();
  copy.ADSModule.CreateInstance.Parameters[0].Description = "Localized instruction";
  copy.Core.GetTasks.Description = "Localized title";
  const output = compare({ result: copy });
  expect(output.status, output.stderr).toBe(0);
  const report = JSON.parse(output.stdout);
  expect(report).not.toHaveProperty("liveController");
  expect(report).toMatchObject({ declared: 179, matched: 179, percent: 100, mcpExecutable: 149,
    declaredParameters: 285, matchedParameters: 285,
    access: { read: 12, restricted: 38, write: 99, client: 30 }, missing: [], changed: [], differences: {} });
  expect(report.additional).toHaveLength(50);
});

it("checks the live Minecraft profile independently and catches backup or game signature drift", () => {
  const output = compare(minecraftSpec);
  expect(output.status, output.stderr).toBe(0);
  const report = JSON.parse(output.stdout);
  expect(report).toMatchObject({ declared: 160, matched: 160, matchedParameters: 209, declaredParameters: 209,
    access: { read: 6, restricted: 41, write: 80, client: 33 }, mcpExecutable: 127 });
  expect(Object.keys(report.overrides)).toHaveLength(10);
  expect(report.additional).toHaveLength(69);
  expect(report).not.toHaveProperty("liveController");
  const drift = structuredClone(minecraftSpec);
  drift.LocalFileBackupPlugin.RestoreBackup.Parameters[0].TypeName = "String";
  drift.MinecraftModule.GetFailureReason.ReturnTypeName = "Boolean";
  const mismatch = compare(drift);
  expect(mismatch.status).toBe(1);
  expect(JSON.parse(mismatch.stdout).changed.sort()).toEqual(["LocalFileBackupPlugin/RestoreBackup", "MinecraftModule/GetFailureReason"]);
});

it("compares the signed-in controller independently of the original specification", () => {
  const output = compare(controllerSpec);
  expect(output.status, output.stderr).toBe(0);
  const report = JSON.parse(output.stdout);
  expect(report).toMatchObject({ declared: 206, matched: 206, percent: 100, mcpExecutable: 166,
    declaredParameters: 347, matchedParameters: 347, access: { read: 12, restricted: 46, write: 108, client: 40 },
    missing: [], changed: [], differences: {} });
  expect(Object.keys(report.overrides)).toHaveLength(12);
  expect(report.additional).toHaveLength(23);
  const drift = structuredClone(controllerSpec);
  drift.Core.RestartAMP.ReturnTypeName = "String";
  drift.ADSModule.UpdateInstanceInfo.Parameters.find(p => p.Name === "ContainerCPUSet")!.Optional = false;
  const bad = compare(drift);
  expect(bad.status).toBe(1);
  expect(JSON.parse(bad.stdout).changed.sort()).toEqual(["ADSModule/UpdateInstanceInfo", "Core/RestartAMP"]);
});

it("reports new methods, signature changes and locally known extras separately", () => {
  const copy = structuredClone(spec);
  copy.Core.NewMethod = { ReturnTypeName: "Void", Parameters: [] };
  copy.Core.GetStatus.ReturnTypeName = "String";
  copy.Core.GetRole.Parameters[0].Optional = true;
  copy.Core.SetConfig.Parameters[0].Name = "NewKey";
  copy.Core.SetTriggerEnabled.Parameters[1].TypeName = "Int32";
  copy.ADSModule.DeployTemplate.Parameters.find(p => p.Name === "PostCreate")!.ParamEnumValues!.UpdateOnce = 78;
  delete copy.Core.Restart;
  const output = compare(copy);
  expect(output.status).toBe(1);
  const report = JSON.parse(output.stdout);
  expect(report.declared).toBe(179);
  expect(report.matched).toBe(173);
  expect(report.missing).toEqual(["Core/NewMethod"]);
  expect(report.changed.sort()).toEqual(["ADSModule/DeployTemplate", "Core/GetRole", "Core/GetStatus", "Core/SetConfig", "Core/SetTriggerEnabled"]);
  expect(report.differences).toMatchObject({
    "ADSModule/DeployTemplate": ["PostCreate changed enum"], "Core/GetStatus": ["return type"],
    "Core/GetRole": [expect.stringContaining("changed optional")],
    "Core/SetConfig": ["NewKey missing locally", "node only in local binding"],
    "Core/SetTriggerEnabled": [expect.stringContaining("changed type")],
  });
  expect(report.matchedParameters).toBe(report.declaredParameters - 4);
  expect(report.additional).toContain("Core/Restart");
});

it("compares optional complex type metadata and refuses ambiguous file selection", () => {
  const copy = structuredClone(spec);
  copy.Core.GetTasks.IsComplexType = !spec.Core.GetTasks.IsComplexType;
  delete copy.Core.Login.IsComplexType;
  const output = compare(copy);
  expect(output.status).toBe(1);
  expect(JSON.parse(output.stdout).differences).toEqual({ "Core/GetTasks": ["IsComplexType"] });
  const duplicate = compare(spec, ["--spec", "second.json"]);
  expect(duplicate.status).toBe(1);
  expect(duplicate.stderr).toContain("only once");
});

it.each(["private-fixture-text", "{}", '{"Core": {"GetStatus": {}}}'])("fails closed on an empty or malformed specification", raw => {
  const output = compare(raw);
  expect(output.status).toBe(1);
  expect(output.stdout + output.stderr).not.toContain("private-fixture-text");
  expect(output.stdout).not.toContain("100%");
});

it("never generates project documentation from an alternate specification", () => {
  const output = compare(spec, ["--write-docs"]);
  expect(output.status).toBe(1);
  expect(output.stderr).toContain("bundled specification");
});

it.each([["--verify-lab", "../private"], ["--verify-lab", "Test", "--checkpoint", "../bad"],
  ["--verify-lab", "Test", "--write-docs"], ["--verify-lab", "Test", "--spec", "nonexistent"],
  ["--verify-access"], ["--verify-player"], ["--verify-history"], ["--verify-lab", "Test", "--history-checkpoint", "Data1"],
  ["--verify-lab", "Test", "--verify-history", "--history-checkpoint", "../bad"],
  ["--verify-lab", "Test", "--verify-history", "--history-checkpoint", "Data1", "--history-checkpoint", "Data2"],
  ["--verify-immediate"], ["--verify-score"], ["--verify-audit"], ["--verify-folders"], ["--verify-events"], ["--verify-tasks"], ["--verify-intervals"], ["--verify-files"], ["--verify-lab", "Test", "--verify-files", "--verify-files"],
  ["--verify-settings"], ["--verify-lab", "Test", "--schedule-checkpoint", "Read1"],
  ["--verify-lab", "Test", "--verify-settings", "--schedule-checkpoint", "../bad"],
  ["--verify-controls"], ["--verify-lab", "Test", "--verify-controls", "--verify-controls"],
  ["--checkpoint", "Test"], ["--verify-lab", "Test", "--review-report", "missing"]])(
  "rejects malformed or mixed offline lab selectors %s %s", (...args) => {
    const result = spawnSync(process.execPath, ["scripts/amp-coverage.mjs", ...args], {
      encoding: "utf8", env: { ...process.env, AMP_STATE_DIR: root }, timeout: 10000 });
    expect(result.status).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).not.toContain(root);
    expect(fs.readdirSync(root)).toEqual([]);
  });

const receipt = (extra: object[] = []) => {
  const ok = (operation: string) => ({ scope: "controller", operation, ok: true });
  return {
    mode: "execute", success: false, authentication: { scope: "controller", signedIn: true, logout: "confirmed" },
    catalogs: { controller: { version: "2.8.0.8", visible: 206, matched: 206, declaredParameters: 347, matchedParameters: 347,
      overrides: Object.fromEntries(AMP_CONTROLLER_REVISIONS.map(name => [name, "2026-12-12"])), missing: [], changed: [],
      controller28: { visible: 206, matched: 206, total: 206 } } },
    checks: [ok("Core/Login"), ok("Core/GetModuleInfo"), ok("Core/GetAPISpec"), ...extra, ok("Core/Logout")],
    execution: { controllerSucceeded: 206 }, providerText: "private-receipt-canary",
  };
};

function review(records: unknown[], options: string[] = []) {
  const args = ["scripts/amp-coverage.mjs", "--json", ...options];
  const snapshots = records.map((record, i) => {
    const file = path.join(root, "private-receipt-canary-" + i + ".json");
    const bytes = typeof record === "string" ? record : JSON.stringify(record);
    fs.writeFileSync(file, bytes);
    args.push("--review-report", file);
    return { file, bytes };
  });
  const result = spawnSync(process.execPath, args, { timeout: 10000, encoding: "utf8" });
  for (const row of snapshots) expect(fs.readFileSync(row.file, "utf8")).toBe(row.bytes);
  expect(result.stdout + result.stderr).not.toContain("private-receipt-canary");
  return result;
}

function restartReceipt() {
  const session = (scope: string) => [
    { scope: "controller", operation: "ADSModule/ManageInstance", ok: true },
    ...["Core/Login", "Core/GetModuleInfo", "Core/GetAPISpec", "Core/GetStatus", "Core/GetTasks", "Core/GetUserList",
      "FileManagerPlugin/GetDirectoryListing", "FileManagerPlugin/ReadFileChunk", "FileManagerPlugin/CalculateFileMD5Sum",
      "Core/Logout"].map(operation => ({ scope, operation, ok: true })),
  ];
  const action = (operation: string) => ({ scope: "controller", operation, ok: true, acknowledged: true, confirmed: true });
  const report = receipt([action("ADSModule/StartInstance"), ...session("lab-A"), action("ADSModule/RestartInstance"),
    ...session("lab-A-after"), action("ADSModule/StopInstance")]);
  const spec = { version: "2.8.0.10", visible: 160, matched: 160, declaredParameters: 209, matchedParameters: 209 };
  return { ...report, success: true, requireFullCatalog: true, catalogs: { ...report.catalogs, "lab-A": spec, "lab-A-after": spec },
    recheck: { slot: "A", exercise: "cycle", started: true, stopped: true, persisted: true, originalsIntact: true,
      packageVerified: true, worldVerified: true, cycle: { down: true, up: true, reverified: true } },
    managerAuthentication: ["lab-A", "lab-A-after"].map(scope => ({ scope, signedIn: true, logout: "confirmed" })) };
}

const labelOp = "ADSModule/UpdateInstanceInfo";

function labelReceipt() {
  const list = "FileManagerPlugin/GetDirectoryListing", read = "FileManagerPlugin/ReadFileChunk";
  const persistence = ["Core/GetStatus", list, list, read, read];
  const operations = ["Core/Login", "Core/GetModuleInfo", "Core/GetAPISpec", ...persistence, "Core/GetStatus",
    "Core/GetTasks", "Core/GetUserList", "Core/GetConfigs", list, "FileManagerPlugin/CalculateFileMD5Sum",
    "Core/GetConfig", list, read, read, list, list, read, "Core/GetUserList", "Core/GetStatus", ...persistence,
    "Core/GetStatus", "Core/GetTasks", "Core/Logout"];
  const controller = (operation: string) => ({ scope: "controller", operation, ok: true });
  const inventory = (count: number) => Array.from({ length: count }, () => controller("ADSModule/GetInstances"));
  const action = (operation: string) => ({ ...controller(operation), acknowledged: true, confirmed: true });
  const local = operations.flatMap((operation, i) => [
    ...inventory([3, 8, operations.length - 9, operations.length - 8, operations.length - 3].includes(i) ? 1 : 0),
    { scope: "lab-A", operation, ok: true },
  ]);
  const base = receipt([...inventory(1), controller("ADSModule/GetInstance"), controller("Core/GetTasks"),
    ...inventory(2), action(labelOp), ...inventory(4), action(labelOp), ...inventory(4),
    action("ADSModule/StartInstance"), ...inventory(3), controller("ADSModule/ManageInstance"), ...local,
    ...inventory(1), action("ADSModule/StopInstance"), ...inventory(2)]);
  const proof = ["gameplan", "gameconfig", "configure", "install", "boot", "reload"];
  return { ...base, success: true, pendingTasks: 0, requireFullCatalog: true, execution: { failed: 0, skipped: 0 },
    catalogs: { ...base.catalogs, "lab-A": { ...restartReceipt().catalogs["lab-A"], minecraft28: { matched: 160 } } },
    recheck: { slot: "A", exercise: "adslabel", sourceSHA256: "a".repeat(64), readinessAttempts: 1,
      started: true, stopped: true, persisted: true, originalsIntact: true, existingWorld: true,
      label: { ready: true, changed: true, restored: true, verified: true },
      gameVersion: "26.4", gameProof: Object.fromEntries(proof.map((stage, i) => [stage, String(i).repeat(64)])),
      packageVerified: true, worldVerified: true, worldBytes: 256, allowlistEnabled: true, allowlistEnforced: true,
      onlineMode: true, eulaFile: true },
    managerAuthentication: [{ scope: "lab-A", signedIn: true, logout: "confirmed" }] };
}

it("reserves label credit for a restored display name and a complete stopped-world check", () => {
  for (const issue of ["valid", "read", "foreign", "ack", "early", "missing-guard", "restore", "unexpected", "game", "logout"]) {
    const report = labelReceipt();
    const calls = report.checks as { scope: string; operation: string; acknowledged?: boolean }[];
    const change = calls.findIndex(c => c.operation === labelOp);
    if (issue === "read") calls.splice(change + 1, 1);
    if (issue === "foreign") calls[change - 1].scope = "lab-B";
    if (issue === "ack") delete calls[change].acknowledged;
    if (issue === "early") calls.splice(-2, 1);
    if (issue === "missing-guard") calls.splice(calls.findIndex(c => c.scope === "lab-A") + 3, 1);
    if (issue === "restore") report.recheck.label.restored = false;
    if (issue === "unexpected") calls.find(c => c.operation === "Core/GetConfigs")!.operation = "Core/SetConfig";
    if (issue === "game") report.recheck.gameProof.reload = "no";
    if (issue === "logout") report.managerAuthentication[0].logout = "missing";
    const { reportReview } = JSON.parse(review([report]).stdout);
    expect(reportReview.unconfirmed, issue).toEqual(issue === "valid" ? [] : [labelOp]);
    expect(reportReview.successful.includes(labelOp), issue).toBe(issue === "valid");
  }
});

const changes = [{ operation: "ADSModule/SetInstanceConfig", exercise: "adsview" },
  { operation: "ADSModule/SetInstanceSuspended", exercise: "adspause" }];

function changeReceipt(row: typeof changes[number]) {
  const original = restartReceipt();
  const action = { scope: "controller", operation: row.operation, ok: true, acknowledged: true, confirmed: true };
  const inventory = { scope: "controller", operation: "ADSModule/GetInstances", ok: true };
  const get = (scope: string) => ({ scope, operation: "Core/GetConfig", ok: true });
  const restore = { ...action, scope: "lab-A-after", operation: "Core/SetConfig" };
  const rows = original.checks as Array<{ scope: string; operation: string; ok: boolean }>;
  const checks = rows.flatMap(entry => {
    if (entry.operation === "ADSModule/RestartInstance") {
      return row.exercise === "adsview" ? [inventory, action, inventory] : [inventory, action, inventory, inventory, action, inventory];
    }
    if (row.exercise === "adsview" && entry.operation === "Core/Logout" && entry.scope !== "controller") {
      return entry.scope === "lab-A" ? [get(entry.scope), entry] : [get(entry.scope), restore, get(entry.scope), entry];
    }
    return [entry];
  });
  return { ...original, checks, recheck: { ...original.recheck, exercise: row.exercise, cycle: undefined,
    managerControl: { initial: true, changed: true, restored: true, reverified: true } } };
}

it.each(changes)("requires both confirmed transitions for $operation and verification after restoration", row => {
  const good = changeReceipt(row);
  const read = (value: object) => JSON.parse(review([value]).stdout).reportReview;
  expect(read(good).successful).toContain(row.operation);
  for (const issue of ["missing", "observation", "restore", "recheck", "extra"]) {
    const report = changeReceipt(row);
    const index = report.checks.findIndex(c => c.operation === row.operation);
    if (issue === "missing") report.checks.splice(row.exercise === "adsview"
      ? report.checks.findIndex(c => c.operation === "Core/SetConfig") : index, 1);
    if (issue === "observation") report.checks.splice(row.exercise === "adsview"
      ? report.checks.findIndex(c => c.operation === "Core/SetConfig") - 1 : index - 1, 1);
    if (issue === "restore") report.recheck.managerControl.restored = false;
    if (issue === "recheck") report.recheck.managerControl.reverified = false;
    if (issue === "extra") report.checks.splice(index, 0, report.checks[index]!);
    const result = read(report);
    expect(result.unconfirmed, issue).toContain(row.operation);
    expect(result.successful).not.toContain(row.operation);
  }
});

it("requires both observed restart states, ordered logouts, and fresh manager verification", () => {
  for (const issue of ["down", "up", "logout", "after", "order", "world", "catalog", "write", "scope"] as const) {
    const report = restartReceipt();
    if (issue === "up" || issue === "down") report.recheck.cycle[issue] = false;
    if (issue === "logout") report.managerAuthentication[1]!.logout = "failed";
    if (issue === "after") report.checks.splice(-4, 1);
    if (issue === "order") [report.checks[3], report.checks[4]] = [report.checks[4]!, report.checks[3]!];
    if (issue === "world") report.recheck.worldVerified = false;
    if (issue === "catalog") report.catalogs["lab-A-after"].matchedParameters = 208;
    if (issue === "write") report.checks.splice(-4, 0, { scope: "lab-A-after", operation: "Core/SetConfig", ok: true });
    if (issue === "scope") report.checks.splice(-4, 0, { scope: "controller", operation: "Core/GetUserList", ok: true });
    const result = review([report]);
    expect(result.status).toBe(1);
    const { reportReview } = JSON.parse(result.stdout);
    expect(reportReview.unconfirmed, issue).toEqual(["ADSModule/RestartInstance"]);
    expect(reportReview.successful).not.toContain("ADSModule/RestartInstance");
  }
});

const accessOp = "Core/CurrentSessionHasPermission";

function accessReceipt() {
  const identity = ["ADSModule/GetInstances", "ADSModule/GetInstance"];
  const extra = [...identity, "Core/GetTasks", "Core/GetPermissionsSpec", ...identity, accessOp, ...identity]
    .map(operation => ({ scope: "controller", operation, ok: true,
      ...(operation === accessOp ? { acknowledged: true, confirmed: true } : {}) }));
  return {
    ...receipt(extra), success: true, pendingTasks: 0, requireFullCatalog: true,
    recheck: { slot: "A", sourceSHA256: "a".repeat(64), exercise: "manageraccess", started: false, persisted: false, stopped: true,
      managerAccess: { bound: true, declared: true, permitted: true } },
  };
}

it("reproduces the live method set from several reports and excludes child calls, duplicate reads and early acknowledgments", () => {
  const pinned = JSON.parse(fs.readFileSync("packages/amp-client/spec/2.8.0.8-execution.json", "utf8"));
  const liveChanges = changes.filter(change => pinned.successful.includes(change.operation));
  const special = ["Core/Login", "Core/Logout", "ADSModule/RestartInstance", labelOp, accessOp, ...liveChanges.map(row => row.operation)];
  const actions = pinned.successful.filter((name: string) => !special.includes(name))
    .map((operation: string) => ({ scope: "controller", operation, ok: true,
      ...(["ADSModule/CreateInstanceFromSpec", "ADSModule/StartInstance", "ADSModule/StopInstance"].includes(operation)
        ? { acknowledged: true, confirmed: true } : {}) }));
  const reports = [receipt([...actions.slice(0, 10), { scope: "instance", operation: "Core/Restart", ok: true },
    { scope: "controller", operation: "ADSModule/CreateInstance", ok: true },
    { scope: "controller", operation: "ADSModule/CreateInstanceFromSpec", ok: false, failure: "declined" }]),
  receipt([...actions.slice(5), { scope: "controller", operation: "ADSModule/StartInstance", ok: false, acknowledged: true, confirmed: false },
    { scope: "controller", operation: "Core/GetPortSummaries", skipped: "not-advertised" }]),
  restartReceipt(), labelReceipt(), accessReceipt(), ...liveChanges.map(changeReceipt)];
  const result = review(reports);
  expect(result.status, result.stderr).toBe(0);
  expect(JSON.parse(result.stdout).reportReview).toEqual({
    reports: 5 + liveChanges.length, succeeded: pinned.successful.length, successful: [...pinned.successful].sort(),
    failed: ["ADSModule/CreateInstanceFromSpec"], unconfirmed: ["ADSModule/CreateInstance", "ADSModule/StartInstance"],
    skipped: ["Core/GetPortSummaries"], newSuccesses: [], missingSuccesses: [], matchesRecordedSuccesses: true,
  });
  expect(review(reports, ["--require-live-controller"]).status).toBe(1);
});

it("streams complete multi-stage lab evidence and caps the number of selected reports", () => {
  const reports = Array.from({ length: 128 }, () => receipt());
  const result = review(reports);
  expect(JSON.parse(result.stdout).reportReview).toMatchObject({ reports: 128, succeeded: 4 });
  const over = review([...reports, receipt()]);
  expect(over.status).toBe(1);
  expect(over.stderr).toContain("at most 128");
});

it("reports differences without changing the bundled execution record", () => {
  const report = receipt([{ scope: "controller", operation: "ADSModule/GetGroup", ok: true }]);
  const result = review([report]);
  expect(result.status).toBe(1);
  const data = JSON.parse(result.stdout);
  expect(data.reportReview).toMatchObject({ succeeded: 5, newSuccesses: ["ADSModule/GetGroup"], matchesRecordedSuccesses: false });
  expect(data.reportReview.missingSuccesses).toContain("Core/GetStatus");
  expect(data.liveController.successful).not.toContain("ADSModule/GetGroup");
});

it("rejects incomplete, unsigned, inconsistent or unrelated reports without revealing provider text", () => {
  const outdated = receipt(), incomplete = receipt(), unsigned = receipt(), revision = receipt();
  outdated.catalogs.controller.version = "2.7.0.1";
  incomplete.catalogs.controller.matchedParameters = 346;
  unsigned.authentication.logout = "failed";
  revision.catalogs.controller.overrides = {};
  for (const entry of [outdated, incomplete, unsigned, revision, "private-receipt-canary",
    receipt([{ scope: "controller", operation: "Core/private-receipt-canary", ok: true }]),
    receipt([{ scope: "controller", operation: "Core/GetStatus", ok: true, skipped: "ignored" }])]) {
    const result = review([entry]);
    expect(result.status).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("Expected");
  }
  expect(review([receipt()], ["--write-docs"]).status).toBe(1);
});
