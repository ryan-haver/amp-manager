import fs from "node:fs";
import path from "node:path";
import { expect, vi } from "vitest";
import { runCoverageSource } from "./cli-terminal.js";
import { digest, type Report } from "./lab-receipt-fixtures.js";

const cli = (root: string, origin: string, args: string[] = []) =>
  runCoverageSource(["--json", "--verify-lab", "Trial1", "--checkpoint", "Safe1", ...args],
    { ...process.env, AMP_STATE_DIR: root, AMP_API_URL: origin });

function files(root: string, step: string) {
  const suffix = step === "execute" ? "" : "." + step;
  return {
    saved: path.join(root, "lab-reports", "TRIAL1." + step + ".json"),
    history: path.join(root, "lab", "pair-TRIAL1" + suffix + ".jsonl"),
  };
}

export async function checkResumedBatch(root: string, origin: string) {
  // A proven resume can supply the pair even while subsequent reports are missing.
  await expect(cli(root, origin)).rejects.toThrow("matching lab rechecks");
}

export async function checkBatchFiles(root: string, origin: string) {
  const run = () => cli(root, origin);
  const pair = files(root, "execute"), late = files(root, "resume-2");
  fs.copyFileSync(pair.saved, late.saved, fs.constants.COPYFILE_EXCL);
  fs.copyFileSync(pair.history, late.history, fs.constants.COPYFILE_EXCL);
  try {
    await expect(run()).rejects.toThrow("matching lab pair");
  } finally {
    fs.unlinkSync(late.saved);
    fs.unlinkSync(late.history);
  }
  const sticky = files(root, "sticky-A");
  const content = fs.readFileSync(sticky.history, "utf8"), report = fs.readFileSync(sticky.saved, "utf8");
  try {
    fs.writeFileSync(sticky.history, "");
    await expect(run()).rejects.toThrow("matching lab storage");
    fs.writeFileSync(sticky.history, content.replace("backup-unpin-verified", "backup-pin-verified"));
    await expect(run()).rejects.toThrow("matching lab storage");
    const wrong = files(root, "sticky-B");
    fs.copyFileSync(wrong.history, sticky.history);
    fs.copyFileSync(wrong.saved, sticky.saved);
    await expect(run()).rejects.toThrow("matching lab storage");
  } finally {
    fs.writeFileSync(sticky.history, content);
    fs.writeFileSync(sticky.saved, report);
  }
}

export async function checkRepeatedCycle(root: string, origin: string) {
  const first = files(root, "cycle-A"), second = files(root, "cycle-A-2");
  const saved = fs.readFileSync(first.saved, "utf8"), history = fs.readFileSync(first.history, "utf8");
  const previous: Report = JSON.parse(saved);
  const checks = previous.checks;
  const end = checks.findIndex(c => c.operation === "Core/Logout" && c.scope === "lab-A");
  const stop = checks.findIndex(c => c.operation === "ADSModule/StopInstance");
  expect(end).toBeGreaterThan(0);
  expect(stop).toBeGreaterThan(end);
  checks.splice(end + 1, stop - end - 1, { scope: "controller", operation: "Core/GetTasks", ok: true });
  previous.success = false;
  previous.failure = "lab-tasks-need-review";
  previous.managerAuthentication = previous.managerAuthentication.slice(0, 1);
  delete previous.recheck.cycle;
  const firstEvents = ["start-requested", "manager-started", "persistence-verified", "originals-verified",
    "stop-requested", "manager-stopped"].map(event => ({ event, slot: "A" }));
  const next = JSON.parse(saved);
  next.recheck.previousCycle = digest(previous);
  const secondEvents = history.trimEnd().split("\n").slice(0, -1).map(line => JSON.parse(line));
  const serialize = (events: object[], report: Report) => [...events, { event: "result", report }]
    .map(row => JSON.stringify(row)).join("\n") + "\n";
  fs.writeFileSync(second.saved, JSON.stringify(next), { flag: "wx" });
  fs.writeFileSync(second.history, serialize(secondEvents, next), { flag: "wx" });
  try {
    fs.writeFileSync(first.saved, JSON.stringify(previous));
    fs.writeFileSync(first.history, serialize(firstEvents, previous));
    const review = () => cli(root, origin, ["--verify-controls"]);
    const summary = JSON.parse((await review()).out);
    expect(summary.labReview.controls).toMatchObject({ repeatedPreflights: 1, restarts: 2 });
    next.recheck.previousCycle = "0".repeat(64);
    fs.writeFileSync(second.saved, JSON.stringify(next));
    fs.writeFileSync(second.history, serialize(secondEvents, next));
    await expect(review()).rejects.toThrow("matching lab manager controls");
  } finally {
    fs.writeFileSync(first.saved, saved);
    fs.writeFileSync(first.history, history);
    fs.unlinkSync(second.saved);
    fs.unlinkSync(second.history);
  }
}

export async function checkRepeatedCoverage(root: string, origin: string) {
  // Exercise the batch-level consistency check independently of the strict
  // per-run proof reader. Both deployment histories must still validate.
  const name = "../../../scripts/lib/amp-contracts.mjs";
  let reviews = 0;
  // This fault changes a nested dependency that earlier commands loaded.
  // Isolate both sides of this one substitution from the shared helpers.
  vi.resetModules();
  vi.doMock(name, async original => {
    const mod = await original<Record<string, (...args: unknown[]) => any>>();
    return { ...mod, reviewMinecraftPair(...args: unknown[]) {
      const result = mod.reviewMinecraftPair(...args);
      if (++reviews === 2) result.managerReview.succeededOnBoth++;
      return result;
    } };
  });
  try {
    await expect(cli(root, origin, ["--verify-deployments", "--deployment-run", "2"]))
      .rejects.toThrow("matching lab linked evidence");
    expect(reviews).toBe(2);
  } finally {
    vi.doUnmock(name);
    vi.resetModules();
  }
}
