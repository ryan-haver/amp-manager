import fs from "node:fs";
import { parse } from "yaml";
import { expect, it } from "vitest";

it("makes all publication depend on exact-revision verification and publishes the tested images", () => {
  const source = fs.readFileSync(".github/workflows/docker-publish.yml", "utf8");
  const workflow = parse(source);
  expect(workflow.jobs.verify.uses).toBe("./.github/workflows/ci-tests.yml");
  expect(workflow.jobs["build-and-test"].needs).toBe("verify");
  const verification = parse(fs.readFileSync(".github/workflows/ci-tests.yml", "utf8"));
  expect(verification.on).toHaveProperty("workflow_call");
  expect(workflow.on.push.tags).toContain("v*.*.*");
  expect(workflow.on.push.branches).toContain("main");
  expect(verification.jobs.test.steps.some((step: { run?: string }) => step.run === "npm run verify")).toBe(true);
  const publish = workflow.jobs["build-and-test"].steps.find((step: { run?: string }) => step.run?.includes("docker push"));
  expect(publish.run).toContain("docker tag amp-manager:test");
  expect(publish.run).toContain("docker tag amp-manager:arm64-test");
  expect(publish.run).toContain("RepoDigests");
  expect(publish.run).not.toContain("docker build --");
  expect(workflow.jobs["build-and-test"].steps.filter((step: { with?: { push?: boolean } }) => step.with?.push)).toEqual([]);
});

it("runs the verification matrix once per event and every gate once per job", () => {
  const publication = parse(fs.readFileSync(".github/workflows/docker-publish.yml", "utf8"));
  const verification = parse(fs.readFileSync(".github/workflows/ci-tests.yml", "utf8"));
  // Pull requests reach ci-tests directly; pushes reach it only through docker-publish's verify job.
  expect(Object.keys(verification.on).sort()).toEqual(["pull_request", "workflow_call", "workflow_dispatch"]);
  expect(verification.on.pull_request.branches).toContain("main");
  expect(Object.keys(publication.on).sort()).toEqual(["push", "workflow_dispatch"]);
  const offline = ["npm test", "npm run test:amp-contracts", "npm run test:source-coverage", "npm run test:lab-coverage", "npm run test:bot-coverage", "npm run test:docs", "npm run test:stdio", "npm run test:backup-memory", "npm run test:amp-transfer-memory", "npm run test:bot-syntax"];
  const online = ["npm audit", "npm audit --prefix mineflayer-bot"];
  const scripts = JSON.parse(fs.readFileSync("package.json", "utf8")).scripts;
  expect(scripts.pretest).toBe("npm run typecheck");
  expect(scripts.typecheck.split(" && ")).toEqual(["npm run build", "npm run typecheck:tests"]);
  expect(scripts["verify:offline"].split(" && ")).toEqual(offline);
  expect(scripts.verify.split(" && ")).toEqual(["npm run verify:offline", ...online]);
  const memoryFlags = "node --max-old-space-size=52 --max-semi-space-size=4";
  expect(scripts["test:backup-memory"]).toBe(memoryFlags + " scripts/backup-memory-smoke.mjs");
  expect(scripts["test:amp-transfer-memory"]).toBe(memoryFlags + " scripts/amp-transfer-memory-smoke.mjs");
  expect(scripts["test:bot-syntax"]).toBe("node scripts/check-bot-syntax.mjs");
  expect(scripts["test:amp-contracts"]).toBe("node scripts/generate-amp-contracts.mjs --check && node scripts/amp-coverage.mjs --check-docs");
  expect(scripts["test:amp-coverage"]).toBe("node scripts/amp-source-coverage.mjs");
  expect(scripts["test:adapter-coverage"]).toBe("node scripts/amp-source-coverage.mjs --adapters");
  expect(scripts["test:source-coverage"]).toBe("node scripts/amp-source-coverage.mjs --all");
  expect(scripts["test:lab-coverage"]).toBe("node scripts/amp-source-coverage.mjs --lab");
  expect(scripts["test:bot-coverage"]).toBe("node scripts/amp-source-coverage.mjs --bots");
  const runs = (job: string): string[] => verification.jobs[job].steps.map((step: { run?: string }) => step.run).filter(Boolean);
  for (const gate of [...offline, ...online, "npm run verify:offline"]) expect([...runs("test"), ...runs("container")]).not.toContain(gate);
  expect(runs("test").filter(run => run === "npm run verify")).toHaveLength(1);
  const launcher = verification.jobs.test.steps.filter((step: { run?: string }) => step.run?.includes("-m coverage run"));
  expect(launcher).toHaveLength(1);
  expect(launcher[0].if).toBe("matrix.node == '24'");
  expect(launcher[0].shell).toBe("bash");
  expect(launcher[0].env.COVERAGE_FILE).toContain("runner.temp");
  expect(launcher[0].run).toContain("-m coverage run --branch --include=scripts/amp-lab.py scripts/test_amp_lab.py");
  expect(launcher[0].run).toContain("-m coverage run --branch --include=scripts/amp-docker-runtime.py scripts/test_amp_docker_runtime.py");
  expect(launcher[0].run).toContain("-m coverage report --show-missing --fail-under=100");
  const windows = verification.jobs.test.steps.filter((step: { run?: string }) => step.run?.includes("check-launcher-coverage.ps1"));
  expect(windows).toHaveLength(1);
  expect(windows[0].if).toBe("matrix.os == 'windows-latest' && matrix.node == '24'");
  expect(windows[0].shell).toBe("pwsh");
  for (const suite of ["protocol", "staging"]) {
    const command = `docker run --rm --network none amp-manager:bots-test npm run test:${suite} --prefix mineflayer-bot`;
    expect(runs("container").filter(run => run === command)).toHaveLength(1);
  }
});
