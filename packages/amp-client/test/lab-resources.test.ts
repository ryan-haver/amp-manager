import { expect, it, vi } from "vitest";
import { AmpApiError } from "@amp-manager/amp-client";

vi.mock("node:timers/promises", async original => ({
  ...await original<typeof import("node:timers/promises")>(), setTimeout: async () => {},
}));
vi.mock("../../../scripts/lib/amp-lab-world.mjs", () => ({ verifyStoppedWorld: vi.fn() }));
const script = "../../../scripts/lib/amp-lab-resources.mjs";
const { checkDiagnostics, checkSuspension, inspectResources, readStore, refreshVersions, checkStoreFilters } = await import(script);
const item = { id: "735874b5-a2b8-4ee5-a482-e168c06b63da" };
function options() {
  const result: Record<string, any> = {};
  return { item, result, stopped: vi.fn(), note: vi.fn() };
}

it.each(["missing", "linked", "partial", "alias", "short"])("only reads an unambiguous properties file (%s)", async mode => {
  const text = "server-port=25571\nwhite-list=true\nenforce-whitelist=true\nonline-mode=true\nenable-status=true";
  const base = options();
  const local = vi.fn(async (method: string) => {
    switch (method) {
      case "Core/GetTasks": case "StorePlugin/GetAvailableStores": return [];
      case "Core/GetPortSummaries": return [{ PortNumber: "25571" }];
      case "FileManagerPlugin/GetDirectoryListing":
        return mode === "missing" ? [] : [{ Name: "server.properties", isDirectory: false,
          Size: mode === "short" ? 0 : text.length, IsLink: mode === "linked" }];
      case "FileManagerPlugin/ReadFileChunk": return { Result: Buffer.from(mode === "partial" ? "x" : text).toString("base64") };
      case "Core/GetScheduleData": return { Triggers: [] };
      default: throw new Error("unexpected read");
    }
  });
  const managerRow = { ApplicationEndpoints: [{ PortNumber: 25571 }, { Endpoint: false }, null] };
  const run = inspectResources({ ...base, local, managerRow });
  if (mode === "partial" || mode === "linked") {
    await expect(run).rejects.toThrow(mode === "partial" ? "incomplete-game-file" : "unexpected-lab-entry");
  } else {
    await run;
    const ok = mode === "alias";
    expect(base.result.resources).toMatchObject({ configured: ok, published: ok, matchedPort: ok });
  }
  const reads = local.mock.calls.filter(([op]) => op.endsWith("/ReadFileChunk"));
  expect(reads).toHaveLength(Number(["partial", "alias"].includes(mode)));
  expect(JSON.stringify(base.result)).not.toContain("25571");
});

it("declines busy metadata reads or malformed diagnostics without saving their contents", async () => {
  for (const read of [inspectResources, readStore, checkDiagnostics]) {
    const local = vi.fn(async () => [{}]);
    await expect(read({ ...options(), local })).rejects.toThrow("lab-tasks-need-review");
    expect(local).toHaveBeenCalledOnce();
  }
  const base = options();
  await expect(checkDiagnostics({ ...base, local: async () => [], liveSettings: async () => ["private"] }))
    .rejects.toThrow("invalid-manager-diagnostics");
  expect(JSON.stringify(base.result)).not.toContain("private");
});

it.each(["number", "unspecified", "unusable", "mismatch", "duplicate"])("validates the exact provider and category identity (%s)", async mode => {
  const base = options();
  const local = async (op: string, input: Record<string, unknown>, verify: (value: unknown) => void) => {
    if (op === "Core/GetTasks") return [];
    if (op === "StorePlugin/GetAvailableStores") {
      const store = { Name: "Modrinth", Id: mode === "unusable" ? " " : mode === "mismatch" ? "Paper" : "modrinth" };
      return mode === "duplicate" ? [store, { ...store, Id: "other" }] : [store];
    }
    expect(input.StoreName).toBe("modrinth");
    switch (op) {
      case "StorePlugin/GetStoreFilterKeys": return [];
      case "StorePlugin/GetStoreFilterSelections": return {};
      case "StorePlugin/GetStoreCategories": return [null, { CategoryId: -1 }, { CategoryId: 0 }];
      case "StorePlugin/GetStoreEntriesForCategory":
        expect(input).toEqual({ StoreName: "modrinth", CategoryId: "0", pageSize: 3 });
        return mode === "number" ? { items: [[], { ProjectId: 42 }] } : { Page: 0 };
      case "StorePlugin/SearchStore": return {};
      case "StorePlugin/GetStoreEntry":
        expect(input.EntryId).toBe("42");
        return verify({ ProjectId: 42 });
      default: throw new Error("unexpected operation");
    }
  };
  const run = readStore({ ...base, local });
  if (["number", "unspecified"].includes(mode)) {
    await run;
    expect(base.result.store.entryVerified).toBe(mode === "number" ? true : undefined);
  } else await expect(run).rejects.toThrow(mode === "unusable" ? "store-identifier-unavailable" : "no-single-available-store");
});

it("cannot certify a filter callback that never ran", async () => {
  const base = options();
  const local = async (op: string) => {
    if (op === "Core/GetTasks") return [];
    if (op === "StorePlugin/GetAvailableStores") return [{ Name: "Modrinth", Id: "modrinth" }];
    if (op.endsWith("Keys") || op.endsWith("Values")) return ["one"];
    return {};
  };
  await expect(checkStoreFilters({ ...base, local })).rejects.toThrow("store-filter-unconfirmed");
  expect(base.result.storeFilter).not.toHaveProperty("changed");
});

it.each(["version", "busy", "timeout", "contract", "transport", "delayed"])(
  "limits version refresh to verified metadata and reports only a fixed task outcome (%s)", async mode => {
    const base = options();
    const source = { version: mode === "version" ? "latest" : "26.4" };
    const stale = "MinecraftModule/RefreshVersionListsIfStale";
    let refreshes = 0, polls = 0;
    const local = async (op: string, body: Record<string, string>, verify: () => Promise<void>) => {
      if (op === "Core/GetConfig") return { Node: body.node, CurrentValue: "26.4 (release)", EnumValues: { "26.4 (release)": "26.4 (release)" } };
      if (op === "Core/GetTasks") {
        if (mode === "busy" || (refreshes && (mode === "timeout" || mode === "delayed" && !polls++))) return [{}];
        return [];
      }
      expect(["MinecraftModule/RefreshVersionLists", "Core/RefreshSettingValueList", stale]).toContain(op);
      refreshes++;
      if (op === stale && mode === "contract") throw new AmpApiError("Invalid Task response on " + op, op, 200);
      if (op === stale && mode === "transport") throw new Error("fixture transport");
      return verify();
    };
    const run = refreshVersions({ ...base, local, source });
    if (mode === "delayed") {
      await run;
      expect(base.result).toMatchObject({ versionRetained: true, versions: { before: 1, minecraft: 1, settings: 1, ifStale: 1 } });
    } else {
      const reason = mode === "version" ? "game-version-unconfirmed" : mode === "contract" ? "Invalid Task" :
        mode === "transport" ? "fixture transport" : "game-not-idle";
      await expect(run).rejects.toThrow(reason);
      expect(base.result.versionRetained).toBeUndefined();
      if (mode === "contract") expect(base.result.versions).toMatchObject({ status: 200, taskContractRejected: true });
    }
    expect(refreshes).toBe(["busy", "version"].includes(mode) ? 0 : mode === "timeout" ? 1 : 3);
  });

it.each([
  ["id", "unverified-manager-id", 0], ["mixed", "unverified-manager-state", 0], ["busy", "game-not-idle", 0],
  ["ignored", "game-suspend-unconfirmed", 1], ["stuck", "game-resume-unconfirmed", 1],
  ["no-ack", "game-resume-unconfirmed", 0], ["running", "unexpected-game-state", 0],
  ["journal", "journal unavailable", 1], ["lost", "reply lost", 1], ["delayed", "", 1],
] as const)("rechecks identity, game state and resume confirmation after a suspension (%s)", async (mode, error, expected) => {
  const base = options();
  const actions: string[] = [];
  let suspended = false, reads = 0;
  const managerRow = async () => ({ Suspended: mode === "mixed" ? "no" : suspended });
  const local = async (op: string, _: object, verify: () => Promise<void>) => {
    switch (op) {
      case "Core/GetTasks": return mode === "busy" ? [{}] : [];
      case "Core/GetModuleInfo": return { InstanceId: mode === "id" ? "other" : item.id.toUpperCase() };
      case "Core/GetStatus":
        reads++;
        if (mode === "delayed" && reads === 3) suspended = true;
        return { appState: mode === "running" && reads === 3 ? "Ready" : suspended ? "Suspended" : "Stopped" };
      case "Core/Suspend":
        actions.push(op);
        if (mode === "no-ack") return;
        suspended = !["ignored", "delayed"].includes(mode);
        if (mode === "lost") throw new Error("reply lost");
        return verify();
      case "Core/Resume":
        actions.push(op);
        if (mode !== "stuck") suspended = false;
        return verify();
      default: throw new Error("unexpected operation");
    }
  };
  const run = checkSuspension({ ...base, managerRow, local, note: (event: string) => {
    if (mode === "journal" && event === "game-resume-requested") throw new Error("journal unavailable");
  } });
  if (error) await expect(run).rejects.toThrow(error);
  else {
    await run;
    expect(base.result.suspension).toMatchObject({ initialIdle: true, suspended: true, resumed: true });
  }
  expect(actions.filter(op => op === "Core/Resume")).toHaveLength(expected);
  if (expected === 1 && mode !== "stuck") expect(suspended).toBe(false);
});
