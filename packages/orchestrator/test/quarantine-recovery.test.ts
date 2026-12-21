import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ActionLedger } from "../src/action-ledger.js";
import { syncEngineMod } from "../src/workspace-loader.js";

describe("November review: quarantine rollback scope", () => {
  let root: string;
  beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), "amp-quarantine-review-")); });
  afterEach(() => { fs.rmSync(root, { recursive: true, force: true }); });
  function fixture() {
    const target = path.join(root, "mods"), quarantine = path.join(root, "quarantine");
    fs.mkdirSync(target); fs.mkdirSync(quarantine);
    fs.writeFileSync(path.join(quarantine, "owned.jar"), "owned");
    fs.writeFileSync(path.join(quarantine, "unrelated.jar"), "unrelated");
    const ledger = new ActionLedger(path.join(root, "history.json"));
    const moved = { from: path.join(target, "owned.jar"), to: path.join(quarantine, "owned.jar"), sha256: crypto.createHash("sha256").update("owned").digest("hex") };
    return { target, quarantine, ledger, moved };
  }
  function record(f: ReturnType<typeof fixture>, movedFiles: unknown[]) {
    return f.ledger.recordAction({ type: "remediate", status: "success", description: "fixture quarantine", rollbackData: { type: "conflict_quarantine", targetPath: f.target, backupPath: f.quarantine, sessionId: "fixture" }, details: { movedFiles } });
  }

  it("restores only the journaled file and preserves unrelated quarantine contents", async () => {
    const f = fixture(); const action = record(f, [f.moved]);
    expect((await f.ledger.rollbackAction(action.actionId)).success).toBe(true);
    expect(fs.readFileSync(f.moved.from, "utf8")).toBe("owned");
    expect(fs.readFileSync(path.join(f.quarantine, "unrelated.jar"), "utf8")).toBe("unrelated");
    expect(fs.existsSync(path.join(f.target, "unrelated.jar"))).toBe(false);
  });

  it.each(["collision", "changed-source", "missing-source", "outside-source", "outside-target", "duplicate", "missing-hash"])("refuses %s recovery without mutating unrelated files", async scenario => {
    const f = fixture(); const moved = { ...f.moved };
    const outside = path.join(root, "outside.jar"); fs.writeFileSync(outside, "outside");
    if (scenario === "collision") fs.writeFileSync(moved.from, "new version");
    if (scenario === "changed-source") fs.writeFileSync(moved.to, "modified");
    if (scenario === "missing-source") fs.unlinkSync(moved.to);
    if (scenario === "outside-source") moved.to = outside;
    if (scenario === "outside-target") moved.from = outside;
    if (scenario === "missing-hash") moved.sha256 = "";
    const action = record(f, scenario === "duplicate" ? [moved, moved] : [moved]);
    expect((await f.ledger.rollbackAction(action.actionId)).success).toBe(false);
    expect(fs.readFileSync(outside, "utf8")).toBe("outside");
    expect(fs.readFileSync(path.join(f.quarantine, "unrelated.jar"), "utf8")).toBe("unrelated");
    if (scenario === "collision") expect(fs.readFileSync(f.moved.from, "utf8")).toBe("new version");
  });
  it("restores directory structure and permits verified retries without consuming evidence", async () => {
    const f = fixture(); const tree = path.join(f.quarantine, "plugin");
    fs.mkdirSync(path.join(tree, "empty"), { recursive: true }); fs.writeFileSync(path.join(tree, "data"), "plugin data");
    const move = { from: path.join(f.target, "plugin"), to: tree, sha256: await syncEngineMod.hashQuarantineEntry(tree) };
    for (let attempt = 0; attempt < 2; attempt++) {
      expect(await syncEngineMod.restoreQuarantineJournal(f.target, f.quarantine, [move])).toBe(1);
      expect(fs.existsSync(path.join(move.from, "empty"))).toBe(true);
      expect(await syncEngineMod.hashQuarantineEntry(move.from)).toBe(move.sha256);
      expect(fs.existsSync(tree)).toBe(true);
    }
    // The directory/file discriminator must prevent a file from posing as an empty directory.
    const empty = path.join(f.quarantine, "empty"); fs.mkdirSync(empty);
    const hash = await syncEngineMod.hashQuarantineEntry(empty);
    const impostor = path.join(f.quarantine, "impostor"); fs.writeFileSync(impostor, "directory\n");
    expect(await syncEngineMod.hashQuarantineEntry(impostor)).not.toBe(hash);
  });
});
