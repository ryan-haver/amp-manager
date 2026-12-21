import { ampOperationInfo, isInstanceAdminField, type AmpContractProfile } from "./operations.js";
import { AMP_GUID, AMP_TIMESTAMP } from "./native-request.js";

type Schema = Record<string, unknown>;
const int32 = { type: "integer", minimum: -2147483648, maximum: 2147483647 };
const itemLimit = 100_000;

/** The provider declares some inner classes by name only. Keep these open objects in the schema. */
function typeSchema(type: string): Schema {
  if (type.startsWith("Nullable<")) return { anyOf: [typeSchema(type.slice(9, -1)), { type: "null" }] };
  switch (type) {
    case "String": return { type: "string" };
    case "Guid": return { type: "string", pattern: AMP_GUID.source };
    case "Boolean": return { type: "boolean" };
    case "Int32": case "ContainerMemoryPolicy": return { ...int32 };
    case "Int64": return { type: "integer", minimum: Number.MIN_SAFE_INTEGER, maximum: Number.MAX_SAFE_INTEGER };
    case "Single": return { type: "number", minimum: -3.4028234663852886e38, maximum: 3.4028234663852886e38 };
    case "DateTime": return { type: "string", pattern: AMP_TIMESTAMP.source, description: "ISO date and time" };
    case "IPAddress": return { type: "string", minLength: 2, description: "IPv4 or IPv6 address" };
    case "Uri": return { type: "string", pattern: "^[Hh][Tt][Tt][Pp][Ss]?://", description: "HTTP(S) URL without embedded credentials" };
    case "String[]": case "List<String>": return { type: "array", items: { type: "string" }, maxItems: itemLimit };
    case "List<FolderUploadFile>": return { type: "array", items: typeSchema("FolderUploadFile"), minItems: 1, maxItems: itemLimit };
    case "Int32[]": return { type: "array", items: { ...int32 }, maxItems: itemLimit };
    case "Dictionary<String, String>": return { type: "object", additionalProperties: { type: "string" } };
    case "Dictionary<String, Int32>": return { type: "object", additionalProperties: { ...int32 } };
    case "FolderUploadFile": return {
      type: "object", additionalProperties: false, required: ["RelativePath", "Base64Data"],
      properties: {
        RelativePath: { type: "string", minLength: 1, description: "Path below TargetDirectory using forward slashes." },
        Base64Data: { type: "string", contentEncoding: "base64" },
      },
    };
    case "JObject": case "LocalAMPInstance": case "InstanceDatastore": case "DeploymentTemplate":
      return { type: "object", description: type + " JSON object. The export does not specify its fields." };
    default: throw new Error("No JSON Schema mapping for AMP type " + type);
  }
}

/** Returns a fresh structural schema. Runtime validation also checks paths, URLs, depth and byte limits. */
export function ampParameterSchema(operation: string, contract: AmpContractProfile = "bundled") {
  const info = ampOperationInfo(operation, contract);
  const properties: Record<string, Schema> = {};
  for (const param of info.parameters) {
    const { name, type, values } = param;
    const field: Schema = values
      ? { type: "integer", enum: Object.values(values), description: Object.entries(values).map(([k, v]) => k + " = " + v).join(", ") }
      : typeSchema(type);
    if (param.description) field.description = [param.description, field.description].filter(Boolean).join(" ");
    if (info.module === "FileManagerPlugin") {
      if (["Position", "Offset", "Length", "ChunkSize"].includes(name)) field.minimum = 0;
      if (name === "Data") field.contentEncoding = "base64";
    }
    properties[name] = isInstanceAdminField(info.operation, name)
      ? { anyOf: [{ ...field, minLength: 1, pattern: "\\S" }, { type: "null" }],
          description: "Set both administrator fields to null for generated, discarded credentials. Use the trusted SDK for a custom pair." }
      : field;
  }
  return {
    type: "object" as const, properties, additionalProperties: false,
    ...(operation === "ADSModule/CreateInstance" && { oneOf: ["string", "null"].map(type => ({
      properties: { AdminUsername: { type }, AdminPassword: { type } },
    })) }),
    required: info.parameters.filter(param => !param.optional).map(param => param.name),
  };
}
