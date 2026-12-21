import net from "node:net";
import { expect, it } from "vitest";
import { probeMinecraftSLP, encodeVarInt } from "../src/health-probe.js";

it("rejects oversized Minecraft status packets before buffering their declared payload", async () => {
  const peers = new Set<net.Socket>();
  const server = net.createServer(socket => { peers.add(socket); socket.on("error", () => {}); socket.once("data", () => socket.write(encodeVarInt(2 * 1024 * 1024))); });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  try {
    const result = await probeMinecraftSLP("127.0.0.1", (server.address() as net.AddressInfo).port, 1000);
    expect(result.online).toBe(false);
  } finally { for (const peer of peers) peer.destroy(); await new Promise<void>(resolve => server.close(() => resolve())); }
});
