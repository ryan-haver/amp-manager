import path from "node:path";
import type { ActionHistoryEntry, ServerProfile } from "@amp-manager/types";
import { readActionEntries } from "./action-ledger.js";
import { assertEntrySnapshots, assertSameEntryProfile, verifyEntryArchives, type EntrySnapshot } from "./acceptance-snapshots.js";
import { syncEngineMod } from "./workspace-loader.js";

export interface PendingAcceptance {
  actionId: string;
  timestamp: string;
  localEvidence: "incomplete" | "profile_mismatch" | "invalid" | "verified";
}

/** Match the same controller and instance as the check before a new drill. */
export function pendingForProfile(entry: ActionHistoryEntry, profile: ServerProfile): boolean {
  return entry.type === "test" && entry.status === "pending" && entry.details?.kind === "acceptance"
    && entry.instanceId === profile.amp!.instanceId
    && syncEngineMod.controllerEndpoint((entry.details.profile as ServerProfile)?.amp?.apiUrl)
       === syncEngineMod.controllerEndpoint(profile.amp!.apiUrl);
}

async function localEvidence(entry: ActionHistoryEntry, profile: ServerProfile): Promise<PendingAcceptance["localEvidence"]> {
  const details = entry.details!;
  if (details.captureComplete !== true) return "incomplete";
  if (entry.dryRun || details.touched !== true || typeof details.initial !== "string"
      || !["Ready", "Stopped", "Failed"].includes(details.initial)) return "invalid";
  const recorded = details.profile as ServerProfile;
  if (recorded.purpose !== "staging") return "invalid";
  try { assertSameEntryProfile(recorded, profile); }
  catch { return "profile_mismatch"; }
  try {
    const snapshots = details.recovery as EntrySnapshot[];
    assertEntrySnapshots(profile, entry.actionId, snapshots, details.captureVersion);
    await verifyEntryArchives(snapshots, new syncEngineMod.SaveBackupManager());
    return "verified";
  } catch { return "invalid"; }
}

/** Read only local evidence. No controller, credential lookup, lease changes or ledger maintenance. */
export async function inspectPendingAcceptance(profile: ServerProfile) {
  if (profile.purpose !== "staging" || !profile.amp?.instanceId || !profile.paths.localBackupDir
      || (profile.transport !== "local" && profile.transport !== "amp")) {
    throw new Error("Select a staging profile with a transport, AMP instance and backup directory");
  }
  syncEngineMod.controllerEndpoint(profile.amp.apiUrl);
  const file = syncEngineMod.assertSafeTarget(path.join(profile.paths.localBackupDir, "acceptance-history.json"));
  let entries: ActionHistoryEntry[];
  try {
    entries = readActionEntries(file).filter(entry => pendingForProfile(entry, profile));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { historyFound: false, pending: [] };
    // Do not include JSON parser excerpts or private paths in the status output.
    throw new Error("Cannot read the acceptance journal. Preserve the original for review.");
  }
  const pending: PendingAcceptance[] = [];
  for (const entry of entries) {
    if (!/^acceptance-[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(entry.actionId)) throw new Error("Invalid acceptance journal action ID");
    pending.push({ actionId: entry.actionId, timestamp: new Date(entry.timestamp).toISOString(), localEvidence: await localEvidence(entry, profile) });
  }
  return { historyFound: true, pending };
}
