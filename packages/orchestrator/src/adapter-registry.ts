import type { AmpInstance, GameFamilyId, IGameAdapter } from "@amp-manager/types";
import {
  bepinexAdapterMod,
  genericAmpAdapterMod,
  minecraftAdapterMod,
  sourceZomboidAdapterMod,
  steamUeAdapterMod,
} from "./workspace-loader.js";

const { MinecraftAdapter } = minecraftAdapterMod;
const { SteamUEAdapter } = steamUeAdapterMod;
const { BepInExAdapter } = bepinexAdapterMod;
const { SourceZomboidAdapter } = sourceZomboidAdapterMod;
const { GenericAmpAdapter } = genericAmpAdapterMod;

export type AdapterResolutionHint = Partial<AmpInstance> & {
  templateName?: string;
  gameFamily?: GameFamilyId;
};

const SPECIALIZED_ADAPTER_ORDER: readonly GameFamilyId[] = [
  "minecraft",
  "steam-ue",
  "bepinex",
  "source-zomboid",
];

/**
 * What decided an adapter resolution, strongest first:
 * - `explicit`: the caller named the game family.
 * - `identity`: the fields AMP sets from the module / template (`module`, `moduleDisplayName`,
 *   `applicationName`, `templateName`) name the game.
 * - `name`: only the operator-chosen `friendlyName` / `instanceName` hint at the game.
 * - `fallback`: nothing matched; the generic adapter is a default, not a finding.
 */
export type AdapterResolutionEvidence = "explicit" | "identity" | "name" | "fallback";

export interface AdapterResolution {
  adapter: IGameAdapter;
  evidence: AdapterResolutionEvidence;
}

type InstanceHint = Partial<AmpInstance> & { templateName?: string };

/** The fields that say what an instance runs. Display names an operator typed are not among them. */
const IDENTITY_FIELDS = [
  "module",
  "moduleDisplayName",
  "applicationName",
  "templateName",
] as const;

const NAME_FIELDS = ["friendlyName", "instanceName"] as const;

function pickStrings(
  source: InstanceHint,
  fields: readonly (keyof InstanceHint)[]
): InstanceHint {
  const picked: Record<string, string> = {};
  for (const field of fields) {
    const value = (source as Record<string, unknown>)[field];
    if (typeof value === "string" && value.trim().length > 0) {
      picked[field] = value;
    }
  }
  return picked as InstanceHint;
}

/**
 * Central registry and auto-resolver for all pluggable `IGameAdapter` implementations.
 * Guarantees 100% coverage across all CubeCoders AMP instances by checking specialized
 * game-family adapters first and falling back to `GenericAmpAdapter`.
 */
export class AdapterRegistry {
  private readonly adapters = new Map<GameFamilyId, IGameAdapter>();

  constructor(customAdapters?: IGameAdapter[]) {
    // Register all 5 built-in game family adapters
    this.registerAdapter(new MinecraftAdapter());
    this.registerAdapter(new SteamUEAdapter());
    this.registerAdapter(new BepInExAdapter());
    this.registerAdapter(new SourceZomboidAdapter());
    this.registerAdapter(new GenericAmpAdapter());

    if (customAdapters) {
      for (const adapter of customAdapters) {
        this.registerAdapter(adapter);
      }
    }
  }

  /**
   * Registers or replaces an `IGameAdapter` in the registry.
   */
  public registerAdapter(adapter: IGameAdapter): void {
    this.adapters.set(adapter.id, adapter);
  }

  /**
   * Retrieves a registered adapter by its `GameFamilyId`.
   * Throws an error if no adapter is registered for the requested ID.
   */
  public getAdapter(id: GameFamilyId): IGameAdapter {
    const adapter = this.adapters.get(id);
    if (!adapter) {
      throw new Error(`No IGameAdapter registered for game family '${id}'.`);
    }
    return adapter;
  }

  /**
   * Lists all currently registered `IGameAdapter` instances.
   */
  public listAdapters(): IGameAdapter[] {
    return Array.from(this.adapters.values());
  }

  /**
   * Resolves the most specific `IGameAdapter` for a given AMP instance or hint object:
   * 1. Explicit `gameFamily` property if provided and registered
   * 2. Identity tier: specialized adapters (priority order `minecraft`, `steam-ue`, `bepinex`,
   *    `source-zomboid`, then custom adapters) are asked about the module / template fields only
   * 3. Name tier: only when nothing matched and the module is absent or `GenericModule`, the
   *    same adapters are asked again with `friendlyName` / `instanceName` included
   * 4. Universal fallback to `generic-amp` so 100% of AMP instances resolve to a valid adapter
   */
  public resolveAdapter(
    instanceOrHint: AdapterResolutionHint = {}
  ): IGameAdapter {
    return this.resolveAdapterWithEvidence(instanceOrHint).adapter;
  }

  /**
   * `resolveAdapter`, plus what the decision rested on. A caller holding other evidence (the
   * contents of a mods directory, a save, a log) should let it outrank a `name` or `fallback`
   * resolution, and should not let it outrank an `explicit` or `identity` one.
   */
  public resolveAdapterWithEvidence(
    instanceOrHint: AdapterResolutionHint = {}
  ): AdapterResolution {
    const hint: AdapterResolutionHint =
      instanceOrHint && typeof instanceOrHint === "object" ? instanceOrHint : {};
    if (hint.gameFamily && this.adapters.has(hint.gameFamily)) {
      return { adapter: this.adapters.get(hint.gameFamily)!, evidence: "explicit" };
    }

    // An operator may call a Valheim server "Ironforge" or a Palworld server "Velocity Pals".
    // What the instance runs is stated by its module and template; its display name is consulted
    // only when those say nothing.
    const identity = pickStrings(hint, IDENTITY_FIELDS);
    const byIdentity = this.findSpecializedAdapter(identity);
    if (byIdentity) {
      return { adapter: byIdentity, evidence: "identity" };
    }
    const generic = this.getAdapter("generic-amp");
    // The generic adapter also has first-class support for some games (Factorio, Terraria, ...).
    // When the identity fields name one of those, the display name must not hand the instance
    // to another adapter ("Carbon Copy Terraria" is not a Rust server).
    if (this.genericRecognizes(generic, identity)) {
      return { adapter: generic, evidence: "identity" };
    }

    const moduleName = (identity.module ?? "").trim().toLowerCase();
    if (moduleName === "" || moduleName === "genericmodule") {
      const named = { ...identity, ...pickStrings(hint, NAME_FIELDS) };
      const byName = this.findSpecializedAdapter(named);
      if (byName) {
        return { adapter: byName, evidence: "name" };
      }
      if (this.genericRecognizes(generic, named)) {
        return { adapter: generic, evidence: "name" };
      }
    }

    // Universal fallback to GenericAmpAdapter
    return { adapter: generic, evidence: "fallback" };
  }

  /** First specialized adapter (built-in priority order, then custom ones) that claims the fields. */
  private findSpecializedAdapter(fields: InstanceHint): IGameAdapter | undefined {
    if (Object.keys(fields).length === 0) {
      return undefined;
    }
    for (const familyId of SPECIALIZED_ADAPTER_ORDER) {
      const adapter = this.adapters.get(familyId);
      if (adapter && adapter.matchesInstance(fields)) {
        return adapter;
      }
    }
    for (const [id, adapter] of this.adapters.entries()) {
      if (
        id !== "generic-amp" &&
        !SPECIALIZED_ADAPTER_ORDER.includes(id) &&
        adapter.matchesInstance(fields)
      ) {
        return adapter;
      }
    }
    return undefined;
  }

  /** True when the generic adapter itself recognizes the fields as one of its specialized games. */
  private genericRecognizes(generic: IGameAdapter, fields: InstanceHint): boolean {
    const detect = (
      generic as IGameAdapter & {
        detectSpecializedGame?: (instance: InstanceHint) => string;
      }
    ).detectSpecializedGame;
    if (typeof detect !== "function" || Object.keys(fields).length === 0) {
      return false;
    }
    return detect.call(generic, fields) !== "generic";
  }
}
