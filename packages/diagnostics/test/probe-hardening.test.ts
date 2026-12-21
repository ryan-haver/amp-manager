import { afterEach, describe, expect, it } from "vitest";
import * as dgram from "node:dgram";
import * as net from "node:net";
import { decodeVarInt, probeA2S, probeMinecraftSLP } from "../src/index.js";

/** Review finding #28: probe edge cases that hung until timeout, flooded a peer, or reported a false "online". */
describe("health probe hardening (review #28)", () => {
  const cleanup: Array<() => Promise<void> | void> = [];
  afterEach(async () => { while (cleanup.length) await cleanup.pop()!(); });

  async function tcpServer(onConnection: (socket: net.Socket) => void): Promise<number> {
    const sockets = new Set<net.Socket>();
    const server = net.createServer(socket => {
      sockets.add(socket); socket.on("error", () => {}); socket.on("close", () => sockets.delete(socket));
      onConnection(socket);
    });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    cleanup.push(() => new Promise<void>(resolve => { for (const socket of sockets) socket.destroy(); server.close(() => resolve()); }));
    return (server.address() as net.AddressInfo).port;
  }

  async function udpServer(onMessage: (server: dgram.Socket, msg: Buffer, rinfo: dgram.RemoteInfo) => void): Promise<{ port: number; server: dgram.Socket }> {
    const server = dgram.createSocket("udp4");
    server.on("message", (msg, rinfo) => onMessage(server, msg, rinfo));
    await new Promise<void>(resolve => server.bind(0, "127.0.0.1", resolve));
    cleanup.push(() => new Promise<void>(resolve => server.close(() => resolve())));
    return { port: server.address().port, server };
  }

  describe("probeMinecraftSLP", () => {
    it("fails fast when the server closes without a status response (enable-status=false)", async () => {
      const port = await tcpServer(socket => socket.once("data", () => socket.end()));
      const started = Date.now();
      const result = await probeMinecraftSLP("127.0.0.1", port, 10_000);
      expect(result.online).toBe(false);
      expect(result.error).toMatch(/closed before a Minecraft status response/);
      expect(Date.now() - started).toBeLessThan(5_000);
    });

    it.each([
      ["a packet with no JSON length", [0x01, 0x00]],
      ["a truncated inner VarInt", [0x02, 0x00, 0x80]],
      ["an empty packet", [0x00]],
      ["a non-status packet id", [0x03, 0x01, 0x01, 0x7b]],
    ])("reports a parse error instead of waiting for the timeout on %s", async (_name, bytes) => {
      const port = await tcpServer(socket => socket.once("data", () => socket.write(Buffer.from(bytes))));
      const started = Date.now();
      const result = await probeMinecraftSLP("127.0.0.1", port, 10_000);
      expect(result.online).toBe(false);
      expect(result.error).toMatch(/Failed to parse Minecraft SLP response/);
      expect(Date.now() - started).toBeLessThan(5_000);
    });
  });

  describe("probeA2S", () => {
    const header = (type: number, ...rest: number[]) => Buffer.from([0xff, 0xff, 0xff, 0xff, type, ...rest]);

    it("stops answering a server that only ever re-challenges", async () => {
      let requests = 0;
      const { port } = await udpServer((server, _msg, rinfo) => { requests++; server.send(header(0x41, 1, 2, 3, 4), rinfo.port, rinfo.address); });
      const result = await probeA2S("127.0.0.1", port, 5_000);
      expect(result.online).toBe(false);
      expect(result.error).toMatch(/challenges/);
      // 1 initial request + at most 3 challenge replies.
      expect(requests).toBeLessThanOrEqual(4);
    });

    it("does not report a truncated A2S_INFO packet as online", async () => {
      const { port } = await udpServer((server, _msg, rinfo) => server.send(header(0x49, 0x11), rinfo.port, rinfo.address));
      const result = await probeA2S("127.0.0.1", port, 5_000);
      expect(result.online).toBe(false);
      expect(result.error).toMatch(/Failed to parse A2S_INFO/);
    });

    it("ignores datagrams that do not come from the queried endpoint", async () => {
      const impostor = dgram.createSocket("udp4");
      await new Promise<void>(resolve => impostor.bind(0, "127.0.0.1", resolve));
      cleanup.push(() => new Promise<void>(resolve => impostor.close(() => resolve())));
      const full = Buffer.concat([header(0x49, 0x11), Buffer.from("Spoofed\0map\0folder\0game\0"), Buffer.alloc(9), Buffer.from("1.0\0")]);
      const { port } = await udpServer((_server, _msg, rinfo) => impostor.send(full, rinfo.port, rinfo.address));
      const result = await probeA2S("127.0.0.1", port, 400);
      expect(result.online).toBe(false);
      expect(result.error).toMatch(/timed out/);
    });
  });

  it("decodeVarInt rejects a five-byte run of continuation bytes instead of waiting for more data", () => {
    expect(() => decodeVarInt(Buffer.from([0xff, 0xff, 0xff, 0xff, 0xff]))).toThrow(/too big/);
    expect(decodeVarInt(Buffer.from([0xff, 0xff, 0xff, 0xff]))).toBeNull();
    expect(decodeVarInt(Buffer.from([0xff, 0xff, 0xff, 0xff, 0x07]))).toEqual({ value: 0x7fffffff, bytesRead: 5 });
  });
});
