import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

export async function checkBatchInputs(root: string) {
  assert.equal(root, process.env.AMP_STATE_DIR);
  const module = "../../../scripts/lib/amp-report-input.mjs";
  const { controllerBatch, readReport } = await import(module);
  const directory = path.join(root, "lab-reports");
  fs.mkdirSync(directory, { recursive: true });
  const create = (name: string, contents = '{"mode":"execute"}') => {
    const file = path.join(directory, name);
    fs.writeFileSync(file, contents, { flag: "wx" });
    return file;
  };
  const selected = (name: unknown, extra?: string[]) => [...controllerBatch(name, extra)];
  const invalid = (name: string, extra?: string[]) =>
    assert.throws(() => selected(name, extra), { message: /^Expected a complete controller batch [^.]+\.$/ });
  for (const label of [undefined, null, "../root", "trial*", "Two", "LongBatch42"]) {
    assert.throws(() => selected(label), /--review-batch/);
  }
  invalid("None");
  const other = create("OTHER.execute.json", '{"mode":"authenticated"}');
  create("MANY.preview.json", "ignored");
  create("MANY.stage-A-preview.json", "ignored");
  create("MANY.partial.tmp", "ignored");
  create("MANY2.execute.json", "ignored");
  const primary = create("MANY.execute.json");
  create("MANY.reconcile.json", '{"mode":"reconcile"}');
  create("MANY.inspect-A-PREVIEW.json");
  for (let n = 1; n <= 127; n++) create("MANY.deploy-A-" + n + ".json");
  assert.equal(selected("many").length, 130);
  const extra = selected("Many", [other]);
  assert.equal(extra.length, 131);
  assert.equal(extra.filter(row => row.mode === "reconcile").length, 1);
  assert.deepEqual(extra.at(-1), { mode: "authenticated" });
  assert.deepEqual(readReport(other), extra.at(-1));
  invalid("many", [primary]);
  invalid("many", [other, other]);
  invalid("many", [path.join(directory, "absent")]);
  invalid("many", [directory]);
  invalid("other");
  for (const [label, name, contents] of [
    ["DATA", "DATA.incomplete.json", ""], ["WRNG", "WRNG.second.json", '{"mode":"preview"}'],
    ["FILE", "FILE.bad.name.json", "{}"], ["TEST", "TEST.bad.json", "private invalid input"],
  ]) {
    create(name, contents);
    invalid(label);
  }
  const big = create("HUGE.execute.json");
  fs.truncateSync(big, 2 * 1024 * 1024 + 1);
  invalid("HUGE");
  assert.throws(() => readReport(big), /2 MiB/);
  assert.throws(() => readReport(directory), /2 MiB/);
  for (let n = 128; n <= 509; n++) create("MANY.deploy-A-" + n + ".json");
  assert.equal(selected("MANY").length, 512);
  invalid("MANY", [other]);
  create("MANY.deploy-B-510.json");
  invalid("MANY");
}
