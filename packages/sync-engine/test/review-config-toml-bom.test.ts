import { describe, expect, it } from "vitest";
import { ConfigEngine } from "../src/config-engine.js";
import type { ConfigFormat } from "@amp-manager/types";

const engine = new ConfigEngine();
const BOM = "﻿";

describe("review #18.6: TOML bare keys address the root table only", () => {
  const content = 'name = "root"\nport = 1\n\n[server]\nname = "inner"\nport = 2\n\n[other]\nport = 3\n';

  it("patches a root key without touching the same key inside tables", () => {
    // Was: every `port` line was rewritten, so semantic verification rejected the whole patch.
    expect(engine.patch(content, "toml", { port: 9, name: "x" })).toBe('name = "x"\nport = 9\n\n[server]\nname = "inner"\nport = 2\n\n[other]\nport = 3\n');
  });

  it("still patches table keys by qualified path or nested object", () => {
    const expected = content.replace("port = 2", "port = 9");
    expect(engine.patch(content, "toml", { "server.port": 9 })).toBe(expected);
    expect(engine.patch(content, "toml", { server: { port: 9 } })).toBe(expected);
    expect(engine.patch('[[mods]]\nmodId = "a"\nversion = "1"\n\n[[mods]]\nmodId = "b"\nversion = "2"\n', "toml", { "mods.1.version": "9" }))
      .toBe('[[mods]]\nmodId = "a"\nversion = "1"\n\n[[mods]]\nmodId = "b"\nversion = "9"\n');
  });

  it("adds a bare key that exists only inside a table as a new root key", () => {
    expect(engine.patch("[server]\nport = 2\n", "toml", { port: 9 })).toBe("port = 9\n\n[server]\nport = 2\n");
  });

  it("inserts new root keys above the first table header, after the existing root keys", () => {
    expect(engine.patch("# hdr\na = 1\n\n# general\n[general]\nx = 1\n", "toml", { b: 2, c: "v" })).toBe('# hdr\na = 1\nb = 2\nc = "v"\n\n# general\n[general]\nx = 1\n');
    expect(engine.patch("# NeoForge\n\n# general\n[general]\nx = 1\n", "toml", { b: 2 })).toBe("# NeoForge\n\nb = 2\n\n# general\n[general]\nx = 1\n");
    expect(engine.patch("[server]\r\nport = 1\r\n", "toml", { rootName: "new" })).toBe('rootName = "new"\r\n\r\n[server]\r\nport = 1\r\n');
  });

  it("appends new keys and new tables without dropping the final newline", () => {
    expect(engine.patch("a = 1\n", "toml", { b: 2 })).toBe("a = 1\nb = 2\n");
    expect(engine.patch("a = 1\n", "toml", { "s.b": 2 })).toBe("a = 1\n\n[s]\nb = 2\n");
    expect(engine.patch("a = 1\n\n[s]\nx = 1\n", "toml", { b: 2, "n.y": 3 })).toBe("a = 1\nb = 2\n\n[s]\nx = 1\n\n[n]\ny = 3\n");
    expect(engine.patch("", "toml", { a: 1 })).toBe("a = 1\n");
  });
});

describe("review: byte-order mark", () => {
  const documents: Array<[ConfigFormat, string, Record<string, unknown>, Record<string, unknown>, string]> = [
    ["json", '{"a":1}', { a: 1 }, { a: 2 }, '{"a":2}'],
    ["toml", "a = 1\r\n", { a: 1 }, { a: 2 }, "a = 2\r\n"],
    ["yaml", "a: 1\n", { a: 1 }, { a: 2 }, "a: 2\n"],
    ["properties", "a=1\r\nb=2\r\n", { a: 1, b: 2 }, { a: 2 }, "a=2\r\nb=2\r\n"],
    ["ini", "[S]\na=1\n", { S: { a: 1 } }, { "S.a": 2 }, "[S]\na=2\n"],
    ["xml", '<S>\n  <property name="a" value="1"/>\n</S>', { a: 1 }, { a: 2 }, '<S>\n  <property name="a" value="2"/>\n</S>'],
    ["lua", "SandboxVars = {\n    a = 1,\n}\n", { a: 1 }, { a: 2 }, "SandboxVars = {\n    a = 2,\n}\n"],
  ];
  it.each(documents)("parses %s with a leading BOM and writes the BOM back on patch", (format, body, parsed, updates, patched) => {
    expect(engine.parse(BOM + body, format)).toEqual(parsed);
    expect(engine.patch(BOM + body, format, updates)).toBe(BOM + patched);
    expect(engine.patch(body, format, updates)).toBe(patched);
  });

  it("validates JSON and TOML files that start with a BOM", () => {
    expect(engine.validate("settings.json", `${BOM}{"a":1}`)).toMatchObject({ valid: true, issues: [], parsedData: { a: 1 } });
    expect(engine.validate("config.toml", `${BOM}a = 1\n`)).toMatchObject({ valid: true, issues: [], parsedData: { a: 1 } });
  });
});
