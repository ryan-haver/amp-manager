import { Ajv } from "ajv";
import { expect, it, vi } from "vitest";
import { ampParameterSchema, prepareAmpOperation } from "../src/index.js";
import * as operations from "../src/operations.js";
import { decodeAmpOperation } from "../src/native-response.js";
import { validateAmpResponse } from "../src/response-contract.js";
import { controllerCases, minecraftCases, paramsFor, specCases } from "./native-fixtures.js";

for (const [profile, methods] of [
  ["bundled", specCases], ["2026-12-12", controllerCases], ["2026-12-13", minecraftCases],
] as const) {
  it("publishes independent JSON schemas for every " + profile + " method", () => {
    const validator = new Ajv({ strict: false });
    for (const { operation, Parameters } of methods) {
      const schema = ampParameterSchema(operation, profile);
      expect(Object.keys(schema.properties), operation).toEqual(Parameters.map(p => p.Name));
      expect(schema.required, operation).toEqual(Parameters.filter(p => !p.Optional).map(p => p.Name));
      const validate = validator.compile(schema);
      const values = paramsFor(Parameters);
      expect(validate(values), operation).toBe(true);
      expect(validate(paramsFor(Parameters, true)), operation).toBe(true);
      expect(validate({ ...values, unknown: 1 }), operation).toBe(false);
      for (const param of Parameters) {
        const field = schema.properties[param.Name];
        if (param.ParamEnumValues) expect(field.enum).toEqual(Object.values(param.ParamEnumValues));
        if (param.TypeName.startsWith("Nullable<")) expect(validate({ ...values, [param.Name]: null })).toBe(true);
        if (operation.startsWith("FileManagerPlugin/")) {
          if (param.Name === "Data") expect(field.contentEncoding).toBe("base64");
          if (["Position", "Offset", "Length", "ChunkSize"].includes(param.Name)) {
            expect(validate({ ...values, [param.Name]: -1 }), operation).toBe(false);
          }
        }
      }
      // Embedders may tailor descriptions and constraints on their local copy.
      schema.required.push("fixture");
      for (const field of Object.values(schema.properties)) field.type = "fixture";
      const fresh = ampParameterSchema(operation, profile);
      expect(fresh.required).not.toContain("fixture");
      expect(Object.values(fresh.properties).some(f => f.type === "fixture")).toBe(false);
    }
  });
}

it("rejects unrecognized future types during both schema publication and use", () => {
  const name = "Core/GetStatus";
  const info = { ...operations.ampOperationInfo(name), returns: "FutureResult",
    parameters: [{ name: "X", type: "FutureType", optional: false }] };
  const lookup = vi.spyOn(operations, "ampOperationInfo").mockReturnValue(info);
  try {
    expect(() => ampParameterSchema(name)).toThrow("No JSON Schema mapping");
    expect(() => prepareAmpOperation(name, { X: 7 })).toThrow("Unsupported AMP parameter type");
    expect(() => decodeAmpOperation(info, { State: 0 })).toThrow("Unsupported AMP response type");
  } finally { lookup.mockRestore(); }
  // @ts-expect-error JavaScript hosts can still supply a profile absent from the TypeScript union.
  expect(() => ampParameterSchema(name, "latest")).toThrow("Unknown AMP contract profile");
});

it("preserves optional fields in each copy of an instance creation schema", () => {
  const op = "ADSModule/CreateInstance";
  const schema = ampParameterSchema(op);
  const validator = new Ajv({ strict: false }).compile(schema);
  const required = paramsFor(specCases.find(row => row.operation === op)!.Parameters, true);
  expect(validator({ ...required, AdminUsername: null, AdminPassword: null })).toBe(true);
  for (const value of ["", "  ", null]) {
    expect(validator({ ...required, AdminUsername: value })).toBe(false);
    expect(validator({ ...required, AdminPassword: value })).toBe(false);
  }
});

it("bounds container size, depth and serialized bytes before dispatch", () => {
  const prepare = (x: unknown) => prepareAmpOperation("Core/GetStatus", x);
  expect(() => prepare([])).toThrow("parameter object");
  expect(() => prepare({ input: new (class Item {})() })).toThrow("plain JSON");
  expect(() => prepare({ input: Array(100_001).fill(0) })).toThrow("collection size");
  expect(() => prepare({ input: Array(100_000).fill(0) })).toThrow("structure limit");
  expect(() => prepare({ input: undefined })).toThrow("JSON data");
  const limit = 32 * 1024 * 1024;
  expect(() => prepare({ field: "x".repeat(limit) })).toThrow("parameter size");
  expect(() => prepare({ a: "x".repeat(limit - 1), second: 1 })).toThrow("parameter size");
  // Escaping control characters can push an otherwise bounded JSON document over the byte limit.
  expect(() => prepare({ data: "\u0001".repeat(Math.ceil(limit / 6)) })).toThrow("parameter size");
});

it("rejects an incomplete URL and invalid chunk encodings locally", () => {
  expect(() => prepareAmpOperation("FileManagerPlugin/DownloadFileFromURL",
    { Source: "https://", TargetDirectory: "staging" })).toThrow("Invalid");
  for (const Data of ["abc", "????", "abcd===="]) {
    expect(() => prepareAmpOperation("FileManagerPlugin/AppendFileChunk", { Filename: "f", Data, Delete: false }))
      .toThrow("base64");
  }
});

it("decodes the supported chunk envelopes and rejects a non-string reason", () => {
  const info = operations.ampOperationInfo("FileManagerPlugin/ReadFileChunk");
  const data = "YQ==";
  expect(decodeAmpOperation(info, { Base64Data: data, BytesRead: 1 })).toEqual({ Status: true, Result: data });
  for (const key of ["Base64Data", "Data", "base64Data"]) {
    const result = { [key]: data, bytesRead: 1 };
    expect(decodeAmpOperation(info, { Success: true, result })).toMatchObject({ Status: true, Result: data });
    expect(() => decodeAmpOperation(info, { Status: true, Result: { ...result, bytesRead: 0 } })).toThrow("byte count");
  }
  expect(() => decodeAmpOperation(info, { Status: true, Result: data, Reason: 1 })).toThrow("Invalid");
  expect(() => decodeAmpOperation(info, { Status: true, Result: "!" })).toThrow("chunk payload");
});

it("keeps the declared authentication requirement shapes and refuses a missing session", () => {
  const requirements = operations.ampOperationInfo("Core/GetAuthenticationRequirements");
  const values = [1, "Test", { Category: "test" }];
  expect(decodeAmpOperation(requirements, values)).toEqual(values);
  expect(() => decodeAmpOperation(requirements, [false])).toThrow("Invalid");
  const login = operations.ampOperationInfo("Core/Login");
  for (const reply of [{}, { sessionId: "" }, { SessionID: 1 }]) {
    expect(() => decodeAmpOperation(login, reply)).toThrow("Invalid");
  }
});

it("rejects malformed directory metadata and fractional application states", () => {
  for (const entry of [null, [], {}, { Name: "file", isDirectory: false, Size: -1 }]) {
    expect(() => validateAmpResponse("FileManagerPlugin/GetDirectoryListing", [entry])).toThrow("directory");
  }
  for (const state of [20.5, false, [], null]) {
    expect(() => validateAmpResponse("Core/GetStatus", { appState: state })).toThrow("lifecycle");
  }
});
