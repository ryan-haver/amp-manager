import { expect, it } from "vitest";
import { AmpClient } from "../src/index.js";
import { controllerCases, minecraftCases, paramsFor, prelogin, resultFor, specCases } from "./native-fixtures.js";
import { startNativePeer } from "./native-peer.js";

// Each surface has its own signature table, including the legacy native
// backup helpers on the default client. Use a real loopback HTTP socket for
// every encoding, without opening an external connection.
const variants = (["bearer", "legacy-body"] as const).flatMap(sessionTransport =>
  (["bare", "wrapped"] as const).flatMap(envelope => [true, false].map(requiredOnly => ({
    sessionTransport, envelope, requiredOnly, fields: requiredOnly ? "required fields" : "all fields",
  }))));
for (const [profile, declarations, total] of [
  ["bundled", specCases, 229], ["2026-12-12", controllerCases, 206], ["2026-12-13", minecraftCases, 160],
] as const) {
  it.each(variants)("round-trips " + profile + " ($fields, $sessionTransport, $envelope response)", { timeout: 60_000 },
    async ({ sessionTransport, envelope, requiredOnly }) => {
      const methods = declarations.map(({ operation, ReturnTypeName, Parameters }) => ({
        operation, parameters: paramsFor(Parameters, requiredOnly), returns: ReturnTypeName,
      }));
      const peer = await startNativePeer(envelope, methods);
      try {
        for (const { operation, parameters, returns } of methods) {
          const client = new AmpClient({ baseUrl: peer.baseUrl, sessionId: "local-test", sessionTransport });
          const result = await client.executeOperation(operation, parameters, undefined, profile);
          const expected = operation === "Core/GetStatus" && envelope === "bare"
            ? { State: "Stopped" } : resultFor(operation, returns);
          expect(result, operation).toEqual(expected);
          expect(peer.calls.at(-1), operation).toEqual({
            operation, path: "/API/" + operation,
            authorization: !prelogin.has(operation) && sessionTransport === "bearer" ? "Bearer local-test" : undefined,
            body: !prelogin.has(operation) && sessionTransport === "legacy-body" ? { ...parameters, SESSIONID: "local-test" } : parameters,
          });
        }
        expect(peer.calls.map(row => row.operation)).toEqual(declarations.map(row => row.operation));
        expect(peer.calls).toHaveLength(total);
        expect(new Set(peer.calls.map(row => row.operation)).size).toBe(total);
      } finally { await peer.close(); }
    });
}
