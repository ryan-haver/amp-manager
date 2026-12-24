import { afterEach, beforeEach, expect, it } from "vitest";
import { execFile, spawn, spawnSync } from "node:child_process";
import { promisify } from "node:util";
import { once } from "node:events";
import { createHash, randomUUID } from "node:crypto";
import { gzipSync } from "node:zlib";
import { newEventSchedule } from "./lab-event-fixtures.js";
import { newScheduler } from "./lab-task-fixtures.js";
import { newScoreSchedule } from "./lab-score-fixtures.js";
import { markerZip } from "./lab-zip-fixture.js";
import { javaDefaults } from "./lab-game-fixture.js";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { hasPython, python, runCli, runReview } from "./cli-terminal.js";
import { normalizeAmpBackup } from "../src/index.js";
import { controllerSpec, guid, minecraftSpec, spec } from "./native-fixtures.js";
import { checkBatchFiles, checkRepeatedCoverage, checkRepeatedCycle, checkResumedBatch } from "./lab-batch-fixtures.js";
import { checkStorageReceipts } from "./lab-storage-fixtures.js";
import { checkCompletion, checkRestoreSources, checkPriorReports, checkRejectedControllerCalls } from "./lab-source-fixtures.js";
import { checkControllerReceipts, checkGameReceipts, checkInterruptedStartup, checkPairReceipts, timedOutBoot } from "./lab-receipt-fixtures.js";

const target = "856cff5c-dc43-4226-a3a1-56255620023f";
const panel = "192.168.203.21";
const templateId = "55555555-5555-4555-8555-555555555555";
const existing = { InstanceID: guid, InstanceName: "other-private-server", IP: "127.0.0.1",
  Module: "Minecraft", Port: 8500, Running: true, StartOnBoot: true };
const password = "fixture-private-password";
const serviceToken = "22222222-2222-4222-8222-2222222222AB";
const session = "fixture-private-session";
const managerSession = "fixture-child-session-";
const managedAuthorization = "fixture-manager-grant-";
const user = "fixture-private-user";
const batch = ["--batch", "Trial1"];
const compoundTimeout = process.env.AMP_TEST_SCRIPT_COVERAGE === "1" ? 240000 : 180000;
const pythonAvailable = hasPython();
const hasLauncher = process.platform === "win32" && spawnSync("pwsh.exe", ["-NoProfile", "-NonInteractive", "-Command",
  "if ($PSVersionTable.PSVersion -lt [version]'7.4') { exit 1 }"], { windowsHide: true, timeout: 30000 }).status === 0;
const refusals = [
  { code: "exception", message: "Value must either be null or a non-empty string. (Parameter 'AdminUsername')", status: 200, expected: "creation-admin-username" },
  { code: "username", message: "Value must either be null or a non-empty string. (Parameter 'AdminUsername')", status: 400, expected: "creation-admin-username" },
  { code: "password", message: "Invalid AdminPassword", status: 200, expected: "creation-admin-password" },
  { code: "missing", message: "The deployment licence key is not configured.", status: 200, expected: "creation-license-missing" },
  { code: "expired", message: "The license has expired.", status: 400, expected: "creation-license-rejected" },
  { code: "quota", message: "Your instance limit has been reached.", status: 200, expected: "creation-instance-limit" },
  { code: "activation", message: "Activation failed.", status: 200, expected: "creation-activation-failed" },
  { code: "mention", message: "Check license configuration.", status: 200, expected: "creation-license-reference" },
  { code: "permission", message: "Permission required to read license configuration.", status: 403, expected: "creation-permission" },
  { code: "nested", message: "Value must be a non-empty string", status: 500, expected: "creation-admin-username" },
];
type Manager = typeof existing & { FriendlyName?: string; folder: string; files: Map<string, string>; Suspended?: boolean };
type Call = { operation: string; id?: string; params: Record<string, unknown>; authorization?: string };
let server: http.Server;
let root: string, journal: string, origin: string, fault: string;
let calls: Call[], managers: Manager[], unexpected: string[];

const eventSchedules = new WeakMap<Manager, ReturnType<typeof newEventSchedule>>();
const schedules = new WeakMap<Manager, ReturnType<typeof newScheduler>>();
const scoreSchedules = new WeakMap<Manager, ReturnType<typeof newScoreSchedule>>();
const restarting = new WeakMap<Manager, number>();
const count = (operation: string) => calls.filter(c => c.operation === operation).length;
const fail = (message: string) => { unexpected.push(message); throw new Error(message); };
const ok = { Status: true };

// Additional file operations are confined to this synthetic tree after the
// original two managers have completed their ordinary drill.
type Scratch = { directories: Set<string>; backups: object[] };
const scratch = new WeakMap<Manager, Scratch>();
const partialUploads = new WeakMap<Manager, { name: string; data: string }>();
function storageResponse(manager: Manager, op: string, p: Record<string, unknown>) {
  const dir = manager.folder, files = manager.files;
  const store: Scratch = scratch.get(manager) ?? { directories: new Set<string>([dir]), backups: [] };
  scratch.set(manager, store);
  const folders = store.directories;
  const pathOf = (value: unknown) => {
    const name = String(value);
    if (!name.startsWith(dir + "/") || /[\\:]/.test(name) || name.includes("..")) return fail("out of scope");
    return name;
  };
  const original = dir + "/fixture.txt";
  switch (op) {
    case "FileManagerPlugin/CalculateFileMD5Sum": {
      if (p.FilePath !== "minecraft_server.jar" || !installed.has(manager)) return fail("unexpected package checksum");
      return { ...ok, Result: fault === "spec-storage-java-checksum" ? password : "a".repeat(32) };
    }
    case "LocalFileBackupPlugin/GetBackups":
      return fault === "spec-storage-existing" ? [{ Title: user }] : store.backups;
    case "LocalFileBackupPlugin/RefreshBackupList": return undefined;
    case "LocalFileBackupPlugin/SetBackupSticky": {
      const record = store.backups[0] as { Id: string; Sticky: boolean };
      if (store.backups.length !== 1 || record.Id !== p.BackupId || p.Sticky !== !record.Sticky) return fail("invalid backup pin");
      record.Sticky = Boolean(p.Sticky);
      return ok;
    }
    case "LocalFileBackupPlugin/DeleteLocalBackup": {
      const added = store.backups[1] as { Title: string; Id: string };
      if (!fault.startsWith("spec-storage-java-copy") || store.backups.length !== 2 ||
          !/^AMP Manager temporary [a-f0-9]{16}$/.test(added.Title) || p.BackupId !== added.Id) return fail("unsafe archive deletion");
      store.backups.pop();
      return ok;
    }
    case "LocalFileBackupPlugin/TakeBackup": {
      if (fault.startsWith("spec-storage-java-copy") && store.backups.length === 1 && p.S3 === false && p.Local === true &&
          p.Sticky === false && p.BackupWhileRunning === false && /^AMP Manager temporary [a-f0-9]{16}$/.test(String(p.Title))) {
        store.backups.push({ Title: p.Title, Id: randomUUID(), Description: p.Description, Timestamp: new Date().toISOString(),
          StoredLocally: true, StoredRemotely: false, Sticky: false, TotalSizeBytes: 9300, CompressedSizeBytes: 4600 });
        return ok;
      }
      if (store.backups.length || p.S3 !== false || p.Local !== true || p.DirtyOnly !== false || p.WasCreatedAutomatically !== false ||
          p.BackupWhileRunning !== false || p.Sticky !== false || !/^AMP Manager [a-f0-9]{16}$/.test(String(p.Title))) return fail("unsafe backup");
      store.backups.push({ Name: fault === "spec-storage-wrong" ? user : p.Title, Id: randomUUID(), Description: p.Description,
        Timestamp: new Date().toISOString(), Sticky: false, TotalSizeBytes: 702, CompressedSizeBytes: 347, StoredLocally: true, StoredRemotely: false });
      return ok;
    }
    case "FileManagerPlugin/GetDirectoryListing": {
      if (p.Dir === "") return [...(fault === "spec-storage-java-world" ? [{ Filename: "level.dat", IsDirectory: false }] : []),
        ...(installed.has(manager) ? [{ Filename: "minecraft_server.jar", IsDirectory: false,
          SizeBytes: fault === "spec-storage-java-short" ? 1024 : 50232321 }] : []),
        ...(fault.startsWith("spec-storage-java") ? [{ Filename: "__AMPBackupManifest.ampjson", IsDirectory: false,
          SizeBytes: fault === "spec-storage-java-badmanifest" ? 5000 : 449, IsSymlink: fault === "spec-storage-java-link" }] : []),
        { Filename: dir, IsDirectory: true }, { Filename: ".Trash", IsDirectory: true },
        { Filename: "plugins", IsDirectory: true }, { Filename: "server.properties", IsDirectory: false, SizeBytes: 0 }];
      if (p.Dir === ".Trash") return [{ Filename: "container", IsDirectory: true }];
      if (p.Dir === "plugins") return fault === "spec-storage-plugin" ? [{ Filename: "unrelated", IsDirectory: true }] : [];
      const current = String(p.Dir);
      if (!folders.has(current)) return fail("directory unavailable");
      const prefix = current + "/";
      const child = (s: string) => s.startsWith(prefix) && !s.slice(prefix.length).includes("/");
      return [...Array.from(folders).filter(child).map(d => ({ Filename: d.slice(prefix.length), IsDirectory: true,
          ...(fault === "spec-storage-sync-linked" && d.endsWith("/empty") ? { IsLink: true } : {}) })),
        ...Array.from(files).filter(([name]) => child(name) &&
          (fault !== "spec-storage-exclusion-flag" || name !== prefix + ".backupExclude")).map(([name, data]) => ({
          Filename: name.slice(prefix.length),
          ...(fault === "spec-storage-exclusion-flag" ? { IsExcluded: files.has(prefix + ".backupExclude") } : {}),
          // Exercise alternate AMP listing fields on the post-move download.
          ...(/\/synced-[a-f0-9]{16}$/.test(current)
            ? { isDirectory: false, Size: Buffer.from(data, "base64").length }
            : { IsDirectory: false, SizeBytes: Buffer.from(data, "base64").length }),
          ...(fault === "spec-storage-upload-link" && name.endsWith(".part") ? { IsLink: true } : {}) }))];
    }
    case "LocalFileBackupPlugin/RestoreBackup": {
      const backup = store.backups[0] as { Id: string };
      const held = [...files.keys()].find(name => /\/extracted-[a-f0-9]{16}\/held-[a-f0-9]{16}\.txt$/.test(name));
      if (!held || p.BackupId !== backup.Id || p.DeleteExistingData !== false || files.get(held) !== files.get(original)) {
        return fail("unsafe restore");
      }
      const destination = held.slice(0, held.lastIndexOf("/")) + "/fixture.txt";
      if (files.has(destination)) return fail("target not vacated");
      files.set(destination, fault === "spec-storage-bad-restore" ? "YmFk" : files.get(original)!);
      return ok;
    }
    case "FileManagerPlugin/RenameFile": {
      const name = pathOf(p.Filename);
      if (!/\/extracted-[a-f0-9]{16}\/fixture\.txt$/.test(name) || !/^held-[a-f0-9]{16}\.txt$/.test(String(p.NewFilename)) ||
          !files.has(name)) return fail("unsafe marker path");
      const destination = name.slice(0, name.lastIndexOf("/")) + "/" + p.NewFilename;
      if (files.has(destination)) return fail("unsafe marker destination");
      files.set(destination, files.get(name)!);
      files.delete(name);
      return ok;
    }
    case "FileManagerPlugin/ReadFileChunk":
    case "FileManagerPlugin/GetFileChunk": {
      const name = pathOf(p.Filename);
      if (!files.has(name)) return fail("unknown storage read");
      return op.endsWith("/ReadFileChunk") ? { ...ok, Result: files.get(name) } : { Data: files.get(name) };
    }
    case "FileManagerPlugin/CreateDirectory": {
      const folder = pathOf(p.NewPath);
      if (/\/sync-[a-f0-9]{16}(?:\/empty)?$/.test(folder)) {
        if (folders.has(folder) || !folders.has(path.posix.dirname(folder))) return fail("sync folder collision");
        if (!(folder.endsWith("/empty") && fault === "spec-storage-sync-missing-empty")) folders.add(folder);
        if (!folder.endsWith("/empty") && fault === "spec-storage-sync-extra-file") files.set(folder + "/unknown", "eA==");
        return ok;
      }
      if (!/\/(sample|extracted|upload|release)-[a-f0-9]{16}$/.test(folder) || folders.has(folder)) return fail("folder collision");
      folders.add(folder);
      if (fault === "spec-storage-occupied") files.set(folder + "/unexpected.bin", "ZGF0YQ==");
      return ok;
    }
    case "FileManagerPlugin/DownloadFileFromURL": {
      const folder = pathOf(p.TargetDirectory);
      if (!folders.has(folder) || !/\/release-[a-f0-9]{16}$/.test(folder) ||
          p.Source !== "https://piston-meta.mojang.com/v1/packages/3a6156214e8e872d28b5b9e8a0ec6d668db7508c/26.4.json") return fail("unsafe release download");
      files.set(folder + "/26.4.json", Buffer.alloc(47942, 0x78).toString("base64"));
      return ok;
    }
    case "FileManagerPlugin/CopyFile": {
      const folder = pathOf(p.TargetDirectory);
      if (p.Origin !== original || !folders.has(folder) || files.has(folder + "/fixture.txt") || folder === dir) return fail("unsafe copy");
      files.set(folder + "/fixture.txt", fault === "spec-storage-corrupt" ? "YmFk" : files.get(original)!);
      return ok;
    }
    case "FileManagerPlugin/RenameDirectory": {
      const before = pathOf(p.oldDirectory), after = dir + "/" + p.NewDirectoryName;
      if (/\/sync-[a-f0-9]{16}$/.test(before)) {
        if (after !== before.replace("/sync-", "/synced-") || !folders.has(before) || folders.has(after)) return fail("unsafe sync move");
        if (fault === "spec-storage-sync-silent-move") return ok;
        for (const name of [before, before + "/empty"]) {
          if (!folders.delete(name)) return fail("missing sync directory");
          folders.add(after + name.slice(before.length));
        }
        for (const [name, bytes] of [...files]) if (name.startsWith(before + "/")) {
          files.delete(name); files.set(after + name.slice(before.length), bytes);
        }
        return ok;
      }
      if (!/\/sample-[a-f0-9]{16}$/.test(before) || !folders.has(before) || folders.has(after)) return fail("unsafe rename");
      folders.delete(before);
      folders.add(after);
      files.set(after + "/fixture.txt", files.get(before + "/fixture.txt")!);
      files.delete(before + "/fixture.txt");
      return ok;
    }
    case "FileManagerPlugin/DownloadFolderAsZip": {
      const folder = pathOf(p.DirectoryPath);
      const tag = folder.match(/\/upload-([a-f0-9]{16})$/)?.[1];
      const marker = "marker-" + tag + ".txt";
      if (!tag || !folders.has(folder) || !files.has(folder + "/" + marker)) return fail("unsafe zip download");
      if (fault === "spec-storage-zip-link") return { ...ok, Result: origin + "/" + password };
      if (fault === "spec-storage-zip-opaque") return { ...ok, Result: password };
      const content = Buffer.from(fault === "spec-storage-zip-other" ? "different" : "AMP Manager " + tag);
      const zip = markerZip(fault === "spec-storage-zip-rename" ? "other" : marker, content).toString("base64");
      if (fault === "spec-storage-zip-sibling") {
        files.set(folder + ".zip", zip);
        return { ...ok, Result: folder + ".zip" };
      }
      return { ...ok, Result: zip };
    }
    case "FileManagerPlugin/ChangeExclusion": {
      const name = pathOf(p.ModifyPath), marker = name.slice(name.lastIndexOf("/") + 1);
      const tag = name.match(/\/upload-([a-f0-9]{16})\/marker-\1\.txt$/)?.[1];
      const rule = name.slice(0, name.lastIndexOf("/") + 1) + ".backupExclude";
      if (!tag || p.AsDirectory !== false || p.Exclude === files.has(rule) ||
          files.get(name) !== Buffer.from("AMP Manager " + tag).toString("base64")) return fail("unsafe exclusion");
      if (fault === "spec-storage-exclusion-silent") return ok;
      if (p.Exclude) {
        const text = fault === "spec-storage-exclusion-unknown" ? "*.txt" : marker + "\r\n";
        files.set(rule, Buffer.from(text).toString("base64"));
        if (fault === "spec-storage-exclusion-interrupted") return { Status: false, Reason: password };
      } else if (fault !== "spec-storage-exclusion-stuck") files.delete(rule);
      return ok;
    }
    case "FileManagerPlugin/UploadFolder": {
      const folder = pathOf(p.TargetDirectory);
      const tag = folder.match(/\/upload-([a-f0-9]{16})$/)?.[1];
      const rows = p.Files as { RelativePath: string; Base64Data: string }[];
      if (!tag || !folders.has(folder) || rows.length !== 1 || rows[0].RelativePath !== "marker-" + tag + ".txt" ||
          Buffer.from(rows[0].Base64Data, "base64").toString() !== "AMP Manager " + tag) return fail("unexpected folder upload");
      if (fault !== "spec-storage-silent") files.set(folder + "/" + rows[0].RelativePath, rows[0].Base64Data);
      return ok;
    }
    case "FileManagerPlugin/ReleaseFileUploadLock": {
      const name = pathOf(p.Filename);
      const open = partialUploads.get(manager);
      if (!open || open.name !== name) return fail("unrelated upload lock");
      partialUploads.delete(manager);
      if (fault === "spec-storage-refusal") return { Status: false, Reason: password };
      if (fault === "spec-storage-split") {
        files.set(name + ".part", Buffer.from(" verified").toString("base64"));
      } else if (fault !== "spec-storage-silent") {
        const bytes = Buffer.from(open.data, "base64");
        if (fault === "spec-storage-wrongbytes") bytes[0] ^= 1;
        files.set(fault === "spec-storage-partial" || fault.startsWith("spec-storage-resume") || fault.startsWith("spec-storage-open") ? name + ".part" : name, bytes.toString("base64"));
      }
      return ok;
    }
    case "FileManagerPlugin/WriteFileChunk":
    case "FileManagerPlugin/AppendFileChunk": {
      const name = pathOf(p.Filename);
      if (/\/sync-[a-f0-9]{16}\/(?:keep|same|new|old)\.txt$/.test(name)) {
        if (!op.endsWith("/WriteFileChunk") || !folders.has(path.posix.dirname(name)) || p.FinalChunk !== true ||
            p.Offset !== 0 || typeof p.Data !== "string" || p.Data.length > 128) return fail("unsafe sync upload");
        if (fault === "spec-storage-sync-stale") files.set(name, Buffer.alloc(Buffer.from(p.Data, "base64").length).toString("base64"));
        else if (!(fault === "spec-storage-sync-silent-update" && files.has(name))) files.set(name, p.Data);
        return ok;
      }
      const tag = name.match(/\/upload-([a-f0-9]{16})\/marker-\1\.txt$/)?.[1];
      if (tag) {
        const expected = "AMP Manager " + tag;
        const open = fault.startsWith("spec-storage-open");
        if (!folders.has(dir + "/upload-" + tag)) return fail("invalid test upload");
        if (open && op.endsWith("AppendFileChunk")) {
          const part = partialUploads.get(manager);
          if (!part || part.name !== name || part.data !== Buffer.from(expected).toString("base64") ||
              p.Delete !== false || Buffer.from(String(p.Data), "base64").toString() !== " verified") return fail("unexpected active append");
          if (fault !== "spec-storage-open-silent") partialUploads.set(manager, { name, data: Buffer.from(expected + " verified").toString("base64") });
          return undefined;
        }
        if (partialUploads.has(manager)) return fail("invalid test upload");
        if (op.endsWith("AppendFileChunk")) {
          if (p.Delete !== false || Buffer.from(String(p.Data), "base64").toString() !== " verified" ||
              files.get(name) !== Buffer.from(expected).toString("base64")) return fail("unexpected legacy upload");
          partialUploads.set(manager, { name, data: Buffer.from(expected + " verified").toString("base64") });
          return undefined;
        }
        if (files.has(name + ".part")) {
          const partial = open ? expected + " verified" : expected;
          const tail = open ? "." : " verified";
          if (p.Offset !== Buffer.byteLength(partial) || p.FinalChunk !== true || files.has(name) ||
              Buffer.from(files.get(name + ".part")!, "base64").toString() !== partial ||
              Buffer.from(String(p.Data), "base64").toString() !== tail) return fail("unexpected resumed chunk");
          if (fault !== "spec-storage-resume-orphan") files.delete(name + ".part");
          const content = partial + (fault === "spec-storage-resume-missing" ? "" : tail);
          files.set(name, Buffer.from(content).toString("base64"));
          return ok;
        }
        if (p.Offset !== 0 || files.has(name) || Buffer.from(String(p.Data), "base64").toString() !== expected) {
          return fail("unexpected upload contents");
        }
        if (p.FinalChunk === true) files.set(name, String(p.Data));
        else if (p.FinalChunk === false) partialUploads.set(manager, { name, data: String(p.Data) });
        else return fail("unmarked upload");
        return ok;
      }
      if (!/\/verified-[a-f0-9]{16}\/append-[a-f0-9]{16}\.txt$/.test(name)) return fail("unexpected append path");
      if (op.endsWith("/WriteFileChunk") && !files.has(name)) {
        files.set(name, String(p.Data));
        return ok;
      }
      const chunk = op.endsWith("/WriteFileChunk") && p.Offset === Buffer.from(files.get(name) ?? "", "base64").length && p.FinalChunk;
      if (!files.has(name) || !chunk && (!op.endsWith("/AppendFileChunk") || p.Delete !== false)) return fail("unsafe append");
      if (fault === "spec-storage-noop") return undefined;
      files.set(name, Buffer.concat([Buffer.from(files.get(name)!, "base64"), Buffer.from(String(p.Data), "base64")]).toString("base64"));
      if (fault === "spec-storage-late") files.set(name.replace(/\/append-[a-f0-9]+\.txt$/, "/unrelated"), "YmFk");
      return chunk ? ok : undefined;
    }
    case "FileManagerPlugin/TrashFile": {
      const name = pathOf(p.Filename);
      if (/\/sync-[a-f0-9]{16}\/old\.txt$/.test(name) && files.has(name)) {
        if (fault !== "spec-storage-sync-silent-trash") files.delete(name);
        return ok;
      }
      if (!/\/verified-[a-f0-9]{16}\/append-[a-f0-9]{16}\.txt$/.test(name) || !files.delete(name)) return fail("unsafe file trash");
      return ok;
    }
    case "FileManagerPlugin/TrashDirectory": {
      const name = pathOf(p.DirectoryName);
      if (!/\/verified-[a-f0-9]{16}$/.test(name) || !folders.has(name) ||
          [...files.keys()].filter(k => k.startsWith(name + "/")).length !== 1 ||
          files.get(name + "/fixture.txt") !== files.get(original)) return fail("unsafe folder trash");
      folders.delete(name);
      files.delete(name + "/fixture.txt");
      return ok;
    }
    case "FileManagerPlugin/CreateArchive": {
      const name = pathOf(p.PathToArchive);
      if (!folders.has(name) || files.has(name + ".zip") || p.OverwriteExisting !== false) return fail("unsafe archive");
      files.set(name + ".zip", "WklQ");
      return ok;
    }
    case "FileManagerPlugin/ExtractArchive": {
      const destination = pathOf(p.DestinationPath);
      const name = pathOf(p.ArchivePath);
      if (!folders.has(destination) || files.get(name) !== "WklQ" || files.has(destination + "/fixture.txt")) return fail("unsafe extraction");
      files.set(destination + "/fixture.txt", fault === "spec-storage-extract" ? "YmFk" : files.get(original)!);
      return ok;
    }
    default: return fail("unexpected lab storage task " + op);
  }
}

const gameConfigs = new WeakMap<Manager, Record<string, unknown>>();
const storeState = new WeakMap<Manager, Record<string, string>>();
const installed = new WeakSet<Manager>();
function gameFixture(manager: Manager, op: string, p: Record<string, unknown>) {
  const values = gameConfigs.get(manager) ?? { ...javaDefaults };
  gameConfigs.set(manager, values);
  const declared = fault.startsWith("spec-storage-java-sleepcycle") ? { ...values, "Limits.SleepDelayMinutes": 10 } : values;
  const settings = Object.entries(declared).map(([key, value]) => ({ Node: "MinecraftModule." + key,
    CurrentValue: value, ReadOnly: false, EnumValues: key === "Minecraft.ServerType" ? { "10": "Official" } :
      key === "Minecraft.SpecificVersion" ? Object.fromEntries(["26.4.1-rc-1 (snapshot)", "1.21.9 (release)",
        "26.3 (release)", "26.4 (release)", "26.7 (snapshot)", "26.3.1 (release)"].map(v => [v, v])) : {}, private: password }));
  const lookup = (name: unknown) => settings.find(s => s.Node === name) ?? fail("unknown game setting");
  switch (op) {
    case "Core/RefreshSettingsSourceCache":
      if (fault === "spec-storage-java-cache-drift") values["Minecraft.SpecificVersion"] = "latest_snapshot";
      return undefined;
    case "Core/RefreshSettingValueList":
      if (p.Node !== "MinecraftModule.Minecraft.SpecificVersion") return fail("unexpected settings node");
      if (fault === "spec-storage-java-release-drift") values["Minecraft.SpecificVersion"] = "latest_snapshot";
      return ok;
    case "MinecraftModule/RefreshVersionLists":
      if (games.get(manager)?.state !== 0) return fail("upgrade while running");
      return ok;
    case "MinecraftModule/RefreshVersionListsIfStale": return { IsCompleted: true, private: password };
    case "Core/UpdateApplication":
      if (installed.has(manager) || values["Game.Whitelist"] !== true || values["Game.EnforceWhitelist"] !== true) return fail("unsafe game install");
      installed.add(manager);
      if (fault === "spec-storage-java-changed") values["Game.Whitelist"] = false;
      return ok;
    case "Core/GetSettingsSpec":
      if (fault === "spec-storage-java-cache-missing") return { section: [] };
      if (fault === "spec-storage-java-cache-list-changed" && count("Core/RefreshSettingsSourceCache")) {
        return { section: settings.slice(1) };
      }
      return { section: settings, limits: Object.entries({ MaxBackupCount: 28, MaxIndividualSizeMB: 1024, MaxTotalSizeMB: 2048 })
        .map(([key, CurrentValue]) => ({ Node: "LocalFileBackupPlugin.Limits." + key, CurrentValue })) };
    case "Core/SetConfig":
      if (fault.startsWith("spec-storage-java-sleepcycle") && p.node === "MinecraftModule.Limits.SleepMode") {
        if (games.get(manager)?.state !== 0 || String(!values["Limits.SleepMode"]) !== p.value ||
            ![...worldFiles.get(manager)!.keys()].some(name => name.startsWith("mm-c-held-"))) return fail("unsafe sleep setting");
        values["Limits.SleepMode"] = p.value === "true";
        return ok;
      }
      if (p.node === "MinecraftModule.Minecraft.ViewDistance" && p.value === "4" && values["Minecraft.ViewDistance"] === 5) {
        values["Minecraft.ViewDistance"] = 4;
        return ok;
      }
      if (p.node === "MinecraftModule.Minecraft.SpecificVersion") {
        if (p.value !== "26.4 (release)" || values["Game.EnforceWhitelist"] !== true) return fail("nonrelease version requested");
        values["Minecraft.SpecificVersion"] = p.value;
        return ok;
      }
      if (p.node !== "MinecraftModule.Game.Whitelist" || p.value !== "true") return fail("unexpected game setting");
      if (fault !== "spec-storage-java-noop") values["Game.Whitelist"] = true;
      return ok;
    case "Core/SetConfigs": {
      const expected = { "Game.EnforceWhitelist": true, "Limits.MaxPlayers": 1, "Minecraft.ViewDistance": 4,
        "Minecraft.SimulationDistance": 4, "Limits.SleepMode": false };
      if (values["Game.Whitelist"] !== true) return fail("whitelist was not verified");
      expect(p.data).toEqual(Object.fromEntries(Object.entries(expected).map(([k, v]) => ["MinecraftModule." + k, String(v)])));
      if (fault !== "spec-storage-java-limits") Object.assign(values, expected);
      return true;
    }
    case "Core/GetConfig": return lookup(p.node);
    case "Core/GetConfigs": return (p.nodes as string[]).map(lookup);
    case "Core/GetSettingValues":
      if (p.SettingNode !== "MinecraftModule.Minecraft.ServerType" || p.WithRefresh !== false) return fail("unexpected refresh");
      return { Vanilla: "Official", other: password };
    default: return undefined;
  }
}

type GameState = { state: number; accepted: boolean; existing: boolean; lines: string[]; objective?: string; score?: number };
const games = new WeakMap<Manager, GameState>();
const worldFiles = new WeakMap<Manager, Map<string, Buffer | undefined>>();
function worldFixture(manager: Manager, op: string, p: Record<string, unknown>) {
  const game: GameState = games.get(manager) ?? { state: 0, accepted: false, existing: false, lines: [] };
  games.set(manager, game);
  const level = fault === "spec-storage-java-corrupt" ? Buffer.from("invalid") : gzipSync(Buffer.concat([Buffer.from([10]), Buffer.alloc(50)]));
  const properties = ["white-list=true", "enforce-whitelist=true", "enable-status=true", "server-port=25571",
    "online-mode=" + (fault === "spec-storage-java-offline" ? "false" : "true"), "server-ip=" + password].join("\n");
  const files: Record<string, Buffer> = { "level.dat": level, "eula.txt": Buffer.from("eula=" + game.accepted),
    "server.properties": Buffer.from(properties), "whitelist.json": Buffer.from("[]"), "ops.json": Buffer.from("[]") };
  const file = (name: string) => ({ Filename: name, IsDirectory: false, SizeBytes: files[name].length });
  const saves = worldFiles.get(manager) ?? new Map<string, Buffer | undefined>([["world", level]]);
  if (!game.existing && !game.state) saves.set("world", level);
  worldFiles.set(manager, saves);
  const deploying = fault.startsWith("spec-storage-java-deploy");
  const runningDrill = fault.startsWith("spec-storage-java-deployrunning");
  const forced = fault.startsWith("spec-storage-java-forceexit");
  const manual = fault.startsWith("spec-storage-java-sleepcycle");
  const scheduled = fault.startsWith("spec-storage-java-scorepulse");
  const stageName = scheduled ? /^mm-p-stage-[a-f0-9]{16}$/ : manual ? /^mm-c-stage-[a-f0-9]{16}$/ : forced ? /^mm-x-stage-[a-f0-9]{16}$/ : runningDrill ? /^mm-r-stage-[a-f0-9]{16}$/ : deploying ? /^mm-d-stage-[a-f0-9]{16}$/ : /^mm-stage-[a-f0-9]{16}$/;
  const marker = "amp-deployment-check.txt";
  const markerValue = Buffer.from("AMP Manager staging verification\n");
  // Vary the gzip timestamp so each boot changes a valid save. Rolling
  // back a directory now requires the real upload and replacement path.
  const sameLevel = (bytes?: Buffer) => {
    if (!bytes) return false;
    const restored = Buffer.from(bytes);
    if (deploying) restored[4] = level[4];
    return restored.equals(level);
  };
  const packageName = runningDrill ? /^mm-running-[a-f0-9]{16}$/ : /^mm-deploy-[a-f0-9]{16}$/;
  const packageDir = (name: string) => deploying && packageName.test(name.split(".")[0]);
  const sibling = /^(?:world|mm-(?:deploy|running)-[a-f0-9]{16})\.(?:(?:previous|staged)-remote-\d+-|failed-|acceptance-(?:staged|previous)-)[a-f0-9-]{36}$/;
  const allowedMove = (name: string) => name === "world" || (deploying
    ? (runningDrill ? /^mm-r-(stage|held|played)-[a-f0-9]{16}$/ : /^mm-d-(stage|held|played)-[a-f0-9]{16}$/).test(name) || sibling.test(name) || packageName.test(name)
    : (scheduled ? /^mm-p-(stage|held|played)-[a-f0-9]{16}$/ : manual ? /^mm-c-(stage|held|played)-[a-f0-9]{16}$/ : forced ? /^mm-x-(stage|held|played)-[a-f0-9]{16}$/ : /^mm-(stage|held|played)-[a-f0-9]{16}$/).test(name));
  switch (op) {
    case "FileManagerPlugin/CreateDirectory": {
      const name = String(p.NewPath);
      if (!stageName.test(name) && !(deploying && (packageName.test(name) || sibling.test(name))) ||
          !game.existing || game.state || saves.has(name)) return fail("unsafe world staging");
      saves.set(name, undefined);
      return ok;
    }
    case "FileManagerPlugin/WriteFileChunk": {
      const name = String(p.Filename).split("/")[0];
      if (deploying && sibling.test(name)) {
        const bytes = Buffer.from(String(p.Data), "base64");
        if (!saves.has(name) || saves.get(name) || game.state || p.FinalChunk !== true || p.Offset !== 0 ||
            p.Filename !== name + "/" + (packageDir(name) ? marker : "level.dat") ||
            !(packageDir(name) ? bytes.equals(markerValue) : sameLevel(bytes))) {
          return fail("unexpected deployment write");
        }
        if (fault.endsWith("-upload") && packageDir(name)) return { Status: false, Reason: password };
        saves.set(name, bytes);
        return ok;
      }
      if (!stageName.test(name) || !saves.has(name) || saves.get(name) || game.state || p.FinalChunk !== true ||
        p.Offset !== 0 || p.Filename !== name + "/level.dat" || p.Data !== level.toString("base64")) return fail("invalid restore write");
      saves.set(name, fault === "spec-storage-java-damaged" ? Buffer.alloc(level.length) : Buffer.from(level));
      return ok;
    }
    case "FileManagerPlugin/RenameDirectory": {
      const old = String(p.oldDirectory), next = String(p.NewDirectoryName);
      if (game.state || !saves.has(old) || (!packageDir(old) && !saves.get(old)) || saves.has(next) ||
          ![old, next].every(allowedMove) || packageDir(old) !== packageDir(next)) return fail("unsafe world change");
      if (fault === "spec-storage-java-refused" && stageName.test(old)) return { Status: false, Reason: password };
      saves.set(next, saves.get(old));
      saves.delete(old);
      return ok;
    }
    case "FileManagerPlugin/GetDirectoryListing": {
      if (!game.existing && p.Dir === "" && fault === "spec-storage-java-existing") {
        return [...storageResponse(manager, op, p) as object[], { Filename: "world", IsDirectory: true }];
      }
      if (!game.existing && game.accepted && p.Dir === "") return [...storageResponse(manager, op, p) as object[], file("eula.txt")];
      if (!game.existing || p.Dir !== "" && !saves.has(String(p.Dir))) return storageResponse(manager, op, p);
      if (packageDir(String(p.Dir))) return saves.get(String(p.Dir)) ?
        [{ Filename: marker, IsDirectory: false, SizeBytes: markerValue.length }] : [];
      if (p.Dir !== "") return saves.get(String(p.Dir)) ? [file("level.dat")] : [];
      const listing = (storageResponse(manager, op, p) as { Filename: string }[]).filter(row => row.Filename !== "server.properties");
      return [...listing, ...[...saves.keys()].map(Filename => ({ Filename, IsDirectory: true })),
        ...["eula.txt", "server.properties", "whitelist.json", "ops.json"].map(file)];
    }
    case "FileManagerPlugin/ReadFileChunk": {
      if ((!game.existing && p.Filename !== "eula.txt") || String(p.Filename).startsWith("amp-manager-")) return storageResponse(manager, op, p);
      const [folder, child] = String(p.Filename).split("/");
      const data = child === "level.dat" || (packageDir(folder) && child === marker) ? saves.get(folder) : files[String(p.Filename)];
      if (!data || p.Offset !== 0 || p.ChunkSize !== data.length) return fail("unexpected world read");
      return { ...ok, Result: data.toString("base64") };
    }
    case "Core/GetStatus": {
      const previous = game.state;
      if (previous === 30) game.state = 20;
      return { State: previous };
    }
    case "Core/Suspend":
      if (game.state !== 0) return fail("suspend with active game");
      game.state = 200;
      return fault === "spec-storage-java-pause-error" ? { Status: false, Reason: password } : undefined;
    case "Core/Resume":
      if (game.state !== 200) return fail("not suspended");
      game.state = 0;
      return undefined;
    case "Core/Start":
      if (game.state !== 0 || gameConfigs.get(manager)?.["Game.EnforceWhitelist"] !== true ||
          !sameLevel(saves.get("world"))) return fail("unsafe game start");
      if (!game.accepted && fault !== "spec-storage-java-pending") return fail("start before agreement");
      if (runningDrill && fault.endsWith("-refuse-resume") && [...saves.keys()].some(n => n.startsWith("world.acceptance-previous-"))) {
        return { Status: false, Reason: password };
      }
      if (deploying && fault.endsWith("-start") && ![...saves.keys()].some(n => n.includes(".previous-"))) {
        return { Status: false, Reason: password };
      }
      game.state = fault === "spec-storage-java-crash" ? 100 : game.accepted ? 20 : 80;
      if (game.state === 20) {
        game.existing = true;
        if (deploying) saves.get("world")![4]++;
      }
      return ok;
    case "MinecraftModule/AcceptEULA":
      if (game.state !== 0 || game.accepted) return fail("unrequested agreement");
      if (fault === "spec-storage-java-noeula") return false;
      game.accepted = true;
      game.existing = false;
      return true;
    case "Core/Restart":
      if (game.state !== 20 || !game.score) return fail("unexpected restart");
      game.state = 30;
      return ok;
    case "Core/Sleep": {
      const held = [...saves.keys()].find(name => /^mm-c-held-[a-f0-9]{16}$/.test(name));
      if (!manual || gameConfigs.get(manager)?.["Limits.SleepMode"] !== true || !game.score || game.state !== 20 || !held || saves.get(held) === saves.get("world") ||
          !sameLevel(saves.get(held)) || !sameLevel(saves.get("world"))) return fail("unsafe manual sleep");
      if (fault.endsWith("-denied")) return { Status: false, Reason: password };
      saves.get("world")![4]++;
      game.state = 50;
      if (fault.endsWith("-lost")) return { Status: false, Reason: password };
      return ok;
    }
    case "Core/Kill": {
      const held = [...saves.keys()].find(name => /^mm-x-held-[a-f0-9]{16}$/.test(name));
      if (!forced || !game.score || game.state !== 20 || !held || saves.get(held) === saves.get("world") ||
          !sameLevel(saves.get(held)) || !sameLevel(saves.get("world"))) return fail("unsafe game exit");
      if (fault.endsWith("-denied")) return { Status: false, Reason: password };
      saves.get("world")![4]++;
      game.state = 0;
      if (fault.endsWith("-lost")) return { Status: false, Reason: password };
      return undefined;
    }
    case "Core/Stop":
      if (!game.state) return fail("duplicate stop");
      game.state = 0;
      return undefined;
    case "Core/GetUpdates":
      return { ConsoleEntries: game.lines.splice(0).map(Contents => ({ Contents })), private: password };
    case "Core/SendConsoleMessage": {
      if (scheduled || game.state !== 20) return fail("unexpected console request");
      const command = String(p.message);
      const parts = command.split(" ");
      if (/^scoreboard objectives add mm[a-f0-9]{10} dummy$/.test(command) && !game.objective) {
        game.objective = parts[3];
        game.lines.push("Created new objective [" + game.objective + "]");
      } else if (command === "scoreboard players set AmpProbe " + game.objective + " " + parts[5] && !game.score && /^\d{6,7}$/.test(parts[5])) {
        game.score = Number(parts[5]);
        game.lines.push("Set [" + game.objective + "] for AmpProbe to " + game.score);
      } else if (command === "scoreboard players get AmpProbe " + game.objective && game.score) {
        game.lines.push("AmpProbe has " + game.score + " [" + game.objective + "]");
      } else if (command === "save-all flush") game.lines.push("Saved the game");
      else return fail("unexpected game test command");
      return undefined;
    }
    default: return fail("unhandled game operation");
  }
}

function respond({ operation: op, id, params: p, authorization }: Call) {
  if ("SESSIONID" in p) return fail("unexpected legacy session");
  const manager = managers.find(m => m.InstanceID === id);
  const managed = count("ADSModule/ManageInstance") > 0;
  const current = fault.startsWith("spec-storage") || ["spec-reads", "spec-reads-link", "spec-first-start", "spec-redacted", "spec-partial-manager", "spec-other-id"].includes(fault);
  if (id && op === "Core/GetModuleInfo" && !authorization) {
    if (!manager?.Running || Object.keys(p).length || id === guid) return fail("unsafe public readiness check");
    if (fault === "spec-redacted") return { ModuleName: "", AMPVersion: "", InstanceId: null };
    if (fault === "spec-cold" && calls.filter(c => c.id === id).length === 1) return { Message: password };
    return { ModuleName: null, AMPVersion: null, InstanceId: fault === "spec-other-id" ? guid : null };
  }
  if (op === "Core/Login") {
    if (p.username !== user || p.rememberMe !== false || authorization) return fail("invalid login");
    if (id) {
      if (!managed || !manager?.Running || p.password !== "" || p.token !== managedAuthorization + id) return fail("wrong manager login");
      if (fault === "managed-denied") return { success: false, resultReason: String(p.token) };
      if (fault === "spec-first-start") return { Message: "waiting for manager" };
      return { success: true, sessionID: managerSession + id };
    }
    if (p.password !== password && !(p.password === "" && p.token === serviceToken)) return fail("unrecognized login");
    return { success: true, sessionID: session };
  }
  if (authorization !== "Bearer " + (id && managed ? managerSession + id : session) || id === guid) return fail("unexpected session or pre-existing target");
  if (id && !manager?.Running) return fail("instance route is not running");
  if (id && fault === "spec-storage-java-ads-invalidated" && count("ADSModule/SetInstanceConfig") &&
      ["Core/GetConfig", "Core/GetStatus", "Core/Logout"].includes(op)) return { Status: false, Reason: password };
  if (fault === "spec-storage-java-manifest" && manager && op === "FileManagerPlugin/CreateDirectory" &&
      String(p.NewPath).startsWith(manager.folder + "/release-")) return storageResponse(manager, op, p);
  if (fault.startsWith("spec-storage-java-scorepulse") && manager &&
      /^Core\/(?:GetScheduleData|GetTimeIntervalTrigger|AddIntervalTrigger|SetTriggerEnabled|DeleteTrigger|AddTask|DeleteTask|RunEventTriggerImmediately)$/.test(op)) {
    const game = games.get(manager);
    if (!game || !installed.has(manager) || game.state !== 20 && op !== "Core/GetScheduleData") return fail("unexpected game state");
    if (!scoreSchedules.has(manager)) scoreSchedules.set(manager, newScoreSchedule());
    const schedule = scoreSchedules.get(manager)!;
    const reply = schedule.request(op, p);
    if (op === "Core/RunEventTriggerImmediately") {
      const saves = worldFiles.get(manager);
      const held = saves && [...saves.keys()].find(name => /^mm-p-held-[a-f0-9]{16}$/.test(name));
      if (!saves || !held || !saves.get(held) || !saves.get("world") || saves.get(held) === saves.get("world") || !game.score ||
          !game.objective || schedule.job()?.ParameterMapping.Input !== "scoreboard players get AmpProbe " + game.objective) {
        return fail("unexpected scheduled game read");
      }
      game.lines.push("AmpProbe has " + game.score + " [" + game.objective + "]");
    }
    return reply;
  }
  if (fault.startsWith("spec-storage-java") && manager && installed.has(manager) &&
      /^(?:Core\/(?:GetStatus|Start|Restart|GetUpdates|Stop|Kill|Sleep|SendConsoleMessage|Suspend|Resume)|MinecraftModule\/AcceptEULA|FileManagerPlugin\/(?:GetDirectoryListing|ReadFileChunk|CreateDirectory|WriteFileChunk|RenameDirectory))$/.test(op)) {
    return worldFixture(manager, op, p);
  }
  if (fault.startsWith("spec-storage-java") && manager && /^(?:Core\/(?:GetSettingsSpec|GetConfig|GetConfigs|GetSettingValues|SetConfig|SetConfigs|UpdateApplication|RefreshSettingsSourceCache|RefreshSettingValueList)|MinecraftModule\/RefreshVersionLists(?:IfStale)?)$/.test(op)) {
    return gameFixture(manager, op, p);
  }
  if (fault.startsWith("spec-storage-java-store") && manager && op.startsWith("StorePlugin/")) {
    const first = { Id: "modrinth", Name: "Modrinth Mods", private: password };
    if (op.endsWith("/GetAvailableStores")) return [first, fault.endsWith("-many") ? first : { Id: "other", Name: "Another" }];
    if (p.StoreName !== first.Id) return fail("unrecognized store");
    if (fault.startsWith("spec-storage-java-store-filter-")) {
      const mode = fault.slice("spec-storage-java-store-filter-".length);
      if (op.endsWith("/GetStoreFilterKeys")) return [mode === "unsafe" ? "constructor" : "version"];
      if (op.endsWith("/GetStoreFilterValues")) return mode === "blank" ? ["", "   ", "../unsafe"] : [user];
      if (op.endsWith("/GetStoreFilterSelections")) {
        if (mode === "saved" || mode === "race" && count(op) > 1) storeState.set(manager, { version: password });
        return storeState.get(manager) ?? {};
      }
      if (op.endsWith("/SetStoreFilterSelections")) {
        const requested = p.Filters as Record<string, string>;
        if (mode === "other") storeState.set(manager, { version: password });
        else if (mode !== "noop" && !(mode === "restore" && !requested.version)) storeState.set(manager, requested);
        if (mode === "lost" && requested.version) return { Status: false, Reason: password };
        return undefined;
      }
      return fail("unexpected filter operation");
    }
    const empty = fault.endsWith("-empty");
    switch (op) {
      case "StorePlugin/GetStoreFilterKeys": return empty ? [] : ["version"];
      case "StorePlugin/GetStoreFilterSelections": return { version: password };
      case "StorePlugin/GetStoreFilterValues": return p.FilterKey === "version" ? [user] : fail("unrecognized key");
      case "StorePlugin/GetStoreCategories": return empty ? [] : [{ Id: "popular", Type: "project", private: password }];
      case "StorePlugin/GetStoreEntriesForCategory":
        if (p.CategoryId !== "popular" || p.CategoryType !== "project" || p.pageSize !== 3) return fail("unexpected category");
        return { Records: [{ Id: "fixture-project", private: password }], Total: 1 };
      case "StorePlugin/SearchStore":
        if (p.SearchQuery !== "Minecraft" || p.pageSize !== 3) return fail("unexpected search");
        return { Records: empty ? [] : [{ Id: "fixture-project", private: password }] };
      case "StorePlugin/GetStoreEntry":
        if (p.EntryId !== "fixture-project") return fail("unrecognized entry");
        return { Id: fault.endsWith("-wrong") ? "other" : p.EntryId, private: password };
      default: return fail("unexpected store operation");
    }
  }
  if (fault.startsWith("spec-storage") && manager && /^(FileManagerPlugin|LocalFileBackupPlugin)\//.test(op)) {
    return storageResponse(manager, op, p);
  }
  switch (op) {
    case "Core/Logout": return undefined;
    case "Core/GetModuleInfo": return { ModuleName: id && fault !== "wrong-module" ? "Minecraft" : "ADS",
      AMPVersion: current ? (id ? "2.8.0.10" : "2.8.0.8") :
        !id && ["ads-28", "ads-28-incomplete"].includes(fault) ? "2.8.0.8" : "2.6.0.0",
      ...(id && fault === "other-id" ? { InstanceId: guid } : id && current ? { InstanceId: id } : {}) };
    case "Core/GetAPISpec": {
      if (fault === "old-incomplete" && !id) {
        const partial = structuredClone(spec);
        delete partial.Core.AsyncTest;
        return partial;
      }
      if (fault === "spec-partial-manager" && id) {
        const partial = structuredClone(minecraftSpec);
        delete partial.MinecraftModule.GetFailureReason;
        return partial;
      }
      if (current && id) return minecraftSpec;
      if (fault === "managed-unsupported" && !id) {
        const partial = structuredClone(spec);
        delete partial.ADSModule.ManageInstance;
        return partial;
      }
      if ((fault === "ads-28" || current) && !id) return controllerSpec;
      if (fault === "limited" && id) {
        const partial = structuredClone(spec);
        delete partial.Core.AsyncTest;
        return partial;
      }
      if (fault !== "changed-create") return spec;
      const other = structuredClone(spec);
      other.ADSModule.CreateInstance.Parameters.pop();
      return other;
    }
    case "ADSModule/GetInstances": {
      const other = { ...existing, SFTPPort: fault === "sftp" ? 8280 : 2110,
        ApplicationEndpoints: fault === "endpoint-string" ? [{ Endpoint: "0.0.0.0:8281" }] :
          [{ Port: fault === "endpoint" ? 8280 : 25565 }] };
      if (fault === "port") other.Port = 8281;
      if (fault === "name") other.InstanceName = "mmlabtrial1a";
      for (const row of managers) {
        if (!restarting.has(row)) continue;
        if (restarting.get(row) === 1) {
          row.Running = true;
          restarting.delete(row);
        } else restarting.set(row, 1);
      }
      const rows = [other, ...managers.map(({ files, folder, ...row }) => row)];
      if (fault === "spec-storage-java-ads-conflict") Object.assign(rows[1], { IsSuspended: true });
      if (/^spec-storage-java-(deploy|sleepcycle|integrity)/.test(fault) && !fault.endsWith("-endpoint")) {
        Object.assign(rows[fault.endsWith("-B") ? 2 : 1], { ApplicationEndpoints: [{ Endpoint: "0.0.0.0:25571", DisplayName: "Minecraft" }] });
      }
      if (fault === "spec-storage-java-store-pair") {
        for (const row of rows.slice(1)) Object.assign(row, {
          ApplicationEndpoints: [{ Endpoint: "0.0.0.0:25571", DisplayName: "Minecraft" }],
        });
      }
      if (fault === "changed-before-start" && managers.length && count("ADSModule/GetInstance")) rows[1].Running = true;
      if (fault === "reassigned" && managers[0]?.Running) rows[1].InstanceID = guid;
      if (fault === "binding" && managers.length) rows[1].IP = "0.0.0.0";
      if (fault === "autostart" && managers.length) Object.assign(rows[1], { DaemonAutostart: true });
      if (fault === "autostart-type" && managers.length) Object.assign(rows[1], { StartOnBoot: "true" });
      if (fault === "wrong-parent" && managers.length) Object.assign(rows[1], { TargetID: guid });
      if (fault === "wrong-parent-alias" && managers.length) Object.assign(rows[1], { TargetId: guid });
      if (fault === "conflicting-child" && managers.length) Object.assign(rows[1], { InstanceId: guid });
      if (fault.startsWith("spec-")) {
        if (fault === "spec-default") rows[0].IP = "0.0.0.0";
        if (fault === "spec-duplicates" && managers.length) rows.push({ ...rows[1], InstanceID: randomUUID() });
        return [{ Id: 10, InstanceId: target, CanCreate: true, IsRemote: fault === "spec-remote",
          ...(/^spec-storage-java-(deploy|sleepcycle|integrity)/.test(fault) ? { AvailableIPs: [panel] } : {}),
          Datastores: [{ Id: 3 }], AvailableInstances: rows }];
      }
      if (fault.startsWith("private-")) {
        const ips = ["0.0.0.0", "::", "203.0.113.1", "127.0.0.1", "172.32.10.1"];
        if (fault !== "private-none" && !(fault === "private-changed" && count(op) > 1)) ips.push(panel);
        if (fault === "private-many") ips.push("172.16.0.42");
        return [{ InstanceId: target, Id: 123, AvailableIPs: ips, CanCreate: true, IsRemote: fault === "private-remote",
          Datastores: [{ Id: 3 }], AvailableInstances: rows }];
      }
      if (["ads-28", "disabled", "no-create", "lost-capacity", "conflicting", "malformed", "numeric"].includes(fault)) {
        return [{ Id: 1, InstanceId: fault === "numeric" ? undefined : target,
          InstanceID: fault === "conflicting" ? guid : undefined, AvailableInstances: rows,
          CanCreate: fault === "malformed" ? "yes" : fault !== "no-create" && !(fault === "lost-capacity" && managers.length),
          Disabled: fault === "disabled" }];
      }
      const targets = [{ InstanceID: target, AvailableInstances: rows }];
      if (fault === "ambiguous") targets.push({ InstanceID: guid, AvailableInstances: [] });
      return targets;
    }
    case "ADSModule/GetSupportedApplications": {
      if (fault.startsWith("spec-")) {
        const java = { ModuleName: "Minecraft", FriendlyName: "Minecraft Java", Settings: {}, Id: templateId };
        return [{ ...java, Settings: { example: "feature" } }, { ...java, DeprecatedReason: "deprecated" },
          { ...java, IsServiceSpec: true }, java, ...(fault === "spec-ambiguous" ? [java] : [])];
      }
      return [{ Module: fault === "module" ? "OtherModule" : "Minecraft" }];
    }
    case "ADSModule/GetDatastores": return [{ Id: 3, Active: fault !== "private-inactive" && !(fault === "private-lost" && managers.length),
      InstanceLimit: fault === "private-full" || (fault === "private-filled" && managers.length) ? 2 : 0,
      CurrentUsageMB: 84, SoftLimitMB: fault === "private-disk" ? 82 : 0 }];
    case "StorePlugin/GetAvailableStores": return manager ? [{ StoreName: "Java", private: password }] : [{ Name: password }];
    case "ADSModule/GetInstanceStatuses":
      if (fault === "status-refused") return { Status: false, Reason: password };
      if (fault === "late-second" && managers.length) return [{ ...existing, FriendlyName: "mmlabtrial1b" }];
      return fault === "status-label" ? [{ ...existing, FriendlyName: "mmlabtrial1a" }] : [existing];
    case "ADSModule/GetLocalInstances":
      if (fault === "local-refused" && count(op) > 1) return { Status: false, Reason: password };
      if (fault === "private-local-port") return [{ ...existing, SFTPPort: 8280 }];
      if (fault === "private-local-app") return [{ ...existing, ApplicationEndpoints: [{ Port: 8281 }] }];
      if (fault === "late-first" && count(op) > 1) return [{ ...existing, InstanceName: "MMLabTRIAL1A" }];
      return fault === "local-label" ? [{ ...existing, InstanceName: "MMLabTRIAL1A" }] : [existing];
    case "Core/GetTasks": {
      if (fault === "spec-storage-java-busy" && !manager && managers[0]?.Running && !count("ADSModule/RestartInstance")) {
        const steps = calls.slice(calls.map(c => c.operation).lastIndexOf("ADSModule/StartInstance"));
        if (steps.filter(c => !c.id && c.operation === op).length < 3) return [{ Id: guid }];
      }
      return fault === "pending" ? [{ Id: guid }] : [];
    }
    case "ADSModule/GetSupportedAppSummaries": return [{ ModuleName: "Minecraft" }];
    case "ADSModule/UpdateInstanceInfo": {
      const selected = managers.find(row => row.InstanceID === p.InstanceId);
      const slot = fault === "spec-storage-java-label-B" ? 1 : 0;
      const attempt = calls.filter(c => c.operation === op && c.params.InstanceId === p.InstanceId).length;
      if (manager || !selected || selected !== managers[slot] || selected.Running || selected.Suspended !== false ||
          p.SaveOnly !== true || Object.keys(p).sort().join() !== "FriendlyName,InstanceId,SaveOnly" ||
          typeof p.FriendlyName !== "string" || attempt > 2 ||
          !(attempt === 1 ? /^MMLabCheck[AB]-[a-f0-9]{12}$/ : /^MMLabTRIAL1[AB]-[a-f0-9]{12}$/).test(p.FriendlyName)) {
        return fail("unexpected display label change");
      }
      selected.FriendlyName = p.FriendlyName;
      return { Status: true };
    }
    case "ADSModule/SetInstanceConfig":
    case "ADSModule/SetInstanceSuspended": {
      const selected = managers.find(row => row.InstanceName === p.InstanceName && row.Running);
      const config = selected && gameConfigs.get(selected);
      const targetSlot = fault === "spec-storage-java-ads-pair-B" ? 1 : 0;
      const attempt = calls.filter(c => c.operation === op && c.params.InstanceName === p.InstanceName).length;
      if (!selected || selected !== managers[targetSlot] || !config || manager || games.get(selected)?.state !== 0) {
        return fail("unsafe controller change");
      }
      if (op.endsWith("Config")) {
        if (p.SettingNode !== "MinecraftModule.Minecraft.ViewDistance" || p.Value !== (attempt === 1 ? "5" : "4")) {
          return fail("invalid setting or value");
        }
        if (!fault.endsWith("-noop")) config["Minecraft.ViewDistance"] = Number(p.Value);
      } else {
        if (p.Suspended !== (attempt === 1)) return fail("invalid suspension request");
        if (!fault.endsWith("-noop")) selected.Suspended = Boolean(p.Suspended);
      }
      if ((fault.endsWith("-lost") && attempt === 1) || (fault.endsWith("-silence") && attempt === 2)) {
        return { Status: false, Reason: password };
      }
      return ok;
    }
    case "ADSModule/GetInstanceLiveSettings":
      if (manager || !managers.find(row => row.Running && row.InstanceID === p.instanceId)) return fail("unknown settings target");
      return { private: password };
    case "ADSModule/GetApplicationEndpoints":
    case "ADSModule/GetInstanceNetworkInfo": {
      const target = managers.find(row => row.Running && (op.endsWith("/GetApplicationEndpoints")
        ? row.InstanceID === p.instanceId : row.InstanceName === p.InstanceName));
      if (id || !target || target.files.size !== 2) return fail("invalid extended read target");
      return [{ private: existing.InstanceName }];
    }
    case "ADSModule/GetInstance": {
      const selected = managers.find(m => m.InstanceID === p.InstanceId);
      if (!selected) return fail("unexpected detail target");
      return ["wrong-detail", "spec-storage-wrong-detail"].includes(fault) ? existing : { InstanceID: selected.InstanceID, InstanceName: selected.InstanceName };
    }
    case "Core/GetNewGuid": return guid;
    case "Core/GetUpdateInfo": return { example: session };
    case "Core/AsyncTest": return fault === "rejected-read" ? { Status: false, Reason: password } : "OK";
    case "FileManagerPlugin/Dummy": return undefined;
    case "ADSModule/GetDeploymentTemplates": return [{ Name: password }];
    case "ADSModule/GetProvisionFitness": {
      if (fault === "ads-28") return null;
      if (fault === "bad-fitness") return "not an object";
      return { CanProvision: fault !== "full" };
    }
    case "ADSModule/CreateInstanceFromSpec": {
      const active = [".resume-2.jsonl", ".resume.jsonl", ".jsonl"].map(suffix => journal.replace(".jsonl", suffix))
        .find(file => fs.existsSync(file)) ?? journal;
      if (!fs.existsSync(active) || !fs.readFileSync(active, "utf8").includes(String(p.FriendlyName))) return fail("missing template journal");
      if (fault === "spec-license") return { Status: false, Reason: "Licence or instance limit " + password };
      const row = { ...existing, FriendlyName: String(p.FriendlyName), InstanceName: fault === "spec-name" ? existing.InstanceName : "Minecraft0" + managers.length,
        InstanceID: fault === "spec-id" ? guid : randomUUID(), TargetID: target, Running: fault === "spec-first-start", StartOnBoot: false,
        IP: fault === "spec-public" ? "203.0.113.1" : ["spec-default", "spec-wildcard"].includes(fault) ? "0.0.0.0" : panel,
        Port: fault === "spec-port" ? existing.Port : 8310 + managers.length, folder: "", files: new Map<string, string>() };
      managers.push(row);
      return ok;
    }
    case "ADSModule/CreateInstance": {
      if (!fs.existsSync(journal) || !fs.readFileSync(journal, "utf8").includes(String(p.NewInstanceId))) {
        return fail("missing journal before create");
      }
      if (!/^amp[a-f\d]{12}$/.test(String(p.AdminUsername)) || !/^[\w-]{32}!aA1$/.test(String(p.AdminPassword))) {
        return fail("expected separate generated credentials");
      }
      if (fault === "refusal") return { Status: false, Reason: "Invalid IP binding for " + password };
      if (fault === "accepted-without-manager") return ok;
      const row = { ...existing, InstanceID: String(p.NewInstanceId), InstanceName: String(p.InstanceName), IP: String(p.IPBinding),
        Port: Number(p.PortNumber), Running: false, StartOnBoot: false, folder: "", files: new Map<string, string>() };
      managers.push(row);
      if (fault === "ambiguous-create") return { Message: session };
      return ok;
    }
    case "ADSModule/ManageInstance": {
      if (id || !managers.some(row => row.Running && row.InstanceID === p.InstanceId)) return fail("unverified manager authorization");
      if (fault === "managed-refused") return { Status: false, Reason: password };
      return { Status: true, Result: fault === "managed-blank" ? "" : managedAuthorization + p.InstanceId };
    }
    case "ADSModule/RestartInstance": {
      const row = managers.find(m => m.InstanceName === p.InstanceName);
      if (!row?.Running || games.get(row)?.state !== 0 || !row.folder ||
          calls.filter(c => c.id === row.InstanceID).at(-1)?.operation !== "Core/Logout") return fail("unsafe restart");
      if (fault.endsWith("-refusal")) return { Status: false, Reason: password };
      if (!fault.endsWith("-nochange")) {
        row.Running = false;
        restarting.set(row, 0);
      }
      return ok;
    }
    case "ADSModule/StartInstance":
    case "ADSModule/StopInstance": {
      const row = managers.find(m => m.InstanceName === p.InstanceName);
      if (!row) return fail("targeting other manager");
      row.Running = op === "ADSModule/StartInstance";
      return ok;
    }
    case "Core/GetStatus": return { State: fault === "game-started" || fault === "spec-storage-active" ? 20 : 0 };
  }
  if (!manager && fault.startsWith("spec-storage-access-")) {
    const slot = fault.endsWith("-A") ? 0 : 1;
    const node = "Instances." + managers[slot].InstanceID + ".Manage";
    if (op === "Core/GetPermissionsSpec") return [{ Node: "Instances", Children: managers.map(m =>
      ({ Node: "Instances." + m.InstanceID + ".Manage" })) }];
    if (op === "Core/CurrentSessionHasPermission" && p.PermissionNode === node && !managers.some(m => m.Running)) return true;
  }
  if (!manager) return fail("unexpected controller call " + op);
  if (fault === "spec-storage-schedule-event" && ["Core/GetScheduleData", "Core/AddEventTrigger", "Core/DeleteTrigger"].includes(op)) {
    if (!eventSchedules.has(manager)) eventSchedules.set(manager, newEventSchedule("removed"));
    return eventSchedules.get(manager)!.request(op, p);
  }
  if (["spec-storage-schedule-write", "spec-storage-schedule-run", "spec-storage-schedule-stamp"].includes(fault) &&
      /^Core\/(?:GetScheduleData|GetTimeIntervalTrigger|AddIntervalTrigger|EditIntervalTrigger|SetTriggerEnabled|DeleteTrigger|AddTask|EditTask|ChangeTaskOrder|DeleteTask|RunEventTriggerImmediately)$/.test(op)) {
    if (!schedules.has(manager)) schedules.set(manager, newScheduler(fault.endsWith("-run") ? "run-idle" : fault.endsWith("-stamp") ? "stamp-missing" : "sparse"));
    return schedules.get(manager)!.request(op, p);
  }
  const files = manager.files;
  const filename = String(p.Filename);
  switch (op) {
    case "Core/GetUserInfo":
      if (fault !== "spec-storage-empty-player" ||
          !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(String(p.UID))) {
        throw new Error("Unexpected player query");
      }
      return null;
    case "AnalyticsPlugin/GetUserDetails":
      if (fault !== "spec-storage-empty-history" || !/^MMLab-[0-9a-f]{16}-[12]$/.test(String(p.Username))) {
        throw new Error("Unexpected analytics query");
      }
      return null;
    case "Core/GetAuditLogEntries":
      if (fault !== "spec-storage-audit" || p.Count !== 1 ||
          !["2000-01-01T00:00:00Z", "1999-12-31T23:59:59Z"].includes(String(p.Before))) throw new Error("Unexpected audit query");
      return [];
    case "Core/GetDiagnosticsInfo": return { host: password, java: user };
    case "Core/GetStructuredDiagnostics": return { settings: { private: password } };
    case "Core/GetPortSummaries": return [{ Port: 25571, IP: password, Name: user,
      ...(manager && /^spec-storage-java-(sleepcycle|integrity)/.test(fault) ?
        { Listening: fault.endsWith("-used") || games.get(manager)?.state === 20 } : {}) }];
    case "Core/GetProvisionSpec": return [];
    case "Core/GetUserList": {
      const joined = fault === "spec-storage-sync-joined" && manager && [...manager.files.keys()].some(k => k.endsWith("/new.txt"));
      return joined || ["spec-storage-java-player", "spec-storage-sync-player", "spec-storage-schedule-player"].includes(fault) ? { player: session } : {};
    }
    case "Core/GetUpdates":
    case "AnalyticsPlugin/GetAnalyticsSummary":
    case "Core/GetUserActionsSpec": return { private: session };
    case "Core/GetScheduleData":
      if (fault.startsWith("spec-storage-java-cache")) {
        const changed = fault.endsWith("-schedule") && count("Core/RefreshSettingsSourceCache");
        return { PopulatedTriggers: [{ Id: guid, Description: password, TriggerType: "TimeIntervalTrigger", Type: "Schedule",
          Tasks: changed ? [] : [{ TaskMethodName: user }] }], AvailableTriggers: [] };
      }
      if (manager && fault.startsWith("spec-storage-schedule")) {
        const trigger = { Id: guid, Description: password, Enabled: false, Tasks: [{ TaskMethodName: user }] };
        if (fault === "spec-storage-schedule-missing") return { unrelated: [trigger] };
        if (["unreported", "interval", "other", "duplicate"].some(tag => fault.endsWith("-" + tag))) {
          const item = { Id: guid, Description: password, TriggerType: fault.endsWith("-unreported") ? "Event" : "TimeIntervalTrigger",
            Type: "Schedule", Tasks: [{ TaskMethodName: user }] };
          return { PopulatedTriggers: fault.endsWith("-duplicate") ? [item, item] : [item], AvailableTriggers: [] };
        }
        if (fault === "spec-storage-schedule-unknown") return { PopulatedTriggers: [{ Trigger: { Enabled: null, Id: password }, [session]: user }] };
        return { PopulatedTriggers: [trigger], AvailableTriggers: [{ Name: password }], AvailableTasks: [{ Name: user }] };
      }
      return { private: session };
    case "Core/GetTimeIntervalTrigger":
      if (p.Id !== guid || !fault.startsWith("spec-storage-schedule-")) return fail("unexpected trigger id");
      return { Id: fault.endsWith("-other") ? manager.InstanceID : guid, Description: password, private: session };
    case "Core/GetSettingsSpec": return { section: [{ private: session },
      { Node: "MinecraftModule.Java.MaxHeapSizeMB", CurrentValue: password },
      { SettingNode: "MinecraftModule.Server.ServerIP", Value: session },
      { Node: "MinecraftModule.Java.LoginToken", CurrentValue: password }] };
    case "Core/CurrentSessionHasPermission":
      if (p.PermissionNode !== "LocalFileBackupPlugin.Backups.Create" || !fault.startsWith("spec-storage-java-copy")) return fail("unexpected permission");
      return true;
    case "Core/GetPermissionsSpec":
      if (fault.startsWith("spec-storage-java-copy")) return [{ Node: "LocalFileBackupPlugin.Backups.Create" }];
      return [{ private: password }];
    case "LocalFileBackupPlugin/GetBackups": return [{ private: password }];
    case "LocalFileBackupPlugin/BackupWillStopServer": return false;
    case "MinecraftModule/GetFailureReason": return "";
    case "FileManagerPlugin/CalculateFileMD5Sum": {
      if (p.FilePath !== manager.folder + "/fixture.txt" || !files.has(String(p.FilePath))) return fail("wrong checksum path");
      const digest = createHash("md5").update(Buffer.from(files.get(String(p.FilePath))!, "base64")).digest();
      return { ...ok, Result: fault === "wrong-checksum" ? "invalid" : managers[0] === manager
        ? digest.toString("base64") : digest.toString("hex").toUpperCase() };
    }
    case "FileManagerPlugin/GetDirectoryListing":
      if (p.Dir === "") return fault === "collision" || manager.folder ? [{ Filename: "amp-manager-" + id, IsDirectory: true }] : [];
      if (p.Dir !== manager.folder) return fail("unowned folder");
      return [...files].map(([name, data]) => ({ Filename: name.split("/").at(-1), SizeBytes: Buffer.from(data, "base64").length, IsDirectory: false,
        ...(fault === "spec-reads-link" ? { linkTarget: "elsewhere" } : {}) }));
    case "FileManagerPlugin/CreateDirectory":
      if (manager.folder || p.NewPath !== "amp-manager-" + id) return fail("unexpected directory");
      manager.folder = String(p.NewPath);
      return ok;
    case "FileManagerPlugin/WriteFileChunk":
      if (files.has(filename) || filename !== manager.folder + "/fixture.txt" || p.Offset !== 0 || p.FinalChunk !== true) return fail("overwrite");
      files.set(filename, String(p.Data));
      return ok;
    case "FileManagerPlugin/ReadFileChunk":
      if (!files.has(filename)) return fail("unknown file");
      if (fault === "corrupt" && files.has(manager.folder + "/trial.txt")) return { ...ok, Result: "YmFk" };
      return { ...ok, Result: files.get(filename) };
    case "FileManagerPlugin/RenameFile": {
      const destination = manager.folder + "/" + p.NewFilename;
      if (files.has(destination) || !files.has(filename)) return fail("unsafe rename");
      files.set(destination, files.get(filename)!);
      files.delete(filename);
      return ok;
    }
    default: return fail("unexpected operation " + op);
  }
}

beforeEach(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "amp-lab-cli-"));
  journal = path.join(root, "lab", "pair-TRIAL1.jsonl");
  calls = [];
  managers = [];
  unexpected = [];
  fault = "";
  server = http.createServer(async (req, res) => {
    try {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const params = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      const operation = req.url!.split("/API/").at(-1)!;
      const id = req.url!.match(/\/Servers\/([^/]+)\//)?.[1];
      const call = { operation, id, params, authorization: req.headers.authorization };
      calls.push(call);
      const refusal = refusals.find(item => fault === "diagnostic-" + item.code);
      if (refusal && operation === "ADSModule/CreateInstance") {
        const detail = refusal.message + " " + password;
        res.writeHead(refusal.status, { "Content-Type": "application/json" });
        res.end(JSON.stringify(refusal.code === "exception" ? { Title: "Argument", Message: detail + " " + params.AdminPassword }
          : refusal.status === 200 ? { Status: false, Reason: detail }
          : refusal.code === "nested" ? { Exception: { ParamName: "AdminUsername", Message: detail } }
          : { Message: detail }));
        return;
      }
      const value = respond(call);
      res.writeHead(value === undefined ? 204 : 200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(value));
    } catch { res.writeHead(500); res.end(); }
  });
  // Synchronous report checks can block the loop longer than the default idle timeout.
  // Each test closes all of its own sockets in afterEach.
  server.keepAliveTimeout = 0;
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  origin = "http://127.0.0.1:" + (server.address() as { port: number }).port;
});
afterEach(async () => {
  const closed = once(server, "close");
  server.close();
  server.closeAllConnections();
  await closed;
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  expect(unexpected).toEqual([]);
});

async function cli(args: string[], input?: string[], url = origin) {
  const service = args.includes("--service-login");
  const env = { ...process.env, AMP_API_URL: url, AMP_USERNAME: args.includes("--prompt-service-login") ? "" : user,
    AMP_PASSWORD: input || service ? "" : password,
    AMP_SERVICE_LOGIN_TOKEN: service ? serviceToken : "",
    AMP_STATE_DIR: root, NODE_TLS_REJECT_UNAUTHORIZED: "1" };
  const { out, err, code, signal } = await runCli(["scripts/amp-lab.mjs", ...args], env, input);
  const history = fs.existsSync(journal) ? fs.readFileSync(journal, "utf8") : "";
  for (const value of [password, user, session, serviceToken, managerSession, managedAuthorization, existing.InstanceName, guid, origin]) expect(out + err + history).not.toContain(value);
  expect(out + err).not.toContain(target);
  expect(signal, `child terminated by ${signal}: ${err}`).toBeNull();
  expect(out.trim().length, `empty child stdout (code=${code}): ${err}`).toBeGreaterThan(0);
  const report = JSON.parse(out);
  expect(code).toBe(report.success ? 0 : 1);
  return report;
}

it.each(["\n  ", "\r\n", "\r"])("rejects a pasted line break before prompting, reserving a batch or sending requests (%j)", async separator => {
  const args = [...batch, "--private-panel", "--prompt-service-login", "--require-full-catalog", "--execute", "--save-report"];
  const report = await cli(args, [], origin.replace("://", "://" + separator));
  expect(report).toMatchObject({ success: false, failure: "controller-url-must-be-one-line", executed: 0, checks: [] });
  expect(calls).toEqual([]);
  expect(fs.readdirSync(root)).toEqual([]);
});

it("previews an authenticated pair without local artifacts, mutations or instance reads", async () => {
  const preview = await cli(batch);
  expect(preview).toMatchObject({ mode: "preview", success: true, visibleInstances: 1,
    preflight: { capacity: "accepted", minecraft: true, templates: 1 },
    coverage: { bundledMatched: 179, visibleDistinct: 179, matchedEverywhere: 179 },
    execution: { bundledSucceeded: 11, defaultReadsSucceeded: 6, defaultReadsTotal: 12 } });
  expect(calls.map(c => c.operation)).toEqual(["Core/Login", "Core/GetModuleInfo", "Core/GetAPISpec", "ADSModule/GetInstances",
    "ADSModule/GetSupportedApplications", "ADSModule/GetInstanceStatuses", "ADSModule/GetLocalInstances",
    "ADSModule/GetSupportedAppSummaries", "ADSModule/GetDeploymentTemplates", "ADSModule/GetProvisionFitness", "Core/Logout"]);
  expect(fs.readdirSync(root)).toEqual([]);
});

it.each([
  { mode: "service", auth: ["--service-login"], input: undefined, token: serviceToken },
  { mode: "service prompt", auth: ["--prompt-service-login"], input: [user + ":" + serviceToken], token: serviceToken },
  { mode: "interactive", auth: ["--prompt", "--two-factor"], input: [password, "012345"], token: "012345" },
])("creates two isolated managers with $mode login, verifies restoration, stops them and refuses replay", async ({ auth, input, token }) => {
  const args = [...batch, "--first-port", "8320", "--execute", ...auth, "--require-full-catalog", "--save-report"];
  const report = await cli(args, input);
  expect(report, JSON.stringify(report.failure)).toMatchObject({ success: true, mode: "execute",
    execution: { bundledSucceeded: 25, defaultReadsSucceeded: 12, defaultReadsTotal: 12, skipped: 0, failed: 0 },
    pair: [{ name: "MMLabTRIAL1A", port: 8320, created: true, restored: true, stopped: true },
      { name: "MMLabTRIAL1B", port: 8321, created: true, restored: true, stopped: true }] });
  expect(calls[0].params.token).toBe(token);
  expect(count("Core/Login")).toBe(1);
  expect(calls.at(-1)?.operation).toBe("Core/Logout");
  expect(count("ADSModule/CreateInstance")).toBe(2);
  expect(count("ADSModule/StartInstance")).toBe(2);
  expect(count("ADSModule/StopInstance")).toBe(2);
  expect(new Set(managers.map(m => m.InstanceID)).size).toBe(2);
  for (const [index, m] of managers.entries()) {
    const sent = calls.filter(c => c.operation === "ADSModule/CreateInstance")[index].params;
    expect(sent).toEqual({ TargetADSInstance: target, NewInstanceId: m.InstanceID, InstanceName: m.InstanceName,
      FriendlyName: m.InstanceName, IPBinding: "127.0.0.1", PortNumber: 8320 + index, Module: "Minecraft", StartOnBoot: false,
      PostCreate: 0, AutoConfigure: false, AdminUsername: expect.stringMatching(/^amp[a-f\d]{12}$/),
      AdminPassword: expect.stringMatching(/^[\w-]{32}!aA1$/), ProvisionSettings: {} });
    for (const value of [sent.AdminUsername, sent.AdminPassword]) {
      expect(fs.readFileSync(journal, "utf8") + JSON.stringify(report)).not.toContain(String(value));
    }
    expect(m.Running).toBe(false);
    expect(m.files.size).toBe(2);
    expect(Buffer.from(m.files.get(m.folder + "/fixture.txt")!, "base64").toString()).toBe("amp-manager baseline " + m.InstanceID);
    expect(JSON.stringify(report)).not.toContain(m.InstanceID);
  }
  const lines = fs.readFileSync(journal, "utf8").trim().split("\n").map(line => JSON.parse(line));
  expect(lines.at(-1)).toMatchObject({ event: "result", report });
  expect(JSON.parse(fs.readFileSync(path.join(root, "lab-reports", "TRIAL1.execute.json"), "utf8"))).toEqual(report);
  const before = calls.length;
  expect((await cli([...batch, "--execute"])).failure).toBe("existing-lab-journal");
  expect(calls).toHaveLength(before);
});

it.each([
  ["ambiguous", "choose-one-visible-ads-target"], ["name", "lab-name-or-id-in-use"], ["port", "panel-port-in-use"],
  ["sftp", "panel-port-in-use"], ["endpoint", "panel-port-in-use"], ["endpoint-string", "panel-port-in-use"],
  ["module", "minecraft-module-not-confirmed"], ["full", "provisioning-declined"], ["changed-create", "required-lab-operation-unavailable"],
])("refuses %s before creation", async (reason, failure) => {
  fault = reason;
  const report = await cli([...batch, "--execute"]);
  expect(report).toMatchObject({ success: false, failure });
  expect(managers).toHaveLength(0);
  expect(fs.existsSync(journal)).toBe(false);
  expect(calls.at(-1)?.operation).toBe("Core/Logout");
});

it("uses the AMP 2.8 target InstanceId alongside numeric Id and child InstanceID", async () => {
  fault = "ads-28";
  const result = await cli([...batch, "--execute", "--require-full-catalog"]);
  expect(result).toMatchObject({ success: true, targets: 1, visibleInstances: 1,
    catalogs: { controller: { visible: 206, matched: 206, matchedParameters: 347 } },
    execution: { defaultReadsSucceeded: 12 }, executed: 26,
    preflight: { capacity: "accepted", fitness: "no-sample", stores: 1 } });
  expect(calls.filter(c => c.operation === "ADSModule/CreateInstance").map(c => c.params.TargetADSInstance)).toEqual([target, target]);
});

it.each([["ads-28-incomplete", "incomplete-controller-catalog"], ["old-incomplete", "incomplete-bundled-catalog"]])(
  "blocks provisioning before any write when the required controller catalog is incomplete (%s)", async (reason, failure) => {
  fault = reason;
  const result = await cli([...batch, "--execute", "--require-full-catalog"]);
  expect(result).toMatchObject({ success: false, failure });
  expect(count("ADSModule/CreateInstance")).toBe(0);
  expect(fs.existsSync(journal)).toBe(false);
  expect(calls.at(-1)?.operation).toBe("Core/Logout");
});

it.each(["status-label", "local-label", "late-first", "status-refused", "local-refused", "private-local-port", "private-local-app"])(
  "checks secondary AMP inventories for a fresh batch before dispatch (%s)", async reason => {
    fault = reason;
    const result = await cli([...batch, "--execute"]);
    expect(result.success).toBe(false);
    if (reason.endsWith("refused")) expect(result.execution.failed).toBe(1);
    else expect(result.failure).toBe(reason.startsWith("private-") ? "panel-port-in-use" : "lab-name-or-id-in-use");
    expect(count("ADSModule/CreateInstance")).toBe(0);
    expect(fs.existsSync(journal)).toBe(false);
    expect(calls.at(-1)?.operation).toBe("Core/Logout");
  });

it("leaves the first manager restored and stopped if the second name appears in a delayed status result", async () => {
  fault = "late-second";
  const result = await cli([...batch, "--execute"]);
  expect(result).toMatchObject({ success: false, failure: "lab-name-or-id-in-use",
    pair: [{ created: true, restored: true, stopped: true }, { created: false, restored: false, stopped: false }] });
  expect(count("ADSModule/CreateInstance")).toBe(1);
  expect(calls.at(-1)?.operation).toBe("Core/Logout");
});

it("checks the manager is still stopped immediately before a name-based start", async () => {
  fault = "changed-before-start";
  const result = await cli([...batch, "--execute"]);
  expect(result).toMatchObject({ success: false, failure: "lab-manager-state-changed" });
  expect(count("ADSModule/CreateInstance")).toBe(1);
  expect(count("ADSModule/StartInstance")).toBe(0);
  expect(count("ADSModule/StopInstance")).toBe(0);
  expect(calls.some(c => c.id)).toBe(false);
});

it.each(["disabled", "no-create", "conflicting", "numeric", "malformed"])("refuses a %s target before provisioning", async reason => {
  fault = reason;
  const result = await cli([...batch, "--execute"]);
  expect(result.failure).toBe(["disabled", "no-create"].includes(reason) ? "provisioning-declined" : "unrecognized-ads-inventory");
  expect(count("ADSModule/CreateInstance")).toBe(0);
  expect(fs.existsSync(journal)).toBe(false);
  expect(calls.at(-1)?.operation).toBe("Core/Logout");
});

it("rechecks whether AMP allows creation before requesting the second manager", async () => {
  fault = "lost-capacity";
  const result = await cli([...batch, "--execute"]);
  expect(result.failure).toBe("provisioning-declined");
  expect(result.pair[0]).toMatchObject({ created: true, restored: true, stopped: true });
  expect(count("ADSModule/CreateInstance")).toBe(1);
});

it("does not count an accepted create if its identity is never confirmed", async () => {
  fault = "accepted-without-manager";
  // Let the child process use its real inventory polling deadline.
  const args = ["scripts/amp-lab.mjs", ...batch, "--execute", "--save-report"];
  const { out, code } = await runCli(args, { ...process.env, AMP_API_URL: origin, AMP_USERNAME: user,
    AMP_PASSWORD: password, AMP_STATE_DIR: root, AMP_SERVICE_LOGIN_TOKEN: "", NODE_TLS_REJECT_UNAUTHORIZED: "1" }, undefined, 120000);
  expect(code).toBe(1);
  const report = JSON.parse(out);
  expect(report).toMatchObject({ success: false, failure: "lab-creation-not-confirmed", execution: { failed: 1 },
    authentication: { signedIn: true, logout: "confirmed" } });
  expect(report.checks).toContainEqual({ scope: "controller", operation: "ADSModule/CreateInstance", ok: false,
    acknowledged: true, confirmed: false, failure: "lab-creation-not-confirmed" });
  expect(report.executed).toBe(new Set(calls.filter(c => c.operation !== "ADSModule/CreateInstance").map(c => c.operation)).size);
  expect(count("ADSModule/CreateInstance")).toBe(1);
  expect(count("ADSModule/StartInstance")).toBe(0);
  expect(count("ADSModule/GetInstances")).toBe(33);
  expect(fs.readFileSync(journal, "utf8")).toContain("create-acknowledged");
}, 180000);

it("does not treat malformed fitness data as a null sample", async () => {
  fault = "bad-fitness";
  expect((await cli([...batch, "--execute"])).success).toBe(false);
  expect(count("ADSModule/CreateInstance")).toBe(0);
  expect(fs.existsSync(journal)).toBe(false);
});

it("selects only a unique private IPv4 on an explicitly local target when requested", async () => {
  fault = "private-lab";
  const report = await cli([...batch, "--execute", "--private-panel"]);
  expect(report).toMatchObject({ success: true, preflight: { panel: "private-ipv4", privateAddresses: 1, datastore: "active" } });
  for (const create of calls.filter(c => c.operation === "ADSModule/CreateInstance")) {
    expect(create.params).toMatchObject({ IPBinding: panel, TargetDatastore: 3, StartOnBoot: false });
  }
  expect(JSON.stringify(report)).not.toContain(panel);
  expect(count("ADSModule/StopInstance")).toBe(2);
});

it.each(["private-lab", "spec-private"])("reconciles a previous refusal before %s and keeps both manager sessions independent", async mode => {
  const previous = path.join(root, "lab", "pair-FIRST1.jsonl");
  const record = JSON.stringify({ event: "create-requested", target, id: randomUUID(), name: "MMLabFIRST1A", slot: "A" });
  fs.mkdirSync(path.dirname(previous), { recursive: true });
  fs.writeFileSync(previous, record);
  fault = mode;
  const report = await cli([...batch, "--check-prior", "First1", "--managed-login", "--prompt-service-login", "--require-full-catalog",
    mode === "private-lab" ? "--private-panel" : "--java-template", "--execute", "--save-report"], [user + ":" + serviceToken]);
  expect(report).toMatchObject({ success: true, pendingTasks: 0,
    reconciliation: [{ slot: "A", outcome: "no-match-observed" }],
    authentication: { scope: "controller", signedIn: true, logout: "confirmed" },
    managerAuthentication: ["lab-A", "lab-B"].map(scope => ({ scope, signedIn: true, logout: "confirmed" })) });
  expect(fs.readFileSync(previous, "utf8")).toBe(record);
  expect(calls.findIndex(c => c.operation === "Core/GetTasks")).toBeLessThan(calls.findIndex(c => c.operation.startsWith("ADSModule/CreateInstance")));
  expect(count("ADSModule/ManageInstance")).toBe(2);
  expect(count("Core/Login")).toBe(3);
  expect(count("Core/Logout")).toBe(3);
  expect(count("ADSModule/StopInstance")).toBe(2);
  for (const { InstanceID, Running } of managers) {
    const scoped = calls.filter(c => c.id === InstanceID);
    expect(scoped[0]).toMatchObject({ operation: "Core/GetModuleInfo", params: {}, authorization: undefined });
    expect(scoped[1].operation).toBe("Core/Login");
    expect(scoped.at(-1)?.operation).toBe("Core/Logout");
    expect(scoped.slice(2).every(c => c.authorization === "Bearer " + managerSession + InstanceID)).toBe(true);
    expect(Running).toBe(false);
  }
  expect(calls.at(-1)).toMatchObject({ operation: "Core/Logout", authorization: "Bearer " + session });
});

it("checks extra manager reads and the restored file on both assigned managers only", async () => {
  fault = "spec-reads";
  const report = await cli([...batch, "--java-template", "--manager-reads", "--managed-login", "--execute"]);
  expect(report).toMatchObject({ success: true, execution: { failed: 0, skipped: 0 } });
  expect(report.pair.every((row: Record<string, boolean>) => row.checksum && row.stopped && row.restored)).toBe(true);
  for (const op of ["GetApplicationEndpoints", "GetInstanceNetworkInfo"]) expect(count("ADSModule/" + op)).toBe(2);
  for (const manager of managers) {
    const reads = calls.filter(c => c.id === manager.InstanceID).map(c => c.operation);
    expect(reads).toEqual(expect.arrayContaining(["Core/GetTasks", "Core/GetScheduleData", "Core/GetUserActionsSpec",
      "Core/GetPermissionsSpec", "Core/GetSettingsSpec", "LocalFileBackupPlugin/GetBackups", "LocalFileBackupPlugin/BackupWillStopServer",
      "MinecraftModule/GetFailureReason", "FileManagerPlugin/CalculateFileMD5Sum"]));
  }
});

const templateRun = [...batch, "--java-template", "--manager-reads", "--managed-login", "--require-full-catalog", "--save-report"];

it("waits on anonymous manager metadata without retrying an authorization, login or write", async () => {
  fault = "spec-cold";
  const result = await cli([...templateRun, "--execute"]);
  expect(result.success).toBe(true);
  expect(result.pair.map((item: { readinessAttempts: number }) => item.readinessAttempts)).toEqual([2, 2]);
  expect(count("ADSModule/CreateInstanceFromSpec")).toBe(2);
  expect(count("ADSModule/ManageInstance")).toBe(2);
  expect(count("Core/Login")).toBe(3);
  for (const row of managers) {
    const scoped = calls.filter(c => c.id === row.InstanceID);
    expect(scoped.slice(0, 3).map(c => c.operation)).toEqual(["Core/GetModuleInfo", "Core/GetModuleInfo", "Core/Login"]);
    expect(scoped.slice(0, 2).every(c => !c.authorization && !Object.keys(c.params).length)).toBe(true);
  }
}, compoundTimeout);

it("rejects another identity at readiness without issuing a grant or touching its files", async () => {
  fault = "spec-other-id";
  const result = await cli([...templateRun, "--execute"]);
  expect(result.failure).toBe("unexpected-instance-module");
  expect(count("ADSModule/ManageInstance")).toBe(0);
  expect(count("Core/Login")).toBe(1);
  expect(count("FileManagerPlugin/CreateDirectory")).toBe(0);
  expect(count("ADSModule/StopInstance")).toBe(0);
});

async function interruptStartup() {
  fault = "spec-first-start";
  const result = await cli([...templateRun, "--execute"]);
  expect(result).toMatchObject({ success: false, failure: "unexpected-login-response",
    pair: [{ created: true, restored: false, stopped: false }, { created: false }] });
  expect(managers).toHaveLength(1);
  expect(managers[0].Running).toBe(true);
  expect(managers[0].files.size).toBe(0);
  fault = "spec-reads";
  return path.join(root, "lab-reports", "TRIAL1.execute.json");
}

it("continues the interrupted slot once and links both private receipts without duplicating manager A", async () => {
  const first = await interruptStartup();
  const saved = fs.readFileSync(first, "utf8");
  checkInterruptedStartup(JSON.parse(saved));
  const history = fs.readFileSync(journal, "utf8");
  const firstId = managers[0].InstanceID;
  const preview = await cli([...templateRun, "--resume"]);
  expect(preview).toMatchObject({ success: true, mode: "preview", pendingTasks: 0, resumption: { slot: "A", confirmed: true } });
  expect(count("ADSModule/ManageInstance")).toBe(1);
  expect(count("FileManagerPlugin/CreateDirectory")).toBe(0);
  expect(fs.existsSync(journal.replace(".jsonl", ".resume.jsonl"))).toBe(false);
  const result = await cli([...templateRun, "--execute", "--resume"]);
  expect(result).toMatchObject({ success: true, mode: "execute", resumption: preview.resumption, execution: { failed: 0, skipped: 0 } });
  expect(result.pair.map((item: { name: string }) => item.name)).toEqual(preview.pair.map((item: { name: string }) => item.name));
  expect(count("ADSModule/CreateInstanceFromSpec")).toBe(2);
  expect(count("ADSModule/StartInstance")).toBe(1);
  expect(count("ADSModule/StopInstance")).toBe(2);
  expect(managers).toHaveLength(2);
  expect(managers[0].InstanceID).toBe(firstId);
  expect(managers.every(m => !m.Running && m.files.size === 2)).toBe(true);
  expect(fs.readFileSync(first, "utf8")).toBe(saved);
  expect(fs.readFileSync(journal, "utf8")).toBe(history);
  const latest = first.replace(".execute.", ".resume.");
  const review = (...args: string[]) => runReview([...args]);
  const pass = await review("--verify-pair", latest, "--resume-from", first);
  expect(pass.status, pass.stderr).toBe(0);
  expect(JSON.parse(pass.stdout).pairReview.confirmed).toBe(true);
  expect(pass.stdout).not.toContain("MMLab");
  expect((await review("--verify-pair", latest)).status).toBe(1);
  expect((await review("--resume-from", first)).status).toBe(1);
  const wrong = path.join(root, "different.json");
  fs.writeFileSync(wrong, JSON.stringify({ ...JSON.parse(saved), visibleInstances: 999 }));
  expect((await review("--verify-pair", latest, "--resume-from", wrong)).status).toBe(1);
  const before = calls.length;
  expect((await cli([...templateRun, "--resume", "--execute"])).failure).toBe("existing-lab-journal");
  expect(calls.length).toBe(before);
  const found = await cli([...batch, "--reconcile"]);
  expect(found.reconciliation).toMatchObject([{ slot: "A", inventory: 1 }, { slot: "B", inventory: 1 }]);
}, 180000);

it.each(["report", "journal", "unexpected-write", "binding", "name", "id", "stopped"])(
  "aborts resume safely on changed %s", async reason => {
    const file = await interruptStartup();
    const before = calls.length;
    if (reason === "report") fs.writeFileSync(file, "{}");
    if (reason === "journal") fs.appendFileSync(journal, JSON.stringify({ event: "creating-fixture", slot: "A" }) + "\n");
    if (reason === "unexpected-write") {
      const rows = fs.readFileSync(journal, "utf8").trim().split("\n").map(line => JSON.parse(line));
      const original = rows.at(-1).report;
      original.checks.splice(2, 0, { scope: "controller", operation: "ADSModule/StopInstance", ok: true });
      fs.writeFileSync(file, JSON.stringify(original));
      fs.writeFileSync(journal, rows.map(row => JSON.stringify(row)).join("\n") + "\n");
    }
    if (reason === "binding") managers[0].IP = "10.0.0.11";
    if (reason === "name") managers[0].InstanceName = "another";
    if (reason === "id") managers[0].InstanceID = randomUUID();
    if (reason === "stopped") managers[0].Running = false;
    const result = await cli([...templateRun, "--execute", "--resume"]);
    expect(result.success).toBe(false);
    if (["report", "journal", "unexpected-write"].includes(reason)) expect(calls.length).toBe(before);
    expect(count("ADSModule/CreateInstanceFromSpec")).toBe(1);
    expect(count("ADSModule/ManageInstance")).toBe(1);
    expect(count("ADSModule/StartInstance") + count("ADSModule/StopInstance") + count("FileManagerPlugin/CreateDirectory")).toBe(0);
  });

it("accepts redacted public fields only after a proven read-only interruption, then checks the authenticated module", async () => {
  const file = await interruptStartup();
  fault = "spec-other-id";
  const stopped = await cli([...templateRun, "--resume", "--execute"]);
  expect(stopped.failure).toBe("unexpected-instance-module");
  expect(count("ADSModule/ManageInstance")).toBe(1);
  const saved = fs.readFileSync(file.replace(".execute.", ".resume."), "utf8");
  const prior = journal.replace(".jsonl", ".resume.jsonl");
  const source = fs.readFileSync(prior, "utf8");
  const rows = source.trim().split("\n").map(line => JSON.parse(line));
  rows[1].report.checks.splice(2, 0, { scope: "controller", operation: "ADSModule/ManageInstance", ok: true });
  fs.writeFileSync(prior, rows.map(row => JSON.stringify(row)).join("\n") + "\n");
  fs.writeFileSync(file.replace(".execute.", ".resume."), JSON.stringify(rows[1].report));
  const before = calls.length;
  expect((await cli([...templateRun, "--resume", "--execute"])).failure).toBe("existing-lab-journal");
  expect(calls.length).toBe(before);
  fs.writeFileSync(prior, source);
  fs.writeFileSync(file.replace(".execute.", ".resume."), saved);
  fault = "spec-redacted";
  expect((await cli([...templateRun, "--resume"])).success).toBe(true);
  const actual = await cli([...templateRun, "--resume", "--execute"]);
  expect(actual).toMatchObject({ success: true, execution: { failed: 0, skipped: 0 } });
  expect(actual.catalogs["lab-A"].minecraft28).toEqual({ visible: 160, matched: 160, total: 160 });
  expect(count("ADSModule/CreateInstanceFromSpec")).toBe(2);
  expect(count("ADSModule/ManageInstance")).toBe(3);
  expect(fs.readFileSync(prior, "utf8")).toBe(source);
  expect(fs.readFileSync(file.replace(".execute.", ".resume."), "utf8")).toBe(saved);
  expect(fs.existsSync(file.replace(".execute.", ".resume-2."))).toBe(true);
  checkCompletion(root, true);
  await checkResumedBatch(root, origin);
  expect((await cli([...templateRun, "--resume", "--execute"])).failure).toBe("existing-lab-journal");
  expect((await cli([...batch, "--reconcile"])).reconciliation).toMatchObject([{ slot: "A", inventory: 1 }, { slot: "B", inventory: 1 }]);
}, compoundTimeout);

it("requires the complete pinned Minecraft catalog before writing a fixture", async () => {
  fault = "spec-partial-manager";
  const actual = await cli([...templateRun, "--execute"]);
  expect(actual.failure).toBe("incomplete-minecraft-catalog");
  expect(actual.catalogs["lab-A"].minecraft28.matched).toBe(159);
  expect(count("FileManagerPlugin/CreateDirectory")).toBe(0);
  expect(count("ADSModule/CreateInstanceFromSpec")).toBe(1);
});

const checkAgain = [...batch, "--managed-login", "--require-full-catalog", "--save-report", "--recheck"];

it("starts each completed template manager once, verifies both files and leaves both managers stopped", async () => {
  fault = "spec-reads";
  const completed = await cli([...templateRun, "--execute"]);
  expect(completed.success).toBe(true);
  const saved = fs.readFileSync(journal, "utf8");
  const before = calls.length;
  expect(await cli([...checkAgain, "A"])).toMatchObject({ mode: "preview", success: true,
    recheck: { slot: "A", started: false, persisted: false, stopped: false } });
  expect(calls.slice(before).every(c => !c.id && !["ADSModule/StartInstance", "ADSModule/ManageInstance"].includes(c.operation))).toBe(true);
  for (const [i, slot] of ["A", "B"].entries()) {
    const start = calls.length;
    const report = await cli([...checkAgain, slot, "--execute"]);
    expect(report).toMatchObject({ success: true, mode: "execute", recheck: { slot, started: true, persisted: true, stopped: true },
      managerAuthentication: [{ scope: "lab-" + slot, signedIn: true, logout: "confirmed" }], execution: { failed: 0, skipped: 0 } });
    const verified = calls.slice(start);
    expect(verified.filter(c => c.id).every(c => c.id === managers[i].InstanceID)).toBe(true);
    expect(verified.filter(c => c.operation === "ADSModule/StartInstance" || c.operation === "ADSModule/StopInstance")
      .map(c => c.params.InstanceName)).toEqual([managers[i].InstanceName, managers[i].InstanceName]);
    expect(verified.filter(c => c.operation === "FileManagerPlugin/ReadFileChunk")).toHaveLength(2);
    expect(managers.every(m => !m.Running && m.files.size === 2)).toBe(true);
    const end = calls.length;
    expect((await cli([...checkAgain, slot, "--execute"])).failure).toBe("existing-lab-journal");
    expect(calls.length).toBe(end);
  }
  expect(count("ADSModule/CreateInstanceFromSpec")).toBe(2);
  expect(count("FileManagerPlugin/WriteFileChunk")).toBe(4);
  expect(fs.readFileSync(journal, "utf8")).toBe(saved);
  const file = (stage: string) => path.join(root, "lab-reports", "TRIAL1." + stage + ".json");
  const verify = (slots: string[]) => runReview(["--verify-pair", file("execute"),
    ...slots.flatMap(slot => ["--verify-recheck", file("recheck-" + slot)])]);
  const valid = await verify(["B", "A"]);
  expect(valid.status, valid.stderr).toBe(0);
  expect(JSON.parse(valid.stdout).managerReview).toMatchObject({ matchesSelectedStages: true, storageVerified: false,
    matchesRecordedSuccesses: false, succeededOnBoth: 27 });
  expect(valid.stdout).not.toContain("MMLab");
  expect((await verify(["A"])).status).toBe(1);
  expect((await verify(["A", "A"])).status).toBe(1);
  const original = fs.readFileSync(file("recheck-A"), "utf8");
  for (const fault of ["scope", "source", "read", "stop", "signature"]) {
    const forged = JSON.parse(original);
    if (fault === "source") forged.recheck.sourceSHA256 = "0".repeat(64);
    if (fault === "read") forged.checks.splice(forged.checks.findIndex((r: Call) => r.operation.endsWith("/ReadFileChunk")), 1);
    if (fault === "scope") forged.checks.find((r: Call) => r.operation.endsWith("/GetUserList")).scope = "lab-B";
    if (fault === "stop") forged.checks.find((r: Call) => r.operation.endsWith("/StopInstance")).confirmed = false;
    if (fault === "signature") forged.catalogs["lab-A"].matchedParameters--;
    fs.writeFileSync(file("recheck-A"), JSON.stringify(forged));
    expect((await verify(["A", "B"])).status, fault).toBe(1);
  }
}, 180000);

it("reviews game declarations and legacy reads with no game write or setting values in the report", async () => {
  fault = "spec-reads";
  expect((await cli([...templateRun, "--execute"])).success).toBe(true);
  fault = "spec-storage";
  const start = calls.length;
  const answer = await cli([...checkAgain, "A", "--exercise", "gameplan", "--execute"]);
  expect(answer).toMatchObject({ success: true, recheck: { persisted: true, stopped: true, originalsIntact: true, legacyRead: true,
    gamePlan: { jar: false, world: false, eula: false, users: 0,
      nodes: ["MinecraftModule.Java.MaxHeapSizeMB", "MinecraftModule.Server.ServerIP"] } } });
  expect(calls.slice(start).filter(c => c.id).every(c => /\/(?:Get\w+|Login|Logout|ReadFileChunk)$/.test(c.operation))).toBe(true);
  expect(JSON.stringify(answer)).not.toContain("LoginToken");
});

it("compares only the fixed game settings without refreshing or reporting private addresses", async () => {
  fault = "spec-reads";
  expect((await cli([...templateRun, "--execute"])).success).toBe(true);
  fault = "spec-storage-java";
  const answer = await cli([...checkAgain, "A", "--exercise", "gameconfig", "--execute"]);
  expect(answer).toMatchObject({ success: true, recheck: { persisted: true, stopped: true, originalsIntact: true,
    gameConfig: { same: true, entries: 15, serverTypes: 2, settings: { type: { value: "10", selected: "Official" },
      binding: { value: "any" }, whitelist: { value: false } } } } });
  expect(JSON.stringify(answer)).not.toContain("0.0.0.0");
  expect(count("Core/SetConfig")).toBe(0);
});

async function prepareGame() {
  fault = "spec-reads";
  expect((await cli([...templateRun, "--execute"])).success).toBe(true);
  fault = "spec-storage-java";
  for (const action of ["gameplan", "gameconfig"]) {
    const run = await gameExercise(action);
    expect(run.success, run.failure).toBe(true);
  }
}
const gameExercise = (stage: string) => cli([...checkAgain, "A", "--exercise", stage, "--execute"]);
it.each(["pass", "world", "player", "heap", "badmanifest", "link", "noop", "limits", "altered"])("configures only the empty verified game (%s)", async reason => {
  await prepareGame();
  if (reason === "altered") {
    const name = path.join(root, "lab-reports", "TRIAL1.gameplan-A.json");
    fs.writeFileSync(name, JSON.stringify({ ...JSON.parse(fs.readFileSync(name, "utf8")), success: false }));
  }
  if (reason === "heap") gameConfigs.get(managers[0])!["Java.MaxHeapSizeMB"] = 2048;
  fault = "spec-storage-java-" + reason;
  const before = calls.length;
  const result = await gameExercise("configure");
  expect(result.success, result.failure).toEqual(reason === "pass");
  if (reason === "pass") expect(result.recheck).toMatchObject({ whitelisted: true, configured: true, originalsIntact: true, stopped: true });
  if (reason === "altered") expect(calls.length).toBe(before);
  if (reason === "pass") expect(result.recheck.backupManifest).toBe(true);
  expect(count("Core/SetConfig")).toBe(["pass", "noop", "limits"].includes(reason) ? 1 : 0);
  expect(count("Core/SetConfigs")).toBe(["pass", "limits"].includes(reason) ? 1 : 0);
  expect(count("MinecraftModule/AcceptEULA")).toBe(0);
  expect(count("Core/UpdateApplication")).toBe(0);
  expect(count("Core/Start")).toBe(0);
  expect(managers.every(m => !m.Running)).toBe(true);
}, compoundTimeout);

it("continues only after a read-only layout mismatch and a verified shutdown", async () => {
  await prepareGame();
  fault = "spec-storage-java-badmanifest";
  expect((await gameExercise("configure")).failure).toBe("game-layout-changed");
  checkRejectedControllerCalls(root, "configure");
  const receipt = path.join(root, "lab-reports", "TRIAL1.configure-A.json");
  const before = fs.readFileSync(receipt);
  fault = "spec-storage-java";
  expect((await gameExercise("configure")).recheck).toMatchObject({ backupManifest: true, configured: true,
    previousConfig: createHash("sha256").update(JSON.stringify(JSON.parse(before.toString()))).digest("hex") });
  expect(fs.readFileSync(receipt)).toEqual(before);
  expect((await gameExercise("configure")).failure).toBe("existing-lab-journal");
  expect(count("Core/SetConfig")).toBe(1);
}, compoundTimeout);

it.each(["pass", "missing", "changed", "drift", "snapshot", "short", "checksum"])("requires a verified isolated game package (%s)", async reason => {
  await prepareGame();
  if (reason !== "missing") expect((await gameExercise("configure")).success).toBe(true);
  if (reason === "snapshot") gameConfigs.get(managers[0])!["Minecraft.SpecificVersion"] = "latest_snapshot";
  if (reason === "drift") gameConfigs.get(managers[0])!["Game.Whitelist"] = false;
  fault = "spec-storage-java-" + reason;
  const run = await gameExercise("install");
  expect(run.success, run.failure).toBe(reason === "pass");
  if (reason === "pass") {
    expect(run.recheck).toMatchObject({ configurationPersisted: true, release: "latest", installed: true,
      configurationRetained: true, jar: { size: 50232321 }, stopped: true });
    expect((await gameExercise("install")).failure).toBe("existing-lab-journal");
  }
  expect(count("Core/UpdateApplication")).toBe(["missing", "snapshot", "drift"].includes(reason) ? 0 : 1);
  expect(count("Core/Start")).toBe(0);
  expect(count("MinecraftModule/AcceptEULA")).toBe(0);
  expect(managers.every(m => !m.Running)).toBe(true);
}, compoundTimeout);

it("selects only an explicit numbered release after a preflight refusal and never repeats an install", async () => {
  await prepareGame();
  expect((await gameExercise("configure")).success).toBe(true);
  const config = gameConfigs.get(managers[0])!;
  config["Minecraft.SpecificVersion"] = "unsupported";
  expect((await gameExercise("install")).failure).toBe("game-release-unconfirmed");
  expect(count("Core/UpdateApplication")).toBe(0);
  config["Minecraft.SpecificVersion"] = "26.4.1-rc-1 (snapshot)";
  const versions = await gameExercise("release");
  expect(versions.recheck.versionChoice).toMatchObject({ available: 4, stable: ["26.4", "26.3.1", "26.3"] });
  const rerun = await gameExercise("install");
  expect(rerun.success, rerun.failure).toBe(true);
  expect(rerun.recheck).toMatchObject({ installed: true, gameVersion: "26.4", pinnedRelease: true });
  expect((await gameExercise("install")).failure).toBe("existing-lab-journal");
  expect(count("Core/UpdateApplication")).toBe(1);
}, compoundTimeout);

async function installFixture(pinned = false) {
  await prepareGame();
  expect((await gameExercise("configure")).success).toBe(true);
  if (pinned) gameConfigs.get(managers[0])!["Minecraft.SpecificVersion"] = "26.4 (release)";
  expect((await gameExercise("install")).success).toBe(true);
}
const boot = () => cli([...checkAgain, "A", "--exercise", "boot", "--accept-minecraft-eula", "--execute"]);

it("selects only a single declared private game endpoint and matches the actual Java response", async () => {
  const script = "../../../scripts/lib/amp-lab-endpoint.mjs";
  const { managedEndpoint, matchesJavaStatus, gamePort } = await import(script);
  const endpoint = { Endpoint: "0.0.0.0:25571", DisplayName: "Minecraft Game" };
  const row = { ...existing, IP: "0.0.0.0", ApplicationEndpoints: [endpoint] };
  const parent = { AvailableIPs: [panel, "0.0.0.0", "127.0.0.1"], IsRemote: false };
  const summaries = [{ Port: 25571, Protocol: "TCP" }];
  const fleet = { all: [{ row, parent: target }], parents: new Map([[target, parent]]) };
  const props = "white-list=true\nenforce-whitelist=true\nonline-mode=true\nenable-status=true\nserver-port=25571";
  const destination = managedEndpoint(fleet, target, row, summaries, gamePort(props));
  expect(destination).toEqual({ host: panel, port: 25571 });
  for (const incorrect of [props.replace("online-mode=true", "online-mode=false"), props + "\nwhite-list=false",
    props + "\nserver-port=25572", props.replace("25571", "65536"), props.replace("25571", "80")]) {
    expect(gamePort(incorrect)).toBeUndefined();
  }
  const invalid = () => expect(managedEndpoint(fleet, target, row, summaries, 25571)).toBeUndefined();
  for (const other of ["other.invalid:25571", "0.0.0.0:25572", "10.4.3.2:25571", "https://" + panel + ":25571"]) {
    row.ApplicationEndpoints = [{ ...endpoint, Endpoint: other }];
    invalid();
  }
  row.ApplicationEndpoints = [{ ...endpoint, DisplayName: "Game Query" }];
  invalid();
  row.ApplicationEndpoints = [endpoint, endpoint];
  invalid();
  row.ApplicationEndpoints = [endpoint];
  parent.AvailableIPs.push("10.0.0.9");
  invalid();
  parent.AvailableIPs.pop();
  parent.IsRemote = true;
  invalid();
  parent.IsRemote = false;
  fleet.all.push({ parent: target, row: { ...row } });
  invalid();
  fleet.all.pop();
  summaries[0].Protocol = "UDP";
  invalid();
  const status = { ...destination, online: true, protocol: "mineflayer", version: "26.4",
    playersOnline: 0, maxPlayers: 1, details: { protocol: 900 } };
  expect(matchesJavaStatus(status, destination, "26.4")).toBe(true);
  for (const changed of [{ online: false }, { protocol: "tcp" }, { version: "26.5" }, { details: {} },
    { playersOnline: 1 }, { playerList: [user] }, { maxPlayers: 2 }, { port: 25572 }, { host: "127.0.0.1" }]) {
    expect(matchesJavaStatus({ ...status, ...changed }, destination, "26.4")).toBe(false);
  }
});

it("blocks a protocol test before login without a reload and before boot without an exact published endpoint", async () => {
  await prepareGame();
  expect((await gameExercise("configure")).success).toBe(true);
  gameConfigs.get(managers[0])!["Minecraft.SpecificVersion"] = "26.4 (release)";
  expect((await gameExercise("install")).success).toBe(true);
  expect((await boot()).success).toBe(true);
  const before = calls.length;
  expect((await gameExercise("protocol")).failure).toBe("missing-lab-journal");
  expect(calls.length).toBe(before);
  expect((await gameExercise("reload")).success).toBe(true);
  const save = await gameExercise("worldplan");
  expect(save.success, save.failure).toBe(true);
  expect(save.recheck.worldPlan).toMatchObject({ files: 1, directories: 0, regionFiles: 0 });
  expect(save.recheck.backupPlan).toMatchObject({ count: 0, priorFixture: false });
  const capture = await gameExercise("snapshot");
  expect(capture.success, capture.failure).toBe(true);
  expect(capture.recheck).toMatchObject({ downloadVerified: true, extractedSave: true, stopped: true,
    snapshot: { files: 1, directories: 0, bytes: save.recheck.worldPlan.bytes } });
  expect(fs.readdirSync(path.join(root, "lab-recovery")).sort()).toHaveLength(2);
  expect((await gameExercise("snapshot")).failure).toBe("existing-lab-journal");
  const staged = await gameExercise("stageworld");
  expect(staged.success, staged.failure).toBe(true);
  expect(staged.recheck).toMatchObject({ entryVerified: true, uploadVerified: true, originalWorldIntact: true, stopped: true });
  expect(worldFiles.get(managers[0])!.size).toBe(2);
  const result = await gameExercise("protocol");
  expect(result.failure).toBe("game-endpoint-unconfirmed");
  expect(result.recheck.stopped).toBe(true);
  expect(count("Core/Start")).toBe(2);
  expect(count("MinecraftModule/AcceptEULA")).toBe(1);
}, 180000);

it.each(["archive", "damaged"])("keeps the original world in place on failed staging (%s)", async reason => {
  await installFixture();
  expect((await boot()).success).toBe(true);
  for (const step of ["reload", "worldplan", "snapshot"]) expect((await gameExercise(step)).success).toBe(true);
  const saves = worldFiles.get(managers[0])!;
  const original = saves.get("world");
  if (reason === "archive") {
    const directory = path.join(root, "lab-recovery");
    fs.appendFileSync(path.join(directory, fs.readdirSync(directory).find(name => name.endsWith(".tar.gz"))!), "modified");
  } else fault = "spec-storage-java-damaged";
  const before = calls.length;
  const result = await gameExercise("stageworld");
  expect(result.success).toBe(false);
  expect(result.recheck.stopped).toBe(true);
  expect(saves.get("world")).toBe(original);
  expect(count("Core/Start")).toBe(2);
  const work = calls.slice(before).filter(c => c.id);
  expect(work.filter(c => c.operation.endsWith("/WriteFileChunk"))).toHaveLength(reason === "archive" ? 0 : 1);
  expect(work.filter(c => c.operation.endsWith("/RenameDirectory"))).toHaveLength(0);
  expect((await gameExercise("stageworld")).failure).toBe("existing-lab-journal");
}, 180000);

it.each(["ok", "refused", "drift", "crash", "held", "changed"])("loads only the staged copy and returns the exact entry world (%s)", async reason => {
  await installFixture();
  expect((await boot()).success).toBe(true);
  for (const step of ["reload", "worldplan", "snapshot", "stageworld"]) {
    const result = await gameExercise(step);
    expect(result.success, step + " " + result.failure).toBe(true);
  }
  const saves = worldFiles.get(managers[0])!;
  const original = saves.get("world")!;
  const stage = [...saves.keys()].find(name => name.startsWith("mm-stage-"))!;
  const copy = saves.get(stage)!;
  expect(copy).toEqual(original);
  expect(copy).not.toBe(original);
  if (reason === "drift") copy[0] ^= 1;
  if (reason === "held") saves.set(stage.replace("-stage-", "-held-"), Buffer.from(original));
  if (reason === "changed") {
    const pathOf = path.join(root, "lab-reports", "TRIAL1.stageworld-A.json");
    const changed = JSON.parse(fs.readFileSync(pathOf, "utf8"));
    changed.recheck.uploadVerified = false;
    fs.writeFileSync(pathOf, JSON.stringify(changed));
  }
  fault = "spec-storage-java-" + reason;
  const before = calls.length;
  const run = await gameExercise("playback");
  expect(run.success, run.failure).toBe(reason === "ok");
  expect(saves.get("world")).toBe(original);
  expect(count("MinecraftModule/AcceptEULA")).toBe(1);
  if (reason === "changed") {
    expect(calls.length).toBe(before);
    return;
  }
  expect(run.recheck.stopped).toBe(true);
  const work = calls.slice(before).filter(c => c.id);
  expect(work.some(c => c.operation.endsWith("/WriteFileChunk") || c.operation.endsWith("/TrashDirectory"))).toBe(false);
  expect(work.filter(c => c.operation.endsWith("/RenameDirectory"))).toHaveLength(reason === "refused" ? 3 :
    ["drift", "held"].includes(reason) ? 0 : 4);
  expect(work.filter(c => c.operation === "Core/Start")).toHaveLength(["ok", "crash"].includes(reason) ? 1 : 0);
  if (["ok", "crash", "refused"].includes(reason)) expect(run.recheck.originalWorldIntact).toBe(true);
  if (reason === "ok") {
    expect(run.recheck).toMatchObject({ uploadVerified: true, entryVerified: true, entryHeld: true, restoredWorldActive: true,
      restoredScoreVerified: true, playedCopyHeld: true, scoreReloaded: true, worldVerified: true, gameStopped: true, originalsIntact: true });
    expect(saves.get(stage.replace("-stage-", "-played-"))).toBe(copy);
  }
  expect((await gameExercise("playback")).failure).toBe("existing-lab-journal");
}, 180000);

it.each(["ok", "denied", "lost", "collision", "missing"])("restores the original after an isolated process exit (%s)", async mode => {
  await installFixture();
  expect((await boot()).success).toBe(true);
  for (const step of ["reload", "worldplan", "snapshot", "stageworld", "playback"]) {
    if (step === "playback" && mode === "missing") break;
    const run = await gameExercise(step);
    expect(run.success, step + " " + run.failure).toBe(true);
  }
  const saves = worldFiles.get(managers[0])!;
  const entry = saves.get("world")!, copy = Buffer.from(entry);
  const held = [...saves.keys()].find(name => name.startsWith("mm-played-"));
  if (mode === "collision") saves.set(held!.replace("-played-", "-x-held-"), Buffer.from("occupied"));
  fault = "spec-storage-java-forceexit-" + mode;
  const before = calls.length;
  const args = [...checkAgain, "A", "--exercise", "forceexit"];
  const preview = await cli(args);
  expect(preview.success, preview.failure).toBe(mode !== "missing");
  if (mode === "missing") {
    expect(calls.length).toBe(before);
    return;
  }
  expect(calls.slice(before).every(c => !c.id && !c.operation.endsWith("StartInstance"))).toBe(true);
  const check = await cli([...args, "--execute"]);
  expect(check.success, check.failure).toBe(mode === "ok");
  expect(check.recheck.stopped).toBe(true);
  expect(saves.get("world")).toBe(entry);
  expect(entry).toEqual(copy);
  expect(saves.get(held!)).toEqual(entry);
  const work = calls.slice(before);
  expect(work.filter(c => c.operation === "Core/Kill")).toHaveLength(mode === "collision" ? 0 : 1);
  expect(work.filter(c => c.operation === "Core/Stop")).toHaveLength(mode === "denied" ? 1 : 0);
  expect(work.every(c => !/Trash|Delete|AcceptEULA|KillByID|Restart/.test(c.operation))).toBe(true);
  if (mode !== "collision") {
    expect(check.recheck.originalWorldIntact).toBe(true);
    expect(check.recheck.playedCopyHeld).toBe(true);
    const played = saves.get(held!.replace("-played-", "-x-played-"));
    expect(played).not.toBe(entry);
    if (mode !== "denied") expect(played).not.toEqual(entry);
  }
  if (mode === "ok") {
    expect(check.recheck.forcedExit).toEqual({ owned: true, confirmed: true, polls: 3, stoppedReads: 3 });
    expect(check.recheck.gameStopped).toBe(true);
  }
  const end = calls.length;
  expect((await cli([...args, "--execute"])).failure).toBe("existing-lab-journal");
  expect(calls.length).toBe(end);
}, compoundTimeout);

it.each(["ok", "denied", "lost", "endpoint", "used", "unversioned"])("tests manual sleep only on the restored game copy (%s)", async mode => {
  await installFixture(mode !== "unversioned");
  expect((await boot()).success).toBe(true);
  for (const step of ["reload", "worldplan", "snapshot", "stageworld", "playback"]) {
    const run = await gameExercise(step);
    expect(run.success, step + " " + run.failure).toBe(true);
  }
  const saves = worldFiles.get(managers[0])!;
  const entry = saves.get("world")!, copy = Buffer.from(entry);
  const earlier = [...saves.keys()].find(name => name.startsWith("mm-played-"))!;
  fault = "spec-storage-java-sleepcycle-" + mode;
  const before = calls.length;
  const args = [...checkAgain, "A", "--exercise", "sleepcycle"];
  expect((await cli(args)).success).toBe(true);
  expect(calls.slice(before).every(c => !c.id && !c.operation.endsWith("StartInstance"))).toBe(true);
  const run = await cli([...args, "--execute"]);
  expect(run.success, run.failure).toBe(mode === "ok");
  expect(run.recheck.stopped).toBe(true);
  expect(saves.get("world")).toBe(entry);
  expect(entry).toEqual(copy);
  expect(saves.get(earlier)).toEqual(entry);
  const work = calls.slice(before);
  const starts = ["endpoint", "used", "unversioned"].includes(mode) ? 0 : 1;
  if (mode === "unversioned") expect(run.failure).toBe("game-version-unconfirmed");
  for (const op of ["Core/Start", "Core/Sleep", "Core/Stop"]) {
    expect(work.filter(c => c.operation === op)).toHaveLength(starts);
  }
  expect(work.every(c => !/Trash|Delete|AcceptEULA|Kill|Restart|SetConfigs/.test(c.operation))).toBe(true);
  expect(work.filter(c => c.operation === "Core/SetConfig").map(c => c.params)).toEqual(starts ?
    ["true", "false"].map(value => ({ node: "MinecraftModule.Limits.SleepMode", value })) : []);
  expect(gameConfigs.get(managers[0])!["Limits.SleepMode"]).toBe(false);
  expect(run.recheck.originalWorldIntact).toBe(true);
  expect(run.recheck.playedCopyHeld).toBe(true);
  if (starts) {
    expect(run.recheck.manualSleep.closed).toBe(true);
    expect(run.recheck.sleepMode).toEqual({ initialOff: true, enabled: true, restored: true });
    expect(run.recheck.portChecks).toEqual([false, true, false]);
  }
  if (mode === "ok") {
    expect(run.recheck.manualSleep).toEqual({ owned: true, confirmed: true, polls: 2, sleepingReads: 2, closed: true, closedReads: 1 });
    expect(run.recheck.gameStopped).toBe(true);
  }
  const after = calls.length;
  expect((await cli([...args, "--execute"])).failure).toBe("existing-lab-journal");
  expect(calls.length).toBe(after);
}, compoundTimeout);

it.each([["deploy", "1"], ["deploy", "02"], ["deploy", "../3"], ["deployrunning", "100"], ["sync", "2"], ["restore", "2"]])(
  "rejects a misplaced or invalid deployment run (%s %s) before sign-in", async (exercise, run) => {
    const result = await cli([...checkAgain, "A", "--exercise", exercise, "--deployment-run", run, "--execute"]);
    expect(result.failure).toBe("invalid-deployment-run");
    expect(calls).toHaveLength(0);
  },
);

it.each(["pass", "missing", "changed", "occupied", "endpoint", "upload", "start",
  "running-pass", "running-start", "running-upload", "running-refuse-resume"])("checks staging and rollback against a separate live world copy (%s)", async mode => {
  const running = mode.startsWith("running-");
  const stage = running ? "deployrunning" : "deploy";
  const reason = mode.replace(/^running-/, "");
  await installFixture();
  expect((await boot()).success).toBe(true);
  for (const step of ["reload", "worldplan", "snapshot", "stageworld", "playback"]) {
    if (step === "playback" && reason === "missing") break;
    const result = await gameExercise(step);
    expect(result.success, step + " " + result.failure).toBe(true);
  }
  const saves = worldFiles.get(managers[0])!;
  const original = saves.get("world");
  const played = [...saves.keys()].find(name => name.startsWith("mm-played-"));
  const firstCopy = played && saves.get(played);
  const originalBytes = Buffer.from(original!);
  if (reason === "pass") {
    const args = [...checkAgain, "A", "--exercise", stage];
    const dir = path.join(root, "lab-recovery");
    const archive = path.join(dir, fs.readdirSync(dir).find(name => name.endsWith(".tar.gz"))!);
    const bytes = fs.readFileSync(archive), before = calls.length;
    fs.appendFileSync(archive, "unexpected");
    expect((await cli(args)).failure).toBe("unverified-world-archive");
    fs.writeFileSync(archive, bytes);
    expect(calls.length).toBe(before);
    expect((await cli(args)).success).toBe(true);
    expect(calls.slice(before).every(c => !c.id && !c.operation.endsWith("StartInstance"))).toBe(true);
  }
  if (reason === "changed") {
    const file = path.join(root, "lab-reports", "TRIAL1.playback-A.json");
    const report = JSON.parse(fs.readFileSync(file, "utf8"));
    report.recheck.originalWorldIntact = false;
    fs.writeFileSync(file, JSON.stringify(report));
  }
  if (reason === "occupied") saves.set(played!.replace("-played-", "-deploy-"), Buffer.from("occupied"));
  fault = "spec-storage-java-" + stage + "-" + reason;
  const before = calls.length;
  const result = await gameExercise(stage);
  const work = calls.slice(before);
  expect(result.success, JSON.stringify({ failure: result.failure, proof: result.recheck?.deployment,
    errors: result.checks.filter((c: { ok: boolean }) => !c.ok), tail: work.slice(-10).map(c => c.operation) })).toBe(reason === "pass");
  expect(saves.get("world")).toBe(original);
  expect(saves.get("world")).toEqual(originalBytes);
  if (played) expect(saves.get(played)).toBe(firstCopy);
  expect(games.get(managers[0])!.state).toBe(0);
  expect(managers.every(row => !row.Running)).toBe(true);
  expect(work.filter(c => c.id).every(c => c.id === managers[0].InstanceID)).toBe(true);
  expect(work.some(c => /Trash|Delete|EULA|SetConfig|UpdateApplication/.test(c.operation))).toBe(false);
  if (reason === "changed" || reason === "missing") {
    expect(work).toHaveLength(0);
    return;
  }
  if (reason === "occupied" || reason === "endpoint") {
    expect(work.filter(c => /RenameDirectory|CreateDirectory|Core\/Start/.test(c.operation))).toHaveLength(0);
  } else {
    expect(result.recheck).toMatchObject({ originalWorldIntact: true, stopped: true, playedCopyHeld: true });
  }
  if (reason === "pass") {
    expect(result.recheck.deployment).toMatchObject({ starts: running ? 6 : 4, scores: running ? 5 : 3, probe: "console-score",
      baseline: true, deployed: true, injected: true, rollback: true, cleanup: true, historyVerified: true, copyRestored: true });
    if (running) {
      expect(result.recheck.deployment).toMatchObject({ entry: true, resumed: true, entryDigest: expect.stringMatching(/^[a-f0-9]{64}$/) });
      expect(saves.get(played!.replace("-played-", "-r-played-"))?.[4]).toBe(originalBytes[4] + 2);
    } else expect(saves.get(played!.replace("-played-", "-d-played-"))).toEqual(originalBytes);
    expect([...saves].find(([name]) => name.startsWith("world.acceptance-previous-"))?.[1]?.[4]).toBe(originalBytes[4] + (running ? 4 : 3));
    expect(work.filter(c => c.operation === "Core/Start")).toHaveLength(running ? 6 : 4);
    expect(work.filter(c => c.operation === "Core/Stop")).toHaveLength(running ? 6 : 4);
    const commands = work.filter(c => c.operation === "Core/SendConsoleMessage");
    expect(commands).toHaveLength(running ? 5 : 3);
    for (const call of commands) expect(call.params.message).toMatch(/^scoreboard players get AmpProbe mm[a-f0-9]{10}$/);
    expect(JSON.stringify(result)).not.toContain(panel);
    expect(JSON.stringify(result)).not.toContain(root);
    expect(JSON.stringify(result)).not.toContain(managers[0].InstanceID);
  }
  const end = calls.length;
  expect((await gameExercise(stage)).failure).toBe("existing-lab-journal");
  expect(calls.length).toBe(end);
  const next = [...checkAgain, "A", "--exercise", stage, "--deployment-run", "2"];
  if (reason !== "pass") {
    const denied = await cli([...next, "--execute"]);
    expect(denied.success).toBe(false);
    expect(calls).toHaveLength(end);
    return;
  }
  const originalReport = path.join(root, "lab-reports", "TRIAL1." + stage + "-A.json");
  const previous = fs.readFileSync(originalReport, "utf8");
  const originalFolder = path.join(root, "lab-deployments", fs.readdirSync(path.join(root, "lab-deployments"))[0]);
  const history = path.join(originalFolder, "acceptance-history.json");
  const bytes = fs.readFileSync(history);
  fs.appendFileSync(history, " ");
  expect((await cli(next)).success).toBe(false);
  fs.writeFileSync(history, bytes);
  expect((await cli([...next.slice(0, -1), "3"])).success).toBe(false);
  expect(calls).toHaveLength(end);
  const nextPreview = await cli(next);
  expect(nextPreview.success, nextPreview.failure).toBe(true);
  expect(nextPreview.recheck).toMatchObject({ deploymentRun: 2, previousDeployment: expect.stringMatching(/^[a-f0-9]{64}$/) });
  const used = [...saves.keys()].filter(name => name.startsWith(running ? "mm-r-played-" : "mm-d-played-"));
  expect(used).toHaveLength(1);
  const oldCopy = Buffer.from(saves.get(used[0])!);
  const repeated = await cli([...next, "--execute"]);
  expect(repeated.success, repeated.failure).toBe(true);
  expect(repeated.recheck).toMatchObject({ deploymentRun: 2, previousDeployment: nextPreview.recheck.previousDeployment,
    stopped: true, originalWorldIntact: true, originalsIntact: true, deployment: { rollback: true, historyVerified: true } });
  expect(saves.get("world")).toEqual(originalBytes);
  expect(saves.get(used[0])).toEqual(oldCopy);
  expect([...saves.keys()].filter(name => name.startsWith(running ? "mm-r-played-" : "mm-d-played-"))).toHaveLength(2);
  expect(fs.readdirSync(path.join(root, "lab-deployments"))).toHaveLength(2);
  expect(fs.readFileSync(originalReport, "utf8")).toBe(previous);
  expect(fs.readFileSync(history)).toEqual(bytes);
  const after = calls.length;
  expect((await cli([...next, "--execute"])).failure).toBe("existing-lab-journal");
  expect(calls).toHaveLength(after);

  const third = [...next.slice(0, -1), "3"];
  const preview = await cli(third);
  expect(preview.success, preview.failure).toBe(true);
  expect(preview.recheck.deploymentRun).toBe(3);
  expect(preview.recheck.previousDeployment).not.toBe(nextPreview.recheck.previousDeployment);
  const start = calls.length;
  // A change to even the first history while logging in invalidates the entire chain.
  server.once("request", () => fs.appendFileSync(history, " "));
  const changed = await cli([...third, "--execute"]);
  expect(changed.failure).toBe("unverified-prior-deployment");
  expect(calls.slice(start).map(c => c.operation)).toEqual(["Core/Login", "Core/Logout"]);
  expect(fs.readdirSync(path.join(root, "lab-deployments"))).toHaveLength(2);
  expect(saves.get("world")).toEqual(originalBytes);
}, 180000);

it("rejects changed, oversized and player-owned world inventories", async () => {
  const script = "../../../scripts/lib/amp-lab-save.mjs";
  const { measureSave } = await import(script);
  const file = { Filename: "level.dat", SizeBytes: 24, IsDirectory: false };
  const dir = { Filename: "region", IsDirectory: true };
  const rows = new Map<string, object[]>([["world", [dir, file]], ["world/region", [{ ...file, Filename: "r.-1.0.mca" }]]]);
  const local = async (op: string, params: { Dir: string }) => {
    expect(op).toBe("FileManagerPlugin/GetDirectoryListing");
    return rows.get(params.Dir);
  };
  const valid = await measureSave(local);
  expect(valid).toMatchObject({ files: 2, directories: 1, regionFiles: 1, bytes: 48 });
  rows.set("world", [file, dir]);
  expect(await measureSave(local)).toEqual(valid);
  for (const bad of [{ Filename: "../another" }, { Filename: "LEVEL.dat" }, { IsSymlink: true }, { SizeBytes: 1e9 },
    { IsDirectory: "false" }, { Filename: "con.txt" }, { SizeBytes: -1 }, { Filename: "other." }]) {
    rows.set("world", [file, { ...file, Filename: "extra", ...bad }]);
    await expect(measureSave(local)).rejects.toThrow(/unexpected-world-entry|world-file-limit/);
  }
  rows.set("world", [file, { ...dir, Filename: "playerdata" }]);
  rows.set("world/playerdata", [file]);
  await expect(measureSave(local)).rejects.toThrow("unexpected-game-users");
});

it.each(["ok", "release-drift"])("checks the selected version after each metadata refresh (%s)", async reason => {
  await prepareGame();
  expect((await gameExercise("configure")).success).toBe(true);
  gameConfigs.get(managers[0])!["Minecraft.SpecificVersion"] = "26.4 (release)";
  expect((await gameExercise("install")).success).toBe(true);
  expect((await boot()).success).toBe(true);
  expect((await gameExercise("reload")).success).toBe(true);
  const previous = calls.length;
  fault = "spec-storage-java-" + reason;
  const result = await gameExercise("versions");
  expect(result.success, result.failure).toBe(reason === "ok");
  if (reason === "ok") expect(result.recheck.versionRetained).toBe(true);
  else expect(result.failure).toBe("game-version-mismatch");
  expect(result.recheck.stopped).toBe(true);
  expect(count("MinecraftModule/RefreshVersionListsIfStale")).toBe(reason === "ok" ? 1 : 0);
  expect(calls.slice(previous).every(c => !["Core/Start", "Core/UpdateApplication", "Core/SetConfig"].includes(c.operation))).toBe(true);
}, 180000);

it.each(["ok", "drift", "missing", "list-changed", "schedule"])("refreshes settings metadata and rechecks the installed release (%s)", async mode => {
  await prepareGame();
  expect((await gameExercise("configure")).success).toBe(true);
  gameConfigs.get(managers[0])!["Minecraft.SpecificVersion"] = "26.4 (release)";
  expect((await gameExercise("install")).success).toBe(true);
  expect((await boot()).success).toBe(true);
  expect((await gameExercise("reload")).success).toBe(true);
  const previous = calls.length;
  fault = "spec-storage-java-cache-" + mode;
  const result = await gameExercise("settingscache");
  expect(result.success, result.failure).toBe(mode === "ok");
  const callsHere = calls.slice(previous);
  const refresh = callsHere.filter(c => c.operation === "Core/RefreshSettingsSourceCache");
  expect(refresh).toHaveLength(mode === "missing" ? 0 : 1);
  expect(refresh.every(c => c.id === managers[0].InstanceID && !Object.keys(c.params).length)).toBe(true);
  expect(result.recheck).toMatchObject({ stopped: true, persisted: true });
  expect(callsHere.some(c => /\/(?:Start|UpdateApplication|SetConfig|SetConfigs)$/.test(c.operation))).toBe(false);
  if (mode === "ok") {
    expect(result.recheck.settingsCache).toMatchObject({ refreshed: true, retained: true, schedulesIntact: true });
    expect(result.recheck.originalsIntact).toBe(true);
    expect(result.recheck.worldVerified).toBe(true);
    expect(result.checks.filter((c: Call) => c.operation === "Core/RefreshSettingsSourceCache"))
      .toMatchObject([{ confirmed: true, acknowledged: true, ok: true }]);
  } else {
    expect(result.failure).toMatch(/^(?:settings-(?:source|release)-mismatch|incomplete-settings-source|schedule-inventory-changed)$/);
  }
}, 180000);

it("refuses a substituted manifest after a successful download response and never retries it", async () => {
  await prepareGame();
  expect((await gameExercise("configure")).success).toBe(true);
  gameConfigs.get(managers[0])!["Minecraft.SpecificVersion"] = "26.4 (release)";
  expect((await gameExercise("install")).success).toBe(true);
  expect((await boot()).success).toBe(true);
  expect((await gameExercise("reload")).success).toBe(true);
  fault = "spec-storage-java-manifest";
  const preview = await cli([...checkAgain, "A", "--exercise", "manifest"]);
  expect(preview.success).toBe(true);
  expect(count("FileManagerPlugin/DownloadFileFromURL")).toBe(0);
  const before = calls.length;
  const report = await gameExercise("manifest");
  expect(report).toMatchObject({ success: false, failure: "release-manifest-mismatch",
    recheck: { stopped: true, persisted: true, worldVerified: true, gameVersion: "26.4" } });
  expect(report.checks.find((c: Call) => c.operation === "FileManagerPlugin/DownloadFileFromURL"))
    .toMatchObject({ acknowledged: true, confirmed: false, ok: false, scope: "lab-A" });
  expect(JSON.stringify(report)).not.toContain("piston-meta");
  expect(calls.slice(before).every(c => c.operation !== "FileManagerPlugin/TrashDirectory")).toBe(true);
  expect((await gameExercise("manifest")).failure).toBe("existing-lab-journal");
  expect(count("FileManagerPlugin/DownloadFileFromURL")).toBe(1);
}, 180000);

it.each(["ok", "pause-error"])("checks suspension and resumes even after a lost acknowledgement (%s)", async mode => {
  await installFixture();
  expect((await boot()).success).toBe(true);
  expect((await gameExercise("reload")).success).toBe(true);
  fault = "spec-storage-java-" + mode;
  const result = await gameExercise("pause");
  expect(result.success, result.failure).toBe(mode === "ok");
  expect(result.recheck).toMatchObject({ stopped: true, suspension: { initialIdle: true, resumed: true } });
  if (mode === "ok") expect(result.recheck.suspension.suspended).toBe(true);
  expect(count("Core/Suspend")).toBe(1);
  expect(count("Core/Resume")).toBe(1);
  expect(count("Core/Start")).toBe(2);
  expect(games.get(managers[0])!.state).toBe(0);
}, 180000);

it.each([["adsview", "ok"], ["adspause", "ok"], ["adsview", "lost"], ["adspause", "lost"],
  ["adsview", "noop"], ["adspause", "conflict"], ["adsview", "missing"], ["adspause", "silence"]])(
  "checks a reversible controller change on the selected idle manager (%s, %s)", async (step, mode) => {
    await installFixture();
    expect((await boot()).success).toBe(true);
    expect((await gameExercise("reload")).success).toBe(true);
    fault = "spec-storage-java-ads-" + mode;
    const first = managers[0];
    if (mode !== "missing") first.Suspended = false;
    const before = calls.length;
    const report = await gameExercise(step);
    const op = step === "adsview" ? "ADSModule/SetInstanceConfig" : "ADSModule/SetInstanceSuspended";
    const actions = calls.slice(before).filter(row => row.operation.startsWith("ADSModule/Set"));
    const valid = !["missing", "conflict"].includes(mode);
    expect(report.success, report.failure).toBe(mode === "ok");
    expect(report.recheck.stopped).toBe(true);
    expect(actions).toHaveLength(!valid ? 0 : step === "adsview" ? 1 : 2);
    expect(actions.every(row => row.operation === op && !row.id && row.params.InstanceName === first.InstanceName)).toBe(true);
    expect(report.managerAuthentication).toEqual((valid ? ["lab-A", "lab-A-after"] : ["lab-A"])
      .map(scope => ({ scope, signedIn: true, logout: "confirmed" })));
    if (valid) {
      const steps = calls.slice(before);
      const firstAction = steps.findIndex(c => c.operation === op);
      expect(steps.findIndex(c => c.operation === "Core/Logout" && c.id)).toBeLessThan(firstAction);
      expect(steps.slice(firstAction).filter(c => c.operation === "Core/Login" && c.id)).toHaveLength(1);
      expect(steps.filter(c => c.operation === "Core/SetConfig")).toHaveLength(step === "adsview" && mode !== "noop" ? 1 : 0);
    }
    if (mode === "ok") expect(report.recheck).toMatchObject({ originalsIntact: true, worldVerified: true,
      managerControl: { initial: true, changed: true, restored: true, reverified: true } });
    if (mode === "lost") expect(report.recheck.managerControl.restored).toBe(true);
    if (mode === "silence") {
      expect(report.recheck.managerControl.reverified).toBe(true);
      expect(report.recheck.managerControl.restored).toBeUndefined();
    }
    if (!valid) expect(report.failure).toBe("unverified-manager-state");
    if (mode === "noop") expect(report.failure).toBe("manager-change-unconfirmed");
    expect(first.Suspended).toBe(mode === "missing" ? undefined : false);
    expect(gameConfigs.get(first)?.["Minecraft.ViewDistance"]).toBe(4);
    expect(calls.slice(before).filter(c => c.id && c.id !== first.InstanceID)).toHaveLength(0);
    expect(count("Core/Start")).toBe(2);
    expect((await gameExercise(step)).failure).toBe("existing-lab-journal");
    expect(count(op)).toBe(actions.length);
  }, 180000);

it("recovers a changed view after the managed login was lost without repeating the controller action", async () => {
  await installFixture();
  expect((await boot()).success).toBe(true);
  expect((await gameExercise("reload")).success).toBe(true);
  const first = managers[0];
  first.Suspended = false;
  fault = "spec-storage-java-ads-invalidated";
  const prior = await gameExercise("adsview");
  expect(prior.success).toBe(false);
  expect(prior.managerAuthentication[0].logout).toBe("confirmed");
  expect(prior.managerAuthentication[1].logout).toBe("failed");
  expect(first.Running).toBe(true);
  expect(gameConfigs.get(first)?.["Minecraft.ViewDistance"]).toBe(5);
  const before = calls.length;
  fault = "spec-storage-java-ads-recovery";
  expect((await cli([...checkAgain, "A", "--exercise", "recoverview"])).success).toBe(true);
  const restored = await gameExercise("recoverview");
  expect(restored.success, restored.failure).toBe(true);
  expect(restored.recheck).toMatchObject({ started: false, stopped: true, worldVerified: true, originalsIntact: true,
    managerControl: { changed: true, restored: true, reverified: true } });
  expect(gameConfigs.get(first)?.["Minecraft.ViewDistance"]).toBe(4);
  expect(first.Running).toBe(false);
  expect(calls.slice(before).filter(row => /SetInstance|StartInstance|Core\/Start/.test(row.operation))).toHaveLength(0);
  expect(calls.slice(before).filter(row => row.operation === "Core/SetConfig")).toHaveLength(1);
  expect(count("ADSModule/SetInstanceConfig")).toBe(1);
  expect((await gameExercise("recoverview")).failure).toBe("existing-lab-journal");
}, 180000);

it("allows a second cycle preflight only after the original manager signed out and stopped without a restart request", async () => {
  const script = "../../../scripts/lib/amp-lab-recheck.mjs";
  const { priorCycle } = await import(script);
  const source = { sourceSHA256: "a".repeat(64), gameProof: { reload: "b".repeat(64) } };
  const controller = (operation: string) => ({ operation, scope: "controller", ok: true });
  const action = (name: string) => ({ ...controller("ADSModule/" + name), acknowledged: true, confirmed: true });
  const child = ["Core/Login", "Core/GetModuleInfo", "Core/GetAPISpec", "Core/GetStatus", "Core/GetTasks", "Core/GetUserList",
    "FileManagerPlugin/GetDirectoryListing", "FileManagerPlugin/ReadFileChunk", "FileManagerPlugin/CalculateFileMD5Sum", "Core/Logout"]
    .map(operation => ({ operation, scope: "lab-A", ok: true }));
  const checks = [...["Core/Login", "Core/GetModuleInfo", "Core/GetAPISpec", "ADSModule/GetInstance", "Core/GetTasks"].map(controller),
    action("StartInstance"), controller("ADSModule/ManageInstance"), ...child, controller("Core/GetTasks"),
    action("StopInstance"), controller("Core/Logout")];
  const events = ["start-requested", "manager-started", "persistence-verified", "originals-verified", "stop-requested", "manager-stopped"];
  const attempt = { success: false, requireFullCatalog: true, mode: "execute", failure: "lab-tasks-need-review",
    authentication: { scope: "controller", signedIn: true, logout: "confirmed" }, execution: { failed: 0, skipped: 0 },
    managerAuthentication: [{ scope: "lab-A", signedIn: true, logout: "confirmed" }], checks,
    recheck: { ...source, exercise: "cycle", slot: "A", started: true, stopped: true, persisted: true, originalsIntact: true,
      packageVerified: true, worldVerified: true } };
  function check(report: object, steps = events) {
    return priorCycle(source, "A", (key: string) => {
      expect(key).toBe("cycle-A");
      return { saved: JSON.stringify(report), history: [...steps.map(event => JSON.stringify({ event, slot: "A" })),
        JSON.stringify({ event: "result", report })].join("\n") };
    });
  }
  expect(check(attempt)).toBe(createHash("sha256").update(JSON.stringify(attempt)).digest("hex"));
  for (const invalid of [{ checks: [...checks, action("RestartInstance")] },
    { checks: checks.filter(c => c.scope !== "lab-A") }, { checks: checks.filter(c => c.operation !== "Core/GetTasks") },
    { recheck: { ...attempt.recheck, sourceSHA256: "d".repeat(64) } },
    { recheck: { ...attempt.recheck, previousCycle: "c".repeat(64) } }]) {
    expect(() => check({ ...attempt, ...invalid })).toThrow("existing-lab-journal");
  }
  expect(() => check(attempt, [...events, "manager-restart-requested"])).toThrow("existing-lab-journal");
});

it.each(["restart", "refusal", "nochange", "busy"])("verifies a single-manager restart separately from ordinary start and stop (%s)", async mode => {
  await installFixture();
  expect((await boot()).success).toBe(true);
  expect((await gameExercise("reload")).success).toBe(true);
  fault = "spec-storage-java-" + mode;
  const before = calls.length;
  const report = await gameExercise("cycle");
  expect(report.success, report.failure).toBe(mode === "restart" || mode === "busy");
  const work = calls.slice(before);
  expect(work.filter(c => c.operation === "ADSModule/RestartInstance")).toHaveLength(1);
  expect(work.filter(c => c.id && c.operation === "Core/Login")).toHaveLength(2);
  expect(report.managerAuthentication).toEqual(["lab-A", "lab-A-after"].map(scope => ({ scope, signedIn: true, logout: "confirmed" })));
  expect(report.recheck).toMatchObject({ stopped: true, originalsIntact: true, worldVerified: true });
  if (mode === "restart" || mode === "busy") expect(report.recheck.cycle).toMatchObject({ down: true, up: true, reverified: true });
  if (mode === "nochange") expect(report.failure).toBe("manager-restart-unobserved");
  expect(work.filter(c => c.id && c.id !== managers[0].InstanceID)).toHaveLength(0);
  expect(count("Core/Start")).toBe(2);
  expect((await gameExercise("cycle")).failure).toBe("existing-lab-journal");
}, 180000);

it("counts diagnostic fields on only the selected manager and omits private values", async () => {
  await installFixture();
  const before = calls.length;
  const report = await gameExercise("diagnostics");
  expect(report.success, report.failure).toBe(true);
  expect(report.recheck).toMatchObject({ diagnostics: { liveSettings: 1, text: 2, structured: 1 },
    persisted: true, originalsIntact: true, stopped: true });
  expect(calls.slice(before).filter(c => c.operation.includes("Diagnostics")).map(c => c.id)).toEqual(
    [managers[0].InstanceID, managers[0].InstanceID]);
  expect(count("Core/Start")).toBe(0);
  expect(JSON.stringify(report)).not.toContain("private");
}, compoundTimeout);

it.each(["ok", "missing", "player", "unknown"])("reports schedule inventory without exposing definitions (%s)", async mode => {
  fault = "spec-reads";
  expect((await cli([...templateRun, "--execute"])).success).toBe(true);
  const before = calls.length;
  fault = "spec-storage-schedule-" + mode;
  const result = await cli([...checkAgain, "A", "--exercise", "scheduleplan", "--execute"]);
  expect(result.recheck).toMatchObject({ started: true, persisted: true, stopped: true });
  expect(result.success, result.failure).toBe(mode === "ok");
  if (mode === "ok") {
    expect(result.recheck.schedulePlan).toMatchObject({ active: 0, configured: 1, attached: 1,
      counts: { PopulatedTriggers: 1, AvailableTriggers: 1, AvailableTasks: 1 } });
    expect(result.recheck.originalsIntact).toBe(true);
  }
  if (mode === "unknown") {
    expect(result.failure).toBe("incomplete-schedule-inventory");
    expect(result.recheck.schedulePlan.fields).toEqual({ Trigger: { Enabled: "null", Id: "string" } });
  }
  const actual = calls.slice(before).filter(call => call.id);
  expect(actual.some(call => call.operation === "Core/GetScheduleData")).toBe(mode !== "player");
  expect(actual.every(call => call.id === managers[0].InstanceID &&
    /\/(?:Get\w+|ReadFileChunk|Login|Logout)$/.test(call.operation))).toBe(true);
  expect(managers.every(m => !m.Running)).toBe(true);
}, compoundTimeout);

it.each(["unreported", "interval", "other", "duplicate"])("checks advertised schedule details without mutating triggers (%s)", async mode => {
  fault = "spec-reads";
  expect((await cli([...templateRun, "--execute"])).success).toBe(true);
  const before = calls.length;
  fault = "spec-storage-schedule-" + mode;
  const args = [...checkAgain, "A", "--exercise", "scheduleplan", "--checkpoint", "Read1", "--execute"];
  const result = await cli(args);
  expect(result.success, result.failure).toBe(mode === "unreported" || mode === "interval");
  expect(result.recheck).toMatchObject({ started: true, persisted: true, stopped: true });
  if (result.success) expect(result.recheck.schedulePlan).toMatchObject({ active: 0, unknown: 1, configured: 1,
    attached: 1, intervals: mode === "interval" ? 1 : 0, inspected: mode === "interval" ? 1 : 0 });
  const actual = calls.slice(before).filter(c => c.id);
  expect(actual.filter(c => c.operation === "Core/GetTimeIntervalTrigger")).toHaveLength(["interval", "other"].includes(mode) ? 1 : 0);
  expect(actual.every(call => call.id === managers[0].InstanceID &&
    /\/(?:Get\w+|ReadFileChunk|Login|Logout)$/.test(call.operation))).toBe(true);
  const after = calls.length;
  expect((await cli(args)).failure).toBe("existing-lab-journal");
  expect(calls).toHaveLength(after);
  expect(managers.every(m => !m.Running)).toBe(true);
}, compoundTimeout);

it.each(["runwait", "runstamp"])("keeps an unobserved manual wait out of live results, cleans up and rejects a replay (%s)", async exercise => {
  fault = "spec-reads";
  expect((await cli([...templateRun, "--execute"])).success).toBe(true);
  const stamp = exercise === "runstamp";
  fault = stamp ? "spec-storage-schedule-stamp" : "spec-storage-schedule-run";
  const args = [...checkAgain, "A", "--exercise", exercise, "--execute"];
  const result = await cli(args);
  expect(result).toMatchObject({ success: false, failure: stamp ? "missing-run-stamp" : "manual-wait-unconfirmed", recheck: {
    ...(stamp ? { runStamp: { enabled: true, accepted: true, emptyBefore: true, polls: 5 } } :
      { immediateWait: { acknowledged: true, polls: 7, identified: 0, idle: false } }),
    intervalTrial: { restored: true, deleted: true }, taskTrial: { added: 1, deleted: 1, empty: true }, stopped: true,
  } });
  expect(result.checks.filter((row: Call) => row.operation === "Core/RunEventTriggerImmediately"))
    .toMatchObject([{ ok: false, acknowledged: true, confirmed: false }]);
  expect(schedules.get(managers[0])?.restored()).toBe(true);
  expect(schedules.has(managers[1])).toBe(false);
  expect(managers.every(m => !m.Running)).toBe(true);
  const before = calls.length;
  expect((await cli(args)).failure).toBe("existing-lab-journal");
  expect(calls).toHaveLength(before);
}, compoundTimeout);

it("checks manager store availability and declared endpoints without a game connection", async () => {
  await installFixture();
  const start = calls.length;
  const resources = await gameExercise("resources");
  expect(resources.success, resources.failure).toBe(true);
  expect(resources.recheck.resources).toMatchObject({ stores: 1, usable: 1, summaries: 1, endpoints: 0,
    configured: false, published: false });
  expect(calls.slice(start).every(c => !c.id || /\/(?:Get\w+|Login|Logout|ReadFileChunk)$/.test(c.operation))).toBe(true);
  expect(JSON.stringify(resources)).not.toContain("25571");
}, compoundTimeout);

it.each(["ok", "many", "wrong", "empty"])("bounds the manager store query and verifies the selected entry (%s)", async scenario => {
  await installFixture();
  fault = "spec-storage-java-store-" + scenario;
  const before = calls.length;
  const result = await gameExercise("store");
  expect(result.success, result.failure).toBe(["ok", "empty"].includes(scenario));
  if (scenario === "ok") expect(result.recheck.store).toMatchObject({ provider: "Modrinth", available: 2, keys: 1, selections: 1,
    values: 1, categories: 1, entries: 1, hits: 1, entryVerified: true });
  if (scenario === "many") expect(result.failure).toBe("no-single-available-store");
  if (scenario === "wrong") expect(result.failure).toBe("store-entry-unconfirmed");
  expect(result.recheck.stopped).toBe(true);
  const queries = calls.slice(before).filter(c => c.operation.startsWith("StorePlugin/"));
  expect(queries.length).toBe(scenario === "many" ? 1 : scenario === "empty" ? 5 : 8);
  expect(queries.every(c => c.id && /^StorePlugin\/(Get|Search)/.test(c.operation))).toBe(true);
  expect(JSON.stringify(result)).not.toContain("fixture-project");
  expect(count("Core/Start")).toBe(0);
}, compoundTimeout);

it.each(["ok", "noop", "other", "saved", "race", "blank", "lost", "restore", "unsafe"])(
  "only reverses the selected manager's own initially empty store preference (%s)", async mode => {
    fault = "spec-reads";
    expect((await cli([...templateRun, "--execute"])).success).toBe(true);
    fault = "spec-storage-java-store-filter-" + mode;
    const previous = calls.length;
    const result = await gameExercise("storefilters");
    expect(result.success, result.failure).toBe(mode === "ok");
    expect(result.recheck).toMatchObject({ started: true, stopped: true, persisted: true });
    const actual = calls.slice(previous).filter(c => c.id);
    expect(actual.every(c => c.id === managers[0].InstanceID &&
      (/\/(?:Get\w+|ReadFileChunk|Login|Logout)$/.test(c.operation) || c.operation === "StorePlugin/SetStoreFilterSelections"))).toBe(true);
    const writes = actual.filter(c => c.operation === "StorePlugin/SetStoreFilterSelections");
    const total = ["ok", "lost", "restore"].includes(mode) ? 2 : ["noop", "other"].includes(mode) ? 1 : 0;
    expect(writes).toHaveLength(total);
    if (total) expect(writes[0].params).toEqual({ StoreName: "modrinth", Filters: { version: user } });
    if (total === 2) expect(writes[1].params).toEqual({ StoreName: "modrinth", Filters: {} });
    if (mode === "ok") {
      expect(result.recheck).toMatchObject({ originalsIntact: true, storeFilter: {
        provider: "Modrinth", available: 2, keys: 1, values: 1, empty: true, changed: true, restored: true,
      } });
      const checked = result.checks.filter((c: Call) => c.operation === "StorePlugin/SetStoreFilterSelections");
      expect(checked).toMatchObject([0, 1].map(() => ({ ok: true, confirmed: true, acknowledged: true })));
    }
    if (mode === "lost") expect(result.recheck.storeFilter.restored).toBe(true);
    if (["saved", "race", "other"].includes(mode)) expect(storeState.get(managers[0])).toEqual({ version: password });
    if (["ok", "lost", "noop"].includes(mode)) expect(storeState.get(managers[0]) ?? {}).toEqual({});
    expect(managers.every(m => !m.Running)).toBe(true);
  }, compoundTimeout);

it.each(["A", "B", "changed", "missing"])("checks only the journal-bound manager through MCP (%s)", async mode => {
  const slot = mode === "B" ? "B" : "A";
  const args = [...batch, "--service-login", "--recheck", slot, "--require-full-catalog", "--observe", "--mcp"];
  if (mode === "missing") {
    for (const extra of [[], ["--managed-login"], ["--execute"], ["--save-report"]]) {
      expect((await cli([...args, ...extra])).success).toBe(false);
    }
    expect((await cli([...batch, "--mcp"])).failure).toBe("invalid-observation-options");
    expect(calls).toHaveLength(0);
    return;
  }
  fault = "spec-reads";
  expect((await cli([...templateRun, "--execute"])).success).toBe(true);
  const start = calls.length;
  const history = fs.readFileSync(journal);
  const before = fs.readdirSync(root, { recursive: true }).sort();
  if (mode === "changed") fault = "spec-storage-wrong-detail";
  const result = await cli(args);
  const observed = calls.slice(start);
  expect(observed.map(row => row.operation)).toEqual([
    "Core/Login", "Core/GetModuleInfo", "Core/GetAPISpec", "ADSModule/GetInstance", "Core/Logout",
  ]);
  expect(observed[3].params).toEqual({ InstanceId: managers[slot === "A" ? 0 : 1].InstanceID });
  expect(observed.every(call => !call.id)).toBe(true);
  expect(result.authentication.logout).toBe("confirmed");
  if (mode === "changed") {
    expect(result).toMatchObject({ success: false, failure: "lab-detail-mismatch" });
    expect(result.observation).toBeUndefined();
  } else {
    expect(result).toMatchObject({ success: true, observation: { mcp: { catalog: true, preview: true, identity: true } } });
    expect(result.observation.managerRunning).toBeUndefined();
  }
  for (const item of managers) {
    expect(JSON.stringify(result)).not.toContain(item.InstanceID);
    expect(item.Running).toBe(false);
  }
  expect(fs.readFileSync(journal)).toEqual(history);
  expect(fs.readdirSync(root, { recursive: true }).sort()).toEqual(before);
}, compoundTimeout);

it("observes a boot independently without changing a running manager or opening a second game", async () => {
  await installFixture();
  const args = [...batch, "--recheck", "A", "--require-full-catalog", "--observe"];
  const history = fs.readFileSync(journal);
  const first = managers[0];
  first.Running = true;
  first.Suspended = false;
  games.set(first, { state: 80, accepted: true, existing: false, lines: [] });
  const start = calls.length;
  const account = await cli(args);
  expect(account).toMatchObject({ success: true, observation: { managerRunning: true, suspended: false, game: "Undefined" } });
  expect(calls.slice(start).every(row => !row.id)).toBe(true);
  const status = await cli([...args, "--managed-login"]);
  expect(status).toMatchObject({ success: true, observation: { direct: "AwaitingUserInput", tasks: 0, startup: {
    agreement: true, world: false, properties: false, hasReason: false } } });
  expect(calls.slice(start).every(row => /\/(?:Get\w+|Login|Logout|ManageInstance|ReadFileChunk)$/.test(row.operation))).toBe(true);
  expect(first.Running).toBe(true);
  expect(fs.readFileSync(journal)).toEqual(history);
  const end = calls.length;
  for (const extra of [["--execute"], ["--exercise", "install"], ["--save-report"]]) {
    expect((await cli([...args, ...extra])).failure).toBe("invalid-observation-options");
  }
  expect(calls.length).toBe(end);
}, compoundTimeout);

it("requires first-boot authorization and verifies a saved scoreboard value across both restarts", async () => {
  await installFixture();
  const before = calls.length;
  expect((await gameExercise("boot")).failure).toBe("explicit-minecraft-agreement-required");
  expect((await cli([...checkAgain, "A", "--exercise", "reload", "--accept-minecraft-eula"])).failure)
    .toBe("explicit-minecraft-agreement-required");
  expect(calls.length).toBe(before);
  const first = await boot();
  expect(first.success, first.failure).toBe(true);
  expect(first.recheck).toMatchObject({ agreementAccepted: true, gameReady: true, allowlistEnforced: true, allowlistEnabled: true,
    worldVerified: true, eulaFile: true, scoreSet: true, scoreRead: true, flushed: true, gameStopped: true,
    originalsIntact: true, stopped: true });
  expect((await boot()).failure).toBe("existing-lab-journal");
  const next = await gameExercise("reload");
  expect(next.success, next.failure).toBe(true);
  expect(next.recheck).toMatchObject({ existingWorld: true, gameReady: true, restarted: true, scoreReloaded: true,
    scoreAfterRestart: true, gameStopped: true, worldVerified: true, stopped: true });
  expect(count("Core/Start")).toBe(2);
  expect(count("MinecraftModule/AcceptEULA")).toBe(1);
  expect(count("Core/Restart")).toBe(1);
  expect(count("Core/Stop")).toBe(2);
  expect(count("Core/SendConsoleMessage")).toBe(6);
  expect(JSON.stringify([first, next])).not.toContain("AmpProbe");
  expect(managers.every(m => !m.Running)).toBe(true);
}, 180000);

it.each(["existing", "checksum", "noeula", "offline", "crash", "corrupt"])("refuses an unverified first boot and stops its own game (%s)", async reason => {
  await installFixture();
  fault = "spec-storage-java-" + reason;
  const run = await boot();
  expect(run.success).toBe(false);
  const started = !["existing", "checksum", "noeula"].includes(reason);
  expect(count("Core/Start")).toBe(started ? 1 : 0);
  expect(count("Core/Stop")).toBe(started ? 1 : 0);
  expect(count("MinecraftModule/AcceptEULA")).toBe(started || reason === "noeula" ? 1 : 0);
  expect(count("Core/Kill")).toBe(0);
  expect(count("Core/Restart")).toBe(0);
  expect(managers.every(m => !m.Running)).toBe(true);
}, 180000);

it("keeps a confirmed EULA through a verified startup timeout without resubmitting acceptance", async () => {
  await installFixture();
  const sample = await boot();
  expect(sample.success, sample.failure).toBe(true);
  const saved = path.join(root, "lab-reports", "TRIAL1.boot-A.json");
  const history = path.join(root, "lab", "pair-TRIAL1.boot-A.jsonl");
  const report = timedOutBoot(JSON.parse(fs.readFileSync(saved, "utf8")));
  const events = ["start-requested", "manager-started", "persistence-verified", "game-start-requested",
    "agreement-requested", "agreement-accepted", "game-stop-requested", "game-stopped", "stop-requested", "manager-stopped"];
  const write = () => {
    fs.writeFileSync(saved, JSON.stringify(report));
    fs.writeFileSync(history, [...events.map(event => JSON.stringify({ event, slot: "A" })),
      JSON.stringify({ event: "result", report })].join("\n") + "\n");
  };
  games.set(managers[0], { state: 0, accepted: true, existing: false, lines: [] });
  report.recheck.startStates.push("Ready");
  write();
  expect((await boot()).failure).toBe("existing-lab-journal");
  report.recheck.startStates.pop();
  write();
  checkRejectedControllerCalls(root, "boot");
  const next = await boot();
  expect(next.success, next.failure).toBe(true);
  expect(next.recheck).toMatchObject({ agreementRetained: true, gameReady: true, gameStopped: true, worldVerified: true });
  expect(count("MinecraftModule/AcceptEULA")).toBe(1);
  expect((await boot()).failure).toBe("existing-lab-journal");
  expect((await gameExercise("reload")).success).toBe(true);
}, 180000);

const transfers = ["resumepart", "exclusion", "zipfolder"];
async function runTransfers(slots: string[]) {
  const proof: string[] = [];
  for (const slot of slots) {
    for (const step of transfers) {
      fault = step === "resumepart" ? "spec-storage-resume" :
        step === "exclusion" && slot === "B" ? "spec-storage-exclusion-flag" : "spec-storage";
      const run = await cli([...checkAgain, slot, "--exercise", step, "--execute"]);
      expect(run.success, step + " " + run.failure).toBe(true);
      proof.push(step + "-" + slot);
    }
  }
  fault = "spec-storage";
  return proof;
}

// The offline peer cannot serve Mojang's actual release document. Model
// its receipt in this temporary Trial1 fixture. The transfer itself has
// separate byte-level tests and rejects a changed file through the CLI.
function manifestFixture(slot: string, settings: string) {
  const report = JSON.parse(settings);
  const scope = "lab-" + slot;
  const checks = report.checks as { scope: string; operation: string }[];
  const first = checks.findIndex(c => c.scope === scope && c.operation === "Core/GetSettingsSpec");
  const last = checks.map(c => c.scope === scope && c.operation).lastIndexOf("Core/GetScheduleData");
  expect(first).toBeGreaterThan(0);
  expect(last).toBeGreaterThan(first);
  const row = (operation: string, verified = false) => ({ scope, operation, ok: true,
    ...(verified ? { acknowledged: true, confirmed: true } : {}) });
  const list = row("FileManagerPlugin/GetDirectoryListing");
  const read = row("FileManagerPlugin/ReadFileChunk");
  const status = [row("Core/GetStatus"), row("Core/GetTasks")];
  const idle = [...status, row("Core/GetUserList")];
  checks.splice(first, last - first + 1, ...idle, list, row("FileManagerPlugin/CreateDirectory", true), list, list,
    ...idle, list, list, row("FileManagerPlugin/DownloadFileFromURL", true), ...status, ...status, list, list, read,
    ...idle, list, list, read, row("FileManagerPlugin/TrashDirectory", true), list);
  delete report.recheck.settingsCache;
  report.recheck.exercise = "manifest";
  report.recheck.manifest = { bytes: 47942, digest: "aecd9e63fe0361b934a76b5e41332ef571c2e2977ee68fdc9f4cbb79b5a37c76",
    polls: 2, verified: true, rechecked: true, trashed: true };
  const steps = ["start-requested", "manager-started", "persistence-verified", "release-folder-requested",
    "release-download-requested", "release-download-verified", "release-trash-requested", "release-folder-trashed",
    "originals-verified", "stop-requested", "manager-stopped"];
  const events = [...steps.map(event => ({ event, slot })), { event: "result", report }];
  return { report: JSON.stringify(report), trace: events.map(e => JSON.stringify(e)).join("\n") + "\n" };
}

it("checks ordered game receipts for both slots and rejects missing saves or unconfirmed launches", async () => {
  fault = "spec-reads";
  expect((await cli([...templateRun, "--execute"])).success).toBe(true);
  const slots = ["A", "B"];
  for (const slot of slots) expect((await cli([...checkAgain, slot, "--execute"])).success).toBe(true);
  fault = "spec-storage";
  for (const slot of slots) {
    for (const step of ["archive", "backup", "inventory", "chunks", "inspect", "restore", "sticky"]) {
      const label = ["inspect", "restore", "sticky"].includes(step) ? ["--checkpoint", "Safe1"] : [];
      const result = await cli([...checkAgain, slot, "--exercise", step, ...label, "--execute"]);
      expect(result.success, step + " " + result.failure).toBe(true);
    }
  }
  await runTransfers(slots);
  fault = "spec-storage-java";
  const file = (label: string) => path.join(root, "lab-reports", "TRIAL1." + label + ".json");
  const readReceipt = (stage: string) => JSON.parse(fs.readFileSync(file(stage), "utf8"));
  checkCompletion(root);
  checkRestoreSources(root);
  checkPairReceipts(readReceipt);
  const reports: string[] = [];
  for (const slot of slots) {
    for (const step of ["gameplan", "gameconfig", "configure", "install", "boot", "reload"]) {
      if (step === "install") gameConfigs.get(managers[slots.indexOf(slot)])!["Minecraft.SpecificVersion"] = "26.4 (release)";
      const run = await cli([...checkAgain, slot, "--exercise", step, "--execute", ...(step === "boot" ? ["--accept-minecraft-eula"] : [])]);
      expect(run.success, step + " " + run.failure).toBe(true);
      reports.push(step + "-" + slot);
    }
  }
  const review = (list = reports, extra: string[] = [], worlds: string[] = [], service: string[] = []) => runReview(["--verify-pair", file("execute"),
    ...slots.flatMap(slot => ["--verify-recheck", file("recheck-" + slot)]),
    ...list.flatMap(label => ["--verify-game", file(label)]), ...extra.flatMap(label => ["--verify-resources", file(label)]),
    ...worlds.flatMap(label => ["--verify-world", file(label)]),
    ...service.flatMap(label => ["--verify-maintenance", file(label)])]);
  const valid = await review(reports.slice().reverse());
  expect(valid.stdout, valid.stderr).toContain("managerReview");
  expect(JSON.parse(valid.stdout).managerReview).toMatchObject({ gameVerified: true, earlierAgreements: [], succeededOnBoth: 39,
    matchesSelectedStages: true, matchesRecordedSuccesses: false, storageVerified: false });
  expect(valid.status).toBe(0);
  for (const value of [password, session, "AmpProbe", "MMLab", "gameProof"]) expect(valid.stdout).not.toContain(value);
  expect((await review(reports.slice(1))).status).toBe(1);
  expect((await review([...reports.slice(1), "gameplan-B"])).status).toBe(1);
  fault = "spec-storage-java-store-pair";
  const resources: string[] = [];
  for (const slot of slots) {
    for (const step of ["resources", "store"]) {
      const run = await cli([...checkAgain, slot, "--exercise", step, "--execute"]);
      expect(run.success, run.failure).toBe(true);
      resources.push(step + "-" + slot);
    }
  }
  const combined = await review(reports, resources);
  expect(combined.status, combined.stderr).toBe(0);
  expect(JSON.parse(combined.stdout).managerReview).toMatchObject({ gameVerified: true, resourcesVerified: true,
    succeededOnBoth: 48, matchesSelectedStages: true, matchesRecordedSuccesses: false });
  expect((await review(reports, resources.slice(1))).status).toBe(1);
  expect((await review(reports, ["resources-B", ...resources.slice(1)])).stdout).toBe("");
  for (const issue of ["port", "source", "entry", "unverified", "different", "foreign", "unchecked"]) {
    const selected = file(issue === "port" ? "resources-B" : "store-B");
    const original = fs.readFileSync(selected, "utf8");
    const changed = JSON.parse(original);
    const entry = changed.checks.find((c: Call) => c.operation === "StorePlugin/GetStoreEntry");
    if (issue === "port") changed.recheck.resources.matchedPort = false;
    if (issue === "source") changed.recheck.sourceSHA256 = "0".repeat(64);
    if (issue === "entry") changed.recheck.store.entryVerified = false;
    if (issue === "unverified") delete entry.confirmed;
    if (issue === "different") entry.operation = "Core/Stop";
    if (issue === "foreign") changed.recheck.slot = "A";
    if (issue === "unchecked") changed.recheck.originalsIntact = false;
    fs.writeFileSync(selected, JSON.stringify(changed));
    expect((await review(reports, resources)).stdout, issue).toBe("");
    fs.writeFileSync(selected, original);
  }
  const roundtrip = [];
  for (const slot of slots) {
    for (const step of ["worldplan", "snapshot", "stageworld", "playback"]) {
      const run = await cli([...checkAgain, slot, "--exercise", step, "--execute"]);
      expect(run.success, step + " " + run.failure).toBe(true);
      roundtrip.push(step + "-" + slot);
    }
  }
  const recovery = await review(reports, resources, roundtrip);
  expect(recovery.status, recovery.stderr).toBe(0);
  expect(JSON.parse(recovery.stdout).managerReview).toMatchObject({ gameVerified: true, recoveryVerified: true,
    resourcesVerified: true, matchesSelectedStages: true });
  expect(recovery.stdout).not.toContain("mm-stage-");
  checkGameReceipts(readReceipt);
  expect((await review(reports, resources, roundtrip.slice(1))).status).toBe(1);
  expect((await review(reports, resources, roundtrip.map(label => label === "snapshot-B" ? "snapshot-A" : label))).stdout).toBe("");
  for (const issue of ["hash", "missing", "rollback", "score", "extra", "swapped"]) {
    const name = file(issue === "missing" ? "stageworld-A" : "playback-A");
    const original = fs.readFileSync(name, "utf8");
    const changed = JSON.parse(original);
    if (issue === "hash") changed.recheck.gameProof.snapshot = "0".repeat(64);
    if (issue === "missing") changed.recheck.uploadVerified = false;
    if (issue === "rollback") changed.recheck.originalWorldIntact = false;
    if (issue === "score") changed.recheck.restoredScoreVerified = false;
    if (issue === "extra") changed.checks.find((c: Call) => c.operation === "FileManagerPlugin/RenameDirectory").confirmed = false;
    if (issue === "swapped") changed.recheck.slot = "B";
    fs.writeFileSync(name, JSON.stringify(changed));
    expect((await review(reports, resources, roundtrip)).stdout, issue).toBe("");
    fs.writeFileSync(name, original);
  }
  const service = [];
  for (const slot of slots) {
    for (const step of ["diagnostics", "versions", "pause"]) {
      const run = await cli([...checkAgain, slot, "--exercise", step, "--execute"]);
      const failed = run.checks.filter((c: { ok: boolean }) => !c.ok).map((c: Call) => c.operation);
      expect(run.success, [step, slot, run.failure, ...failed].join(" ")).toBe(true);
      service.push(step + "-" + slot);
    }
  }
  const checked = await review(reports, resources, roundtrip, service);
  expect(checked.status, checked.stderr).toBe(0);
  expect(JSON.parse(checked.stdout).managerReview).toMatchObject({ gameVerified: true, recoveryVerified: true,
    resourcesVerified: true, maintenanceVerified: true, matchesSelectedStages: true });
  expect((await review(reports, resources, roundtrip, service.slice(1))).status).toBe(1);
  for (const issue of ["settings", "release", "resume", "call"]) {
    const name = file(issue === "settings" ? "diagnostics-A" : issue === "release" ? "versions-B" : "pause-B");
    const original = fs.readFileSync(name, "utf8");
    const changed = JSON.parse(original);
    if (issue === "settings") changed.recheck.diagnostics.liveSettings = 0;
    if (issue === "release") changed.recheck.versionRetained = false;
    if (issue === "resume") changed.recheck.suspension.resumed = false;
    if (issue === "call") changed.checks.find((c: Call) => c.operation === "Core/Resume").confirmed = false;
    fs.writeFileSync(name, JSON.stringify(changed));
    expect((await review(reports, resources, roundtrip, service)).stdout, issue).toBe("");
    fs.writeFileSync(name, original);
  }
  const rawReview = (...args: string[]) => runReview(["--verify-lab", "Trial1", "--checkpoint", "Safe1", ...args], { ...process.env, AMP_STATE_DIR: root, AMP_API_URL: origin });
  const offline = (...args: string[]) => rawReview("--verify-player", "--verify-history", "--history-checkpoint", "Data1", "--verify-immediate", "--verify-audit", "--verify-folders", "--verify-events", "--verify-intervals", "--verify-tasks", "--verify-exits", "--verify-files", "--verify-settings", "--schedule-checkpoint", "Read1", ...args);
  const prior = await rawReview();
  expect(prior.status).toBe(1);
  expect(JSON.parse(prior.stdout).managerReview).toMatchObject({ succeededOnBoth: 68,
    matchesRecordedSuccesses: false, matchesSelectedStages: true, missingSuccesses: [
      "AnalyticsPlugin/GetUserDetails", "Core/AddEventTrigger", "Core/AddIntervalTrigger", "Core/AddTask", "Core/ChangeTaskOrder", "Core/CurrentSessionHasPermission", "Core/DeleteTask",
      "Core/DeleteTrigger", "Core/EditIntervalTrigger", "Core/EditTask", "Core/GetAuditLogEntries", "Core/GetTimeIntervalTrigger", "Core/GetUserInfo", "Core/Kill",
      "Core/RefreshSettingsSourceCache", "Core/RunEventTriggerImmediately", "Core/SetTriggerEnabled", "FileManagerPlugin/DownloadFileFromURL", "FileManagerPlugin/UploadFolder",
      "LocalFileBackupPlugin/DeleteLocalBackup", "StorePlugin/SetStoreFilterSelections"] });
  for (const slot of slots) {
    expect((await offline()).status).toBe(1);
    for (const [step, scenario] of [["emptyplayer", "empty-player"], ["emptyhistory", "empty-history"], ["auditwindow", "audit"], ["intervaltrial", "schedule-write"], ["taskplace", "schedule-write"],
      ["emptystamp", "schedule-write"],
      ["eventempty", "schedule-event"], ["eventreturn", "schedule-event"], ["folderbase64", "folder"],
      ["settingscache", "java-cache-ok"], ["scheduleplan", "schedule-interval"],
      ["storefilters", "java-store-filter-ok"]]) {
      fault = "spec-storage-" + scenario;
      const stage = await cli([...checkAgain, slot, "--exercise", step,
        ...(step === "scheduleplan" ? ["--checkpoint", "Read1"] : step === "emptyhistory" ? ["--checkpoint", "Data1"] : []), "--execute"]);
      expect(stage.success, step + " " + stage.failure).toBe(true);
    }
    const args = [...checkAgain, slot, "--checkpoint", "Safe1", "--exercise"];
    fault = "spec-storage-java-copy";
    const start = calls.length;
    expect((await cli([...args, "backupcopy"])).failure).toBe("unverified-capacity-report");
    expect(calls).toHaveLength(start);
    const inspection = await cli([...args, "backupspace", "--execute"]);
    expect(inspection.success, inspection.failure).toBe(true);
    const tested = await cli([...args, "backupcopy", "--execute"]);
    expect(tested.success, tested.failure).toBe(true);
    expect(tested.recheck.temporaryBackup).toMatchObject({ created: true, deleted: true, retained: true });
    const after = calls.length;
    expect((await cli([...args, "backupcopy", "--execute"])).failure).toBe("existing-lab-journal");
    expect(calls).toHaveLength(after);
    expect((await offline()).stdout).toBe("");
    const fixture = manifestFixture(slot, fs.readFileSync(file("settingscache-" + slot), "utf8"));
    fs.writeFileSync(file("manifest-" + slot), fixture.report, { flag: "wx" });
    fs.writeFileSync(path.join(root, "lab", "pair-TRIAL1.manifest-" + slot + ".jsonl"), fixture.trace, { flag: "wx" });
  }
  for (const slot of slots) {
    expect((await offline()).status).toBe(1);
    fault = "spec-storage-java-forceexit-" + slot;
    const run = await cli([...checkAgain, slot, "--exercise", "forceexit", "--execute"]);
    expect(run.success, run.failure).toBe(true);
    expect(run.recheck.forcedExit.confirmed).toBe(true);
  }
  for (const slot of slots) {
    expect((await offline("--verify-sleep")).status).toBe(1);
    fault = "spec-storage-java-sleepcycle-" + slot;
    const run = await cli([...checkAgain, slot, "--exercise", "sleepcycle", "--execute"]);
    expect(run.success, run.failure).toBe(true);
    expect(run.recheck.manualSleep.closed).toBe(true);
  }
  checkStorageReceipts(readReceipt);
  await checkBatchFiles(root, origin);
  const withSleep = await offline("--verify-sleep");
  expect(withSleep.status, withSleep.stderr).toBe(1);
  expect(JSON.parse(withSleep.stdout)).toMatchObject({
    labReview: { reports: 87, journals: 87 },
    managerReview: { sleepVerified: true, exitsVerified: true, succeededOnBoth: 90, newSuccesses: ["Core/Sleep"] },
  });
  for (const slot of slots) {
    expect((await offline("--verify-score")).status).toBe(1);
    fault = "spec-storage-java-scorepulse-" + slot;
    const args = [...checkAgain, slot, "--exercise", "scorepulse", "--execute"];
    const before = calls.length;
    const run = await cli(args);
    expect(run.success, run.failure).toBe(true);
    expect(run.recheck).toMatchObject({ slot, playedCopyHeld: true, originalWorldIntact: true, gameStopped: true, stopped: true,
      scheduledScore: { owned: true, drained: true, polls: 1, matched: true, confirmed: true, deleted: true },
      intervalTrial: { disabled: true, restored: true } });
    const manager = managers[slot === "A" ? 0 : 1];
    expect(scoreSchedules.get(manager)?.restored()).toBe(true);
    expect(calls.slice(before).filter(c => c.operation === "Core/RunEventTriggerImmediately")).toHaveLength(1);
    expect(calls.slice(before).some(c => c.operation === "Core/SendConsoleMessage")).toBe(false);
    const after = calls.length;
    expect((await cli(args)).failure).toBe("existing-lab-journal");
    expect(calls).toHaveLength(after);
  }
  const withScore = await offline("--verify-score");
  expect(withScore.status, withScore.stderr).toBe(0);
  expect(JSON.parse(withScore.stdout)).toMatchObject({
    labReview: { reports: 87, journals: 87 },
    managerReview: { immediateVerified: true, scoreVerified: true, succeededOnBoth: 89, newSuccesses: [] },
  });
  for (const slot of slots) {
    expect((await offline("--verify-integrity")).status).toBe(1);
    fault = "spec-storage-java-integrity-" + slot;
    const args = [...checkAgain, slot, "--checkpoint", "Safe1", "--exercise", "integrity"];
    const at = calls.length;
    expect((await cli(args)).success).toBe(true);
    expect(calls.slice(at).every(c => !c.id)).toBe(true);
    const run = await cli([...args, "--execute"]);
    expect(run.success, "integrity " + run.failure).toBe(true);
    expect(run.recheck).toMatchObject({ slot, originalsIntact: true, stopped: true, portChecks: [false, false],
      integrity: { matched: true, backupMatched: true, idle: true, content: expect.stringMatching(/^[a-f0-9]{64}$/) } });
    const manager = managers[slot === "A" ? 0 : 1];
    expect(calls.slice(at).every(c => !c.id || c.id === manager.InstanceID &&
      /\/(?:Login|Logout|Get\w+|ReadFileChunk|CalculateFileMD5Sum)$/.test(c.operation))).toBe(true);
    const end = calls.length;
    expect((await cli([...args, "--execute"])).failure).toBe("existing-lab-journal");
    expect(calls).toHaveLength(end);
  }
  const withIntegrity = await offline("--verify-integrity");
  expect(withIntegrity.status, withIntegrity.stderr).toBe(0);
  expect(JSON.parse(withIntegrity.stdout)).toMatchObject({
    labReview: { reports: 87, journals: 87 },
    managerReview: { integrityVerified: true, exitsVerified: true, succeededOnBoth: 89, newSuccesses: [] },
  });
  const withoutExits = await rawReview("--verify-player", "--verify-history", "--history-checkpoint", "Data1", "--verify-immediate", "--verify-audit", "--verify-folders", "--verify-events", "--verify-intervals", "--verify-tasks", "--verify-settings", "--schedule-checkpoint", "Read1", "--verify-files");
  expect(withoutExits.status, withoutExits.stderr).toBe(1);
  expect(JSON.parse(withoutExits.stdout)).toMatchObject({
    labReview: { reports: 83, journals: 83 },
    managerReview: { succeededOnBoth: 88, missingSuccesses: ["Core/Kill"], matchesSelectedStages: true },
  });
  fault = "spec-storage-java";
  expect((await rawReview("--verify-settings")).status).toBe(1);
  expect((await rawReview("--verify-settings", "--schedule-checkpoint", "Other")).status).toBe(1);
  const before = calls.length;
  const snapshot = () => ["lab", "lab-reports", "lab-recovery"].flatMap(folder =>
    fs.readdirSync(path.join(root, folder)).map(name => {
      const entry = path.join(root, folder, name);
      return [name, fs.statSync(entry).mtimeMs, createHash("sha256").update(fs.readFileSync(entry)).digest("hex")];
    }));
  const untouched = snapshot();
  const batchReview = await offline();
  expect(batchReview.status, batchReview.stderr).toBe(0);
  const result = JSON.parse(batchReview.stdout);
  expect(result.labReview).toMatchObject({ reports: 85, journals: 85, archives: [{ slot: "A" }, { slot: "B" }] });
  expect(result.managerReview).toMatchObject({ succeededOnBoth: 89, exitsVerified: true, filesVerified: true, transfersVerified: true, matchesRecordedSuccesses: true, storageVerified: true, backupPinsVerified: true,
    resourcesVerified: true, maintenanceVerified: true, recoveryVerified: true, gameVerified: true });
  expect(result.managerReview.settingsVerified).toBe(true);
  expect(result.managerReview.playerVerified).toBe(true);
  expect(result.managerReview.historyVerified).toBe(true);
  expect(result.managerReview.auditVerified).toBe(true);
  expect(result.managerReview.intervalsVerified).toBe(true);
  expect(result.managerReview.tasksVerified).toBe(true);
  expect(result.managerReview.immediateVerified).toBe(true);
  expect(result.managerReview.scoreVerified).toBeUndefined();
  expect(result.managerReview.eventsVerified).toBe(true);
  expect(result.managerReview.foldersVerified).toBe(true);
  expect(managers.every(m => eventSchedules.get(m)?.restored())).toBe(true);
  expect(managers.every(m => schedules.get(m)?.restored())).toBe(true);
  expect(result.labReview.archives.every((row: { files: number }) => row.files > 0)).toBe(true);
  for (const hidden of [root, "TRIAL1", "Safe1", "archivePath", "MMLab", password, session]) {
    expect(batchReview.stdout + batchReview.stderr).not.toContain(hidden);
  }
  expect((await offline("--require-live-minecraft")).status).toBe(1);
  expect((await offline("--require-live-controller")).status).toBe(1);
  expect((await offline("--verify-pair", file("execute"))).status).toBe(1);
  expect(snapshot()).toEqual(untouched);
  for (const [step, issue] of [
    ["integrity-A", "integrity-content"], ["integrity-B", "integrity-snapshot"], ["integrity-A", "integrity-size"],
    ["integrity-B", "integrity-port"], ["integrity-A", "integrity-guard"], ["integrity-B", "integrity-backup"],
    ["integrity-B", "integrity-restore"], ["integrity-A", "integrity-proof"], ["integrity-B", "integrity-read"],
    ["integrity-B", "integrity-trace"], ["integrity-A", "integrity-write"], ["integrity-A", "integrity-idle"],
    ["sleepcycle-A", "sleep-setting"], ["sleepcycle-B", "sleep-restored"], ["sleepcycle-A", "sleep-final-read"],
    ["sleepcycle-A", "sleep-port"], ["sleepcycle-B", "sleep-swap"], ["sleepcycle-A", "sleep-proof"],
    ["sleepcycle-A", "sleep-ack"], ["sleepcycle-B", "sleep-state"], ["sleepcycle-A", "sleep-guard"],
    ["sleepcycle-B", "sleep-stop"], ["sleepcycle-B", "sleep-trace"], ["sleepcycle-A", "sleep-reads"],
    ["forceexit-A", "exit-order"], ["forceexit-A", "exit-ack"], ["forceexit-A", "exit-idle"], ["forceexit-A", "exit-before"],
    ["forceexit-B", "exit-after"], ["forceexit-B", "exit-proof"], ["forceexit-A", "exit-guard"], ["forceexit-B", "exit-action"],
    ["forceexit-B", "exit-restored"], ["forceexit-B", "exit-polls"], ["forceexit-B", "exit-scope"],
    ["manifest-A", "digest"], ["manifest-B", "folder"], ["manifest-A", "polls"],
    ["backupcopy-A", "target"], ["backupcopy-B", "permission"], ["backupcopy-B", "chain"],
    ["backupcopy-B", "sequence"], ["backupspace-A", "limit"], ["backupspace-B", "fingerprint"],
    ["settingscache-A", "world"], ["settingscache-B", "setting-count"], ["settingscache-B", "game"],
    ["emptyplayer-B", "player-count"], ["emptyplayer-A", "player-trace"],
    ["emptyhistory-A-DATA1", "history-null"], ["emptyhistory-B-DATA1", "history-marker"],
    ["auditwindow-A", "audit-count"], ["auditwindow-B", "audit-call"],
    ["folderbase64-B", "folder-verify"], ["folderbase64-A", "folder-read"],
    ["eventreturn-B", "event-receipt"], ["eventreturn-A", "event-digest"], ["eventempty-A", "event-other"],
    ["intervaltrial-A", "bad-toggle"], ["taskplace-B", "bad-order"],
    ["emptystamp-A", "run-stale"], ["emptystamp-B", "run-ack"], ["emptystamp-B", "run-trace"],
    ["scheduleplan-B-READ1", "inventory"], ["scheduleplan-A-READ1", "confirmed"], ["scheduleplan-A-READ1", "omitted"],
    ["storefilters-A", "restored"], ["storefilters-A", "reads"], ["storefilters-B", "scope"], ["storefilters-B", "order"],
    ["storefilters-B", "logout"], ["storefilters-B", "source"],
  ]) {
    const trace = path.join(root, "lab", "pair-TRIAL1." + step + ".jsonl");
    const record = fs.readFileSync(file(step), "utf8"), history = fs.readFileSync(trace, "utf8");
    const edited = JSON.parse(record);
    const events = history.trimEnd().split("\n").map(line => JSON.parse(line));
    const row = edited.recheck;
    const sleep = edited.checks.findIndex((c: Call) => c.operation === "Core/Sleep");
    if (issue === "run-stale") row.runStamp.fresh = false;
    if (issue === "run-ack") edited.checks.find((c: Call) => c.operation === "Core/RunEventTriggerImmediately").confirmed = false;
    if (issue === "run-trace") events.splice(events.findIndex(row => row.event === "run-stamp-verified"), 1);
    if (issue === "player-count") row.emptyPlayer.checked--;
    if (issue === "player-trace") events.splice(events.findIndex(row => row.event === "empty-player-verified"), 1);
    if (issue === "history-null") row.emptyHistory.explicitNull = false;
    if (issue === "history-marker") events.splice(events.findIndex(row => row.event === "empty-history-verified"), 1);
    if (issue === "audit-count") row.auditWindow.emptyPages--;
    if (issue === "audit-call") edited.checks.find((c: Call) => c.operation === "Core/GetAuditLogEntries").confirmed = false;
    if (issue === "integrity-content") row.integrity.content = "a".repeat(64);
    if (issue === "integrity-snapshot") row.integrity.snapshot = row.integrity.content;
    if (issue === "integrity-size") row.integrity.bytes++;
    if (issue === "integrity-port") row.portChecks[1] = true;
    if (issue === "integrity-guard") edited.checks.splice(edited.checks.findIndex((c: Call) => c.operation === "Core/GetPortSummaries") + 1, 1);
    if (issue === "integrity-backup") row.integrity.backup.fingerprint = "b".repeat(64);
    if (issue === "integrity-restore") row.integrity.backup.restoreReport = row.inspectionReport;
    if (issue === "integrity-proof") delete row.gameProof.playback;
    if (issue === "integrity-read") edited.checks.splice(edited.checks.findIndex((c: Call) => c.operation === "Core/GetPortSummaries") + 3, 1);
    if (issue === "integrity-trace") events.find(e => e.event === "retained-world-verified").event = "restored";
    if (issue === "integrity-write") edited.checks.find((c: Call) => c.operation.endsWith("/GetBackups")).operation = "Core/Start";
    if (issue === "integrity-idle") row.integrity.idle = false;
    if (issue === "sleep-setting") edited.checks.find((c: Call) => c.operation === "Core/SetConfig").confirmed = false;
    if (issue === "sleep-restored") row.sleepMode.restored = false;
    if (issue === "sleep-final-read") edited.checks.splice(edited.checks.findLastIndex((c: Call) => c.operation === "Core/GetConfigs"), 1);
    if (issue === "sleep-port") row.portChecks[0] = true;
    if (issue === "sleep-swap") edited.checks.splice(edited.checks.findLastIndex((c: Call) => c.operation.endsWith("/RenameDirectory")), 1);
    if (issue === "sleep-proof") row.gameProof.install = "b".repeat(64);
    if (issue === "sleep-ack") delete edited.checks[sleep].confirmed;
    if (issue === "sleep-state") row.manualSleep.sleepingReads = 1;
    if (issue === "sleep-guard") edited.checks.splice(edited.checks.findLastIndex((c: Call) => c.operation.endsWith("/GetPortSummaries")) + 1, 1);
    if (issue === "sleep-stop") edited.checks.find((c: Call) => c.operation === "Core/Stop").acknowledged = false;
    if (issue === "sleep-trace") events.find(e => e.event === "sleep-port-released").event = "sleep-verified";
    if (issue === "sleep-reads") edited.checks.splice(sleep + 2, 1);
    const stop = edited.checks.findIndex((c: Call) => c.operation === "Core/Kill");
    if (issue === "exit-order") events.find(e => e.event === "forced-exit-verified").event = "forced-exit-requested";
    if (issue === "exit-ack") delete edited.checks[stop].confirmed;
    if (issue === "exit-idle") edited.checks.splice(stop + 3, 1);
    if (issue === "exit-before") edited.checks.splice(edited.checks.findIndex((c: Call) => c.operation.endsWith("/WriteFileChunk")), 1);
    if (issue === "exit-after") edited.checks.splice(edited.checks.findLastIndex((c: Call) => c.operation.endsWith("/RenameDirectory")), 1);
    if (issue === "exit-proof") row.gameProof.playback = "1".repeat(64);
    if (issue === "exit-guard") edited.checks.splice(stop - 5, 1);
    if (issue === "exit-action") edited.checks[stop].operation = "Core/Stop";
    if (issue === "exit-restored") row.originalWorldIntact = false;
    if (issue === "exit-polls") row.forcedExit.polls++;
    if (issue === "exit-scope") edited.checks[stop].scope = "lab-A";
    if (issue === "digest") row.manifest.digest = "0".repeat(64);
    if (issue === "folder") row.manifest.trashed = false;
    if (issue === "polls") row.manifest.polls++;
    if (issue === "target") row.temporaryBackup.copy = row.backupSpace.fingerprint;
    if (issue === "permission") delete edited.checks.find((c: Call) => c.operation === "Core/CurrentSessionHasPermission").confirmed;
    if (issue === "chain") row.temporaryBackup.spaceReport = "0".repeat(64);
    if (issue === "sequence") row.temporaryBackup.removal.unshift("busy");
    if (issue === "limit") row.backupSpace.limits.total++;
    if (issue === "fingerprint") row.backupSpace.fingerprint = "1".repeat(64);
    if (issue === "world") row.worldVerified = false;
    if (issue === "setting-count") row.settingsCache.after++;
    if (issue === "game") row.gameProof.boot = "0".repeat(64);
    if (issue === "folder-verify") row.upload.verified = false;
    if (issue === "folder-read") edited.checks.splice(edited.checks.findIndex((c: Call) => c.operation === "FileManagerPlugin/UploadFolder") + 2, 1);
    if (issue === "event-receipt") delete row.eventTrial.receipt;
    if (issue === "event-digest") row.eventTrial.digest = "0".repeat(64);
    if (issue === "event-other") row.eventTrial.othersMatched = false;
    if (issue === "bad-toggle") row.intervalTrial.states = [0, 1, 1];
    if (issue === "bad-order") row.taskTrial.after = [0, 10];
    if (issue === "inventory") row.schedulePlan.counts.PopulatedTriggers++;
    if (issue === "confirmed") delete edited.checks.find((c: Call) => c.operation === "Core/GetTimeIntervalTrigger").confirmed;
    if (issue === "omitted") row.schedulePlan.inspected = 0;
    if (issue === "restored") row.storeFilter.restored = false;
    if (issue === "reads") edited.checks.splice(edited.checks.findLastIndex((c: Call) => c.operation === "StorePlugin/GetStoreFilterSelections"), 1);
    if (issue === "scope") edited.checks.find((c: Call) => c.operation === "StorePlugin/SetStoreFilterSelections").scope = "lab-A";
    if (issue === "order") events.find(e => e.event === "store-filter-restored").event = "store-filter-requested";
    if (issue === "logout") edited.managerAuthentication[0].logout = "failed";
    if (issue === "source") row.sourceSHA256 = "0".repeat(64);
    events.at(-1).report = edited;
    fs.writeFileSync(file(step), JSON.stringify(edited));
    fs.writeFileSync(trace, events.map(event => JSON.stringify(event)).join("\n") + "\n");
    const invalid = issue.startsWith("integrity-") ? await offline("--verify-integrity") : issue.startsWith("sleep-") ? await offline("--verify-sleep") : await offline();
    expect(invalid.status, issue).toBe(1);
    expect(invalid.stdout).toBe("");
    expect(invalid.stderr).not.toContain(root);
    fs.writeFileSync(file(step), record);
    fs.writeFileSync(trace, history);
  }
  expect(calls).toHaveLength(before);
  const archives = path.join(root, "lab-recovery");
  const archive = path.join(archives, fs.readdirSync(archives).find(name => name.endsWith("-B.tar.gz"))!);
  const marker = path.join(root, "lab", "pair-TRIAL1.reload-A.jsonl");
  for (const input of [archive, archive.replace(".tar.gz", ".manifest.json"), marker, file("pause-B")]) {
    const original = fs.readFileSync(input);
    const changed = Buffer.from(original);
    if (input === archive) changed[changed.length - 1] ^= 1;
    else if (input === file("pause-B")) {
      const value = JSON.parse(original.toString());
      value.extra = "private-evidence-text";
      fs.writeFileSync(input, JSON.stringify(value));
    } else changed[0] = 0xff;
    if (input !== file("pause-B")) fs.writeFileSync(input, changed);
    const rejected = await offline();
    expect(rejected.status).toBe(1);
    expect(rejected.stdout).toBe("");
    expect(rejected.stderr).toContain("Expected complete matching lab");
    for (const hidden of [root, "private-evidence-text", "TRIAL1", path.basename(archive)]) expect(rejected.stderr).not.toContain(hidden);
    fs.writeFileSync(input, original);
  }
  const transferHistory = path.join(root, "lab", "pair-TRIAL1.resumepart-A.jsonl");
  const ordered = fs.readFileSync(transferHistory, "utf8");
  fs.writeFileSync(transferHistory, ordered.replace("upload-partial-verified", "upload-verified"));
  expect((await offline()).status).toBe(1);
  fs.writeFileSync(transferHistory, ordered);
  const history = fs.readFileSync(marker, "utf8");
  fs.writeFileSync(marker, history.replace("manager-started", "manager-stopped"));
  expect((await offline()).status).toBe(1);
  fs.writeFileSync(marker, history);
  expect(calls.length).toBe(before);
  // Both manager controls are optional for the basic batch check. An explicit
  // review requires every stage, even if only one slot was interrupted.
  expect((await offline("--verify-controls")).status).toBe(1);
  for (const [i, slot] of slots.entries()) {
    managers[i].Suspended = false;
    fault = "spec-storage-java-ads-pair-" + slot;
    const run = (action: string) => cli([...checkAgain, slot, "--exercise", action, "--execute"]);
    for (const step of ["cycle", "adspause"]) {
      const result = await run(step);
      expect(result.success, step + " " + result.failure).toBe(true);
    }
    if (slot === "A") {
      fault = "spec-storage-java-ads-invalidated";
      expect((await run("adsview")).success).toBe(false);
      fault = "spec-storage-java-ads-recovery";
      expect((await run("recoverview")).success).toBe(true);
    } else expect((await run("adsview")).success).toBe(true);
  }
  expect((await offline("--verify-labels")).status).toBe(1);
  for (const [i, slot] of slots.entries()) {
    fault = "spec-storage-java-label-" + slot;
    const prior = managers[i].FriendlyName;
    const start = count("ADSModule/UpdateInstanceInfo");
    const args = [...checkAgain, slot, "--exercise", "adslabel"];
    const preview = await cli(args);
    expect(preview.success, preview.failure).toBe(true);
    expect(preview.recheck.label).toEqual({ ready: true });
    expect(count("ADSModule/UpdateInstanceInfo")).toBe(start);
    const run = await cli([...args, "--execute"]);
    expect(run.success, run.failure).toBe(true);
    expect(run.recheck.label).toEqual({ ready: true, changed: true, restored: true, verified: true });
    expect(managers[i].FriendlyName).toBe(prior);
    expect(managers.every(m => !m.Running)).toBe(true);
    expect(count("ADSModule/UpdateInstanceInfo")).toBe(start + 2);
    const last = calls.length;
    expect((await cli([...args, "--execute"])).failure).toBe("existing-lab-journal");
    expect(calls.length).toBe(last);
  }
  checkControllerReceipts(readReceipt);
  await checkRepeatedCycle(root, origin);
  const controls = () => offline("--verify-controls", "--verify-labels");
  const controlCalls = calls.length;
  const intact = snapshot();
  const complete = await controls();
  expect(complete.status, complete.stderr).toBe(0);
  expect(JSON.parse(complete.stdout).labReview).toMatchObject({ reports: 94, journals: 94, labels: 2, controls: {
    restarts: 2, repeatedPreflights: 0, suspensions: 2, viewChanges: 1, recoveredViews: 1 } });
  for (const hidden of [root, "TRIAL1", "Safe1", "MMLab", password, session]) {
    expect(complete.stdout + complete.stderr).not.toContain(hidden);
  }
  expect(snapshot()).toEqual(intact);
  for (const [stage, issue] of [["cycle-A", "source"], ["cycle-B", "offline"], ["adspause-A", "suspension"],
    ["adslabel-A", "label-write"], ["adslabel-A", "label-recheck"], ["adslabel-B", "label-poll"],
    ["adslabel-B", "label-stop"], ["adslabel-A", "label-identity"], ["adslabel-B", "label-game"],
    ["adslabel-A", "label-event"], ["adslabel-B", "label-world"], ["adslabel-B", "label-logout"],
    ["adsview-B", "proof"], ["adsview-B", "logout"], ["recoverview-A", "digest"],
    ["recoverview-A", "write"], ["adsview-A", "ack"]]) {
    const report = file(stage);
    const journal = path.join(root, "lab", "pair-TRIAL1." + stage + ".jsonl");
    const original = fs.readFileSync(report, "utf8");
    const history = fs.readFileSync(journal, "utf8");
    const events = history.trimEnd().split("\n").map(line => JSON.parse(line));
    const edited = JSON.parse(original);
    if (issue === "source") edited.recheck.sourceSHA256 = "0".repeat(64);
    if (issue === "offline") events.find(e => e.event === "manager-offline").event = "manager-online";
    const update = edited.checks.findIndex((c: Call) => c.operation === "ADSModule/UpdateInstanceInfo");
    if (issue === "label-write") edited.checks[update].confirmed = false;
    if (issue === "label-recheck") edited.recheck.label.verified = false;
    if (issue === "label-poll") edited.checks.splice(update + 1, 1);
    if (issue === "label-stop") edited.checks.splice(-2, 1);
    if (issue === "label-identity") edited.recheck.sourceSHA256 = "a".repeat(64);
    if (issue === "label-game") edited.recheck.gameProof.reload = "0".repeat(64);
    if (issue === "label-event") events.pop();
    if (issue === "label-world") edited.checks.find((c: Call) => c.operation.endsWith("/CalculateFileMD5Sum")).operation = "Core/GetStatus";
    if (issue === "label-logout") edited.managerAuthentication[0].logout = "pending";
    if (issue === "suspension") edited.recheck.managerControl.restored = false;
    if (issue === "proof") edited.recheck.gameProof.install = "0".repeat(64);
    if (issue === "logout") edited.managerAuthentication[1].logout = "failed";
    if (issue === "digest") edited.recheck.interruptedView = "0".repeat(64);
    if (issue === "write") edited.checks.find((c: Call) => c.operation === "Core/SetConfig").confirmed = false;
    if (issue === "ack") edited.checks.find((c: Call) => c.operation === "ADSModule/SetInstanceConfig").confirmed = true;
    // Mutate both copies to challenge the operation and linkage checks.
    events.at(-1).report = edited;
    fs.writeFileSync(report, JSON.stringify(edited));
    fs.writeFileSync(journal, events.map(row => JSON.stringify(row)).join("\n") + "\n");
    const rejected = await controls();
    expect(rejected.status, issue).toBe(1);
    expect(rejected.stdout).toBe("");
    expect(rejected.stderr).toContain("Expected complete matching lab manager " + (stage.startsWith("adslabel") ? "labels" : "controls"));
    expect(rejected.stderr).not.toContain(root);
    fs.writeFileSync(report, original);
    fs.writeFileSync(journal, history);
  }
  expect(calls.length).toBe(controlCalls);
  expect((await offline("--verify-deployments")).status).toBe(1);
  for (const slot of slots) {
    fault = "spec-storage-java-deploy-" + slot;
    const run = await cli([...checkAgain, slot, "--exercise", "deploy", "--execute"]);
    expect(run.success, run.failure).toBe(true);
  }
  const deployments = () => offline("--verify-controls", "--verify-deployments");
  const checkpoints = calls.length;
  const reviewDeploy = await deployments();
  expect(reviewDeploy.status, reviewDeploy.stderr).toBe(0);
  expect(JSON.parse(reviewDeploy.stdout).labReview).toMatchObject({
    reports: 94, journals: 94, deployments: { histories: 2, archives: 14 },
  });
  for (const text of [panel, root, "TRIAL1", "MMLab", password, session, "amp-deployment-check.txt", "mm-deploy-"]) {
    expect(reviewDeploy.stdout + reviewDeploy.stderr).not.toContain(text);
  }
  const folder = path.join(root, "lab-deployments");
  const local = path.join(folder, fs.readdirSync(folder).find(name => name.endsWith("-B"))!);
  const backup = path.join(local, "backups");
  for (const target of [path.join(local, "acceptance-history.json"),
    path.join(backup, fs.readdirSync(backup).find(name => name.endsWith(".tar.gz"))!)]) {
    const saved = fs.readFileSync(target);
    fs.appendFileSync(target, "fixture-tampering");
    const rejected = await deployments();
    expect(rejected.status).toBe(1);
    expect(rejected.stdout).toBe("");
    expect(rejected.stderr).not.toContain(root);
    fs.writeFileSync(target, saved);
  }
  const receipt = file("deploy-A");
  const deploymentJournal = path.join(root, "lab", "pair-TRIAL1.deploy-A.jsonl");
  const raw = fs.readFileSync(receipt, "utf8"), journalRows = fs.readFileSync(deploymentJournal, "utf8");
  for (const issue of ["proof", "start", "swap", "history", "order", "scope"]) {
    const edited = JSON.parse(raw);
    const events = journalRows.trimEnd().split("\n").map(line => JSON.parse(line));
    if (issue === "proof") edited.recheck.gameProof.playback = "0".repeat(64);
    if (issue === "start") edited.checks.find((c: Call) => c.operation === "Core/Start").confirmed = false;
    if (issue === "swap") edited.checks.find((c: Call) => c.operation.endsWith("/RenameDirectory")).operation = "Core/GetStatus";
    if (issue === "history") edited.recheck.deployment.historyDigest = "0".repeat(64);
    if (issue === "order") events.find(e => e.event === "deployment-rollback-verified").event = "deployment-deployed-verified";
    if (issue === "scope") edited.checks.find((c: Call) => c.operation.endsWith("/SendConsoleMessage")).scope = "controller";
    events.at(-1).report = edited;
    fs.writeFileSync(receipt, JSON.stringify(edited));
    fs.writeFileSync(deploymentJournal, events.map(e => JSON.stringify(e)).join("\n") + "\n");
    const refused = await deployments();
    expect(refused.status, issue).toBe(1);
    expect(refused.stdout).toBe("");
    expect(refused.stderr).not.toContain(root);
  }
  fs.writeFileSync(receipt, raw);
  fs.writeFileSync(deploymentJournal, journalRows);
  expect(calls.length).toBe(checkpoints);
  expect((await offline("--verify-running")).status).toBe(1);
  for (const slot of slots) {
    fault = "spec-storage-java-deployrunning-" + slot;
    const run = await cli([...checkAgain, slot, "--exercise", "deployrunning", "--execute"]);
    expect(run.success, run.failure).toBe(true);
  }
  const running = () => offline("--verify-running", "--verify-deployments", "--verify-controls");
  const done = calls.length;
  const combinedReview = await running();
  expect(combinedReview.status, combinedReview.stderr).toBe(0);
  expect(JSON.parse(combinedReview.stdout).labReview).toMatchObject({
    reports: 96, journals: 96, deployments: { histories: 2, archives: 14 }, runningDeployments: { histories: 2, archives: 14 },
  });
  expect((await offline("--verify-running")).status).toBe(0);
  const active = file("deployrunning-B");
  const trace = path.join(root, "lab", "pair-TRIAL1.deployrunning-B.jsonl");
  const record = fs.readFileSync(active, "utf8"), priorTrace = fs.readFileSync(trace, "utf8");
  for (const issue of ["entry", "resume", "count", "stop", "order", "substitute"]) {
    const edited = JSON.parse(record);
    const events = priorTrace.trimEnd().split("\n").map(line => JSON.parse(line));
    if (issue === "entry") edited.recheck.deployment.entryDigest = "0".repeat(64);
    if (issue === "resume") edited.recheck.deployment.resumed = false;
    if (issue === "count") edited.recheck.deployment.scores = 4;
    if (issue === "stop") edited.checks.findLast((c: Call) => c.operation === "Core/Stop").confirmed = false;
    if (issue === "order") events.find(e => e.event === "deployment-entry-captured").event = "deployment-copy-restored";
    if (issue === "substitute") edited.recheck.exercise = "deploy";
    events.at(-1).report = edited;
    fs.writeFileSync(active, JSON.stringify(edited));
    fs.writeFileSync(trace, events.map(e => JSON.stringify(e)).join("\n") + "\n");
    const rejected = await running();
    expect(rejected.status, issue).toBe(1);
    expect(rejected.stdout).toBe("");
    expect(rejected.stderr).not.toContain(root);
  }
  fs.writeFileSync(active, record);
  fs.writeFileSync(trace, priorTrace);
  expect(calls.length).toBe(done);
  const synced = () => offline("--verify-sync", "--verify-running", "--verify-deployments", "--verify-controls");
  for (const slot of slots) {
    expect((await synced()).status).toBe(1);
    fault = "spec-storage-sync-pass";
    const run = await cli([...checkAgain, slot, "--exercise", "sync", "--execute"]);
    expect(run.success, run.failure).toBe(true);
  }
  const syncCalls = calls.length, syncProof = await synced();
  expect(syncProof.status, syncProof.stderr).toBe(0);
  expect(JSON.parse(syncProof.stdout)).toMatchObject({
    labReview: { reports: 98, journals: 98 },
    managerReview: { syncVerified: true, succeededOnBoth: 89, matchesRecordedSuccesses: true },
  });
  const syncReceipt = file("sync-A"), syncTrace = path.join(root, "lab", "pair-TRIAL1.sync-A.jsonl");
  const syncRecord = fs.readFileSync(syncReceipt, "utf8"), syncJournal = fs.readFileSync(syncTrace, "utf8");
  for (const issue of ["order", "source", "slot", "proof", "read", "orphan", "move", "scope", "mismatch"]) {
    const edited = JSON.parse(syncRecord);
    const events = syncJournal.trimEnd().split("\n").map(line => JSON.parse(line));
    if (issue === "order") events.find(e => e.event === "sync-preview").event = "sync-applied";
    if (issue === "source") edited.recheck.sourceSHA256 = "0".repeat(64);
    if (issue === "slot") edited.recheck.slot = "B";
    if (issue === "proof") edited.recheck.sync.downloaded = false;
    if (issue === "read") edited.checks.splice(edited.checks.findLastIndex((c: Call) => c.operation === "FileManagerPlugin/ReadFileChunk"), 1);
    if (issue === "orphan") {
      const trash = edited.checks.findIndex((c: Call) => c.operation === "FileManagerPlugin/TrashFile");
      const idle = edited.checks.slice(0, trash).findLastIndex((c: Call) => c.operation === "Core/GetStatus");
      expect(edited.checks.slice(idle - 2, idle).map((c: Call) => c.operation)).toEqual([
        "FileManagerPlugin/ReadFileChunk", "ADSModule/GetInstances",
      ]);
      edited.checks.splice(idle - 2, 1);
    }
    if (issue === "move") edited.checks.find((c: Call) => c.operation === "FileManagerPlugin/RenameDirectory").confirmed = false;
    if (issue === "scope") edited.checks.find((c: Call) => c.operation === "FileManagerPlugin/TrashFile").scope = "lab-B";
    events.at(-1).report = structuredClone(edited);
    if (issue === "mismatch") edited.recheck.sync.extra = true;
    fs.writeFileSync(syncReceipt, JSON.stringify(edited));
    fs.writeFileSync(syncTrace, events.map(e => JSON.stringify(e)).join("\n") + "\n");
    const refused = await synced();
    expect(refused.status, issue).toBe(1);
    expect(refused.stdout).toBe("");
    expect(refused.stderr).not.toContain(root);
  }
  fs.writeFileSync(syncReceipt, syncRecord);
  fs.writeFileSync(syncTrace, syncJournal);
  expect(calls).toHaveLength(syncCalls);
  await checkPriorReports(root);
  const repeatedReview = () => offline("--verify-sync", "--verify-running", "--verify-deployments", "--verify-controls", "--deployment-run", "2");
  expect((await offline("--deployment-run", "2")).status).toBe(1);
  for (const step of ["deploy", "deployrunning"]) {
    for (const slot of slots) {
      expect((await repeatedReview()).status).toBe(1);
      fault = "spec-storage-java-" + step + "-" + slot;
      const repeat = await cli([...checkAgain, slot, "--exercise", step, "--deployment-run", "2", "--execute"]);
      expect(repeat.success, repeat.failure).toBe(true);
    }
  }
  await checkRepeatedCoverage(root, origin);
  const beforeAccess = calls.length;
  for (const slot of slots) {
    expect((await offline("--verify-access")).status).toBe(1);
    fault = "spec-storage-access-" + slot;
    const access = [...checkAgain, slot, "--exercise", "manageraccess"];
    expect((await cli(access)).success).toBe(true);
    const check = await cli([...access, "--execute"]);
    expect(check).toMatchObject({ success: true, recheck: { slot, started: false, stopped: true,
      managerAccess: { bound: true, declared: true, permitted: true } } });
    expect(JSON.stringify(check)).not.toContain("PermissionNode");
  }
  const controllerReads = calls.slice(beforeAccess);
  expect(controllerReads.every(c => !c.id && !/StartInstance|StopInstance|ManageInstance/.test(c.operation))).toBe(true);
  expect(controllerReads.filter(c => c.operation === "Core/CurrentSessionHasPermission")).toHaveLength(2);
  const accessReview = await offline("--verify-access");
  expect(accessReview.status, accessReview.stderr).toBe(0);
  expect(JSON.parse(accessReview.stdout).labReview).toMatchObject({ access: 2, reports: 87, journals: 87 });
  const repeatCount = calls.length;
  const verifiedRepeats = await repeatedReview();
  expect(verifiedRepeats.status, verifiedRepeats.stderr).toBe(0);
  expect(JSON.parse(verifiedRepeats.stdout)).toMatchObject({
    labReview: { reports: 102, journals: 102, deploymentRuns: 2, deployments: { histories: 4, archives: 28 },
      runningDeployments: { histories: 4, archives: 28 } },
    managerReview: { syncVerified: true, succeededOnBoth: 89 },
  });
  expect((await synced()).status).toBe(0);
  const repeatReport = file("deploy-A-run2"), repeatTrace = path.join(root, "lab", "pair-TRIAL1.deploy-A-run2.jsonl");
  const originalRun = fs.readFileSync(repeatReport, "utf8"), originalTrace = fs.readFileSync(repeatTrace, "utf8");
  for (const issue of ["ordinal", "prior", "archive", "login", "other slot", "replayed"]) {
    const edited = JSON.parse(issue === "replayed" ? raw : originalRun);
    const events = originalTrace.trimEnd().split("\n").map(line => JSON.parse(line));
    if (issue === "ordinal") edited.recheck.deploymentRun = 3;
    if (issue === "prior") edited.recheck.previousDeployment = "0".repeat(64);
    if (issue === "archive") edited.recheck.deployment.historyDigest = JSON.parse(raw).recheck.deployment.historyDigest;
    if (issue === "login") edited.managerAuthentication[0].logout = "unconfirmed";
    if (issue === "other slot") edited.recheck.slot = "B";
    events.at(-1).report = edited;
    fs.writeFileSync(repeatReport, JSON.stringify(edited));
    fs.writeFileSync(repeatTrace, events.map(e => JSON.stringify(e)).join("\n") + "\n");
    const changed = await repeatedReview();
    expect(changed.status, issue).toBe(1);
    expect(changed.stdout).toBe("");
    expect(changed.stderr).not.toContain(root);
  }
  fs.writeFileSync(repeatReport, originalRun);
  fs.writeFileSync(repeatTrace, originalTrace);
  expect(calls).toHaveLength(repeatCount);
  // A continuation without its journal must not silently select the earlier file.
  fs.writeFileSync(file("boot-B-2"), fs.readFileSync(file("boot-B")));
  expect((await offline()).status).toBe(1);
  expect(calls).toHaveLength(repeatCount);
  const latest = file("reload-A");
  const good = fs.readFileSync(latest, "utf8");
  for (const issue of ["restart", "foreign", "world", "marker", "call", "source", "game"]) {
    const changed = JSON.parse(good);
    const record = changed.recheck;
    if (issue === "restart") record.restartStates = ["Ready"];
    if (issue === "foreign") record.slot = "B";
    if (issue === "world") record.worldVerified = false;
    if (issue === "marker") record.scoreAfterRestart = false;
    if (issue === "call") changed.checks.find((c: Call) => c.operation === "Core/Start").confirmed = false;
    if (issue === "source") record.gameProof.boot = "0".repeat(64);
    if (issue === "game") record.gameStopped = false;
    fs.writeFileSync(latest, JSON.stringify(changed));
    expect((await review()).stdout, issue).toBe("");
  }
  expect(calls).toHaveLength(repeatCount);
}, 300000);

it.each(["ok", "missing", "changed", "remote", "ambiguous", "preexisting", "task", "player", "lost", "noop", "drift", "restore"])(
  "pins only its verified local fixture and observes restoration (%s)", async mode => {
    const script = "../../../scripts/lib/amp-lab-storage.mjs";
    const { checkBackupPin } = await import(script);
    const record = { Id: randomUUID(), StoredLocally: true, StoredRemotely: false, Sticky: false,
      Name: "AMP Manager 0123456789abcdef", TotalSizeBytes: 456, CompressedSizeBytes: 123,
      Description: "Disposable manager fixture verification", Timestamp: "2026-12-13T00:00:00Z" };
    const fingerprint = createHash("sha256").update(JSON.stringify(normalizeAmpBackup(record))).digest("hex");
    const source = { pinSource: mode === "missing" ? undefined : { fingerprint, restoreReport: "0".repeat(64) } };
    if (mode === "preexisting") record.Sticky = true;
    if (mode === "changed") record.Id = randomUUID();
    if (mode === "remote") record.StoredRemotely = true;
    const result: Record<string, unknown> = {};
    const writes: boolean[] = [], notes: string[] = [];
    let reads = 0;
    const local = async (op: string, data: { BackupId: string; Sticky: boolean }, verify: () => Promise<void>) => {
      if (op === "Core/GetTasks") return mode === "task" ? [{}] : [];
      if (op === "Core/GetUserList") return mode === "player" ? { player: true } : {};
      if (op === "LocalFileBackupPlugin/GetBackups") {
        if (++reads === 3 && mode === "drift") record.Id = randomUUID();
        return mode === "ambiguous" ? [record, record] : [record];
      }
      expect(op).toBe("LocalFileBackupPlugin/SetBackupSticky");
      expect(data.BackupId).toBe(record.Id);
      writes.push(data.Sticky);
      if (mode !== "noop" && !(mode === "restore" && !data.Sticky)) record.Sticky = data.Sticky;
      if (mode === "lost" && data.Sticky) throw new Error("reply lost");
      await verify();
    };
    const run = checkBackupPin({ item: { slot: "A" }, source, result, stopped: async () => {}, local,
      note: (name: string) => notes.push(name) });
    if (mode === "ok") await run;
    else await expect(run).rejects.toThrow(/backup|restore|game|lab|reply/);
    expect(writes).toEqual(["ok", "lost", "restore"].includes(mode) ? [true, false] :
      ["noop", "drift"].includes(mode) ? [true] : []);
    expect(record.Sticky).toBe(["preexisting", "restore", "drift"].includes(mode));
    expect(notes.includes("backup-unpin-verified")).toBe(["ok", "lost"].includes(mode));
    expect(JSON.stringify(result)).not.toContain(record.Id);
    expect(JSON.stringify(result)).not.toContain(record.Name);
  });

it("retries a restore only after a complete read-only refusal and a new inspection", async () => {
  fault = "spec-reads";
  expect((await cli([...templateRun, "--execute"])).success).toBe(true);
  fault = "spec-storage";
  const exercise = (stage: string, checkpoint?: string) => cli([...checkAgain, "A", "--exercise", stage,
    ...(checkpoint ? ["--checkpoint", checkpoint] : []), "--execute"]);
  for (const step of ["archive", "backup", "inventory", "chunks", "inspect"]) {
    const report = await exercise(step);
    expect(report.success, step + " " + report.failure).toBe(true);
  }
  fault = "spec-storage-plugin";
  const refused = await exercise("restore");
  expect(refused).toMatchObject({ success: false, failure: "restore-source-changed", recheck: { stopped: true } });
  expect(count("LocalFileBackupPlugin/RestoreBackup")).toBe(0);
  fault = "spec-storage";
  expect((await exercise("inspect", "New1")).success).toBe(true);

  const saved = path.join(root, "lab-reports", "TRIAL1.restore-A.json");
  const trace = journal.replace(".jsonl", ".restore-A.jsonl");
  const previous = fs.readFileSync(saved, "utf8"), history = fs.readFileSync(trace, "utf8");
  const broken = trace.replace(".jsonl", "-bad_label.jsonl");
  fs.writeFileSync(broken, "partial", { flag: "wx" });
  const before = calls.length;
  expect((await exercise("restore", "New1")).failure).toBe("existing-lab-journal");
  fs.unlinkSync(broken);
  for (const issue of ["empty", "swapped", "write", "changed-step", "skipped", "missing"]) {
    const report = JSON.parse(previous);
    const rows = history.trimEnd().split("\n").map(line => JSON.parse(line));
    const first = report.checks.findIndex((c: { scope: string; operation: string }) => c.scope === "lab-A");
    if (issue === "empty") report.checks = report.checks.filter((c: { scope: string; operation: string }) => c.scope === "controller");
    if (issue === "swapped") rows[1].slot = "B";
    if (issue === "changed-step") rows[2].event = "holding-copy";
    if (issue === "write") report.checks.splice(first + 1, 0, { scope: "lab-A", operation: "FileManagerPlugin/RenameFile", ok: true });
    if (issue === "skipped") report.checks[first].skipped = true;
    if (issue === "missing") report.checks = report.checks.filter((c: { scope: string; operation: string }) => c.operation !== "LocalFileBackupPlugin/GetBackups");
    rows.at(-1).report = report;
    fs.writeFileSync(saved, JSON.stringify(report));
    fs.writeFileSync(trace, rows.map(row => JSON.stringify(row)).join("\n") + "\n");
    expect((await exercise("restore", "New1")).failure, issue).toBe("existing-lab-journal");
  }
  expect(calls).toHaveLength(before);
  fs.writeFileSync(saved, previous);
  fs.writeFileSync(trace, history);
  const recovered = await exercise("restore", "New1");
  expect(recovered.success, recovered.failure).toBe(true);
  expect(count("LocalFileBackupPlugin/RestoreBackup")).toBe(1);
  const end = calls.length;
  expect((await exercise("restore", "Next")).failure).toBe("existing-lab-journal");
  expect(calls.length).toBe(end);
  expect(fs.readFileSync(saved, "utf8")).toBe(previous);
  expect(fs.readFileSync(trace, "utf8")).toBe(history);
}, 180000);

it("links both storage exercises to each restart and rejects unrelated or incomplete receipts", async () => {
  const slots = ["A", "B"];
  fault = "spec-reads";
  expect((await cli([...templateRun, "--execute"])).success).toBe(true);
  for (const slot of slots) expect((await cli([...checkAgain, slot, "--execute"])).success).toBe(true);
  fault = "spec-storage";
  const stages: string[] = [];
  for (const slot of slots) {
    for (const action of ["archive", "backup", "inventory", "chunks", "inspect", "restore"]) {
      const result = await cli([...checkAgain, slot, "--exercise", action, "--execute"]);
      expect(result.success, action + " " + result.failure).toBe(true);
      stages.push(action + "-" + slot);
    }
  }
  const file = (stage: string) => path.join(root, "lab-reports", "TRIAL1." + stage + ".json");
  const verify = (list = stages, rechecks = slots) => runReview(["--verify-pair", file("execute"),
      ...rechecks.flatMap(slot => ["--verify-recheck", file("recheck-" + slot)]),
      ...list.flatMap(stage => ["--verify-storage", file(stage)])]);
  for (const slot of slots) {
    const args = [...checkAgain, slot, "--exercise", "sticky"];
    expect((await cli(args)).success).toBe(true);
    const pinned = await cli([...args, "--execute"]);
    expect(pinned.success, pinned.failure).toBe(true);
    expect(pinned.recheck.backupPin).toMatchObject({ originalUnpinned: true, pinned: true, restored: true });
    expect((await cli([...args, "--execute"])).failure).toBe("existing-lab-journal");
  }
  expect(count("LocalFileBackupPlugin/SetBackupSticky")).toBe(4);
  const valid = await verify(stages.slice().reverse());
  expect(valid.status, valid.stderr).toBe(0);
  expect(JSON.parse(valid.stdout).managerReview).toMatchObject({
    storageVerified: true, laterConfirmed: [], succeededOnBoth: 36, matchesSelectedStages: true, matchesRecordedSuccesses: false,
  });
  for (const marker of ["MMLab", password, session, user, "restoreSource", "backupFields"]) expect(valid.stdout).not.toContain(marker);
  expect((await verify(stages.slice(1))).status).toBe(1);
  expect((await verify([...stages.slice(1), "archive-B"])).status).toBe(1);
  expect((await verify(stages, [])).status).toBe(1);
  const load = (name: string) => JSON.parse(fs.readFileSync(file(name), "utf8"));
  const save = (name: string, data: unknown) => fs.writeFileSync(file(name), JSON.stringify(data));
  const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
  const extended = [...stages, "sticky-A", "sticky-B"];
  const pins = await verify(extended);
  expect(pins.status, pins.stderr).toBe(0);
  expect(JSON.parse(pins.stdout).managerReview).toMatchObject({ backupPinsVerified: true, succeededOnBoth: 37 });
  expect((await verify(extended.slice(0, -1))).status).toBe(1);
  expect((await verify([...extended.slice(0, -1), "sticky-A"])).stdout).toBe("");
  const goodPin = load("sticky-A");
  for (const issue of ["foreign", "backup", "restored", "pin", "observation", "unpin"]) {
    const report = structuredClone(goodPin);
    const proof = report.recheck.backupPin;
    const writes = report.checks.filter((row: Call) => row.operation.endsWith("/SetBackupSticky"));
    if (issue === "foreign") proof.restoreReport = hash(load("restore-B"));
    if (issue === "backup") proof.fingerprint = "0".repeat(64);
    if (issue === "restored") proof.restored = false;
    if (issue === "pin") writes[0].acknowledged = false;
    if (issue === "observation") report.checks.splice(report.checks.indexOf(writes[1]) - 1, 1);
    if (issue === "unpin") writes[1].confirmed = false;
    save("sticky-A", report);
    expect((await verify(extended)).stdout, issue).toBe("");
  }
  save("sticky-A", goodPin);
  const additional = await runTransfers(slots);
  const transfersOnly = await verify([...stages, ...additional]);
  expect(transfersOnly.status, transfersOnly.stderr).toBe(0);
  expect(JSON.parse(transfersOnly.stdout).managerReview).toMatchObject({
    backupPinsVerified: false, transfersVerified: true, succeededOnBoth: 39, matchesSelectedStages: true,
  });
  const all = [...extended, ...additional];
  const checked = await verify(all);
  expect(checked.status, checked.stderr).toBe(0);
  expect(JSON.parse(checked.stdout).managerReview).toMatchObject({
    backupPinsVerified: true, transfersVerified: true, succeededOnBoth: 40,
  });
  expect((await verify([...extended, ...additional.slice(0, -2)])).status).toBe(1);
  expect((await verify([...all.slice(0, -1), "zipfolder-A"])).status).toBe(1);
  for (const [name, field] of [["resumepart-B", "release"], ["resumepart-A", "read"], ["resumepart-A", "resume"],
    ["zipfolder-A", "archive"], ["zipfolder-B", "link"], ["exclusion-A", "revert"], ["exclusion-B", "original"]]) {
    const original = load(name), changed = structuredClone(original);
    const calls = changed.checks;
    const index = calls.findIndex((row: Call) => row.operation.endsWith("/ReleaseFileUploadLock"));
    if (field === "release") delete calls[index].confirmed;
    if (field === "read") calls.splice(index + 2, 1);
    if (field === "resume") changed.recheck.upload.resumed = false;
    if (field === "archive") changed.recheck.folderZip.verified = false;
    if (field === "link") changed.recheck.folderZip.kind = "link";
    if (field === "revert") changed.recheck.exclusion.restored = false;
    if (field === "original") changed.recheck.originalsIntact = false;
    save(name, changed);
    expect((await verify(all)).status, field).toBe(1);
    save(name, original);
  }
  const initial = load("restore-B");
  for (const issue of ["wrong-slot", "unknown-operation", "unconfirmed", "missing-read", "different-root", "missing-source", "stop", "readback"]) {
    const row = structuredClone(initial);
    const restore = row.checks.find((r: Call) => r.operation.endsWith("/RestoreBackup"));
    if (issue === "wrong-slot") row.recheck.slot = "A";
    if (issue === "unknown-operation") restore.operation = user;
    if (issue === "unconfirmed") restore.confirmed = false;
    if (issue === "missing-read") row.checks.splice(row.checks.indexOf(restore) - 1, 1);
    if (issue === "different-root") {
      row.recheck.fingerprints.root = "0".repeat(64);
      row.recheck.restoreSource = hash(row.recheck.fingerprints);
    }
    if (issue === "missing-source") delete row.recheck.sourceReports.archive;
    if (issue === "stop") row.recheck.stopped = false;
    if (issue === "readback") row.recheck.originalsIntact = false;
    save("restore-B", row);
    const result = await verify();
    expect(result.status, issue).toBe(1);
    expect(result.stderr + result.stdout).not.toContain(user);
  }
  save("restore-B", initial);

  // Reproduce the historical size-field mismatch. An acknowledgement can
  // count only when the later inspection and restore link to that receipt.
  const prior = load("backup-A");
  const inspection = load("inspect-A"), restoration = load("restore-A");
  const take = prior.checks.find((r: Call) => r.operation.endsWith("/TakeBackup"));
  prior.success = false;
  prior.execution.failed = 1;
  prior.failure = "lab-backup-unconfirmed";
  Object.assign(take, { ok: false, confirmed: false, failure: prior.failure });
  const end = prior.checks.findLastIndex((r: Call & { scope: string }) => r.scope === "lab-A" && r.operation === "Core/GetStatus");
  prior.checks.splice(end - 5, 5);
  delete prior.recheck.backupFields.size;
  delete prior.recheck.originalsIntact;
  delete prior.recheck.backup;
  save("backup-A", prior);
  expect((await verify()).status).toBe(1);
  const link = () => {
    inspection.recheck.sourceReports.backup = restoration.recheck.sourceReports.backup = hash(prior);
    restoration.recheck.inspectionReport = hash(inspection);
    save("backup-A", prior);
    save("inspect-A", inspection);
    save("restore-A", restoration);
  };
  link();
  const delayed = await verify();
  expect(delayed.status, delayed.stderr).toBe(0);
  expect(JSON.parse(delayed.stdout).managerReview).toMatchObject({ matchesSelectedStages: true, matchesRecordedSuccesses: false, succeededOnBoth: 36,
    laterConfirmed: [{ scope: "lab-A", operation: "LocalFileBackupPlugin/TakeBackup" }] });
  take.acknowledged = false;
  link();
  expect((await verify()).status).toBe(1);
  expect(managers.every(row => !row.Running)).toBe(true);
}, 180000);

it("validates the original and continued journals for a persistence check", async () => {
  await interruptStartup();
  expect((await cli([...templateRun, "--resume", "--execute"])).success).toBe(true);
  const saved = fs.readFileSync(journal, "utf8");
  const run = await cli([...checkAgain, "A", "--execute"]);
  expect(run).toMatchObject({ success: true, recheck: { persisted: true, stopped: true } });
  expect(fs.readFileSync(journal, "utf8")).toBe(saved);
  expect(count("ADSModule/CreateInstanceFromSpec")).toBe(2);
}, compoundTimeout);

it.each(["identity", "running", "journal", "corrupted", "linked", "report", "bad-slot"])(
  "stops a manager persistence check safely on %s", async reason => {
    fault = "spec-reads";
    expect((await cli([...templateRun, "--execute"])).success).toBe(true);
    const before = calls.length;
    const first = managers[0];
    if (reason === "identity") first.InstanceID = randomUUID();
    if (reason === "running") managers[1].Running = true;
    if (reason === "report") fs.writeFileSync(path.join(root, "lab-reports", "TRIAL1.execute.json"), "{}");
    if (reason === "journal") fs.writeFileSync(journal, fs.readFileSync(journal, "utf8").replace("manager-stopped", "fake"));
    if (reason === "corrupted") first.files.set(first.folder + "/fixture.txt", "YmFk");
    if (reason === "linked") fault = "spec-reads-link";
    const result = await cli([...checkAgain, reason === "bad-slot" ? "other" : "A", "--execute"]);
    expect(result.success).toBe(false);
    if (["journal", "report", "bad-slot"].includes(reason)) expect(calls.length).toBe(before);
    if (reason === "corrupted") {
      expect(result).toMatchObject({ failure: "lab-file-content-mismatch", recheck: { started: true, persisted: false, stopped: true } });
      expect(first.files.get(first.folder + "/fixture.txt")).toBe("YmFk");
    } else if (reason === "linked") {
      expect(result).toMatchObject({ failure: "unexpected-lab-entry", recheck: { started: true, persisted: false, stopped: true } });
      expect(calls.slice(before).some(c => c.operation === "FileManagerPlugin/ReadFileChunk")).toBe(false);
    } else {
      expect(calls.slice(before).every(c => !c.id && !["ADSModule/StartInstance", "ADSModule/StopInstance"].includes(c.operation))).toBe(true);
    }
    expect(count("ADSModule/CreateInstanceFromSpec")).toBe(2);
    expect(count("FileManagerPlugin/WriteFileChunk")).toBe(4);
  });

it.each(["pass", "missing-empty", "extra-file", "silent-update", "silent-trash", "silent-move", "linked", "player", "joined", "stale"])(
  "confines the MCP sync drill to its own stopped scratch folder (%s)", async reason => {
    fault = "spec-reads";
    expect((await cli([...templateRun, "--execute"])).success).toBe(true);
    fault = "spec-storage-sync-" + reason;
    const [first, second] = managers, original = new Map(first.files), other = new Map(second.files);
    const before = calls.length;
    const plan = await cli([...checkAgain, "A", "--exercise", "sync"]);
    expect(plan.success, plan.failure).toBe(true);
    expect(calls.slice(before).every(c => !c.operation.startsWith("FileManagerPlugin/") && c.operation !== "ADSModule/StartInstance")).toBe(true);
    const answer = await gameExercise("sync");
    expect(answer.success, String(answer.failure)).toBe(reason === "pass");
    expect(answer.recheck.stopped).toBe(true);
    expect(answer.managerAuthentication[0].logout).toBe("confirmed");
    expect(answer.authentication.logout).toBe("confirmed");
    const work = calls.slice(before);
    expect(work.filter(c => /Core\/(Start|Stop)|TrashDirectory|CreateInstance|ChangeExclusion/.test(c.operation))).toHaveLength(0);
    expect(work.filter(c => c.operation.endsWith("/TrashFile"))).toHaveLength(["pass", "silent-move", "silent-trash"].includes(reason) ? 1 : 0);
    expect(work.filter(c => c.operation.endsWith("/RenameDirectory"))).toHaveLength(["pass", "silent-move"].includes(reason) ? 1 : 0);
    if (reason === "player") expect(work.filter(c => c.operation.endsWith("/CreateDirectory"))).toHaveLength(0);
    if (reason === "joined") expect(work.filter(c => c.operation.endsWith("/WriteFileChunk"))).toHaveLength(4);
    if (reason === "stale") expect(work.filter(c => c.operation.endsWith("/WriteFileChunk"))).toHaveLength(1);
    for (const [key, data] of original) expect(first.files.get(key)).toBe(data);
    expect(second.files).toEqual(other);
    expect(managers.every(row => !row.Running)).toBe(true);
    if (reason === "pass") {
      expect(answer.recheck).toMatchObject({ originalsIntact: true, sync: {
        seeded: true, preview: true, applied: true, converged: true, moved: true, downloaded: true,
      } });
      expect([...first.files.keys()].filter(name => /\/synced-[a-f0-9]{16}\//.test(name)).map(name => path.posix.basename(name)).sort())
        .toEqual(["keep.txt", "new.txt", "same.txt"]);
      expect(work.filter(c => c.operation.endsWith("/WriteFileChunk"))).toHaveLength(5);
      for (const [file, data] of first.files) {
        const tag = file.match(/\/synced-([a-f0-9]{16})\//)?.[1];
        if (tag) {
          expect(Buffer.from(data, "base64").toString("utf8").startsWith(tag + " ")).toBe(true);
          expect(JSON.stringify(answer)).not.toContain(tag);
        }
      }
      const script = "../../../scripts/lib/amp-storage-evidence.mjs";
      const { validateSyncCalls } = await import(script);
      const rows = answer.checks.filter((c: { scope: string }) => c.scope === "lab-A");
      validateSyncCalls(rows, answer.recheck);
      expect(answer.recheck.sync.seedTargetsChecked).toBe(true);
      const firstCreate = rows.findIndex((c: Call) => c.operation === "FileManagerPlugin/CreateDirectory");
      const nextIdle = rows.findIndex((c: Call, i: number) => i > firstCreate && c.operation === "Core/GetStatus");
      const legacy = rows.slice();
      expect(legacy.splice(nextIdle - 2, 2).map((c: Call) => c.operation))
        .toEqual(["FileManagerPlugin/GetDirectoryListing", "FileManagerPlugin/GetDirectoryListing"]);
      const previous = structuredClone(answer.recheck);
      delete previous.sync.seedTargetsChecked;
      validateSyncCalls(legacy, previous);
      expect(() => validateSyncCalls(legacy, answer.recheck)).toThrow();
      expect(() => validateSyncCalls(rows, previous)).toThrow();
      expect(() => validateSyncCalls(rows, { ...answer.recheck, sync: { ...answer.recheck.sync, converged: false } })).toThrow();
      const trash = rows.findIndex((c: Call) => c.operation === "FileManagerPlugin/TrashFile");
      expect(() => validateSyncCalls(rows.filter((_: Call, i: number) => i !== trash - 1), answer.recheck)).toThrow();
      expect(() => validateSyncCalls(rows.map((r: Call, i: number) => i === trash ? { ...r, confirmed: false } : r), answer.recheck)).toThrow();
    }
    for (const value of [password, session, first.folder, "keep.txt", "synced-", root]) expect(JSON.stringify(answer)).not.toContain(value);
    const after = calls.length;
    expect((await gameExercise("sync")).failure).toBe("existing-lab-journal");
    expect(calls).toHaveLength(after);
  }, 180000);

it.each(["inline", "sibling", "rename", "other", "link", "opaque"])("requires a verified single-marker archive (%s)", async kind => {
  fault = "spec-reads";
  expect((await cli([...templateRun, "--execute"])).success).toBe(true);
  fault = "spec-storage-zip-" + kind;
  const result = await gameExercise("zipfolder");
  const success = kind === "inline" || kind === "sibling";
  expect(result.success).toBe(success);
  if (success) expect(result.recheck).toMatchObject({ folderZip: { verified: true, kind }, originalsIntact: true });
  else expect(result.failure).toBe(["link", "opaque"].includes(kind) ? "lab-zip-bytes-unavailable" : "lab-zip-content-mismatch");
  expect(result.recheck.stopped).toBe(true);
  expect(count("FileManagerPlugin/DownloadFolderAsZip")).toBe(1);
  expect(count("FileManagerPlugin/DownloadFileFromURL")).toBe(0);
  expect(JSON.stringify(result)).not.toContain("UEsDB");
}, compoundTimeout);

it.each(["pass", "silent", "interrupted", "unknown", "stuck"])("reverses exclusion only for its own marker (%s)", async reason => {
  fault = "spec-reads";
  expect((await cli([...templateRun, "--execute"])).success).toBe(true);
  fault = "spec-storage-exclusion-" + reason;
  const first = managers[0], original = new Map(first.files), other = new Map(managers[1].files);
  const answer = await gameExercise("exclusion");
  const changes = calls.filter(c => c.operation.endsWith("/ChangeExclusion"));
  expect(answer.success).toBe(reason === "pass");
  expect(answer.recheck.stopped).toBe(true);
  expect(changes.map(c => c.params.Exclude)).toEqual(["silent", "unknown"].includes(reason) ? [true] : [true, false]);
  expect(changes.every(c => c.id === first.InstanceID && c.params.ModifyPath === changes[0].params.ModifyPath &&
    c.params.AsDirectory === false)).toBe(true);
  if (reason === "pass") expect(answer.recheck).toMatchObject({
    originalsIntact: true, exclusion: { originalIncluded: true, excluded: true, restored: true }, upload: { verified: true },
  });
  if (reason === "interrupted") expect(answer.recheck.exclusion.restored).toBe(true);
  for (const [path, bytes] of original) expect(first.files.get(path)).toBe(bytes);
  expect(managers[1].files).toEqual(other);
  expect([...first.files.keys()].some(name => name.endsWith(".backupExclude"))).toBe(["unknown", "stuck"].includes(reason));
  expect(JSON.stringify(answer)).not.toContain(".backupExclude");
  const before = calls.length;
  expect((await gameExercise("exclusion")).failure).toBe("existing-lab-journal");
  expect(calls.length).toBe(before);
}, compoundTimeout);

it.each(["partial", "unknown", "ambiguous", "altered", "link"])("observes a previous upload without another write (%s)", async status => {
  fault = "spec-reads";
  expect((await cli([...templateRun, "--execute"])).success).toBe(true);
  fault = "spec-storage-partial";
  const first = managers[0];
  const before = calls.length;
  expect((await gameExercise("uploadstatus")).success).toBe(false);
  expect(calls.length).toBe(before);
  const source = await gameExercise("closeupload");
  expect(source).toMatchObject({ failure: "unexpected-lab-entry", recheck: { stopped: true }, execution: { failed: 2 } });
  const at = calls.length;
  const file = [...first.files.keys()].find(key => key.endsWith(".part"))!;
  if (status === "unknown") {
    first.files.set(file.slice(0, file.lastIndexOf("/")) + "/unrelated.txt", first.files.get(file)!);
    first.files.delete(file);
  }
  if (status === "ambiguous") scratch.get(first)!.directories.add(first.folder + "/upload-1111111111111111");
  if (status === "link") fault = "spec-storage-upload-link";
  if (status === "altered") {
    const proof = journal.replace(".jsonl", ".closeupload-A.jsonl");
    fs.writeFileSync(proof, fs.readFileSync(proof, "utf8").replace("upload-close-requested", "upload-closed"));
  }
  const snapshot = new Map(first.files);
  const answer = await gameExercise("uploadstatus");
  const work = calls.slice(at);
  expect(first.files).toEqual(snapshot);
  expect(work.every(c => !c.id || c.id === first.InstanceID &&
    /^(?:Core\/(?:Login|Logout|Get\w+)|FileManagerPlugin\/(?:GetDirectoryListing|ReadFileChunk))$/.test(c.operation))).toBe(true);
  if (status === "altered") {
    expect(answer.failure).toBe("invalid-upload-evidence");
    expect(work.length).toBe(0);
    return;
  }
  expect(answer.recheck.stopped).toBe(true);
  if (status === "ambiguous" || status === "link") {
    expect(answer.failure).toBe(status === "link" ? "unexpected-lab-entry" : "ambiguous-lab-upload");
  } else {
    expect(answer).toMatchObject({ success: true, recheck: { originalsIntact: true, uploadObservation: {
      sourceReport: expect.stringMatching(/^[a-f0-9]{64}$/), count: 1, size: 28, shape: status === "partial" ? ".part" : "unknown",
    } } });
    expect(answer.recheck.uploadObservation.markerMatched).toBe(status === "partial" ? true : undefined);
  }
  expect(work.filter(c => c.operation.endsWith("ReadFileChunk") && String(c.params.Filename).includes("/upload-")))
    .toHaveLength(status === "partial" ? 1 : 0);
  expect(JSON.stringify(answer)).not.toMatch(/unrelated|marker-|\.txt/);
}, compoundTimeout);

it.each(["files", "chunks", "archive", "backup", "closeupload", "legacyappend", "appendopen", "uploadfolder", "resumepart"])("checks %s against the completed pair only and protects both originals", async exercise => {
  fault = "spec-reads";
  expect((await cli([...templateRun, "--execute"])).success).toBe(true);
  fault = exercise === "resumepart" ? "spec-storage-resume" : exercise === "appendopen" ? "spec-storage-open" : "spec-storage";
  const first = managers[0];
  const original = new Map(first.files);
  const other = new Map(managers[1].files);
  const before = calls.length;
  const args = [...checkAgain, "A", "--exercise", exercise];
  expect((await cli(args)).success).toBe(true);
  expect(calls.slice(before).every(c => !c.id)).toBe(true);
  const run = await cli([...args, "--execute"]);
  expect(run).toMatchObject({ success: true, execution: { failed: 0, skipped: 0 },
    recheck: { exercise, slot: "A", started: true, persisted: true, originalsIntact: true, stopped: true } });
  if (["closeupload", "legacyappend", "appendopen", "uploadfolder", "resumepart"].includes(exercise)) {
    const work = calls.slice(before);
    const append = exercise === "legacyappend" || exercise === "appendopen";
    expect(run.recheck.upload).toEqual(exercise === "uploadfolder" ? { folder: true, verified: true }
      : { closed: true, verified: true, ...(append ? { appended: true } : {}),
        ...(exercise === "resumepart" || exercise === "appendopen" ? { partial: true, resumed: true } : {}) });
    expect(work.filter(c => c.operation.endsWith("ReleaseFileUploadLock"))).toHaveLength(exercise === "uploadfolder" ? 0 : 1);
    expect(work.filter(c => c.operation.endsWith("AppendFileChunk"))).toHaveLength(append ? 1 : 0);
    expect(work.filter(c => c.operation.endsWith("UploadFolder"))).toHaveLength(exercise === "uploadfolder" ? 1 : 0);
    expect(partialUploads.has(first)).toBe(false);
    expect(first.files.size).toBe(original.size + 1);
    expect(work.some(c => /Delete|Trash|Core\/Start/.test(c.operation))).toBe(false);
  }
  if (exercise === "files") expect(run.recheck).toMatchObject({ copied: true, appended: true, trashed: true, legacyRead: true });
  if (exercise === "chunks") {
    expect(run.recheck).toMatchObject({ copied: true, multipart: true, trashed: true });
    const parts = calls.slice(before).filter(c => c.operation.endsWith("/WriteFileChunk"));
    expect(parts.map(row => row.params.FinalChunk)).toEqual([false, true]);
    expect(parts[1].params.Offset).toBe(Buffer.from(String(parts[0].params.Data), "base64").length);
    expect(count("FileManagerPlugin/AppendFileChunk")).toBe(0);
  }
  if (exercise === "archive") expect(run.recheck).toMatchObject({ copied: true, archived: true, extracted: true });
  if (exercise === "backup") {
    expect(run.recheck.backup).toBe(true);
    const confirmation = await cli([...checkAgain, "A", "--exercise", "inventory", "--execute"]);
    expect(confirmation).toMatchObject({ success: true, recheck: { started: true, stopped: true, localRecord: true,
      structure: { CompressedSizeBytes: "positive", TotalSizeBytes: "positive", StoredLocally: true, StoredRemotely: false } } });
    expect(JSON.stringify(confirmation)).not.toContain("AMP Manager ");
  }
  for (const [key, content] of original) expect(first.files.get(key)).toBe(content);
  expect(managers[1].files).toEqual(other);
  expect(calls.slice(before).every(c => !c.id || c.id === first.InstanceID)).toBe(true);
  expect(count("LocalFileBackupPlugin/TakeBackup")).toBe(exercise === "backup" ? 1 : 0);
  expect(count("FileManagerPlugin/EmptyTrash") + count("LocalFileBackupPlugin/RestoreBackup")).toBe(0);
  const end = calls.length;
  expect((await cli([...args, "--execute"])).failure).toBe("existing-lab-journal");
  expect(calls.length).toBe(end);
}, compoundTimeout);

it.each([
  ["closeupload", "silent", "lab-upload-inventory-mismatch"], ["closeupload", "wrongbytes", "lab-upload-content-mismatch"],
  ["resumepart", "resume-orphan", "lab-upload-inventory-mismatch"], ["resumepart", "resume-missing", "lab-upload-size-mismatch"],
  ["resumepart", "wrongbytes", "unexpected-lab-partial"],
  ["appendopen", "open-silent", "lab-upload-size-mismatch"],
  ["legacyappend", "split", "lab-upload-inventory-mismatch"],
  ["legacyappend", "silent", "lab-upload-size-mismatch"], ["uploadfolder", "silent", "lab-upload-inventory-mismatch"],
  ["files", "noop", "lab-file-content-mismatch"], ["files", "active", "lab-game-not-stopped"], ["files", "occupied", "lab-directory-not-empty"],
  ["files", "late", "unexpected-lab-entry"], ["files", "corrupt", "lab-file-content-mismatch"],
  ["archive", "extract", "lab-file-content-mismatch"], ["backup", "existing", "lab-backup-inventory-not-empty"],
  ["backup", "wrong", "unexpected-lab-backup"],
])("aborts %s on %s without changing the original files or replaying writes", async (exercise, reason, failure) => {
  fault = "spec-reads";
  expect((await cli([...templateRun, "--execute"])).success).toBe(true);
  fault = "spec-storage-" + reason;
  const original = new Map(managers[0].files);
  const run = await cli([...checkAgain, "A", "--exercise", exercise, "--execute"]);
  expect(run).toMatchObject({ success: false, failure, recheck: { stopped: reason !== "active" } });
  for (const [key, content] of original) expect(managers[0].files.get(key)).toBe(content);
  expect(count("LocalFileBackupPlugin/TakeBackup")).toBe(reason === "wrong" ? 1 : 0);
  expect(count("FileManagerPlugin/TrashDirectory") + count("FileManagerPlugin/EmptyTrash")).toBe(0);
  if (reason === "active") expect(count("FileManagerPlugin/CreateDirectory")).toBe(2);
  if (exercise === "appendopen") {
    expect(run.recheck.appendObservation).toEqual([{ final: false, bytes: "original" }]);
    expect(count("FileManagerPlugin/AppendFileChunk")).toBe(1);
    expect(count("FileManagerPlugin/ReleaseFileUploadLock")).toBe(1);
    expect(partialUploads.has(managers[0])).toBe(false);
    expect(run.recheck.upload.verified).toBeUndefined();
  }
  if (exercise === "legacyappend" && reason === "split") {
    expect(run.recheck.appendObservation).toEqual([{ final: true, bytes: "original" }, { final: false, bytes: "suffix" }]);
  }
  if (reason === "corrupt") expect(run.checks).toContainEqual(expect.objectContaining({
    scope: "lab-A", operation: "FileManagerPlugin/CopyFile", ok: false, acknowledged: true, confirmed: false,
  }));
}, compoundTimeout);

it.each(["pass", "other", "altered", "bad-restore", "incomplete", "plugin"])("verifies native backup restoration against the held extraction marker (%s)", async reason => {
  fault = "spec-reads";
  expect((await cli([...templateRun, "--execute"])).success).toBe(true);
  fault = "spec-storage";
  const original = new Map(managers[0].files);
  const test = (exercise: string) => cli([...checkAgain, "A", "--exercise", exercise, "--execute",
    ...(["inspect", "restore"].includes(exercise) ? ["--checkpoint", "Trial02"] : [])]);
  if (reason === "incomplete") {
    const before = calls.length;
    expect((await test("restore")).success).toBe(false);
    expect(calls.length).toBe(before);
    return;
  }
  for (const action of ["archive", "backup", "inventory", "chunks", "inspect"]) {
    const response = await test(action);
    expect(response.success, action + " " + response.failure).toBe(true);
  }
  if (reason === "other") Object.assign(scratch.get(managers[0])!.backups[0], { Id: randomUUID() });
  if (reason === "altered") {
    const receipt = path.join(root, "lab-reports", "TRIAL1.backup-A.json");
    fs.writeFileSync(receipt, JSON.stringify({ ...JSON.parse(fs.readFileSync(receipt, "utf8")), failure: "changed" }));
  }
  if (reason === "bad-restore" || reason === "plugin") fault = "spec-storage-" + reason;
  const before = calls.length;
  const result = await test("restore");
  if (reason === "pass") expect(result).toMatchObject({ success: true, recheck: { backupRestored: true, originalsIntact: true, stopped: true } });
  else expect(result.success).toBe(false);
  if (reason === "altered") expect(calls.length).toBe(before);
  expect(count("LocalFileBackupPlugin/RestoreBackup")).toBe(["pass", "bad-restore"].includes(reason) ? 1 : 0);
  expect(count("LocalFileBackupPlugin/TakeBackup")).toBe(1);
  expect(count("LocalFileBackupPlugin/DeleteLocalBackup")).toBe(0);
  expect(managers.every(row => !row.Running)).toBe(true);
  for (const [name, content] of original) expect(managers[0].files.get(name)).toBe(content);
}, 180000);

it("rejects incomplete or conflicting resume options without opening a session", async () => {
  for (const args of [batch, [...templateRun, "--target", target], [...templateRun, "--check-prior", "First1"],
    [...templateRun, "--reconcile"], templateRun.filter(arg => arg !== "--save-report"), templateRun]) {
    const result = await cli([...args, "--resume"]);
    expect(result.success).toBe(false);
    expect(calls).toEqual([]);
  }
}, compoundTimeout);

it("verifies one private pair receipt offline, rejects partial or mixed runs and never prints private fields", async () => {
  fault = "spec-reads";
  const complete = await cli([...batch, "--java-template", "--manager-reads", "--managed-login", "--execute", "--save-report"]);
  expect(complete.success).toBe(true);
  const file = path.join(root, "lab-reports", "TRIAL1.execute.json");
  const saved = fs.readFileSync(file, "utf8");
  const before = calls.length;
  async function review(source: string, extra: string[] = []) {
    const run = await runReview(["--verify-pair", source, ...extra]);
    for (const privateValue of ["MMLab", "private-canary", file, origin, managerSession, ...managers.map(m => m.InstanceID)]) {
      expect(run.stdout + run.stderr).not.toContain(privateValue);
    }
    return run;
  }
  const passed = await review(file);
  expect(passed.status, passed.stderr).toBe(0);
  const result = JSON.parse(passed.stdout).pairReview;
  expect(result.confirmed).toBe(true);
  expect(result.managers).toHaveLength(2);
  for (const [index, scope] of ["lab-A", "lab-B"].entries()) {
    const done = new Set(complete.checks.filter((row: { scope: string }) => row.scope === scope)
      .map((row: { operation: string }) => row.operation));
    expect(complete.execution.byScope[scope]).toEqual({
      visibleSucceeded: done.size, visibleTotal: 160, succeeded: done.size, failed: 0, skipped: 0,
    });
    expect(result.managers[index]).toEqual({ scope, visible: 160, succeeded: done.size, checksum: true });
  }
  expect(complete.execution.byScope.controller.visibleTotal).toBe(206);
  expect(complete.execution.byScope.controller.succeeded).toBe(complete.execution.controllerSucceeded);
  expect((await review(file, ["--require-live-controller"])).status).toBe(1);
  expect((await review(file, ["--review-report", file])).status).toBe(1);
  for (const reason of ["stop", "state", "checksum", "logout", "inventory", "catalog", "mixed", "order", "readback",
    "unknown", "unexpected-controller-write", "unexpected-manager-write"]) {
    const broken = JSON.parse(saved);
    const rows: { scope: string; operation: string; confirmed?: boolean }[] = broken.checks;
    const operation = (name: string, scope = "lab-A") => rows.find(row => row.scope === scope && row.operation === name)!;
    switch (reason) {
      case "stop": broken.pair[0].stopped = false; break;
      case "state": broken.pair[1].restored = false; break;
      case "checksum": broken.pair[0].checksum = false; break;
      case "logout": broken.managerAuthentication[1].logout = "failed"; break;
      case "inventory": operation("ADSModule/StopInstance", "controller").confirmed = false; break;
      case "catalog": broken.catalogs["lab-A"].matched--; break;
      case "mixed": operation("FileManagerPlugin/CreateDirectory", "lab-B").scope = "lab-A"; break;
      case "order": operation("Core/Logout").operation = "Core/Login"; break;
      case "readback": rows.splice(rows.indexOf(operation("FileManagerPlugin/ReadFileChunk")), 1); break;
      case "unknown": operation("Core/GetModuleInfo").operation = "Core/private-canary"; break;
      case "unexpected-controller-write": operation("ADSModule/GetInstances", "controller").operation = "ADSModule/RestartInstance"; break;
      case "unexpected-manager-write": operation("Core/GetTasks", "lab-B").operation = "Core/Start"; break;
    }
    const invalid = path.join(root, "private-canary-" + reason + ".json");
    fs.writeFileSync(invalid, JSON.stringify(broken));
    expect((await review(invalid)).status, reason).toBe(1);
  }
  expect(calls.length).toBe(before);
  expect(fs.readFileSync(file, "utf8")).toBe(saved);
}, 180000);

it("keeps the byte restoration result when the extra checksum check fails and skips unadvertised plugins", async () => {
  fault = "wrong-checksum";
  const report = await cli([...batch, "--manager-reads", "--managed-login", "--execute"]);
  expect(report).toMatchObject({ success: false, execution: { skipped: 6, failed: 2 } });
  expect(report.execution.byScope.controller.failed).toBe(0);
  for (const scope of ["lab-A", "lab-B"]) expect(report.execution.byScope[scope]).toMatchObject({ skipped: 3, failed: 1 });
  expect(report.checks).toContainEqual({ scope: "lab-A", operation: "FileManagerPlugin/CalculateFileMD5Sum",
    ok: false, failure: "lab-checksum-mismatch" });
  expect(report.pair.every((row: Record<string, boolean>) => !row.checksum && row.stopped && row.restored)).toBe(true);
  expect(count("LocalFileBackupPlugin/GetBackups")).toBe(0);
});

it.skipIf(!pythonAvailable)("runs Python login storage tests offline", async () => {
  const { stderr } = await promisify(execFile)(python, ["-P", "-B", "scripts/test_amp_lab.py", "-q"],
    { windowsHide: true, timeout: 90000 });
  expect(stderr).toContain("OK");
}, compoundTimeout);

it.skipIf(!pythonAvailable)("uses a scoped service environment for Python preview, execution and reconciliation", async () => {
  fault = "spec-reads";
  async function launch(action: string, expected = 0) {
    const env = { ...process.env, AMP_API_URL: origin, AMP_USERNAME: user, AMP_STATE_DIR: root,
      AMP_SERVICE_LOGIN_TOKEN: serviceToken, AMP_PASSWORD: "unused-fixture", NODE_TLS_REJECT_UNAUTHORIZED: "1" };
    const options = action === "recheck" ? ["--slot", "B", "--exercise", "sync", "--execute"] :
      action === "reconcile" ? [] : ["--manager-reads"];
    const child = spawn(python, ["-P", "-B", "scripts/amp-lab.py", action, ...batch, ...options],
      { env, windowsHide: true, timeout: 90000, stdio: ["ignore", "pipe", "pipe"] });
    let out = "", error = "";
    child.stdout.on("data", chunk => { out += chunk; });
    child.stderr.on("data", chunk => { error += chunk; });
    const [status] = await once(child, "close");
    expect(status).toBe(expected);
    expect(error).toBe("");
    for (const value of [target, password, user, session, serviceToken, managerSession, managedAuthorization,
      existing.InstanceName, guid, origin, "MMLab", ...managers.map(m => m.InstanceID)]) expect(out).not.toContain(value);
    return JSON.parse(out);
  }
  expect(await launch("preview")).toMatchObject({ success: true, created: 0, signedIn: true, loggedOut: true });
  expect(managers).toHaveLength(0);
  expect(await launch("execute")).toMatchObject({ success: true, created: 2, restored: 2, stopped: 2, checksum: 2,
    managerLogins: 2, managerLogouts: 2, loggedOut: true });
  expect(await launch("reconcile", 1)).toMatchObject({ success: false, failure: "lab-match-needs-review", loggedOut: true });
  expect(await launch("execute", 1)).toMatchObject({ success: false, failure: "existing-lab-journal" });
  expect(count("ADSModule/CreateInstanceFromSpec")).toBe(2);
  expect(count("ADSModule/ManageInstance")).toBe(2);
  expect(count("Core/Login")).toBe(5);
  expect(count("Core/Logout")).toBe(5);
  fault = "spec-storage-sync-pass";
  expect(await launch("recheck")).toMatchObject({ success: true, signedIn: true, loggedOut: true,
    syncSeeded: true, syncPreview: true, syncApplied: true, syncConverged: true, syncMoved: true, syncDownloaded: true,
    managerLogins: 1, managerLogouts: 1, originalsIntact: true, stopped: true });
  expect(count("ADSModule/CreateInstanceFromSpec")).toBe(2);
}, 180000);

it.skipIf(!hasLauncher)("runs local checks from one foreground Windows login with no credential on the command channel", async () => {
  fault = "spec-private";
  const previous = path.join(root, "lab", "pair-FIRST1.jsonl");
  fs.mkdirSync(path.dirname(previous), { recursive: true });
  fs.writeFileSync(previous, JSON.stringify({ event: "create-requested", target, id: randomUUID(), name: "MMLabFIRST1A", slot: "A" }));
  const env = { ...process.env, AMP_STATE_DIR: root, AMP_API_URL: origin, NODE_TLS_REJECT_UNAUTHORIZED: "1",
    AMP_USERNAME: "unrelated", AMP_PASSWORD: "unrelated", AMP_SERVICE_LOGIN_TOKEN: "unrelated" };
  const file = "scripts/amp-lab-session.ps1";
  const flags = ["-NoProfile", "-NonInteractive"];
  const host = spawn("pwsh.exe", [...flags, "-Command",
    "function Read-Host { param($Prompt,[switch]$AsSecureString) if(!$AsSecureString){throw 'unexpected prompt'}; " +
    "Write-Host 'fixture-prompt'; ConvertTo-SecureString '" + user + ":" + serviceToken + "' -AsPlainText -Force }; & ./" + file + " Open -Prior FIRST1"],
    { env, windowsHide: true, timeout: 170000 });
  const closed = once(host, "close");
  let output = "";
  const ready = new Promise<void>((resolve, reject) => {
    host.on("error", reject);
    host.on("exit", () => { if (!output.includes("launcher ready")) reject(new Error("Fixture launcher failed to start")); });
    host.stdout.on("data", chunk => { output += chunk; if (output.includes("launcher ready")) resolve(); });
    host.stderr.on("data", chunk => { output += chunk; });
  });
  async function invoke(...args: string[]) {
    const { stdout, stderr } = await promisify(execFile)("pwsh.exe", [...flags, "-File", file, ...args],
      { env, windowsHide: true, timeout: 90000 });
    output += stdout + stderr;
    return JSON.parse(stdout);
  }
  await ready;
  try {
    expect(await invoke("Status")).toMatchObject({ success: true });
    expect(calls).toHaveLength(0);
    expect(await invoke("Preview", "-Batch", "Trial1")).toMatchObject({ success: true, created: 0 });
    expect(await invoke("Execute", "-Batch", "Trial1")).toMatchObject({ success: true, created: 2, restored: 2, stopped: 2, logout: "confirmed" });
    expect(await invoke("Reconcile")).toMatchObject({ success: false, failure: "lab-match-needs-review" });
    expect(await invoke("Execute", "-Batch", "Other2")).toMatchObject({ success: false, failure: "lab-match-needs-review" });
    expect(count("ADSModule/CreateInstanceFromSpec")).toBe(2);
  } finally {
    if (host.exitCode === null) await invoke("Close");
    await closed;
  }
  expect(host.exitCode).toBe(0);
  expect(output.match(/fixture-prompt/g)).toHaveLength(1);
  for (const value of [user, password, serviceToken, session, managerSession, managedAuthorization, target, origin]) {
    expect(output).not.toContain(value);
  }
}, 180000);

it.each(["managed-denied", "managed-refused", "managed-unsupported", "managed-blank"])("stops on %s without forwarding controller credentials or restarting authorization", async reason => {
  fault = reason;
  const result = await cli([...batch, "--managed-login", "--execute"]);
  expect(result.success).toBe(false);
  expect(count("ADSModule/ManageInstance")).toBe(reason === "managed-unsupported" ? 0 : 1);
  expect(count("ADSModule/CreateInstance")).toBe(reason === "managed-unsupported" ? 0 : 1);
  expect(count("Core/Login")).toBe(reason === "managed-denied" ? 2 : 1);
  expect(count("FileManagerPlugin/WriteFileChunk")).toBe(0);
  expect(count("ADSModule/StopInstance")).toBe(0);
  expect(calls.at(-1)).toMatchObject({ operation: "Core/Logout", authorization: "Bearer " + session });
});

it.each(["pending", "status-label", "local-label"])("blocks a new batch when the previous request needs review (%s)", async reason => {
  const previous = path.join(root, "lab", "pair-FIRST1.jsonl");
  fs.mkdirSync(path.dirname(previous), { recursive: true });
  fs.writeFileSync(previous, JSON.stringify({ event: "template-requested", target, friendly: "MMLabFIRST1A-1234567890ab", slot: "A" }));
  fault = reason;
  if (reason !== "pending") {
    fs.writeFileSync(previous, JSON.stringify({ event: "create-requested", id: guid, target, name: "MMLabFIRST1A", slot: "A" }));
  }
  const result = await cli([...batch, "--execute", "--check-prior", "First1"]);
  expect(result.failure).toBe(reason === "pending" ? "lab-tasks-need-review" : "lab-match-needs-review");
  expect(count("ADSModule/CreateInstance")).toBe(0);
  expect(fs.existsSync(journal)).toBe(false);
  expect(calls.at(-1)?.operation).toBe("Core/Logout");
});

it.each(["trial1", "not/valid", "unknown"])("requires a different valid prior batch with a record before login (%s)", async prior => {
  const result = await cli([...batch, "--execute", "--check-prior", prior]);
  expect(result.failure).toBe(prior === "unknown" ? "missing-lab-journal" : "invalid-prior-batch");
  expect(calls).toHaveLength(0);
});

it.each(["private", "default"])("identifies new Java managers from an AMP template with %s binding", async reason => {
  fault = "spec-" + reason;
  const args = [...batch, "--java-template"];
  const preview = await cli(args);
  expect(preview).toMatchObject({ success: true, preflight: { panel: "controller-managed" } });
  expect(managers).toHaveLength(0);
  const report = await cli([...args, "--execute"]);
  expect(report.success, report.failure).toBe(true);
  expect(count("ADSModule/CreateInstance")).toBe(0);
  expect(count("ADSModule/CreateInstanceFromSpec")).toBe(2);
  expect(count("ADSModule/StopInstance")).toBe(2);
  for (const [index, call] of calls.filter(c => c.operation === "ADSModule/CreateInstanceFromSpec").entries()) {
    expect(call.params).toEqual({ TargetADSInstance: target, FriendlyName: report.pair[index].name,
      PostCreate: 0, StartOnBoot: false, TargetDatastore: 3, SpecId: templateId });
    expect(report.pair[index].name).toMatch(/^MMLabTRIAL1[AB]-[0-9a-f]{12}$/);
    expect(report.pair[index]).toMatchObject({ created: true, restored: true, stopped: true });
    expect(JSON.stringify(report)).not.toContain(managers[index].InstanceID);
    expect(fs.readFileSync(journal, "utf8")).toContain(managers[index].InstanceID);
  }
});

it.each(["id", "name", "port", "public", "wildcard", "duplicates", "remote", "ambiguous"])("rejects a template with %s conflict", async reason => {
  fault = "spec-" + reason;
  const result = await cli([...batch, "--execute", "--java-template"]);
  expect(result.success).toBe(false);
  expect(count("ADSModule/CreateInstanceFromSpec")).toBe(["remote", "ambiguous"].includes(reason) ? 0 : 1);
  expect(count("ADSModule/StartInstance")).toBe(0);
  expect(count("ADSModule/StopInstance")).toBe(0);
  expect(count("FileManagerPlugin/CreateDirectory")).toBe(0);
});

it.each(["none", "many", "changed", "remote", "inactive", "full", "disk"])("refuses private panel or storage defect %s", async reason => {
  fault = "private-" + reason;
  const report = await cli([...batch, "--execute", "--private-panel"]);
  expect(report.success).toBe(false);
  expect(fs.existsSync(journal)).toBe(false);
  expect(count("ADSModule/CreateInstance")).toBe(0);
  expect(calls.at(-1)?.operation).toBe("Core/Logout");
});

it.each(["lost", "filled"])("rechecks a %s datastore before the second creation", async reason => {
  fault = "private-" + reason;
  const result = await cli([...batch, "--execute", "--private-panel"]);
  expect(result.success).toBe(false);
  expect(result.pair[0]).toMatchObject({ created: true, restored: true, stopped: true });
  expect(count("ADSModule/CreateInstance")).toBe(1);
  expect(calls.at(-1)?.operation).toBe("Core/Logout");
});

it.each(["refusal", "spec-license"])("reconciles a %s once without retrying, modifying a journal or exposing names", async reason => {
  fault = reason;
  const declined = await cli([...batch, "--execute", ...(fault === "spec-license" ? ["--java-template"] : [])]);
  expect(declined.failure).toBe(fault === "spec-license" ? "creation-license-reference" : "creation-address");
  expect(count("ADSModule/CreateInstance") + count("ADSModule/CreateInstanceFromSpec")).toBe(1);
  const before = fs.readFileSync(journal, "utf8");
  calls = [];
  const result = await cli([...batch, "--reconcile", "--save-report"]);
  expect(result).toMatchObject({ mode: "reconcile", success: true, pendingTasks: 0, visibleInstances: 1,
    reconciliation: [{ slot: "A", inventory: 0, local: 0, statuses: 0, outcome: "no-match-observed" }] });
  expect(JSON.stringify(result)).not.toContain(declined.pair[0].name);
  expect(calls.map(row => row.operation)).toEqual(["Core/Login", "Core/GetModuleInfo", "Core/GetAPISpec",
    "ADSModule/GetInstances", "ADSModule/GetInstanceStatuses", "ADSModule/GetLocalInstances", "Core/GetTasks", "Core/Logout"]);
  expect(fs.readFileSync(journal, "utf8")).toEqual(before);
  expect(JSON.parse(fs.readFileSync(path.join(root, "lab-reports", "TRIAL1.reconcile.json"), "utf8"))).toEqual(result);
  expect((await cli([...batch, "--execute"])).failure).toBe("existing-lab-journal");
});

it.each(["ambiguous-create", "spec-private", "local-label", "status-label", "pending"])("flags %s during read-only reconciliation", async reason => {
  fault = ["ambiguous-create", "spec-private"].includes(reason) ? reason : "refusal";
  await cli([...batch, "--execute", ...(fault === "spec-private" ? ["--java-template"] : [])]);
  calls = [];
  fault = reason;
  const result = await cli([...batch, "--reconcile"]);
  expect(result).toMatchObject({ mode: "reconcile", success: false,
    failure: reason === "pending" ? "lab-tasks-need-review" : "lab-match-needs-review" });
  if (reason === "spec-private") expect(result.reconciliation).toMatchObject([{ inventory: 1 }, { inventory: 1 }]);
  expect(calls.every(c => !c.id && /\/(Login|Logout|Get\w+)$/.test(c.operation))).toBe(true);
  expect(calls.at(-1)?.operation).toBe("Core/Logout");
});

it("refuses mixed options, absent journals, malformed rows and mismatched batch labels before signing in", async () => {
  const args = [...batch, "--reconcile"];
  for (const extra of [["--execute"], ["--java-template"], ["--target", target], ["--first-port", "8910"], ["--private-panel"]]) {
    expect((await cli([...args, ...extra])).failure).toBe("reconcile-cannot-provision");
  }
  expect((await cli(args)).failure).toBe("missing-lab-journal");
  fs.mkdirSync(path.dirname(journal), { recursive: true });
  for (const content of ["{", "null", JSON.stringify({ event: "template-requested", slot: "A", target, friendly: "other-batch" })]) {
    fs.writeFileSync(journal, content);
    expect((await cli(args)).failure).toBe("invalid-lab-journal");
    expect(fs.readFileSync(journal, "utf8")).toBe(content);
  }
  expect(calls).toHaveLength(0);
});

it("classifies an explicit creation refusal without logging the provider message or replaying", async () => {
  fault = "refusal";
  const result = await cli([...batch, "--execute"]);
  expect(result).toMatchObject({ failure: "creation-address", success: false });
  expect(count("ADSModule/CreateInstance")).toBe(1);
  expect(managers).toHaveLength(0);
  expect(calls.at(-1)?.operation).toBe("Core/Logout");
});

it.each(refusals)("distinguishes a $code refusal without exposing details or repeating the request", async ({ code, message, status, expected }) => {
  fault = "diagnostic-" + code;
  const result = await cli([...batch, "--execute", "--save-report"]);
  expect(result).toMatchObject({ success: false, failure: expected });
  expect(result.checks).toContainEqual({ scope: "controller", operation: "ADSModule/CreateInstance", ok: false,
    failure: expected, httpStatus: status });
  expect(count("ADSModule/CreateInstance")).toBe(1);
  expect(calls.at(-1)?.operation).toBe("Core/Logout");
  for (const file of [journal, path.join(root, "lab-reports", "TRIAL1.execute.json")]) {
    const text = fs.readFileSync(file, "utf8");
    expect(text).not.toContain(message);
    expect(text).not.toContain(password);
  }
});

it.each(["ambiguous-create", "autostart", "autostart-type", "binding", "reassigned", "wrong-parent", "wrong-parent-alias", "conflicting-child",
  "other-id", "game-started", "collision", "corrupt", "wrong-module", "wrong-detail"])(
  "halts on %s without a second create or any deletion", async reason => {
    fault = reason;
    const report = await cli([...batch, "--execute"]);
    expect(report.success).toBe(false);
    expect(count("ADSModule/CreateInstance")).toBe(1);
    expect(report.pair[0].restored).toBe(false);
    expect(fs.readFileSync(journal, "utf8")).toContain(managers[0].InstanceID);
    expect(calls.at(-1)?.operation).toBe("Core/Logout");
    expect(calls.some(c => /Delete|Trash|Core\/Start|Core\/Stop/.test(c.operation))).toBe(false);
    if (reason !== "corrupt") expect(count("FileManagerPlugin/CreateDirectory")).toBe(0);
    if (!["collision", "corrupt"].includes(reason)) expect(count("ADSModule/StopInstance")).toBe(0);
    if (reason === "wrong-detail") expect(count("ADSModule/StartInstance")).toBe(0);
  });

it.each(["limited", "rejected-read"])("counts a %s optional method separately from successful restoration", async reason => {
  fault = reason;
  const report = await cli([...batch, "--execute"]);
  expect(report.success).toBe(reason === "limited");
  expect(report.execution).toMatchObject({ defaultReadsSucceeded: 11, defaultReadsTotal: 12,
    skipped: reason === "limited" ? 2 : 0, failed: reason === "limited" ? 0 : 2 });
  expect(count("Core/AsyncTest")).toBe(reason === "limited" ? 0 : 2);
  expect(count("ADSModule/StopInstance")).toBe(2);
  expect(report.pair).toMatchObject([{ restored: true }, { restored: true }]);
});

it("reserves a new private result file before login and refuses to overwrite a previous result", async () => {
  fault = "name";
  const result = await cli([...batch, "--save-report"]);
  const file = path.join(root, "lab-reports", "TRIAL1.preview.json");
  const before = fs.readFileSync(file, "utf8");
  expect(JSON.parse(before)).toEqual(result);
  expect(result.failure).toBe("lab-name-or-id-in-use");
  const requests = calls.length;
  expect((await cli([...batch, "--save-report"])).failure).toBe("cannot-reserve-lab-report");
  expect(fs.readFileSync(file, "utf8")).toBe(before);
  expect(calls.length).toBe(requests);
});

it("refuses missing or unsafe batch names, targets, ports and inline credentials without connecting", async () => {
  for (const flags of [[], ["--batch", "../other"], [...batch, "--target", "name"], [...batch, "--first-port", "80"],
    [...batch, "--java-template", "--private-panel"], [...batch, "--java-template", "--first-port", "8321"],
    [...batch, "--first-port", "65535"], [...batch, "--two-factor=123456"], [...batch, "--execute", "--execute"]]) {
    expect((await cli(flags)).success).toBe(false);
  }
  expect(calls).toHaveLength(0);
  expect(fs.readdirSync(root)).toHaveLength(0);
});
