import * as fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { beforeEach, afterEach, expect, it } from "vitest";
import { GenericAmpAdapter, createZipArchiveBuffer } from "../src/index.js";

const adapter = new GenericAmpAdapter();
let root: string;
beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), "generic-regressions-")); });
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));
function put(name: string, data: string | Buffer | object) {
  const file = path.join(root, name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, typeof data === "string" || Buffer.isBuffer(data) ? data : JSON.stringify(data));
  return file;
}

it("scans BeamMP server plugin folders and client ZIPs from each resource root", async () => {
  put("Resources/Server/Welcome/main.lua", "print('hello')");
  put("Resources/Server/Welcome/helpers.lua", "return {}");
  put("Resources/Server/Ignore/readme.txt", "not a plugin");
  fs.mkdirSync(path.join(root, "Resources/Server/NotAFile/main.lua"), { recursive: true });
  put("Resources/Client/cars.zip", createZipArchiveBuffer({ "vehicles/car.json": "{}" }));
  for (const folder of [root, path.join(root, "Resources")]) {
    const report = await adapter.detectConflicts(folder);
    expect(report).toMatchObject({ totalScanned: 2, conflicts: [] });
    expect(report.mods).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: "welcome", version: "", environment: "server_only", filePath: path.join(root, "Resources/Server/Welcome") }),
      expect.objectContaining({ id: "cars", version: "" }),
    ]));
  }
  expect((await adapter.detectConflicts(path.join(root, "Resources/Server"))).mods.map(m => m.id)).toEqual(["welcome"]);
  expect((await adapter.detectConflicts(path.join(root, "Resources/Client"))).mods.map(m => m.id)).toEqual(["cars"]);
});

it.each(["?", "(?)"])("checks installed %s dependencies as blocking mismatches while ignoring absent or disabled targets", async prefix => {
  put("main/info.json", { name: "main", version: "1.0", dependencies: [`${prefix} util >= 2`, `${prefix} missing >= 2`, `${prefix} base >= 2`] });
  let report = await adapter.detectConflicts(root);
  expect(report.conflicts).toEqual([]);
  put("util/info.json", { name: "util", version: "1.0" });
  report = await adapter.detectConflicts(root);
  expect(report).toMatchObject({ hasBlockingIssues: true, conflicts: [{ type: "version_mismatch", severity: "High", recommendedAction: "keep_newest" }] });
  put("mod-list.json", { mods: [{ name: "util", enabled: false }, { name: "base", enabled: false }] });
  expect((await adapter.detectConflicts(root)).conflicts).toEqual([]);
  put("mod-list.json", { mods: [{ name: "util", enabled: true }] });
  put("util/info.json", { name: "util", version: "2.0" });
  expect((await adapter.detectConflicts(root)).conflicts).toEqual([]);
});

it("honors pinned Factorio copies in duplicate, dependency and incompatibility checks", async () => {
  put("main/info.json", { name: "main", version: "1.0", dependencies: ["util >= 2"] });
  const pinned = put("util1/info.json", { name: "util", version: "1.0" });
  put("util3/info.json", { name: "util", version: "3.0", dependencies: ["missing", "! main"] });
  put("mod-list.json", { mods: [{ name: "util", version: "1.0", enabled: true }] });
  let report = await adapter.detectConflicts(root);
  expect(report.conflicts).toMatchObject([{ type: "version_mismatch", files: [path.join(root, "main"), path.dirname(pinned)] }]);
  for (const policy of ["keep_newest", "keep_oldest"] as const) expect((await adapter.resolveConflicts(report, policy)).movedFiles).toEqual([]);
  put("mod-list.json", { mods: [{ name: "util", version: "4.0" }] });
  expect((await adapter.detectConflicts(root)).conflicts).toMatchObject([{ type: "missing_dependency", missingDependencyId: "util" }]);
  put("mod-list.json", { mods: [{ name: "util", version: "3.0", enabled: "TRUE" }] });
  report = await adapter.detectConflicts(root);
  expect(report.conflicts.map(c => c.type).sort()).toEqual(["missing_dependency", "version_mismatch"]);
  put("mod-list.json", { mods: [{ name: "util", enabled: false }] });
  expect((await adapter.detectConflicts(root)).conflicts).toMatchObject([{ type: "missing_dependency", description: expect.stringContaining("disabled") }]);
});

it("ignores invalid and empty pins, accepts enabled omission, and ignores constraints on incompatibilities", async () => {
  put("a/info.json", { name: "a", dependencies: ["! b > 9"] });
  put("b/info.json", { name: "b", version: "1.0" });
  put("mod-list.json", { mods: [{ name: "a", version: 12 }, { name: "b", version: " " }] });
  expect((await adapter.detectConflicts(root)).conflicts).toMatchObject([{ type: "version_mismatch", severity: "Critical" }]);
  put("mod-list.json", { mods: [{ name: "b", enabled: false }] });
  expect((await adapter.detectConflicts(root)).conflicts).toEqual([]);
});

it("preserves unknown versions and refuses arbitrary duplicate deletion", async () => {
  put("unknown.lua", "print(1)");
  put("unknown.dll", "binary content");
  put("factorio/info.json", { name: "factorio" });
  put("vintage/modinfo.json", { modid: "vintage" });
  const report = await adapter.detectConflicts(root);
  expect(report.mods.every(mod => mod.version === "")).toBe(true);
  expect(report.conflicts).toMatchObject([{ type: "duplicate_id", recommendedAction: "none", targetFileToQuarantine: undefined }]);
  for (const policy of ["keep_newest", "keep_oldest", "quarantine_all_conflicting"] as const) expect((await adapter.resolveConflicts(report, policy)).movedFiles).toEqual([]);
});

it.each(['"oops"', '"27015"', "false", "null", "[]", "0", "65536", "1.5"])("rejects invalid universal port %s", async value => {
  const report = await adapter.validateConfig("server.json", `{"Port":${value}}`);
  expect(report).toMatchObject({ valid: false, issues: [expect.objectContaining({ key: "Port", severity: "High" })] });
});
it("rejects a nonnumeric quoted INI port and accepts valid nested ports", async () => {
  expect(await adapter.validateConfig("server.ini", '[Network]\nPort = "oops"')).toMatchObject({ valid: false });
  expect(await adapter.validateConfig("server.json", '{"network":{"Port":27015}}')).toMatchObject({ valid: true, issues: [] });
});
