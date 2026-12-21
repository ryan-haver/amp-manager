import assert from "node:assert/strict";

type Row = Record<string, any>;
const player = "Core/GetUserInfo";
const history = "AnalyticsPlugin/GetUserDetails";

export const historyCases = ["object", "array", "sessions", "active", "busy", "lost", "denied", "late", "missing",
  "null", "mixed", "wrong", "private", "present", "skipped", "doubled"];

export async function historyCase(fault: string, lookup = false) {
  const method = lookup ? player : history;
  const path = "../../../scripts/lib/amp-lab-analytics.mjs";
  const { checkEmptyHistory, checkEmptyPlayer } = await import(path);
  const result: Row = {}, calls: string[] = [], labels: string[] = [], events: string[] = [];
  const stopped = async () => { calls.push("Core/GetStatus"); };
  const local = async (op: string, args: Row, verify: (data: unknown) => void) => {
    calls.push(op);
    if (op === "Core/GetTasks") return fault === "busy" ? [{}] : [];
    if (op === "Core/GetUserList") return fault === "active" ? { private: {} } : {};
    assert.equal(op, method);
    assert.deepEqual(Object.keys(args), [lookup ? "UID" : "Username"]);
    const name = lookup ? args.UID : args.Username;
    assert.match(name, lookup ? /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/ :
      new RegExp("^MMLab-[a-f0-9]{16}-" + (labels.length + 1) + "$"));
    assert(!labels.includes(name));
    labels.push(name);
    if (fault === "lost") throw new Error("no-result");
    if (fault === "skipped") return;
    const response: Row = {
      object: {}, array: [], sessions: { Sessions: [] }, denied: { Status: false }, null: null, wrong: false,
      mixed: labels.length === 1 ? null : [], late: labels.length === 1 ? null : [{ Id: "private" }],
      present: { Sessions: [{ Id: "private" }] },
      private: { Name: "private", Username: name, LastSeen: null, SessionCount: 0,
        History: [], Sessions: [{ IP: "private" }], Extra: "private" },
      doubled: null,
    };
    verify(response[fault]);
    if (fault === "doubled") verify(response[fault]);
  };
  const trial = () => (lookup ? checkEmptyPlayer : checkEmptyHistory)({ item: { slot: "A" }, stopped, local, result, note: (event: string) => events.push(event) });
  if (fault === "null") {
    await trial();
    const ask = ["Core/GetStatus", "Core/GetTasks", "Core/GetUserList", method];
    assert.deepEqual(calls, [...ask, ...ask]);
    assert.deepEqual(result, { [lookup ? "emptyPlayer" : "emptyHistory"]: { checked: 2, explicitNull: true, verified: true } });
    assert.deepEqual(events, [lookup ? "empty-player-verified" : "empty-history-verified"]);
  } else {
    const idle = fault === "active" || fault === "busy";
    const message = idle ? "game-not-idle" : fault === "lost" ? "no-result" :
      ["skipped", "doubled"].includes(fault) ? "player-response-unconfirmed" : "unexpected-player-detail";
    await assert.rejects(trial, { message });
    assert.equal(labels.length, idle ? 0 : ["mixed", "late"].includes(fault) ? 2 : 1);
    assert(!events.length && !result[lookup ? "emptyPlayer" : "emptyHistory"].verified);
  }
  assert(!/MMLab|private/.test(JSON.stringify(result)));
  for (const name of labels) assert(!JSON.stringify(result).includes(name));
  return { result, calls };
}

export async function historyEvidence() {
  await checkAbsentEvidence(false);
  await checkAbsentEvidence(true);
}

async function checkAbsentEvidence(lookup: boolean) {
  const method = lookup ? player : history;
  const field = lookup ? "emptyPlayer" : "emptyHistory";
  const exercise = lookup ? "emptyplayer" : "emptyhistory";
  const evidence = "../../../scripts/lib/amp-resource-evidence.mjs";
  const { verifyEmptyHistory, historyOperation, verifyEmptyPlayer, playerOperation } = await import(evidence);
  assert.equal(lookup ? playerOperation : historyOperation, method);
  const list = "FileManagerPlugin/GetDirectoryListing", read = "FileManagerPlugin/ReadFileChunk";
  const persistence = ["Core/GetStatus", list, list, read, read];
  const before = ["Core/Login", "Core/GetModuleInfo", "Core/GetAPISpec", ...persistence];
  const after = [...persistence, "Core/GetStatus", "Core/GetTasks", "Core/Logout"];
  const reports: Row[] = [];
  for (const slot of ["A", "B"]) {
    const { result, calls } = await historyCase("null", lookup);
    const checks = [...before, ...calls, ...after].map(operation =>
      operation === method ? { operation, acknowledged: true, confirmed: true } : { operation });
    reports.push({ recheck: { slot, exercise, originalsIntact: true, ...result }, checks });
  }
  const review = (pair: Row[]) => (lookup ? verifyEmptyPlayer : verifyEmptyHistory)(pair, (report: Row) => report.checks);
  review(reports);
  for (const change of [
    (pair: Row[]) => pair.pop(),
    (pair: Row[]) => pair.reverse(),
    (pair: Row[]) => { pair[1].recheck.slot = "A"; },
    (pair: Row[]) => { pair[0].recheck.exercise = lookup ? "emptyhistory" : "emptyplayer"; },
    (pair: Row[]) => { pair[0].checks.find((c: Row) => c.operation === method).operation = lookup ? history : player; },
    (pair: Row[]) => { pair[0].recheck.originalsIntact = false; },
    (pair: Row[]) => { pair[0].recheck[field].verified = false; },
    (pair: Row[]) => { pair[1].recheck[field].checked = 1; },
    (pair: Row[]) => { pair[0].recheck[field].explicitNull = false; },
    (pair: Row[]) => { pair[0].recheck[field].Username = "private"; },
    (pair: Row[]) => { pair[1].checks.find((c: Row) => c.operation === method).confirmed = false; },
    (pair: Row[]) => { pair[0].checks.filter((c: Row) => c.operation === method)[1].acknowledged = false; },
    (pair: Row[]) => { pair[1].checks.splice(11, 1); },
    (pair: Row[]) => { pair[0].checks.splice(14, 1); },
  ]) {
    const pair = structuredClone(reports);
    change(pair);
    assert.throws(() => review(pair));
  }
}

export async function checkPlayerErrors() {
  const { AmpClient } = await import("@amp-manager/amp-client");
  const UID = "12345678-1234-4123-8123-123456781234";
  for (const response of [Response.json(null), Response.json({ UID }), Response.json({ Result: null }),
    Response.json({ Status: true, Result: null }), Response.json({ Status: false, Result: null }),
    new Response(null, { status: 204 }), new Response("invalid"), new Response(null, { status: 503 })]) {
    let requests = 0;
    const expected = await response.clone().text();
    const core = new AmpClient({ baseUrl: "https://fixture.invalid", sessionId: "fixture",
      fetchImpl: async () => { requests++; return response; } }).apiFor("2026-12-13").Core;
    if (expected === "null") assert.equal(await core.GetUserInfo({ UID }), null);
    else if (expected === JSON.stringify({ UID })) assert.deepEqual(await core.GetUserInfo({ UID }), { UID });
    else await assert.rejects(core.GetUserInfo({ UID }));
    assert.equal(requests, 1);
  }
}

export async function historyErrors() {
  const method = history;
  const { AmpClient } = await import("@amp-manager/amp-client");
  const lib = "../../../scripts/lib/amp-evidence.mjs";
  const { failureCode } = await import(lib);
  const json = new AmpClient({ baseUrl: "https://fixture.invalid", sessionId: "local-fixture",
    fetchImpl: async () => Response.json(null) }).apiFor("2026-12-13").AnalyticsPlugin;
  assert.equal(await json.GetUserDetails({ Username: "MMLab-example" }), null);
  await assert.rejects(json.GetAnalyticsSummary({ PeriodDays: 1 }), /Invalid Object response/);
  const responses: [Response, string][] = [
    [Response.json({ result: null }), "analytics-null-payload"],
    [Response.json({ Status: true, Result: null }), "analytics-null-payload"],
    [new Response(null, { status: 204 }), "analytics-empty-body"],
    [Response.json({ Status: false, Reason: "private" }), "analytics-declined"],
    [new Response("private"), "analytics-non-json"],
    [new Response(null, { status: 503 }), "http-503"],
  ];
  for (const [response, expected] of responses) {
    let count = 0;
    const client = new AmpClient({ baseUrl: "https://fixture.invalid", sessionId: "local-fixture",
      fetchImpl: async () => { count++; return response; } });
    await assert.rejects(client.executeOperation(method, { Username: "MMLab-example" }, undefined, "2026-12-13"),
      error => failureCode(error) === expected);
    assert.equal(count, 1);
  }
}
