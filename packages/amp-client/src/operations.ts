import { AMP_CONTRACTS, AMP_CONTROLLER_ADDITIONS, AMP_DESCRIPTIONS, AMP_ENUMS, AMP_REVISED_CONTRACTS,
  AMP_MANAGER_ADDITIONS, AMP_MANAGER_REVISIONS, AMP_MINECRAFT_NAMES } from "./contracts.generated.js";

// These helpers were already present for instances with the optional native backup plugin.
// The controller snapshot omits the plugin, so keep it outside the specification denominator.
const backupContracts = {
  "LocalFileBackupPlugin/GetBackups": ["IEnumerable<JObject>", [], true],
  "LocalFileBackupPlugin/TakeBackup": ["JObject", [["Title", "String", false], ["Description", "String", false], ["Sticky", "Boolean", true]]],
  "LocalFileBackupPlugin/RestoreBackup": ["JObject", [["BackupId", "String", false]]],
  "LocalFileBackupPlugin/DeleteBackup": ["JObject", [["BackupId", "String", false]]],
} as const;

const contracts = { ...AMP_CONTRACTS, ...AMP_CONTROLLER_ADDITIONS, ...backupContracts, ...AMP_MANAGER_ADDITIONS };
type Contracts = typeof contracts;
export type AmpOperation = keyof Contracts;
export type AmpModule = AmpOperation extends `${infer Group}/${string}` ? Group : never;
export type AmpJsonObject = Record<string, unknown>;

// Dates identify observed signatures, not a guessed AMP version. A live export never
// adds arbitrary method names or fields to an executable client.
export const AMP_CONTRACT_PROFILES = Object.freeze(["bundled", "2026-12-12", "2026-12-13"] as const);
export type AmpContractProfile = typeof AMP_CONTRACT_PROFILES[number];
type Revisions = typeof AMP_REVISED_CONTRACTS;
type ManagerRevisions = typeof AMP_MANAGER_REVISIONS;
export const AMP_CONTROLLER_OPERATIONS: readonly AmpOperation[] = Object.freeze([
  ...Object.keys(AMP_CONTRACTS), ...Object.keys(AMP_CONTROLLER_ADDITIONS),
].sort() as AmpOperation[]);
export const AMP_MINECRAFT_OPERATIONS: readonly AmpOperation[] = Object.freeze(AMP_MINECRAFT_NAMES);
export const AMP_CONTROLLER_REVISIONS = Object.freeze(Object.keys(AMP_REVISED_CONTRACTS) as (keyof Revisions)[]);
export const AMP_MINECRAFT_REVISIONS = Object.freeze(Object.keys(AMP_MANAGER_REVISIONS) as (keyof ManagerRevisions)[]);
export const AMP_REVISED_OPERATIONS = Object.freeze([...new Set([...AMP_CONTROLLER_REVISIONS, ...AMP_MINECRAFT_REVISIONS])]);

type EnumMember<T extends keyof typeof AMP_ENUMS> = (typeof AMP_ENUMS)[T][keyof (typeof AMP_ENUMS)[T]];
/** AMP's folder upload uses a relative name and base64 wire bytes per entry. */
export type AmpFolderUploadFile = { RelativePath: string; Base64Data: string };

type AmpValue<T extends string> =
  T extends `Nullable<${infer V}>` ? AmpValue<V> | null :
  T extends keyof typeof AMP_ENUMS ? EnumMember<T> :
  T extends "FolderUploadFile" ? AmpFolderUploadFile :
  T extends "Boolean" ? boolean :
  T extends "Int32" | "Int64" | "Single" | "ContainerMemoryPolicy" ? number :
  T extends "String" | "Guid" | "DateTime" | "IPAddress" | "Uri" ? string :
  T extends `${infer V}[]` | `List<${infer V}>` | `IList<${infer V}>` | `IEnumerable<${infer V}>` ? AmpValue<V>[] :
  T extends `Dictionary<String, ${infer V}>` | `IDictionary<${string}, ${infer V}>` ? Record<string, AmpValue<V>> :
  T extends "Void" ? void :
  T extends "ActionResult" ? { Status: true; Reason?: string | null } :
  T extends `ActionResult<${infer V}>` ? { Status: true; Result: AmpValue<V>; Reason?: string | null } :
  T extends "Object" | "JSONRawResponse" ? unknown :
  T extends "AuthenticationRequirement" ? AmpJsonObject | string | number :
  // The bundled spec names complex classes without describing their individual fields.
  AmpJsonObject;

type Signature<K extends AmpOperation, C extends AmpContractProfile> =
  C extends "2026-12-13" ? K extends keyof ManagerRevisions ? ManagerRevisions[K] : Contracts[K] :
  C extends "2026-12-12" ? K extends keyof Revisions ? Revisions[K] : Contracts[K] : Contracts[K];
type Param<K extends AmpOperation, C extends AmpContractProfile> = Signature<K, C>[1][number];
type RequiredParams<K extends AmpOperation, C extends AmpContractProfile> = Extract<Param<K, C>, readonly [string, string, false]>;
type OptionalParams<K extends AmpOperation, C extends AmpContractProfile> = Extract<Param<K, C>, readonly [string, string, true]>;
// Two nulls explicitly request generated, per-instance bootstrap values. Only
// non-empty strings go on the wire. Previews contain no generated credentials.
const localAdminFields = ["AdminUsername", "AdminPassword"] as const;
export function isInstanceAdminField(operation: AmpOperation, name: string): boolean {
  return operation === "ADSModule/CreateInstance" && localAdminFields.some(field => field === name);
}
type ParametersFor<K extends AmpOperation, C extends AmpContractProfile> = Param<K, C> extends never ? Record<string, never> :
  { [P in RequiredParams<K, C> as P[0]]: AmpValue<P[1]> } &
  { [P in OptionalParams<K, C> as P[0]]?: AmpValue<P[1]> };
export type AmpParameters<K extends AmpOperation, C extends AmpContractProfile = "bundled"> =
  K extends "ADSModule/CreateInstance" ? ParametersFor<K, C> |
    (Omit<ParametersFor<K, C>, typeof localAdminFields[number]> & { AdminUsername: null; AdminPassword: null }) :
    ParametersFor<K, C>;
export type AmpResult<K extends AmpOperation, C extends AmpContractProfile = "bundled"> =
  AmpValue<Signature<K, C>[0]> | (K extends "ADSModule/GetProvisionFitness" | "Core/GetUserInfo" ? null : never);
// Login and logout manage the controller session itself. A target cannot replace that session.
const preloginOperations = ["Core/Login", "Core/GetAuthenticationRequirements", "Core/GetOIDCLoginURL",
  "Core/OIDCLogin", "Core/GetWebauthnChallenge", "Core/GetWebauthnCredentialIDs"] as const satisfies readonly AmpOperation[];
export const isPreloginOperation = (operation: AmpOperation): boolean => preloginOperations.some(name => name === operation);
type Target<K extends AmpOperation> = K extends `ADSModule/${string}` | (typeof preloginOperations)[number] | "Core/Logout" ? never : string;
type AmpMethod<K extends AmpOperation, C extends AmpContractProfile> = (...args: RequiredParams<K, C> extends never
  ? [parameters?: AmpParameters<K, C>, instanceId?: Target<K>]
  : [parameters: AmpParameters<K, C>, instanceId?: Target<K>]
) => Promise<AmpResult<K, C>>;

export type AmpApi<C extends AmpContractProfile = "bundled"> = {
  readonly [G in AmpModule]: {
    readonly [K in AmpOperation as K extends `${G}/${infer M}` ? M : never]: AmpMethod<K, C>
  }
};

export const AMP_OPERATIONS = Object.freeze(Object.keys(contracts).sort() as AmpOperation[]);
export const AMP_OPERATION_ENUMS = Object.freeze(AMP_ENUMS);
for (const values of Object.values(AMP_OPERATION_ENUMS)) Object.freeze(values);

export interface AmpOperationInfo {
  readonly operation: AmpOperation;
  readonly module: AmpModule;
  readonly method: string;
  readonly source: "bundled" | "controller-2.8" | "backup-plugin" | "manager-2.8";
  readonly description?: string;
  readonly acceptsInstanceId: boolean;
  readonly returns: string;
  readonly isComplexType?: boolean;
  readonly returnDescription?: string;
  readonly parameters: readonly {
    readonly name: string;
    readonly type: string;
    readonly optional: boolean;
    readonly description?: string;
    readonly values?: Readonly<Record<string, number>>;
  }[];
}

const catalog = new Map<string, AmpOperationInfo>();
const revisedCatalog = new Map<string, AmpOperationInfo>();
const managerCatalog = new Map<string, AmpOperationInfo>();
function makeInfo(operation: AmpOperation, [returns, parameters, isComplexType]:
    Contracts[AmpOperation] | Revisions[keyof Revisions] | ManagerRevisions[keyof ManagerRevisions]) {
  const [group, method] = operation.split("/");
  const help = AMP_DESCRIPTIONS[operation as keyof typeof AMP_CONTRACTS];
  const entry: AmpOperationInfo = {
    operation, module: group as AmpModule, method, returns, isComplexType,
    acceptsInstanceId: group !== "ADSModule" && !isPreloginOperation(operation) && operation !== "Core/Logout",
    source: Object.hasOwn(AMP_CONTRACTS, operation) ? "bundled" :
      Object.hasOwn(AMP_CONTROLLER_ADDITIONS, operation) ? "controller-2.8" :
      Object.hasOwn(AMP_MANAGER_ADDITIONS, operation) ? "manager-2.8" : "backup-plugin",
    description: help?.description, returnDescription: help?.returnDescription,
    parameters: Object.freeze(parameters.map(([name, type, optional]) => Object.freeze({
      name, type, optional,
      ...(help?.parameters?.[name] ? { description: help.parameters[name] } : {}),
      ...(Object.hasOwn(AMP_OPERATION_ENUMS, type) ? { values: AMP_OPERATION_ENUMS[type as keyof typeof AMP_OPERATION_ENUMS] } : {}),
    }))),
  };
  return Object.freeze(entry);
}
for (const operation of AMP_OPERATIONS) catalog.set(operation, makeInfo(operation, contracts[operation]));
for (const operation of AMP_CONTROLLER_REVISIONS) {
  revisedCatalog.set(operation, makeInfo(operation, AMP_REVISED_CONTRACTS[operation]));
}
for (const operation of AMP_MINECRAFT_REVISIONS) {
  managerCatalog.set(operation, makeInfo(operation, AMP_MANAGER_REVISIONS[operation]));
}

/** Exact operation identifiers only. Never build a URL from an unrecognized identifier. */
export function ampOperationInfo(operation: string, contract: AmpContractProfile = "bundled"): AmpOperationInfo {
  if (!AMP_CONTRACT_PROFILES.includes(contract)) throw new Error("Unknown AMP contract profile");
  const alternate = contract === "2026-12-13" ? managerCatalog : contract === "2026-12-12" ? revisedCatalog : undefined;
  const info = alternate?.get(operation) ?? catalog.get(operation);
  if (!info) throw new Error("Unknown AMP operation. Use a declared Module/Method name.");
  return info;
}

export type AmpOperationInvoker = (operation: AmpOperation, params: AmpJsonObject, instanceId?: string) => Promise<unknown>;

/** Install one named method for each declared contract, including no-argument methods. */
export function bindAmpApi<C extends AmpContractProfile = "bundled">(invoke: AmpOperationInvoker): AmpApi<C> {
  const api: Record<string, Record<string, unknown>> = Object.create(null);
  for (const { operation, module, method } of catalog.values()) {
    const group = api[module] ??= Object.create(null);
    group[method] = (params: AmpJsonObject = {}, instanceId?: string) => invoke(operation, params, instanceId);
  }
  for (const group of Object.values(api)) Object.freeze(group);
  return Object.freeze(api) as AmpApi<C>;
}
