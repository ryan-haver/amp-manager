import { describe, it, expect, afterEach } from "vitest";
import * as dgram from "node:dgram";
import * as net from "node:net";
import {
  UniversalLogAnalyzer,
  UniversalHealthProbe,
  RconClient,
  RCON_PACKET_TYPE,
  encodeVarInt,
  decodeVarInt,
  encodeRconPacket,
  decodeRconPacket,
  type ErrorCategory,
} from "../src/index.js";

describe("UniversalLogAnalyzer", () => {
  it("parses Minecraft/Log4j logs and identifies Mixin, Dependency, Recipe, Tag, and OutOfMemory categories", () => {
    const analyzer = new UniversalLogAnalyzer();
    const mcLog = [
      "[12:00:01] [main/INFO] [cpw.mods.modlauncher.Launcher/MODLAUNCHER]: ModLauncher running",
      "[12:00:02] [main/ERROR] [mixin]: Mixin failed to apply mixins.create.json:ContraptionMixin -> Target method not found",
      "org.spongepowered.asm.mixin.transformer.throwables.InvalidInjectionException: Critical injection failure",
      "    at org.spongepowered.asm.mixin.injection.struct.InjectionInfo.PreInject(InjectionInfo.java:438)",
      "[12:00:03] [main/ERROR] [neoforge]: Missing mandatory dependencies: mod create requires mod flywheel",
      "[12:00:04] [Server thread/WARN] [minecraft/RecipeManager]: Parsing error loading recipe create:mechanical_crafting/crushing_wheel: Unknown item in recipe",
      "[12:00:05] [Server thread/ERROR] [minecraft/TagLoader]: Couldn't load tag minecraft:mineable/pickaxe as it is missing references",
      "[12:00:06] [Server thread/FATAL] [net.minecraft.server.MinecraftServer/]: Encountered an unexpected exception",
      "java.lang.OutOfMemoryError: Java heap space",
      "    at java.base/java.util.Arrays.copyOf(Arrays.java:3512)",
    ].join("\n");

    const report = analyzer.parseLogs(mcLog, {
      logPath: "/logs/latest.log",
    });

    expect(report.gameFamily).toBe("minecraft");
    expect(report.totalLines).toBe(10);
    expect(report.summary.totalErrors).toBe(4);
    expect(report.summary.totalWarnings).toBe(1);
    expect(report.summary.requiresImmediateAction).toBe(true);

    const categories = report.rootCauses.map((rc) => rc.category);
    expect(categories).toContain("Mixin");
    expect(categories).toContain("Dependency");
    expect(categories).toContain("Recipe");
    expect(categories).toContain("Tag");
    expect(categories).toContain("OutOfMemory");

    const mixinCause = report.rootCauses.find((r) => r.category === "Mixin")!;
    expect(mixinCause.severity).toBe("Critical");
    expect(mixinCause.affectedModsOrPlugins).toContain("create");
    expect(mixinCause.affectedModsOrPlugins).not.toContain("mixin");
    expect(mixinCause.suggestedSolutions.length).toBeGreaterThan(0);
  });

  it("parses Unreal Engine (Palworld/ARK) logs and identifies Network, SaveCorruption, and NativeCrash", () => {
    const analyzer = new UniversalLogAnalyzer();
    const ueLog = [
      "[2026.10.14-12.00.01:123][  0]LogInit: Display: Starting PalServer",
      "[2026.10.14-12.00.05:456][ 12]LogPal: Error: Failed to read Level.sav: World header invalid",
      "[2026.10.14-12.00.10:789][ 44]LogNet: Error: UNetDriver::TickDispatch: NetDriver timeout waiting for client",
      "[2026.10.14-12.00.15:000][ 45]LogWindows: Fatal error: EXCEPTION_ACCESS_VIOLATION reading address 0x0000000000000018",
      "0x00007ff6a1b20000 PalServer-Win64-Shipping.exe!UnknownFunction []",
    ].join("\n");

    const report = analyzer.parseLogs(ueLog);
    expect(report.gameFamily).toBe("steam-ue");
    expect(report.summary.criticalIssues).toBeGreaterThanOrEqual(2);

    const categories = report.rootCauses.map((rc) => rc.category);
    expect(categories).toContain("SaveCorruption");
    expect(categories).toContain("Network");
    expect(categories).toContain("NativeCrash");

    const crashEntry = report.entries.find((e) => e.category === "NativeCrash")!;
    expect(crashEntry.stackTrace).toContain("0x00007ff6a1b20000");
  });

  it("parses BepInEx (Valheim) logs and identifies HarmonyPatch, ClassLoading, and Config errors", () => {
    const analyzer = new UniversalLogAnalyzer();
    const bepinexLog = [
      "[Message:   BepInEx] BepInEx 5.4.22.0 - valheim_server",
      "[Error  :   BepInEx] HarmonyException: Patching failed in BepInEx for ValheimPlus.dll",
      "  at HarmonyLib.PatchClassProcessor.ReportException (System.Exception exception) [0x00045]",
      "[Error  :  Unity Log] TypeLoadException: Could not load file or assembly 'CustomGuiClient.dll'",
      "[Warning:   BepInEx] Configuration file valheim_plus.cfg is not correct: Failed to parse INI section",
    ].join("\n");

    const report = analyzer.parseLogs(bepinexLog);
    expect(report.gameFamily).toBe("bepinex");

    const categories = report.rootCauses.map((rc) => rc.category);
    expect(categories).toContain("HarmonyPatch");
    expect(categories).toContain("ClassLoading");
    expect(categories).toContain("Config");

    const harmonyCause = report.rootCauses.find(
      (r) => r.category === "HarmonyPatch"
    )!;
    expect(harmonyCause.affectedModsOrPlugins).toContain("ValheimPlus");
  });

  it("parses Source/Oxide/Zomboid/SteamCMD logs and covers all remaining 15 ErrorCategories", () => {
    const analyzer = new UniversalLogAnalyzer();
    const mixedLog = [
      "(12:00:01) | [Oxide] 12:00 [Error] Error while compiling: GatherManager.cs(42,15): error CS0246: Oxide/Carbon plugin compilation failed",
      "ERROR: General     , 1728900000000> [Workshop] Workshop item download failed: Version mismatch with Workshop mod 289012345",
      "2026-10-14T12:01:00Z [ERROR] [SteamCMD] Error! App '2394010' state is 0x202 after update job. Failed to install app",
      "2026-10-14T12:02:00Z [FATAL] [Server] **** FAILED TO BIND TO PORT! Address already in use",
      "2026-10-14T12:03:00Z [ERROR] [Java] java.lang.ClassNotFoundException: net.minecraft.client.Minecraft",
    ].join("\n");

    const report = analyzer.parseLogs(mixedLog);
    const categories = new Set<ErrorCategory>(
      report.rootCauses.map((rc) => rc.category)
    );

    expect(categories.has("PluginCompile")).toBe(true);
    expect(categories.has("WorkshopSync")).toBe(true);
    expect(categories.has("SteamCMD")).toBe(true);
    expect(categories.has("PortBinding")).toBe(true);
    expect(categories.has("ClassLoading")).toBe(true);

    const pluginCause = report.rootCauses.find(
      (r) => r.category === "PluginCompile"
    )!;
    expect(pluginCause.affectedModsOrPlugins).toContain("GatherManager");
  });

  it("supports custom pattern rule registration and real-time filterLogLine streaming", () => {
    const analyzer = new UniversalLogAnalyzer();
    analyzer.registerRule({
      id: "custom-factorio-desync",
      category: "Network",
      severity: "Critical",
      pattern: /Desync\s+detected\s+at\s+tick\s+\d+/i,
      description: "Factorio multiplayer deterministic state desync",
      suggestedSolutions: ["Collect desync report archive and verify mod checksums"],
    });

    const report = analyzer.parseLogs(
      "2026-10-14T15:00:00Z [ERROR] [Factorio] Desync detected at tick 99412"
    );
    expect(report.rootCauses).toHaveLength(1);
    expect(report.rootCauses[0].category).toBe("Network");
    expect(report.rootCauses[0].severity).toBe("Critical");
    expect(report.rootCauses[0].description).toContain("Factorio");

    // Test filterLogLine
    const infoRes = analyzer.filterLogLine(
      "[12:00:00] [main/INFO] [minecraft/DedicatedServer]: Done (4.123s)! For help, type \"help\"",
      { errorsOnly: true }
    );
    expect(infoRes.matched).toBe(false);
    expect(infoRes.isAlert).toBe(false);

    const alertRes = analyzer.filterLogLine(
      "[12:00:05] [main/INFO] [minecraft/DedicatedServer]: Player Griefer99 joined the game",
      { errorsOnly: true, alertPatterns: [/Griefer\d+/i] }
    );
    expect(alertRes.matched).toBe(true);
    expect(alertRes.isAlert).toBe(true);
    expect(alertRes.matchedAlertPatterns).toHaveLength(1);

    const oomRes = analyzer.filterLogLine(
      "[12:01:00] [Server thread/ERROR] [minecraft]: java.lang.OutOfMemoryError: Java heap space",
      { errorsOnly: true }
    );
    expect(oomRes.matched).toBe(true);
    expect(oomRes.isAlert).toBe(true);
    expect(oomRes.category).toBe("OutOfMemory");
  });

  it("correlates client and server logs in analyzeDualLogs", () => {
    const analyzer = new UniversalLogAnalyzer();
    const clientLog = [
      "[12:10:01] [Render thread/ERROR] [neoforge]: Channels [create:network, jei:channel] rejected by server",
      "[12:10:02] [Render thread/WARN] [minecraft]: Client is missing mods: mekanism",
      "[12:10:03] [Render thread/ERROR] [minecraft]: Disconnected from server: Mod mekanism is missing",
    ].join("\n");

    const serverLog = [
      "[12:10:00] [Server thread/ERROR] [minecraft/TagLoader]: Couldn't load tag forge:ingots/steel as it is missing references",
      "[12:10:01] [Netty Epoll Server IO #1/ERROR] [neoforge]: Mod mekanism version mismatch when authenticating player",
      "[12:10:03] [Server thread/INFO] [minecraft]: Player1 lost connection: Disconnected",
    ].join("\n");

    const dual = analyzer.analyzeDualLogs(clientLog, serverLog);
    expect(dual.gameFamily).toBe("minecraft");
    expect(dual.modMismatches).toContain("mekanism");
    expect(dual.connectionDrops.length).toBeGreaterThan(0);
    expect(dual.correlations.length).toBeGreaterThanOrEqual(2);
    expect(dual.recommendations.length).toBeGreaterThan(0);
  });
});

describe("UniversalHealthProbe & RconClient", () => {
  const cleanupCallbacks: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanupCallbacks.length > 0) {
      const fn = cleanupCallbacks.pop()!;
      await fn();
    }
  });

  it("probes a Valve A2S_INFO UDP server with 0x41 challenge token handshake and parses 0x49 response", async () => {
    const udpServer = dgram.createSocket("udp4");
    const expectedChallenge = Buffer.from([0x11, 0x22, 0x33, 0x44]);

    udpServer.on("message", (msg, rinfo) => {
      // Initial A2S_INFO request (25 bytes) -> respond with 0x41 Challenge
      if (msg.length === 25 && msg[4] === 0x54) {
        const challengePacket = Buffer.concat([
          Buffer.from([0xff, 0xff, 0xff, 0xff, 0x41]),
          expectedChallenge,
        ]);
        udpServer.send(challengePacket, rinfo.port, rinfo.address);
        return;
      }

      // Challenge-appended A2S_INFO request (29 bytes) -> respond with 0x49 Info
      if (
        msg.length === 29 &&
        msg[4] === 0x54 &&
        msg.subarray(25, 29).equals(expectedChallenge)
      ) {
        const header = Buffer.from([0xff, 0xff, 0xff, 0xff, 0x49, 0x11]);
        const name = Buffer.from("AMP Palworld Dedicated\0", "utf8");
        const map = Buffer.from("Palpagos Islands\0", "utf8");
        const folder = Buffer.from("palworld\0", "utf8");
        const game = Buffer.from("Survival\0", "utf8");
        const meta = Buffer.alloc(9);
        meta.writeUInt16LE(23940, 0); // 16-bit appId
        meta.writeUInt8(14, 2); // playersOnline
        meta.writeUInt8(32, 3); // maxPlayers
        meta.writeUInt8(0, 4); // bots
        meta.writeUInt8("d".charCodeAt(0), 5); // serverType = dedicated
        meta.writeUInt8("l".charCodeAt(0), 6); // environment = linux
        meta.writeUInt8(0, 7); // visibility = public
        meta.writeUInt8(1, 8); // vac = secured
        const version = Buffer.from("0.3.8.0\0", "utf8");

        const infoPacket = Buffer.concat([
          header,
          name,
          map,
          folder,
          game,
          meta,
          version,
        ]);
        udpServer.send(infoPacket, rinfo.port, rinfo.address);
      }
    });

    await new Promise<void>((resolve) => udpServer.bind(0, "127.0.0.1", resolve));
    cleanupCallbacks.push(
      () => new Promise<void>((resolve) => udpServer.close(() => resolve()))
    );

    const address = udpServer.address();
    const port = typeof address === "object" ? address.port : 0;

    const healthProbe = new UniversalHealthProbe();
    const result = await healthProbe.probe({
      host: "127.0.0.1",
      port,
      protocol: "a2s",
      timeoutMs: 2000,
    });

    expect(result.online).toBe(true);
    expect(result.protocol).toBe("a2s");
    expect(result.serverName).toBe("AMP Palworld Dedicated");
    expect(result.map).toBe("Palpagos Islands");
    expect(result.gameMode).toBe("Survival");
    expect(result.playersOnline).toBe(14);
    expect(result.maxPlayers).toBe(32);
    expect(result.version).toBe("0.3.8.0");
    expect(result.latencyMs).toBeGreaterThanOrEqual(0);
  });

  it("probes a Minecraft 1.7+ Server List Ping (SLP) TCP server and parses JSON status", async () => {
    const slpServer = net.createServer((socket) => {
      let buf = Buffer.alloc(0);
      socket.on("data", (chunk) => {
        buf = Buffer.concat([buf, chunk]);
        // Wait until both handshake and status request have arrived
        const firstPacketLen = decodeVarInt(buf, 0);
        if (!firstPacketLen) return;
        const statusReqOffset = firstPacketLen.bytesRead + firstPacketLen.value;
        if (buf.length < statusReqOffset + 2) return;

        const payloadJson = JSON.stringify({
          version: { name: "NeoForge 1.21.1", protocol: 767 },
          players: {
            max: 50,
            online: 7,
            sample: [
              { name: "Alex", id: "1" },
              { name: "Steve", id: "2" },
            ],
          },
          description: {
            text: "§aAMP Modded ",
            extra: [{ text: "§bCreate Server" }],
          },
        });

        const jsonBytes = Buffer.from(payloadJson, "utf8");
        const packetId = encodeVarInt(0x00);
        const jsonLen = encodeVarInt(jsonBytes.length);
        const body = Buffer.concat([packetId, jsonLen, jsonBytes]);
        const fullPacket = Buffer.concat([encodeVarInt(body.length), body]);
        socket.write(fullPacket);
      });
    });

    await new Promise<void>((resolve) =>
      slpServer.listen(0, "127.0.0.1", resolve)
    );
    cleanupCallbacks.push(
      () => new Promise<void>((resolve) => slpServer.close(() => resolve()))
    );

    const addr = slpServer.address() as net.AddressInfo;
    const probe = new UniversalHealthProbe();
    const res = await probe.probeMinecraftSLP("127.0.0.1", addr.port, 2000);

    expect(res.online).toBe(true);
    expect(res.protocol).toBe("mineflayer");
    expect(res.version).toBe("NeoForge 1.21.1");
    expect(res.playersOnline).toBe(7);
    expect(res.maxPlayers).toBe(50);
    expect(res.playerList).toEqual(["Alex", "Steve"]);
    expect(res.serverName).toBe("AMP Modded Create Server");
  });

  it("authenticates and executes commands via RconClient and probeRcon against a mock RCON TCP server", async () => {
    const rconServer = net.createServer((socket) => {
      let buf = Buffer.alloc(0);
      socket.on("data", (chunk) => {
        buf = Buffer.concat([buf, chunk]);
        while (buf.length >= 4) {
          const decoded = decodeRconPacket(buf);
          if (!decoded) break;
          buf = buf.subarray(decoded.bytesConsumed);
          const { packet } = decoded;

          if (packet.type === RCON_PACKET_TYPE.SERVERDATA_AUTH) {
            if (packet.body === "supersecret") {
              socket.write(
                encodeRconPacket(
                  packet.id,
                  RCON_PACKET_TYPE.SERVERDATA_AUTH_RESPONSE,
                  ""
                )
              );
            } else {
              socket.write(
                encodeRconPacket(
                  -1,
                  RCON_PACKET_TYPE.SERVERDATA_AUTH_RESPONSE,
                  ""
                )
              );
            }
          } else if (packet.type === RCON_PACKET_TYPE.SERVERDATA_EXECCOMMAND) {
            const reply =
              packet.body === "list"
                ? "There are 3 of a max of 20 players online: Alex, Steve, Herobrine"
                : `Executed: ${packet.body}`;
            socket.write(
              encodeRconPacket(
                packet.id,
                RCON_PACKET_TYPE.SERVERDATA_RESPONSE_VALUE,
                reply
              )
            );
          }
        }
      });
    });

    await new Promise<void>((resolve) =>
      rconServer.listen(0, "127.0.0.1", resolve)
    );
    cleanupCallbacks.push(
      () => new Promise<void>((resolve) => rconServer.close(() => resolve()))
    );

    const addr = rconServer.address() as net.AddressInfo;
    const probe = new UniversalHealthProbe();

    // 1. Valid password + command
    const okRes = await probe.probeRcon(
      "127.0.0.1",
      addr.port,
      "supersecret",
      "list",
      2000
    );
    expect(okRes.online).toBe(true);
    expect(okRes.rconAuthenticated).toBe(true);
    expect(okRes.playersOnline).toBe(3);
    expect(okRes.maxPlayers).toBe(20);
    expect(okRes.response).toContain("Alex, Steve, Herobrine");

    // 2. Invalid password
    const badRes = await probe.probeRcon(
      "127.0.0.1",
      addr.port,
      "wrongpass",
      "list",
      2000
    );
    expect(badRes.online).toBe(false);
    expect(badRes.rconAuthenticated).toBe(false);
    expect(badRes.error).toContain("authentication failed");

    // 3. Direct RconClient usage
    const client = new RconClient("127.0.0.1", addr.port, "supersecret", 2000);
    const authed = await client.connect();
    expect(authed).toBe(true);
    const cmdOut = await client.execute("save-all");
    expect(cmdOut).toBe("Executed: save-all");
    await client.disconnect();
  });

  it("probes raw TCP listener for open and closed ports", async () => {
    const tcpServer = net.createServer((socket) => {
      socket.end();
    });

    await new Promise<void>((resolve) =>
      tcpServer.listen(0, "127.0.0.1", resolve)
    );
    const addr = tcpServer.address() as net.AddressInfo;
    const openPort = addr.port;

    const probe = new UniversalHealthProbe();
    const openResult = await probe.probeTcp("127.0.0.1", openPort, 1000);
    expect(openResult.online).toBe(true);
    expect(openResult.protocol).toBe("tcp");
    expect(openResult.latencyMs).toBeGreaterThanOrEqual(0);

    await new Promise<void>((resolve) => tcpServer.close(() => resolve()));

    const closedResult = await probe.probeTcp("127.0.0.1", openPort, 500);
    expect(closedResult.online).toBe(false);
    expect(closedResult.error).toBeDefined();
  });

  it("routes LogValheim to bepinex and respects includeWarnings in analyzeDualLogs", () => {
    const analyzer = new UniversalLogAnalyzer();
    expect(analyzer.detectGameFamily("LogValheim: ZNet initialized")).toBe("bepinex");
    const dual = analyzer.analyzeDualLogs(
      "[12:00:00] [main/WARN]: client warning",
      "[12:00:01] [Server thread/WARN]: server warning",
      { gameFamily: "minecraft", includeWarnings: false }
    );
    expect(dual.clientReport.entries).toEqual([]);
    expect(dual.serverReport.entries).toEqual([]);
  });
});
