import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { privateBot, runBot } from "./bot-command-fixture.js";

class Goal {
  args: unknown[];
  constructor(...args: unknown[]) { this.args = args; }
}
const modules = {
  "minecraft-data": () => ({}),
  "mineflayer-pathfinder": {
    pathfinder: vi.fn(), Movements: class {},
    goals: { GoalBlock: Goal, GoalNear: Goal, GoalFollow: Goal },
  },
};
function fixture(guide = false, env: Record<string, string> = privateBot, args: string[] = []) {
  const sample = runBot(guide ? "adventure-guide-bot" : "pathfinding-test", env, { modules, args });
  const { bot } = sample;
  const players: Record<string, { entity: object }> = { Ada: { entity: {} }, Lee: { entity: {} } };
  const setGoal = vi.fn((goal: Goal | null, dynamic = false) => { bot.emit("goal_updated", goal, dynamic); });
  const setMovements = vi.fn();
  Object.assign(bot, { players, username: "Guide", pathfinder: { setGoal, setMovements } });
  const chat = (text: string, name = "Ada") => bot.emit("chat", name, text);
  const messages = () => bot.chat.mock.calls.map(([line]) => String(line));
  const goal = () => setGoal.mock.calls.at(-1)![0]!;
  const state = sample.exports.tourState;
  return { ...sample, setGoal, setMovements, goal, chat, messages, state, players };
}
const tick = (ms = 0) => vi.advanceTimersByTimeAsync(ms);

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

it("uses bot events, snapshots the start and respects zero coordinates", async () => {
  const f = fixture(false, { ...privateBot, MC_TARGET_X: "0", MC_TARGET_Y: "71", MC_TARGET_Z: "0", MC_MAX_DISTANCE: "5" });
  f.bot.emit("spawn");
  await tick(3000);
  expect(f.setMovements).toHaveBeenCalledWith(expect.objectContaining({ canDig: false, allowParkour: false }));
  expect(f.goal().args).toEqual([0, 71, 0]);
  f.bot.emit("path_update", { status: "partial" });
  f.bot.emit("path_update", { status: "success", path: [1, 2, 3] });
  f.bot.emit("goal_reached", new Goal());
  await tick(125);
  expect(f.exits).toEqual([]);
  Object.assign(f.bot.entity.position, { x: 0, y: 71, z: 0 });
  f.bot.emit("goal_reached", f.goal());
  await tick();
  f.bot.emit("end");
  expect(f.exits).toEqual([0]);
  expect(f.report()).toMatchObject({ targetPosition: { x: 0, y: 71, z: 0 },
    pathUpdate: { status: "success", pathLength: 3 }, totalMoved: 3.3, pathfindingDuration: "125ms" });
  expect(f.bot.listenerCount("goal_reached")).toBe(0);
  expect(f.setGoal).toHaveBeenLastCalledWith(null);
  expect(vi.getTimerCount()).toBe(0);
});

it.each(["absent", "invalid", "empty", "nan", "far", "bad-limit", "position", "zero"])(
  "rejects an unusable plugin, start or target (%s)", async mode => {
    const env: Record<string, string> = {};
    if (mode === "invalid") env.MC_TARGET_X = "2xyz";
    if (mode === "empty") env.MC_TARGET_Y = " ";
    if (mode === "nan") env.MC_TARGET_Z = "NaN";
    if (mode === "far") env.MC_MAX_DISTANCE = "2";
    if (mode === "bad-limit") env.MC_MAX_DISTANCE = "invalid";
    if (mode === "zero") env.MC_MAX_DISTANCE = "0";
    const f = fixture(false, env);
    if (mode === "absent") Reflect.deleteProperty(f.bot, "pathfinder");
    if (mode === "position") f.bot.entity.position.x = Infinity;
    f.bot.emit("spawn");
    await tick(3000);
    expect(f.exits).toEqual([1]);
    expect(f.setGoal.mock.calls.filter(([goal]) => goal)).toEqual([]);
    expect(f.report().summary.failed).toBe(1);
  });

it.each(["set", "clear", "wrong-position", "changed", "stopped", "noPath", "timeout", "deadline"])(
  "releases navigation subscriptions and reports failure (%s)", async mode => {
    const f = fixture();
    if (mode === "set") f.setGoal.mockImplementationOnce(() => { throw new Error("pathfinder unavailable"); });
    f.bot.emit("spawn");
    await tick(3000);
    if (mode === "clear") f.setGoal.mockImplementationOnce(() => { throw new Error("cannot stop"); });
    if (mode === "deadline") await tick(30000);
    if (mode === "changed") f.bot.emit("goal_updated", new Goal());
    if (mode === "stopped") f.bot.emit("path_stop");
    if (mode === "wrong-position") f.bot.emit("goal_reached", f.goal());
    if (mode === "clear" || mode === "noPath" || mode === "timeout") f.bot.emit("path_update", { status: mode === "clear" ? "noPath" : mode });
    await tick();
    expect(f.exits).toEqual([1]);
    expect(f.report().summary.failed).toBeGreaterThan(0);
    if (mode === "deadline") expect(f.report().pathfindingDuration).toBe("30000ms");
    if (mode === "clear") expect(f.report().tests.at(-1).name).toBe("Stop Navigation");
    for (const name of ["goal_reached", "path_update", "goal_updated", "path_stop"]) expect(f.bot.listenerCount(name)).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

it("shows route choices, ignores echoes and recognizes guide commands", async () => {
  const f = fixture(true, {}, ["custom-host", "25574", "mods"]);
  expect(f.createBot).toHaveBeenCalledWith(expect.objectContaining({ host: "custom-host", port: 25574, username: "GuideBot" }));
  f.bot.emit("spawn");
  f.chat("!help", "Guide");
  f.chat("random chat");
  expect(f.messages()).toEqual([]);
  await tick(2000);
  f.chat("!help");
  f.chat("!tour list");
  f.chat("Hey Guide!");
  f.chat("!tour start constructor");
  f.chat("!follow", "Missing");
  expect(f.messages().join("\n")).toMatch(/adventure guide[\s\S]*Guide Commands[\s\S]*Available Tours[\s\S]*Hello Ada[\s\S]*not found[\s\S]*cannot see/);
  expect(f.state.isBusy).toBe(false);
  f.chat("!tour start");
  expect(f.state.activeTours.get("Ada").tour).toBe("mods");
  f.bot.emit("error", new Error("fixture error"));
  expect(f.errors.at(-1)).toContain("fixture error");
  f.bot.emit("end");
  await tick();
  expect(f.state.isBusy).toBe(false);
  expect(vi.getTimerCount()).toBe(0);
  f.bot.emit("kicked", "fixture");
  expect(f.exits).toEqual([1]);
});

it("uses dynamic follow goals and releases ownership on departure", async () => {
  const f = fixture(true);
  f.chat("!follow");
  expect(f.setGoal).toHaveBeenLastCalledWith(expect.any(Goal), true);
  expect(f.goal().args).toEqual([f.players.Ada.entity, 2]);
  f.chat("!follow", "Lee");
  f.chat("!tour start welcome", "Lee");
  f.chat("!stop", "Lee");
  f.bot.emit("physicsTick");
  expect(f.setGoal).toHaveBeenCalledTimes(1);
  f.players.Ada.entity = { id: 7 };
  f.bot.emit("physicsTick");
  expect(f.setGoal).toHaveBeenCalledTimes(2);
  expect(f.goal().args[0]).toBe(f.players.Ada.entity);
  delete f.players.Ada;
  f.bot.emit("physicsTick");
  expect(f.state.isBusy).toBe(false);
  f.chat("!follow", "Lee");
  f.bot.emit("playerLeft", { username: "Lee" });
  expect(f.state.followMode.size).toBe(0);
  f.chat("!follow", "Lee");
  f.process.emit("SIGINT");
  expect(f.state.isBusy).toBe(false);
  await tick(1000);
  expect(f.bot.quit).toHaveBeenCalledOnce();
  expect(f.exits).toEqual([0]);
});

it("accepts a new request if pathfinder rejects a follow or stop", () => {
  const f = fixture(true, {});
  const reject = () => { throw new Error("disabled"); };
  f.setGoal.mockImplementationOnce(reject);
  f.chat("!follow");
  expect(f.state.isBusy).toBe(false);
  expect(f.messages().at(-1)).toContain("could not start");
  f.chat("!follow");
  expect(f.state.isBusy).toBe(true);
  f.setGoal.mockImplementationOnce(reject);
  f.chat("!stop");
  expect(f.errors.at(-1)).toMatch(/clear the guide/);
  expect(f.state.followMode.size).toBe(0);
  expect(f.state.isBusy).toBe(false);
});

it("finishes a route with a timed-out stop and reports only the arrivals", async () => {
  const f = fixture(true, {});
  const stops = f.exports.tours.welcome.stops;
  f.chat("!tour start");
  expect(f.state.currentStop).toBe(stops[0]);
  await tick(60000);
  expect(f.errors.at(-1)).toContain("Navigation timeout");
  expect(f.bot.listenerCount("goal_reached")).toBe(0);
  await tick(2000);
  for (const stop of stops.slice(1)) {
    expect(f.state.currentStop).toBe(stop);
    expect(f.goal().args).toEqual([stop.x, stop.y, stop.z, stop.radius]);
    f.bot.emit("goal_reached", f.goal());
    await tick(stop.message.length * 1500 + stop.waitTime);
  }
  expect(f.messages().at(-1)).toContain(`reached ${stops.length - 1} of ${stops.length}`);
  expect(f.state.isBusy).toBe(false);
  expect(f.state.currentStop).toBeNull();
  expect(f.bot.listenerCount("goal_reached")).toBe(0);
  expect(vi.getTimerCount()).toBe(0);
});

it.each(["approach", "arrived", "message", "last-message", "pause", "failed"])(
  "cancels during %s without interfering with a new tour by the same player", async phase => {
    const f = fixture(true);
    f.chat("!tour start welcome");
    const stop = f.state.currentStop;
    if (phase === "failed") {
      f.bot.emit("path_update", { status: "noPath" });
      await tick();
    } else if (phase !== "approach") {
      f.bot.emit("goal_reached", f.goal());
      if (phase !== "arrived") {
        const speaking = stop.message.length * 1500;
        await tick(phase === "pause" ? speaking : phase === "last-message" ? speaking - 10 : 50);
      }
    }
    f.chat("!stop");
    expect(f.state.currentStop).toBeNull();
    expect(f.bot.listenerCount("goal_reached")).toBe(0);
    f.chat("!tour start adventure");
    const count = f.messages().length;
    await tick(19000);
    expect(f.state.activeTours.get("Ada").tour).toBe("adventure");
    expect(f.messages()).toHaveLength(count);
    expect(f.bot.listenerCount("goal_reached")).toBe(1);
    f.chat("!stop");
    await tick();
    expect(f.bot.listenerCount("goal_reached")).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });
