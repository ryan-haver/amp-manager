import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { syncBuiltinESMExports } from "node:module";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BinarySearchTester } from "../src/binary-search-tester.js";
import { AdapterRegistry } from "../src/adapter-registry.js";
import { ActionLedger } from "../src/action-ledger.js";
import { syncEngineMod } from "../src/workspace-loader.js";

let root: string, modsDir: string, tester: BinarySearchTester;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "amp-candidate-check-"));
  vi.stubEnv("AMP_STATE_DIR", path.join(root, "state"));
  modsDir = path.join(root, "mods");
  tester = new BinarySearchTester();
});
afterEach(() => {
  vi.restoreAllMocks();
  syncBuiltinESMExports();
  vi.unstubAllEnvs();
  fs.rmSync(root, { recursive: true, force: true });
});

const write = (name: string, value = name) => {
  fs.mkdirSync(modsDir, { recursive: true });
  fs.writeFileSync(path.join(modsDir, name), value);
};
const session = () => path.join(root, fs.readdirSync(root).find(name => name.startsWith("mods.bisect-"))!);
const testRunner = async (active: string[]) => ({ passed: !active.length });

describe("candidate selection", () => {
  it("reports a missing or empty directory and rejects ambiguous candidates", async () => {
    expect(await tester.bisectMods({ modsDir })).toMatchObject({ totalTested: 0, evidence: "inconclusive" });
    fs.mkdirSync(modsDir);
    expect((await tester.bisectMods({ modsDir, dryRun: true })).evidence).toBe("preview");
    await expect(tester.bisectMods({ modsDir: " " })).rejects.toThrow("directory is required");
    for (const candidateFiles of [["nested/file"], ["mod", "MOD"], ["\u00e9", "e\u0301"]]) {
      await expect(tester.bisectMods({ modsDir, candidateFiles })).rejects.toThrow(/direct child|Duplicate/);
    }
    write("one");
    await expect(tester.bisectMods({ modsDir, candidateFiles: ["one", "two"], testRunner })).rejects.toThrow("Missing bisection candidate");
    expect(fs.readdirSync(modsDir)).toEqual(["one"]);
    syncEngineMod.acquireOperationLock(modsDir)();
  });

  it("separates heuristic hints from evidence and leaves recognized files alone", async () => {
    write("empty.jar", "");
    write("large.jar", "x".repeat(4097));
    write("small.jar", "CRASH_ON_LOAD");
    write("broken-mod.jar", "x");
    write("match.jar");
    write("ok.jar");
    for (const name of [".hidden", "left.disabled"]) write(name);
    const result = await tester.bisectMods({ modsDir, crashingModHint: "MATCH" });
    expect(result).toMatchObject({ totalTested: 6, evidence: "heuristic", culpritFiles: [] });
    expect(result.suspectedFiles?.sort()).toEqual(["broken-mod.jar", "empty.jar", "match.jar", "small.jar"]);
    expect(fs.readdirSync(modsDir)).toHaveLength(8);
    expect((await tester.bisectMods({ modsDir, candidateFiles: ["absent.jar"] })).suspectedFiles).toEqual([]);
  });

  it("recognizes folder mods and ignores old quarantine and hidden folders", async () => {
    for (const name of ["bbb", "aaa", "CONFLICTS", "Quarantine", ".old"]) fs.mkdirSync(path.join(modsDir, name), { recursive: true });
    expect(await tester.bisectMods({ modsDir, crashingModHint: "bbb" })).toMatchObject({ totalTested: 2, suspectedFiles: ["bbb"] });
  });
});

describe("physical trial recovery", () => {
  it.each([true, false])("separates a mod named recovery.json from the journal, trial passed = %s", async passed => {
    write("recovery.json", "mod");
    const result = await tester.bisectMods({ modsDir, testRunner: async active => {
      const stage = session();
      const manifest = JSON.parse(fs.readFileSync(path.join(stage, "recovery.json"), "utf8"));
      expect(manifest.candidates).toEqual(["recovery.json"]);
      const directory = active.length ? modsDir : manifest.disabled;
      expect(fs.readFileSync(path.join(directory, "recovery.json"), "utf8")).toBe("mod");
      return { passed: active.length === 0 || passed };
    } });
    expect(result).toMatchObject({ iterations: 2, culpritFiles: passed ? [] : ["recovery.json"], evidence: passed ? "inconclusive" : "runtime" });
    expect(fs.readFileSync(path.join(modsDir, "recovery.json"), "utf8")).toBe("mod");
    expect(fs.readdirSync(root).some(name => name.includes(".bisect-"))).toBe(false);
  });

  it.each(["scratch", "journal"])("releases the lease when creating the %s fails before staging", async failure => {
    write("one");
    if (failure === "scratch") {
      vi.spyOn(fs.promises, "mkdtemp").mockRejectedValueOnce(new Error("full"));
    } else {
      const rename = fs.renameSync;
      vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
        if (path.basename(String(to)) === "recovery.json") throw new Error("full");
        return rename(from, to);
      });
      vi.spyOn(fs.promises, "rmdir").mockRejectedValue(new Error("unavailable"));
      syncBuiltinESMExports();
    }
    await expect(tester.bisectMods({ modsDir, testRunner })).rejects.toThrow("full");
    syncEngineMod.acquireOperationLock(modsDir)();
    expect(fs.readFileSync(path.join(modsDir, "one"), "utf8")).toBe("one");
  });

  it.each(["duplicate", "missing", "unrelated"])("retains evidence and lock on a %s file during recovery", async scenario => {
    write("a");
    write("b");
    await expect(tester.bisectMods({ modsDir, testRunner: async () => {
      const stage = session();
      if (scenario === "duplicate") write("a", "new");
      if (scenario === "missing") fs.unlinkSync(path.join(stage, "disabled", "a"));
      if (scenario === "unrelated") fs.writeFileSync(path.join(stage, "unrelated"), "evidence");
      return { passed: true };
    } })).rejects.toThrow("recovery incomplete");
    const stage = session();
    expect(fs.existsSync(path.join(stage, "recovery.json"))).toBe(true);
    expect(fs.existsSync(modsDir + ".amp-operation.lock")).toBe(true);
    expect(fs.readFileSync(path.join(modsDir, "b"), "utf8")).toBe("b");
    if (scenario === "duplicate") {
      expect(fs.readFileSync(path.join(modsDir, "a"), "utf8")).toBe("new");
      expect(fs.readFileSync(path.join(stage, "disabled", "a"), "utf8")).toBe("a");
    }
  });
});

describe("trial outcomes", () => {
  const pair = ["a", "b"];
  it("handles virtual candidates without physical moves and isolates the hint first", async () => {
    const ledger = new ActionLedger(path.join(root, "history.json"));
    const tester = new BinarySearchTester({ ledger });
    const calls: string[][] = [];
    const result = await tester.bisectMods({
      modsDir, candidateFiles: pair, crashingModHint: "B",
      testRunner: async active => {
        calls.push([...active]);
        const passed = !active.includes("b");
        active.length = 0;
        return { passed };
      },
    });
    expect(calls).toEqual([[], ["b", "a"], ["b"]]);
    expect(result.culpritFiles).toEqual(["b"]);
    expect(ledger.getHistory()[0].description).toContain("isolated b");
    expect(fs.existsSync(modsDir)).toBe(false);
    const interaction = await tester.bisectMods({
      modsDir, candidateFiles: pair, crashingModHint: "unknown", testRunner: async active => ({ passed: active.length < 2 }),
    });
    expect(interaction.evidence).toBe("inconclusive");
    expect(ledger.getHistory().some(entry => entry.description.includes("no culprit"))).toBe(true);
  });

  it("does not report an isolated cause without a failing baseline and confirmation budget", async () => {
    const baseline = await tester.bisectMods({ modsDir, candidateFiles: pair, testRunner: async () => ({ passed: true }) });
    expect(baseline).toMatchObject({ evidence: "inconclusive", iterations: 2 });
    for (const maxIterations of [2, 3, 4]) {
      const result = await tester.bisectMods({ modsDir, candidateFiles: pair, maxIterations,
        testRunner: async active => ({ passed: !active.includes("b") }) });
      expect(result.culpritFiles).toEqual(maxIterations === 4 ? ["b"] : []);
      expect(result.iterations).toBe(maxIterations);
    }
    const mismatch = await tester.bisectMods({ modsDir, candidateFiles: pair, testRunner: async active => ({
      passed: !active.includes("b"), errorSignature: active.length === 2 ? "initial" : "other",
    }) });
    expect(mismatch.evidence).toBe("inconclusive");
    expect(mismatch.logSummary.at(-1)).toContain("different signature");
  });
});

describe("cross-version evidence", () => {
  it("distinguishes an unsupported family from missing hints or files", async () => {
    const registry = new AdapterRegistry();
    expect(() => registry.getAdapter("unregistered" as never)).toThrow("No IGameAdapter");
    expect(registry.resolveAdapterWithEvidence(null as never).evidence).toBe("fallback");
    expect(await tester.crossVersionCheck({ modsDir, targetVersions: [] })).toMatchObject({
      gameFamily: "minecraft", modsScanned: 0, matrix: [],
    });
  });

  it.each([
    ["a.jar", "minecraft"], ["a.pak", "steam-ue"], ["a.uplugin", "steam-ue"],
    ["a.dll", "bepinex"], ["BepInEx", "bepinex"], ["modinfo.xml", "bepinex"],
    ["a.cs", "source-zomboid"], ["a.smx", "source-zomboid"], ["mod.info", "source-zomboid"],
    ["mod-list.json", "generic-amp"], ["a.zip", "generic-amp"], ["misc", "minecraft"],
  ] as const)("uses %s as a family hint and leaves undeclared compatibility unknown", async (name, family) => {
    write(name);
    write("alpha-v3.4.5.txt");
    const adapter = tester.registry.getAdapter(family);
    vi.spyOn(adapter, "detectConflicts").mockResolvedValue({ mods: [] } as never);
    const report = await tester.crossVersionCheck({ modsDir, targetVersions: ["1.20", "__proto__", null as never] });
    expect(report.gameFamily).toBe(family);
    expect(report.modsScanned).toBe(2);
    const inferred = report.matrix.find(entry => entry.modId === "alpha")!;
    expect(inferred.currentVersion).toBe("3.4.5");
    expect(inferred.compatibility["1.20"]).toBeNull();
    expect(Object.hasOwn(inferred.compatibility, "__proto__")).toBe(true);
    expect(report.matrix.find(entry => entry !== inferred)?.currentVersion).toBe("unknown");
  });
});
