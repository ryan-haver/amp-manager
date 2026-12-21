import { expect, it, vi } from "vitest";
import type { AmpClient } from "@amp-manager/amp-client";
import type { IGameAdapter } from "@amp-manager/types";
import { RemoteDirectories } from "../src/remote-directories.js";
import { releaseDeploymentLocks, runConflictStage } from "../src/deployment-shared.js";

it("attempts every release after one operation lock fails", () => {
  const sequence: number[] = [];
  const first = () => { sequence.push(1); };
  const second = () => { sequence.push(2); throw new Error("lease changed"); };
  expect(() => releaseDeploymentLocks([first, second])).toThrow("release all deployment locks");
  expect(sequence).toEqual([2, 1]);
});

it("refuses existing destinations, missing sources and non-sibling moves before mutation", async () => {
  const client = {
    listDirectory: vi.fn(async () => ["one", "two"].map(Filename => ({ Filename, IsDirectory: true }))),
    createDirectory: vi.fn(), renameDirectory: vi.fn(),
  };
  const dirs = new RemoteDirectories(client as unknown as AmpClient, "test");
  const began = vi.fn();
  await expect(dirs.create("parent/one")).rejects.toThrow("already exists");
  await expect(dirs.move("parent/one", "other/one", began)).rejects.toThrow("siblings");
  await expect(dirs.move("parent/one", "parent/two", began)).rejects.toThrow("vacant");
  await expect(dirs.move("parent/gone", "parent/empty", began)).rejects.toThrow("source");
  expect(client.listDirectory).toHaveBeenCalledWith("parent", "test");
  expect(began).not.toHaveBeenCalled();
  expect(client.createDirectory).not.toHaveBeenCalled();
  expect(client.renameDirectory).not.toHaveBeenCalled();
});

it("refuses to move linked AMP directories or count them as verified recovery copies", async () => {
  const client = {
    listDirectory: vi.fn(async () => [{ Filename: "world", IsDirectory: true, IsSymlink: true }]),
    createDirectory: vi.fn(), renameDirectory: vi.fn(),
  };
  const dirs = new RemoteDirectories(client as unknown as AmpClient, "test");
  await expect(dirs.exists("world")).rejects.toThrow("unique remote directory");
  await expect(dirs.move("world", "held")).rejects.toThrow("unique remote directory");
  expect(client.renameDirectory).not.toHaveBeenCalled();
});

it("skips resolution when a fresh scan is clear and blocks persistent high severity findings", async () => {
  const report = { conflicts: [{ severity: "High" }] };
  const detectConflicts = vi.fn().mockResolvedValueOnce({ conflicts: [] }).mockResolvedValue(report);
  const resolveConflicts = vi.fn();
  const adapter = { detectConflicts, resolveConflicts } as unknown as IGameAdapter;
  const options = { dryRun: false, beforeResolve: vi.fn() };
  expect((await runConflictStage(adapter, "fixture", options)).outcome).toBe("none");
  expect(options.beforeResolve).not.toHaveBeenCalled();
  await expect(runConflictStage(adapter, "fixture", options)).rejects.toThrow("Blocking conflicts remain");
  expect(options.beforeResolve).toHaveBeenCalledOnce();
  expect(resolveConflicts).toHaveBeenCalledWith(report, "keep_newest", { dryRun: false });
  expect(detectConflicts).toHaveBeenCalledTimes(3);
});
