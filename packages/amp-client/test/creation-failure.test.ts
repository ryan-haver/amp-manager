import { expect, it } from "vitest";
import { creationFailure } from "../src/creation-failure.js";

it.each([
  ["AdminUsername", "admin-username"],
  ["AdminPassword", "admin-password"],
  ["Operation is not permitted here", "permission"],
  ["You have reached the instance limit", "instance-limit"],
  ["Maximum number of instances exceeded", "instance-limit"],
  ["No default licence key", "license-missing"],
  ["License key is not configured", "license-missing"],
  ["The licence has expired", "license-rejected"],
  ["Revoked license key", "license-rejected"],
  ["Failed to activate this deployment", "activation-failed"],
  ["Specified binding is unavailable", "address"],
  ["Port number in use", "port"],
  ["Missing administrator password", "administrator"],
  ["User name was empty", "administrator"],
  ["Not enough free space", "storage"],
  ["That friendly name already exists", "name"],
  ["Refer to the product license", "license-reference"],
  ["Check the module configuration", "configuration"],
  ["Cannot contact target", "target"],
])("classifies the provider message %s without returning any of the message", (message, expected) => {
  const payload = { result: { InnerException: { ExceptionMessage: message + " (private fixture)" } } };
  expect(creationFailure(200, payload, "unconfirmed")).toBe("creation-" + expected);
});

it("uses the HTTP decision before exception details and distinguishes an unknown outcome", () => {
  const body = { Exception: { ParamName: "AdminUsername" } };
  expect(creationFailure(401, body, "declined")).toBe("http-401");
  expect(creationFailure(403, body, "declined")).toBe("creation-permission");
  expect(creationFailure(200, body, "declined")).toBe("creation-admin-username");
  expect(creationFailure(200, { Other: "License expired", Message: 8 }, "unknown")).toBe("unknown");
  expect(creationFailure(200, { Message: " ".repeat(2048) + "Invalid license" }, "unknown")).toBe("unknown");
  expect(creationFailure(200, { Result: { result: body } }, "unknown")).toBe("unknown");
});
