import { readFileSync } from "node:fs";

// Independent of generated code. The committed specification is the source of expected wire names.
export interface SpecParameter {
  Name: string; Optional: boolean; TypeName: string; ParamEnumValues?: Record<string, number> | null;
  Description?: string | null;
}
interface SpecMethod {
  Parameters: SpecParameter[]; ReturnTypeName: string; IsComplexType?: boolean;
  Description?: string | null; Returns?: string | null;
}
type Spec = Record<string, Record<string, SpecMethod>>;
export const spec: Spec = JSON.parse(readFileSync(new URL("../../../config/AMP_API_Spec.json", import.meta.url), "utf8"));
export const controllerSpec: Spec = JSON.parse(readFileSync(new URL("../spec/2.8.0.8-controller.json", import.meta.url), "utf8"));
export const minecraftSpec: Spec = JSON.parse(readFileSync(new URL("../spec/2.8.0.10-minecraft.json", import.meta.url), "utf8"));
const casesFor = (source: Spec) => Object.entries(source).flatMap(([group, methods]) => Object.entries(methods).map(
  ([method, declared]) => ({ operation: group + "/" + method, group, method, ...declared })
));
export const bundledCases = casesFor(spec);
export const controllerCases = casesFor(controllerSpec);
export const minecraftCases = casesFor(minecraftSpec);
// These four compatibility methods predate the Minecraft profile. Keep
// their reference signatures independent of the generated client catalog.
const legacyBackups = casesFor({ LocalFileBackupPlugin: {
  GetBackups: { ReturnTypeName: "IEnumerable<JObject>", IsComplexType: true, Parameters: [] },
  TakeBackup: { ReturnTypeName: "JObject", Parameters: [
    { Name: "Title", TypeName: "String", Optional: false },
    { Name: "Description", TypeName: "String", Optional: false },
    { Name: "Sticky", TypeName: "Boolean", Optional: true },
  ] },
  RestoreBackup: { ReturnTypeName: "JObject", Parameters: [{ Name: "BackupId", TypeName: "String", Optional: false }] },
  DeleteBackup: { ReturnTypeName: "JObject", Parameters: [{ Name: "BackupId", TypeName: "String", Optional: false }] },
} });
export const specCases = [...bundledCases, ...controllerCases.filter(({ group, method }) => !spec[group]?.[method]),
  ...minecraftCases.filter(({ group, method }) => !controllerSpec[group]?.[method]
    && !(group === "LocalFileBackupPlugin" && ["GetBackups", "TakeBackup", "RestoreBackup"].includes(method))), ...legacyBackups];
export const guid = "d6e99310-f9b1-4396-9796-17027a912bd3";
export const prelogin = new Set(["Core/Login", "Core/GetAuthenticationRequirements", "Core/GetOIDCLoginURL",
  "Core/OIDCLogin", "Core/GetWebauthnChallenge", "Core/GetWebauthnCredentialIDs"]);

export function sample(p: SpecParameter): unknown {
  if (p.ParamEnumValues) return Object.values(p.ParamEnumValues)[0];
  switch (p.TypeName) {
    case "Nullable<Boolean>": case "Boolean": return false;
    case "Int32": case "Int64": case "Nullable<Int32>": case "Nullable<ContainerMemoryPolicy>": return 1;
    case "Nullable<Single>": return 1.5;
    case "Nullable<Guid>": case "Guid": return guid;
    case "String": return p.Name === "Data" ? "c2F2ZQ==" : "sample";
    case "Uri": return "https://fixture.invalid/path";
    case "IPAddress": return "127.0.0.1";
    case "Nullable<DateTime>": return "2026-12-01T02:03:04.000Z";
    case "Int32[]": return [1];
    case "List<String>": case "String[]": return ["one", "two"];
    case "List<FolderUploadFile>": return [{ RelativePath: "folder/file.txt", Base64Data: "c2F2ZQ==" }];
    case "Dictionary<String, Int32>": return { Game: 25565 };
    case "Dictionary<String, String>": return { DisplayName: "Test" };
    case "DeploymentTemplate": case "InstanceDatastore": case "LocalAMPInstance": case "JObject": return { Id: 1, Name: "example" };
    default: throw new Error("Provide a test value for " + p.TypeName);
  }
}

export const paramsFor = (params: SpecParameter[], requiredOnly = false) =>
  Object.fromEntries(params.filter(param => !requiredOnly || !param.Optional).map(p => [p.Name, sample(p)]));

export function resultFor(operation: string, type: string): unknown {
  switch (operation) {
    case "Core/Login": return { success: true, sessionID: "new-fixture" };
    case "Core/GetStatus": return { State: "Ready", Running: true };
    case "Core/CurrentSessionHasPermission": return false;
    case "Core/GetNewGuid": return guid;
    case "FileManagerPlugin/GetDirectoryListing": return [{ Filename: "file", IsDirectory: false, SizeBytes: 42 }];
    case "FileManagerPlugin/ReadFileChunk": return { Status: true, Result: "c2F2ZQ==" };
  }
  switch (type) {
    case "Void": return undefined;
    case "ActionResult": return { Status: true };
    case "ActionResult<Guid>": return { Status: true, Result: guid };
    case "ActionResult<String>": return { Status: true, Result: "sample" };
    case "ActionResult<JObject>": case "ActionResult<TwoFactorSetupInfo>": return { Status: true, Result: { Id: guid } };
    case "String": return "test";
    case "Boolean": return true;
    case "IEnumerable<String>": return ["permission"];
    case "Dictionary<String, String>": case "IDictionary<String, String>": return { label: "sample" };
    case "Dictionary<String, Object>": return { Values: { Count: 2 }, Ready: true };
    case "PagedRecords<JObject>": return { Records: [{ Name: "sample" }], TotalCount: 1 };
    case "IDictionary<Guid, String>": return { [guid]: "sample" };
    case "Dictionary<String, IEnumerable<JObject>>": return { section: [{ key: "sample" }] };
    case "Dictionary<String, Dictionary<String, JObject>>": return { Core: { Login: { Parameters: [] } } };
    case "RunningTask": return { Id: guid, Name: "Scheduled" };
    default:
      if (/^(IEnumerable|IList|List)</.test(type)) return [{ Id: guid, Name: "sample" }];
      return { Id: guid, Name: "sample" };
  }
}

export function answer(value: unknown): Response {
  return value === undefined ? new Response(null, { status: 204 }) : Response.json(value);
}
