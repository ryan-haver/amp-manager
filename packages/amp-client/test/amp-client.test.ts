import { describe, expect, it, vi } from "vitest";
import {
  AmpApiError,
  AmpClient,
  formatPublicAmpError,
  normalizeAppState,
  normalizeMetrics,
  publicErrorMessage,
} from "../src/index.js";

interface MockRequestRecord {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: Record<string, unknown>;
}

function createJsonResponse(body: unknown, status = 200): Response {
  const text = JSON.stringify(body);
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: status === 200 ? "OK" : "Error",
    json: async () => body,
    text: async () => text,
  } as unknown as Response;
}

describe("AmpClient", () => {
  describe("Session management & automatic re-authentication", () => {
    it("authenticates via /API/Core/Login, caches sessionID, and reuses it across calls", async () => {
      const requests: MockRequestRecord[] = [];
      const mockFetch = vi.fn(async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
        const url = String(input);
        const body = init?.body ? JSON.parse(String(init.body)) : {};
        requests.push({
          url,
          method: init?.method ?? "GET",
          headers: (init?.headers as Record<string, string>) ?? {},
          body,
        });

        if (url.endsWith("/API/Core/Login")) {
          return createJsonResponse({
            success: true,
            sessionID: "sess-abc-123",
          });
        }

        if (url.endsWith("/API/Core/GetStatus")) {
          return createJsonResponse({
            State: 20,
            Uptime: "02:15:00",
          });
        }

        return createJsonResponse({});
      });

      const client = new AmpClient({
        baseUrl: "http://amp.local:8080/",
        username: "admin",
        password: "secret",
        fetchImpl: mockFetch as unknown as typeof fetch,
      });

      expect(client.getSessionId()).toBeUndefined();

      const status1 = await client.getStatus();
      const status2 = await client.getStatus();

      expect(client.getSessionId()).toBe("sess-abc-123");
      expect(status1.appState).toBe("Ready");
      expect(status1.running).toBe(true);
      expect(status2.uptime).toBe("02:15:00");

      // Login should only be called once because the session is cached
      const loginCalls = requests.filter((r) => r.url.endsWith("/API/Core/Login"));
      expect(loginCalls).toHaveLength(1);
      expect(loginCalls[0].body).toEqual({
        username: "admin",
        password: "secret",
        token: "",
        rememberMe: true,
      });

      const statusCalls = requests.filter((r) => r.url.endsWith("/API/Core/GetStatus"));
      expect(statusCalls).toHaveLength(2);
      expect(loginCalls[0].headers.Authorization).toBeUndefined();
      for (const request of statusCalls) {
        expect(request.headers.Authorization).toBe("Bearer sess-abc-123");
        expect(request.body).toEqual({});
      }
    });

    it("automatically re-authenticates once when AMP returns an expired/unauthorized session response", async () => {
      let loginCount = 0;
      let statusAttempts = 0;

      const mockFetch = vi.fn(async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
        const url = String(input);

        if (url.endsWith("/API/Core/Login")) {
          loginCount += 1;
          return createJsonResponse({
            success: true,
            sessionID: `fresh-session-${loginCount}`,
          });
        }

        if (url.endsWith("/API/Core/GetStatus")) {
          statusAttempts += 1;
          if (new Headers(init?.headers).get("authorization") === "Bearer stale-session") {
            return createJsonResponse(
              {
                Title: "Unauthorized Access",
                Message: "Session expired or invalid session token",
              },
              401
            );
          }
          return createJsonResponse({
            State: 20,
            Metrics: {
              "CPU Usage": { RawValue: 18, MaxValue: 100, Percent: 18, Units: "%" },
            },
          });
        }

        return createJsonResponse({});
      });

      const client = new AmpClient({
        baseUrl: "http://amp.local:8080",
        username: "admin",
        password: "password123",
        sessionId: "stale-session",
        fetchImpl: mockFetch as unknown as typeof fetch,
      });

      const status = await client.getStatus();
      expect(loginCount).toBe(1);
      expect(statusAttempts).toBe(2);
      expect(client.getSessionId()).toBe("fresh-session-1");
      expect(status.appState).toBe("Ready");
      expect(status.metrics?.cpuUsage?.percent).toBe(18);
    });

    it("throws AmpApiError without raw provider text or body when login fails", async () => {
      const secret = "canary-secret-login-text";
      const mockFetch = vi.fn(async () =>
        createJsonResponse({
          success: false,
          resultReason: `Rejected password ${secret}`,
          Message: secret,
        })
      );

      const client = new AmpClient({
        baseUrl: "http://amp.local:8080",
        username: "admin",
        password: "wrong",
        fetchImpl: mockFetch as unknown as typeof fetch,
      });

      const err = await client.login().catch(e => e);
      expect(err).toBeInstanceOf(AmpApiError);
      expect(err.message).toBe("AMP login failed");
      expect(err.details).toBeUndefined();
      expect(JSON.stringify({ message: err.message, details: err.details })).not.toContain(secret);

      const httpClient = new AmpClient({
        baseUrl: "http://amp.local:8080",
        username: "admin",
        password: "wrong",
        fetchImpl: vi.fn(async () => ({
          ok: false,
          status: 503,
          statusText: `Backend ${secret}`,
          text: async () => `Body ${secret}`,
        })) as unknown as typeof fetch,
      });
      const httpErr = await httpClient.login().catch(e => e);
      expect(httpErr).toBeInstanceOf(AmpApiError);
      expect(httpErr.message).toBe("AMP login HTTP error (503)");
      expect(httpErr.message).not.toContain(secret);

      expect(formatPublicAmpError(new AmpApiError(`Private ${secret}`, "ADSModule/GetInstances", 500)))
        .toBe("AMP request failed (HTTP 500) on ADSModule/GetInstances. Check controller status and permissions before retrying.");
      expect(formatPublicAmpError(new AmpApiError(`Private ${secret}`, "bad/endpoint/with spaces")))
        .toBe("AMP request failed. Check controller status and permissions before retrying.");
      expect(formatPublicAmpError(new AmpApiError("Pass targetAdsInstance as a GUID.", "ADSModule/CreateInstance", undefined, undefined, true)))
        .toBe("Pass targetAdsInstance as a GUID.");
      expect(formatPublicAmpError(new AmpApiError(`Private ${secret}`, "ADSModule/CreateInstance", 200, { creationFailure: "creation-port" })))
        .toBe("AMP request failed (HTTP 200) on ADSModule/CreateInstance (creation-port). Check controller status and permissions before retrying.");
      expect(formatPublicAmpError(new AmpApiError(`Private ${secret}`, "ADSModule/CreateInstance", 200, { creationFailure: `creation-${secret}` })))
        .toBe("AMP request failed (HTTP 200) on ADSModule/CreateInstance. Check controller status and permissions before retrying.");
      expect(publicErrorMessage(new AmpApiError(`Private ${secret}`, "Core/GetStatus", 403)))
        .toBe("AMP request failed (HTTP 403) on Core/GetStatus. Check controller status and permissions before retrying.");
      expect(publicErrorMessage(new Error("local error"))).toBe("local error");
      expect(publicErrorMessage("plain string error")).toBe("plain string error");

      // Non-JSON 200 and non-object JSON replies on Core/Login must never leak raw body text.
      const nonJsonLogin = new AmpClient({
        baseUrl: "http://amp.local:8080",
        username: "admin",
        password: "wrong",
        fetchImpl: vi.fn(async () => ({
          ok: true,
          status: 200,
          text: async () => `<html>${secret}</html>`,
        })) as unknown as typeof fetch,
      });
      const nonJsonErr = await nonJsonLogin.login().catch(e => e);
      expect(nonJsonErr).toBeInstanceOf(AmpApiError);
      expect(nonJsonErr.message).toBe("Invalid JSON response on Core/Login");
      expect(nonJsonErr.message).not.toContain(secret);

      for (const raw of ["null", "[]", "\"ok\""]) {
        const primitiveLogin = new AmpClient({
          baseUrl: "http://amp.local:8080",
          username: "admin",
          password: "wrong",
          fetchImpl: vi.fn(async () => ({
            ok: true,
            status: 200,
            text: async () => raw,
          })) as unknown as typeof fetch,
        });
        const primErr = await primitiveLogin.login().catch(e => e);
        expect(primErr).toBeInstanceOf(AmpApiError);
        expect(primErr.message).toBe("AMP login failed");
      }

      // Failed ActionResult on Core/Login classifies into a fixed label without storing raw provider text.
      const loginActionFail = new AmpClient({
        baseUrl: "http://amp.local:8080",
        sessionId: "pre",
        fetchImpl: vi.fn(async () => createJsonResponse({
          Status: false,
          Reason: `Invalid username or password (${secret})`,
        })) as unknown as typeof fetch,
      });
      const loginActionErr = (await loginActionFail.executeOperation("Core/Login", {
        username: "admin", password: "", token: "tok", rememberMe: false,
      }).catch(e => e)) as AmpApiError;
      expect(loginActionErr).toBeInstanceOf(AmpApiError);
      expect(loginActionErr.message).toBe("AMP operation failed on Core/Login");
      expect(loginActionErr.details).toEqual({ loginFailure: "login-credentials-not-accepted" });
      expect(JSON.stringify({ message: loginActionErr.message, details: loginActionErr.details })).not.toContain(secret);
    });
  });

  describe("ADS instance routing & fleet management", () => {
    it("routes requests to /API/ADSModule/Servers/{instanceId}/API/{endpoint} when instanceId is given", async () => {
      const urls: string[] = [];
      const mockFetch = vi.fn(async (input: Parameters<typeof fetch>[0]) => {
        const url = String(input);
        urls.push(url);
        return createJsonResponse({ State: 0 });
      });

      const client = new AmpClient({
        baseUrl: "http://amp.local:8080",
        sessionId: "pre-authed",
        fetchImpl: mockFetch as unknown as typeof fetch,
      });

      await client.getStatus("mc-atm10-01");
      expect(urls).toEqual([
        "http://amp.local:8080/API/ADSModule/Servers/mc-atm10-01/API/Core/GetStatus",
      ]);
    });

    it("flattens and normalizes instances across multiple ADS targets", async () => {
      const mockFetch = vi.fn(async () =>
        createJsonResponse({
          result: [
            {
              InstanceID: "ads-controller-1",
              FriendlyName: "Primary Node",
              IP: "192.168.1.50",
              AvailableInstances: [
                {
                  InstanceID: "inst-mc-1",
                  InstanceName: "ATM10Server",
                  FriendlyName: "All The Mods 10",
                  Module: "Minecraft",
                  ModuleDisplayName: "Minecraft Java",
                  AppState: 20,
                  Running: true,
                  Port: 25565,
                  SFTPPort: 2224,
                  Version: "2.5.1.8",
                  Metrics: {
                    "CPU Usage": { RawValue: 45, MaxValue: 100, Percent: 45, Units: "%" },
                    "Memory Usage": { RawValue: 6144, MaxValue: 12288, Percent: 50, Units: "MB" },
                    "Active Users": { RawValue: 4, MaxValue: 20, Percent: 20, Units: "Players" },
                    TPS: { RawValue: 20, MaxValue: 20, Percent: 100, Units: "TPS" },
                  },
                },
                {
                  InstanceID: "inst-pal-2",
                  InstanceName: "Palworld01",
                  FriendlyName: "Palworld Dedicated",
                  Module: "GenericModule",
                  ApplicationName: "Palworld",
                  AppState: 0,
                  Running: false,
                  IP: "192.168.1.51",
                  ApplicationEndpoints: [{ Port: 8211 }],
                },
              ],
            },
            {
              InstanceID: "ads-controller-2",
              FriendlyName: "Secondary Node",
              IP: "192.168.1.60",
              AvailableInstances: [
                {
                  InstanceID: "inst-valheim-3",
                  InstanceName: "ValheimPlus",
                  FriendlyName: "Valheim Server",
                  Module: "GenericModule",
                  AppState: "Starting",
                  Port: 2456,
                },
              ],
            },
          ],
        })
      );

      const client = new AmpClient({
        baseUrl: "http://amp.local:8080",
        sessionId: "pre-authed",
        fetchImpl: mockFetch as unknown as typeof fetch,
      });

      const instances = await client.listInstances();
      expect(instances).toHaveLength(3);

      expect(instances[0]).toEqual({
        instanceId: "inst-mc-1",
        targetId: "ads-controller-1",
        instanceName: "ATM10Server",
        friendlyName: "All The Mods 10",
        module: "Minecraft",
        moduleDisplayName: "Minecraft Java",
        applicationName: "Minecraft Java",
        appState: "Ready",
        running: true,
        ip: "192.168.1.50",
        port: 25565,
        sftpPort: 2224,
        version: "2.5.1.8",
        metrics: {
          cpuUsage: { rawValue: 45, maxValue: 100, percent: 45, units: "%" },
          memoryUsage: { rawValue: 6144, maxValue: 12288, percent: 50, units: "MB" },
          activeUsers: { rawValue: 4, maxValue: 20, percent: 20, units: "Players" },
          tpsOrFps: { rawValue: 20, maxValue: 20, percent: 100, units: "TPS" },
        },
      });

      expect(instances[1]).toMatchObject({
        instanceId: "inst-pal-2",
        targetId: "ads-controller-1",
        friendlyName: "Palworld Dedicated",
        applicationName: "Palworld",
        appState: "Stopped",
        running: false,
        ip: "192.168.1.51",
        port: 8211,
      });

      expect(instances[2]).toMatchObject({
        instanceId: "inst-valheim-3",
        targetId: "ads-controller-2",
        appState: "Starting",
        running: false,
        ip: "192.168.1.60",
        port: 2456,
      });

      const single = await client.getInstance("inst-pal-2");
      expect(single?.friendlyName).toBe("Palworld Dedicated");

      const missing = await client.getInstance("non-existent");
      expect(missing).toBeNull();
    });

    it("supports createInstance and deleteInstance on ADSModule", async () => {
      const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
      const mockFetch = vi.fn(async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
        calls.push({
          url: String(input),
          body: JSON.parse(String(init?.body ?? "{}")),
        });
        return createJsonResponse({ Status: true });
      });

      const client = new AmpClient({
        baseUrl: "http://amp.local:8080",
        sessionId: "sess-1",
        fetchImpl: mockFetch as unknown as typeof fetch,
      });

      await client.createInstance({
        targetAdsInstance: "6f0d1c1e-2b3a-4c5d-8e9f-0a1b2c3d4e5f",
        module: "Minecraft",
        instanceName: "NeoForgeServer",
        friendlyName: "NeoForge 1.21",
        portNumber: 25566,
        startOnBoot: true,
      });

      await client.deleteInstance("inst-mc-old");

      expect(calls[0].url).toBe("http://amp.local:8080/API/ADSModule/CreateInstance");
      expect(calls[0].body).toMatchObject({
        Module: "Minecraft",
        InstanceName: "NeoForgeServer",
        FriendlyName: "NeoForge 1.21",
        PortNumber: 25566,
        StartOnBoot: true,
      });

      expect(calls[1].url).toBe("http://amp.local:8080/API/ADSModule/DeleteInstance");
      expect(calls[1].body).not.toHaveProperty("InstanceId");
      expect(calls[1].body).toMatchObject({
        InstanceName: "inst-mc-old",
      });
    });
  });

  describe("Lifecycle controls & Core operations", () => {
    it("executes start, stop, restart, kill, and updateApplication against target instance", async () => {
      const endpointsCalled: string[] = [];
      const mockFetch = vi.fn(async (input: Parameters<typeof fetch>[0]) => {
        endpointsCalled.push(String(input));
        return createJsonResponse({ Status: true });
      });

      const client = new AmpClient({
        baseUrl: "http://amp.local:8080",
        sessionId: "sess-lifecycle",
        fetchImpl: mockFetch as unknown as typeof fetch,
      });

      await client.startInstance("srv-1");
      await client.stopInstance("srv-1");
      await client.restartInstance("srv-1");
      await client.killInstance("srv-1");
      await client.updateApplication("srv-1");

      expect(endpointsCalled).toEqual([
        "http://amp.local:8080/API/ADSModule/Servers/srv-1/API/Core/Start",
        "http://amp.local:8080/API/ADSModule/Servers/srv-1/API/Core/Stop",
        "http://amp.local:8080/API/ADSModule/Servers/srv-1/API/Core/Restart",
        "http://amp.local:8080/API/ADSModule/Servers/srv-1/API/Core/Kill",
        "http://amp.local:8080/API/ADSModule/Servers/srv-1/API/Core/UpdateApplication",
      ]);
    });

    it("streams console updates and sends console commands", async () => {
      const requests: Array<{ url: string; body: Record<string, unknown> }> = [];
      const mockFetch = vi.fn(async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
        const url = String(input);
        const body = JSON.parse(String(init?.body ?? "{}"));
        requests.push({ url, body });

        if (url.endsWith("/Core/GetUpdates")) {
          return createJsonResponse({
            ConsoleEntries: [
              {
                Timestamp: "2026-10-14T22:00:01Z",
                Source: "Server thread/INFO",
                Type: "Info",
                Contents: "Done (14.231s)! For help, type \"help\"",
              },
              {
                Timestamp: "2026-10-14T22:00:05Z",
                Source: "Server thread/WARN",
                Type: "Warning",
                Contents: "Can't keep up! Is the server overloaded?",
              },
            ],
          });
        }

        return createJsonResponse({ Status: true });
      });

      const client = new AmpClient({
        baseUrl: "http://amp.local:8080",
        sessionId: "sess-console",
        fetchImpl: mockFetch as unknown as typeof fetch,
      });

      const updates = await client.getConsoleUpdates("srv-mc");
      expect(updates.entries).toHaveLength(2);
      expect(updates.lastTimestamp).toBe("2026-10-14T22:00:05Z");
      expect(updates.entries[0]).toEqual({
        timestamp: "2026-10-14T22:00:01Z",
        source: "Server thread/INFO",
        type: "Info",
        contents: 'Done (14.231s)! For help, type "help"',
      });

      await client.sendConsoleMessage("say Server restarting in 5 minutes", "srv-mc");
      expect(requests[1].url).toBe(
        "http://amp.local:8080/API/ADSModule/Servers/srv-mc/API/Core/SendConsoleMessage"
      );
      expect(requests[1].body.message).toBe("say Server restarting in 5 minutes");
    });

    it("gets and sets configuration nodes and manages schedule triggers", async () => {
      const requests: Array<{ url: string; body: Record<string, unknown> }> = [];
      const mockFetch = vi.fn(async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
        const url = String(input);
        const body = JSON.parse(String(init?.body ?? "{}"));
        requests.push({ url, body });

        if (url.endsWith("/Core/GetConfigs")) {
          return createJsonResponse([
            { Node: "MinecraftModule.Java.MaxHeapSizeMB", CurrentValue: 8192 },
          ]);
        }

        if (url.endsWith("/Core/GetScheduleData")) {
          return createJsonResponse({
            PopulatedTriggers: [
              {
                Id: "trig-1",
                Description: "Every 6 hours backup",
                TriggerType: "SimpleTimeInterval",
                Enabled: true,
                Tasks: [{ TaskMethodName: "TakeBackup" }],
              },
            ],
          });
        }

        return createJsonResponse({ Status: true });
      });

      const client = new AmpClient({
        baseUrl: "http://amp.local:8080",
        sessionId: "sess-cfg",
        fetchImpl: mockFetch as unknown as typeof fetch,
      });

      const configs = await client.getConfigs(
        ["MinecraftModule.Java.MaxHeapSizeMB"],
        "srv-mc"
      );
      expect(configs).toHaveLength(1);
      expect(configs[0].CurrentValue).toBe(8192);

      await client.setConfigs({ "MinecraftModule.Java.MaxHeapSizeMB": 12288 }, "srv-mc");
      expect(requests[1].body.data).toEqual({
        "MinecraftModule.Java.MaxHeapSizeMB": 12288,
      });

      const schedules = await client.getSchedules("srv-mc");
      expect(schedules).toEqual([
        {
          id: "trig-1",
          description: "Every 6 hours backup",
          type: "cron",
          enabled: true,
          tasks: ["TakeBackup"],
        },
      ]);

      await client.setTriggerEnabled("trig-1", false, "srv-mc");
      expect(requests[3].body).toMatchObject({
        Id: "trig-1",
        Enabled: false,
      });
    });
  });

  describe("LocalFileBackupPlugin operations", () => {
    it("distinguishes input and stored sizes and preserves explicit local-only backup options", async () => {
      const payloads: Record<string, unknown>[] = [];
      const client = new AmpClient({ baseUrl: "http://amp.local:8080", sessionId: "test",
        fetchImpl: async (input, init) => {
          payloads.push(JSON.parse(String(init?.body)));
          if (String(input).endsWith("/GetBackups")) return createJsonResponse([
            { Id: "first", Name: "Sample", Timestamp: "2026-12-13", Description: "test", Sticky: false,
              TotalSizeBytes: 2091, CompressedSizeBytes: 950, StoredLocally: true, StoredRemotely: false },
            { Id: "second", Name: "Remote", TotalSizeBytes: "4096", StoredLocally: false, StoredRemotely: true },
            { Id: "old", Size: 77, CompressedSizeBytes: -9, TotalSizeBytes: "garbage", Sticky: true },
          ]);
          return createJsonResponse({ Status: true });
        },
      });
      const list = await client.listBackups();
      expect(list[0]).toEqual({ id: "first", title: "Sample", description: "test", createdAt: "2026-12-13",
        sticky: false, remote: false, storedLocally: true, totalSizeBytes: 2091, compressedSizeBytes: 950, sizeBytes: 950 });
      expect(list[1]).toMatchObject({ title: "Remote", storedLocally: false, remote: true, totalSizeBytes: 4096, sizeBytes: 4096 });
      expect(list[2]).toMatchObject({ sizeBytes: 77, sticky: true });
      expect(list[2]).not.toHaveProperty("totalSizeBytes");
      expect(list[2]).not.toHaveProperty("compressedSizeBytes");
      await client.takeBackup({ title: "Test", description: "Local", local: true, s3: false, dirtyOnly: false, backupWhileRunning: false });
      expect(payloads[1]).toEqual({ Title: "Test", Description: "Local", Sticky: false, Local: true, S3: false,
        DirtyOnly: false, BackupWhileRunning: false });
    });

    it("lists, takes, restores, and deletes backups", async () => {
      const requests: Array<{ url: string; body: Record<string, unknown> }> = [];
      const mockFetch = vi.fn(async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
        const url = String(input);
        const body = JSON.parse(String(init?.body ?? "{}"));
        requests.push({ url, body });

        if (url.endsWith("/LocalFileBackupPlugin/GetBackups")) {
          return createJsonResponse([
            {
              Id: "bkp-001",
              Title: "Pre-Modpack Update",
              Description: "Automatic snapshot before deployment",
              CreatedAt: "2026-10-14T20:00:00Z",
              SizeBytes: 536870912,
              Sticky: true,
              Remote: false,
            },
          ]);
        }

        return createJsonResponse({ Status: true, Id: "bkp-002" });
      });

      const client = new AmpClient({
        baseUrl: "http://amp.local:8080",
        sessionId: "sess-bkp",
        fetchImpl: mockFetch as unknown as typeof fetch,
      });

      const backups = await client.listBackups("srv-mc");
      expect(backups).toEqual([
        {
          id: "bkp-001",
          title: "Pre-Modpack Update",
          description: "Automatic snapshot before deployment",
          createdAt: "2026-10-14T20:00:00Z",
          sizeBytes: 536870912,
          sticky: true,
          remote: false,
        },
      ]);

      await client.takeBackup({
        title: "Manual Backup",
        description: "Before boss fight",
        sticky: true,
        instanceId: "srv-mc",
      });
      expect(requests[1].url).toBe(
        "http://amp.local:8080/API/ADSModule/Servers/srv-mc/API/LocalFileBackupPlugin/TakeBackup"
      );
      expect(requests[1].body).toMatchObject({
        Title: "Manual Backup",
        Description: "Before boss fight",
        Sticky: true,
      });

      await client.restoreBackup("bkp-001", "srv-mc");
      expect(requests[2].url).toContain("/LocalFileBackupPlugin/RestoreBackup");
      expect(requests[2].body.BackupId).toBe("bkp-001");

      await client.deleteBackup("bkp-001", "srv-mc");
      expect(requests[3].url).toContain("/LocalFileBackupPlugin/DeleteBackup");
      expect(requests[3].body.BackupId).toBe("bkp-001");
    });
  });

  describe("FileManagerPlugin operations", () => {
    it("lists remote directory entries, reads/writes file chunks, deletes paths, and extracts archives", async () => {
      const sampleContent = "server-port=25565\nmotd=AMP Server\n";
      const sampleBase64 = Buffer.from(sampleContent, "utf-8").toString("base64");

      const requests: Array<{ url: string; body: Record<string, unknown> }> = [];
      const mockFetch = vi.fn(async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
        const url = String(input);
        const body = JSON.parse(String(init?.body ?? "{}"));
        requests.push({ url, body });

        if (url.endsWith("/FileManagerPlugin/GetDirectoryListing")) {
          return createJsonResponse([
            {
              Filename: "mods",
              IsDirectory: true,
              SizeBytes: 0,
              Modified: "2026-10-14T21:00:00Z",
            },
            {
              Filename: "server.properties",
              IsDirectory: false,
              SizeBytes: 1024,
              Modified: "2026-10-14T21:05:00Z",
              VirtualPath: "Minecraft/server.properties",
            },
          ]);
        }

        if (url.endsWith("/FileManagerPlugin/ReadFileChunk")) {
          return createJsonResponse({
            Base64Data: sampleBase64,
            BytesRead: Buffer.byteLength(sampleContent),
            TotalBytes: Buffer.byteLength(sampleContent),
          });
        }

        return createJsonResponse({ Status: true });
      });

      const client = new AmpClient({
        baseUrl: "http://amp.local:8080",
        sessionId: "sess-fm",
        fetchImpl: mockFetch as unknown as typeof fetch,
      });

      const listing = await client.listDirectory("Minecraft", "srv-mc");
      expect(listing).toEqual([
        {
          Filename: "mods",
          IsDirectory: true,
          SizeBytes: 0,
          Modified: "2026-10-14T21:00:00Z",
          VirtualPath: "Minecraft/mods",
        },
        {
          Filename: "server.properties",
          IsDirectory: false,
          SizeBytes: 1024,
          Modified: "2026-10-14T21:05:00Z",
          VirtualPath: "Minecraft/server.properties",
        },
      ]);

      const chunk = await client.readFileChunk(
        "Minecraft/server.properties",
        0,
        65536,
        "srv-mc"
      );
      expect(chunk.base64Data).toBe(sampleBase64);
      expect(Buffer.from(chunk.base64Data, "base64").toString("utf-8")).toBe(
        sampleContent
      );
      expect(chunk.bytesRead).toBe(Buffer.byteLength(sampleContent));

      await client.writeFileChunk(
        "Minecraft/server.properties",
        sampleBase64,
        0,
        "srv-mc"
      );
      expect(requests[2].url).toContain("/FileManagerPlugin/WriteFileChunk");
      expect(requests[2].body).toMatchObject({
        Filename: "Minecraft/server.properties",
        Data: sampleBase64,
        Offset: 0,
        FinalChunk: true,
      });

      await client.deleteRemotePath("Minecraft/mods/obsolete.jar", "srv-mc");
      expect(requests[3].url).toContain("/FileManagerPlugin/TrashFile");
      expect(requests[3].body.Filename).toBe("Minecraft/mods/obsolete.jar");

      await client.extractArchive("Minecraft/world-backup.zip", "Minecraft/world", "srv-mc");
      expect(requests[4].url).toContain("/FileManagerPlugin/ExtractArchive");
      expect(requests[4].body).toMatchObject({
        ArchivePath: "Minecraft/world-backup.zip",
        DestinationPath: "Minecraft/world",
      });
    });
  });

  describe("Helper normalizers", () => {
    it("normalizes numeric and string AppState values accurately", () => {
      expect(normalizeAppState(20)).toBe("Ready");
      expect(normalizeAppState(0)).toBe("Stopped");
      expect(normalizeAppState(10)).toBe("Starting");
      expect(normalizeAppState(100)).toBe("Failed");
      expect(normalizeAppState("Running")).toBe("Ready");
      expect(normalizeAppState("Maintenance")).toBe("Maintainence");
      expect(normalizeAppState(undefined, true)).toBe("Ready");
      expect(normalizeAppState(undefined, false)).toBe("Stopped");
    });

    it("computes metric percentage when omitted", () => {
      const metrics = normalizeMetrics({
        "Memory Usage": { RawValue: 4096, MaxValue: 8192, Units: "MB" },
      });
      expect(metrics?.memoryUsage).toEqual({
        rawValue: 4096,
        maxValue: 8192,
        percent: 50,
        units: "MB",
      });
    });
  });
});
