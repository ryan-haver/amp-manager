import { createHash } from "node:crypto";
import { expect, it } from "vitest";

const path = "../../../scripts/lib/amp-lab-label.mjs";
const lab = "../../../scripts/lib/amp-lab.mjs";
const { checkLabLabel } = await import(path);
const { inventory } = await import(lab);

function fixture(fault = "") {
  const target = "2900f909-0000-0000-0000-000000000020";
  const items = ["A", "B"].map((slot, index) => ({
    slot, name: "Minecraft0" + index, friendly: "MMLabTRIAL1" + slot + "-12345678abcd",
    id: "2900f909-0000-0000-0000-00000000001" + index, binding: "127.0.0.1", port: 8300 + index,
  }));
  const item = items[0], sourceSHA256 = "3".repeat(64);
  const alias = "MMLabCheckA-" + createHash("sha256")
    .update(JSON.stringify(["display-label", sourceSHA256, item.id])).digest("hex").slice(0, 12);
  const rows = items.map(row => ({ InstanceID: row.id, InstanceName: row.name, FriendlyName: row.friendly,
    IP: row.binding, Port: row.port, Module: "Minecraft", Running: false, Suspended: false, StartOnBoot: false,
    CustomMountBindings: { source: "local" } }));
  const result: { label?: Record<string, boolean> } = {};
  const notes: string[] = [], writes: string[] = [];
  let reads = 0;
  async function view() {
    reads++;
    const selected = rows[0];
    if (fault === "unrelated" && reads === 1) rows.push({ ...rows[1], InstanceID: target, InstanceName: "other",
      FriendlyName: " " + alias.toUpperCase(), Port: 8400 });
    if (fault === "returned" && reads === 5) selected.FriendlyName = item.friendly;
    if (fault === "collision") rows[1].InstanceName = " " + alias.toUpperCase();
    if (fault === "own-alias") selected.FriendlyName = alias;
    if (fault === "malformed") Object.assign(rows[1], { Suspended: undefined });
    if (fault === "suspended") selected.Suspended = true;
    if (fault === "peer-start" && reads === 2) rows[1].Running = true;
    if (fault === "slow-lost" && reads === 6) selected.FriendlyName = alias;
    if (fault === "slow" && reads === 5) selected.FriendlyName = alias;
    if (fault === "reused" && reads === 6) selected.InstanceID = target;
    if (fault === "foreign" && reads === 5) selected.FriendlyName = "other";
    if (fault === "settings" && reads === 5) selected.CustomMountBindings.source = "new";
    if (fault === "port" && reads === 4) selected.Port++;
    if (fault === "boot" && reads === 6) selected.StartOnBoot = true;
    if (fault === "late" && reads === 9) selected.FriendlyName = alias;
    if (fault === "unstable" && reads === 4) selected.FriendlyName = item.friendly;
    if (fault === "label-race" && reads === 6) selected.FriendlyName = item.friendly;
    return inventory([{ InstanceID: target, IsRemote: false, AvailableInstances: rows }]);
  }
  async function controller(op: string, body: Record<string, string>, verify: () => Promise<void>) {
    expect(op).toBe("ADSModule/UpdateInstanceInfo");
    expect(body).toEqual({ InstanceId: item.id, FriendlyName: writes.length ? item.friendly : alias, SaveOnly: true });
    writes.push(body.FriendlyName);
    if (fault !== "ignored" && !(fault.startsWith("slow") && writes.length === 1) &&
        !(fault === "restore-ignored" && writes.length === 2)) rows[0].FriendlyName = body.FriendlyName;
    if ((["lost", "slow-lost"].includes(fault) && writes.length === 1) ||
        fault === "restore-lost" && writes.length === 2) throw new Error("response lost");
    await verify();
  }
  function note(name: string) {
    notes.push(name);
    if (name === fault) throw new Error("interrupted local journal");
  }
  if (fault === "unowned") item.friendly = "guest";
  const run = (execute = true) => checkLabLabel({ item, source: { items, target, sourceSHA256 },
    note, result, view, controller, execute, pause: async () => {} });
  return { item, rows, run, notes, writes, result, alias };
}

it("never updates a label during preview", async () => {
  const f = fixture();
  await f.run(false);
  expect(f.writes).toEqual([]);
  expect(f.notes).toEqual([]);
  expect(f.result).toEqual({ label: { ready: true } });
});

it.each(["ok", "slow"])("requires two observations of each label and a final stopped-state check (%s)", async fault => {
  const f = fixture(fault);
  const verify = await f.run();
  expect(f.notes).toEqual(["label-change-requested", "label-change-verified", "label-restore-requested", "label-restore-verified"]);
  expect(f.writes).toEqual([f.alias, f.item.friendly]);
  expect(f.result.label?.verified).toBeUndefined();
  await verify();
  expect(f.result).toEqual({ label: { ready: true, changed: true, restored: true, verified: true } });
  expect(f.notes.at(-1)).toBe("label-persistence-verified");
});

it.each(["collision", "own-alias", "malformed", "suspended", "unowned", "peer-start", "label-change-requested"])(
  "refuses unsafe label preflight (%s)", async fault => {
    const f = fixture(fault);
    await expect(f.run()).rejects.toThrow();
    expect(f.writes).toEqual([]);
  });

it.each(["lost", "slow-lost", "label-change-verified", "label-restore-requested", "label-restore-verified", "restore-lost"])(
  "restores exactly once despite a lost response or journal error (%s)", async fault => {
    const f = fixture(fault);
    await expect(f.run()).rejects.toThrow();
    expect(f.rows[0].FriendlyName).toBe(f.item.friendly);
    expect(f.writes).toEqual([f.alias, f.item.friendly]);
    expect(f.result.label?.verified).toBeUndefined();
  });

it.each(["port", "boot", "reused", "foreign", "ignored", "settings", "unstable", "label-race", "restore-ignored"])(
  "does not repeat a rejected write or overwrite an unowned change (%s)", async fault => {
    const f = fixture(fault);
    await expect(f.run()).rejects.toThrow();
    expect(f.writes).toHaveLength(fault === "restore-ignored" ? 2 : 1);
    expect(f.result.label?.restored).toBeUndefined();
  });

it.each([["unrelated", "lab-label-collision"], ["returned", "lab-label-restoration-unconfirmed"]])(
  "does not claim a label owned or restored by a concurrent edit (%s)", async (fault, reason) => {
    const f = fixture(fault);
    await expect(f.run()).rejects.toThrow(reason);
    expect(f.writes).toEqual(fault === "unrelated" ? [] : [f.alias]);
    expect(f.result.label?.restored).toBeUndefined();
  });

it("refuses a changed label following the manager restart", async () => {
  const f = fixture("late");
  const verify = await f.run();
  await expect(verify()).rejects.toThrow();
  expect(f.writes).toHaveLength(2);
  expect(f.result.label?.verified).toBeUndefined();
});
