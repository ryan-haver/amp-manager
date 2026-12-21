// Exercise the real save transport, game runner, journal and evidence checks
// against an in-memory manager. No listener, credentials or AMP route required.
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { gzipSync } from "node:zlib";
import os from "node:os";
import path from "node:path";
import type { newScoreSchedule } from "./lab-score-fixtures.js";

type Row = Record<string, any>;
const sha = (data: string) => createHash("sha256").update(data).digest("hex");
const settings: Row = {
  "Minecraft.ServerType": "Official", "Minecraft.LevelName": "world", "Minecraft.SkipEULACheck": false,
  "Minecraft.ViewDistance": 4, "Minecraft.SimulationDistance": 4, "Minecraft.SpecificVersion": "26.4 (release)",
  "Game.Whitelist": true, "Game.EnforceWhitelist": true, "Limits.MaxPlayers": 1, "Limits.SleepMode": false,
  "Limits.SleepOnStart": false, "Java.MaxHeapSizeMB": 1024,
};
const jar = "minecraft_server.jar", size = 2 ** 20, digest = "0".repeat(32);
const files = new Map([
  ["server.properties", Buffer.from("online-mode=true\nwhite-list=true\nenforce-whitelist=true\nserver-port=25571")],
  ["eula.txt", Buffer.from("eula=true")], ["ops.json", Buffer.from("[]")], ["whitelist.json", Buffer.from("[]")],
]);

export async function scoreRecovery(scheduleFactory: typeof newScoreSchedule, slot: "A" | "B", fault = "") {
  assert(process.env.AMP_STATE_DIR);
  const state = path.relative(os.tmpdir(), path.resolve(process.env.AMP_STATE_DIR));
  assert(state && !state.startsWith("..") && !path.isAbsolute(state), "Use an isolated temporary test state");
  const save = "../../../scripts/lib/amp-lab-save.mjs", evidence = "../../../scripts/lib/amp-evidence.mjs";
  const exit = "../../../scripts/lib/amp-exit-evidence.mjs";
  const { captureWorld, stageWorld, playRestoredWorld, measureSave } = await import(save);
  const { createEvidence } = await import(evidence);
  const { scoreEvents, verifyRestoredExit } = await import(exit);
  const item = { slot, id: randomUUID() };
  const source: Row = { sourceSHA256: sha(randomUUID()), version: "26.4",
    package: { size, fingerprint: sha(JSON.stringify([jar, size, digest])) },
    gameProof: { install: sha("install"), reload: sha("reload") } };
  const hash = sha(item.id + source.sourceSHA256);
  const objective = "mm" + hash.slice(0, 10), score = 100000 + parseInt(hash.slice(10, 15), 16);
  const query = "scoreboard players get AmpProbe " + objective;
  const response = "AmpProbe has " + score + " [" + objective + "]";
  const original = gzipSync(Buffer.alloc(48, 10));
  const worlds = new Map<string, Buffer | undefined>([["world", original]]);
  const schedule = scheduleFactory(fault);
  const lines: string[] = [];
  let game = "Stopped", exercise = "snapshot", readyReads = 0;
  const listing = (dir: string) => {
    if (dir === "") return [
      { Filename: jar, SizeBytes: size, IsDirectory: false },
      ...[...files].map(([Filename, data]) => ({ Filename, SizeBytes: data.length, IsDirectory: false })),
      ...[...worlds.keys()].map(Filename => ({ Filename, IsDirectory: true })),
    ];
    assert(worlds.has(dir));
    const data = worlds.get(dir);
    return data ? [{ Filename: "level.dat", SizeBytes: data.length, IsDirectory: false }] : [];
  };
  const bytes = (path: string) => {
    const data = files.get(path) ?? worlds.get(path.replace(/\/level\.dat$/, ""));
    assert(data);
    return data;
  };
  const manager = {
    listDirectory: listing,
    readFileChunk: (path: string, offset: number, count: number) => {
      const data = bytes(path).subarray(offset, offset + count);
      return { base64Data: data.toString("base64"), bytesRead: data.length };
    },
    writeFileChunk: (path: string, data: string, offset: number, id: unknown, last: boolean) => {
      assert.match(path, /^mm-(?:p-)?stage-[0-9a-f]{16}\/level\.dat$/);
      const dir = path.split("/")[0];
      assert(worlds.has(dir) && !worlds.get(dir) && !offset && !id && last);
      worlds.set(dir, Buffer.from(data, "base64"));
      return { Status: true };
    },
  };
  function currentCopy() {
    const key = exercise === "scorepulse" ? "mm-p-held-" : "mm-held-";
    assert.equal(worlds.get(key + source.snapshot.digest.slice(0, 16)), original);
    const copy = worlds.get("world");
    assert(copy && copy !== original);
    assert.deepEqual(copy, original);
  }
  function request(op: string, args: Row) {
    switch (op) {
      case "Core/GetStatus":
        if (exercise === "scorepulse" && fault === "not-ready" && game === "Ready" && ++readyReads === 2) {
          return { State: "Stopping" };
        }
        return { State: game };
      case "Core/GetModuleInfo": return { InstanceId: item.id };
      case "Core/GetTasks": return [];
      case "Core/GetUserList": return {};
      case "Core/GetUpdates": return { ConsoleEntries: lines.splice(0).map(Contents => ({ Contents })) };
      case "Core/GetConfigs": return args.nodes.map((Node: string) => ({ Node, CurrentValue: settings[Node.slice("MinecraftModule.".length)] }));
      case "Core/GetConfig": return { Node: args.node, CurrentValue: settings[args.node.slice("MinecraftModule.".length)] };
      case "FileManagerPlugin/CalculateFileMD5Sum": assert.equal(args.FilePath, jar); return { Result: digest };
      case "FileManagerPlugin/GetDirectoryListing": return listing(args.Dir);
      case "FileManagerPlugin/ReadFileChunk": return { Result: bytes(args.Filename).toString("base64") };
      case "FileManagerPlugin/CreateDirectory":
        assert.equal(game, "Stopped");
        assert.match(args.NewPath, /^mm-(?:p-)?stage-[0-9a-f]{16}$/);
        assert(!worlds.has(args.NewPath));
        worlds.set(args.NewPath, undefined);
        break;
      case "FileManagerPlugin/RenameDirectory":
        assert.equal(game, "Stopped");
        assert(worlds.has(args.oldDirectory) && !worlds.has(args.NewDirectoryName));
        worlds.set(args.NewDirectoryName, worlds.get(args.oldDirectory));
        worlds.delete(args.oldDirectory);
        break;
      case "Core/Start":
        currentCopy();
        assert.equal(game, "Stopped");
        game = "Ready";
        break;
      case "Core/Stop":
        assert.equal(game, "Ready");
        currentCopy();
        worlds.get("world")![4]++;
        game = "Stopped";
        break;
      case "Core/SendConsoleMessage":
        assert.equal(exercise, "playback");
        assert.equal(args.message, query);
        lines.push(response);
        break;
      default: {
        assert.equal(exercise, "scorepulse");
        if (op !== "Core/GetScheduleData") assert.equal(game, "Ready");
        const answer = schedule.request(op, args);
        if (op === "Core/RunEventTriggerImmediately") {
          currentCopy();
          assert.equal(schedule.job()?.ParameterMapping.Input, query);
          lines.push(query, fault === "wrong" ? response.replace(String(score), "7") : response);
        }
        return answer;
      }
    }
    return { Status: true };
  }
  const scope = "lab-" + slot;
  const history: Row = {};
  const list = "FileManagerPlugin/GetDirectoryListing", read = "FileManagerPlugin/ReadFileChunk";
  const persistence = ["Core/GetStatus", list, list, read, read];
  // Model the eight manager checks before and after each recheck. The
  // complete CLI test also executes those calls through the SDK.
  const wrap = (names: string[]) => names.map(operation => ({ operation, scope, ok: true }));
  for (exercise of ["snapshot", "stageworld", "playback", "scorepulse"]) {
    const { report, check } = createEvidence();
    const events: string[] = [];
    const result: Row = report.recheck = { slot, exercise };
    const local = (op: string, args: Row = {}, verify?: (value: unknown) => Promise<void>) =>
      check(scope, op, async () => request(op, args), verify);
    const identity = () => check("controller", "ADSModule/GetInstances", async () => [{}]);
    const stopped = async () => {
      await identity();
      assert.equal((await local("Core/GetStatus")).State, "Stopped");
    };
    const options = {
      exercise, item, source, result, manager, stopped, local,
      note: (name: string) => {
        if (fault === "journal" && name === "score-task-delete-requested") throw new Error("full");
        events.push(name);
      },
      checkedFile: (op: string, run: () => unknown) => check(scope, "FileManagerPlugin/" + op, run),
      verifyManager: async () => { await identity(); assert.equal((await local("Core/GetModuleInfo")).InstanceId, item.id); },
    };
    report.checks.push(...wrap(["Core/Login", "Core/GetModuleInfo", "Core/GetAPISpec", ...persistence]));
    if (exercise === "snapshot") {
      source.worldPlan = await measureSave(local);
      await captureWorld(options);
      source.snapshot = result.snapshot;
      history.worldplan = { recheck: { worldPlan: source.worldPlan } };
      continue;
    }
    if (exercise === "scorepulse") await local("Core/GetScheduleData");
    if (exercise !== "playback") await stageWorld(options);
    if (exercise !== "stageworld") {
      delete result.originalWorldIntact;
      const play = () => playRestoredWorld(options);
      if (exercise === "scorepulse" && fault) {
        const message = fault === "wrong" ? "unexpected-scheduled-score" : fault === "journal" ? "schedule-journal-failed"
          : fault === "not-ready" ? "game-no-longer-ready" : fault;
        await assert.rejects(play, { message });
        assert(!result.restoredScoreVerified);
      } else await play();
      assert.equal(worlds.get("world"), original);
      assert(result.gameStopped && result.playedCopyHeld && result.originalWorldIntact);
      assert.equal(game, "Stopped");
    }
    report.checks.push(...wrap([...persistence, "Core/GetStatus", "Core/GetTasks", "Core/Logout"]));
    result.originalsIntact = true;
    if (exercise !== "scorepulse") {
      history[exercise] = report;
      source.gameProof = { ...source.gameProof, [exercise]: sha(JSON.stringify(report)) };
      continue;
    }
    assert(schedule.restored());
    assert.equal(schedule.ran(), fault === "not-ready" ? 0 : 1);
    assert(!report.checks.some((c: Row) => c.operation === "Core/SendConsoleMessage"));
    const verify = () => verifyRestoredExit(report, history,
      (r: Row) => r.checks.filter((c: Row) => c.scope === scope), "scorepulse");
    if (fault) assert.throws(verify);
    else {
      assert.deepEqual(events, scoreEvents);
      verify();
    }
  }
}
