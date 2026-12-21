import { createHash } from "node:crypto";
import { expect, it, vi } from "vitest";

vi.mock("node:timers/promises", async original => ({
  ...await original<typeof import("node:timers/promises")>(), setTimeout: async () => {},
}));
vi.mock("../../../scripts/lib/amp-lab-world.mjs", () => ({ verifyStoppedWorld: vi.fn() }));

const script = "../../../scripts/lib/amp-lab-controls.mjs";
const { viewNode, inspectManagerControl, applyManagerControl, interruptedView } = await import(script);
const item = { slot: "A", name: "Minecraft00" };
const source = { gameProof: { reload: "a".repeat(64) }, sourceSHA256: "1".repeat(64) };

it("matches the original single-session interruption only to the ordered controller write", () => {
  const scope = "lab-A";
  const control = (operation: string) => ({ operation, scope: "controller", ok: true });
  const manager = (operation: string) => ({ operation, scope, ok: true });
  const report = {
    mode: "execute", success: false, requireFullCatalog: true,
    recheck: { ...source, slot: "A", exercise: "adsview", started: true, stopped: false, persisted: true,
      packageVerified: true, worldVerified: true, managerControl: { initial: true } },
    authentication: { scope: "controller", signedIn: true, logout: "confirmed" },
    managerAuthentication: [{ scope, signedIn: true, logout: "failed" }],
    checks: [
      ...["Core/Login", "Core/GetModuleInfo", "Core/GetAPISpec", "ADSModule/GetInstance"].map(control),
      { ...control("ADSModule/StartInstance"), acknowledged: true, confirmed: true },
      control("ADSModule/ManageInstance"), ...["Core/Login", "Core/GetModuleInfo", "Core/GetAPISpec", "Core/GetConfig"].map(manager),
      { ...control("ADSModule/SetInstanceConfig"), ok: false, acknowledged: true, confirmed: false },
      { ...manager("Core/Logout"), ok: false }, control("Core/Logout"),
    ],
  };
  const read = () => {
    const saved = JSON.stringify(report);
    const events = ["start-requested", "manager-started", "persistence-verified", "manager-change-requested"]
      .map(event => ({ event, slot: "A" }));
    return { saved, history: [...events, { event: "result", report }].map(e => JSON.stringify(e)).join("\n") };
  };
  expect(interruptedView(source, "A", read)).toBe(createHash("sha256").update(JSON.stringify(report)).digest("hex"));
  report.checks.splice(-1, 0, manager("Core/SetConfig"));
  expect(() => interruptedView(source, "A", read)).toThrow("unverified-view-interruption");
  report.checks.splice(-2, 1, control("ADSModule/StopInstance"));
  expect(() => interruptedView(source, "A", read)).toThrow("unverified-view-interruption");
});

function viewTrial(fault: string) {
  const writes: string[] = [], events: string[] = [];
  const result: Record<string, any> = { managerControl: { initial: true } };
  const before = fault === "initial" || fault === "missing";
  const recovery = fault === "recovery" || fault === "repeated";
  let value = fault === "invalid" ? "6" : "5";
  const local = async (operation: string, body: { node: string; value?: string }, verify: () => Promise<void>) => {
    if (operation === "Core/GetTasks") return fault === "busy" ? [{}] : [];
    if (operation === "Core/GetUserList") return fault === "player" ? { user: true } : {};
    expect(body.node).toBe(viewNode);
    if (operation === "Core/GetConfig") return { Node: viewNode, CurrentValue: value, ReadOnly: fault === "locked" };
    expect(operation).toBe("Core/SetConfig");
    expect(body.value).toBe("4");
    writes.push(body.value!);
    if (fault !== "ignored") value = body.value!;
    await verify();
    if (fault === "drift") value = "5";
  };
  const run = () => inspectManagerControl({ exercise: recovery ? "recoverview" : "adsview",
    source: fault === "missing" ? {} : fault === "repeated" ? { ...source, interruptedView: "x" } : source, item,
    local, stopped: vi.fn(), lookup: async () => ({ Suspended: false }), result, note: (event: string) => {
      events.push(event);
      if (event === "manager-restore-requested" && fault === "journal") throw new Error("journal unavailable");
    },
  }, !before && fault !== "recovery");
  return { run, result, writes, events, value: () => value };
}

it.each([
  ["missing", "invalid-game-evidence"], ["recovery", "unverified-view-interruption"], ["repeated", "unverified-view-interruption"],
  ["initial", "unexpected-lab-setting"], ["invalid", "unexpected-lab-setting"], ["locked", "unexpected-lab-setting"],
  ["busy", "game-not-idle"], ["player", "game-not-idle"], ["ignored", "manager-restore-unconfirmed"],
  ["drift", "manager-restore-unconfirmed"], ["journal", "journal unavailable"],
])("requires a stopped, verified manager and a stable view distance (%s)", async (fault, reason) => {
  const test = viewTrial(fault);
  await expect(test.run()).rejects.toThrow(reason);
  expect(test.writes).toEqual(["ignored", "drift", "journal"].includes(fault) ? ["4"] : []);
  if (fault === "journal") expect(test.value()).toBe("4");
  expect(test.events).not.toContain("manager-control-verified");
  expect(test.result.managerControl.reverified).toBeUndefined();
});

function pauseTrial(fault: string) {
  let suspended = false, reads = 0;
  const writes: boolean[] = [], events: string[] = [];
  const status: Record<string, boolean> = { initial: fault !== "initial" };
  const result = { exercise: fault === "other" ? "other" : "adspause", managerControl: status };
  const lookup = async () => {
    if (writes.length === 1) {
      if (fault === "ambiguous") return { Suspended: true, IsSuspended: false };
      if ((fault === "late" || fault === "last") && ++reads === (fault === "late" ? 22 : 43)) suspended = true;
      if (fault === "external" && ++reads === 2) suspended = false;
    }
    return { Suspended: suspended };
  };
  const controller = async (op: string, body: { Suspended: boolean }, verify: () => Promise<void>) => {
    expect(op).toBe("ADSModule/SetInstanceSuspended");
    expect(body).toEqual({ InstanceName: item.name, Suspended: !writes.length });
    writes.push(body.Suspended);
    if (!(body.Suspended && ["ignored", "late", "last"].includes(fault) || !body.Suspended && fault === "stuck")) {
      suspended = body.Suspended;
    }
    if (fault === "lost" && !body.Suspended) throw new Error("lost restore");
    await verify();
  };
  const note = (event: string) => {
    events.push(event);
    if (fault === "journal" && event === "manager-restore-requested") throw new Error("journal unavailable");
  };
  const verifyAgain = vi.fn(async () => {
    expect(suspended).toBe(false);
    if (fault !== "unchecked") status.reverified = true;
  });
  return { run: () => applyManagerControl({ item, result, note, controller, lookup, verifyAgain }),
    writes, status, verifyAgain, events, suspended: () => suspended };
}

it.each([
  ["initial", "unverified-manager-state"], ["other", "invalid-command-options"], ["ambiguous", "unverified-manager-state"],
  ["ignored", "manager-change-unconfirmed"], ["late", "manager-change-unconfirmed"], ["last", "manager-change-unconfirmed"], ["external", "manager-state-changed"],
  ["lost", "lost restore"], ["journal", "journal unavailable"], ["stuck", "manager-restore-unconfirmed"],
  ["unchecked", "manager-restore-unconfirmed"],
])("bounds suspension polling and restores a confirmed change once (%s)", async (fault, reason) => {
  const trial = pauseTrial(fault);
  await expect(trial.run()).rejects.toThrow(reason);
  const writes = ["initial", "other"].includes(fault) ? [] :
    ["ignored", "ambiguous", "external"].includes(fault) ? [true] : [true, false];
  expect(trial.writes).toEqual(writes);
  expect(trial.verifyAgain).toHaveBeenCalledTimes(Number(["ignored", "late", "last", "lost", "journal", "unchecked"].includes(fault)));
  if (["lost", "journal", "late", "last"].includes(fault)) expect(trial.suspended()).toBe(false);
});
