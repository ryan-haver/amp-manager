import { describe, expect, it } from "vitest";
import { AmpApiError, type AmpClient } from "../src/index.js";
import { json, stubClient, text, type RecordedCall } from "./review-helpers.js";

const backup = (client: AmpClient) =>
  client.takeBackup({ title: "End of session backup", description: "nightly", instanceId: "srv" });

describe("review #9.1: session-expiry detection never replays a successful call", () => {
  it.each([
    [
      "TakeBackup result echoing a title that contains 'session'",
      "LocalFileBackupPlugin/TakeBackup",
      (call: RecordedCall) => json({ Status: true, Title: call.body.Title }),
      backup,
    ],
    [
      "Core/Start result whose message mentions 'unauthorized'",
      "Core/Start",
      () => json({ Status: true, Message: "3 unauthorized mods removed" }),
      (client: AmpClient) => client.startInstance("srv"),
    ],
    [
      "Core/GetStatus payload with a title that contains 'session'",
      "Core/GetStatus",
      () => json({ State: 20, Title: "Gaming Session 4" }),
      (client: AmpClient) => client.getStatus("srv"),
    ],
  ])("sends %s exactly once and succeeds", async (_name, endpoint, respond, run) => {
    const { client, count, logins } = stubClient(respond);
    await expect(run(client)).resolves.toBeDefined();
    expect(count(endpoint)).toBe(1);
    expect(logins()).toBe(0);
    expect(client.getSessionId()).toBe("stale");
  });

  it("does not replay a failed ActionResult whose reason mentions an unauthorized session", async () => {
    const { client, count, logins } = stubClient(() =>
      json({ Status: false, Reason: "Unauthorized access: session expired" })
    );
    const err = await backup(client).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AmpApiError);
    expect((err as AmpApiError).message).toBe("AMP operation failed on LocalFileBackupPlugin/TakeBackup");
    expect((err as AmpApiError).message).not.toContain("Unauthorized access");
    expect(count("LocalFileBackupPlugin/TakeBackup")).toBe(1);
    expect(logins()).toBe(0);
  });
});

describe("review #9.1 / #9.4: genuine session expiry re-authenticates and replays once", () => {
  const expiredEnvelope = {
    Title: "Unauthorized Access",
    Message: "The current session does not have permission to perform the requested action.",
    StackTrace: "",
  };

  it.each([
    ["HTTP 401 with a JSON error body", () => json({ Title: "Unauthorized Access", Message: "Session expired or invalid session token" }, 401)],
    ["HTTP 401 with an empty body", () => text(null, 401)],
    ["HTTP 200 with an AMP error envelope", () => json(expiredEnvelope)],
    ["HTTP 200 with a wrapped AMP error envelope", () => json({ result: expiredEnvelope })],
    ["HTTP 200 'not logged in' envelope", () => json({ Title: "Error", Message: "You are not logged in." })],
    ["HTTP 401 with a non-JSON body", () => text("Unauthorized", 401)],
    ["HTTP 403 with an HTML body", () => text("<html>Forbidden</html>", 403)],
  ])("%s", async (_name, expired) => {
    const { client, calls, count, logins } = stubClient((call) =>
      call.authorization === "Bearer stale" ? expired() : json({ Status: true })
    );
    await expect(backup(client)).resolves.toEqual({ Status: true });
    expect(logins()).toBe(1);
    expect(count("LocalFileBackupPlugin/TakeBackup")).toBe(2);
    expect(calls.map(call => call.authorization)).toEqual(["Bearer stale", null, "Bearer fresh"]);
    expect(calls.every(call => !("SESSIONID" in call.body))).toBe(true);
    expect(client.getSessionId()).toBe("fresh");
  });

  it("throws 401 after one replay when the envelope persists", async () => {
    const { client, count, logins } = stubClient(() => json(expiredEnvelope));
    const error = await backup(client).catch((err: unknown) => err);
    expect(error).toBeInstanceOf(AmpApiError);
    expect(error).toMatchObject({ statusCode: 401, endpoint: "LocalFileBackupPlugin/TakeBackup" });
    expect((error as AmpApiError).message).toMatch(/session unauthorized/);
    expect(count("LocalFileBackupPlugin/TakeBackup")).toBe(2);
    expect(logins()).toBe(1);
  });

  it("throws 401 after one replay when HTTP 401 persists, JSON or not", async () => {
    for (const respond of [() => json({ Title: "Unauthorized Access" }, 401), () => text("Unauthorized", 401)]) {
      const { client, count, logins } = stubClient(respond);
      const error = await backup(client).catch((err: unknown) => err);
      expect(error).toBeInstanceOf(AmpApiError);
      expect(error).toMatchObject({ statusCode: 401 });
      expect((error as AmpApiError).message).toMatch(/AMP API error \(401\)/);
      expect(count("LocalFileBackupPlugin/TakeBackup")).toBe(2);
      expect(logins()).toBe(1);
    }
  });

  it("a session-only client reports the expiry instead of logging in with empty credentials", async () => {
    for (const respond of [() => json(expiredEnvelope), () => text(null, 401)]) {
      const { client, count, logins } = stubClient(respond, { username: undefined, password: undefined });
      const error = await backup(client).catch((err: unknown) => err);
      expect(error).toBeInstanceOf(AmpApiError);
      expect(error).toMatchObject({ statusCode: 401, endpoint: "LocalFileBackupPlugin/TakeBackup" });
      expect((error as AmpApiError).message).toMatch(/session expired or unauthorized.*no credentials/);
      expect((error as AmpApiError).details).toBeUndefined();
      expect(JSON.stringify({ message: (error as AmpApiError).message, details: (error as AmpApiError).details })).not.toContain("Unauthorized Access");
      expect(logins()).toBe(0);
      expect(count("LocalFileBackupPlugin/TakeBackup")).toBe(1);
    }
  });
});
