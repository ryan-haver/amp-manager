import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { privateBot, runBot } from "./bot-command-fixture.js";

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

it.each(["stack", "multiple", "only-unrelated", "short", "empty", "denied", "changed", "missing",
  "no-inventory", "no-plugin", "unknown", "bad-count", "zero-count", "no-blocks"])(
  "measures the requested block quantity with inventory changes (%s)", async mode => {
    const requested = mode === "multiple" || mode === "short" ? 2 : 1;
    const config: Record<string, string> = { ...privateBot, MC_TEST_BLOCK: "dirt" };
    if (mode !== "stack") config.MC_COLLECT_COUNT = mode === "bad-count" ? "2x" : mode === "zero-count" ? "0" : String(requested);
    const f = runBot("inventory-test", config, { modules: {
      "mineflayer-pathfinder": { pathfinder: vi.fn(), Movements: class {} }, "minecraft-data": () => ({}),
    } });
    const items = [{ name: "dirt", count: 4, slot: 13 }, { name: "stone", count: 3, slot: 14 }];
    const inventory = { slots: Array(40), items: () => items, emptySlotCount: () => 40 - items.length };
    const blocks = [{ type: 8 }, { type: 8 }];
    const findBlocks = vi.fn(() => mode === "no-blocks" ? [] : blocks.map((_, i) => i));
    const collect = vi.fn(async () => {
      if (mode === "denied") throw new Error("collection denied");
      if (mode === "only-unrelated") items.push({ name: "sand", count: 2, slot: 15 });
      else if (mode === "empty") items.splice(0);
      else if (mode === "multiple") {
        items[0].count++;
        items.push({ name: "dirt", count: 1, slot: 16 });
      } else items[0].count++;
    });
    Object.assign(f.bot, { inventory: mode === "no-inventory" ? null : inventory,
      collectBlock: mode === "no-plugin" ? {} : { collect }, pathfinder: { setMovements: vi.fn() },
      registry: { blocksByName: mode === "unknown" ? {} : { dirt: { id: 8 } } },
      findBlocks, blockAt: (index: number) => mode === "missing" ? null : mode === "changed" ? { type: 6 } : blocks[index] });
    f.bot.emit("spawn");
    f.bot.emit("spawn");
    await vi.advanceTimersByTimeAsync(2000);
    f.bot.emit("end");
    const success = mode === "stack" || mode === "multiple";
    expect(f.exits).toEqual([success ? 0 : 1]);
    if (success) {
      expect(collect).toHaveBeenCalledOnce();
      expect(collect).toHaveBeenCalledWith(blocks.slice(0, requested));
      expect(findBlocks).toHaveBeenCalledWith({ matching: 8, count: requested, maxDistance: 32 });
      expect(f.report().finalInventory.itemsCollected).toBe(requested);
    } else if (mode === "only-unrelated") expect(f.report().finalInventory.itemsCollected).toBe(0);
    else if (mode === "short") expect(f.report().finalInventory.itemsCollected).toBe(1);
    else if (!["denied", "empty"].includes(mode)) expect(collect).not.toHaveBeenCalled();
  });

it.each(["verified", "no-item", "empty-recipe", "no-recipe", "no-inventory", "no-data", "denied", "permission", "echo", "invalid-count", "player", "generic"])(
  "checks JEI system replies and recipe metadata separately (%s)", async mode => {
    const item = { name: "diamond", id: 5, displayName: "Diamond", stackSize: 64 };
    const variants = mode === "no-recipe" ? [] : mode === "empty-recipe" ? [{}] :
      [{ result: { id: 5, count: 8 }, ingredients: [1, 2] }, { ingredients: [3] }];
    const data = { itemsByName: mode === "no-item" ? {} : { diamond: item }, recipes: { 5: variants } };
    const f = runBot("jei-client-test", { ...privateBot, MC_TEST_ITEM: "diamond", MC_RECIPE_COUNT: mode === "invalid-count" ? "1x" : "1" },
      { modules: { "minecraft-data": () => mode === "no-data" ? null : data } });
    Object.assign(f.bot, { inventory: mode === "no-inventory" ? null :
      { slots: [item, null], items: () => [item], emptySlotCount: () => 1 } });
    f.bot.emit("spawn");
    f.bot.emit("messagestr", "JEI recipe announcement", "system");
    await vi.advanceTimersByTimeAsync(3000);
    const message = mode === "denied" ? "Unknown command /jei" : mode === "generic" ? "Command usage: /help" :
      mode === "permission" ? "JEI requires additional permissions" : mode === "echo" ? "/jei<--[HERE]" : "Just Enough Items recipes";
    f.bot.emit("messagestr", message, mode === "player" ? "chat" : "system");
    for (let i = 0; i < 500; i++) f.bot.emit("messagestr", "unrelated", "system");
    await vi.advanceTimersByTimeAsync(2000);
    f.bot.emit("end");
    expect(f.exits).toEqual([mode === "verified" ? 0 : 1]);
    const result = f.report();
    if (mode === "verified") {
      expect(result.testItemRecipes).toEqual({ count: 2, types: [8, 1] });
      expect(result.jeiResponse).toEqual([message]);
      expect(result.recipeRegistry.source).toBe("minecraft-data");
      expect(result.sampleRecipe.ingredientCount).toBe(2);
    }
    if (mode === "invalid-count") expect(result.tests.at(-1).message).toContain("Invalid MC_RECIPE_COUNT");
    if (["generic", "denied", "permission", "echo", "player"].includes(mode)) expect(result.jeiChatActivity.detected).toBe(false);
    expect(result.summary.jeiVerdict).toBe(mode === "verified" ? "Command and recipe checks passed" : "JEI checks incomplete");
  });

it.each(["namespaced", "simple", "no-block", "no-wrench", "unknown", "other-mod", "player", "invalid-radius", "bad-registry"])(
  "corroborates Create metadata with a named mod in a server response (%s)", async mode => {
    const f = runBot("create-mechanics-test", { ...privateBot, MC_CREATE_BLOCK: "cogwheel",
      MC_SEARCH_RADIUS: mode === "invalid-radius" ? "0" : "40" });
    const prefix = mode === "simple" ? "" : "create:";
    const wrench = { name: prefix + "wrench", count: 2, slot: 11 };
    const blocks = Object.fromEntries(["cogwheel", "shaft", "gearbox"].map((key, index) => [prefix + key, { id: 5 + index }]));
    const items = mode === "simple" ? [] : [wrench, { name: "wrench_case" }];
    const findBlocks = vi.fn(() => mode === "simple" ? [] : [{ x: 1, y: 70, z: 2 }]);
    Object.assign(f.bot, { findBlocks,
      registry: mode === "bad-registry" ? undefined : { blocksByName: mode === "no-block" ? {} : blocks,
        itemsByName: mode === "no-wrench" ? {} : { [wrench.name]: { ...wrench, id: 12, stackSize: 64 } } },
      inventory: { items: () => items } });
    f.bot.emit("spawn");
    f.bot.emit("messagestr", "Mods: create", "system");
    await vi.advanceTimersByTimeAsync(3000);
    const message = mode === "other-mod" ? "Mods: create_deco@0.5.5" : mode === "unknown" ? "Unknown command: create" : "Mods: create@0.5.0";
    f.bot.emit("messagestr", message, mode === "player" ? "chat" : "system");
    for (let i = 0; i < 500; i++) f.bot.emit("messagestr", "unrelated", "system");
    await vi.advanceTimersByTimeAsync(2000);
    f.bot.emit("end");
    const success = mode === "simple" || mode === "namespaced";
    expect(f.exits).toEqual([success ? 0 : 1]);
    const result = f.report();
    if (success) {
      expect(findBlocks).toHaveBeenCalledWith({ matching: 5, count: 100, maxDistance: 40 });
      expect(result.inventoryCreateItems.count).toBe(mode === "simple" ? 0 : 1);
      expect(result.worldBlocks.observed).toBe(mode === "namespaced");
      expect(result.mechanicalComponents.found).toBe(3);
    } else expect(result.summary.createVerdict).toBe("Create checks incomplete");
    if (["other-mod", "unknown", "player"].includes(mode)) expect(result.modCommand.createDetected).toBe(false);
  });

it("keeps mod versions aligned across blank entries and ignores player claims", async () => {
  const f = runBot("mod-validator", { ...privateBot, MC_EXPECTED_MODS: "jei, ,create", MC_MOD_VERSIONS: "1.0,,2.0" });
  f.bot.emit("spawn");
  await vi.advanceTimersByTimeAsync(2000);
  f.bot.emit("messagestr", "Mods: create@2.0", "chat");
  f.bot.emit("messagestr", "Mods: jei@1.0, create@1.5", "system");
  await vi.advanceTimersByTimeAsync(5000);
  expect(f.exits).toEqual([1]);
  expect(f.report().tests.at(-1)).toMatchObject({ name: "Mod: create (version)", passed: false });
  expect(f.report().chatLog).toHaveLength(1);
});
