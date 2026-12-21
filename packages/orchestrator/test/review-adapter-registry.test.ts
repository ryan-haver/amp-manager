import { describe, expect, it } from "vitest";
import type { AmpInstance, GameFamilyId, IGameAdapter } from "@amp-manager/types";
import { AdapterRegistry } from "../src/adapter-registry.js";

type Hint = Partial<AmpInstance> & { templateName?: string; gameFamily?: GameFamilyId };

/**
 * Review finding #23.1: an operator-chosen display name must not decide which adapter handles an
 * instance when the module / template fields already say what it runs.
 */
describe("November review: two-tier adapter resolution", () => {
  const registry = new AdapterRegistry();
  const resolve = (hint: Hint): string => registry.resolveAdapter(hint).id;
  const evidence = (hint: Hint): string => {
    const resolution = registry.resolveAdapterWithEvidence(hint);
    return `${resolution.adapter.id} by ${resolution.evidence}`;
  };

  it("lets the module and template fields outrank the display name", () => {
    // Each display name contains a Minecraft server-software word.
    expect(resolve({ module: "GenericModule", moduleDisplayName: "Palworld", friendlyName: "Velocity Pals" })).toBe("steam-ue");
    expect(resolve({ module: "GenericModule", moduleDisplayName: "Project Zomboid", friendlyName: "Sponge Bob PZ" })).toBe("source-zomboid");
    expect(resolve({ module: "GenericModule", moduleDisplayName: "Rust", friendlyName: "Bedrock Rust" })).toBe("source-zomboid");
    expect(resolve({ module: "GenericModule", moduleDisplayName: "Valheim", applicationName: "Valheim", friendlyName: "Paper Vikings", instanceName: "Valheim01" })).toBe("bepinex");
    expect(resolve({ module: "GenericModule", moduleDisplayName: "ARK: Survival Ascended", friendlyName: "Forge ARK cluster" })).toBe("steam-ue");
    expect(resolve({ module: "srcds", friendlyName: "Forged Alliance TF2" })).toBe("source-zomboid");
    expect(resolve({ module: "srcds", friendlyName: "Paper Fabric Velocity" })).toBe("source-zomboid");
    expect(resolve({ module: "Rust", friendlyName: "Quilt Rust" })).toBe("source-zomboid");
    // ...and the other way round: a Minecraft module with another game's name in its title.
    expect(resolve({ module: "Minecraft", friendlyName: "Valheim-themed MC" })).toBe("minecraft");
    expect(resolve({ module: "GenericModule", moduleDisplayName: "Minecraft Bedrock Edition", friendlyName: "Rust and Zomboid fans" })).toBe("minecraft");
    // Other adapters' words in the display name lose to the identity fields too.
    expect(resolve({ module: "GenericModule", moduleDisplayName: "Satisfactory", friendlyName: "The Ark of Rust" })).toBe("steam-ue");
    expect(evidence({ module: "GenericModule", moduleDisplayName: "Palworld", friendlyName: "Velocity Pals" })).toBe("steam-ue by identity");
  });

  it("does not let a word inside a longer word, or an ordinary English word, pick an adapter", () => {
    // The review's examples: "forge" inside "Ironforge" / "CurseForge" is not Minecraft Forge.
    expect(resolve({ module: "GenericModule", friendlyName: "Ironforge Valheim" })).toBe("bepinex");
    expect(resolve({ module: "GenericModule", friendlyName: "CurseForge ARK" })).toBe("steam-ue");
    expect(resolve({ module: "GenericModule", friendlyName: "Paperclip Factory" })).toBe("generic-amp");
    expect(resolve({ module: "GenericModule", friendlyName: "Fabricators Guild" })).toBe("generic-amp");
    // "Carbon" / "Oxide" alone are not Rust; "Torchlight" is not the Space Engineers Torch wrapper.
    expect(resolve({ module: "GenericModule", moduleDisplayName: "Terraria", friendlyName: "Carbon Copy Terraria" })).toBe("generic-amp");
    expect(resolve({ module: "GenericModule", friendlyName: "Carbon Copy Terraria" })).toBe("generic-amp");
    expect(resolve({ module: "GenericModule", friendlyName: "Nitrous Oxide Racing" })).toBe("generic-amp");
    expect(evidence({ module: "GenericModule", moduleDisplayName: "Torchlight Server" })).toBe("generic-amp by fallback");
    expect(evidence({ module: "GenericModule", moduleDisplayName: "Abiotic Factor" })).toBe("generic-amp by fallback");
  });

  it("still uses the display name when the identity fields say nothing", () => {
    expect(evidence({ friendlyName: "AllTheMods9 Forge Server" })).toBe("minecraft by name");
    expect(evidence({ module: "GenericModule", friendlyName: "ATM9 NeoForge Server" })).toBe("minecraft by name");
    expect(evidence({ module: "GenericModule", instanceName: "PaperMC01" })).toBe("minecraft by name");
    expect(evidence({ module: "GenericModule", friendlyName: "ARK: Survival Ascended Cluster" })).toBe("steam-ue by name");
    expect(evidence({ module: "GenericModule", friendlyName: "Valheim Plus Dedicated" })).toBe("bepinex by name");
    expect(evidence({ module: "GenericModule", friendlyName: "Core Keeper Co-op" })).toBe("bepinex by name");
    expect(evidence({ module: "GenericModule", friendlyName: "Rust Oxide Wipe Server" })).toBe("source-zomboid by name");
    expect(evidence({ module: "GenericModule", friendlyName: "Carbon Mod Rust 2x" })).toBe("source-zomboid by name");
    expect(evidence({ module: "GenericModule", friendlyName: "Factorio Space Age" })).toBe("generic-amp by name");
  });

  it("does not consult the display name for a module it does not know", () => {
    // The module is stated and is not the generic one: a name is not allowed to contradict it.
    expect(evidence({ module: "SomeFutureModule", friendlyName: "Minecraft Forge Survival" })).toBe("generic-amp by fallback");
    expect(evidence({ module: "SomeFutureModule", instanceName: "Valheim01" })).toBe("generic-amp by fallback");
  });

  it("gives each game exactly one owner", () => {
    // Core Keeper is a Unity/BepInEx game; 7 Days to Die is not a Source game.
    expect(evidence({ module: "GenericModule", moduleDisplayName: "Core Keeper", applicationName: "Core Keeper" })).toBe("bepinex by identity");
    expect(evidence({ module: "SevenDays" })).toBe("bepinex by identity");
    expect(evidence({ module: "GenericModule", moduleDisplayName: "7 Days to Die" })).toBe("bepinex by identity");
    expect(registry.getAdapter("source-zomboid").supportedAmpModules).not.toContain("SevenDays");
    expect(registry.getAdapter("source-zomboid").matchesInstance({ module: "SevenDays" })).toBe(false);
    // Games the generic adapter supports first-class are identified by identity, not as a fallback.
    expect(evidence({ module: "GenericModule", moduleDisplayName: "Factorio", friendlyName: "Fabricators Factorio" })).toBe("generic-amp by identity");
    expect(evidence({ module: "GenericModule", templateName: "Terraria tModLoader" })).toBe("generic-amp by identity");
  });

  it("keeps the explicit family, the universal fallback and the existing resolutions", () => {
    expect(evidence({ gameFamily: "bepinex", module: "Minecraft" })).toBe("bepinex by explicit");
    expect(evidence({})).toBe("generic-amp by fallback");
    expect(evidence(undefined as unknown as Hint)).toBe("generic-amp by fallback");
    expect(evidence({ module: "GenericModule", templateName: "CustomUnlistedIndieGameServer", instanceId: "inst-999" })).toBe("generic-amp by fallback");
    // Non-string junk from a loosely typed caller is ignored rather than thrown on.
    expect(evidence({ module: 42 as unknown as string, friendlyName: ["Forge"] as unknown as string })).toBe("generic-amp by fallback");

    expect(resolve({ module: "Minecraft", friendlyName: "ATM9 NeoForge Server" })).toBe("minecraft");
    expect(resolve({ module: "GenericModule", templateName: "PaperMC 1.21" })).toBe("minecraft");
    expect(resolve({ module: "GenericModule", applicationName: "Palworld Dedicated Server" })).toBe("steam-ue");
    expect(resolve({ module: "GenericModule", templateName: "Enshrouded" })).toBe("steam-ue");
    expect(resolve({ module: "GenericModule", templateName: "V Rising Server" })).toBe("bepinex");
    expect(resolve({ module: "srcdsModule", applicationName: "Counter-Strike 2" })).toBe("source-zomboid");
  });

  it("asks a custom adapter about identity before any built-in adapter sees the display name", () => {
    const seen: Array<Record<string, unknown>> = [];
    const custom = {
      id: "custom-game" as GameFamilyId,
      displayName: "Custom",
      supportedAmpModules: ["GenericModule"],
      matchesInstance: (instance: Record<string, unknown>) => {
        seen.push({ ...instance });
        return instance.moduleDisplayName === "My Custom Game";
      },
    } as unknown as IGameAdapter;
    const withCustom = new AdapterRegistry([custom]);

    const resolution = withCustom.resolveAdapterWithEvidence({
      module: "GenericModule",
      moduleDisplayName: "My Custom Game",
      friendlyName: "Forge of Valheim",
      instanceId: "abc",
    });
    expect(resolution.adapter.id).toBe("custom-game");
    expect(resolution.evidence).toBe("identity");
    // The identity tier hands adapters the identity fields and nothing else.
    expect(seen).toEqual([{ module: "GenericModule", moduleDisplayName: "My Custom Game" }]);
  });
});
