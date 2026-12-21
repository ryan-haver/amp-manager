import { expect, it } from "vitest";

const modulePath = "../../../scripts/lib/amp-lab-exit.mjs";
const { stopRestoredCopy } = await import(modulePath);

const proofModule = "../../../scripts/lib/amp-exit-evidence.mjs";
const { recoveryOrder } = await import(proofModule);

const list = "FileManagerPlugin/GetDirectoryListing", read = "FileManagerPlugin/ReadFileChunk";
const write = "FileManagerPlugin/WriteFileChunk", mkdir = "FileManagerPlugin/CreateDirectory";
const idle = ["Core/GetStatus", "Core/GetTasks", "Core/GetUserList", list];
const tree = [list, list, list], prior = [list, read, list, read, list, read], current = [...tree, read, read, read];
function fixture(inventory: string[]) {
  const stage = ["Core/GetStatus", ...tree, ...inventory, ...tree, ...idle, mkdir, mkdir, mkdir, write, write, write,
    ...inventory, ...tree, ...inventory, ...tree, ...inventory, ...tree, ...Array(8).fill("end")];
  const play = Array(6).fill([...idle, ...tree, ...inventory, ...tree, "boundary"]).flat();
  return { stage, play };
}

it.each([prior, current].map(order => ({ order })))("projects only the complete inventory windows onto listing-first order", ({ order }) => {
  const { stage, play } = fixture(order);
  expect(recoveryOrder(stage, play, { directories: 2 })).toEqual(fixture(current));
  expect({ stage, play }).toEqual(fixture(order));
});

it.each(["tree", "missing", "additional", "wrong", "write", "guard", "swapped", "unexpected", "partial"])(
  "rejects drift in a reference inventory (%s)", fault => {
    const { stage, play } = fixture(prior);
    if (fault === "missing") play.splice(play.indexOf(read), 1);
    if (fault === "additional") stage.splice(stage.indexOf(read), 0, read);
    if (fault === "wrong") play[play.lastIndexOf(read)] = list;
    if (fault === "write") play[play.indexOf(read)] = write;
    if (fault === "guard") stage[stage.indexOf("Core/GetUserList")] = "Core/GetTasks";
    if (fault === "swapped") stage[stage.lastIndexOf(read) + 1] = "boundary";
    if (fault === "unexpected") play.splice(play.indexOf("boundary"), 0, ...idle, ...tree, ...prior, ...tree);
    if (fault === "partial") play.splice(play.indexOf("boundary") + 1);
    expect(() => recoveryOrder(stage, play, { directories: fault === "tree" ? 1 : 2 })).toThrow();
  });

const required = ["entryVerified", "entryHeld", "uploadVerified", "extractedSave", "restoredWorldActive",
  "scoreReloaded", "gameReady", "existingWorld", "packageVerified", "onlineMode", "allowlistEnabled",
  "allowlistEnforced", "eulaFile"];

function trial(fault: string) {
  const calls: string[] = [], events: string[] = [];
  let polls = 0, delays = 0;
  const result: Record<string, unknown> = { exercise: "forceexit",
    ...Object.fromEntries(required.map(field => [field, field !== fault])) };
  const local = async (method: string, body?: object, verify?: () => Promise<void>) => {
    calls.push(method);
    const started = calls.includes("Core/Kill");
    switch (method) {
      case "Core/GetStatus":
        if (!started) return { State: fault === "stopping" ? "Stopping" : "Ready" };
        polls++;
        if (fault === "stalled" || (fault === "restart" && polls > 1)) return { AppState: 20 };
        if (fault === "unknown") return { State: "unknown-value" };
        if (fault === "delay" && polls <= 2) return { state: "Stopping" };
        return { state: 0 };
      case "Core/GetTasks": return fault === (started ? "late-task" : "task") ? [{}] : [];
      case "Core/GetUserList": return fault === (started ? "late-player" : "player") ? { name: "hidden" } : {};
      case "Core/Kill":
        expect(body).toEqual({});
        if (fault === "lost") throw new Error("no response");
        if (fault !== "no-verify") await verify!();
        return;
      default: throw new Error("unexpected operation");
    }
  };
  const options = {
    result, item: { slot: "A" }, source: { gameProof: { playback: fault !== "source" }, snapshot: {}, worldPlan: {} },
    exercise: fault === "other" ? "reload" : "forceexit", local,
    verifyManager: async () => { if (fault === "identity") throw new Error("identity mismatch"); },
    note: (event: string) => {
      if (fault === "journal") throw new Error("unavailable");
      events.push(event);
    },
  };
  const run = () => stopRestoredCopy(options, async (ms: number) => { expect(ms).toBe(1000); delays++; });
  return { result, run, calls, events, delays: () => delays, polls: () => polls };
}

it.each([...required, "identity", "source", "other", "stopping", "journal", "task", "player"])(
  "blocks a forced exit before the write when missing %s", async fault => {
    const f = trial(fault);
    await expect(f.run()).rejects.toThrow();
    expect(f.calls).not.toContain("Core/Kill");
    expect(f.events).toEqual([]);
  });

it.each(["unknown", "restart", "stalled", "lost", "late-task", "late-player", "no-verify"])(
  "never repeats an unconfirmed forced exit on %s", async fault => {
    const f = trial(fault);
    await expect(f.run()).rejects.toThrow();
    await expect(f.run()).rejects.toThrow();
    expect(f.calls.filter(c => c === "Core/Kill")).toHaveLength(1);
    expect(f.result.gameStopped).toBeUndefined();
    expect(f.events).toEqual(["forced-exit-requested"]);
    if (fault === "stalled") {
      expect(f.polls()).toBe(60);
      expect(f.delays()).toBe(59);
    }
  });

it.each(["ok", "delay"])("confirms a stable idle process exit after %s", async fault => {
  const f = trial(fault);
  await f.run();
  expect(f.events).toEqual(["forced-exit-requested", "forced-exit-verified"]);
  expect(f.calls.slice(0, 4)).toEqual(["Core/GetStatus", "Core/GetTasks", "Core/GetUserList", "Core/Kill"]);
  expect(f.calls.slice(-9)).toEqual(Array(3).fill(["Core/GetStatus", "Core/GetTasks", "Core/GetUserList"]).flat());
  const expected = fault === "delay" ? 5 : 3;
  expect(f.result.forcedExit).toEqual({ owned: true, confirmed: true, stoppedReads: 3, polls: expected });
  expect(f.delays()).toBe(expected - 1);
  await expect(f.run()).rejects.toThrow();
  expect(f.calls.filter(op => op === "Core/Kill")).toHaveLength(1);
});
