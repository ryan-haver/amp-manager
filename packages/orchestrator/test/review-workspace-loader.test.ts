import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import * as loader from "../src/workspace-loader.js";
import { AdapterRegistry } from "../src/adapter-registry.js";

const packagesDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

/**
 * Review finding #22: workspace packages are imported by package specifier only. A relative
 * `dist/index.js` path (or a file-URL fallback) can load a second copy of a module, and a second
 * copy has its own classes and its own module-level state.
 */
describe("November review: workspace packages load as a single instance", () => {
  it("re-exports each workspace package as the very namespace its specifier resolves to", async () => {
    const specifiers: Record<keyof typeof loader, string> = {
      typesMod: "@amp-manager/types",
      syncEngineMod: "@amp-manager/sync-engine",
      diagnosticsMod: "@amp-manager/diagnostics",
      minecraftAdapterMod: "@amp-manager/adapter-minecraft",
      steamUeAdapterMod: "@amp-manager/adapter-steam-ue",
      bepinexAdapterMod: "@amp-manager/adapter-bepinex",
      sourceZomboidAdapterMod: "@amp-manager/adapter-source-zomboid",
      genericAmpAdapterMod: "@amp-manager/adapter-generic",
    };
    // Exactly these names: other source files and tests import them.
    expect(Object.keys(loader).sort()).toEqual(Object.keys(specifiers).sort());

    for (const [name, specifier] of Object.entries(specifiers)) {
      const viaSpecifier = (await import(specifier)) as Record<string, unknown>;
      const viaLoader = loader[name as keyof typeof loader] as Record<string, unknown>;
      expect(viaLoader, name).toBe(viaSpecifier);
    }
  });

  it("gives adapters the same ConfigEngine and log analyzer classes that the specifiers export", async () => {
    const { ConfigEngine } = await import("@amp-manager/sync-engine");
    const { UniversalLogAnalyzer } = await import("@amp-manager/diagnostics");
    expect(loader.syncEngineMod.ConfigEngine).toBe(ConfigEngine);

    const registry = new AdapterRegistry();
    const internals = (id: Parameters<AdapterRegistry["getAdapter"]>[0]) =>
      registry.getAdapter(id) as unknown as { configEngine?: unknown; logAnalyzer?: unknown };

    // Adapters that own a ConfigEngine built it from the one shared class.
    for (const id of ["steam-ue", "source-zomboid", "generic-amp"] as const) {
      expect(internals(id).configEngine, id).toBeInstanceOf(ConfigEngine);
    }
    for (const id of ["minecraft", "steam-ue", "bepinex", "source-zomboid", "generic-amp"] as const) {
      expect(internals(id).logAnalyzer, id).toBeInstanceOf(UniversalLogAnalyzer);
    }
    // The registry's adapters are instances of the classes the specifiers export.
    const { MinecraftAdapter } = await import("@amp-manager/adapter-minecraft");
    const { GenericAmpAdapter } = await import("@amp-manager/adapter-generic");
    expect(registry.getAdapter("minecraft")).toBeInstanceOf(MinecraftAdapter);
    expect(registry.getAdapter("generic-amp")).toBeInstanceOf(GenericAmpAdapter);
  });

  it("shares module-level state: a QuarantineError from an adapter is recognised by the loader's sync-engine", async () => {
    const { QuarantineError } = await import("@amp-manager/sync-engine");
    const error = new QuarantineError("x", { phase: "validation", sessionId: "s", quarantineDir: "q" });
    expect(loader.syncEngineMod.isQuarantineError(error)).toBe(true);
    expect(error).toBeInstanceOf(loader.syncEngineMod.QuarantineError);
  });

  it("has no relative dist import or dynamic module loading left in the adapters or loaders", () => {
    const sources = [
      "orchestrator/src/workspace-loader.ts",
      "mcp-server/src/workspace-loader.ts",
      "adapters/minecraft/src/index.ts",
      "adapters/minecraft/src/conflict-resolver.ts",
      "adapters/minecraft/src/conflict-detector.ts",
      "adapters/minecraft/src/modrinth-client.ts",
      "adapters/bepinex/src/bepinex-adapter.ts",
      "adapters/bepinex/src/index.ts",
      "adapters/generic-amp/src/index.ts",
      "adapters/source-zomboid/src/index.ts",
      "adapters/steam-ue/src/index.ts",
    ];
    for (const relative of sources) {
      const text = fs.readFileSync(path.join(packagesDir, relative), "utf8");
      // No module path literal that reaches into a sibling's build output.
      expect(text, relative).not.toMatch(/["'][^"'\n]*dist\/index\.js["']/);
      expect(text, relative).not.toMatch(/\bawait\s+import\s*\(/);
      expect(text, relative).not.toMatch(/importWorkspaceModule|pathToFileURL/);
    }
    // Every workspace package an adapter imports is declared in its package.json.
    for (const adapter of ["minecraft", "bepinex", "generic-amp", "source-zomboid", "steam-ue"]) {
      const adapterDir = path.join(packagesDir, "adapters", adapter);
      const declared = Object.keys((JSON.parse(fs.readFileSync(path.join(adapterDir, "package.json"), "utf8")) as { dependencies?: Record<string, string> }).dependencies ?? {});
      const imported = new Set<string>();
      for (const file of fs.readdirSync(path.join(adapterDir, "src")).filter(name => name.endsWith(".ts"))) {
        for (const match of fs.readFileSync(path.join(adapterDir, "src", file), "utf8").matchAll(/from\s+"(@amp-manager\/[a-z-]+)"/g)) imported.add(match[1]);
      }
      expect(imported.size, adapter).toBeGreaterThan(0);
      for (const specifier of imported) expect(declared, `${adapter} -> ${specifier}`).toContain(specifier);
    }
  });
});
