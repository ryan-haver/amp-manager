import * as fs from "node:fs";
import * as path from "node:path";
import type {
  ConflictReport,
  ModConflict,
  ModOrPluginMetadata,
} from "@amp-manager/types";
import {
  CorruptJarError,
  JarNotInspectedError,
  compareSemver,
  evaluateVersionRange,
  inferIdFromFileName,
  inspectJarFile,
} from "./jar-inspector.js";

/**
 * Implicit runtime / loader IDs that are provided by the Minecraft server or modloader itself
 * and should not be flagged as missing external JAR files in `mods/`.
 */
export const IMPLICIT_RUNTIME_MOD_IDS: ReadonlySet<string> = new Set([
  "minecraft",
  "java",
  "forge",
  "neoforge",
  "fml",
  "fabricloader",
  "fabric-loader",
  "quilt_loader",
  "mixinextras",
]);

/**
 * Scans a directory of `.jar` files and returns a comprehensive `ConflictReport`.
 */
export async function detectConflicts(modsDir: string): Promise<ConflictReport> {
  const resolvedDir = path.resolve(modsDir);
  if (!fs.existsSync(resolvedDir)) {
    return {
      directory: resolvedDir,
      gameFamily: "minecraft",
      scannedAt: new Date().toISOString(),
      totalScanned: 0,
      mods: [],
      conflicts: [],
      hasBlockingIssues: false,
    };
  }

  const dirEntries = await fs.promises.readdir(resolvedDir, {
    withFileTypes: true,
  });
  const jarFiles = dirEntries
    .filter((entry) => entry.isFile() && entry.name.toLowerCase().endsWith(".jar"))
    .map((entry) => path.join(resolvedDir, entry.name))
    .sort((a, b) => a.localeCompare(b));

  const mods: ModOrPluginMetadata[] = [];
  const preDetectedConflicts: ModConflict[] = [];
  let conflictCounter = 1;

  for (const jarPath of jarFiles) {
    try {
      const metadata = await inspectJarFile(jarPath);
      mods.push(metadata);
    } catch (err) {
      const fileName = path.basename(jarPath);
      const baseId = fileName.replace(/\.jar$/i, "");
      if (!(err instanceof CorruptJarError)) {
        // A failed filesystem read does not establish damage. The file might
        // supply a required dependency and must stay out of quarantine.
        const reason = err instanceof JarNotInspectedError ? {
          over_budget: "larger than the inspection budget",
          unsupported_format: "unsupported archive format",
          ambiguous_entry: "ambiguous metadata",
        }[err.reason] : "read failed";
        const detail = err instanceof Error ? err.message : String(err);
        preDetectedConflicts.push({
          id: `conflict-${conflictCounter++}-not-inspected-${baseId}`,
          type: "not_inspected",
          severity: "Low",
          modIds: [inferIdFromFileName(fileName)],
          files: [jarPath],
          description: `JAR archive '${fileName}' was not inspected (${reason}): ${detail} Its mod ID, dependencies and environment are unknown.`,
          recommendedAction: "none",
        });
        continue;
      }
      preDetectedConflicts.push({
        id: `conflict-${conflictCounter++}-corrupt-${baseId}`,
        type: "corrupt_archive",
        severity: "Critical",
        modIds: [baseId],
        files: [jarPath],
        description: `Corrupt JAR archive '${fileName}': ${err.message}`,
        recommendedAction: "quarantine",
        targetFileToQuarantine: jarPath,
      });
    }
  }

  return detectConflictsFromMods(
    mods,
    resolvedDir,
    preDetectedConflicts,
    jarFiles.length
  );
}

interface ModProvider {
  /** Version of the provided mod ID (which may differ from the providing file's own version). */
  version: string;
  mod: ModOrPluginMetadata;
}

/**
 * Analyzes an array of `ModOrPluginMetadata` (plus any pre-detected corrupt / not-inspected
 * archive conflicts) and produces a `ConflictReport`.
 */
export function detectConflictsFromMods(
  mods: ModOrPluginMetadata[],
  directory: string = ".",
  preDetectedConflicts: ModConflict[] = [],
  totalScannedOverride?: number
): ConflictReport {
  const conflicts: ModConflict[] = [...preDetectedConflicts];
  let conflictSeq = conflicts.length + 1;

  // 1. Group mods by normalized ID to detect `duplicate_id`.
  //    Only a file's own primary ID counts: an alias (`provides`) or a bundled / nested mod
  //    is never a duplicate of anything and never a quarantine candidate.
  const byModId = new Map<string, ModOrPluginMetadata[]>();
  for (const mod of mods) {
    const key = mod.id.toLowerCase();
    const list = byModId.get(key) ?? [];
    list.push(mod);
    byModId.set(key, list);
  }

  for (const [normId, group] of byModId.entries()) {
    if (group.length > 1) {
      // Sort newest first using semantic version comparison
      const sorted = [...group].sort((a, b) => {
        const cmp = compareSemver(b.version, a.version);
        return cmp !== 0 ? cmp : a.fileName.localeCompare(b.fileName);
      });
      const oldest = sorted[sorted.length - 1];

      conflicts.push({
        id: `conflict-${conflictSeq++}-duplicate-${normId}`,
        type: "duplicate_id",
        severity: "Critical",
        modIds: [sorted[0].id],
        files: sorted.map((m) => m.filePath),
        description: `Duplicate mod '${sorted[0].id}' found in ${group.length} JARs (${sorted
          .map((m) => `${m.fileName} [${m.version}]`)
          .join(", ")}).`,
        recommendedAction: "keep_newest",
        targetFileToQuarantine: oldest.filePath,
      });
    }
  }

  // Everything that can satisfy a dependency: primary IDs, declared aliases (`provides`),
  // further mods in the same file, and mods bundled as nested JARs.
  const providers = new Map<string, ModProvider[]>();
  const addProvider = (id: string, version: string, mod: ModOrPluginMetadata): void => {
    const key = id.toLowerCase();
    const list = providers.get(key) ?? [];
    list.push({ version, mod });
    providers.set(key, list);
  };
  for (const mod of mods) {
    addProvider(mod.id, mod.version, mod);
    for (const provided of mod.providedMods ?? []) {
      addProvider(provided.id, provided.version, mod);
    }
  }

  // Archives that could not be inspected may supply anything, so a "missing" verdict that
  // coincides with one is not certain.
  const notInspected = preDetectedConflicts.filter((c) => c.type === "not_inspected");
  const squash = (text: string): string => text.toLowerCase().replace(/[^a-z0-9]/g, "");
  const notInspectedNames = notInspected.flatMap((c) => [
    ...c.modIds.map(squash),
    ...c.files.map((f) => squash(path.basename(f).replace(/\.jar$/i, ""))),
  ]);
  /** True when an uninspected archive is, going by its file name, the dependency itself. */
  const isUninspectedArchive = (depKey: string): boolean => {
    const wanted = squash(depKey);
    return wanted.length > 0 && notInspectedNames.some((name) => name.startsWith(wanted));
  };

  // 2. Check `missing_dependency` and `version_mismatch`
  for (const mod of mods) {
    for (const dep of mod.dependencies) {
      // This is a server-side scan: a dependency only needed on the client is not required here.
      if (dep.side === "client") {
        continue;
      }
      const depKey = dep.modId.toLowerCase();
      const installedCandidates = providers.get(depKey) ?? [];

      if (dep.incompatible) {
        if (installedCandidates.length === 0) continue;
        const rangeOptions = {
          bareVersion:
            mod.loader === "forge" || mod.loader === "neoforge"
              ? ("any" as const)
              : ("exact" as const),
        };
        const hasRange = Boolean(dep.versionRange?.trim());
        const matching = installedCandidates.find(
          (candidate) =>
            !hasRange ||
            evaluateVersionRange(candidate.version, dep.versionRange, rangeOptions) === "satisfied"
        );
        if (matching) {
          conflicts.push({
            id: `conflict-${conflictSeq++}-incompatible-${mod.id}-${dep.modId}`,
            type: "version_mismatch",
            severity: "High",
            modIds: [mod.id, matching.mod.id],
            files: [mod.filePath, matching.mod.filePath],
            description: `Mod '${mod.id}' (${mod.fileName}) declares incompatibility with '${dep.modId}'${hasRange ? ` (${dep.versionRange})` : ""}, which is installed (${matching.version} in ${matching.mod.fileName}).`,
            recommendedAction: "quarantine",
            targetFileToQuarantine: mod.filePath,
          });
        }
        continue;
      }

      if (installedCandidates.length === 0) {
        if (
          !dep.mandatory ||
          IMPLICIT_RUNTIME_MOD_IDS.has(depKey) ||
          isUninspectedArchive(depKey)
        ) {
          continue;
        }
        const unverified = notInspected.length > 0;
        conflicts.push({
          id: `conflict-${conflictSeq++}-missing-dep-${mod.id}-${dep.modId}`,
          type: "missing_dependency",
          severity: unverified ? "Medium" : "Critical",
          modIds: [mod.id, dep.modId],
          files: [mod.filePath],
          description: `Mod '${mod.id}' (${mod.fileName}) requires missing mandatory dependency '${dep.modId}'${
            dep.versionRange ? ` (${dep.versionRange})` : ""
          }.${
            unverified
              ? ` Unverified: ${notInspected.length} archive(s) in this directory could not be inspected and may provide it.`
              : ""
          }`,
          recommendedAction: "install_dependency",
          missingDependencyId: dep.modId,
          // An unverified verdict must not put a file up for quarantine.
          targetFileToQuarantine: unverified ? undefined : mod.filePath,
        });
      } else if (dep.versionRange && dep.versionRange.trim() !== "") {
        // Forge / NeoForge ranges are Maven ranges, where a bare version is only a recommendation.
        const rangeOptions = {
          bareVersion:
            mod.loader === "forge" || mod.loader === "neoforge"
              ? ("any" as const)
              : ("exact" as const),
        };
        // Flag only a definite mismatch. Versions that cannot be ordered against the range
        // (e.g. `1.20.1-11.6.3` vs `[11.6,)`) are unknown, not wrong.
        const definitelyUnsatisfied = installedCandidates.every(
          (candidate) =>
            evaluateVersionRange(candidate.version, dep.versionRange, rangeOptions) ===
            "unsatisfied"
        );
        if (definitelyUnsatisfied) {
          const primaryInstalled = installedCandidates[0];
          const providedVia =
            primaryInstalled.mod.id.toLowerCase() === depKey
              ? primaryInstalled.mod.fileName
              : `provided by '${primaryInstalled.mod.id}' in ${primaryInstalled.mod.fileName}`;
          // Forge and NeoForge enforce versionRange on optional deps when installed; only
          // Fabric/Quilt recommends/suggests are non-blocking advisories.
          const advisoryOnly = !dep.mandatory && (mod.loader === "fabric" || mod.loader === "quilt");
          conflicts.push({
            id: `conflict-${conflictSeq++}-version-mismatch-${mod.id}-${dep.modId}`,
            type: "version_mismatch",
            severity: advisoryOnly ? "Low" : "High",
            modIds: [mod.id, primaryInstalled.mod.id],
            files: [mod.filePath, primaryInstalled.mod.filePath],
            description: `Mod '${mod.id}' (${mod.fileName}) ${advisoryOnly ? "optionally recommends" : "requires"} '${dep.modId}' version matching '${dep.versionRange}', but installed version is '${primaryInstalled.version}' (${providedVia}).`,
            recommendedAction: advisoryOnly ? "none" : "quarantine",
            targetFileToQuarantine: advisoryOnly ? undefined : mod.filePath,
          });
        }
      }
    }
  }

  // 3. Report `mixin_collision` (several distinct mods applying mixins to the same class).
  //    Two mods mixing into one class is how the mixin system is meant to be used and is
  //    overwhelmingly harmless; a real clash needs the same method overwritten or redirected,
  //    which is not knowable from the target class alone. So this is context for crash triage:
  //    informational, never blocking, and it names no file to quarantine.
  const byMixinTarget = new Map<string, ModOrPluginMetadata[]>();
  for (const mod of mods) {
    for (const target of mod.mixinTargets ?? []) {
      const normalizedTarget = target.trim();
      if (!normalizedTarget) continue;
      const list = byMixinTarget.get(normalizedTarget) ?? [];
      // Only add if from a distinct mod file
      if (!list.some((existing) => existing.filePath === mod.filePath)) {
        list.push(mod);
      }
      byMixinTarget.set(normalizedTarget, list);
    }
  }

  for (const [targetClass, collidingMods] of byMixinTarget.entries()) {
    // Only when distinct mod IDs (not just duplicate versions of the same mod ID) overlap
    const uniqueIds = Array.from(new Set(collidingMods.map((m) => m.id.toLowerCase())));
    if (collidingMods.length > 1 && uniqueIds.length > 1) {
      conflicts.push({
        id: `conflict-${conflictSeq++}-mixin-${targetClass}`,
        type: "mixin_collision",
        severity: "Info",
        modIds: collidingMods.map((m) => m.id),
        files: collidingMods.map((m) => m.filePath),
        description: `Mods ${collidingMods
          .map((m) => `${m.id} (${m.fileName})`)
          .join(", ")} all apply mixins to '${targetClass}'. Overlapping mixin targets are normal and not a conflict by themselves; this is context for diagnosing a mixin crash.`,
        recommendedAction: "none",
      });
    }
  }

  // 4. Check `client_only_on_server`
  for (const mod of mods) {
    if (mod.environment === "client_only") {
      conflicts.push({
        id: `conflict-${conflictSeq++}-client-only-${mod.id}`,
        type: "client_only_on_server",
        severity: "High",
        modIds: [mod.id],
        files: [mod.filePath],
        description: `Client-only mod '${mod.id}' (${mod.fileName}) detected in server mods directory.`,
        recommendedAction: "remove_client_mod",
        targetFileToQuarantine: mod.filePath,
      });
    }
  }

  const hasBlockingIssues = conflicts.some(
    (c) => c.severity === "Critical" || c.severity === "High"
  );

  return {
    directory,
    gameFamily: "minecraft",
    scannedAt: new Date().toISOString(),
    totalScanned: totalScannedOverride ?? mods.length + preDetectedConflicts.length,
    mods,
    conflicts,
    hasBlockingIssues,
  };
}
