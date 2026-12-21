import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  RconClient, UniversalHealthProbe, encodeRconPacket, encodeVarInt, probe, probeA2S, probeMinecraftSLP,
} from "../src/index.js";

// Simulate split reads, late callbacks and transport failures deterministically.
// The separate loopback suites cover the actual TCP and UDP implementations.
const target = { host: "127.0.0.1", port: 25250 };
const remote = { address: target.host, port: target.port };
let tcp: TestSocket;
let udp: TestDatagram;
let connectError: Error | undefined;

type Callback = (error?: Error) => void;
class TestSocket extends EventEmitter {
  destroyed = false;
  writes: { bytes: Buffer; callback?: Callback }[] = [];
  constructor() { super(); tcp = this; }
  connect() { if (connectError) throw connectError; }
  destroy(error?: Error) {
    this.destroyed = true;
    if (error) this.emit("error", error);
  }
  write(bytes: Buffer, callback?: Callback) { this.writes.push({ bytes, callback }); }
  reply(id: number, type: number, body = "") { this.emit("data", encodeRconPacket(id, type, body)); }
}
class TestDatagram extends EventEmitter {
  sends: { bytes: Buffer; callback: Callback }[] = [];
  close = vi.fn();
  constructor(readonly family: string) { super(); udp = this; }
  send(bytes: Buffer, _port: number, _host: string, callback: Callback) { this.sends.push({ bytes, callback }); }
}

vi.mock("node:net", async (original) => ({
  ...await original<typeof import("node:net")>(),
  get Socket() { return TestSocket; },
}));
vi.mock("node:dgram", () => ({ createSocket: (family: string) => new TestDatagram(family) }));

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => {
  connectError = undefined;
  vi.useRealTimers();
});

async function connected() {
  const client = new RconClient(target.host);
  const ready = client.connect();
  tcp.emit("connect");
  await vi.advanceTimersByTimeAsync(0);
  tcp.reply(1, 2);
  expect(await ready).toBe(true);
  return client;
}

describe("RCON lifecycle", () => {
  it("cancels an in-progress connection and ignores its late connect, data, error and close events", async () => {
    const client = new RconClient({ ...target, password: "fixture" });
    expect(client.timeoutMs).toBe(5000);
    const started = client.connect();
    const stale = tcp;
    await expect(client.authenticate()).rejects.toThrow("already in progress");
    await client.disconnect();
    await expect(started).rejects.toThrow("disconnected");
    expect(stale.destroyed).toBe(true);
    const retry = client.connect();
    tcp.emit("connect");
    await vi.advanceTimersByTimeAsync(0);
    stale.emit("connect");
    stale.reply(1, 2);
    stale.emit("error", new Error("late failure"));
    stale.emit("close");
    expect(client.isAuthenticated).toBe(false);
    expect(stale.writes).toHaveLength(0);
    tcp.reply(1, 2);
    expect(await retry).toBe(true);
    await client.close();
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(["timeout", "closed", "error", "throw"])("settles a connection on %s before connect", async kind => {
    const client = new RconClient(target.host);
    expect(client).toMatchObject({ timeoutMs: 5000, port: 25575 });
    if (kind === "throw") connectError = new Error("invalid port");
    const pending = client.connect();
    if (kind === "timeout") vi.advanceTimersByTime(5000);
    if (kind === "error") tcp.emit("error", new Error("unavailable"));
    if (kind === "closed") tcp.emit("close");
    await expect(pending).rejects.toThrow(/timed out|closed before|invalid port|unavailable/);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("handles a connection closing between the connect event and first write", async () => {
    const pending = new RconClient(target.host).connect();
    tcp.emit("connect");
    tcp.emit("close");
    await expect(pending).rejects.toThrow("not connected");
    expect(tcp.writes).toHaveLength(0);
  });

  it("handles prelude frames, split reads and commands completing out of order", async () => {
    const client = new RconClient(target.host);
    const pending = client.authenticate("fixture");
    tcp.emit("connect");
    await vi.advanceTimersByTimeAsync(0);
    tcp.reply(1, 0);
    await expect(client.send("status")).rejects.toThrow("not authenticated");
    const packet = encodeRconPacket(1, 2, "");
    tcp.emit("data", packet.subarray(0, 6));
    expect(client.isAuthenticated).toBe(false);
    tcp.emit("data", packet.subarray(6));
    expect(await pending).toBe(true);
    const first = client.send("status");
    const second = client.send("list");
    tcp.reply(3, 0, "second");
    tcp.reply(2, 0, "first");
    expect(await Promise.all([first, second])).toEqual(["first", "second"]);
    tcp.writes[1].callback!(new Error("late callback"));
    const again = client.authenticate();
    expect(client.isAuthenticated).toBe(false);
    tcp.reply(4, 2);
    expect(await again).toBe(true);
    await client.close();
  });

  it("settles timeouts and write failures without retaining a pending command or logging its contents", async () => {
    const client = await connected();
    const request = client.send("fixture text");
    vi.advanceTimersByTime(5000);
    await expect(request).rejects.toThrow(/^RCON command timed out after 5000ms$/);
    const writeFailed = client.send("status");
    tcp.writes.at(-1)!.callback!(new Error("write failed"));
    await expect(writeFailed).rejects.toThrow("write failed");
    vi.spyOn(tcp, "write").mockImplementationOnce(() => { throw new Error("write threw"); });
    await expect(client.send("list")).rejects.toThrow("write threw");
    expect(vi.getTimerCount()).toBe(0);
    await client.disconnect();
  });

  it("supports an auth-only check and parses a Source player count", async () => {
    const check = probe({ ...target, protocol: "rcon" });
    tcp.emit("connect");
    await vi.advanceTimersByTimeAsync(0);
    tcp.reply(1, 2);
    expect(await check).toMatchObject({ online: true, details: undefined });
    const status = probe({ ...target, protocol: "rcon", rconPassword: "fixture", command: "status" });
    tcp.emit("connect");
    await vi.advanceTimersByTimeAsync(0);
    tcp.reply(1, 2);
    await vi.advanceTimersByTimeAsync(0);
    tcp.reply(2, 0, "players : 4 humans, 1 bot (32 max)");
    expect(await status).toMatchObject({ online: true, playersOnline: 4, maxPlayers: 32 });
    expect(tcp.destroyed).toBe(true);
  });
});

function statusPacket(json: unknown) {
  const bytes = Buffer.from(JSON.stringify(json));
  const packet = Buffer.concat([Buffer.of(0), encodeVarInt(bytes.length), bytes]);
  return Buffer.concat([encodeVarInt(packet.length), packet]);
}

describe("TCP and Minecraft status", () => {
  it("defaults to TCP, ignores late events and handles a TCP deadline", async () => {
    const check = probe(target);
    tcp.emit("connect");
    tcp.emit("error", new Error("late"));
    expect(await check).toMatchObject({ online: true, protocol: "tcp" });
    const explicit = probe({ ...target, protocol: "tcp", timeoutMs: 100 });
    vi.advanceTimersByTime(100);
    expect(await explicit).toMatchObject({ online: false, error: expect.stringMatching(/timed out/) });
    expect(tcp.destroyed).toBe(true);
  });

  it("waits for split packet lengths and bodies and reads nested MOTD text", async () => {
    const check = probe({ ...target, protocol: "mineflayer" });
    tcp.emit("connect");
    const frame = statusPacket({
      description: { extra: ["§aWelcome", null, { text: "!" }] },
      players: { sample: [{ name: "Test" }, null, { name: 1 }, {}] },
      modinfo: { payload: "x".repeat(128) },
    });
    tcp.emit("data", frame.subarray(0, 1));
    tcp.emit("data", frame.subarray(1, 10));
    expect(tcp.destroyed).toBe(false);
    tcp.emit("data", frame.subarray(10));
    expect(await check).toMatchObject({
      online: true, serverName: "Welcome!", playersOnline: 0, maxPlayers: 0, playerList: ["Test"],
    });
  });

  it("accepts a status object with no optional metadata", async () => {
    const check = probeMinecraftSLP(target.host, target.port);
    tcp.emit("data", statusPacket({}));
    expect(await check).toMatchObject({ online: true, serverName: undefined, playerList: undefined });
  });

  it.each([
    [Buffer.of(2, 0, 4), /JSON length/],
    [Buffer.alloc(1024 * 1024 + 1), /byte limit/],
    [statusPacket([]), /status object/],
    [statusPacket("offline"), /status object/],
  ] as const)("rejects an invalid Minecraft response (%#)", async (packet, reason) => {
    const check = probeMinecraftSLP(target.host, target.port);
    tcp.emit("data", packet);
    expect(await check).toMatchObject({ online: false, error: expect.stringMatching(reason) });
    expect(tcp.destroyed).toBe(true);
  });

  it("closes the status socket on timeout", async () => {
    const check = probeMinecraftSLP(target.host, target.port, 100);
    vi.advanceTimersByTime(100);
    expect(await check).toMatchObject({ online: false, error: expect.stringMatching(/timed out/) });
    expect(tcp.destroyed).toBe(true);
  });
});

describe("A2S results and cleanup", () => {
  const header = Buffer.concat([Buffer.of(255, 255, 255, 255, 0x49, 17), Buffer.from("Test\0map\0folder\0mode\0")]);
  const challenge = Buffer.of(255, 255, 255, 255, 0x41, 1, 2, 3, 4);

  it("handles IPv6, ignores non-info packets and supports a missing version", async () => {
    const check = new UniversalHealthProbe().probeA2S("::1", target.port);
    expect(udp.family).toBe("udp6");
    const sender = { ...remote, address: "::1" };
    for (const packet of [Buffer.of(1), Buffer.alloc(5), challenge.subarray(0, 5)]) {
      udp.emit("message", packet, sender);
    }
    expect(udp.close).not.toHaveBeenCalled();
    udp.emit("message", Buffer.concat([header, Buffer.alloc(9)]), sender);
    udp.emit("error", new Error("late failure"));
    expect(await check).toMatchObject({ online: true, serverName: "Test", version: "" });
    expect(udp.close).toHaveBeenCalledOnce();
  });

  it("rejects an incomplete fixed-length block following the strings", async () => {
    const check = probeA2S(target.host, target.port);
    udp.emit("message", Buffer.concat([header, Buffer.alloc(8)]), remote);
    expect(await check).toMatchObject({ online: false, error: expect.stringMatching(/truncated packet/) });
  });

  it.each(["initial", "challenge", "event"])("handles a failed %s send", async stage => {
    const check = probeA2S(target.host, target.port);
    const err = new Error("send failed");
    if (stage === "challenge") udp.emit("message", challenge, remote);
    if (stage === "event") udp.emit("error", err);
    else udp.sends.at(-1)!.callback(err);
    expect(await check).toMatchObject({ online: false, error: err.message });
    expect(udp.close).toHaveBeenCalledOnce();
  });
});
