import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
type Row = Record<string, any>;
export const accessCases = ["A", "B", "preview", "deny", "skipped", "changed", "running", "ambiguous", "unknown",
  "name", "invalid", "missing", "duplicate", "bad", "nested", "huge", "deep", "lost", "other", "alias"];

export async function accessCase(mode: string) {
  const checker = "../../../scripts/lib/amp-lab-access.mjs";
  const { checkManagerAccess } = await import(checker);
  const id = mode === "invalid" ? "other" : randomUUID();
  const target = mode === "B" ? id.replaceAll("-", "").toUpperCase() : id;
  const node = mode === "B" ? "ADSModule.Instances.Manage." + target : "Instances." + target + ".Manage";
  const item = { id, slot: mode === "B" ? "B" : "A" };
  const proof: Row = {}, calls: string[] = [], events: string[] = [];
  let checks = 0;
  const recheck = async () => {
    if (++checks === 1 && mode === "running" || checks === 2 && mode === "changed") throw new Error("identity-failed");
  };
  const controller = async (op: string, args?: Row, confirm?: (allowed: unknown) => Promise<void>) => {
    calls.push(op);
    if (op === "Core/GetPermissionsSpec") {
      assert.equal(args, undefined);
      if (mode === "missing") return [];
      if (mode === "other") return [{ Node: "Instances." + randomUUID() + ".Manage" }];
      if (mode === "name") return [{ Name: node, Description: node, Node: "Instances.*.Manage" }];
      if (mode === "alias") return [{ Node: node + ".Other" }];
      if (mode === "unknown") return [{ Node: "Other." + target + ".Manage" }];
      if (mode === "bad") return [null];
      if (mode === "nested") return [{ Node: "Instances", Children: {} }];
      if (mode === "huge") return Array(8193).fill({});
      if (mode === "deep") return Array.from({ length: 12 }).reduce<unknown>(a => [{ Children: a }], []);
      const one = { Node: node };
      if (mode === "duplicate") return [one, one];
      if (mode === "ambiguous") return [{ ...one, Children: [one] }];
      return [{ Node: "Instances", Children: [{ Node: "Instances." + randomUUID() + ".Manage" }, one] }];
    }
    assert.equal(op, "Core/CurrentSessionHasPermission");
    assert.deepEqual(args, { PermissionNode: node });
    assert.equal(checks, 1);
    if (mode === "lost") throw new Error("lost-reply");
    if (mode !== "skipped") await confirm!(mode !== "deny");
  };
  const note = (event: string) => events.push(event);
  const run = () => checkManagerAccess({ item, controller, recheck, result: proof, execute: mode !== "preview", note });
  const sent = ["A", "B", "changed", "deny", "lost", "skipped"].includes(mode);
  if (["A", "B"].includes(mode)) {
    await run();
    assert.deepEqual(events, ["manager-permission-requested", "manager-permission-verified"]);
    assert.equal(checks, 2);
    assert.deepEqual(proof, { managerAccess: { bound: true, declared: true, permitted: true }, stopped: true });
  } else if (mode === "preview") {
    await run();
    assert.deepEqual(proof, { managerAccess: { bound: true, declared: true } });
    assert.equal(checks, 0);
  } else {
    const expected = mode === "invalid" ? "invalid-lab-manager-id" : ["other", "name", "missing"].includes(mode)
      ? "no-manager-permission" : ["alias", "unknown"].includes(mode) ? "unsupported-manager-permission" :
      ["changed", "running"].includes(mode) ? "identity-failed" :
      ["deny", "skipped"].includes(mode) ? "manager-permission-unconfirmed" :
      ["ambiguous", "duplicate"].includes(mode) ? "ambiguous-manager-permission" :
      mode === "lost" ? "lost-reply" : "invalid-instance-permission-spec";
    await assert.rejects(run, { message: expected });
    assert(!proof.managerAccess.permitted && !proof.stopped);
    assert.equal(events.length, Number(sent));
  }
  assert.equal(calls.length, sent ? 2 : 1);
  assert(!JSON.stringify(proof).includes(target));
}

export async function checkAccessEvidence() {
  const module = "../../../scripts/lib/amp-access-evidence.mjs";
  const { verifiedManagerAccess, verifyAccessPair, managerPermission } = await import(module);
  const source = { sourceSHA256: "c".repeat(64) };
  const identity = ["ADSModule/GetInstances", "ADSModule/GetInstance"];
  const events = ["manager-permission-requested", "manager-permission-verified"];
  const operation = "Core/CurrentSessionHasPermission";
  assert.equal(managerPermission, operation);
  const build = (slot: string, retries = 0) => ({
    report: {
      mode: "execute", success: true, pendingTasks: 0, requireFullCatalog: true,
      recheck: { ...source, slot, exercise: "manageraccess", started: false, persisted: false, stopped: true,
        managerAccess: { declared: true, bound: true, permitted: true } },
      checks: ["Core/Login", "Core/GetModuleInfo", "Core/GetAPISpec", ...identity, ...Array(1 + retries).fill("Core/GetTasks"),
        "Core/GetPermissionsSpec", ...identity, operation, ...identity, "Core/Logout"].map(name => ({
          scope: "controller", operation: name, ok: true, ...(name === operation && { acknowledged: true, confirmed: true }),
        })),
    },
    events: events.map(event => ({ event, slot })),
  });
  const group: Row = { "manageraccess-A": build("A"), "manageraccess-B": build("B", 10) };
  const review = (pair: Row, methods = [operation]) =>
    verifyAccessPair((key: string) => pair[key], source, () => ({ successful: methods }));
  assert.equal(review(group), 2);
  assert.throws(() => review(group, []));
  assert.equal(verifiedManagerAccess(undefined), false);
  assert.equal(verifiedManagerAccess(build("A", 11).report), false);
  assert.equal(verifiedManagerAccess(build("C").report), false);
  for (const change of [
    (r: Row) => { r.recheck.sourceSHA256 = "invalid"; },
    (r: Row) => { r.recheck.sourceSHA256 = [source.sourceSHA256]; },
    (r: Row) => { r.failure = "rejected"; },
    (r: Row) => { r.mode = "preview"; },
    (r: Row) => { r.success = false; },
    (r: Row) => { r.requireFullCatalog = false; },
    (r: Row) => { r.reportError = true; },
    (r: Row) => { r.pendingTasks = 1; },
    (r: Row) => { r.managerAuthentication = []; },
    (r: Row) => { delete r.checks; },
    (r: Row) => { r.checks.shift(); },
    (r: Row) => { r.recheck.stopped = false; },
    (r: Row) => { r.recheck.managerAccess.permitted = false; },
    (r: Row) => { r.recheck.managerAccess.Node = "not-for-export"; },
    (r: Row) => { r.checks[9].confirmed = false; },
    (r: Row) => { r.checks[9].acknowledged = false; },
    (r: Row) => { r.checks[10].scope = "lab-A"; },
    (r: Row) => { r.checks[8].operation = "Core/GetUserInfo"; },
    (r: Row) => { r.checks.splice(11, 0, r.checks[9]); },
  ]) {
    const clone = structuredClone(group);
    change(clone["manageraccess-A"].report);
    assert.throws(() => review(clone));
  }
  for (const change of [
    (pair: Row) => { pair["manageraccess-A"].report.recheck.sourceSHA256 = "e".repeat(64); },
    (pair: Row) => { pair["manageraccess-B"] = pair["manageraccess-A"]; },
    (pair: Row) => { pair["manageraccess-B"].events.pop(); },
    (pair: Row) => { pair["manageraccess-A"].events[0].slot = "B"; },
  ]) {
    const clone = structuredClone(group);
    change(clone);
    assert.throws(() => review(clone));
  }
}
