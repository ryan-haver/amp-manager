import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ConfigValidationIssue, ConfigValidationReport } from "@amp-manager/types";
import { createAmpMcpServer } from "../src/index.js";
import { fakeAmp, localProfile, mk, writeProfiles } from "./review-helpers.js";

const CANARY = "CANARY-rcon-9f3";

describe("review #15: configuration reports never carry secrets and report validity by severity", () => {
  let root: string, profilesFile: string;
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "amp-mcp-redact-"));
    vi.stubEnv("AMP_STATE_DIR", mk(root, "state")); vi.stubEnv("AMP_API_URL", "");
    profilesFile = path.join(root, "profiles.json");
  });
  afterEach(() => { vi.unstubAllEnvs(); fs.rmSync(root, { recursive: true, force: true }); });
  const server = () => createAmpMcpServer({ profilesFilePath: profilesFile });
  const write = (name: string, content: string) => { const file = path.join(root, name); fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, content); return file; };
  /** Makes one adapter report the given issues on top of its own. */
  const withIssues = (mcp: ReturnType<typeof server>, family: "minecraft" | "generic-amp", issues: ConfigValidationIssue[]) => {
    const adapter = mcp.dispatcher.adapterRegistry.getAdapter(family);
    const original = adapter.validateConfig.bind(adapter);
    adapter.validateConfig = async (file: string, content: string) => { const base = await original(file, content); return { ...base, valid: false, issues: [...base.issues, ...issues] }; };
  };

  // [file name, content, a non-secret fragment that must survive redaction]
  const formats: Array<[string, string, string]> = [
    ["server.properties", `server-port=25565\nenable-rcon=true\nrcon.password=${CANARY}\nmanagement-server-secret=${CANARY}\n`, "25565"],
    ["servertest.ini", `Password=${CANARY}\nRCONPassword=${CANARY}\nDefaultPort=16261\n`, "16261"],
    ["GameUserSettings.ini", `[ServerSettings]\nAdminPassword=${CANARY}\nServerPassword=${CANARY}\nMaxPlayers=32\n`, "32"],
    ["PalWorldSettings.ini", `[/Script/Pal.PalGameWorldSettings]\nOptionSettings=(Difficulty=None,AdminPassword="${CANARY}",ServerPassword="${CANARY}",PublicPort=8211)\n`, "8211"],
    ["server.toml", `[rcon]\npassword = "${CANARY}"\nport = 25575\n[auth]\napi_key = "${CANARY}"\n`, "25575"],
    ["whitelist.json", `{"port": 7777, "users": [{"name": "alice", "token": "${CANARY}"}], "auth": {"clientSecret": "${CANARY}", "privateKey": "${CANARY}"}}`, "alice"],
    ["serverconfig.xml", `<?xml version="1.0"?>\n<ServerSettings>\n  <property name="ServerPassword" value="${CANARY}"/>\n  <property name="TelnetPassword" value="${CANARY}"/>\n  <property name="ServerPort" value="26900"/>\n</ServerSettings>\n`, "26900"],
    ["config.yaml", `server:\n  port: 8080\n  credentials:\n    user: admin\n    licenseKey: ${CANARY}\n  database_url: postgres://svc:${CANARY}@db.invalid/app\n`, "8080"],
    ["broken.json", `{"rconPassword": "${CANARY}" oops}`, ""],
    ["broken.yaml", `password: [${CANARY}\n`, ""],
  ];

  it.each(formats)("inspect_config and diagnose_instance keep the canary of %s out of every field", async (name, content, survivor) => {
    const file = write(name, content);
    const inspected = await server().callTool<ConfigValidationReport>("inspect_config", { filePath: file });
    expect(inspected.ok, inspected.summary).toBe(true);
    expect(JSON.stringify(inspected)).not.toContain(CANARY);
    if (survivor) expect(JSON.stringify(inspected.data.parsedData), "non-secret values are still reported").toContain(survivor);
    const inline = await server().callTool("inspect_config", { filePath: path.join(root, "virtual", name), content });
    expect(JSON.stringify(inline)).not.toContain(CANARY);
    const diagnosed = await server().callTool<{ configValidation: ConfigValidationReport | null }>("diagnose_instance", { configPath: file });
    expect(diagnosed.ok, diagnosed.summary).toBe(true);
    expect(diagnosed.data.configValidation, "the configuration layer ran").not.toBeNull();
    expect(JSON.stringify(diagnosed)).not.toContain(CANARY);
    expect(fs.readFileSync(path.join(root, "state", "action-history.json"), "utf8")).not.toContain(CANARY);
  });

  it("withholds issue values and messages for secret-bearing keys and for whole-file syntax findings", async () => {
    const file = write("server.properties", `server-port=25565\nrcon.password=${CANARY}\n`);
    const injected: ConfigValidationIssue[] = [
      { key: "rcon.password", value: CANARY, severity: "High", message: `Weak RCON password "${CANARY}"` },
      { key: "Settings.AdminPassword", value: CANARY, severity: "Medium", message: `AdminPassword ${CANARY} is too short` },
      { key: "$syntax", value: `rcon.password=${CANARY}`, severity: "Critical", message: `Unexpected token near "${CANARY}" at line 2 column 15` },
      { key: "$content", value: CANARY, severity: "High", message: `Unparseable content: ${CANARY}` },
      { key: "motd", value: "hello", severity: "Low", message: `Connect with rcon://admin:${CANARY}@127.0.0.1 or Password=${CANARY}` },
      { key: "server-port", value: 25565, severity: "Info", message: "Default port in use" },
    ];
    for (const tool of ["inspect_config", "diagnose_instance"] as const) {
      const mcp = server(); withIssues(mcp, "minecraft", injected);
      const result = await mcp.callTool<Record<string, unknown>>(tool, tool === "inspect_config" ? { filePath: file, gameFamily: "minecraft" } : { configPath: file, gameFamily: "minecraft" });
      expect(result.ok, result.summary).toBe(true);
      expect(JSON.stringify(result), tool).not.toContain(CANARY);
      const report = (tool === "inspect_config" ? result.data : result.data.configValidation) as ConfigValidationReport;
      const issue = (key: string) => report.issues.find((candidate) => candidate.key === key)!;
      expect(issue("rcon.password").value).toBe("[REDACTED]");
      expect(issue("rcon.password").message).toContain("withheld");
      expect(issue("Settings.AdminPassword").value).toBe("[REDACTED]");
      // Syntax findings keep only where the problem is.
      expect(issue("$syntax").value).toBeNull();
      expect(issue("$syntax").message).toContain("line 2"); expect(issue("$syntax").message).toContain("column 15");
      expect(issue("$content").value).toBeNull();
      // Ordinary keys keep their value and message, minus credentials embedded in them.
      expect(issue("motd").value).toBe("hello");
      expect(issue("server-port").value).toBe(25565); expect(issue("server-port").message).toBe("Default port in use");
      if (tool === "diagnose_instance") {
        const recommendations = result.data.recommendations as string[];
        expect(recommendations.some((line) => line.startsWith("Config [rcon.password]"))).toBe(true);
        expect(recommendations.join("\n")).not.toContain(CANARY);
      }
    }
  });

  it("treats a configuration with only Low/Info issues as valid and counts only blocking issues as invalid settings", async () => {
    const file = write("server.properties", "server-port=25565\n");
    const advisory = server();
    const adapter = advisory.dispatcher.adapterRegistry.getAdapter("minecraft");
    const original = adapter.validateConfig.bind(adapter);
    const extra: ConfigValidationIssue[] = [{ key: "motd", value: "x", severity: "Info", message: "advisory only" }, { key: "view-distance", value: 32, severity: "Low", message: "high view distance" }];
    adapter.validateConfig = async (target: string, content: string) => { const base = await original(target, content); return { ...base, issues: [...base.issues, ...extra] }; };
    const valid = await advisory.callTool<ConfigValidationReport>("inspect_config", { filePath: file, gameFamily: "minecraft" });
    expect(valid.data.valid).toBe(true);
    expect(valid.data.issues.map((issue) => issue.severity).sort()).toEqual(["Info", "Low"]);
    expect(valid.summary).toContain("is valid"); expect(valid.summary).toContain("2 advisory note(s)");
    expect(valid.nextSuggestedActions?.map((action) => action.reason).join(" ")).not.toContain("invalid configuration setting");
    const diagnosed = await advisory.callTool<{ healthy: boolean; configValidation: ConfigValidationReport }>("diagnose_instance", { configPath: file, gameFamily: "minecraft" });
    expect(diagnosed.data.configValidation.valid).toBe(true); expect(diagnosed.data.healthy).toBe(true);

    extra.push({ key: "max-players", value: -1, severity: "Medium", message: "must be positive", suggestedValue: 20 });
    const invalid = await advisory.callTool<ConfigValidationReport>("inspect_config", { filePath: file, gameFamily: "minecraft" });
    expect(invalid.data.valid).toBe(false);
    expect(invalid.data.issues).toHaveLength(3);
    expect(invalid.summary).toContain("has 1 validation issue(s)");
    expect(invalid.nextSuggestedActions?.[0]?.reason).toContain("Patch 1 invalid configuration setting(s)");
  });

  it("does not report a missing file or an unknown profile as a clean result", async () => {
    const missing = await server().callTool("inspect_config", { filePath: path.join(root, "does-not-exist.properties"), gameFamily: "minecraft" });
    expect(missing.ok).toBe(false); expect(missing.summary).toContain("not found");
    expect((missing.data as { valid?: boolean }).valid).toBeUndefined();
    const fixture = localProfile(root, "prod"); writeProfiles(profilesFile, [fixture.profile]);
    const unknown = await server().callTool("diagnose_instance", { profileName: "prd" });
    expect(unknown.ok).toBe(false); expect(unknown.summary).toContain("Unknown profile 'prd'"); expect(unknown.summary).toContain("prod");
    expect((unknown.data as { healthy?: unknown }).healthy).toBeUndefined();
    expect((await server().callTool("diagnose_instance", { profileName: "prod" })).ok).toBe(true);
  });

  it("lets patch_config explain a key-level refusal without quoting the file", async () => {
    const ini = write("Game.ini", `[First]\nAdminPassword=${CANARY}\nPort=1\n[Second]\nPort=2\n`);
    const ambiguous = await server().callTool("patch_config", { filePath: ini, format: "ini", updates: { Port: 3 }, gameFamily: "generic-amp" });
    expect(ambiguous.ok).toBe(false);
    expect(ambiguous.summary).toMatch(/Ambiguous ini key "Port"/); expect(ambiguous.summary).toContain("First"); expect(ambiguous.summary).toContain("Second");
    expect(JSON.stringify(ambiguous)).not.toContain(CANARY);
    expect(fs.readFileSync(ini, "utf8")).toContain("Port=1");
    const absent = await server().callTool("patch_config", { filePath: ini, format: "ini", updates: { Missing: 3 }, gameFamily: "generic-amp" });
    expect(absent.ok).toBe(false); expect(absent.summary).toContain('key "Missing" was not found'); expect(JSON.stringify(absent)).not.toContain(CANARY);

    // A parser failure can quote the file, so it stays generic.
    const yaml = write("config.yaml", `password: [${CANARY}\n`);
    const syntax = await server().callTool("patch_config", { filePath: yaml, format: "yaml", updates: { motd: "x" } });
    expect(syntax.ok).toBe(false); expect(syntax.summary).toContain("Parser details are withheld"); expect(JSON.stringify(syntax)).not.toContain(CANARY);
  });
});

/**
 * U4: redaction decided by key name only. A secret under a neutral key (`auth`, `webhook`, a JWT in `note`)
 * was returned by inspect_config, and console and log text was returned with no scrubbing at all. Every
 * assertion below is made on the whole serialized response, suggestions included. The rules are heuristics
 * for recognisable shapes; these tests pin the shapes that are recognised, not a claim of completeness.
 */
describe("U4: neutral-key secrets and console/log text are scrubbed in every outward copy", () => {
  let root: string, profilesFile: string;
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "amp-mcp-redact-u4-"));
    vi.stubEnv("AMP_STATE_DIR", mk(root, "state")); vi.stubEnv("AMP_API_URL", "");
    profilesFile = path.join(root, "profiles.json");
  });
  afterEach(() => { vi.unstubAllEnvs(); fs.rmSync(root, { recursive: true, force: true }); });
  const server = (client?: Record<string, unknown>) => createAmpMcpServer({ profilesFilePath: profilesFile, ...(client ? { ampClient: fakeAmp([], { appState: "Ready" }, client) } : {}) });
  const write = (name: string, content: string) => { const file = path.join(root, name); fs.writeFileSync(file, content); return file; };
  const JWT = `eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJvcGVyYXRvciJ9.${CANARY}jwtSIGNATURE0123456789`;
  const BEARER = `Bearer ${CANARY}bearer0123456789abcdef`;
  const DISCORD = `https://discord.com/api/webhooks/123456789012345678/${CANARY}-discord-hook`;
  const SLACK = `https://hooks.slack.com/services/T000/B000/${CANARY}slackhook`;

  const neutralKeyConfigs: Array<[string, string]> = [
    ["config.yaml", [
      "server:", "  port: 8080", "  motd: Welcome",
      "auth:", "  mode: offline", "  realm: lobby", `  token: ${CANARY}-auth-token`,
      "proxy:", `  auth: ${CANARY}-scalar-auth`, `  authorization: ${CANARY}-authorization`, `  basicAuth: ${CANARY}-camel-auth`, "  upstream: https://proxy.invalid:8443/path",
      "notifications:", `  discord_webhook: https://example.invalid/hooks/${CANARY}-generic-hook`,
      "  webhook:", `    url: https://example.invalid/in/${CANARY}-nested-hook`, "    enabled: true", "    retries: 3",
      `  status_page: ${DISCORD}`, `  chat: ${SLACK}`, `  feed: https://cdn.invalid/feed.json?sig=${CANARY}-sig&limit=5`, `  mirror: https://cdn.invalid/pack.zip?access_token=${CANARY}-query&v=2`,
      "session:", `  cookie: ${CANARY}-cookie`, "  cookie_name: sid",
      "telemetry:", `  sentry_dsn: https://${CANARY}dsn@o0.ingest.invalid/1`, `  header: "${BEARER}"`, `  note: ${JWT}`, ""].join("\n")],
    ["settings.json", JSON.stringify({
      server: { port: 8080, motd: "Welcome" },
      auth: { mode: "offline", realm: "lobby", token: `${CANARY}-auth-token` },
      proxy: { auth: `${CANARY}-scalar-auth`, Authorization: `${CANARY}-authorization`, upstream: "https://proxy.invalid:8443/path" },
      notifications: { discordWebhookUrl: `https://example.invalid/hooks/${CANARY}-generic-hook`, webhook: { url: `https://example.invalid/in/${CANARY}-nested-hook`, enabled: true, retries: 3 }, status_page: DISCORD, feed: `https://cdn.invalid/feed.json?sig=${CANARY}-sig&limit=5` },
      session: { cookie: `${CANARY}-cookie`, cookie_name: "sid" },
      telemetry: { header: BEARER, note: JWT, properties: [{ name: "auth", value: `${CANARY}-named-auth` }, { name: "region", value: "eu" }] },
    })],
    ["server.properties", [
      "server-port=8080", "motd=Welcome", "auth.mode=offline", "auth.realm=lobby", `auth.token=${CANARY}-auth-token`, `proxy.auth=${CANARY}-scalar-auth`,
      `webhook.url=https://example.invalid/in/${CANARY}-nested-hook`, "webhook.enabled=true", "webhook.retries=3", `status-page=${DISCORD}`, `feed=https://cdn.invalid/feed.json?sig=${CANARY}-sig&limit=5`,
      `session.cookie=${CANARY}-cookie`, "session.cookie_name=sid", `telemetry.header=${BEARER}`, `telemetry.note=${JWT}`, ""].join("\n")],
  ];
  it.each(neutralKeyConfigs)("masks neutral-key secrets in %s and keeps their non-secret neighbours", async (name, content) => {
    const file = write(name, content);
    const inspected = await server().callTool<ConfigValidationReport>("inspect_config", { filePath: file });
    expect(inspected.ok, inspected.summary).toBe(true);
    const diagnosed = await server().callTool<{ configValidation: ConfigValidationReport }>("diagnose_instance", { configPath: file });
    expect(diagnosed.ok, diagnosed.summary).toBe(true);
    for (const [response, data] of [[inspected, inspected.data.parsedData], [diagnosed, diagnosed.data.configValidation.parsedData]] as const) {
      expect(JSON.stringify(response)).not.toContain(CANARY);
      const shown = JSON.stringify(data);
      // The auth section's ordinary children, the webhook section's settings and unrelated values all survive.
      for (const survivor of ["offline", "lobby", "8080", "Welcome", "sid", "\"[REDACTED]\""]) expect(shown, survivor).toContain(survivor);
      expect(shown).toMatch(/retries"?[^,}]*3/); expect(shown).toMatch(/enabled"?[^,}]*true/);
      if (name !== "server.properties") expect(shown).toContain("https://proxy.invalid:8443/path");
      // A masked URL keeps the part that is not a credential.
      expect(shown).toContain("https://discord.com/api/webhooks/[REDACTED]"); expect(shown).toContain("?sig=[REDACTED]&limit=5");
    }
    expect(fs.readFileSync(path.join(root, "state", "action-history.json"), "utf8")).not.toContain(CANARY);
  });

  it("withholds issue text and suggestions for a scalar auth key, and scrubs them for neutral keys", async () => {
    const file = write("server.properties", "server-port=25565\n");
    const mcp = server(), adapter = mcp.dispatcher.adapterRegistry.getAdapter("minecraft"), original = adapter.validateConfig.bind(adapter);
    const injected: ConfigValidationIssue[] = [
      { key: "proxy.auth", value: `${CANARY}-auth`, severity: "High", message: `auth "${CANARY}-auth" is weak`, suggestedValue: `${CANARY}-suggested` },
      { key: "auth.mode", value: "offline", severity: "Medium", message: "offline mode disables account checks", suggestedValue: "online" },
      { key: "motd", value: `see ${DISCORD}`, severity: "Low", message: `motd quotes ${BEARER}`, suggestedValue: `use ${JWT}` },
      { key: "rcon.password", value: `${CANARY}-rcon`, severity: "High", message: "weak", suggestedValue: `${CANARY}-generated` },
    ];
    adapter.validateConfig = async (target: string, content: string) => { const base = await original(target, content); return { ...base, valid: false, issues: [...base.issues, ...injected] }; };
    const result = await mcp.callTool<ConfigValidationReport>("inspect_config", { filePath: file, gameFamily: "minecraft" });
    expect(result.ok, result.summary).toBe(true); expect(JSON.stringify(result)).not.toContain(CANARY);
    const issue = (key: string) => result.data.issues.find(candidate => candidate.key === key)!;
    expect(issue("proxy.auth")).toMatchObject({ value: "[REDACTED]" }); expect(issue("proxy.auth").message).toContain("withheld"); expect(issue("proxy.auth").suggestedValue).toBeUndefined();
    expect(issue("auth.mode")).toMatchObject({ value: "offline", message: "offline mode disables account checks", suggestedValue: "online" });
    expect(issue("motd").value).toBe("see https://discord.com/api/webhooks/[REDACTED]"); expect(issue("motd").message).toBe("motd quotes Bearer [REDACTED]"); expect(issue("motd").suggestedValue).toBeUndefined();
    // The suggested patch never proposes writing a withheld value or the mask itself.
    const updates = result.nextSuggestedActions?.[0]?.suggestedArgs?.updates as Record<string, unknown>;
    expect(updates).toEqual({ "auth.mode": "online" }); expect(JSON.stringify(result.nextSuggestedActions)).not.toContain("[REDACTED]");
  });

  const secretLines = [
    `[12:00:01 INFO]: RCON login with password=${CANARY}-console-pass ok`,
    `Authorization: ${BEARER}`,
    `Proxy-Authorization: Basic ${CANARY}basicb64==`,
    `Cookie: session=${CANARY}-cookie; theme=dark`,
    `{"event":"login","rconPassword":"${CANARY}-json-pass","user":"alice"}`,
    `[12:00:02 WARN]: posting status to ${DISCORD}`,
    `[12:00:03 INFO]: fetching https://cdn.invalid/pack.zip?sig=${CANARY}-sig&v=2`,
    `[12:00:04 INFO]: session ${JWT} accepted`,
    `[12:00:05 ERROR]: connect rcon://admin:${CANARY}-url-pass@127.0.0.1:25575 failed`,
    `[12:00:06 INFO]: AdminPassword = "${CANARY} quoted pass"`,
  ];
  const plainLines = ["[12:00:07 INFO]: Server started on port 25565", "[12:00:08 INFO]: player alice joined the game"];

  it("scrubs amp_console_exec entries, the command echo, the send result and the suggested log content", async () => {
    const entries = [...secretLines, ...plainLines].map(contents => ({ timestamp: "2026-01-01T00:00:00Z", source: "Console", type: "Console", contents }));
    const sent: string[] = [];
    const mcp = server({ getConsoleUpdates: async () => ({ entries }), sendConsoleMessage: async (command: string) => { sent.push(command); return { echo: `ran with token=${CANARY}-send-result` }; } });
    const command = `rcon.password=${CANARY}-command-pass`;
    const result = await mcp.callTool<{ commandSent: string; entries: Array<{ contents: string }> }>("amp_console_exec", { instanceId: "inst-1", command });
    expect(result.ok, result.summary).toBe(true);
    // The instance receives the command as typed; only the copies that come back are scrubbed.
    expect(sent).toEqual([command]);
    expect(JSON.stringify(result)).not.toContain(CANARY);
    expect(result.data.commandSent).toBe("rcon.password=[REDACTED]"); expect(result.summary).toContain("rcon.password=[REDACTED]");
    expect(result.data.entries.map(entry => entry.contents).slice(-2)).toEqual(plainLines);
    expect(result.data.entries[0].contents).toBe("[12:00:01 INFO]: RCON login with password=[REDACTED] ok");
    expect(result.data.entries[1].contents).toBe("Authorization: [REDACTED]");
    expect(result.data.entries[3].contents).toBe("Cookie: [REDACTED]");
    expect(result.data.entries[4].contents).toBe("{\"event\":\"login\",\"rconPassword\":[REDACTED],\"user\":\"alice\"}");
    expect(result.data.entries[8].contents).toBe("[12:00:05 ERROR]: connect rcon://admin:[REDACTED]@127.0.0.1:25575 failed");
    const suggested = String(result.nextSuggestedActions?.find(action => action.tool === "analyze_logs")?.suggestedArgs?.logContent);
    expect(suggested).toContain("player alice joined the game"); expect(suggested).not.toContain(CANARY);
    // Simulated console (demo mode) echoes the command into its own log: that copy is scrubbed as well.
    const demo = createAmpMcpServer({ demoMode: true, profilesFilePath: profilesFile });
    expect(JSON.stringify(await demo.callTool("amp_console_exec", { instanceId: "demo-1", command }))).not.toContain(CANARY);
  });

  it("filters and alerts on the raw lines of stream_instance_logs, then scrubs matches, alerts and the suggestion", async () => {
    const logContent = [...secretLines, ...plainLines].join("\n");
    // The alert expression matches text that only the raw line has.
    const result = await server().callTool<{ inspectedLines: number; matchedCount: number; alertCount: number; alerts: unknown[] }>("stream_instance_logs", { logContent, alertPatterns: ["-console-pass ok", "player alice"] });
    expect(result.ok, result.summary).toBe(true);
    expect(result.data.inspectedLines).toBe(12); expect(result.data.alertCount).toBe(2);
    const serialized = JSON.stringify(result);
    expect(serialized).not.toContain(CANARY); expect(serialized).toContain("password=[REDACTED] ok"); expect(serialized).toContain("player alice joined the game");
    expect(String(result.nextSuggestedActions?.[0]?.suggestedArgs?.logContent)).toContain("Server started on port 25565");
    const fromInstance = await server({ getConsoleUpdates: async () => ({ entries: secretLines.map(contents => ({ timestamp: "", source: "", type: "", contents })) }) }).callTool("stream_instance_logs", { instanceId: "inst-1", alertPatterns: ["RCON login"] });
    expect(fromInstance.ok, fromInstance.summary).toBe(true); expect(JSON.stringify(fromInstance)).not.toContain(CANARY);
  });

  it("analyses the raw log in analyze_logs and diagnose_instance, then scrubs every excerpt that is returned", async () => {
    const crash = [
      "[12:00:00] [Server thread/INFO]: Starting minecraft server version 1.20.1",
      ...secretLines,
      `[12:00:09] [Server thread/ERROR]: Encountered an unexpected exception token=${CANARY}-exception`,
      "java.lang.OutOfMemoryError: Java heap space",
      `\tat net.minecraft.server.MinecraftServer.run(MinecraftServer.java:1) password=${CANARY}-trace`,
      `[12:00:10] [Server thread/ERROR]: Could not load mod examplemod: jdbc:mysql://svc:${CANARY}-db@db.invalid/app refused`,
    ].join("\n");
    const single = await server().callTool<{ report: { summary: { totalErrors: number }; rootCauses: unknown[] } }>("analyze_logs", { logContent: crash, gameFamily: "minecraft" });
    expect(single.ok, single.summary).toBe(true);
    expect(single.data.report.summary.totalErrors).toBeGreaterThan(0); expect(single.data.report.rootCauses.length).toBeGreaterThan(0);
    expect(JSON.stringify(single)).not.toContain(CANARY);
    const logFile = write("latest.log", crash);
    expect(JSON.stringify(await server().callTool("analyze_logs", { logPath: logFile, gameFamily: "minecraft" }))).not.toContain(CANARY);
    const dual = await server().callTool<{ mode: string }>("analyze_logs", { serverLogContent: crash, clientLogContent: crash, gameFamily: "minecraft" });
    expect(dual.ok, dual.summary).toBe(true); expect(dual.data.mode).toBe("dual"); expect(JSON.stringify(dual)).not.toContain(CANARY);
    const diagnosed = await server().callTool<{ healthy: boolean; logReport: { summary: { totalErrors: number } }; recommendations: string[] }>("diagnose_instance", { logContent: crash, gameFamily: "minecraft" });
    expect(diagnosed.ok, diagnosed.summary).toBe(true);
    // Scrubbing did not change what the analysis found.
    expect(diagnosed.data.logReport.summary.totalErrors).toBe(single.data.report.summary.totalErrors); expect(diagnosed.data.healthy).toBe(false);
    expect(JSON.stringify(diagnosed)).not.toContain(CANARY);
    expect(fs.readFileSync(path.join(root, "state", "action-history.json"), "utf8")).not.toContain(CANARY);
  });

  /** One console line through the scrubber: the handler does no other work on it. */
  async function scrubbedLine(line: string): Promise<{ shown: string; ms: number }> {
    const mcp = server({ getConsoleUpdates: async () => ({ entries: [{ timestamp: "", source: "", type: "", contents: line }] }) });
    const started = Date.now();
    const result = await mcp.callTool<{ entries: Array<{ contents: string }> }>("amp_console_exec", { instanceId: "inst-1" });
    expect(result.ok, result.summary).toBe(true);
    return { shown: result.data.entries[0].contents, ms: Date.now() - started };
  }
  const LONG = 700_000, TAIL = "TAILCANARY";
  const overlong: Array<[string, string, string]> = [
    ["a pair value", `password=${"x".repeat(LONG)}${TAIL} next`, "password=[REDACTED] next"],
    ["a quoted pair value", `token="${"x y".repeat(LONG / 3)}${TAIL}" next`, "token=[REDACTED] next"],
    ["an unclosed quoted value", `key="${"x".repeat(LONG)}${TAIL}`, "key=[REDACTED]"],
    ["a URL password", `rcon://admin:${"p".repeat(LONG)}${TAIL}@host:1 next`, "rcon://admin:[REDACTED]@host:1 next"],
    ["a bearer token", `Bearer ${"A1".repeat(LONG / 2)}${TAIL} next`, "Bearer [REDACTED] next"],
    ["an authorization header", `Authorization: Basic ${"QUJD".repeat(LONG / 4)}${TAIL}`, "Authorization: [REDACTED]"],
    ["a JSON web token", `jwt eyJ${"a".repeat(LONG / 2)}.${"b".repeat(LONG / 2)}.${"c".repeat(64)}${TAIL} next`, "jwt [REDACTED] next"],
    ["a webhook URL", `https://hooks.slack.com/services/${"T".repeat(LONG)}${TAIL} next`, "https://hooks.slack.com/services/[REDACTED] next"],
    ["a signed query value", `https://cdn.invalid/a?sig=${"s".repeat(LONG)}${TAIL}&v=2`, "https://cdn.invalid/a?sig=[REDACTED]&v=2"],
  ];
  it.each(overlong)("masks the whole of %s however long it is", async (_label, line, expected) => {
    const { shown, ms } = await scrubbedLine(line);
    expect(shown.length).toBeLessThan(200); expect(shown).toBe(expected); expect(shown).not.toContain(TAIL);
    expect(ms).toBeLessThan(10_000);
  }, 30_000);

  const MIB = 1024 * 1024;
  const adversarial: Array<[string, string]> = [
    ["one unbroken name", "a".repeat(MIB)],
    ["credential words with no separator", "keypasstokensecret".repeat(MIB / 18)],
    ["credential names that never get a value", "password : ".repeat(MIB / 11)],
    ["separators only", "=:".repeat(MIB / 2)],
    ["URL prefixes with no user info", "://a:".repeat(MIB / 5)],
    ["token prefixes inside one run", "eyJaaaaa-".repeat(MIB / 9)],
    ["bearer words with no token", "Bearer ".repeat(MIB / 7)],
    ["header names with no value", "Authorization:\n".repeat(MIB / 15)],
    ["quotes that never close the same way", "key='\"".repeat(MIB / 6)],
    ["webhook hosts that never finish", "https://a.".repeat(MIB / 10)],
    ["long whitespace after a name", `token${" ".repeat(MIB)}`],
  ];
  it.each(adversarial)("scrubs 1 MiB of %s within a generous time bound", async (_label, line) => {
    expect(line.length).toBeGreaterThan(MIB - 32);
    const { ms } = await scrubbedLine(line);
    // A regression guard against quadratic matching, not a proof of linearity.
    expect(ms).toBeLessThan(10_000);
  }, 30_000);
});
