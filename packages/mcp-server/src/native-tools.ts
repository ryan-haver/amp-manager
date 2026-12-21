import { AMP_OPERATIONS, ampOperationInfo, ampParameterSchema, prepareAmpOperation, type AmpClient, type AmpOperation,
  AMP_CONTRACT_PROFILES, AMP_REVISED_OPERATIONS, AMP_CONTROLLER_OPERATIONS, AMP_MINECRAFT_OPERATIONS,
  type AmpContractProfile, type PreparedAmpOperation } from "@amp-manager/amp-client";
import { createMcpResponse } from "@amp-manager/types";
import { nativePermission, nativePolicy } from "./native-policy.js";

type Grants = ReadonlySet<AmpOperation>;
type Args = Record<string, unknown>;
const requiresStopped = new Set<AmpOperation>([
  "LocalFileBackupPlugin/RestoreBackup", "FileManagerPlugin/ExtractArchive", "FileManagerPlugin/AppendFileChunk",
  "FileManagerPlugin/WriteFileChunk", "FileManagerPlugin/DownloadFileFromURL", "FileManagerPlugin/RenameFile",
  "FileManagerPlugin/CopyFile", "FileManagerPlugin/TrashFile", "FileManagerPlugin/TrashDirectory",
  "FileManagerPlugin/CreateDirectory", "FileManagerPlugin/RenameDirectory",
  "StorePlugin/InstallStoreEntry", "StorePlugin/UninstallStoreEntry", "StorePlugin/UpdateStoreEntry",
  "StorePlugin/SetStoreEntryDisabled", "StorePlugin/ClearStoreData", "StorePlugin/UpdateStoreEntries",
  "StorePlugin/UpdateEverything",
]);

const testTask = "Core/CreateTestTask";
const taskWarning = "This test task stays at 50% indefinitely. AMP returns no task ID. Use an isolated target with a verified cleanup plan.";
const legacyAppend = "FileManagerPlugin/AppendFileChunk";
const appendWarning = "On Minecraft AMP 2.8.0.10 a legacy append returned successfully but left the file unchanged. Verify the resulting bytes. For multipart uploads, use WriteFileChunk with byte offsets and FinalChunk.";

function describe(operation: AmpOperation, grants: Grants, detail: boolean, contract: AmpContractProfile) {
  const info = ampOperationInfo(operation, contract);
  const { access, area } = nativePolicy(operation);
  return {
    operation, area, access, permission: nativePermission(operation, grants), source: info.source,
    ...(detail ? {
      description: info.description, parameters: info.parameters, parameterSchema: ampParameterSchema(operation, contract),
      ...(AMP_REVISED_OPERATIONS.some(name => name === operation) ? {
        signatureProfiles: AMP_CONTRACT_PROFILES.filter(profile =>
          profile === "bundled" || ampOperationInfo(operation, profile) !== ampOperationInfo(operation)),
      } : {}),
      returns: info.returns, isComplexType: info.isComplexType, returnDescription: info.returnDescription,
      acceptsInstanceId: info.acceptsInstanceId, requiresStopped: requiresStopped.has(operation),
      ...(access === "write" ? { confirm: operation } : {}),
      ...(operation === legacyAppend ? { compatibilityWarning: appendWarning } : {}),
      ...(operation === testTask ? { operationalWarning: taskWarning } : {}),
      ...(operation === "Core/GetSettingValues" ? { confirmWhen: { WithRefresh: true } } : {}),
    } : {}),
  };
}

/** Offline inventory, including operations that can only run in the host SDK. */
export function listNativeOperations(args: Args, grants: Grants) {
  const contract = (args.contract ?? "bundled") as AmpContractProfile;
  const entries = AMP_OPERATIONS.filter(operation =>
    (!args.operation || operation === args.operation) && (!args.module || ampOperationInfo(operation).module === args.module)
    && (!args.area || nativePolicy(operation).area === args.area) && (!args.access || nativePolicy(operation).access === args.access))
    .map(operation => describe(operation, grants, !!args.operation, contract));
  return createMcpResponse({ tool: "amp_api_catalog", summary: entries.length + " matching AMP operations in the local catalog.",
    data: { contract, total: entries.length, bundled: entries.filter(entry => entry.source === "bundled").length,
      controller28: entries.filter(entry => AMP_CONTROLLER_OPERATIONS.includes(entry.operation)).length,
      minecraft28: entries.filter(entry => AMP_MINECRAFT_OPERATIONS.includes(entry.operation)).length, operations: entries } });
}

interface Plan extends PreparedAmpOperation {
  preview: boolean;
  write: boolean;
  permission: ReturnType<typeof nativePermission>;
}

// Secrets belong in a trusted client. The new tools neither load secrets by environment name nor echo inputs.
const sensitiveField = /password|passwd|passphrase|passcode|pwd|secret|token|licen[cs]e.?key|private[._-]?key|api[._-]?key|credential|session[._-]?id|cookie|authorization|twofactor|pairingcode|connectionstring/i;
const labelKey = /^(?:key|name|node|settingnode|confignode|id)$/i;
const accountFlag = (key: string, value: unknown) =>
  typeof value === "boolean" && /^(?:PasswordExpires|CannotChangePassword|MustChangePassword)$/i.test(key);
function carriesSecret(value: unknown): boolean {
  if (!value || typeof value !== "object") return false;
  return Object.entries(value).some(([key, child]) =>
    (sensitiveField.test(key) && !accountFlag(key, child) && child !== "" && child != null)
    || (labelKey.test(key) && typeof child === "string" && sensitiveField.test(child))
    || (key === "nodes" && Array.isArray(child) && child.some(node => typeof node === "string" && sensitiveField.test(node)))
    || carriesSecret(child));
}

/** Check the complete request before taking a lease, writing a ledger row or contacting AMP. */
export function planNativeOperation(args: Args, grants: Grants, configured: boolean): Plan {
  const request = prepareAmpOperation(args.operation as string, args.parameters, args.instanceId as string | undefined,
    args.contract as AmpContractProfile | undefined);
  const { operation } = request.info;
  const preview = args.dryRun !== false;
  const policy = nativePolicy(operation);
  const write = policy.access === "write" || (operation === "Core/GetSettingValues" && request.parameters.WithRefresh === true);
  const identityLink = operation === "Core/CreateUser" && (request.parameters.IsOIDCUser === true || request.parameters.OIDCSub !== undefined);
  const privateInput = identityLink || ((write || policy.area === "settings") && carriesSecret(request.parameters));
  const permission = privateInput ? "client-only" : nativePermission(operation, grants);
  if (args.confirm !== undefined && (preview || !write)) throw new Error("Confirmation is only valid for a native AMP write");
  if (!preview) {
    if (identityLink) throw new Error("Use the trusted TypeScript client for OIDC account linking");
    if (privateInput) throw new Error("Use the trusted TypeScript client for secret-bearing settings");
    if (permission === "client-only") throw new Error("This AMP operation requires the trusted TypeScript client");
    if (permission !== "enabled") throw new Error("This operation requires an explicit AMP_NATIVE_OPERATIONS grant");
    if (write && args.confirm !== operation) throw new Error("Confirm this native write with its exact Module/Method name");
    if (!configured) throw new Error("Configure AMP before executing a native operation");
  }
  return { ...request, preview, write, permission };
}

/** Restrict native write receipts to the outcome and useful non-secret identifiers. */
function receipt(plan: Plan, result: unknown): unknown {
  if (plan.info.operation === legacyAppend) return { accepted: true, effectVerified: false };
  if (plan.info.returns === "ActionResult<Guid>") return { id: (result as Args).Result };
  if (plan.info.returns === "RunningTask" || plan.info.returns === "JObject") {
    const row = result as Args;
    const id = row.Id ?? row.ID ?? row.TaskId ?? row.TaskID ?? row.BackupId;
    if (typeof id === "string" || typeof id === "number") return { id };
  }
  return { accepted: true };
}

function filterNativeFields(value: unknown, depth = 0): unknown {
  if (depth > 32) return "[REDACTED]";
  if (Array.isArray(value)) return value.map(child => filterNativeFields(child, depth + 1));
  if (!value || typeof value !== "object") return value;
  const entries = Object.entries(value);
  const secretSetting = entries.some(([key, child]) => labelKey.test(key) && typeof child === "string" && sensitiveField.test(child));
  return Object.fromEntries(entries.map(([key, child]) => [key, (sensitiveField.test(key) && !accountFlag(key, child)) || (secretSetting && !labelKey.test(key))
    ? "[REDACTED]" : filterNativeFields(child, depth + 1)]));
}

export async function executeNativeOperation(plan: Plan, client: AmpClient | undefined,
    redact: (value: unknown) => unknown, actionId?: string) {
  const { info: { operation }, parameters, instanceId, preview, write, permission } = plan;
  const tool = "amp_api_call";
  const data = { operation, contract: plan.contract, route: instanceId ? "instance" : "controller", instanceId, permission,
    access: write ? "write" : nativePolicy(operation).access, requiresStopped: requiresStopped.has(operation) };
  const warnings = operation === legacyAppend ? [appendWarning] : operation === testTask ? [taskWarning] : [];
  if (preview) return createMcpResponse({ tool, dryRun: true, summary: "AMP request validated locally. No request was sent.",
    data: { ...data, parameterNames: Object.keys(parameters), ...(write && permission !== "client-only" ? { confirm: operation } : {}) },
    warnings: permission === "client-only" ? [...warnings, "This method is available only through the TypeScript client."]
      : permission === "requires-grant" ? [...warnings, "A launcher grant is required for execution."] : warnings });
  if (!client) throw new Error("Configure AMP before executing a native operation");
  if (requiresStopped.has(operation)) {
    let state;
    try { state = (await client.getStatus(instanceId)).appState; }
    catch { throw new Error("Could not confirm that the AMP application is stopped"); }
    if (state !== "Stopped" && state !== "Failed") throw new Error("Stop the AMP application before replacing its files");
  }
  let result;
  try { result = await client.executeOperation(operation, parameters, instanceId, plan.contract); }
  catch {
    // Provider error bodies and status text can echo submitted values.
    throw new Error("AMP did not confirm " + operation + ". Check controller status and permissions before retrying.");
  }
  const safe = write && operation !== "Core/GetSettingValues" ? receipt(plan, result) : redact(filterNativeFields(result));
  return createMcpResponse({ tool, actionId, dryRun: false, summary: operation + (write ? " accepted by AMP." : " returned by AMP."),
    data: { ...data, result: safe ?? null }, warnings });
}
