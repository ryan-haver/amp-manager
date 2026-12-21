import { describe, expect, it } from "vitest";
import { classifyLoginFailure } from "../src/login-failure.js";

describe("classifyLoginFailure", () => {
  it.each([
    [200, "Two-factor code required for alice@example.invalid", "additional-factor-required"],
    [429, "Mobile authenticator needed", "additional-factor-required"],
    [200, "Password change required for bob", "account-update-required"],
    [429, "Account expired password", "account-update-required"],
    [429, "Too many requests from 198.51.100.7", "login-rate-limited"],
    [200, "Account is not locked; check lockout policy", "login-declined"],
    [200, "Account may be temporarily locked", "login-lock-ambiguous"],
    [200, "Invalid credentials or account locked", "login-lock-ambiguous"],
    [200, "Service token is locked to another IP 198.51.100.9", "login-token-address-mismatch"],
    [200, "Service token is locked to its origin", "login-token-locked"],
    [200, "Login lockout active", "login-lock-unspecified"],
    [200, "Service token is currently locked", "login-service-locked"],
    [200, "IP address was locked", "login-address-locked"],
    [200, "Account is locked after too many failed login attempts", "login-account-attempt-limit"],
    [200, "Account is temporarily locked", "login-account-temporarily-locked"],
    [200, "User account is locked", "login-locked"],
    [200, "Connection blocked by firewall", "login-blocked"],
    [200, "Request rate-limited", "login-rate-limited"],
    [200, "Too many concurrent sessions", "login-limited"],
    [200, "Account suspended by admin", "account-unavailable"],
    [200, "Access denied for operator", "login-not-permitted"],
    [200, "Invalid username or password for admin", "login-credentials-not-accepted"],
    [200, "Opaque backend failure token-secret-999", "login-declined"],
    [200, undefined, "login-declined"],
    [undefined, 42, "login-declined"],
  ])("maps status=%s reason=%j to %s without echoing input", (status, reason, expected) => {
    const label = classifyLoginFailure(status, reason);
    expect(label).toBe(expected);
    if (typeof reason === "string") expect(label).not.toContain("alice");
    expect(label).not.toContain("token-secret-999");
  });

  it("caps inspection at 2048 characters", () => {
    const padded = "x".repeat(2100) + " invalid username or password";
    expect(classifyLoginFailure(200, padded)).toBe("login-declined");
  });
});
