import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  CorruptJarError,
  JarNotInspectedError,
  MAX_JAR_ENTRY_INFLATED_BYTES,
  createMockJarBuffer,
  detectConflicts,
  inspectJarBuffer,
  openJarArchive,
  readZipEntries,
  resolveConflicts,
} from "../src/index.js";
import { MiB, bombEntry, buildRawZip, fabricModJson, rawEntry } from "./review-helpers.js";

/**
 * Contract: resource budgets bound memory, and exceeding one means "not inspected" - never
 * "corrupt". Inspection inflates only the entries it needs, so an oversized asset costs nothing.
 */
describe("JAR resource budgets", () => {
  let tempDir: string;
  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "amp-mc-budgets-"));
  });
  afterEach(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  const metadata = fabricModJson({ id: "bigassets", version: "1.0.0", environment: "*" });

  it("eagerly inflating an over-budget entry is refused as over-budget, not as corruption", () => {
    const archive = createMockJarBuffer({ "oversized.bin": Buffer.alloc(17 * MiB) });
    expect(archive.length).toBeLessThan(64 * 1024);

    let thrown: unknown;
    try {
      readZipEntries(archive);
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(JarNotInspectedError);
    expect(thrown).not.toBeInstanceOf(CorruptJarError);
    expect((thrown as JarNotInspectedError).reason).toBe("over_budget");
    expect((thrown as Error).message).toMatch(/inflate limit/i);

    expect(
      readZipEntries(createMockJarBuffer({ "fabric.mod.json": '{"id":"safe"}' }))
        .get("fabric.mod.json")
        ?.toString()
    ).toBe('{"id":"safe"}');
  });

  it("inspects a mod with a 256 MiB-inflating asset without inflating the asset", async () => {
    const jar = buildRawZip([
      rawEntry("fabric.mod.json", metadata),
      await bombEntry("assets/bigassets/sounds/music.ogg", 256 * MiB),
    ]);
    expect(jar.length).toBeLessThan(MiB);

    const before = process.memoryUsage().arrayBuffers;
    const archive = openJarArchive(jar);
    const meta = inspectJarBuffer(jar, "bigassets-1.0.0.jar");
    const grown = process.memoryUsage().arrayBuffers - before;

    expect(meta.id).toBe("bigassets");
    expect(meta.environment).toBe("both");
    expect(archive.entryNames).toEqual(["fabric.mod.json", "assets/bigassets/sounds/music.ogg"]);
    expect(archive.inflatedBytes).toBe(0);
    expect(grown).toBeLessThan(8 * MiB);
  });

  it("never allocates past the per-entry budget, even when the directory lies about the size", async () => {
    const honest = await bombEntry("fabric.mod.json", 256 * MiB);
    const before = process.memoryUsage().arrayBuffers;

    // Honest directory: refused from the declared size alone, nothing is inflated.
    let thrown: unknown;
    try {
      inspectJarBuffer(buildRawZip([honest]), "bomb.jar");
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(JarNotInspectedError);
    expect((thrown as JarNotInspectedError).reason).toBe("over_budget");

    // Lying directory (claims 64 bytes): the inflate is capped at the claimed size and the
    // mismatch is genuine corruption.
    expect(() =>
      inspectJarBuffer(buildRawZip([{ ...honest, uncompressedSize: 64 }]), "liar.jar")
    ).toThrow(CorruptJarError);

    expect(process.memoryUsage().arrayBuffers - before).toBeLessThan(MAX_JAR_ENTRY_INFLATED_BYTES);
  });

  it("reports an over-budget archive as not_inspected: Low, not blocking, never quarantined", async () => {
    fs.writeFileSync(
      path.join(tempDir, "bigassets-1.0.0.jar"),
      buildRawZip([
        rawEntry("fabric.mod.json", metadata),
        rawEntry("assets/bigassets/sounds/music.ogg", Buffer.alloc(17 * MiB, 7)),
      ])
    );
    fs.writeFileSync(
      path.join(tempDir, "hugemeta-2.0.0.jar"),
      buildRawZip([await bombEntry("fabric.mod.json", 64 * MiB)])
    );

    const report = await detectConflicts(tempDir);
    expect(report.totalScanned).toBe(2);
    expect(report.mods.map((m) => m.id)).toEqual(["bigassets"]);
    expect(report.hasBlockingIssues).toBe(false);
    expect(report.conflicts).toHaveLength(1);
    expect(report.conflicts[0]).toMatchObject({
      type: "not_inspected",
      severity: "Low",
      modIds: ["hugemeta"],
      recommendedAction: "none",
    });
    expect(report.conflicts[0].targetFileToQuarantine).toBeUndefined();
    expect(report.conflicts[0].description).toMatch(/not inspected \(larger than the inspection budget\)/);

    for (const policy of ["keep_newest", "quarantine_all_conflicting"] as const) {
      const result = await resolveConflicts(report, policy, { dryRun: true });
      expect(result.movedFiles).toEqual([]);
    }
  });
});
