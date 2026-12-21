import { expect, it } from "vitest";

const source = "../../../scripts/lib/amp-lab-resources.mjs";
const { checkStoreFilters } = await import(source);

// Simulate failures outside the provider response contract as well. A
// journal write can fail after AMP has already persisted a preference.
it.each(["note", "note-after-change", "restore-race", "restore-drift", "duplicate", "player", "tasks", "no-manager"])(
  "protects the original store selection on %s", async fault => {
    const writes: unknown[] = [], result: Record<string, unknown> = {};
    let filters = {}, reads = 0;
    const local = async (operation: string, body: Record<string, unknown>, verify: () => Promise<void>) => {
      switch (operation) {
        case "Core/GetTasks": return fault === "tasks" ? [{}] : [];
        case "Core/GetUserList": return fault === "player" ? { user: "unreported" } : {};
        case "StorePlugin/GetAvailableStores": return [{ Name: "Modrinth", Id: "modrinth" }];
        case "StorePlugin/GetStoreFilterKeys": return fault === "duplicate" ? ["version", "Version"] : ["version"];
        case "StorePlugin/GetStoreFilterValues": return ["unreported-value"];
        case "StorePlugin/GetStoreFilterSelections":
          reads++;
          if (fault === "restore-race" && reads === 5 || fault === "restore-drift" && reads === 7) {
            filters = { other: "unreported" };
          }
          return filters;
        case "StorePlugin/SetStoreFilterSelections":
          filters = body.Filters as object;
          writes.push(filters);
          return verify();
        default: throw new Error("Unexpected manager request");
      }
    };
    const note = (name: string) => {
      if (name === "store-filter-restore-requested" && fault === "note" ||
          name === "store-filter-verified" && fault === "note-after-change") throw new Error("journal unavailable");
    };
    const stopped = async () => {
      if (fault === "no-manager") throw new Error("not the expected manager");
    };
    await expect(checkStoreFilters({ local, note, result, stopped })).rejects.toThrow();
    if (fault.startsWith("note")) {
      expect(writes).toHaveLength(2);
      expect(filters).toEqual({});
      expect(result.storeFilter).toMatchObject({ restored: true });
    } else if (fault.startsWith("restore-")) {
      expect(writes).toHaveLength(fault === "restore-race" ? 1 : 2);
      expect(filters).toEqual({ other: "unreported" });
      expect(result.storeFilter).not.toMatchObject({ restored: true });
    } else expect(writes).toEqual([]);
    expect(JSON.stringify(result)).not.toContain("unreported");
  });
