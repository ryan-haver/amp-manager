import fs from "node:fs";
import path from "node:path";
import type { AmpClient } from "@amp-manager/amp-client";
import type { ServerProfile } from "@amp-manager/types";

/** URL every fixture profile and the fake client share, so instance locks taken by either side are the same lock. */
export const FIXTURE_API_URL = "http://fixture.invalid";

export const mk = (...parts: string[]): string => { const dir = path.join(...parts); fs.mkdirSync(dir, { recursive: true }); return dir; };

/** In-memory AMP client: records every call, never touches the network. */
export function fakeAmp(calls: string[], state: { appState: string } = { appState: "Ready" }, extra: Record<string, unknown> = {}): AmpClient {
  return {
    getApiUrl: () => FIXTURE_API_URL,
    listInstances: async () => { calls.push("listInstances"); return []; },
    getStatus: async (id: string) => { calls.push(`getStatus(${id})`); return { appState: state.appState, running: state.appState === "Ready" }; },
    stopInstance: async (id: string) => { calls.push(`stopInstance(${id})`); state.appState = "Stopped"; return {}; },
    startInstance: async (id: string) => { calls.push(`startInstance(${id})`); state.appState = "Ready"; return {}; },
    getConsoleUpdates: async (id: string) => { calls.push(`getConsoleUpdates(${id})`); return { entries: [] }; },
    getSchedules: async (id: string) => { calls.push(`getSchedules(${id})`); return []; },
    sendConsoleMessage: async (_command: string, id: string) => { calls.push(`sendConsoleMessage(${id})`); return {}; },
    setTriggerEnabled: async (_trigger: string, _enabled: boolean, id: string) => { calls.push(`setTriggerEnabled(${id})`); return {}; },
    ...extra,
  } as unknown as AmpClient;
}

export interface FixtureProfile { profile: ServerProfile; staging: string; mods: string; save: string; backups: string; config: string }

/** A local-transport profile with real directories under `root/<name>`, bound to `instanceId` when one is given. */
export function localProfile(root: string, name: string, instanceId?: string): FixtureProfile {
  const staging = mk(root, name, "staging"), mods = mk(root, name, "srv", "mods"), save = mk(root, name, "srv", "world"), backups = mk(root, name, "backups");
  const config = path.join(root, name, "srv", "server.properties");
  fs.writeFileSync(config, "motd=Original\n");
  fs.writeFileSync(path.join(save, "level.dat"), "world");
  const profile: ServerProfile = {
    profileName: name, displayName: name, gameFamily: "generic-amp", enabled: true, transport: "local",
    ...(instanceId ? { amp: { apiUrl: FIXTURE_API_URL, instanceId } } : {}),
    paths: { localStagingMods: staging, remoteMods: mods, remoteSavePath: save, localBackupDir: backups, configFiles: [config] },
  };
  return { profile, staging, mods, save, backups, config };
}

export function writeProfiles(file: string, profiles: ServerProfile[], activeProfile = profiles[0]?.profileName): void {
  fs.writeFileSync(file, JSON.stringify({ version: "4.0.0", activeProfile, profiles: Object.fromEntries(profiles.map((profile) => [profile.profileName, profile])) }));
}

export interface LedgerRow { actionId: string; type: string; status: string; description: string; instanceId?: string; dryRun?: boolean; rollbackData?: Record<string, unknown>; details?: Record<string, unknown> }

export function ledgerRows(stateDir: string): LedgerRow[] {
  const file = path.join(stateDir, "action-history.json");
  return fs.existsSync(file) ? (JSON.parse(fs.readFileSync(file, "utf8")) as LedgerRow[]) : [];
}

/** Every suggestion must be callable as given: all of the suggested tool's required arguments are present. */
export function incompleteSuggestions(
  response: { nextSuggestedActions?: Array<{ tool: string; suggestedArgs?: Record<string, unknown> }> },
  tools: Array<{ name: string; inputSchema: { required?: string[] } }>
): string[] {
  const problems: string[] = [];
  for (const suggestion of response.nextSuggestedActions ?? []) {
    const tool = tools.find((candidate) => candidate.name === suggestion.tool);
    if (!tool) { problems.push(`${suggestion.tool}: unknown tool`); continue; }
    for (const name of tool.inputSchema.required ?? []) {
      const value = suggestion.suggestedArgs?.[name];
      if (value === undefined || value === null || value === "") problems.push(`${suggestion.tool}: missing ${name}`);
    }
  }
  return problems;
}
