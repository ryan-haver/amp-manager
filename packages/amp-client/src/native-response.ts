import { AMP_GUID } from "./native-request.js";
import type { AmpJsonObject, AmpOperationInfo } from "./operations.js";
import { ampResponsePayload, rejectAmpException, validateAmpResponse } from "./response-contract.js";

const record = (value: unknown): value is AmpJsonObject => value !== null && typeof value === "object" && !Array.isArray(value);

function valid(type: string, value: unknown): boolean {
  if (type === "Void") return value == null || value === true || (record(value)
    && (!Object.keys(value).length || (value.Status ?? value.Success ?? value.success) === true));
  if (value === undefined || value === null) return false;
  if (type === "String") return typeof value === "string";
  if (type === "Boolean") return typeof value === "boolean";
  if (type === "Guid") return typeof value === "string" && AMP_GUID.test(value);
  if (type === "Object" || type === "JSONRawResponse") return true;
  const list = /^(?:IEnumerable|IList|List)<(.+)>$/.exec(type);
  if (list) return Array.isArray(value) && value.every(item => valid(list[1], item));
  const dict = /^I?Dictionary<(Guid|String), (.+)>$/.exec(type);
  if (dict) return record(value) && Object.entries(value).every(([key, item]) =>
    (dict[1] !== "Guid" || AMP_GUID.test(key)) && valid(dict[2], item));
  switch (type) {
    case "AuthRoleSummary": case "RunningTask": case "JObject": case "SimpleUser": case "Task":
    case "UserInfo": case "IAuditLogEntry": case "ListeningPortSummary": case "ProvisionSettingInfo":
    case "UserInfoSummary": case "WebauthnCredentialSummary": case "IPermissionsTreeNode": case "TwoFactorSetupInfo":
      return record(value);
    case "PagedRecords<JObject>":
      return record(value) && Array.isArray(value.Records) && value.Records.every(record)
        && (value.TotalCount === undefined || (Number.isSafeInteger(value.TotalCount) && Number(value.TotalCount) >= value.Records.length));
    // The snapshot describes the collection but not the representation of this enum/class.
    case "AuthenticationRequirement": return record(value) || typeof value === "string" || Number.isSafeInteger(value);
    default: throw new Error("Unsupported AMP response type " + type);
  }
}

function unwrap(value: unknown, type: string): unknown {
  if (record(value) && (Object.keys(value).length === 1 ||
      typeof (value.Status ?? value.Success ?? value.success) === "boolean")) {
    const key = Object.hasOwn(value, "Result") ? "Result" : Object.hasOwn(value, "result") ? "result" : undefined;
    if (key) {
      // A nested dictionary can satisfy both shapes. Prefer a well-formed envelope,
      // while preserving a key such as { result: "name" } in a string dictionary.
      if (/^I?Dictionary</.test(type) && !valid(type, value[key])) return value;
      return value[key];
    }
  }
  return value;
}

/** Normalize supported wire envelopes. A boolean permission denial is valid data, a failed write is not. */
export function decodeAmpOperation(info: AmpOperationInfo, body: unknown): unknown {
  const { operation, returns } = info;
  rejectAmpException(operation, body);
  const fail = (): never => { throw new Error("Invalid " + returns + " response on " + operation); };
  // A local ADS controller on 2.8.0.8 can explicitly return JSON null when
  // there is no fitness sample. An empty response still fails validation.
  if (operation === "ADSModule/GetProvisionFitness" && body === null) return null;
  // The in-game player read is nullable only on a bare JSON null.
  if (operation === "Core/GetUserInfo" && body === null) return null;
  const wrapped = ["Core/GetStatus", "Core/SetConfigs", "ADSModule/GetInstances", "FileManagerPlugin/GetDirectoryListing"].includes(operation);
  if (wrapped || operation === "FileManagerPlugin/ReadFileChunk") validateAmpResponse(operation, body);
  if (returns === "ActionResult" || returns.startsWith("ActionResult<")) {
    if (!record(body)) return fail();
    if (operation === "FileManagerPlugin/ReadFileChunk" && ampResponsePayload(body) === body && typeof body.Base64Data === "string") {
      return { Status: true, Result: body.Base64Data };
    }
    if ((body.Status ?? body.Success ?? body.success) !== true) return fail();
    if (body.Reason != null && typeof body.Reason !== "string") return fail();
    const result: AmpJsonObject = { ...body, Status: true };
    if (returns !== "ActionResult") {
      let payload = body.Result ?? body.result;
      if (operation === "FileManagerPlugin/ReadFileChunk" && record(payload)) payload = payload.Base64Data ?? payload.Data ?? payload.base64Data;
      rejectAmpException(operation, payload);
      if (!valid(returns.slice(13, -1), payload)) return fail();
      result.Result = payload;
    }
    return result;
  }
  // A login can carry a result code alongside the session and success flag.
  // In that shape "result" is data, and the session belongs to the whole object.
  const loginWithSession = (operation === "Core/Login" || operation === "Core/OIDCLogin") && record(body)
    && typeof (body.sessionID ?? body.sessionId ?? body.SessionID) === "string";
  const value = loginWithSession ? body : wrapped ? ampResponsePayload(body) : unwrap(body, returns);
  // On the 2.8.0.10 Minecraft manager a synthetic, unknown player produced
  // a bare JSON null. Neither an absent body nor a null envelope qualifies.
  if (operation === "AnalyticsPlugin/GetUserDetails" && returns === "Object" && value == null) {
    if (body === null) return null;
    const kind = body === undefined ? "empty body" : "null payload";
    throw new Error("Invalid Object response on " + operation + " (" + kind + ")");
  }
  if (value !== body) rejectAmpException(operation, value);
  if (!valid(returns, value)) return fail();
  if (returns === "Void") return undefined;
  if (operation === "Core/Login" && (!record(value) || typeof (value.sessionID ?? value.SessionID ?? value.sessionId) !== "string"
    || !(value.sessionID ?? value.SessionID ?? value.sessionId))) return fail();
  return value;
}
