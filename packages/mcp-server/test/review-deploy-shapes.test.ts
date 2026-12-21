import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildWorkflowPromptMessages, createAmpMcpServer } from "../src/index.js";
import { genericAmpAdapterMod } from "../src/workspace-loader.js";
import { fakeAmp, incompleteSuggestions, ledgerRows, localProfile, mk, writeProfiles, type FixtureProfile } from "./review-helpers.js";

const { createZipArchiveBuffer } = genericAmpAdapterMod;

describe("review #7: deploy_pipeline accepts exactly three call shapes", () => {
  let root: string, profilesFile: string, calls: string[], prod: FixtureProfile, plain: FixtureProfile;
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "amp-mcp-deploy-"));
    vi.stubEnv("AMP_STATE_DIR", mk(root, "state")); vi.stubEnv("AMP_API_URL", "");
    profilesFile = path.join(root, "profiles.json"); calls = [];
    // "prod" is the ACTIVE profile and is bound to a live AMP instance; "plain" is a local folder pair.
    prod = localProfile(root, "prod", "inst-prod"); plain = localProfile(root, "plain");
    writeProfiles(profilesFile, [prod.profile, plain.profile], "prod");
  });
  afterEach(() => { vi.unstubAllEnvs(); fs.rmSync(root, { recursive: true, force: true }); });
  const server = () => createAmpMcpServer({ ampClient: fakeAmp(calls), profilesFilePath: profilesFile });
  const modFile = (dir: string, name = "pack.zip") => fs.writeFileSync(path.join(dir, name), createZipArchiveBuffer({ "readme.txt": name }));
  const noLifecycleCalls = () => expect(calls.filter((call) => /^(stop|start)Instance/.test(call))).toEqual([]);

  it("never falls back to the active profile when profileName is omitted", async () => {
    const mcp = server();
    const staging = mk(root, "adhoc", "staging"); modFile(staging);
    for (const args of [
      { stagingModsDir: staging },
      { savePath: prod.save, gameFamily: "generic-amp" }, // what backup_save used to suggest
      { stagingModsDir: staging, remoteModsDir: mk(root, "adhoc", "target") }, // no transport
      { transport: "local", stagingModsDir: staging },
      {},
    ]) {
      const result = await mcp.callTool("deploy_pipeline", args);
      expect(result.ok, JSON.stringify(args)).toBe(false);
      expect(result.summary).toContain("The active profile is never used implicitly");
    }
    noLifecycleCalls();
    expect(calls).toEqual([]);
    expect(fs.readdirSync(prod.mods)).toEqual([]);
    expect(ledgerRows(path.join(root, "state")).filter((row) => row.type === "deploy")).toEqual([]);
  });

  it("runs an ad-hoc deployment as an unmanaged profile that inherits nothing", async () => {
    const staging = mk(root, "adhoc", "staging"), target = mk(root, "adhoc", "target"); modFile(staging);
    const result = await server().callTool<{ success: boolean }>("deploy_pipeline", { transport: "local", stagingModsDir: staging, remoteModsDir: target, gameFamily: "generic-amp", skipHealthProbe: true });
    expect(result.ok, result.summary).toBe(true);
    expect(result.summary).toContain("'ad-hoc'");
    expect(result.warnings?.join(" ")).toContain("unmanaged");
    expect(fs.existsSync(path.join(target, "pack.zip"))).toBe(true);
    noLifecycleCalls();
    const journal = ledgerRows(path.join(root, "state")).find((row) => row.actionId === result.actionId);
    const journaled = journal?.details?.profile as { profileName: string; amp?: unknown; healthProbe?: unknown } | undefined;
    expect(journaled?.profileName).toBe("ad-hoc"); expect(journaled?.amp).toBeUndefined(); expect(journaled?.healthProbe).toBeUndefined();
  });

  it("refuses ad-hoc and inline targets that overlap a configured local profile", async () => {
    const mcp = server();
    const staging = mk(root, "adhoc", "staging"); modFile(staging);
    for (const remoteModsDir of [prod.mods, path.join(prod.mods, "nested"), path.dirname(prod.mods)]) {
      const result = await mcp.callTool("deploy_pipeline", { transport: "local", stagingModsDir: staging, remoteModsDir, gameFamily: "generic-amp" });
      expect(result.ok, remoteModsDir).toBe(false);
      expect(result.summary).toContain("configured profile 'prod'");
    }
    const save = await mcp.callTool("deploy_pipeline", { transport: "local", stagingModsDir: staging, remoteModsDir: mk(root, "adhoc", "target"), savePath: prod.save, gameFamily: "generic-amp" });
    expect(save.ok).toBe(false); expect(save.summary).toContain("savePath overlaps");
    const inline = await mcp.callTool("deploy_pipeline", { profile: { profileName: "inline", displayName: "Inline", gameFamily: "generic-amp", enabled: true, transport: "local", paths: { localStagingMods: staging, remoteMods: plain.mods } } });
    expect(inline.ok).toBe(false); expect(inline.summary).toContain("configured profile 'plain'");
    const borrowed = await mcp.callTool("deploy_pipeline", { profile: { profileName: "inline", displayName: "Inline", gameFamily: "generic-amp", enabled: true, transport: "local", amp: { apiUrl: "http://fixture.invalid/", instanceId: "inst-prod" }, paths: { localStagingMods: staging, remoteMods: mk(root, "adhoc", "other") } } });
    expect(borrowed.ok).toBe(false); expect(borrowed.summary).toContain("belongs to configured profile 'prod'");
    noLifecycleCalls();
    expect(fs.readdirSync(prod.mods)).toEqual([]); expect(fs.readdirSync(plain.mods)).toEqual([]);
  });

  it("requires profileName to exist and refuses arguments that contradict the stored profile", async () => {
    const mcp = server();
    const unknown = await mcp.callTool("deploy_pipeline", { profileName: "prd", dryRun: true });
    expect(unknown.ok).toBe(false);
    expect(unknown.summary).toContain("Unknown profile 'prd'"); expect(unknown.summary).toContain("prod, plain");
    const transport = await mcp.callTool("deploy_pipeline", { profileName: "prod", transport: "amp", dryRun: true });
    expect(transport.ok).toBe(false); expect(transport.summary).toContain("contradicts profile 'prod'");
    for (const override of [{ remoteModsDir: mk(root, "elsewhere") }, { savePath: mk(root, "other-world") }]) {
      const result = await mcp.callTool("deploy_pipeline", { profileName: "prod", ...override, dryRun: true });
      expect(result.ok, JSON.stringify(override)).toBe(false);
      expect(result.summary).toContain("cannot be overridden");
    }
    const both = await mcp.callTool("deploy_pipeline", { profileName: "plain", profile: plain.profile, dryRun: true });
    expect(both.ok).toBe(false); expect(both.summary).toContain("not both");
    noLifecycleCalls();
  });

  it("deploys a configured profile by name and an inline profile that touches nothing configured", async () => {
    modFile(plain.staging);
    const named = await server().callTool("deploy_pipeline", { profileName: "plain", skipHealthProbe: true });
    expect(named.ok, named.summary).toBe(true);
    expect(fs.existsSync(path.join(plain.mods, "pack.zip"))).toBe(true);
    expect(named.warnings ?? []).toEqual([]);
    const staging = mk(root, "inline", "staging"), target = mk(root, "inline", "target"); modFile(staging, "inline.zip");
    const inline = await server().callTool("deploy_pipeline", { profile: { profileName: "inline", displayName: "Inline", gameFamily: "generic-amp", enabled: true, transport: "local", paths: { localStagingMods: staging, remoteMods: target } }, skipHealthProbe: true });
    expect(inline.ok, inline.summary).toBe(true);
    expect(fs.existsSync(path.join(target, "inline.zip"))).toBe(true);
  });

  it("rejects variable tokens in caller-supplied paths instead of expanding them", async () => {
    vi.stubEnv("REVIEW_CANARY_DIR", path.join(root, "expanded-canary-value"));
    const mcp = server();
    const staging = mk(root, "adhoc", "staging"), target = mk(root, "adhoc", "target");
    const cases: Array<Record<string, unknown>> = [
      { transport: "local", stagingModsDir: "%REVIEW_CANARY_DIR%/staging", remoteModsDir: target },
      { transport: "local", stagingModsDir: staging, remoteModsDir: "$env:REVIEW_CANARY_DIR/mods" },
      { transport: "local", stagingModsDir: staging, remoteModsDir: target, savePath: "${REVIEW_CANARY_DIR}/world" },
      { transport: "local", stagingModsDir: staging, remoteModsDir: target, backupDir: "$SCRIPTROOT/backups" },
      { profileName: "plain", stagingModsDir: "%REVIEW_CANARY_DIR%/staging", dryRun: true },
      { profile: { profileName: "inline", displayName: "Inline", gameFamily: "generic-amp", enabled: true, transport: "local", paths: { localStagingMods: staging, remoteMods: "%REVIEW_CANARY_DIR%/mods" } } },
      { profile: { profileName: "inline", displayName: "Inline", gameFamily: "generic-amp", enabled: true, transport: "local", paths: { localStagingMods: staging, remoteMods: target, configFiles: ["$env:REVIEW_CANARY_DIR/server.properties"] } } },
    ];
    for (const args of cases) {
      const result = await mcp.callTool("deploy_pipeline", args);
      expect(result.ok, JSON.stringify(args)).toBe(false);
      expect(result.summary).toContain("variable reference");
      expect(JSON.stringify(result)).not.toContain("expanded-canary-value");
    }
    expect(fs.existsSync(path.join(root, "expanded-canary-value"))).toBe(false);
  });

  it("only ever suggests a dry run of a known profile", async () => {
    const mcp = server(), tools = mcp.listTools();
    const deploySuggestion = (response: { nextSuggestedActions?: Array<{ tool: string; suggestedArgs?: Record<string, unknown> }> }) => response.nextSuggestedActions?.find((action) => action.tool === "deploy_pipeline");

    // backup_save: the profile's own save yields a dry run of that profile; any other save yields no deployment at all.
    const owned = await mcp.callTool("backup_save", { sourcePath: plain.save, backupDir: plain.backups });
    expect(owned.ok, owned.summary).toBe(true);
    expect(deploySuggestion(owned)?.suggestedArgs).toEqual({ profileName: "plain", dryRun: true });
    const loose = mk(root, "loose-world"); fs.writeFileSync(path.join(loose, "level.dat"), "w");
    const unowned = await mcp.callTool("backup_save", { sourcePath: loose, backupDir: mk(root, "loose-backups") });
    expect(unowned.ok, unowned.summary).toBe(true);
    expect(deploySuggestion(unowned)).toBeUndefined();

    modFile(plain.staging);
    const looseMods = mk(root, "loose-mods"); modFile(looseMods);
    for (const tool of ["detect_conflicts", "cross_version_check"]) {
      const known = await mcp.callTool(tool, { modsDir: plain.staging, gameFamily: "generic-amp" });
      expect(known.ok, known.summary).toBe(true);
      expect(deploySuggestion(known)?.suggestedArgs, tool).toEqual({ profileName: "plain", dryRun: true });
      const unknown = await mcp.callTool(tool, { modsDir: looseMods, gameFamily: "generic-amp" });
      expect(deploySuggestion(unknown), tool).toBeUndefined();
      for (const response of [known, unknown]) expect(incompleteSuggestions(response, tools), tool).toEqual([]);
    }
    for (const response of [owned, unowned]) expect(incompleteSuggestions(response, tools)).toEqual([]);
  });

  it("states the three shapes in the tool description and keeps the prompts to dry runs of named profiles", () => {
    const description = server().listTools().find((tool) => tool.name === "deploy_pipeline")!.description;
    expect(description).toMatch(/profileName/); expect(description).toMatch(/inline profile/); expect(description).toMatch(/ad-hoc/);
    expect(description).toContain("never used implicitly");

    for (const name of ["safe-mod-upgrade", "clone-staging-to-prod"]) {
      const bare = buildWorkflowPromptMessages(name, {}).messages.map((message) => message.content.text).join("\n");
      expect(bare, name).not.toMatch(/profileName="(default|production)"|'default'|profile 'production'|<[a-z-]+>/);
      expect(bare, name).toContain("dryRun=true");
      expect(bare, name).toContain("never rely on an implicit default");
      const named = buildWorkflowPromptMessages(name, { profileName: "plain" }).messages.map((message) => message.content.text).join("\n");
      expect(named, name).toContain('`deploy_pipeline` with profileName="plain" and dryRun=true');
      // dryRun=false is mentioned only as the step after an approved preview, never as the first call.
      expect(named.indexOf("dryRun=true"), name).toBeLessThan(named.indexOf("dryRun=false"));
    }
  });
});
