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
export * as syncEngineMod from "@amp-manager/sync-engine";
export * as diagnosticsMod from "@amp-manager/diagnostics";
export * as minecraftAdapterMod from "@amp-manager/adapter-minecraft";
export * as steamUeAdapterMod from "@amp-manager/adapter-steam-ue";
export * as bepinexAdapterMod from "@amp-manager/adapter-bepinex";
export * as sourceZomboidAdapterMod from "@amp-manager/adapter-source-zomboid";
export * as genericAmpAdapterMod from "@amp-manager/adapter-generic";
