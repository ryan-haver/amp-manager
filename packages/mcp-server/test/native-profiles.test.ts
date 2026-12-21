import { expect, it } from "vitest";
import { AMP_OPERATIONS, AmpClient, ampOperationInfo } from "@amp-manager/amp-client";
import { ActionLedger } from "@amp-manager/orchestrator";
import { controllerCases, minecraftCases, paramsFor, specCases } from "../../amp-client/test/native-fixtures.js";
import { startNativePeer } from "../../amp-client/test/native-peer.js";
import { AmpMcpDispatcher } from "../src/index.js";
import { nativePolicy } from "../src/native-policy.js";

// Use actual requests to a loopback fixture. Preview, missing grants, missing
// confirmations and client-only decisions must never reach the HTTP peer.
const enabled = AMP_OPERATIONS.filter(name => nativePolicy(name).access !== "client");
const fixtureSession = "isolated-local-profile";
const profiles = [
  { contract: "bundled", methods: specCases, expected: { read: 12, restricted: 51, write: 124, client: 42 } },
  { contract: "2026-12-12", methods: controllerCases, expected: { read: 12, restricted: 46, write: 108, client: 40 } },
  { contract: "2026-12-13", methods: minecraftCases, expected: { read: 6, restricted: 41, write: 80, client: 33 } },
] as const;

for (const { contract, methods, expected } of profiles) {
  it.each(["bearer", "legacy-body"] as const)(contract + " applies every MCP decision over %s HTTP",
    { timeout: 90_000 }, async sessionTransport => {
      const peer = await startNativePeer("bare", methods.map(m => ({ operation: m.operation, returns: m.ReturnTypeName })));
      try {
        const ampClient = new AmpClient({ baseUrl: peer.baseUrl, sessionId: fixtureSession, sessionTransport });
        const allowed = new ActionLedger(), defaults = new ActionLedger();
        const granted = new AmpMcpDispatcher({ nativeOperations: enabled, ampClient, actionLedger: allowed });
        const standard = new AmpMcpDispatcher({ nativeOperations: [], ampClient, actionLedger: defaults });
        const totals = { read: 0, restricted: 0, write: 0, client: 0 };
        const unique = new Set<string>();
        const bearer = sessionTransport === "bearer";
        for (const { operation, Parameters } of methods) {
          unique.add(operation);
          const info = ampOperationInfo(operation);
          const { access } = nativePolicy(info.operation);
          totals[access]++;
          const routed = info.acceptsInstanceId && contract !== "2026-12-12";
          const parameters = paramsFor(Parameters, bearer);
          const clientFields = ["ADSModule/ApplyTemplate", "ADSModule/DeployTemplate", "Core/CreateUser"].includes(operation);
          if (clientFields) {
            delete parameters.Secret;
            delete parameters.NewPassword;
            delete parameters.OIDCSub;
          }
          if (operation === "ADSModule/CreateInstance") Object.assign(parameters, { AdminUsername: null, AdminPassword: null });
          const request = { operation, contract, parameters, ...(routed ? { instanceId: "fixture" } : {}) };
          const before = peer.calls.length;
          const prior = allowed.getHistory().length;
          if (clientFields && Parameters.some(p => ["Secret", "NewPassword", "OIDCSub"].includes(p.Name))) {
            const privateRequest = { ...request, parameters: paramsFor(Parameters) };
            const preview = await granted.callTool("amp_api_call", privateRequest);
            expect(preview, operation).toMatchObject({ ok: true, data: { permission: "client-only" } });
            const result = await granted.callTool("amp_api_call", { ...privateRequest, confirm: operation, dryRun: false });
            expect(result.ok, operation).toBe(false);
            expect(result.summary).toContain("trusted TypeScript client");
          }
          const preview = await granted.callTool<Record<string, unknown>>("amp_api_call", request);
          expect(preview.ok, operation + " " + preview.summary).toBe(true);
          expect(preview).toMatchObject({ dryRun: true, data: { operation, contract, access,
            route: routed ? "instance" : "controller", permission: access === "client" ? "client-only" : "enabled" } });
          const execute = { ...request, dryRun: false, ...(access === "write" ? { confirm: operation } : {}) };
          if (access === "write" || access === "restricted") {
            const withoutGrant = await standard.callTool("amp_api_call", execute);
            expect(withoutGrant.ok, operation).toBe(false);
            expect(withoutGrant.summary).toContain("grant");
          }
          if (access === "write") {
            const unsigned = await granted.callTool("amp_api_call", { ...request, dryRun: false });
            expect(unsigned.ok, operation).toBe(false);
            expect(unsigned.summary).toContain("Confirm");
          }
          expect(peer.calls.length, operation).toBe(before);
          expect(allowed.getHistory()).toHaveLength(prior);
          const response = await (access === "read" ? standard : granted).callTool("amp_api_call", execute);
          expect(JSON.stringify([preview, response])).not.toContain(fixtureSession);
          if (access === "client") {
            expect(response.ok, operation).toBe(false);
            expect(response.summary).toContain("trusted TypeScript client");
            expect(peer.calls.length, operation).toBe(before);
            expect(allowed.getHistory()).toHaveLength(prior);
            continue;
          }
          expect(response.ok, operation + " " + response.summary).toBe(true);
          expect(response).toMatchObject({ dryRun: false, data: { operation, contract, access } });
          const path = routed ? "/API/ADSModule/Servers/fixture/API/" : "/API/";
          const wire = peer.calls.slice(before);
          const steps = preview.data.requiresStopped ? ["Core/GetStatus", operation] : [operation];
          expect(wire.map(call => call.path), operation).toEqual(steps.map(step => path + step));
          for (const call of wire) {
            expect(call.authorization, operation).toBe(bearer ? "Bearer " + fixtureSession : undefined);
            const fields = call.operation === operation ? { ...parameters } : {};
            if (call.operation === "ADSModule/CreateInstance") {
              Object.assign(fields, { AdminUsername: expect.stringMatching(/^amp[a-f\d]{12}$/),
                AdminPassword: expect.stringMatching(/^[\w-]{32}!aA1$/) });
              expect(JSON.stringify([preview, response])).not.toContain(String(call.body.AdminPassword));
            }
            expect(call.body, operation).toEqual(bearer ? fields : { ...fields, SESSIONID: fixtureSession });
          }
          expect(allowed.getHistory()).toHaveLength(prior + Number(access === "write"));
          if (access === "write") expect(response.actionId, operation).toBeTruthy();
        }
        expect(totals).toEqual(expected);
        expect(unique.size).toBe(methods.length);
        expect(defaults.getHistory()).toEqual([]);
        expect(allowed.getHistory().every(item => item.status === "success" && !("parameters" in (item.details ?? {})))).toBe(true);
        expect(JSON.stringify(allowed.getHistory())).not.toContain(fixtureSession);
      } finally { await peer.close(); }
    });
}
