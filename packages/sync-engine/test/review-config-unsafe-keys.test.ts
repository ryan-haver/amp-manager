import { describe, expect, it } from "vitest";
import { ConfigEngine } from "../src/config-engine.js";
import { assertSafeObject } from "../src/safety.js";
import type { ConfigFormat } from "@amp-manager/types";

const engine = new ConfigEngine();

describe("review #18.1: unsafe names are rejected as keys, not as words", () => {
  // Comments and values that merely mention the words used to fail the raw-text scan.
  const harmless: Array<[ConfigFormat, string, Record<string, unknown>]> = [
    ["properties", "# Enable prototype feature\nmotd=Welcome constructor fans\nmode=__proto__\n", { motd: "Welcome constructor fans", mode: "__proto__" }],
    ["ini", "; the constructor prototype\n[S]\nx=__proto__\ny=constructor here\n", { S: { x: "__proto__", y: "constructor here" } }],
    ["toml", '# constructor settings\nmode = "prototype"\n', { mode: "prototype" }],
    ["yaml", '# the constructor of things\nmotd: "Join the prototype server"\nmode: constructor\n', { motd: "Join the prototype server", mode: "constructor" }],
    ["json", '{\n  // prototype build\n  "mode": "prototype",\n  "motd": "the constructor __proto__"\n}', { mode: "prototype", motd: "the constructor __proto__" }],
    ["xml", '<S><!-- prototype constructor --><property name="A" value="the constructor __proto__"/><Mode>prototype</Mode></S>', { A: "the constructor __proto__", Mode: "prototype" }],
    ["lua", 'SandboxVars = {\n    -- constructor zombies\n    Mode = "prototype",\n}\n', { Mode: "prototype" }],
  ];
  it.each(harmless)("parses %s content whose comments and values contain the words", (format, content, parsed) => {
    expect(engine.parse(content, format)).toEqual(parsed);
  });

  it("validates and patches a properties file with such a comment", () => {
    const content = "# Enable prototype feature\nmotd=x\n";
    expect(engine.validate("server.properties", content).issues).toEqual([]);
    expect(engine.patch(content, "properties", { motd: "y" })).toBe("# Enable prototype feature\nmotd=y\n");
  });

  const unsafe: Array<[ConfigFormat, string, string]> = [
    ["properties", "top-level key", "__proto__=1\n"],
    ["properties", "dotted key segment", "a.constructor.b=1\n"],
    ["properties", "indented key", "   prototype = 1\n"],
    ["ini", "section name", "[__proto__]\na=1\n"],
    ["ini", "section key", "[S]\nconstructor=1\n"],
    ["ini", "root key", "prototype=1\n"],
    ["ini", "tuple member", "[S]\nO=(__proto__=1,b=2)\n"],
    ["toml", "table name", "[__proto__]\naudit = true\n"],
    ["toml", "escaped quoted key", '[a."\\u005f_proto__"]\npolluted = 1\n'],
    ["yaml", "mapping key", "__proto__:\n  audit: true\n"],
    ["yaml", "escaped key", '"\\x5f_proto__": {x: 1}\n'],
    ["json", "object key", '{"a":{"constructor":1}}'],
    ["json", "escaped key", '{"\\u005f_proto__":{"x":1}}'],
    ["xml", "property name", '<S><property name="__proto__" value="1"/></S>'],
    ["xml", "leaf element", "<S><constructor>1</constructor></S>"],
    ["lua", "table key", "SandboxVars = {\n    __proto__ = 1,\n}\n"],
    ["lua", "key after a `;` separator", "SandboxVars = { A = 1;__proto__ = { Zombies = 99 } }"],
    ["lua", "bracketed key", 'SandboxVars = {\n    ["prototype"] = 1,\n}\n'],
    ["lua", "nested key", "SandboxVars = {\n    Z = {constructor = 1},\n}\n"],
  ];
  it.each(unsafe)("rejects an unsafe %s %s", (format, _label, content) => {
    expect(() => engine.parse(content, format)).toThrow(/Unsafe/);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });

  it("no longer lets a Lua `;__proto__` entry replace the parsed object's prototype", () => {
    const report = engine.validate("SandboxVars.lua", "SandboxVars = { A = 1;__proto__ = { Zombies = 99 } }", [{ key: "Zombies", type: "number", max: 6 }]);
    expect(report.valid).toBe(false);
    expect(report.issues.map((issue) => issue.message)).toEqual(["Unsafe configuration property name"]);
  });

  const emptyDocument: Record<ConfigFormat, string> = {
    properties: "a=1\n", ini: "[S]\na=1\n", toml: "a = 1\n", yaml: "a: 1\n", json: '{"a":1}',
    xml: "<S><a>1</a></S>", lua: "SandboxVars = {\n    a = 1,\n}\n",
  };
  it.each(Object.keys(emptyDocument) as ConfigFormat[])("rejects unsafe update keys for %s", (format) => {
    for (const updates of [JSON.parse('{"__proto__": 1}'), { constructor: 1 }, { "a.prototype.b": 1 }, { nested: JSON.parse('{"__proto__": 1}') }]) {
      expect(() => engine.patch(emptyDocument[format], format, updates)).toThrow(/Unsafe/);
    }
    expect(() => engine.serialize(JSON.parse('{"a":{"__proto__":1}}'), format)).toThrow(/Unsafe/);
  });
});

describe("review #18.6: own-property lookups only", () => {
  it("does not rewrite a properties line whose key is an Object.prototype member", () => {
    expect(engine.patch("valueOf=1\ntoString=x\nhasOwnProperty=y\nmotd=x\n", "properties", { motd: "z" }))
      .toBe("valueOf=1\ntoString=x\nhasOwnProperty=y\nmotd=z\n");
  });

  it("parses keys named after Object.prototype members as ordinary keys", () => {
    expect(engine.parse("toString=x\n", "properties")).toEqual({ toString: "x" });
    expect(engine.parse("hasOwnProperty=1\n[valueOf]\nx=1\n[S]\ntoString=5\n", "ini")).toEqual({ hasOwnProperty: 1, valueOf: { x: 1 }, S: { toString: 5 } });
    expect(engine.parse("<S><toString>1</toString><valueOf>2</valueOf><ok>3</ok></S>", "xml")).toEqual({ toString: 1, valueOf: 2, ok: 3 });
    expect(engine.parse('<S><property value="1" name="toString"/></S>', "xml")).toEqual({ toString: 1 });
  });

  it("does not let schema rules see inherited members", () => {
    const report = engine.validate("server.properties", "a=1\n", [{ key: "toString", required: true }, { key: "valueOf", type: "string" }, { key: "a.toString", type: "string" }]);
    expect(report.issues.map((issue) => issue.message)).toEqual(['Required configuration key "toString" is missing']);
  });

  it("patches a TOML file that contains such a key", () => {
    expect(engine.patch('toString = "x"\na = 1\n', "toml", { a: 2 })).toBe('toString = "x"\na = 2\n');
  });
});

describe("review #18.2: cyclic structures", () => {
  it("rejects a cyclic YAML alias with a clear error instead of overflowing the stack", () => {
    for (const content of ["a: &a\n  b: *a\n", "a: &a\n  - *a\n"]) {
      expect(() => engine.parse(content, "yaml")).toThrow(/cyclic structure/i);
      expect(() => engine.patch(content, "yaml", { x: 1 })).toThrow(/cyclic structure/i);
      const report = engine.validate("config.yml", content);
      expect(report.valid).toBe(false);
      expect(report.issues.map((issue) => issue.message)).toEqual(["Unsupported cyclic structure: a value must not contain itself"]);
      expect(() => JSON.stringify(report)).not.toThrow();
    }
  });

  it("keeps shared, non-cyclic aliases legal", () => {
    const content = "base: &b\n  p: 1\ncopy: *b\nlist:\n  - *b\n  - *b\n";
    expect(engine.parse(content, "yaml")).toEqual({ base: { p: 1 }, copy: { p: 1 }, list: [{ p: 1 }, { p: 1 }] });
    expect(engine.patch(content, "yaml", { other: 2 })).toBe(`${content}other: 2\n`);
    const shared = { p: 1 };
    expect(() => assertSafeObject({ a: shared, b: shared, c: [shared, { d: shared }] })).not.toThrow();
  });

  it("rejects cyclic update and serialize inputs the same way", () => {
    const cyclic: Record<string, unknown> = { a: {} };
    (cyclic.a as Record<string, unknown>).b = cyclic.a;
    expect(() => assertSafeObject(cyclic)).toThrow(/cyclic structure/i);
    expect(() => engine.patch("{}", "json", cyclic)).toThrow(/cyclic structure/i);
    expect(() => engine.serialize(cyclic, "json")).toThrow(/cyclic structure/i);
    const list: unknown[] = [];
    list.push(list);
    expect(() => assertSafeObject({ list })).toThrow(/cyclic structure/i);
  });

  it("still reports unsafe paths, including inside arrays", () => {
    expect(() => assertSafeObject({ a: [{ "x.__proto__.y": 1 }] })).toThrow(/Unsafe property path: x\.__proto__\.y/);
  });
});
