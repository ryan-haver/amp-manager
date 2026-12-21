import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

type Row = Record<string, any>;

export async function checkRecordedSelection(root: string) {
  assert.equal(root, process.env.AMP_STATE_DIR);
  const recording = "../../../scripts/lib/amp-recorded-review.mjs";
  const reader = "../../../scripts/lib/amp-report-input.mjs";
  const { prepareRecordedReview: prepare } = await import(recording);
  const { controllerBatch } = await import(reader);
  const dir = path.join(root, "lab-reports");
  const dest = path.join(root, "lab-reviews");
  const out = path.join(dest, "review-FIRST.json");
  fs.mkdirSync(dir, { recursive: true });
  const named = path.join(dir, "DEMO.execute.json");
  const extra = path.join(dir, "earlier.json");
  const create = (file: string, raw: string) => fs.writeFileSync(file, raw, { flag: "wx" });
  const raw = '{"mode":"execute","detail":"private-data"}';
  const prior = '{"mode":"authenticated","details":"private-data"}';
  create(named, raw);
  create(extra, prior);
  create(path.join(dir, "DEMO.inspect-A-PREVIEW.json"), raw);
  create(path.join(dir, "DEMO.preview.json"), "ignored");
  const plan: Row = { "save-review": "First", "verify-lab": "Demo", "review-report": [extra],
    "schedule-checkpoint": "Read1", "history-checkpoint": "Data1", checkpoint: "Good1", "deployment-run": "2" };
  const replay = { "verify-recorded": "First" };
  assert.equal(prepare({ json: true }), undefined);
  for (const options of [replay, { ...plan, ...replay }, { ...plan, "verify-lab": "a" }, { ...plan, checkpoint: "" },
    { ...plan, "save-review": "bad/name" }, { ...plan, "review-report": [named] }, { ...plan, "review-report": [out] },
    { ...plan, "review-report": [path.join(dir, "test-preview.json")] }, { ...plan, "history-checkpoint": "123" },
    { ...plan, "schedule-checkpoint": "invalid!" }, { ...plan, "verify-score": true }, { ...plan, "deployment-run": "1" },
    { ...plan, "deployment-run": 5 }, { ...plan, "deployment-run": "100" }, { ...plan, "review-report": Array(129).fill(extra) },
    { ...replay, "review-report": [extra] }, { ...replay, "verify-lab": "Demo" }]) {
    assert.throws(() => prepare(options), /review/i);
  }
  const observe = (args: Row) => {
    const selection = prepare(args), flags = selection.flags;
    const methods = new Set<string>();
    for (const r of controllerBatch("Demo", flags["review-report"], selection)) {
      const op = r.mode === "execute" ? "Core/GetTasks" : "Core/GetStatus";
      selection.success(op);
      selection.success("Core/Login");
      methods.add(op);
      methods.add("Core/Login");
    }
    return { selection, methods: [...methods].sort() };
  };
  const { selection: simple } = observe({ "save-review": "Other", "verify-lab": "Demo" });
  assert(simple.flags["verify-access"] && simple.flags["verify-player"] && simple.flags["verify-deployments"] && !simple.flags["verify-score"]);
  assert.throws(() => simple.journal("execute", "journal", "wrong-report"), /valid private review/);
  simple.report("other.json", true, raw);
  assert.throws(() => simple.report("other.json", true, raw), /valid private review/);
  const check = (args: Row, issue = "") => {
    const { selection, methods } = observe(args);
    assert.equal(selection.flags.checkpoint, "Good1");
    selection.journal("execute", issue === "journal" ? "changed" : "journal", raw);
    if (issue === "repeat") selection.journal("execute", "journal", raw);
    return selection.finish({ reports: issue === "count" ? 2 : 3, successful: methods, matchesRecordedSuccesses: issue !== "controller" },
      { matchesRecordedSuccesses: issue !== "manager", matchesSelectedStages: issue !== "stage" },
      { journals: issue === "missing" ? 2 : 1 }, issue !== "contract");
  };
  for (const issue of ["manager", "controller", "contract", "stage"]) {
    assert.equal(check(plan, issue).status, "incomplete");
    assert(!fs.existsSync(out));
  }
  for (const issue of ["missing", "repeat", "count"]) assert.throws(() => check(plan, issue), /valid private review/);
  const summary = { batchReports: 2, batchSucceeded: 2, additionalReports: 1, additionalSuccesses: ["Core/GetStatus"] };
  assert.deepEqual(check(plan), { ...summary, status: "saved" });
  const original = fs.readFileSync(out, "utf8");
  assert(!original.includes(root) && !original.includes("private-data"));
  assert.throws(() => check(plan), /new label/);
  assert.equal(fs.readFileSync(out, "utf8"), original);
  create(path.join(dir, "DEMO.later.json"), "ignored");
  assert.deepEqual(check({ ...replay, json: true, "require-live-controller": true, "require-live-minecraft": true }),
    { ...summary, status: "verified" });
  assert.throws(() => check(replay, "journal"), /valid private review/);
  fs.writeFileSync(extra, '{"mode":"preview"}');
  assert.throws(() => check(replay), /complete controller batch/);
  fs.writeFileSync(extra, prior + " ");
  assert.throws(() => check(replay), /valid private review/);
  fs.writeFileSync(extra, prior);
  fs.writeFileSync(named, raw + " ");
  assert.throws(() => check(replay), /valid private review/);
  fs.writeFileSync(named, raw);
  const saved = JSON.parse(original);
  for (const data of [null, {}, { ...saved, version: 1 }, { ...saved, version: 3 }, { ...saved, named: [] }, { ...saved, additional: null },
    { ...saved, named: Array(513).fill("DEMO.execute.json") }, { ...saved, named: ["OTHER.execute.json"] },
    { ...saved, named: ["DEMO...json"] }, { ...saved, additional: ["../private.json"] },
    { ...saved, additional: ["DEMO.execute.json"] }, { ...saved, params: null }, { ...saved, digest: "wrong" },
    { ...saved, unexpected: true }, { ...saved, params: { ...saved.params, batch: "DEMO" } }]) {
    fs.writeFileSync(out, JSON.stringify(data));
    assert.throws(() => check(replay), /review/i);
  }
  fs.writeFileSync(out, "x".repeat(128 * 1024 + 1));
  assert.throws(() => prepare(replay), /valid private review/);
  fs.writeFileSync(out, original);
  assert.deepEqual(check(replay), { ...summary, status: "verified" });
}
