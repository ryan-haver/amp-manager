/**
 * Workspace packages, re-exported as namespaces under the names the rest of this package uses.
 *
 * These are static package-specifier imports on purpose. Node resolves a specifier to exactly one
 * module instance, shared with every other package that imports the same specifier. Loading a
 * sibling's `dist/index.js` by relative path or file URL instead (or as a fallback) can load a
 * second copy of the module, and with it second copies of its classes and module-level state:
 * `instanceof` checks fail and locks or registries are no longer shared.
 */
export * as typesMod from "@amp-manager/types";
export * as ampClientMod from "@amp-manager/amp-client";
export * as syncEngineMod from "@amp-manager/sync-engine";
export * as diagnosticsMod from "@amp-manager/diagnostics";
export * as orchestratorMod from "@amp-manager/orchestrator";
export * as genericAmpAdapterMod from "@amp-manager/adapter-generic";
