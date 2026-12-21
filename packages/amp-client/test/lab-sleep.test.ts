import { expect, it } from "vitest";

const moduleName = "../../../scripts/lib/amp-lab-exit.mjs";
const { sleepRestoredCopy, confirmSleepClosed, withEnabledSleep } = await import(moduleName);

function settingTrial(fault: string) {
  const mode = "MinecraftModule.Limits.SleepMode";
  const writes: string[] = [], events: string[] = [];
  let setting = fault === "enabled", launched = 0;
  const result = { exercise: "sleepcycle", entryVerified: true, entryHeld: fault !== "unowned", uploadVerified: true,
    extractedSave: true, restoredWorldActive: true, endpointVerified: true, existingWorld: true,
    packageVerified: true, onlineMode: true, allowlistEnabled: true, allowlistEnforced: true, eulaFile: true };
  const local = async (op: string, body?: { nodes: string[]; node: string; value: string }, ack?: () => Promise<void>) => {
    if (op === "Core/GetTasks") return fault === "task" ? [{}] : [];
    if (op === "Core/GetUserList") return fault === "player" ? { name: "hidden" } : {};
    if (op === "Core/GetConfigs") {
      const fields = body!.nodes;
      expect(fields).toEqual(["SleepMode", "SleepOnStart", "SleepDelayMinutes"].map(n => "MinecraftModule.Limits." + n));
      if (fault === "absent") return [];
      return [
        { Node: mode, CurrentValue: fault === "garbled" ? "yes" : String(setting), ReadOnly: fault === "locked" },
        { Node: fields[1], CurrentValue: fault === "on-start" },
        { Node: fault === "duplicate" ? mode : fields[2], CurrentValue: fault === "zero" ? 0 : fault === "timer" && launched ? "6" : "5" },
      ];
    }
    expect(op).toBe("Core/SetConfig");
    expect(body).toEqual({ node: mode, value: writes.length ? "false" : "true" });
    writes.push(body!.value);
    if (fault !== "noop") setting = body!.value === "true";
    if (fault === "lost" && writes.length === 1 || fault === "restore-lost" && writes.length === 2) throw new Error("response lost");
    await ack!();
    if (fault === "reverted" && writes.length === 2) setting = true;
  };
  const run = () => withEnabledSleep({ local, result, exercise: "sleepcycle", source: { gameProof: { playback: true } },
    stopped: async () => { if (fault === "running") throw new Error("game is running"); },
    note: (name: string) => {
      events.push(name);
      if (name === fault) throw new Error("journal unavailable");
    },
  }, async () => {
    launched++;
    expect(setting).toBe(true);
    if (fault === "launch") throw new Error("interrupted");
  });
  return { run, result, events, writes, status: () => ({ setting, launched }) };
}

it.each(["absent", "garbled", "enabled", "locked", "on-start", "zero", "duplicate", "unowned", "running", "player", "task", "sleep-setting-requested"])(
  "checks the original sleep mode, delay and idle state before a write (%s)", async fault => {
    const t = settingTrial(fault);
    await expect(t.run()).rejects.toThrow();
    expect(t.writes).toEqual([]);
    expect(t.status().launched).toBe(0);
  });

it.each(["lost", "launch", "restore-lost", "sleep-setting-verified", "sleep-setting-restore-requested", "sleep-setting-restored"])(
  "restores sleep mode after an interrupted change or launch (%s)", async fault => {
    const t = settingTrial(fault);
    await expect(t.run()).rejects.toThrow();
    expect(t.writes).toEqual(["true", "false"]);
    expect(t.status().setting).toBe(false);
  });

it.each([["timer", "sleep-timer-changed"], ["reverted", "sleep-setting-restore-unconfirmed"]])(
  "does not overwrite a concurrent change or claim a successful restore (%s)", async (fault, reason) => {
    const t = settingTrial(fault);
    await expect(t.run()).rejects.toThrow(reason);
    expect(t.writes).toEqual(fault === "timer" ? ["true"] : ["true", "false"]);
    expect(t.status()).toEqual({ launched: 1, setting: true });
    expect(t.events).not.toContain("sleep-setting-restored");
  });

it("does not launch or repeat an ignored sleep setting", async () => {
  const t = settingTrial("noop");
  await expect(t.run()).rejects.toThrow();
  expect(t.writes).toEqual(["true"]);
  expect(t.status()).toEqual({ launched: 0, setting: false });
});

it("confirms both changes to the sleep setting without altering the timer or wake mode", async () => {
  const t = settingTrial("ok");
  await t.run();
  expect(t.events).toEqual(["sleep-setting-requested", "sleep-setting-verified", "sleep-setting-restore-requested", "sleep-setting-restored"]);
  expect(t.result).toMatchObject({ sleepMode: { initialOff: true, enabled: true, restored: true } });
  expect(t.status()).toEqual({ launched: 1, setting: false });
  await expect(t.run()).rejects.toThrow();
  expect(t.writes).toEqual(["true", "false"]);
});

function exercise(fault: string) {
  const entry = { host: "127.0.0.1", port: 25571 };
  const calls: string[] = [], events: string[] = [];
  const flags = ["entryVerified", "entryHeld", "uploadVerified", "extractedSave", "restoredWorldActive", "scoreReloaded",
    "gameReady", "existingWorld", "packageVerified", "onlineMode", "allowlistEnabled", "allowlistEnforced", "eulaFile"];
  const result: { portChecks: (boolean | null)[]; sleepMode: { enabled: boolean }; manualSleep?: Record<string, boolean | number>; exercise: string } = {
    ...Object.fromEntries(flags.map(field => [field, field !== fault])),
    exercise: "sleepcycle", portChecks: [fault === "busy"], sleepMode: { enabled: fault !== "disabled" },
  };
  let polls = 0, closing = false;
  const local = async (method: string, body?: object, verify?: () => Promise<void>) => {
    calls.push(method);
    switch (method) {
      case "Core/GetStatus":
        if (closing) return { appState: fault === "restarted" ? "Ready" : "Stopped" };
        if (!calls.includes("Core/Sleep")) return { State: fault === "stopping" ? "Stopping" : 20 };
        polls++;
        if (fault === "wake" && polls > 1) return { State: "Ready" };
        if (fault === "fail") return { State: "Failed" };
        if (fault === "timeout" || fault === "delay" && polls <= 3) return { State: 45 };
        return { appState: 50 };
      case "Core/GetUserList": return fault === "player" || fault === "late-player" && polls ? { player: "hidden" } : {};
      case "Core/GetTasks": return fault === "task" ? [{}] : [];
      case "Core/Sleep":
        expect(body).toEqual({});
        if (fault === "lost") throw new Error("connection interrupted");
        if (fault !== "no-check") await verify!();
        return;
      default: throw new Error("unexpected method");
    }
  };
  const options = { result, item: { slot: "B" }, exercise: "sleepcycle", source: { gameProof: { playback: true }, snapshot: {}, worldPlan: {} },
    local, note: (event: string) => events.push(event),
    verifyManager: async () => ({ SupportsSleep: fault !== "unsupported" }),
    gameEndpoint: async (port: number) => {
      expect(port).toBe(entry.port);
      if (closing && fault === "switched") return { ...entry, port: port + 1 };
      if (fault === "different") return { ...entry, host: "other" };
      if (fault === "missing") return undefined;
      if (fault !== "no-port") result.portChecks.push(fault === "ambiguous" ? null :
        closing ? fault === "still-listening" || fault === "delay" && result.portChecks.length < 4 : fault !== "off");
      return entry;
    } };
  const pause = async (ms: number) => { expect(ms).toBe(1000); };
  return { calls, result, events, run: () => sleepRestoredCopy(options, entry, pause),
    close: () => { closing = true; return confirmSleepClosed(options, entry, pause); } };
}

it.each(["entryHeld", "scoreReloaded", "allowlistEnabled", "player", "task", "busy", "off", "ambiguous",
  "different", "missing", "no-port", "disabled", "unsupported", "stopping"])("refuses an unverified sleep target (%s)", async fault => {
  const f = exercise(fault);
  await expect(f.run()).rejects.toThrow();
  expect(f.calls).not.toContain("Core/Sleep");
  await expect(f.close()).rejects.toThrow();
});

it.each(["wake", "fail", "timeout", "lost", "no-check", "late-player"])("rejects uncertain sleep and allows a port check after cleanup (%s)", async fault => {
  const f = exercise(fault);
  await expect(f.run()).rejects.toThrow();
  await expect(f.run()).rejects.toThrow();
  expect(f.calls.filter(op => op === "Core/Sleep")).toHaveLength(1);
  expect(f.result.manualSleep?.confirmed).toBeUndefined();
  await f.close();
  expect(f.result.manualSleep?.closed).toBe(true);
  if (fault === "timeout") expect(f.result.manualSleep?.polls).toBe(90);
});

it.each(["still-listening", "switched", "restarted"])("requires the same idle endpoint before returning the save (%s)", async fault => {
  const f = exercise(fault);
  await f.run();
  await expect(f.close()).rejects.toThrow();
  expect(f.result.manualSleep?.closed).toBeUndefined();
  expect(f.events).not.toContain("sleep-port-released");
  if (fault === "still-listening") expect(f.result.manualSleep?.closedReads).toBe(15);
});

it.each(["ok", "delay"])("verifies two sleeping states and release of the original port (%s)", async fault => {
  const f = exercise(fault);
  await f.run();
  expect(f.result.portChecks).toEqual([false, true]);
  await f.close();
  expect(f.result.portChecks).toEqual(fault === "delay" ? [false, true, true, true, false] : [false, true, false]);
  expect(f.events).toEqual(["manual-sleep-requested", "manual-sleep-verified", "sleep-port-released"]);
  expect(f.result.manualSleep).toEqual({ owned: true, confirmed: true, closed: true, sleepingReads: 2,
    polls: fault === "delay" ? 5 : 2, closedReads: fault === "delay" ? 3 : 1 });
  await expect(f.run()).rejects.toThrow();
  await expect(f.close()).rejects.toThrow();
});
