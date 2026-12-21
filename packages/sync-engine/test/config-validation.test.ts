import { describe, expect, it, vi } from "vitest";
import { ConfigEngine, type ConfigSchemaRule } from "../src/config-engine.js";

const engine = new ConfigEngine();

describe("schema validation", () => {
  const sample = '{"servers":[{"name":"main","port":1234}],"slots":20,"choice":"beta","on":true}';
  it("normalizes rule maps and resolves only canonical array indexes", () => {
    const report = engine.validate("config.json", sample, {
      servers: { type: "array" },
      valid: { key: "servers.0.name", required: true, type: "string" },
      "servers.0.port": { type: "number", min: 1024, max: 65535 },
      "servers.1": { required: true },
      "servers.00": { required: true },
      "servers.-1": { required: true },
      "servers..name": { required: true },
      "servers.foo": { required: true },
    });
    expect(report.valid).toBe(false);
    expect(report.issues.map(issue => issue.key)).toEqual([
      "servers.1", "servers.00", "servers.-1", "servers..name", "servers.foo",
    ]);
  });

  it.each([
    [{ key: "servers", type: "object" }, "got array", undefined],
    [{ key: "on", type: "number" }, "got boolean", undefined],
    [{ key: "slots", max: 18 }, "exceeds maximum", 18],
    [{ key: "slots", min: 25 }, "below minimum", 25],
    [{ key: "choice", allowedValues: ["alpha", "gamma"] }, "one of", "alpha"],
    [{ key: "choice", pattern: "^x" }, "does not match", undefined],
  ] satisfies [ConfigSchemaRule, string, unknown][])("reports invalid values with a suggestion (%#)", (rule, message, suggestion) => {
    const issue = engine.validate("config.json", sample, [rule]).issues[0];
    expect(issue.message).toContain(message);
    expect(issue.suggestedValue).toBe(suggestion);
    expect(engine.validate("config.json", sample, [{ ...rule, message: "custom", suggestedValue: 0 }]).issues)
      .toMatchObject([{ message: "custom", suggestedValue: 0 }]);
  });

  it("supports cross-field checks, nonblocking advice and repeated pattern checks", () => {
    const pattern = /^beta$/g;
    pattern.lastIndex = 2;
    const check = vi.fn((value, settings) => settings.on && value === 20 ? "slot advisory" : null);
    for (let i = 0; i < 2; i++) {
      const result = engine.validate("config.json", sample, {
        choice: { pattern, allowedValues: ["beta"], validate: check },
        slots: { validate: check, severity: "Low" },
      });
      expect(result).toMatchObject({ valid: true, issues: [{ key: "slots", message: "slot advisory" }] });
    }
    expect(check).toHaveBeenCalledTimes(4);
    expect(pattern.lastIndex).toBe(2);
    expect(engine.validate("config.json", sample, { slots: { min: 21, severity: "Medium" } }).valid).toBe(false);
  });

  it("converts parser exceptions into a critical issue and skips schema checks", () => {
    const custom = new ConfigEngine();
    vi.spyOn(custom, "parse").mockImplementationOnce(() => { throw "parser stopped"; });
    expect(custom.validate("config.json", "{}", { required: { required: true } })).toMatchObject({
      valid: false, issues: [{ key: "$syntax", severity: "Critical", message: "parser stopped" }],
    });
  });

  it("checks bytes before validating markup or attempting edits", () => {
    const oversized = "é".repeat(4 * 1024 * 1024 + 1);
    expect(engine.validate("settings.xml", oversized)).toMatchObject({ valid: false, issues: [{ message: "Configuration byte limit exceeded" }] });
    expect(() => engine.parse(oversized, "json")).toThrow("byte limit");
    expect(() => engine.patch(oversized, "ini", {})).toThrow("byte limit");
  });

  it("detects extension fallbacks and refuses unsupported runtime format names", () => {
    expect(engine.detectFormat("Dedicated.cfg")).toBe("xml");
    expect(engine.detectFormat("world.cfg")).toBe("ini");
    expect(engine.detectFormat("server.txt")).toBe("properties");
    expect(() => engine.parse("", "unsupported" as never)).toThrow("Unsupported config format");
    expect(() => engine.serialize({}, "unsupported" as never)).toThrow("Unsupported config format");
    expect(() => engine.patch("", "unsupported" as never, {})).toThrow("Unsupported config format");
  });
});

describe("structured configuration fidelity", () => {
  it.each(["json", "yaml", "toml"] as const)("round-trips dotted keys, nested tables and arrays in %s", format => {
    const value = { "quoted.key": 2, "space key": true, block: { ports: [1, 2] }, servers: [{ label: "Main", active: false }] };
    expect(engine.parse(engine.serialize(value, format), format)).toEqual(value);
  });

  it("keeps native TOML dates and refuses silent field loss or invalid fragment values", () => {
    const value = { stamp: new Date("2020-01-01T00:00:00.000Z") };
    expect(engine.parse(engine.serialize(value, "toml"), "toml")).toEqual(value);
    expect(() => engine.serialize({ missing: null }, "toml")).toThrow(/change configuration/);
    expect(() => engine.patch("field = 1", "toml", { field: null })).toThrow(/Unsupported TOML/);
  });

  it("inserts multiple tables into an empty TOML file and preserves escaped quotes and trailing comments", () => {
    const quoted = '  "k=v" = true # literal\n["a=b"]\nenabled = true\n';
    expect(engine.patch(quoted, "toml", { "k=v": false, "a=b.enabled": false })).toBe(quoted.replaceAll("true", "false"));
    const blank = engine.patch("", "toml", { "a.ports": [4, 5], "b.on": false });
    expect(engine.parse(blank, "toml")).toEqual({ a: { ports: [4, 5] }, b: { on: false } });
    const input = 'message = "a\\"b"  # keep\nport = 2 # trailing\n';
    expect(engine.patch(input, "toml", { port: 3 })).toBe(input.replace("2 #", "3 #"));
  });

  it("creates nested arrays in JSONC with the requested line endings and respects numeric object keys", () => {
    const input = '{\r\n  "existing": {"0": 1}\r\n}';
    const output = engine.patch(input, "json", { "existing.0": 4, "list.0.port": 8, "new.block.key": 9 });
    expect(JSON.parse(output)).toEqual({ existing: { "0": 4 }, list: [{ port: 8 }], new: { block: { key: 9 } } });
    expect(output).not.toMatch(/(?<!\r)\n/);
  });

  it("validates JSON nesting, root shape and parse errors", () => {
    for (const input of ["", '{"a":}', "[]", '{"a":' + "[".repeat(129) + "0" + "]".repeat(129) + "}"]) {
      expect(engine.validate("config.json", input)).toMatchObject({ valid: false, issues: [{ key: "$syntax" }] });
    }
  });

  it("handles an empty YAML document and refuses invalid roots and competing writes to one scalar", () => {
    expect(engine.parse("", "yaml")).toEqual({});
    expect(() => engine.parse("- 1\n", "yaml")).toThrow(/root/);
    expect(() => engine.parse("42", "yaml")).toThrow(/root/);
    expect(() => engine.patch("list: [x]", "yaml", { "list.0": "a", "list.00": "b" })).toThrow(/semantic/);
    const patched = engine.patch("server:\r\n  name: main", "yaml", { "server.port": 25565 });
    expect(patched).toBe("server:\r\n  name: main\r\n  port: 25565");
  });
});
