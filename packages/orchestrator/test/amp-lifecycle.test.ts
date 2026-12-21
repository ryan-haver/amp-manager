import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ServerProfile } from "@amp-manager/types";
import { profileProbeOptions } from "../src/amp-lifecycle.js";

/**
 * Review finding #3: `healthProbe.rconPort` was accepted and validated but never
 * used, so an RCON readiness probe dialled the game port and every deployment
 * on such a profile saw a false health failure.
 */
describe("profileProbeOptions (review #3)", () => {
  const ENV = "TEST_PROFILE_RCON_SECRET";
  beforeEach(() => { process.env[ENV] = "hunter2"; });
  afterEach(() => { delete process.env[ENV]; });

  const profile = (healthProbe: ServerProfile["healthProbe"]): ServerProfile =>
    ({ name: "probe", gameFamily: "minecraft", enabled: true, paths: {}, healthProbe } as unknown as ServerProfile);

  it("dials rconPort for RCON probes when the profile declares one", () => {
    const options = profileProbeOptions(profile({ host: "10.0.0.5", port: 25565, rconPort: 25575, protocol: "rcon", rconPasswordEnv: ENV }));
    expect(options).toEqual({ host: "10.0.0.5", port: 25575, protocol: "rcon", rconPassword: "hunter2" });
  });

  it("keeps using port for RCON profiles that never set rconPort", () => {
    const options = profileProbeOptions(profile({ host: "10.0.0.5", port: 25575, protocol: "rcon", rconPasswordEnv: ENV }));
    expect(options.port).toBe(25575);
  });

  it.each(["tcp", "a2s", "mineflayer"] as const)("ignores rconPort for %s probes", protocol => {
    const options = profileProbeOptions(profile({ host: "10.0.0.5", port: 25565, rconPort: 25575, protocol }));
    expect(options.port).toBe(25565);
    expect(options).not.toHaveProperty("rconPort");
    expect(options).not.toHaveProperty("rconPassword");
  });

  it("never leaks the env-var name and still requires a configured secret for RCON", () => {
    expect(profileProbeOptions(profile({ host: "h", port: 1, rconPort: 2, protocol: "rcon", rconPasswordEnv: ENV }))).not.toHaveProperty("rconPasswordEnv");
    delete process.env[ENV];
    expect(() => profileProbeOptions(profile({ host: "h", port: 1, rconPort: 2, protocol: "rcon", rconPasswordEnv: ENV }))).toThrow(/rconPasswordEnv/);
    expect(() => profileProbeOptions(profile(undefined))).toThrow(/not configured/);
  });

  it("refuses to use one of the manager's own AMP_* secrets as the RCON password", () => {
    // The RCON password is sent to the probe host, so a profile must not be able to aim AMP credentials at it.
    process.env.AMP_PASSWORD_FIXTURE = "controller-secret";
    try {
      for (const name of ["AMP_PASSWORD_FIXTURE", "amp_credentials_secret", "AMP_PASSWORD"]) {
        expect(() => profileProbeOptions(profile({ host: "attacker.example", port: 25575, protocol: "rcon", rconPasswordEnv: name }))).toThrow(/dedicated RCON secret/);
        expect(() => profileProbeOptions(profile({ host: "attacker.example", port: 25565, protocol: "tcp", rconPasswordEnv: name }))).toThrow(/dedicated RCON secret/);
      }
    } finally { delete process.env.AMP_PASSWORD_FIXTURE; }
  });
});
