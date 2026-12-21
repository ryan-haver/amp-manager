import * as dgram from "node:dgram";
import * as net from "node:net";
import { EventEmitter } from "node:events";
import type { ServerHealthProbeResult } from "@amp-manager/types";

export const RCON_PACKET_TYPE = {
  SERVERDATA_AUTH: 3,
  SERVERDATA_AUTH_RESPONSE: 2,
  SERVERDATA_EXECCOMMAND: 2,
  SERVERDATA_RESPONSE_VALUE: 0,
} as const;

export interface RconClientOptions {
  host: string;
  port: number;
  password: string;
  timeoutMs?: number;
}

export interface RconPacket {
  size: number;
  id: number;
  type: number;
  body: string;
}

export interface UnifiedProbeOptions {
  host: string;
  port: number;
  protocol?: "a2s" | "mineflayer" | "rcon" | "tcp";
  rconPassword?: string;
  command?: string;
  timeoutMs?: number;
}

export type RconProbeResult = ServerHealthProbeResult & {
  response?: string;
};

/**
 * Encodes a 32-bit integer as a Minecraft protocol VarInt.
 */
export function encodeVarInt(value: number): Buffer {
  const bytes: number[] = [];
  let val = value >>> 0;
  do {
    let temp = val & 0x7f;
    val >>>= 7;
    if (val !== 0) {
      temp |= 0x80;
    }
    bytes.push(temp);
  } while (val !== 0);
  return Buffer.from(bytes);
}

/**
 * Decodes a Minecraft protocol VarInt from a buffer at the given offset.
 * Returns null if the buffer does not yet contain all bytes of the VarInt.
 */
export function decodeVarInt(
  buffer: Buffer,
  offset = 0
): { value: number; bytesRead: number } | null {
  let numRead = 0;
  let result = 0;
  let read: number;

  do {
    if (offset + numRead >= buffer.length) {
      return null;
    }
    read = buffer[offset + numRead];
    const value = read & 0x7f;
    result |= value << (7 * numRead);
    numRead++;
    if (numRead >= 5 && (read & 0x80) !== 0) {
      throw new Error("VarInt is too big (exceeds 5 bytes)");
    }
  } while ((read & 0x80) !== 0);

  return { value: result, bytesRead: numRead };
}

/**
 * Encodes a Valve Source RCON TCP packet.
 */
export function encodeRconPacket(id: number, type: number, body: string): Buffer {
  const bodyBuffer = Buffer.from(body, "utf8");
  const size = 4 + 4 + bodyBuffer.length + 2;
  const packet = Buffer.alloc(4 + size);
  packet.writeInt32LE(size, 0);
  packet.writeInt32LE(id, 4);
  packet.writeInt32LE(type, 8);
  bodyBuffer.copy(packet, 12);
  packet.writeUInt8(0, 12 + bodyBuffer.length);
  packet.writeUInt8(0, 13 + bodyBuffer.length);
  return packet;
}

/**
 * Decodes a single Valve Source RCON packet from the start of a buffer.
 * Returns null if the full packet has not arrived yet.
 */
export function decodeRconPacket(
  buffer: Buffer
): { packet: RconPacket; bytesConsumed: number } | null {
  if (buffer.length < 4) {
    return null;
  }
  const size = buffer.readInt32LE(0);
  if (size < 10 || size > 65536) {
    throw new Error(`Invalid RCON packet size: ${size}`);
  }
  const totalBytes = 4 + size;
  if (buffer.length < totalBytes) {
    return null;
  }
  const id = buffer.readInt32LE(4);
  const type = buffer.readInt32LE(8);
  const body = buffer.subarray(12, totalBytes - 2).toString("utf8");
  return {
    packet: { size, id, type, body },
    bytesConsumed: totalBytes,
  };
}

interface PendingRconRequest {
  /** Returns true once the packet settles this request. */
  onPacket: (packet: RconPacket) => boolean;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

/**
 * Valve Source RCON TCP Client compatible with Minecraft, Palworld, ARK, Rust,
 * Project Zomboid, CS2, Factorio, and Satisfactory.
 *
 * Transport failures never surface as an unhandled `'error'` event: every
 * in-flight request is rejected with the real cause, and `'error'` is emitted
 * only when a listener is attached.
 */
export class RconClient extends EventEmitter {
  public readonly host: string;
  public readonly port: number;
  private password: string;
  public readonly timeoutMs: number;
  private socket: net.Socket | null = null;
  private recvBuffer: Buffer = Buffer.alloc(0);
  private nextRequestId = 1;
  private authenticated = false;
  private authenticating = false;
  private cancelOpening?: (error: Error) => void;
  private pending: PendingRconRequest[] = [];

  constructor(
    optionsOrHost: RconClientOptions | string,
    port?: number,
    password?: string,
    timeoutMs?: number
  ) {
    super();
    if (typeof optionsOrHost === "string") {
      this.host = optionsOrHost;
      this.port = port ?? 25575;
      this.password = password ?? "";
      this.timeoutMs = timeoutMs ?? 5000;
    } else {
      this.host = optionsOrHost.host;
      this.port = optionsOrHost.port;
      this.password = optionsOrHost.password;
      this.timeoutMs = optionsOrHost.timeoutMs ?? 5000;
    }
  }

  public get isAuthenticated(): boolean {
    return this.authenticated;
  }

  /**
   * Opens TCP connection to the RCON server and authenticates using the configured password.
   */
  public async connect(): Promise<boolean> {
    return this.authenticate();
  }

  private openSocket(): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const socket = new net.Socket();
      let opening = true;
      const complete = () => {
        opening = false;
        this.cancelOpening = undefined;
        clearTimeout(timer);
      };
      const ready = () => {
        complete();
        this.recvBuffer = Buffer.alloc(0);
        this.socket = socket;
        resolve();
      };
      const cancel = (error: Error) => {
        complete();
        socket.off("connect", ready);
        socket.destroy();
        reject(error);
      };
      this.cancelOpening = cancel;
      const timer = setTimeout(() => cancel(
        new Error(`RCON TCP connection timed out after ${this.timeoutMs}ms (${this.host}:${this.port})`)
      ), this.timeoutMs);

      socket.once("connect", ready);
      socket.on("error", (err) => {
        if (opening) cancel(err);
        else this.failConnection(socket, err);
      });

      socket.on("data", (chunk: Buffer) => {
        if (this.socket !== socket) {
          return;
        }
        this.recvBuffer = Buffer.concat([this.recvBuffer, chunk]);
        this.processIncomingBuffer(socket);
      });

      socket.once("close", () => {
        if (opening) {
          complete();
          reject(new Error(`RCON connection closed before it was established (${this.host}:${this.port})`));
        }
        // A stale socket closing late must not tear down a newer connection.
        if (this.socket === socket) {
          this.authenticated = false;
          this.socket = null;
          this.recvBuffer = Buffer.alloc(0);
          this.rejectPending(new Error("RCON connection closed by the server"));
        }
        this.emit("close");
      });

      try {
        socket.connect(this.port, this.host);
      } catch (error) {
        cancel(error as Error);
      }
    });
  }

  private rejectPending(error: Error): void {
    const pending = this.pending;
    this.pending = [];
    for (const request of pending) {
      clearTimeout(request.timer);
      request.reject(error);
    }
  }

  private removePending(request: PendingRconRequest): boolean {
    const index = this.pending.indexOf(request);
    if (index === -1) {
      return false;
    }
    this.pending.splice(index, 1);
    clearTimeout(request.timer);
    return true;
  }

  /** Tears the connection down and settles everything waiting on it with the real cause. */
  private failConnection(socket: net.Socket, error: Error): void {
    const wasCurrent = this.socket === socket;
    if (wasCurrent) {
      this.authenticated = false;
      this.socket = null;
      this.recvBuffer = Buffer.alloc(0);
    }
    if (!socket.destroyed) {
      socket.destroy();
    }
    if (!wasCurrent) {
      return;
    }
    this.rejectPending(error);
    if (this.listenerCount("error") > 0) {
      this.emit("error", error);
    }
  }

  private processIncomingBuffer(socket: net.Socket): void {
    while (this.socket === socket && this.recvBuffer.length >= 4) {
      let decoded: { packet: RconPacket; bytesConsumed: number } | null = null;
      try {
        decoded = decodeRconPacket(this.recvBuffer);
      } catch (err) {
        // The byte stream is desynchronised (or this is not an RCON endpoint);
        // nothing after this point can be framed, so drop the connection.
        this.failConnection(socket, err as Error);
        return;
      }

      if (!decoded) {
        break;
      }

      this.recvBuffer = this.recvBuffer.subarray(decoded.bytesConsumed);
      const { packet } = decoded;
      this.emit("packet", packet);

      for (let i = 0; i < this.pending.length; i++) {
        const request = this.pending[i];
        if (request.onPacket(packet)) {
          this.removePending(request);
          break;
        }
      }
    }
  }

  private sendRequest<T>(
    packet: Buffer,
    timeoutMessage: string,
    match: (incoming: RconPacket) => { value: T } | null
  ): Promise<T> {
    const socket = this.socket;
    if (!socket || socket.destroyed) {
      return Promise.reject(new Error("RCON socket is not connected"));
    }
    return new Promise<T>((resolve, reject) => {
      const request: PendingRconRequest = {
        onPacket: (incoming) => {
          const outcome = match(incoming);
          if (!outcome) {
            return false;
          }
          resolve(outcome.value);
          return true;
        },
        reject,
        timer: setTimeout(() => {
          this.removePending(request);
          reject(new Error(timeoutMessage));
        }, this.timeoutMs),
      };
      this.pending.push(request);
      try {
        socket.write(packet, (err) => {
          if (err && this.removePending(request)) reject(err);
        });
      } catch (error) {
        this.removePending(request);
        reject(error);
      }
    });
  }

  /**
   * Sends a SERVERDATA_AUTH (3) packet and resolves true if authenticated, false if rejected (id === -1).
   */
  public async authenticate(password?: string): Promise<boolean> {
    if (this.authenticating) throw new Error("RCON authentication already in progress");
    this.authenticating = true;
    this.authenticated = false;
    try {
      if (password !== undefined) {
        this.password = password;
      }
      if (!this.socket || this.socket.destroyed) {
        await this.openSocket();
      }

      const reqId = this.nextRequestId++;
      const packet = encodeRconPacket(
        reqId,
        RCON_PACKET_TYPE.SERVERDATA_AUTH,
        this.password
      );

      return await this.sendRequest<boolean>(
        packet,
        `RCON authentication timed out after ${this.timeoutMs}ms`,
        (incoming) => {
          if (incoming.id === -1) {
            this.authenticated = false;
            return { value: false };
          }
          // Ignore the empty prelude SERVERDATA_RESPONSE_VALUE (0) some servers
          // send before the SERVERDATA_AUTH_RESPONSE (2).
          if (
            incoming.id === reqId &&
            incoming.type === RCON_PACKET_TYPE.SERVERDATA_AUTH_RESPONSE
          ) {
            this.authenticated = true;
            return { value: true };
          }
          return null;
        }
      );
    } finally {
      this.authenticating = false;
    }
  }

  /**
   * Sends a SERVERDATA_EXECCOMMAND (2) packet and resolves with the server's text response.
   */
  public async execute(command: string): Promise<string> {
    if (!this.socket || this.socket.destroyed) {
      throw new Error("RCON socket is not connected");
    }
    if (!this.authenticated) {
      throw new Error("RCON client is not authenticated");
    }

    const reqId = this.nextRequestId++;
    const packet = encodeRconPacket(
      reqId,
      RCON_PACKET_TYPE.SERVERDATA_EXECCOMMAND,
      command
    );

    return this.sendRequest<string>(
      packet,
      `RCON command timed out after ${this.timeoutMs}ms`,
      (incoming) => (incoming.id === reqId ? { value: incoming.body } : null)
    );
  }

  /**
   * Alias for execute(command).
   */
  public async send(command: string): Promise<string> {
    return this.execute(command);
  }

  /**
   * Closes the underlying TCP socket and rejects any request still in flight.
   */
  public async disconnect(): Promise<void> {
    this.cancelOpening?.(new Error("RCON client disconnected"));
    this.authenticated = false;
    this.recvBuffer = Buffer.alloc(0);
    const sock = this.socket;
    this.socket = null;
    this.rejectPending(new Error("RCON client disconnected"));
    if (sock && !sock.destroyed) {
      sock.destroy();
    }
  }

  /**
   * Alias for disconnect().
   */
  public async close(): Promise<void> {
    return this.disconnect();
  }
}

function readNullTerminatedString(
  buf: Buffer,
  offset: number
): { value: string; nextOffset: number } {
  let end = offset;
  while (end < buf.length && buf[end] !== 0x00) {
    end++;
  }
  if (end >= buf.length) {
    throw new Error("unterminated string (truncated packet)");
  }
  const value = buf.subarray(offset, end).toString("utf8");
  return {
    value,
    nextOffset: end + 1,
  };
}

/** A2S servers may re-challenge; anything beyond a few rounds is a broken or hostile peer. */
const A2S_MAX_CHALLENGE_ROUNDS = 3;

function extractMinecraftDescription(desc: unknown): string {
  if (typeof desc === "string") {
    return desc.replace(/§[0-9a-fk-or]/gi, "").trim();
  }
  if (desc && typeof desc === "object") {
    const obj = desc as { text?: string; extra?: unknown[] };
    let text = typeof obj.text === "string" ? obj.text : "";
    if (Array.isArray(obj.extra)) {
      for (const item of obj.extra) {
        text += extractMinecraftDescription(item);
      }
    }
    return text.replace(/§[0-9a-fk-or]/gi, "").trim();
  }
  return "";
}

/**
 * Sends a Valve A2S_INFO UDP query, handles 0x41 challenge tokens automatically,
 * and parses the 0x49 info packet.
 */
export async function probeA2S(
  host: string,
  port: number,
  timeoutMs = 3000
): Promise<ServerHealthProbeResult> {
  const startTime = Date.now();
  const baseRequest = Buffer.from([
    0xff,
    0xff,
    0xff,
    0xff,
    0x54,
    ...Buffer.from("Source Engine Query\0", "ascii"),
  ]);

  return new Promise<ServerHealthProbeResult>((resolve) => {
    const socket = dgram.createSocket(net.isIPv6(host) ? "udp6" : "udp4");
    let settled = false;
    let challengeRounds = 0;

    const finish = (result: ServerHealthProbeResult) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      try {
        socket.close();
      } catch {
        // Ignore close error
      }
      resolve(result);
    };

    const timer = setTimeout(() => {
      finish({
        online: false,
        protocol: "a2s",
        host,
        port,
        latencyMs: Date.now() - startTime,
        error: `A2S UDP query timed out after ${timeoutMs}ms`,
      });
    }, timeoutMs);

    socket.on("error", (err) => {
      finish({
        online: false,
        protocol: "a2s",
        host,
        port,
        latencyMs: Date.now() - startTime,
        error: err.message,
      });
    });

    socket.on("message", (msg: Buffer, rinfo: dgram.RemoteInfo) => {
      // Only the queried endpoint may answer; UDP replies are otherwise trivially spoofable.
      if (rinfo.port !== port || (net.isIPv4(host) && rinfo.address !== host)) {
        return;
      }
      if (msg.length < 5 || msg.readInt32LE(0) !== -1) {
        return;
      }

      const headerType = msg[4];

      // 0x41 ('A') -> Challenge response; re-send A2S_INFO with 4-byte challenge token appended
      if (headerType === 0x41 && msg.length >= 9) {
        if (++challengeRounds > A2S_MAX_CHALLENGE_ROUNDS) {
          finish({
            online: false,
            protocol: "a2s",
            host,
            port,
            latencyMs: Date.now() - startTime,
            error: `A2S server issued more than ${A2S_MAX_CHALLENGE_ROUNDS} challenges without answering`,
          });
          return;
        }
        const challengeToken = msg.subarray(5, 9);
        const challengeRequest = Buffer.concat([baseRequest, challengeToken]);
        socket.send(challengeRequest, port, host, (err) => {
          if (err) {
            finish({
              online: false,
              protocol: "a2s",
              host,
              port,
              latencyMs: Date.now() - startTime,
              error: err.message,
            });
          }
        });
        return;
      }

      // 0x49 ('I') -> Standard Source Engine A2S_INFO response
      if (headerType === 0x49 && msg.length >= 6) {
        try {
          const protocolVersion = msg[5];
          let offset = 6;

          const nameRes = readNullTerminatedString(msg, offset);
          const serverName = nameRes.value;
          offset = nameRes.nextOffset;

          const mapRes = readNullTerminatedString(msg, offset);
          const map = mapRes.value;
          offset = mapRes.nextOffset;

          const folderRes = readNullTerminatedString(msg, offset);
          const folder = folderRes.value;
          offset = folderRes.nextOffset;

          const gameRes = readNullTerminatedString(msg, offset);
          const gameMode = gameRes.value;
          offset = gameRes.nextOffset;

          // appId (2) + players, maxPlayers, bots, serverType, environment, visibility, vac (7)
          if (offset + 9 > msg.length) {
            throw new Error("truncated packet");
          }
          const appId = msg.readUInt16LE(offset);
          offset += 2;

          const playersOnline = msg.readUInt8(offset++);
          const maxPlayers = msg.readUInt8(offset++);
          const bots = msg.readUInt8(offset++);
          const serverType = String.fromCharCode(msg.readUInt8(offset++));
          const environment = String.fromCharCode(msg.readUInt8(offset++));
          const visibility = msg.readUInt8(offset++);
          const vac = msg.readUInt8(offset++);

          let version = "";
          if (offset < msg.length) {
            const verRes = readNullTerminatedString(msg, offset);
            version = verRes.value;
          }

          finish({
            online: true,
            protocol: "a2s",
            host,
            port,
            latencyMs: Date.now() - startTime,
            serverName,
            map,
            gameMode,
            version,
            playersOnline,
            maxPlayers,
            details: {
              protocolVersion,
              folder,
              appId,
              bots,
              serverType,
              environment,
              visibility,
              vac,
            },
          });
        } catch (err) {
          finish({
            online: false,
            protocol: "a2s",
            host,
            port,
            latencyMs: Date.now() - startTime,
            error: `Failed to parse A2S_INFO packet: ${(err as Error).message}`,
          });
        }
      }
    });

    socket.send(baseRequest, port, host, (err) => {
      if (err) {
        finish({
          online: false,
          protocol: "a2s",
          host,
          port,
          latencyMs: Date.now() - startTime,
          error: err.message,
        });
      }
    });
  });
}

/**
 * Sends a Minecraft 1.7+ Server List Ping (SLP) VarInt handshake + status request over TCP
 * and parses the JSON status payload.
 */
export async function probeMinecraftSLP(
  host: string,
  port: number,
  timeoutMs = 3000
): Promise<ServerHealthProbeResult> {
  const startTime = Date.now();

  return new Promise<ServerHealthProbeResult>((resolve) => {
    const socket = new net.Socket();
    let settled = false;
    let recvBuffer = Buffer.alloc(0);

    const finish = (result: ServerHealthProbeResult) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      resolve(result);
    };

    const timer = setTimeout(() => {
      finish({
        online: false,
        protocol: "mineflayer",
        host,
        port,
        latencyMs: Date.now() - startTime,
        error: `Minecraft SLP query timed out after ${timeoutMs}ms`,
      });
    }, timeoutMs);

    socket.once("error", (err) => {
      finish({
        online: false,
        protocol: "mineflayer",
        host,
        port,
        latencyMs: Date.now() - startTime,
        error: err.message,
      });
    });

    // A server with enable-status=false (or a non-Minecraft listener) just closes.
    socket.once("close", () => {
      finish({
        online: false,
        protocol: "mineflayer",
        host,
        port,
        latencyMs: Date.now() - startTime,
        error: "Connection closed before a Minecraft status response was received",
      });
    });

    socket.once("connect", () => {
      // Build Handshake packet (Packet ID 0x00)
      const packetId = encodeVarInt(0x00);
      const protocolVersion = encodeVarInt(760);
      const hostBytes = Buffer.from(host, "utf8");
      const hostLen = encodeVarInt(hostBytes.length);
      const portBytes = Buffer.alloc(2);
      portBytes.writeUInt16BE(port, 0);
      const nextState = encodeVarInt(1); // 1 = Status

      const handshakePayload = Buffer.concat([
        packetId,
        protocolVersion,
        hostLen,
        hostBytes,
        portBytes,
        nextState,
      ]);
      const handshakePacket = Buffer.concat([
        encodeVarInt(handshakePayload.length),
        handshakePayload,
      ]);

      // Status Request packet (length = 1, packetId = 0x00)
      const statusRequestPacket = Buffer.from([0x01, 0x00]);

      socket.write(Buffer.concat([handshakePacket, statusRequestPacket]));
    });

    socket.on("data", (chunk: Buffer) => {
      if (recvBuffer.length + chunk.length > 1024 * 1024) { socket.destroy(new Error("Minecraft status response byte limit exceeded")); return; }
      recvBuffer = Buffer.concat([recvBuffer, chunk]);

      try {
        const packetLenVarInt = decodeVarInt(recvBuffer, 0);
        if (!packetLenVarInt) {
          return;
        }

        if (packetLenVarInt.value < 0 || packetLenVarInt.value > 1024 * 1024) throw new Error("Minecraft packet length limit exceeded");
        const totalExpectedBytes = packetLenVarInt.bytesRead + packetLenVarInt.value;
        if (recvBuffer.length < totalExpectedBytes) {
          return;
        }

        // The whole packet has arrived: decode strictly inside it, so a short
        // or malformed body is a parse error rather than a wait for the timeout.
        const packet = recvBuffer.subarray(packetLenVarInt.bytesRead, totalExpectedBytes);
        let offset = 0;
        const packetIdVarInt = decodeVarInt(packet, offset);
        if (!packetIdVarInt) {
          throw new Error("Truncated Minecraft status packet");
        }
        if (packetIdVarInt.value !== 0x00) {
          throw new Error(`Unexpected Minecraft packet id ${packetIdVarInt.value}`);
        }
        offset += packetIdVarInt.bytesRead;

        const jsonLenVarInt = decodeVarInt(packet, offset);
        if (!jsonLenVarInt) {
          throw new Error("Truncated Minecraft status packet");
        }
        offset += jsonLenVarInt.bytesRead;
        if (jsonLenVarInt.value < 0 || jsonLenVarInt.value > 1024 * 1024 || offset + jsonLenVarInt.value > packet.length) throw new Error("Invalid Minecraft JSON length");

        const jsonBytes = packet.subarray(
          offset,
          offset + jsonLenVarInt.value
        );
        const statusJson = JSON.parse(jsonBytes.toString("utf8")) as {
          version?: { name?: string; protocol?: number };
          players?: {
            max?: number;
            online?: number;
            sample?: Array<{ name?: string; id?: string }>;
          };
          description?: unknown;
          enforcesSecureChat?: boolean;
          modinfo?: unknown;
          forgeData?: unknown;
        };

        if (!statusJson || typeof statusJson !== "object" || Array.isArray(statusJson)) {
          throw new Error("Expected Minecraft status object");
        }
        const serverName = extractMinecraftDescription(statusJson.description);
        const version = statusJson.version?.name;
        const playersOnline = statusJson.players?.online ?? 0;
        const maxPlayers = statusJson.players?.max ?? 0;
        const playerList = Array.isArray(statusJson.players?.sample)
          ? statusJson.players!.sample
              .map((p) => p?.name)
              .filter((n): n is string => typeof n === "string" && n.length > 0)
          : undefined;

        finish({
          online: true,
          protocol: "mineflayer",
          host,
          port,
          latencyMs: Date.now() - startTime,
          serverName: serverName || undefined,
          version,
          playersOnline,
          maxPlayers,
          playerList,
          details: {
            protocol: statusJson.version?.protocol,
            modinfo: statusJson.modinfo ?? statusJson.forgeData,
          },
        });
      } catch (err) {
        finish({
          online: false,
          protocol: "mineflayer",
          host,
          port,
          latencyMs: Date.now() - startTime,
          error: `Failed to parse Minecraft SLP response: ${(err as Error).message}`,
        });
      }
    });

    socket.connect(port, host);
  });
}

/**
 * Probes a server via Valve Source RCON TCP protocol (SERVERDATA_AUTH + optional SERVERDATA_EXECCOMMAND).
 */
export async function probeRcon(
  host: string,
  port: number,
  password: string,
  command?: string,
  timeoutMs = 5000
): Promise<RconProbeResult> {
  const startTime = Date.now();
  const client = new RconClient({ host, port, password, timeoutMs });

  try {
    const authenticated = await client.connect();
    if (!authenticated) {
      await client.disconnect();
      return {
        online: false,
        protocol: "rcon",
        host,
        port,
        latencyMs: Date.now() - startTime,
        rconAuthenticated: false,
        error: "RCON authentication failed (invalid password)",
      };
    }

    let response: string | undefined;
    let playersOnline: number | undefined;
    let maxPlayers: number | undefined;

    if (command !== undefined) {
      response = await client.execute(command);
      // Extract player count if standard Minecraft / Source / Palworld status output is returned
      const mcListMatch =
        /There\s+are\s+(\d+)\s+of\s+a\s+max(?:\s+of)?\s+(\d+)\s+players\s+online/i.exec(
          response
        );
      if (mcListMatch) {
        playersOnline = Number(mcListMatch[1]);
        maxPlayers = Number(mcListMatch[2]);
      } else {
        const sourceStatusMatch =
          /players\s*:\s*(\d+)\s+humans?.*?(\d+)\s+max/i.exec(response);
        if (sourceStatusMatch) {
          playersOnline = Number(sourceStatusMatch[1]);
          maxPlayers = Number(sourceStatusMatch[2]);
        }
      }
    }

    await client.disconnect();
    return {
      online: true,
      protocol: "rcon",
      host,
      port,
      latencyMs: Date.now() - startTime,
      rconAuthenticated: true,
      playersOnline,
      maxPlayers,
      response,
      details: response !== undefined ? { response } : undefined,
    };
  } catch (err) {
    await client.disconnect();
    return {
      online: false,
      protocol: "rcon",
      host,
      port,
      latencyMs: Date.now() - startTime,
      rconAuthenticated: false,
      error: (err as Error).message,
    };
  }
}

/**
 * Performs a fast TCP connection latency probe.
 */
export async function probeTcp(
  host: string,
  port: number,
  timeoutMs = 3000
): Promise<ServerHealthProbeResult> {
  const startTime = Date.now();

  return new Promise<ServerHealthProbeResult>((resolve) => {
    const socket = new net.Socket();
    let settled = false;

    const finish = (result: ServerHealthProbeResult) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      resolve(result);
    };

    const timer = setTimeout(() => {
      finish({
        online: false,
        protocol: "tcp",
        host,
        port,
        latencyMs: Date.now() - startTime,
        error: `TCP connect timed out after ${timeoutMs}ms`,
      });
    }, timeoutMs);

    socket.once("connect", () => {
      finish({
        online: true,
        protocol: "tcp",
        host,
        port,
        latencyMs: Date.now() - startTime,
      });
    });

    socket.once("error", (err) => {
      finish({
        online: false,
        protocol: "tcp",
        host,
        port,
        latencyMs: Date.now() - startTime,
        error: err.message,
      });
    });

    socket.connect(port, host);
  });
}

/**
 * Unified health probe dispatcher supporting A2S UDP, Minecraft SLP TCP, Source RCON TCP, and raw TCP.
 */
export async function probe(
  options: UnifiedProbeOptions
): Promise<ServerHealthProbeResult> {
  const protocol = options.protocol ?? "tcp";
  switch (protocol) {
    case "a2s":
      return probeA2S(options.host, options.port, options.timeoutMs);
    case "mineflayer":
      return probeMinecraftSLP(options.host, options.port, options.timeoutMs);
    case "rcon":
      return probeRcon(
        options.host,
        options.port,
        options.rconPassword ?? "",
        options.command,
        options.timeoutMs
      );
    case "tcp":
    default:
      return probeTcp(options.host, options.port, options.timeoutMs);
  }
}

/**
 * Class wrapper providing instance and static access to all AMP game server health probes.
 */
export class UniversalHealthProbe {
  public async probeA2S(
    host: string,
    port: number,
    timeoutMs?: number
  ): Promise<ServerHealthProbeResult> {
    return probeA2S(host, port, timeoutMs);
  }

  public async probeMinecraftSLP(
    host: string,
    port: number,
    timeoutMs?: number
  ): Promise<ServerHealthProbeResult> {
    return probeMinecraftSLP(host, port, timeoutMs);
  }

  public async probeRcon(
    host: string,
    port: number,
    password: string,
    command?: string,
    timeoutMs?: number
  ): Promise<RconProbeResult> {
    return probeRcon(host, port, password, command, timeoutMs);
  }

  public async probeTcp(
    host: string,
    port: number,
    timeoutMs?: number
  ): Promise<ServerHealthProbeResult> {
    return probeTcp(host, port, timeoutMs);
  }

  public async probe(
    options: UnifiedProbeOptions
  ): Promise<ServerHealthProbeResult> {
    return probe(options);
  }
}
