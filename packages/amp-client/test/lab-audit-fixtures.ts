import assert from "node:assert/strict";

type Row = Record<string, any>;

export async function checkAuditBoundaries() {
  const resource = "../../../scripts/lib/amp-lab-resources.mjs";
  const evidence = "../../../scripts/lib/amp-resource-evidence.mjs";
  const { checkAuditWindow } = await import(resource);
  const { verifyAuditWindow } = await import(evidence);
  const page = "Core/GetAuditLogEntries";
  const idle = ["Core/GetStatus", "Core/GetTasks", "Core/GetUserList"];
  const list = "FileManagerPlugin/GetDirectoryListing", read = "FileManagerPlugin/ReadFileChunk";
  const persistence = ["Core/GetStatus", list, list, read, read];
  const before = ["Core/Login", "Core/GetModuleInfo", "Core/GetAPISpec", ...persistence];
  const after = [...persistence, "Core/GetStatus", "Core/GetTasks", "Core/Logout"];
  const reports: Row[] = [];
  for (const fault of ["tasks", "players", "bad", "entries", "missing", "late", "A", "B"]) {
    const events: string[] = [], calls: string[] = [];
    const result: Row = { slot: fault, exercise: "auditwindow", originalsIntact: true };
    const stopped = async () => { calls.push("Core/GetStatus"); };
    const note = (name: string) => events.push(name);
    let n = 0;
    const local = async (op: string, args: Row, confirm: (value: unknown) => void) => {
      calls.push(op);
      if (op === "Core/GetTasks") return fault === "tasks" ? [{}] : [];
      if (op === "Core/GetUserList") return fault === "players" ? { active: {} } : {};
      assert.equal(op, page);
      const boundary = ["2000-01-01T00:00:00Z", "1999-12-31T23:59:59Z"][n++];
      assert.deepEqual(args, { Before: boundary, Count: 1 });
      if (fault !== "missing") confirm(fault === "bad" ? null :
        fault === "entries" || (fault === "late" && n === 2) ? [{ Message: "private" }] : []);
    };
    const run = () => checkAuditWindow({ item: { slot: fault }, local, stopped, note, result });
    if (["A", "B"].includes(fault)) {
      await run();
      assert.deepEqual(events, ["audit-window-verified"]);
      assert.deepEqual(calls, [...idle, page, ...idle, page]);
      assert.deepEqual(result.auditWindow, { emptyPages: 2 });
      const checks = [...before, ...calls, ...after].map(operation =>
        operation === page ? { operation, acknowledged: true, confirmed: true } : { operation });
      reports.push({ recheck: result, checks });
    } else {
      const busy = fault === "players" || fault === "tasks";
      await assert.rejects(run, { message: busy ? "game-not-idle" :
        fault === "missing" ? "audit-window-unconfirmed" : "unexpected-historic-audit-page" });
      assert.equal(n, busy ? 0 : ["late", "missing"].includes(fault) ? 2 : 1);
      assert(!events.length);
    }
    assert(!JSON.stringify(result).includes("private"));
  }
  const verify = (rows: Row[]) => verifyAuditWindow(rows, (report: Row) => report.checks);
  verify(reports);
  for (const change of [
    (pair: Row[]) => pair.pop(),
    (pair: Row[]) => pair.reverse(),
    (pair: Row[]) => { pair[1].recheck.auditWindow.emptyPages = 1; },
    (pair: Row[]) => { pair[0].recheck.exercise = "diagnostics"; },
    (pair: Row[]) => { pair[0].recheck.originalsIntact = false; },
    (pair: Row[]) => { pair[1].recheck.auditWindow.entries = []; },
    (pair: Row[]) => { pair[0].checks.find((c: Row) => c.operation === page).confirmed = false; },
    (pair: Row[]) => { pair[1].checks.splice(11, 1); },
  ]) {
    const pair = structuredClone(reports);
    change(pair);
    assert.throws(() => verify(pair));
  }
}
