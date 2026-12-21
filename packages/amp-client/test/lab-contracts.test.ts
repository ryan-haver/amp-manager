import { createHash } from "node:crypto";
import { afterEach, expect, it, vi } from "vitest";
import { AmpApiError } from "@amp-manager/amp-client";
import { controllerSpec, spec } from "./native-fixtures.js";

const modulePath = "../../../scripts/lib/amp-contracts.mjs";
const evidence = "../../../scripts/lib/amp-evidence.mjs";
const { compareAmpContracts, compareControllerExecution, reviewControllerReports } = await import(modulePath);
const { createEvidence, failureCode } = await import(evidence);

afterEach(() => {
  vi.doUnmock("../dist/index.js");
  vi.resetModules();
});

it("prevents a future binding lookup from reaching the network in the offline comparison", async () => {
  let request: (() => Promise<unknown>) | undefined;
  vi.resetModules();
  vi.doMock("../dist/index.js", async original => {
    const sdk = await original<typeof import("../dist/index.js")>();
    return { ...sdk, AmpClient: class extends sdk.AmpClient {
      constructor(options: ConstructorParameters<typeof sdk.AmpClient>[0]) {
        super(options);
        request = () => options.fetchImpl!("http://offline.invalid");
      }
    } };
  });
  const { compareAmpContracts: compare } = await import(modulePath);
  expect(compare(spec).missing).toEqual([]);
  expect(request).toBeDefined();
  await expect(request!()).rejects.toThrow("Unexpected network call");
});

const method = { ReturnTypeName: "String", Parameters: [] };
const field = { Name: "one", Optional: false, TypeName: "String" };
it("rejects incomplete specs and ambiguous enum declarations before comparing the local binding", () => {
  for (const value of [[], null, "text"]) expect(() => compareAmpContracts(value)).toThrow("Invalid AMP specification");
  for (const value of [{ "a-b": {} }, { Core: null }]) {
    expect(() => compareAmpContracts(value)).toThrow("Invalid AMP module");
  }
  for (const shape of [null, {}, { ...method, ReturnTypeName: " " }, { ...method, IsComplexType: 1 }, { ...method, Parameters: {} }]) {
    expect(() => compareAmpContracts({ Core: { A: shape } })).toThrow("Invalid AMP method");
  }
  for (const Parameters of [[null], [field, field], [{ ...field, Optional: 1 }], [{ ...field, TypeName: " " }],
    [{ ...field, ParamEnumValues: [] }], [{ ...field, ParamEnumValues: { one: 1.5 } }]]) {
    expect(() => compareAmpContracts({ Core: { A: { ...method, Parameters } } })).toThrow("Invalid parameter declaration for Core/A");
  }
  expect(() => compareAmpContracts({ Core: {} })).toThrow("contains no operations");
  const copy = structuredClone(spec);
  const param = copy.Core.Login.Parameters[0];
  param.ParamEnumValues = { added: 1 };
  expect(compareAmpContracts(copy).differences["Core/Login"]).toContain(param.Name + " changed enum");
});

const pinned = { scope: "controller", version: "2.8.0.8", asOf: "2026-12-12", successful: [], declined: [],
  specSha256: createHash("sha256").update(JSON.stringify(controllerSpec)).digest("hex") };

it("keeps execution bound to a single dated catalog with mutually exclusive outcomes", () => {
  for (const change of [{ version: "1" }, { asOf: "today" }, { scope: "minecraft" }, { specSha256: "f".repeat(64) },
    { successful: null }, { declined: "x" }]) {
    expect(() => compareControllerExecution(controllerSpec, { ...pinned, ...change })).toThrow("pinned snapshot");
  }
  for (const declined of [["Other/New"], ["Core/Login"], ["Core/Logout", "Core/Logout"]]) {
    expect(() => compareControllerExecution(controllerSpec, { ...pinned, successful: ["Core/Login"], declined }))
      .toThrow("conflicting live outcome");
  }
});

it("separates skipped calls from failed calls and blocks a skipped success", async () => {
  const scope = "controller";
  const client = { readPublic: async (name: string) => name === "Core/GetModuleInfo"
    ? { ModuleName: "ADS", AMPVersion: pinned.version } : controllerSpec };
  const { check, report, catalog, finish } = createEvidence();
  const ok = async () => true;
  await check(scope, "Core/Login", ok);
  await catalog(client, { public: true }, scope);
  const skip = { scope, operation: "Core/GetTasks", skipped: true };
  report.checks.push(skip, { scope, operation: "Core/GetStatus", ok: false });
  await check(scope, "Core/Logout", ok);
  report.mode = "authenticated";
  const review = () => reviewControllerReports([finish()], compareAmpContracts(controllerSpec),
    compareControllerExecution(controllerSpec, pinned));
  expect(review()).toMatchObject({ succeeded: 4, failed: ["Core/GetStatus"], skipped: ["Core/GetTasks"] });
  Object.assign(skip, { ok: true });
  expect(review).toThrow("Expected a signed-in");
});

it("reports only fixed failure labels for malformed login and creation replies", () => {
  for (const label of [
    "additional-factor-required", "account-update-required", "account-unavailable", "login-credentials-not-accepted",
  ]) expect(failureCode(new AmpApiError("AMP operation failed on Core/Login", "Core/Login", 200, { loginFailure: label }))).toBe(label);
  expect(failureCode(new AmpApiError("AMP operation failed on Core/Login", "Core/Login", 200, { loginFailure: "login-private/123" })))
    .toBe("unexpected-login-response");
  expect(failureCode(new AmpApiError("private", "Core/Login", 429))).toBe("login-rate-limited");
  expect(failureCode(new AmpApiError("private", "Core/Login", 200))).toBe("unexpected-login-response");
  expect(failureCode(new AmpApiError("private", "Core/Login", 502))).toBe("http-502");
  const create = "ADSModule/CreateInstanceFromSpec";
  expect(failureCode(new AmpApiError("Invalid JSON", create, 200))).toBe("creation-response-unconfirmed");
  expect(failureCode(new AmpApiError("private", create, 200, { creationFailure: "creation-private/123" })))
    .toBe("amp-response-rejected");
});

it("refuses to certify incomplete metadata, missing methods or a drifted bundled binding", async () => {
  const info = { ModuleName: "ADS", AMPVersion: 2 };
  const run = (moduleInfo: object, methods: object) => {
    const { catalog, report } = createEvidence();
    report.mode = "preview";
    report.requireFullCatalog = true;
    const client = { readPublic: async (op: string) => op === "Core/GetModuleInfo" ? moduleInfo : methods };
    return { run: catalog(client, { public: true, signatures: true }, "controller"), report };
  };
  await expect(run({}, spec).run).rejects.toThrow("invalid-module-info");
  await expect(run(info, {}).run).rejects.toThrow("invalid-method-catalog");
  const drift = structuredClone(spec);
  drift.Core.GetAPISpec.ReturnTypeName = "untrusted/value";
  const changed = run(info, drift);
  await expect(changed.run).rejects.toThrow("incomplete-bundled-catalog");
  expect(changed.report.catalogs.controller.signatures["Core/GetAPISpec"][0]).toBe("unknown");
  expect(changed.report.catalogs.controller.version).toBeUndefined();
  expect(JSON.stringify(changed.report)).not.toContain("untrusted");
});
