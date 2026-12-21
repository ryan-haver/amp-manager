import { describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";
import * as TOML from "@iarna/toml";
import { ConfigEngine } from "../src/config-engine.js";

describe("November review: configuration semantics", () => {
  const engine = new ConfigEngine();
  it("adds nested YAML settings without replacing existing siblings, comments or strings", () => {
    const original = '# config\nserver:\n  port: 25565 # port\n  name: "true"\n  message: |\n    first\n    second\nlist:\n  - one\n  - two\n';
    const output = engine.patch(original, "yaml", { "server.maxPlayers": 10, "list.1": "changed" });
    expect(parseYaml(output)).toEqual({ ...parseYaml(original), server: { ...parseYaml(original).server, maxPlayers: 10 }, list: ["one", "changed"] });
    expect(output).toContain("# config"); expect(output).toContain("# port");
    expect((output.match(/^server:/gm) ?? []).length).toBe(1);
  });
  it.each(['hello,}', 'hello,]', 'https://example.test/a//b', '/* text */', 'quote " and \\ backslash'])('preserves unrelated JSON string %s', text => {
    const output = engine.patch(JSON.stringify({ text, port: 1 }), "json", { port: 2 });
    expect(JSON.parse(output)).toEqual({ text, port: 2 });
  });
  it("preserves JSONC comments while editing nested keys", () => {
    const input = '{\n // keep me\n "server": {"port": 1,}, /* inline */\n "text": "hello,}",\n}';
    const output = engine.patch(input, "json", { "server.port": 2 });
    expect(output).toContain("// keep me"); expect(output).toContain("/* inline */");
    expect(engine.parse(output, "json")).toEqual({ server: { port: 2 }, text: "hello,}" });
  });
  it.each([
    ["yaml", "server: [unterminated\n"], ["toml", "value = [unterminated\n"],
    ["yaml", "server:\n  port: 1\nserver:\n  name: duplicate\n"],
    ["toml", "port = 1\nport = 2\n"], ["json", '{"port":1,"port":2}'],
  ] as const)("rejects malformed or ambiguous %s both for validation and patching", (format, input) => {
    expect(engine.validate(`server.${format}`, input).valid).toBe(false);
    expect(() => engine.patch(input, format, { port: 3 })).toThrow();
  });
  it.each(["\n", "\r", "\r\n", "\t", "\u0000"])("rejects properties value control character %j", separator => {
    expect(() => engine.patch("online-mode=true\nmotd=Old\n", "properties", { motd: `Hello${separator}online-mode=false` })).toThrow(/unsupported|unsafe/i);
  });
  it.each(["x\nonline-mode", "x=online-mode", "x:online-mode", " x", "#comment", "x\\u003d"])("rejects ambiguous properties key %j", key => {
    expect(() => engine.patch("online-mode=true\n", "properties", { [key]: "false" })).toThrow(/unsupported|unsafe/i);
  });
  it("rejects properties continuation injection and unsupported existing continuations", () => {
    expect(() => engine.patch("motd=Old\nonline-mode=true\n", "properties", { motd: "Hello\\" })).toThrow(/unsupported|unsafe/i);
    expect(() => engine.patch("motd=continued\\\n online-mode=false\n", "properties", { motd: "New" })).toThrow(/unsupported|unsafe/i);
  });
  it("rejects INI section/tuple injection", () => {
    expect(() => engine.patch("[Server]\nName=Old\n", "ini", { "Server.Name": "Hello\n[Other]\nEnabled=false" })).toThrow(/unsupported|unsafe/i);
    expect(() => engine.patch('[Server]\nOptionSettings=(Name="Old",Enabled=True)\n', "ini", { Name: 'New",Enabled=False,Extra="' })).toThrow(/unsupported|unsafe/i);
  });
  it("strictly parses valid TOML multiline values and quoted keys", () => {
    const text = '"a.b" = "literal"\n[server]\nmessage = """first\nsecond"""\nports = [1, 2]\n';
    expect(engine.parse(text, "toml")).toEqual(TOML.parse(text));
  });
  it("refuses YAML edits that also mutate an alias", () => {
    expect(() => engine.patch("base: &base\n  port: 1\ncopy: *base\n", "yaml", { "base.port": 2 })).toThrow(/semantic|unrequested|unsupported/i);
  });
  it("preserves YAML string types and JSON numeric array paths", () => {
    const yaml = engine.patch("value: old\n", "yaml", { value: "null" });
    expect(parseYaml(yaml)).toEqual({ value: "null" });
    expect(JSON.parse(engine.patch('{"items":[{"value":1},{"value":2}]}', "json", { "items.1.value": 3 }))).toEqual({ items: [{ value: 1 }, { value: 3 }] });
  });
  it("adds a new TOML root setting above the first table instead of relocating it into a table", () => {
    // Was: appended after [server], so the patch became server.rootName and had to be refused.
    expect(engine.patch('[server]\nport = 1\n', "toml", { rootName: "new" })).toBe('rootName = "new"\n\n[server]\nport = 1\n');
  });
});
