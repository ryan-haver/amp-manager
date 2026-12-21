import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ConflictReport, ModOrPluginMetadata } from "@amp-manager/types";
import { MinecraftAdapter } from "../../adapters/minecraft/src/index.js";
import { GenericAmpAdapter } from "../../adapters/generic-amp/src/index.js";
import { SteamUEAdapter } from "../../adapters/steam-ue/src/index.js";
import { BepInExAdapter } from "../../adapters/bepinex/src/index.js";
import { SourceZomboidAdapter } from "../../adapters/source-zomboid/src/index.js";

const adapters = [
  new MinecraftAdapter(), new GenericAmpAdapter(), new SteamUEAdapter(), new BepInExAdapter(), new SourceZomboidAdapter(),
];

describe.each(adapters)("duplicate resolution on $id", (adapter) => {
  let root: string;
  beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), "amp-duplicate-")); });
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  function reportFor(files: string[]): ConflictReport {
    const mods = files.map((filePath, index): ModOrPluginMetadata => ({
      id: "demo", name: "Demo", filePath, fileName: path.basename(filePath), version: (index + 1) + ".0",
      sizeBytes: 4, sha256: "", environment: "both", loader: "generic", dependencies: [],
    }));
    return {
      directory: root, gameFamily: adapter.id, scannedAt: new Date().toISOString(),
      totalScanned: mods.length, mods, hasBlockingIssues: true, conflicts: [{
        id: "duplicate", type: "duplicate_id", severity: "High", modIds: ["demo"], files,
        description: "Two copies of Demo", recommendedAction: "keep_newest", targetFileToQuarantine: files[0],
      }],
    };
  }

  it.each(["keep_oldest", "keep_newest", "quarantine_all_conflicting"] as const)(
    "keeps the last remaining copy when the intended survivor disappears (%s)", async (policy) => {
      const files = ["demo-1", "demo-2"].map((name) => path.join(root, name));
      const report = reportFor(files);
      const soleCopy = files[policy === "keep_oldest" ? 1 : 0];
      fs.writeFileSync(soleCopy, "demo");
      for (const dryRun of [true, false]) {
        const result = await adapter.resolveConflicts(report, policy, { dryRun });
        expect(result.movedFiles).toEqual([]);
        expect(result.resolvedConflicts).toBe(0);
        expect(result.remainingConflicts).toEqual(report.conflicts);
        expect(fs.existsSync(result.quarantineDir)).toBe(false);
        expect(fs.readFileSync(soleCopy, "utf8")).toBe("demo");
      }
    },
  );

  it("does not guess the newest version from incomplete metadata", async () => {
    const files = ["old", "new"].map(name => path.join(root, name));
    for (const file of files) fs.writeFileSync(file, "demo");
    const report = reportFor(files);
    report.mods.pop();
    const preview = await adapter.resolveConflicts(report, "keep_newest", { dryRun: true });
    expect(preview.movedFiles).toEqual([]);
    expect(preview.remainingConflicts).toEqual(report.conflicts);
  });

  it("requires two copies even if the report names a specific file to remove", async () => {
    const only = path.join(root, "demo");
    fs.writeFileSync(only, "demo");
    const report = reportFor([only]);
    const result = await adapter.resolveConflicts(report, "quarantine_all_conflicting", { dryRun: false });
    expect(result.movedFiles).toEqual([]);
    expect(result.remainingConflicts).toEqual(report.conflicts);
    expect(fs.readFileSync(only, "utf8")).toBe("demo");
  });

  it("plans a single move only when both reported copies still exist", async () => {
    const files = ["old", "new"].map(name => path.join(root, name));
    for (const file of files) fs.writeFileSync(file, "demo");
    const report = reportFor(files);
    const preview = await adapter.resolveConflicts(report, "keep_newest", { dryRun: true });
    expect(preview.movedFiles.map(move => move.from)).toEqual([files[0]]);
    expect(preview.resolvedConflicts).toBe(1);
    expect(preview.remainingConflicts).toEqual([]);
  });

  it("does not mistake two references to the same path for two copies", async () => {
    const file = path.join(root, "demo");
    fs.writeFileSync(file, "demo");
    const report = reportFor([file, file]);
    const preview = await adapter.resolveConflicts(report, "keep_newest", { dryRun: true });
    expect(preview.movedFiles).toEqual([]);
    expect(preview.remainingConflicts).toEqual(report.conflicts);
  });
});
