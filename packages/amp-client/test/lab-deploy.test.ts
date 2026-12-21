import fs from "node:fs/promises";
import { createHash } from "node:crypto";
import { expect, it, vi } from "vitest";

// The full runner is covered by the CLI integration tests. Here an in-memory
// runner deliberately requests invalid transitions at the scoped client boundary.
const fake = vi.hoisted(() => ({
  run: vi.fn(), lookup: vi.fn(), play: vi.fn(), digest: vi.fn(), stage: vi.fn(),
}));
vi.mock("@amp-manager/orchestrator", () => ({
  AcceptanceRunner: class {
    constructor(private readonly deps: object) {}
    run(profile: object) { return fake.run(this.deps, profile); }
  },
  ActionLedger: class { getAction = fake.lookup; },
}));
vi.mock("../../../scripts/lib/amp-lab-save.mjs", async original => ({
  ...await original<object>(), playRestoredWorld: fake.play, stageWorld: fake.stage,
  workingSaveDigest: fake.digest, measureSave: vi.fn(),
}));
vi.mock("../../../scripts/lib/amp-lab-world.mjs", () => ({
  readLaunchFiles: () => 25571, awaitReady: vi.fn(), checkScore: vi.fn(),
  stopGame: async ({ local, result }: Record<string, any>) => {
    await local("Core/Stop");
    result.gameStopped = true;
  },
}));
const script = "../../../scripts/lib/amp-lab-deploy.mjs";
const { deployCopy, preflightDeployment, deploymentRoot, deploymentSuffix } = await import(script);
const id = "735874b5-a2b8-4ee5-a482-e168c06b63da";
const stage = "world.acceptance-staged-" + id, marker = "amp-deployment-check.txt";
const bytes = Buffer.from("AMP Manager staging verification\n");
const source = (kind: string) => ({ sourceSHA256: createHash("sha256").update(kind).digest("hex"),
  gameProof: { playback: "proof" }, worldPlan: { bytes: 144 }, snapshot: { digest: "a".repeat(64) } });

it("rejects invalid or conflicting local staging evidence before loading a save", async () => {
  const valid = source("preflight");
  for (const run of [-1, 1.5, 100]) expect(() => deploymentSuffix(run)).toThrow("invalid-deployment-run");
  expect(() => deploymentRoot(valid, "A", "other")).toThrow("invalid-game-evidence");
  expect(() => deploymentRoot(valid, "C", "deploy")).toThrow("invalid-game-evidence");
  await expect(preflightDeployment({}, "A", "deploy")).rejects.toThrow("invalid-game-evidence");
  await expect(deployCopy({ source: {} })).rejects.toThrow("invalid-game-evidence");
  for (const size of [-1, undefined, Number.MAX_SAFE_INTEGER]) {
    await expect(preflightDeployment({ ...valid, worldPlan: { bytes: size } }, "A", "deploy"))
      .rejects.toThrow("deployment-working-budget");
  }
  await fs.mkdir(deploymentRoot(valid, "A", "deploy"), { recursive: true });
  await expect(preflightDeployment(valid, "A", "deploy")).rejects.toThrow("existing-deployment-folder");
});

function exercise(fault: string) {
  const result: Record<string, any> = { exercise: "deployrunning" };
  const folders = new Set(["world"]);
  let installed = false;
  const local = vi.fn(async (op: string, args: Record<string, string>, verify: () => Promise<void>) => {
    switch (op) {
      case "Core/GetTasks": return [];
      case "Core/GetUserList": return {};
      case "Core/Stop": return;
      case "FileManagerPlugin/CreateDirectory":
        if (fault !== "missing") folders.add(args.NewPath);
        return verify();
      case "FileManagerPlugin/GetDirectoryListing":
        if (args.Dir === "") return [...folders].map(Name => ({ Name, isDirectory: true }));
        if (!installed) return fault === "occupied" ? [{}] : [];
        return [{ Name: marker, isDirectory: false, Size: fault === "size" ? 2 : bytes.length, linkTarget: fault === "link" ? "linked" : "" }];
      case "FileManagerPlugin/ReadFileChunk": return { Result: fault === "bytes" ? "YWJj" : bytes.toString("base64") };
      default: throw new Error("unexpected request");
    }
  });
  const manager = {
    getApiUrl: () => "http://127.0.0.1:1", startInstance: vi.fn(), createDirectory: vi.fn(),
    renameDirectory: vi.fn(), getStatus: () => ({ appState: fault === "not-ready" ? "Stopped" : "Ready" }),
  };
  const check = async (_scope: string, _op: string, call: () => unknown, verify?: () => unknown) => {
    const reply = await call();
    return verify ? verify() : reply;
  };
  const options = {
    result, manager, local, source: source(fault), check, scope: "lab-A", item: { id, slot: "A" },
    note: vi.fn(), stopped: vi.fn(), gameEndpoint: (port: number) => ({ host: "127.0.0.1", port }),
    checkedFile: (_op: string, call: () => unknown) => call(),
  };
  fake.stage.mockImplementation(() => {
    result.originalWorldIntact = true;
    result.uploadVerified = fault !== "unverified";
  });
  fake.play.mockImplementation(async (_opts, play) => {
    if (fault === "skipped") return;
    result.restoredWorldActive = fault !== "inactive";
    await play(options);
  });
  const entry = fault === "history" ? createHash("sha256").update("[[],[]]").digest("hex") : "entry";
  fake.digest.mockReset().mockResolvedValueOnce(entry).mockResolvedValue(fault === "different" ? "changed" : entry);
  fake.lookup.mockReturnValue({ details: { recovery: [null, null, { target: "world", remote: true,
    backup: { fileHashes: {}, directoryPaths: [] } }] } });
  fake.run.mockImplementation(async ({ ampClient: client, healthProbe }, profile) => {
    const probe = () => healthProbe.probe(profile.healthProbe);
    switch (fault) {
      case "wrong-id": return client.getStatus("another");
      case "changed": return healthProbe.probe({ ...profile.healthProbe, port: 25572 });
      case "path": return client.listDirectory("world/../held", id);
      case "sibling": return client.createDirectory("unknown", id);
      case "reserved": return client.createDirectory("world.acceptance-previous-" + id, id);
      case "occupied-stage":
        folders.add(stage);
        await expect(client.createDirectory(stage, id)).rejects.toThrow("deployment-name-conflict");
        return client.listDirectory(stage, id);
      case "nested":
        await client.createDirectory(stage, id);
        await client.createDirectory(stage + "/region", id);
        return client.writeFileChunk("world/level.dat", bytes, 0, id, true);
      case "unknown": return client.renameDirectory("unrelated", "world", id);
      case "cross": return client.renameDirectory("world", profile.paths.remoteMods, id);
      case "conflict": return client.renameDirectory("world", "world", id);
      case "unchanged": return client.renameDirectory("world", "world.acceptance-previous-" + id, id);
      case "entry": return client.startInstance(id);
    }
    await client.stopInstance(id);
    if (fault === "double-stop") return client.stopInstance(id);
    for (let boot = 2; boot <= 6; boot++) {
      if (boot === 6) installed = false;
      await client.startInstance(id);
      installed = boot === 3 || boot === 5;
      if (boot !== 4) await probe();
      if (boot < 6) await client.stopInstance(id);
    }
    return { success: true, deploymentIds: ["one", "two"], checks: ["cleanup", "injected-failure", "deploy",
      "initial-state", "baseline-health", "final-health"].map(name => ({ name, ok: true })) };
  });
  return { result, manager, local, run: deployCopy(options) };
}

it.each([
  ["unverified", "deployment-stage-unconfirmed"], ["missing", "deployment-folder-unconfirmed"],
  ["occupied", "deployment-folder-not-empty"], ["skipped", "deployment-acceptance-unconfirmed"],
  ["inactive", "unsafe-deployment-start"], ["wrong-id", "unexpected-deployment-manager"],
  ["changed", "game-endpoint-changed"], ["path", "unexpected-deployment-path"],
  ["sibling", "unexpected-deployment-sibling"], ["reserved", "deployment-name-conflict"],
  ["occupied-stage", "unexpected-deployment-path"], ["nested", "unexpected-deployment-path"],
  ["unknown", "unexpected-deployment-path"], ["cross", "unexpected-deployment-path"],
  ["conflict", "deployment-name-conflict"], ["unchanged", "deployment-transition-unconfirmed"],
  ["entry", "deployment-entry-unconfirmed"], ["double-stop", "deployment-stop-needs-review"],
  ["different", "deployment-copy-mismatch"], ["size", "deployment-marker-mismatch"],
  ["bytes", "deployment-marker-mismatch"], ["link", "deployment-marker-mismatch"],
  ["not-ready", "deployment-resume-unconfirmed"], ["ledger", "deployment-history-unconfirmed"],
  ["history", "deployment-history-unconfirmed"],
])("refuses unverified deployment state (%s)", async (fault, reason) => {
  const trial = exercise(fault);
  await expect(trial.run).rejects.toThrow(reason);
  expect(trial.result.deployment.historyVerified).toBeUndefined();
  const stops = trial.local.mock.calls.filter(([op]) => op === "Core/Stop").length;
  expect(stops).toBe(trial.manager.startInstance.mock.calls.length);
  expect(trial.manager.createDirectory).toHaveBeenCalledTimes(fault === "nested" ? 2 : 0);
  expect(trial.manager.renameDirectory).toHaveBeenCalledTimes(fault === "unchanged" ? 1 : 0);
  if (fault === "link") expect(trial.local.mock.calls.some(([op]) => op.endsWith("/ReadFileChunk"))).toBe(false);
});
