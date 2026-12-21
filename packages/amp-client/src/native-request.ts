import { isIP } from "node:net";
import { ampOperationInfo, isInstanceAdminField, type AmpContractProfile, type AmpJsonObject, type AmpOperationInfo } from "./operations.js";

export const AMP_GUID = /^[0-9a-fA-F]{8}-(?:[0-9a-fA-F]{4}-){3}[0-9a-fA-F]{12}$/;
export const AMP_TIMESTAMP = /^\d{4}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])T(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d{1,7})?)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)?$/;
const MAX_BODY = 32 * 1024 * 1024;
const isRecord = (value: unknown): value is AmpJsonObject => !!value && typeof value === "object" && !Array.isArray(value);
const int32 = (value: unknown) => typeof value === "number" && Number.isInteger(value) && value >= -2147483648 && value <= 2147483647;

function dateTime(value: unknown): boolean {
  if (typeof value !== "string" || !AMP_TIMESTAMP.test(value) || value.startsWith("0000")) return false;
  // Check the local calendar part separately. Date.parse alone normalizes February 30 to March.
  const date = value.slice(0, 10);
  return Number.isFinite(Date.parse(value)) && new Date(date).toISOString().slice(0, 10) === date;
}

/** Build a stable JSON value before any asynchronous login. Reject lossy coercions and getters. */
function snapshot(input: unknown): AmpJsonObject {
  let nodes = 0, bytes = 0;
  function copy(value: unknown, depth: number): unknown {
    if (++nodes > 100_000 || depth > 32) throw new Error("AMP parameter structure limit exceeded");
    if (typeof value === "string") {
      bytes += Buffer.byteLength(value);
      if (bytes > MAX_BODY) throw new Error("AMP parameter size limit exceeded");
      return value;
    }
    if (value === null || typeof value === "boolean" || (typeof value === "number" && Number.isFinite(value))) return value;
    if (typeof value !== "object") throw new Error("Expected JSON data for AMP parameters");
    const proto = Object.getPrototypeOf(value);
    const array = Array.isArray(value);
    if (array ? proto !== Array.prototype : proto !== Object.prototype && proto !== null) throw new Error("Expected a plain JSON value");
    const keys = Object.keys(value);
    if (keys.length > 100_000 || (array && keys.length !== value.length)) throw new Error("Invalid AMP collection size");
    const result: unknown[] | AmpJsonObject = array ? [] : Object.create(null);
    for (let i = 0; i < keys.length; i++) {
      const key = keys[i];
      if ((array && key !== String(i)) || key === "__proto__" || key === "prototype" || key === "constructor") throw new Error("Invalid AMP parameter key");
      bytes += Buffer.byteLength(key);
      if (bytes > MAX_BODY) throw new Error("AMP parameter size limit exceeded");
      const property = Object.getOwnPropertyDescriptor(value, key);
      if (!property || !("value" in property)) throw new Error("AMP parameters may not contain accessors");
      const child = copy(property.value, depth + 1);
      if (Array.isArray(result)) result.push(child);
      else result[key] = child;
    }
    return result;
  }
  if (!isRecord(input)) throw new Error("Expected an AMP parameter object");
  const result = copy(input, 0) as AmpJsonObject;
  if (Buffer.byteLength(JSON.stringify(result)) > MAX_BODY) throw new Error("AMP parameter size limit exceeded");
  return result;
}

function folderFiles(value: unknown): boolean {
  if (!Array.isArray(value) || !value.length) return false;
  const paths: string[] = [];
  for (const entry of value) {
    if (!isRecord(entry) || Object.keys(entry).length !== 2 ||
        typeof entry.RelativePath !== "string" || typeof entry.Base64Data !== "string") return false;
    const { RelativePath: path, Base64Data: bytes } = entry;
    if (/[\\:\x00-\x1f]/.test(path) || path.split("/").some(part => !part.trim() || part === "." || part === "..")) return false;
    paths.push(path + "/");
    if (bytes.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(bytes) ||
        Buffer.from(bytes, "base64").toString("base64") !== bytes) return false;
  }
  // The trailing slash sorts each file directly before its descendants.
  // Reject duplicates and file/directory collisions in either input order.
  paths.sort();
  return !paths.some((path, index) => index > 0 && path.startsWith(paths[index - 1]));
}

function matches(type: string, value: unknown): boolean {
  if (type.startsWith("Nullable<")) return value === null || matches(type.slice(9, -1), value);
  switch (type) {
    case "Boolean": return typeof value === "boolean";
    case "Int32": case "ContainerMemoryPolicy": return int32(value);
    case "Int64": return Number.isSafeInteger(value);
    case "Single": return typeof value === "number" && Math.abs(value) <= 3.4028234663852886e38;
    case "String": return typeof value === "string";
    case "Guid": return typeof value === "string" && AMP_GUID.test(value);
    case "IPAddress": return typeof value === "string" && isIP(value) !== 0;
    case "DateTime": return dateTime(value);
    case "Uri": {
      if (typeof value !== "string" || !/^https?:\/\//i.test(value) || /[\s\\]/.test(value)) return false;
      try { const url = new URL(value); return !!url.hostname && !url.username && !url.password; }
      catch { return false; }
    }
    case "String[]": case "List<String>": return Array.isArray(value) && value.every(item => typeof item === "string");
    case "List<FolderUploadFile>": return folderFiles(value);
    case "Int32[]": return Array.isArray(value) && value.every(int32);
    case "Dictionary<String, String>": return isRecord(value) && Object.values(value).every(item => typeof item === "string");
    case "Dictionary<String, Int32>": return isRecord(value) && Object.values(value).every(int32);
    case "JObject": case "LocalAMPInstance": case "DeploymentTemplate": case "InstanceDatastore": return isRecord(value);
    default: throw new Error("Unsupported AMP parameter type " + type);
  }
}

function checkFileRequest(info: AmpOperationInfo, params: AmpJsonObject): void {
  for (const [key, value] of Object.entries(params)) {
    if (typeof value !== "string" || key === "Data" || key === "Source") continue;
    if (["Dir", "DirectoryPath", "DestinationPath", "TargetDirectory"].includes(key) && ["", "/", "."].includes(value)) continue;
    const clean = value.replace(/^\/|\/$/g, "");
    const basename = key === "NewDirectoryName" || key === "NewFilename";
    if (!clean || /[\\:\x00-\x1f]/.test(value) || (basename && value.includes("/"))
        || clean.split("/").some(part => !part.trim() || part === "." || part === "..")) {
      throw new Error("Invalid AMP file path in " + key);
    }
  }
  for (const name of ["Position", "Offset", "Length", "ChunkSize"]) {
    if (typeof params[name] === "number" && params[name] < 0) throw new Error("Invalid AMP file range");
  }
  if (info.method === "WriteFileChunk" || info.method === "AppendFileChunk") {
    const data = params.Data as string;
    if (data.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(data)) throw new Error("Expected a base64 AMP file chunk");
  }
}

export interface PreparedAmpOperation {
  info: AmpOperationInfo;
  contract: AmpContractProfile;
  parameters: AmpJsonObject;
  instanceId?: string;
}

/** The same check runs in the native SDK, MCP previews and MCP execution. */
export function prepareAmpOperation(operation: string, parameters: unknown = {}, instanceId?: string,
    contract: AmpContractProfile = "bundled"): PreparedAmpOperation {
  const info = ampOperationInfo(operation, contract);
  if (instanceId !== undefined && (!info.acceptsInstanceId || typeof instanceId !== "string"
      || !/^[A-Za-z0-9_-][A-Za-z0-9_.-]{0,255}$/.test(instanceId))) throw new Error("Unexpected or invalid AMP instance route");
  const data = snapshot(parameters);
  const allowed = new Set(info.parameters.map(parameter => parameter.name));
  if (Object.keys(data).some(key => !allowed.has(key))) throw new Error("Unexpected parameter for " + operation);
  for (const { name, type, optional, values } of info.parameters) {
    if (!Object.hasOwn(data, name)) {
      if (optional) continue;
      throw new Error("Missing required " + operation + " parameter " + name);
    }
    const value = data[name];
    if (isInstanceAdminField(info.operation, name)) {
      if (value === null) continue;
      if (typeof value === "string" && !value.trim()) throw new Error("Invalid " + operation + " parameter " + name + " (use two non-empty strings or two nulls)");
    }
    if (!(values ? typeof value === "number" && Object.values(values).includes(value) : matches(type, value))) {
      throw new Error("Invalid " + operation + " parameter " + name + " (expected " + type + ")");
    }
  }
  if (operation === "ADSModule/CreateInstance" && (data.AdminUsername === null) !== (data.AdminPassword === null)) {
    throw new Error("Supply both administrator fields or set both to null to generate disposable credentials");
  }
  if (info.module === "FileManagerPlugin") checkFileRequest(info, data);
  return { info, parameters: data, instanceId, contract };
}
