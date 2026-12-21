import http from "node:http";
import { paramsFor, resultFor, specCases } from "./native-fixtures.js";

export const fixtureOperations = specCases.map(decl => ({
  operation: decl.operation, parameters: paramsFor(decl.Parameters, true), returns: decl.ReturnTypeName,
}));

// A distinct loopback socket per test. This peer responds with static fixtures and performs no actions.
export async function startNativePeer(envelope: "bare" | "wrapped",
    methods: readonly { operation: string; returns: string }[] = fixtureOperations) {
  const calls: Array<{ operation: string; path: string; body: Record<string, unknown>; authorization?: string }> = [];
  const server = http.createServer(async (req, res) => {
    try {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      const operation = req.url!.split("/API/").at(-1)!;
      calls.push({ operation, path: req.url!, body, authorization: req.headers.authorization });
      const found = methods.find(row => row.operation === operation);
      if (req.method !== "POST" || !found || req.headers["content-type"] !== "application/json") {
        res.writeHead(400); res.end(); return;
      }
      const result = operation === "Core/GetStatus" && envelope === "bare"
        ? { State: "Stopped" } : resultFor(operation, found.returns);
      const response = envelope === "wrapped" ? { result: result ?? null } : result;
      res.writeHead(response === undefined ? 204 : 200, { "content-type": "application/json" });
      res.end(JSON.stringify(response));
    } catch { res.writeHead(500); res.end(); }
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const port = (server.address() as { port: number }).port;
  return {
    baseUrl: "http://127.0.0.1:" + port, calls,
    async close() {
      const closed = new Promise<void>(resolve => server.close(() => resolve()));
      server.closeAllConnections();
      await closed;
    },
  };
}
