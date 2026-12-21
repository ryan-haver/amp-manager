import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { RemoteDirectories } from "./remote-directories.js";
import type { ServerProfile } from "@amp-manager/types";
import type { AmpClient } from "@amp-manager/amp-client";
import { ActionLedger } from "./action-ledger.js";
import { syncEngineMod } from "./workspace-loader.js";
import { acquireInstanceLock, assertProfileConnection, remoteDirectory } from "./remote-deployment.js";

export async function pruneRemoteRecovery(ledger: ActionLedger, client: AmpClient, profile: ServerProfile, options: { execute?: boolean; olderThanDays?: number } = {}) {
  return syncEngineMod.withOperationContext(async () => {
    const age = options.olderThanDays ?? 7;
    if (!Number.isFinite(age) || age < 0) throw new Error("Days must be nonnegative");
    if (profile.transport !== "amp" || !profile.amp) throw new Error("Explicit AMP profile required");
    assertProfileConnection(profile, client);
    const instance = profile.amp.instanceId, release = acquireInstanceLock(profile);
    const directories = new RemoteDirectories(client, instance);
    const artifacts: Array<{ actionId: string; directory: string; pinned: boolean; trashed: boolean }> = [];
    const seen = new Set<string>();
    const requireStopped = async () => {
      if ((await client.getStatus(instance)).appState !== "Stopped") throw new Error("Remote cleanup requires a stopped instance");
    };
    try {
      if (options.execute) await requireStopped();
      const roots = [profile.paths.remoteMods, profile.paths.remoteSavePath].filter((value): value is string => Boolean(value)).map(remoteDirectory);
      const actions = new Map(ledger.getHistory({ instanceId: instance }).map(action => [action.actionId, action]));
      // Validate the whole plan first, so a malformed late record cannot cause a partial cleanup.
      for (const action of actions.values()) {
        if (Date.now() - Date.parse(action.timestamp) < age * 86400000 || !Array.isArray(action.details?.recovery)) continue;
        const recorded = (action.details.profile as ServerProfile | undefined)?.amp;
        if (recorded?.apiUrl !== profile.amp.apiUrl || recorded.instanceId !== instance) continue;
        for (const raw of action.details.recovery) {
          const item = raw as Record<string, unknown>;
          if (typeof item?.target !== "string" || !roots.includes(item.target)) continue;
          const candidates = ["previous", "staged"].map(field => ({ field, value: item[field] }));
          if (Array.isArray(item.failed)) candidates.push(...item.failed.map(value => ({ field: "failed", value })));
          if (Array.isArray(item.abandoned)) candidates.push(...item.abandoned.map(value => ({ field: "staged", value })));
          for (const { field, value } of candidates) {
            if (typeof value !== "string") continue;
            const directory = remoteDirectory(value), target = item.target;
            const prefixes = [`${target}.${field}-`, `${target}.acceptance-${field}-`];
            if (!prefixes.some(prefix => directory.startsWith(prefix) && directory.length > prefix.length) ||
                path.posix.dirname(directory) !== path.posix.dirname(target)) throw new Error("Remote artifact is not a recorded recovery sibling");
            if (roots.some(root => syncEngineMod.remotePathsOverlap(root, directory))) throw new Error("Remote artifact overlaps an active profile path");
            if (!await directories.exists(directory)) continue;
            if (seen.has(directory)) throw new Error("Duplicate remote recovery sibling");
            seen.add(directory);
            const pinned = !["success", "rolled_back"].includes(action.status) ||
              syncEngineMod.recoveryOwnerIsPinned(String(action.details.operationOwner ?? ""));
            artifacts.push({ actionId: action.actionId, directory, pinned, trashed: false });
          }
        }
      }
      if (options.execute) for (const item of artifacts) {
        if (item.pinned) continue;
        const action = actions.get(item.actionId)!;
        await requireStopped();
        if (!await directories.exists(item.directory)) throw new Error("Remote recovery sibling disappeared before cleanup");
        const releasePins = syncEngineMod.acquireRecoveryPinsLock();
        try {
          const current = ledger.getAction(item.actionId);
          if (!current || !isDeepStrictEqual(ledger.publicAction(current), action)) throw new Error("Remote recovery journal changed before cleanup");
          if (syncEngineMod.recoveryOwnerIsPinned(String(action.details!.operationOwner))) throw new Error("Recovery artifact became pinned");
          await client.trashDirectory(item.directory, instance);
          if (await directories.exists(item.directory)) throw new Error("Remote recovery trash operation was not confirmed");
          item.trashed = true;
        } finally { releasePins(); }
      }
      return { dryRun: !options.execute, artifacts, note: "Trashed data remains in AMP trash until its specific bin is reviewed and purged in AMP; this command never empties unrelated bins." };
    } finally { release(); }
  });
}
