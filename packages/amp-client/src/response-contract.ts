import { isDeepStrictEqual } from "node:util";
import { NUMERIC_APP_STATE_MAP, VALID_AMP_APP_STATES } from "./amp-state.js";
// These endpoints define Result/result as the payload, even when the
// response includes additional metadata. Use this same selection when
// validating and returning the data so a valid inventory cannot disappear.
export function ampResponsePayload<T = unknown>(value: unknown): T {
  const row = value as Record<string, unknown>;
  if (Object.hasOwn(row, "Result") && Object.hasOwn(row, "result") && !isDeepStrictEqual(row.Result, row.result)) {
    throw new Error("Conflicting AMP result fields");
  }
  return (row.Result ?? row.result ?? value) as T;
}

// An AMP 2.8 handler can return a serialized exception with HTTP 200.
// Never propagate server exception text or stack traces into client errors.
export function rejectAmpException(endpoint: string, value: unknown): void {
  if (!value || typeof value !== "object" || Array.isArray(value)) return;
  const row = value as Record<string, unknown>;
  if (typeof row.Title === "string" && typeof row.Message === "string"
      && (typeof row.StackTrace === "string" || row.StackTrace === null)) {
    throw new Error("AMP returned an exception on " + endpoint);
  }
}

// Explicit contracts for public client operations; unknown endpoints must still return JSON.
const voidEndpoints = new Set(["Core/Stop", "Core/Kill", "Core/SendConsoleMessage", "Core/Logout"]);
const actionEndpoints = new Set(["Core/Start", "Core/Restart", "Core/SetConfig", "Core/SetTriggerEnabled", "Core/UpdateApplication", "FileManagerPlugin/ExtractArchive", "FileManagerPlugin/TrashFile", "ADSModule/CreateInstance", "FileManagerPlugin/WriteFileChunk", "FileManagerPlugin/CreateDirectory", "FileManagerPlugin/TrashDirectory", "FileManagerPlugin/RenameDirectory", "FileManagerPlugin/RenameFile", "FileManagerPlugin/ReadFileChunk"]);
export function validateAmpResponse(endpoint: string, value: unknown): void {
  if (value === undefined || value === null) {
    if (voidEndpoints.has(endpoint)) return;
    throw new Error(`Missing AMP response on ${endpoint}`);
  }
  if (endpoint === "Core/SetConfigs") {
    // Declared return type is Boolean; `false` is a failure whether bare or wrapped in Result/result.
    const outcome = ampResponsePayload(value);
    if (outcome === false) throw new Error("AMP configuration update failed");
    if (typeof value === "boolean") return;
  }
  if (typeof value !== "object") throw new Error(`Invalid AMP response type on ${endpoint}`);
  rejectAmpException(endpoint, value);
  const object = value as Record<string, unknown>;
  rejectAmpException(endpoint, object.Result);
  rejectAmpException(endpoint, object.result);
  if (actionEndpoints.has(endpoint) && !(endpoint === "FileManagerPlugin/ReadFileChunk" && typeof object.Base64Data === "string" && Number.isSafeInteger(object.BytesRead))) {
    const status = object.Status ?? object.Success ?? object.success;
    if (typeof status !== "boolean") throw new Error(`Missing boolean ActionResult status on ${endpoint}`);
  }
  if (endpoint === "Core/GetStatus") {
    const body = ampResponsePayload<Record<string, unknown>>(object);
    const state = body.State ?? body.AppState ?? body.state ?? body.appState;
    if ((typeof state !== "string" && typeof state !== "number") || (typeof state === "number" && !Number.isInteger(state))) throw new Error("Invalid or missing AMP lifecycle state");
    const numeric = typeof state === "number" ? state : /^-?\d+$/.test(state.trim()) ? Number(state) : undefined;
    if (numeric !== undefined) { if (!Object.hasOwn(NUMERIC_APP_STATE_MAP, numeric)) throw new Error("Unknown AMP lifecycle state"); }
    else if (![...VALID_AMP_APP_STATES.map(value => value.toLowerCase()), "maintenance", "running", "online"].includes(String(state).trim().toLowerCase())) throw new Error("Unknown AMP lifecycle state");
  }
  if (endpoint === "FileManagerPlugin/ReadFileChunk") {
    const body = ampResponsePayload(object);
    const data = typeof body === "string" ? body : (body as Record<string, unknown>)?.Base64Data ?? (body as Record<string, unknown>)?.Data ?? (body as Record<string, unknown>)?.base64Data;
    if (typeof data !== "string" || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(data)) throw new Error("Invalid AMP chunk payload");
    if (typeof body === "object" && body !== null) {
      const bytes = (body as Record<string, unknown>).BytesRead ?? (body as Record<string, unknown>).bytesRead;
      if (bytes !== undefined && (!Number.isSafeInteger(bytes) || bytes !== Buffer.from(data, "base64").length)) throw new Error("Invalid AMP chunk byte count");
    }
  }
  if (["FileManagerPlugin/GetDirectoryListing", "ADSModule/GetInstances"].includes(endpoint)) {
    const body = ampResponsePayload(object);
    if (!Array.isArray(body)) throw new Error(`Expected AMP result array on ${endpoint}`);
    if (endpoint === "FileManagerPlugin/GetDirectoryListing") for (const entry of body) {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) throw new Error("Invalid AMP directory entry");
      const name = entry.Filename ?? entry.filename ?? entry.Name, directory = entry.IsDirectory ?? entry.isDirectory;
      const size = entry.SizeBytes ?? entry.sizeBytes ?? entry.Size;
      if (typeof name !== "string" || !name || typeof directory !== "boolean" || (!directory && (!Number.isSafeInteger(size) || size < 0))) throw new Error("Invalid AMP directory entry fields");
    }
  }
}
