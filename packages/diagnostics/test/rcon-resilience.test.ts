import { afterEach, describe, expect, it } from "vitest";
import * as net from "node:net";
import {
  RCON_PACKET_TYPE,
  RconClient,
  decodeRconPacket,
  encodeRconPacket,
  probeRcon,
} from "../src/index.js";

/**
 * Review finding #2: a post-connect socket error or malformed RCON frame used to
 * `emit("error")` on a listener-less EventEmitter, which Node turns into an
 * uncaught exception that kills the whole MCP server process. Pending
 * authenticate()/execute() promises were also left to run out their timers.
 */
describe("RconClient resilience (review #2)", () => {
  const cleanup: Array<() => Promise<void> | void> = [];
  afterEach(async () => { while (cleanup.length) await cleanup.pop()!(); });

  async function listen(onConnection: (socket: net.Socket) => void): Promise<number> {
    const sockets = new Set<net.Socket>();
    const server = net.createServer(socket => {
      sockets.add(socket);
      socket.on("error", () => {});
      socket.on("close", () => sockets.delete(socket));
      onConnection(socket);
    });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    cleanup.push(() => new Promise<void>(resolve => {
      for (const socket of sockets) socket.destroy();
      server.close(() => resolve());
    }));
    return (server.address() as net.AddressInfo).port;
  }

  /** Minimal RCON server: accepts any password, then hands EXEC packets to `onCommand`. */
  function authenticatingServer(onCommand: (socket: net.Socket, id: number, body: string) => void) {
    return (socket: net.Socket) => {
      let buffer = Buffer.alloc(0);
      socket.on("data", chunk => {
        buffer = Buffer.concat([buffer, chunk]);
        for (let decoded = decodeRconPacket(buffer); decoded; decoded = decodeRconPacket(buffer)) {
          buffer = buffer.subarray(decoded.bytesConsumed);
          const { id, type, body } = decoded.packet;
          if (type === RCON_PACKET_TYPE.SERVERDATA_AUTH) socket.write(encodeRconPacket(id, RCON_PACKET_TYPE.SERVERDATA_AUTH_RESPONSE, ""));
          else onCommand(socket, id, body);
        }
      });
    };
  }

  it("reports offline instead of crashing when the peer answers with a non-RCON protocol", async () => {
    // What a Minecraft game port or an HTTP listener does when handed an RCON auth frame.
    const port = await listen(socket => socket.once("data", () => socket.write("HTTP/1.1 400 Bad Request\r\n\r\n")));
    const started = Date.now();
    const result = await probeRcon("127.0.0.1", port, "secret", undefined, 10_000);
    expect(result.online).toBe(false);
    expect(result.rconAuthenticated).toBe(false);
    expect(result.error).toMatch(/Invalid RCON packet size/);
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  it("reports offline promptly when the connection is reset after connect", async () => {
    const port = await listen(socket => socket.once("data", () => socket.resetAndDestroy()));
    const started = Date.now();
    const result = await probeRcon("127.0.0.1", port, "secret", undefined, 10_000);
    expect(result.online).toBe(false);
    expect(result.error).toBeTruthy();
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  it("reports offline promptly when the peer closes cleanly without answering", async () => {
    const port = await listen(socket => socket.once("data", () => socket.end()));
    const started = Date.now();
    const result = await probeRcon("127.0.0.1", port, "secret", undefined, 10_000);
    expect(result.online).toBe(false);
    expect(result.error).toMatch(/closed/i);
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  it("rejects a pending command when the server drops the connection mid-request", async () => {
    const port = await listen(authenticatingServer(socket => socket.resetAndDestroy()));
    const client = new RconClient({ host: "127.0.0.1", port, password: "secret", timeoutMs: 10_000 });
    cleanup.push(() => client.disconnect());
    expect(await client.connect()).toBe(true);
    const started = Date.now();
    await expect(client.execute("list")).rejects.toThrow(/reset|closed|ECONNRESET/i);
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(client.isAuthenticated).toBe(false);
  });

  it("rejects a pending command with a protocol error on a malformed frame, without an error listener", async () => {
    const port = await listen(authenticatingServer(socket => {
      const bogus = Buffer.alloc(8); bogus.writeInt32LE(0x7fffffff, 0);
      socket.write(bogus);
    }));
    const client = new RconClient({ host: "127.0.0.1", port, password: "secret", timeoutMs: 10_000 });
    cleanup.push(() => client.disconnect());
    expect(client.listenerCount("error")).toBe(0);
    expect(await client.connect()).toBe(true);
    await expect(client.execute("list")).rejects.toThrow(/Invalid RCON packet size/);
    // A desynchronised stream cannot be trusted again.
    expect(client.isAuthenticated).toBe(false);
    await expect(client.execute("list")).rejects.toThrow(/not connected/);
  });

  it("still notifies an attached error listener", async () => {
    const port = await listen(authenticatingServer(socket => socket.write(Buffer.from([1, 0, 0, 0, 0, 0, 0, 0]))));
    const client = new RconClient({ host: "127.0.0.1", port, password: "secret", timeoutMs: 10_000 });
    cleanup.push(() => client.disconnect());
    const errors: Error[] = [];
    client.on("error", error => errors.push(error));
    await client.connect();
    await expect(client.execute("list")).rejects.toThrow(/Invalid RCON packet size/);
    expect(errors).toHaveLength(1);
    expect(errors[0].message).toMatch(/Invalid RCON packet size/);
  });

  it("rejects pending requests immediately on disconnect()", async () => {
    const port = await listen(authenticatingServer(() => { /* never answer */ }));
    const client = new RconClient({ host: "127.0.0.1", port, password: "secret", timeoutMs: 10_000 });
    expect(await client.connect()).toBe(true);
    const pending = client.execute("list");
    const outcome = expect(pending).rejects.toThrow(/disconnect/i);
    const started = Date.now();
    await client.disconnect();
    await outcome;
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  it("still completes a normal authenticate + command round trip", async () => {
    const port = await listen(authenticatingServer((socket, id, body) =>
      socket.write(encodeRconPacket(id, RCON_PACKET_TYPE.SERVERDATA_RESPONSE_VALUE, `echo:${body}`))));
    const result = await probeRcon("127.0.0.1", port, "secret", "list", 5_000);
    expect(result).toMatchObject({ online: true, rconAuthenticated: true, response: "echo:list" });
  });
});
