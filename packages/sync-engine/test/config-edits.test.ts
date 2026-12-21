import { describe, expect, it } from "vitest";
import { ConfigEngine } from "../src/config-engine.js";

const engine = new ConfigEngine();

describe("TOML table insertions", () => {
  it("inserts in existing tables at their true boundaries alongside root and new table updates", () => {
    const input = "\uFEFF# setup\r\nroot = 1\r\n\r\n[server] # server\r\nport = 2\r\n\r\n# advanced\r\n[server.extra]\r\nflags = [1, 2]\r\n";
    const patched = engine.patch(input, "toml", {
      "server.extra.timeout": 15, rootTwo: 2, server: { port: 4, enabled: true }, "new.key": "yes",
    });
    expect(patched).toBe("\uFEFF# setup\r\nroot = 1\r\nrootTwo = 2\r\n\r\n[server] # server\r\nport = 4\r\nenabled = true\r\n\r\n# advanced\r\n[server.extra]\r\nflags = [1, 2]\r\ntimeout = 15\r\n\r\n[new]\r\nkey = \"yes\"\r\n");
  });

  it("adds to a chosen array-table row without changing its neighbors or the final newline", () => {
    const input = '[[mods]]\nname = "a"\n\n[[mods]]\nname = "b"\n\n[[mods]]\nname = "c"';
    expect(engine.patch(input, "toml", { "mods.1.enabled": true, "mods.2.port": 3 }))
      .toBe(input.replace('name = "b"', 'name = "b"\nenabled = true') + "\nport = 3");
    expect(() => engine.patch(input, "toml", { "mods.enabled": true })).toThrow();
  });

  it("puts a first value into an empty table without stealing a following header's comment", () => {
    const input = '[server]\n\n# extra\n[extra]\nport = 2\n';
    expect(engine.patch(input, "toml", { "server.first": "ok" })).toBe(input.replace("[server]", '[server]\nfirst = "ok"'));
  });

  it("does not mistake a header inside a multiline string for the boundary of a table", () => {
    const input = '[server]\nmessage = """hello\n[example]\nthere"""\n[other]\na = 1\n';
    expect(engine.patch(input, "toml", { "server.port": 1 })).toBe(input.replace("[other]", "port = 1\n[other]"));
  });
});

describe("YAML scalar edits", () => {
  it("leaves spacing, line endings, comments, flow collections and other lines byte-for-byte intact", () => {
    const input = "\uFEFF# setup\r\nserver:\r\n    port:    1    # hello\r\n    name: 'one'\r\nother: [x,  y]\r\nmessage: |\r\n    text\r\n";
    const output = engine.patch(input, "yaml", { "server.port": 25565, "server.name": "Kid's", "other.1": "two" });
    expect(output).toBe(input.replace("    1 ", "    25565 ").replace("'one'", "'Kid''s'").replace("  y]", "  two]"));
  });
  it("keeps a final comment without imposing a newline and still preserves string types", () => {
    const input = "value: old  # keep";
    const output = engine.patch(input, "yaml", { value: "false" });
    expect(output.endsWith("  # keep")).toBe(true);
    expect(engine.parse(output, "yaml")).toEqual({ value: "false" });
  });
  it("keeps CRLF during a structural edit and handles punctuation inside a flow collection", () => {
    const output = engine.patch("items: [one, two]\r\n", "yaml", { "items.1": "x, y", more: { ok: true } });
    expect(output).not.toMatch(/(?<!\r)\n/);
    expect(engine.parse(output, "yaml")).toEqual({ items: ["one", "x, y"], more: { ok: true } });
  });
});

describe("Unreal INI additive arrays", () => {
  const section = "/Script/Engine.GameSession";
  const input = "[" + section + "]\n+AllowedMods=one\n+AllowedMods=two\nOther=1\n";

  it("edits explicit +Key entries and leaves the prefix on each line", () => {
    const output = engine.patch(input, "ini", { [section + ".+AllowedMods"]: ["a", "b", "c"] });
    expect(output).toBe("[" + section + "]\n+AllowedMods=a\n+AllowedMods=b\n+AllowedMods=c\nOther=1\n");
    expect(engine.parse(output, "ini")).toEqual({ [section]: { "+AllowedMods": ["a", "b", "c"], Other: 1 } });
    expect(engine.serialize(engine.parse(output, "ini"), "ini")).toBe(output);
    expect(engine.patch(input, "ini", { [section]: { "+AllowedMods": [] } })).toBe("[" + section + "]\nOther=1\n");
  });

  it("refuses ambiguous plain writes and never folds mixed Unreal array operations together", () => {
    expect(() => engine.patch(input, "ini", { [section + ".AllowedMods"]: ["new"] })).toThrow(/explicit|ambiguous/i);
    const mixed = input.replace("+AllowedMods=two", "-AllowedMods=one\n+AllowedMods=two");
    expect(() => engine.patch(mixed, "ini", { "+AllowedMods": ["a"] })).toThrow(/mixed|ambiguous/i);
    expect(() => engine.patch("", "ini", { "+AllowedMods": ["a"], AllowedMods: "b" })).toThrow(/mixed|ambiguous/i);
    expect(() => engine.patch(input, "ini", { [section + ".+AllowedMods"]: ["bad\nEntry=1"] })).toThrow(/unsafe/i);
    expect(() => engine.patch("", "properties", { "+AllowedMods": "a" })).toThrow(/unsafe/i);
  });
});
