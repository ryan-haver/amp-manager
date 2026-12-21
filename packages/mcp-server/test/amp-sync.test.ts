import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { AmpClient } from "@amp-manager/amp-client";
import { ActionLedger } from "@amp-manager/orchestrator";
import { AmpMcpDispatcher } from "../src/index.js";

// The peer returns successful ActionResults even when a simulated operation has no effect.
const route = "/API/ADSModule/Servers/fixture/API/FileManagerPlugin/";
const block = 256 * 1024;
const content = Buffer.alloc(block + 7, 0x61);
let root: string, sourceDir: string;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "amp-sync-http-"));
  vi.stubEnv("AMP_STATE_DIR", root);
  sourceDir = path.join(root, "source");
  fs.mkdirSync(sourceDir);
  fs.writeFileSync(path.join(sourceDir, "new.jar"), content);
});
afterEach(() => { vi.unstubAllEnvs(); fs.rmSync(root, { recursive: true, force: true }); });

it.each(["normal", "ignored-write", "bad-total", "ignored-trash", "changed-orphan", "preview"])(
  "verifies incremental sync through MCP, the SDK and an HTTP FileManager peer (%s)",
  async mode => {
    const files = new Map([["mods/old.jar", Buffer.from("old")]]);
    const events: string[] = [];
    const peer = http.createServer(async (request, response) => {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      const reply = (value: unknown) => {
        response.writeHead(200, { "Content-Type": "application/json" });
        response.end(JSON.stringify(value));
      };
      if (request.method !== "POST" || !request.url?.startsWith(route)) return reply({ Status: false });
      const op = request.url.slice(route.length);
      if (op === "GetDirectoryListing" && body.Dir === "mods") {
        events.push("list");
        return reply([...files].map(([name, data]) => ({ Filename: path.posix.basename(name), IsDirectory: false, SizeBytes: data.length })));
      }
      if (op === "ReadFileChunk" && files.has(body.Filename)) {
        const data = files.get(body.Filename)!;
        events.push(`read ${body.Filename} ${body.Offset}`);
        const part = data.subarray(body.Offset, body.Offset + body.ChunkSize);
        if (mode === "bad-total" && body.Filename === "mods/new.jar") {
          return reply({ Base64Data: part.toString("base64"), BytesRead: part.length, TotalBytes: data.length + 1 });
        }
        return reply({ Status: true, Result: part.toString("base64") });
      }
      if (op === "WriteFileChunk" && body.Filename === "mods/new.jar") {
        events.push(`write ${body.Offset} ${body.FinalChunk}`);
        if (mode === "changed-orphan" && body.FinalChunk) files.set("mods/old.jar", Buffer.from("rev"));
        const previous = files.get(body.Filename) ?? Buffer.alloc(0);
        if (mode !== "ignored-write") files.set(body.Filename, Buffer.concat([previous.subarray(0, body.Offset), Buffer.from(body.Data, "base64")]));
        return reply({ Status: true });
      }
      if (op === "TrashFile" && body.Filename === "mods/old.jar") {
        events.push("trash");
        if (mode !== "ignored-trash") files.delete(body.Filename);
        return reply({ Status: true });
      }
      return reply({ Status: false });
    });
    await new Promise<void>((resolve, reject) => { peer.once("error", reject); peer.listen(0, "127.0.0.1", resolve); });
    try {
      const address = peer.address();
      if (!address || typeof address === "string") throw new Error("No loopback listener");
      const ampClient = new AmpClient({ baseUrl: `http://127.0.0.1:${address.port}`, sessionId: "fixture" });
      const ledger = new ActionLedger(path.join(root, "history.json"));
      const server = new AmpMcpDispatcher({ ampClient, actionLedger: ledger, profilesFilePath: path.join(root, "profiles.json") });
      const result = await server.callTool("sync_files", {
        sourceDir, targetDir: "mods", instanceId: "fixture", useAmpFileManager: true, dryRun: mode === "preview",
      });
      const success = mode === "normal" || mode === "preview";
      const uploaded = ["normal", "ignored-trash", "changed-orphan"].includes(mode);
      expect(result.ok, result.summary).toBe(success);
      expect(result.data).toMatchObject({ success, deletedCount: mode === "normal" ? 1 : 0,
        uploadedCount: uploaded ? 1 : 0 });
      const [record] = ledger.getHistory({ type: "sync" });
      expect(record).toMatchObject({ status: success ? "success" : "failure", dryRun: mode === "preview" });
      const outcome = mode === "preview" ? "Preview" : success ? "Synchronized" : "Sync failed";
      expect(result.summary).toContain(outcome);
      expect(record.description).toContain(outcome);
      if (!success) {
        expect(result.summary).toContain("0 deleted");
        expect(result.summary).toContain(uploaded ? "1 uploaded" : "0 uploaded");
        expect(result.nextSuggestedActions ?? []).toHaveLength(0);
      }
      expect(events.slice(0, 2)).toEqual(["list", "read mods/old.jar 0"]);
      expect(files.has("mods/old.jar")).toBe(mode !== "normal");
      if (mode === "preview") {
        expect(events).toHaveLength(2);
        return;
      }
      expect(events.filter(e => e.startsWith("write"))).toEqual(["write 0 false", `write ${block} true`]);
      if (mode === "ignored-write" || mode === "bad-total") {
        expect(result.warnings?.join(" ")).toMatch(/transfer verification/i);
        expect(events).not.toContain("trash");
      } else {
        expect(files.get("mods/new.jar")?.equals(content)).toBe(true);
        const checks = ["read mods/new.jar 0", `read mods/new.jar ${block}`, "list", "read mods/old.jar 0"];
        if (mode === "changed-orphan") {
          expect(events.slice(-4)).toEqual(checks);
          expect(files.get("mods/old.jar")?.toString()).toBe("rev");
          expect(result.warnings?.join(" ")).toMatch(/changed since planning/i);
          expect(events).not.toContain("trash");
        } else {
          expect(events.slice(-6)).toEqual([...checks, "trash", "list"]);
        }
      }
    } finally {
      await new Promise<void>(resolve => { peer.close(() => resolve()); peer.closeAllConnections(); });
    }
  },
);
