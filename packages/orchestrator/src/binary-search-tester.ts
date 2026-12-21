import * as fs from "node:fs";
import * as path from "node:path";
import { valid, validRange, satisfies } from "semver";
import { minecraftAdapterMod, syncEngineMod } from "./workspace-loader.js";
import type { GameFamilyId, ModOrPluginMetadata } from "@amp-manager/types";
import { AdapterRegistry } from "./adapter-registry.js";
import { ActionLedger } from "./action-ledger.js";

export interface BisectModsOptions {
  dryRun?: boolean;
  modsDir: string;
  candidateFiles?: string[];
  testRunner?: (
    activeFiles: string[]
  ) => Promise<{ passed: boolean; errorSignature?: string }>;
  crashingModHint?: string;
  maxIterations?: number;
}

export interface BisectModsResult {
  evidence?: "preview" | "heuristic" | "runtime" | "inconclusive";
  suspectedFiles?: string[];
  culpritFiles: string[];
  iterations: number;
  totalTested: number;
  logSummary: string[];
}

export interface CrossVersionCheckOptions {
  modsDir: string;
  gameFamily?: GameFamilyId;
  targetVersions: string[];
}

export interface CrossVersionMatrixEntry {
  modId: string;
  currentVersion: string;
  compatibility: Record<string, boolean | null>;
}

export interface CrossVersionCheckResult {
  evidence: "declared-metadata";
  gameFamily: GameFamilyId;
  modsScanned: number;
  matrix: CrossVersionMatrixEntry[];
}

export interface BinarySearchTesterDeps {
  registry?: AdapterRegistry;
  ledger?: ActionLedger;
}

const MAVEN_BOUND = /^\d+(?:\.\d+){0,3}(?:[-+][0-9A-Za-z.+-]+)?$/;
/** Maven/Forge interval notation, e.g. "[1.20.1,1.21)", "[1.20,)", "[1.20.1]", "(,1.0],[1.2,)". Anything else is not ours to guess. */
function isMavenRange(range: string): boolean {
  const compact = range.replace(/\s+/g, "");
  const intervals = compact.match(/[[(][^[\]()]*[\])]/g);
  if (!intervals || intervals.join(",") !== compact) return false;
  return intervals.every(interval => {
    const bounds = interval.slice(1, -1).split(",");
    if (bounds.length > 2 || bounds.every(bound => !bound)) return false;
    if (bounds.length === 1 && !(interval.startsWith("[") && interval.endsWith("]"))) return false;
    return bounds.every(bound => !bound || MAVEN_BOUND.test(bound));
  });
}

const IGNORED_BISECT_DIRS = new Set([
  "conflicts",
  ".bisect-disabled",
  ".quarantine",
  "quarantine",
]);

/**
 * Automated O(log N) binary search mod/plugin fault isolation and cross-version compatibility tester.
 */
export class BinarySearchTester {
  public readonly registry: AdapterRegistry;
  public readonly ledger?: ActionLedger;

  constructor(deps?: BinarySearchTesterDeps) {
    this.registry = deps?.registry ?? new AdapterRegistry();
    this.ledger = deps?.ledger;
  }

  /**
   * Discovers candidate mod/plugin files in `modsDir` when `candidateFiles` is not explicitly provided.
   */
  private discoverCandidateFiles(modsDir: string): string[] {
    if (!fs.existsSync(modsDir)) {
      return [];
    }

    const entries = fs.readdirSync(modsDir, { withFileTypes: true });
    const files = entries
      .filter(
        (e) =>
          e.isFile() &&
          !e.name.startsWith(".") &&
          !e.name.toLowerCase().endsWith(".disabled")
      )
      .map((e) => e.name)
      .sort((a, b) => a.localeCompare(b));

    if (files.length > 0) {
      return files;
    }

    // Fallback to subdirectories if mods are folder-based (e.g. BepInEx plugins or Project Zomboid mods)
    return entries
      .filter(
        (e) =>
          e.isDirectory() &&
          !e.name.startsWith(".") &&
          !IGNORED_BISECT_DIRS.has(e.name.toLowerCase())
      )
      .map((e) => e.name)
      .sort((a, b) => a.localeCompare(b));
  }

  /**
   * Default test runner used when `options.testRunner` is not supplied.
   * Checks `crashingModHint` against active files, as well as 0-byte/corrupt or explicitly marked crash files on disk.
   */
  private createDefaultTestRunner(
    modsDir: string,
    crashingModHint?: string
  ): (activeFiles: string[]) => Promise<{ passed: boolean; errorSignature?: string }> {
    const normalizedHint = crashingModHint?.trim().toLowerCase();

    return async (activeFiles: string[]) => {
      for (const item of activeFiles) {
        const lowerItem = item.toLowerCase();
        const baseName = path.basename(item).toLowerCase();

        if (normalizedHint && lowerItem.includes(normalizedHint)) {
          return {
            passed: false,
            errorSignature: `Matched crashingModHint '${crashingModHint}' in '${path.basename(item)}'`,
          };
        }

        const candidatePath = path.join(modsDir, item);
        if (fs.existsSync(candidatePath)) {
          try {
            const stat = await fs.promises.stat(candidatePath);
            if (stat.isFile()) {
              if (stat.size === 0) {
                return {
                  passed: false,
                  errorSignature: `Corrupt 0-byte mod archive: ${path.basename(item)}`,
                };
              }
              if (stat.size <= 4096) {
                const text = await fs.promises.readFile(candidatePath, "utf8");
                if (
                  /CRASH_ON_LOAD|FATAL_MIXIN_ERROR|CORRUPT_MOD_PAYLOAD/i.test(
                    text
                  )
                ) {
                  return {
                    passed: false,
                    errorSignature: `Crash signature detected in ${path.basename(item)}`,
                  };
                }
              }
            }
          } catch {
            // Ignore read error
          }
        }

        if (/(?:^|[-_])(?:crash|broken|corrupt|bad)(?:[-_.]|$)/i.test(baseName)) {
          return {
            passed: false,
            errorSignature: `Suspected crashing mod filename pattern in '${path.basename(item)}'`,
          };
        }
      }

      return { passed: true };
    };
  }

  /**
   * Run a candidate-free control and a full baseline before narrowing to one reproducible failure.
   */
  public async bisectMods(options: BisectModsOptions): Promise<BisectModsResult> {
    return syncEngineMod.withOperationContext(() => this.bisectModsInternal(options));
  }

  private async bisectModsInternal(options: BisectModsOptions): Promise<BisectModsResult> {
    if (!options.modsDir.trim()) throw new Error("A mods directory is required for bisection");
    const modsDir = syncEngineMod.assertSafeTarget(options.modsDir);
    const candidates =
      options.candidateFiles && options.candidateFiles.length > 0
        ? [...options.candidateFiles]
        : this.discoverCandidateFiles(modsDir);

    for (const candidate of candidates) {
      syncEngineMod.safeRelativePath(candidate);
      if (candidate.includes("/")) throw new Error("Bisection candidates must be direct child filenames or directories");
      syncEngineMod.assertSafeTarget(path.join(modsDir, candidate));
    }
    if (new Set(candidates.map(c => c.normalize("NFC").toLowerCase())).size !== candidates.length) throw new Error("Duplicate bisection candidates");
    const totalTested = candidates.length;
    const logSummary: string[] = [];

    if (totalTested === 0) {
      logSummary.push(`No candidate mods found in '${modsDir}'.`);
      return {
        evidence: options.dryRun ? "preview" : "inconclusive", culpritFiles: [],
        iterations: 0,
        totalTested: 0,
        logSummary,
      };
    }

    if (options.dryRun) return { culpritFiles: [], suspectedFiles: [], evidence: "preview", iterations: 0, totalTested, logSummary: ["Preview only: no files moved and no runtime tests executed."] };
    if (!options.testRunner) {
      const heuristic = this.createDefaultTestRunner(modsDir, options.crashingModHint);
      const suspectedFiles: string[] = [];
      for (const candidate of candidates) if (!(await heuristic([candidate])).passed) suspectedFiles.push(candidate);
      return { culpritFiles: [], suspectedFiles, evidence: "heuristic", iterations: 0, totalTested, logSummary: ["Static hints only; a real testRunner is required to verify a crash. No files moved."] };
    }
    const maxIterations = options.maxIterations ?? Math.max(6, Math.ceil(Math.log2(totalTested)) + 4);
    if (!Number.isInteger(maxIterations) || maxIterations < 1) return { culpritFiles: [], evidence: "inconclusive", iterations: 0, totalTested, logSummary: ["No runtime test budget available."] };
    const test = options.testRunner;
    const runner = (active: string[]) => test([...active]);

    // If crashingModHint is provided and matches a candidate in the upper half,
    // reorder so hinted candidates are tested in the first half without changing the candidate set.
    let orderedCandidates = [...candidates];
    if (options.crashingModHint) {
      const hintLower = options.crashingModHint.toLowerCase();
      const matching = orderedCandidates.filter((c) =>
        c.toLowerCase().includes(hintLower)
      );
      const nonMatching = orderedCandidates.filter(
        (c) => !c.toLowerCase().includes(hintLower)
      );
      if (matching.length > 0 && matching.length < orderedCandidates.length) {
        orderedCandidates = [...matching, ...nonMatching];
      }
    }

    // A custom runner may model a virtual collection. For an existing directory,
    // a partial candidate set on disk cannot support a valid candidate-free control.
    const prepareStaging = async () => {
      if (!fs.existsSync(modsDir)) return;
      const release = syncEngineMod.acquireOperationLock(modsDir);
      let dir: string | undefined;
      try {
        for (const name of orderedCandidates) {
          const file = syncEngineMod.assertSafeTarget(path.join(modsDir, name));
          if (!fs.existsSync(file)) throw new Error(`Missing bisection candidate: ${name}`);
        }
        dir = await fs.promises.mkdtemp(`${modsDir}.bisect-`);
        const disabled = path.join(dir, "disabled");
        await fs.promises.mkdir(disabled);
        // A mod may itself be named recovery.json. Keep journal and data separate.
        const journal = path.join(dir, "recovery.json");
        syncEngineMod.atomicWriteFile(journal, JSON.stringify({ modsDir, candidates: orderedCandidates, disabled }));
        return { dir, journal, disabled, release };
      } catch (error) {
        // Nothing has moved. Only empty directories we just created can be removed.
        if (dir) {
          await fs.promises.rmdir(path.join(dir, "disabled")).catch(() => {});
          await fs.promises.rmdir(dir).catch(() => {});
        }
        release();
        throw error;
      }
    };
    const stage = await prepareStaging();

    const stageActiveSubset = async (activeSubset: string[]): Promise<void> => {
      if (!stage) return;
      const active = new Set(activeSubset);
      for (const name of orderedCandidates) {
        const live = syncEngineMod.assertSafeTarget(path.join(modsDir, name));
        const held = syncEngineMod.assertSafeTarget(path.join(stage.disabled, name));
        const present = fs.existsSync(live);
        if (present === fs.existsSync(held)) throw new Error(`Bisection candidate missing or duplicated: ${name}`);
        if (present !== active.has(name)) {
          if (present) await fs.promises.rename(live, held);
          else await fs.promises.rename(held, live);
        }
      }
    };

    const restoreAllStaged = async (): Promise<void> => {
      if (!stage) return;
      let incomplete = false;
      for (const name of orderedCandidates) {
        const live = syncEngineMod.assertSafeTarget(path.join(modsDir, name));
        const held = syncEngineMod.assertSafeTarget(path.join(stage.disabled, name));
        if (!fs.existsSync(live)) {
          if (fs.existsSync(held)) await fs.promises.rename(held, live);
          else incomplete = true;
        }
      }
      if (incomplete || (await fs.promises.readdir(stage.disabled)).length ||
          (await fs.promises.readdir(stage.dir)).some(name => name !== "disabled" && name !== "recovery.json")) {
        throw new Error(`Bisection recovery incomplete; inspect ${stage.dir}. Recovery manifest and lock retained.`);
      }
      await fs.promises.rmdir(stage.disabled);
      await fs.promises.unlink(stage.journal);
      await fs.promises.rmdir(stage.dir);
      stage.release();
    };

    let iterations = 0;
    let pool = [...orderedCandidates];
    let confirmedSingleFailure = false;
    let lastErrorSignature: string | undefined;
    let baselineSignature: string | undefined;

    try {
      iterations++;
      await stageActiveSubset([]);
      const control = await runner([]);
      logSummary.push(`Iteration ${iterations}: candidate-free control ${control.passed ? "PASSED" : "FAILED"}.`);
      if (!control.passed || iterations >= maxIterations) return { culpritFiles: [], evidence: "inconclusive", iterations, totalTested, logSummary };
      if (pool.length > 1) {
        iterations++;
        await stageActiveSubset(pool);
        const baseline = await runner(pool);
        baselineSignature = baseline.errorSignature;
        logSummary.push(`Iteration ${iterations}: full candidate baseline ${baseline.passed ? "PASSED" : "FAILED"}.`);
        if (baseline.passed) return { culpritFiles: [], evidence: "inconclusive", iterations, totalTested, logSummary };
      }
      if (pool.length === 1) {
        iterations++;
        await stageActiveSubset(pool);
        const singleRes = await runner(pool);
        logSummary.push(
          `Iteration ${iterations}: Tested single mod '${path.basename(pool[0])}' -> ${
            singleRes.passed
              ? "PASSED"
              : `FAILED (${singleRes.errorSignature ?? "crash reproduced"})`
          }`
        );
        const culpritFiles = singleRes.passed ? [] : [pool[0]];
        return {
          culpritFiles, evidence: singleRes.passed ? "inconclusive" : "runtime",
          iterations, totalTested, logSummary,
        };
      }

      while (pool.length > 1 && iterations < maxIterations) {
        const mid = Math.floor(pool.length / 2);
        const leftHalf = pool.slice(0, mid);
        const rightHalf = pool.slice(mid);

        iterations++;
        await stageActiveSubset(leftHalf);
        const res = await runner(leftHalf);
        if (!res.passed && baselineSignature && res.errorSignature !== baselineSignature) {
          logSummary.push(`Iteration ${iterations}: different failure signature; runtime result is inconclusive.`);
          return { culpritFiles: [], evidence: "inconclusive", iterations, totalTested, logSummary };
        }

        if (!res.passed) {
          lastErrorSignature = res.errorSignature;
          logSummary.push(
            `Iteration ${iterations}: Tested lower half (${leftHalf.length}/${pool.length} mods) -> FAILED (${
              res.errorSignature ?? "crash reproduced"
            }); narrowing to lower half.`
          );
          pool = leftHalf;
          if (pool.length === 1) {
            confirmedSingleFailure = true;
          }
        } else {
          logSummary.push(
            `Iteration ${iterations}: Tested lower half (${leftHalf.length}/${pool.length} mods) -> PASSED; narrowing to upper half (${rightHalf.length} mods).`
          );
          pool = rightHalf;
          confirmedSingleFailure = false;
        }
      }

      let culpritFiles: string[] = [];

      if (pool.length === 1) {
        if (confirmedSingleFailure) {
          culpritFiles = [pool[0]];
        logSummary[logSummary.length - 1] += ` Isolated culprit '${path.basename(pool[0])}' (${lastErrorSignature ?? "verified crash"}).`;
        } else if (iterations < maxIterations) {
          iterations++;
          await stageActiveSubset(pool);
          const verifyRes = await runner(pool);
          if (!verifyRes.passed && (!baselineSignature || baselineSignature === verifyRes.errorSignature)) {
            culpritFiles = [pool[0]];
            logSummary.push(
              `Iteration ${iterations}: Confirmed culprit '${path.basename(pool[0])}' -> FAILED (${
                verifyRes.errorSignature ?? "crash reproduced"
              }).`
            );
          } else {
            culpritFiles = [];
          logSummary.push(verifyRes.passed
            ? `Iteration ${iterations}: Candidate '${path.basename(pool[0])}' PASSED in isolation; no single-mod crash reproduced.`
            : `Iteration ${iterations}: Candidate '${path.basename(pool[0])}' failed with a different signature; result is inconclusive.`);
          }
        }
      }

      if (this.ledger) {
        this.ledger.recordAction({
          type: "test",
          description: `Binary search bisection across ${totalTested} mods completed in ${iterations} iteration(s): ${
            culpritFiles.length > 0
              ? `isolated ${culpritFiles.map((f) => path.basename(f)).join(", ")}`
              : "no culprit found"
          }`,
          status: "success",
          details: {
            modsDir,
            totalTested,
            iterations,
            culpritFiles,
          },
        });
      }

      return {
        culpritFiles, evidence: culpritFiles.length ? "runtime" : "inconclusive",
        iterations, totalTested, logSummary,
      };
    } finally {
      await restoreAllStaged();
    }
  }

  /**
   * Auto-detects the `GameFamilyId` of a mods directory based on file extensions and manifests.
   */
  private detectGameFamilyForModsDir(modsDir: string): GameFamilyId {
    if (!fs.existsSync(modsDir)) {
      return "minecraft";
    }

    try {
      const entries = fs.readdirSync(modsDir, { withFileTypes: true });
      const names = entries.map((e) => e.name.toLowerCase());

      if (names.some((n) => n.endsWith(".jar"))) {
        return "minecraft";
      }
      if (names.some((n) => n.endsWith(".pak") || n.endsWith(".uplugin"))) {
        return "steam-ue";
      }
      if (
        names.some((n) => n.endsWith(".dll")) ||
        names.includes("bepinex") ||
        names.includes("modinfo.xml")
      ) {
        return "bepinex";
      }
      if (
        names.some(
          (n) => n.endsWith(".cs") || n.endsWith(".smx") || n === "mod.info"
        )
      ) {
        return "source-zomboid";
      }
      if (names.includes("mod-list.json") || names.some((n) => n.endsWith(".zip"))) {
        return "generic-amp";
      }
    } catch {
      // Fallback below
    }

    return "minecraft";
  }

  /**
   * Evaluates whether a discovered mod is compatible with a target game version.
   */
  private isModCompatibleWithVersion(mod: ModOrPluginMetadata, targetVersion: string): boolean | null {
    if (mod.sizeBytes === 0) return false;
    // Game versions are often two segments ("1.21"). They are padded explicitly; semver.coerce is not used
    // because it also turns snapshots and pre-releases ("24w14a", "1.21-pre1") into unrelated releases.
    const trimmed = typeof targetVersion === "string" ? targetVersion.trim() : "";
    const target = /^\d+\.\d+$/.test(trimmed) ? `${trimmed}.0` : trimmed;
    if (!valid(target)) return null;
    const gameRanges = mod.dependencies.filter(d => ["minecraft", "base", "game"].includes(d.modId.toLowerCase())).map(d => d.versionRange?.trim()).filter((r): r is string => Boolean(r && r !== "*"));
    if (!gameRanges.length) return null;
    // This reports declared metadata compatibility, not a runtime certification. Unparseable input stays "unknown".
    const verdicts = gameRanges.map(range => {
      if (isMavenRange(range)) return minecraftAdapterMod.satisfiesVersionRange(target, range);
      return validRange(range) ? satisfies(target, range) : null;
    });
    return verdicts.includes(null) ? null : verdicts.every(Boolean);
  }

  /**
   * Builds a cross-version compatibility matrix for all mods/plugins in `modsDir`
   * against the requested `targetVersions`.
   */
  public async crossVersionCheck(
    options: CrossVersionCheckOptions
  ): Promise<CrossVersionCheckResult> {
    const modsDir = syncEngineMod.assertSafeTarget(options.modsDir);
    const gameFamily: GameFamilyId =
      options.gameFamily ?? this.detectGameFamilyForModsDir(modsDir);
    const adapter = this.registry.getAdapter(gameFamily);

    let mods: ModOrPluginMetadata[] = [];
    if (fs.existsSync(modsDir)) {
      const report = await adapter.detectConflicts(modsDir);
      mods = [...report.mods];

      // If the directory contains plain/mock mod files that did not contain full archive manifests,
      // synthesize metadata entries so every file in modsDir is represented in the compatibility matrix.
      if (mods.length === 0) {
        const fallbackFiles = this.discoverCandidateFiles(modsDir);
        for (const fileName of fallbackFiles) {
          const fullPath = path.join(modsDir, fileName);
          const stat = fs.statSync(fullPath);
          const ext = path.extname(fileName);
          const baseNoExt = path.basename(fileName, ext);
          const verMatch = /^(.*?)-v?(\d+\.\d+(?:\.\d+)?(?:[+-][A-Za-z0-9._-]+)?)$/.exec(
            baseNoExt
          );
          const modId = verMatch ? verMatch[1] : baseNoExt;
          const currentVersion = verMatch ? verMatch[2] : "unknown";

          mods.push({
            id: modId,
            name: modId,
            version: currentVersion,
            fileName,
            filePath: fullPath,
            sizeBytes: stat.size,
            sha256: "",
            loader: "generic",
            environment: "both",
            dependencies: [],
          });
        }
      }
    }

    const matrix: CrossVersionMatrixEntry[] = mods.map((mod) => {
      const compatibility: Record<string, boolean | null> = Object.create(null);
      for (const targetVersion of options.targetVersions) {
        compatibility[targetVersion] = this.isModCompatibleWithVersion(
          mod,
          targetVersion
        );
      }
      return {
        modId: mod.id,
        currentVersion: mod.version,
        compatibility,
      };
    });

    return {
      gameFamily,
      evidence: "declared-metadata",
      modsScanned: mods.length,
      matrix,
    };
  }
}
