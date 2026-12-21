import { afterEach, describe, expect, it, vi } from "vitest";
import type { ModOrPluginMetadata } from "@amp-manager/types";
import { BepInExAdapter } from "../src/bepinex-adapter.js";

describe("Unity and Harmony attribution", () => {
  const adapter = new BepInExAdapter();
  it("reports both sides of a declared incompatibility", () => {
    const report = adapter.parseLogs("ERROR: Could not load [Plugin 4.0] because it is incompatible with: Other");
    expect(report.rootCauses.flatMap(c => c.affectedModsOrPlugins)).toEqual(expect.arrayContaining(["Plugin 4.0", "Other"]));
  });

  it("keeps named plugins and filters framework sources from Unity exception context", () => {
    const report = adapter.parseLogs([
      "ERROR: HarmonyException [Error : TreeTools] [Info : Unity Log] [System 1.0.0] [Pack 2.1] [Warning : System]",
      "ERROR: HarmonyException [Warning :   ]",
    ].join("\n"));
    const affected = report.rootCauses.flatMap(c => c.affectedModsOrPlugins);
    expect(affected).toEqual(expect.arrayContaining(["TreeTools", "Pack"]));
    expect(affected).not.toContain("System");
    expect(affected).not.toContain("Unity Log");
    expect(affected).not.toContain("");
  });
});

describe("Thunderstore package coordinates", () => {
  const sample = (id: string, name: string, authors?: string[]): ModOrPluginMetadata => ({
    id, name, authors, filePath: "example/sample.dll", fileName: "sample.dll", version: "1.0", environment: "both",
    loader: "bepinex", sha256: "", sizeBytes: 4, dependencies: [],
  });
  afterEach(() => vi.unstubAllGlobals());

  it("handles the function constructor and encodes independently supplied names and authors", async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockImplementation(async () => Response.json({ version_number: "1.0" }));
    const updates = await new BepInExAdapter(fetchImpl).checkModUpdates([
      sample("id", "Nice Plugin", ["Author X"]), sample("local", "", ["Author"]),
      sample("plugin", "Team-Plugin"), sample("legacy", "", []),
    ]);
    expect(fetchImpl.mock.calls.map(([target]) => new URL(String(target)).pathname.split("/").slice(-3, -1))).toEqual([
      ["Author%20X", "Nice%20Plugin"], ["Author", "local"], ["Team", "Plugin"], ["legacy", "legacy"],
    ]);
    expect(updates.every(update => update.status === "ok" && !update.updateAvailable)).toBe(true);
  });

  it("isolates an error from the default transport and honors the per-call override", async () => {
    const fallback = vi.fn<typeof fetch>().mockRejectedValue("unavailable");
    vi.stubGlobal("fetch", fallback);
    const instance = new BepInExAdapter();
    const mods = [sample("A-B", "B")];
    expect(await instance.checkModUpdates(mods)).toMatchObject([{ status: "error", error: "unavailable" }]);
    const override = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json({ version_number: "2.0" }));
    expect(await instance.checkModUpdates(mods, undefined, override)).toMatchObject([{ status: "ok", updateAvailable: true }]);
    expect(fallback).toHaveBeenCalledTimes(1);
    expect(override).toHaveBeenCalledTimes(1);
  });
});
