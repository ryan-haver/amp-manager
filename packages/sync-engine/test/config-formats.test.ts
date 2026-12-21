import { describe, expect, it } from "vitest";
import { ConfigEngine } from "../src/config-engine.js";

const engine = new ConfigEngine();

describe("properties and scalar configuration", () => {
  it("recognizes the first separator, retains unrecognized lines and appends settings before a final newline", () => {
    const input = "header\r\npair:one=two\r\nn='label'\r\nbase=https://example.test\r\n";
    expect(engine.parse(input, "properties")).toEqual({ pair: "one=two", n: "label", base: "https://example.test" });
    expect(engine.patch(input, "properties", { pair: "changed", extra: null }))
      .toBe(input.replace("one=two", "changed") + "extra=\r\n");
    expect(engine.patch("a=1", "properties", { b: true, c: null })).toBe("a=1\nb=true\nc=");
  });

  it("serializes plain values and refuses lossy scalar coercion", () => {
    const large = "9007199254740993";
    const overflow = "9".repeat(310) + ".0";
    const data = { empty: null, port: 25565, motd: "hello", id: large, value: overflow };
    expect(engine.parse(engine.serialize(data, "properties"), "properties")).toEqual({ ...data, empty: "" });
    expect(() => engine.serialize({ nested: {} }, "properties")).toThrow("object value");
    expect(() => engine.patch("", "properties", { invalid: Number.POSITIVE_INFINITY })).toThrow("configuration value");
  });
});

describe("INI sections and Unreal tuples", () => {
  it("serializes duplicate keys, empty values and typed tuple members", () => {
    const serialized = engine.serialize({
      label: "demo", slot: [1, 2], none: null,
      game: { options: { enabled: true, hidden: false, name: "hi", port: 7, note: null }, description: null },
    }, "ini");
    expect(serialized).toBe('label=demo\nslot=1\nslot=2\nnone=\n\n[game]\noptions=(enabled=True,hidden=False,name="hi",port=7,note=)\ndescription=\n');
    expect(() => engine.serialize({ game: [{ name: "one" }] }, "ini")).toThrow("nested INI");
    expect(() => engine.serialize({ game: { options: { field: [1] } } }, "ini")).toThrow("nested INI");
  });

  it("resolves unqualified members, preserves spacing and ignores unassigned pieces", () => {
    const input = 'ignored\nO=(bare,A=  1  ,B="hi\\",A=2",C=(a,b),end)\n';
    expect(engine.parse(input, "ini")).toEqual({ O: { A: 1, B: 'hi",A=2', C: "(a,b)" } });
    expect(engine.patch(input, "ini", { A: 9 })).toBe(input.replace("  1  ", "  9  "));
    expect(() => engine.patch("O=(A=1)\nP=(A=2)", "ini", { A: 3 })).toThrow("O.A, P.A");
  });

  it("supports repeated sections, root resets, additions and removals of complete lists", () => {
    const input = "[game]\nport=1\n[game]\nother=2\n[]\nname=main\n";
    expect(engine.parse(input, "ini")).toEqual({ game: { port: 1, other: 2 }, name: "main" });
    const text = engine.patch(input, "ini", { port: 3, "game.mod": ["a", "b"], "new.items": [1, 2] });
    expect(text).toContain("[game]\nport=3\nmod=a\nmod=b\n[game]\n");
    expect(engine.parse(text, "ini")).toMatchObject({ new: { items: [1, 2] } });
    expect(engine.patch("item=1\nitem=2\n", "ini", { item: [] })).toBe("");
    expect(engine.patch("item=1\n", "ini", { item: [2] })).toBe("item=2\n");
    expect(engine.patch("; settings\n", "ini", { port: 3 })).toBe("; settings\nport=3\n");
  });

  it.each(["O=(A=1),B=2)", "O=(X=(Y=1)", 'O=(X="value)', "name=null\n[name]\nx=1", "[name]\nx=1\n[]\nname=1"])(
    "rejects malformed tuples or conflicting scopes (%#)", input => {
      expect(engine.validate("server.ini", input).valid).toBe(false);
      expect(() => engine.patch(input, "ini", { X: 2 })).toThrow(/INI/);
    });
});

describe("XML setting precedence", () => {
  it("checks document boundaries, entity ranges and attribute order", () => {
    expect(engine.validate("config.xml", "invalid").valid).toBe(false);
    expect(engine.patch("<settings>\r\n\t</settings>", "xml", { Port: 15 }))
      .toBe("<settings>\r\n  <Port>15</Port>\r\n\t</settings>");
    const text = '<settings><property kind="text" name="Name" value="&#xD800;"/><Name>fallback</Name></settings>';
    expect(engine.parse(text, "xml")).toEqual({ Name: "&#xD800;" });
    expect(engine.patch('<settings><property name="Name"/></settings>', "xml", { Name: "new" }))
      .toBe('<settings><property name="Name" value="new"/></settings>');
  });
});

describe("Lua literal handling", () => {
  it("leaves quoted comment markers and long literals intact when editing a different value", () => {
    const input = [
      "return {", "--[=[", "  Port = 1,", "]=]", "  Text = '--[[literal]]',",
      '  Path = "C:\\\\",', '  Tabs = "\\r\\t",',
      "  Other = [==[foo,=-- {]==],",
      "  Message = [=[", "    Port = 120,", "    end of text]=],",
      "  Port = 8 -- final", "}", "-- done",
    ].join("\n");
    expect(engine.parse(input, "lua")).toMatchObject({
      Text: "--[[literal]]", Path: "C:\\", Tabs: "\r\t", Other: "foo,=-- {",
      Message: "    Port = 120,\n    end of text", Port: 8,
    });
    expect(engine.patch(input, "lua", { Port: 9 })).toBe(input.replace("Port = 8", "Port = 9,"));
    expect(() => engine.patch(input, "lua", { Message: "one" })).toThrow(/spans several lines/);
  });

  it("distinguishes an array of tables and strings containing '=' from named keys", () => {
    const data = { Items: ["a=b", { Name: "first", Label: "one,two" }, [3, 4]] };
    expect(engine.parse(engine.serialize(data, "lua"), "lua")).toEqual(data);
    const anonymous = "return {\n  Items = {\n    {\n      X = 2,\n    },\n  },\n}\n";
    expect(engine.parse(engine.patch(anonymous, "lua", { Live: true }), "lua")).toEqual({ Items: [{ X: 2 }], Live: true });
  });

  it("patches bare assignments, empty tables and lists without a final separator", () => {
    expect(engine.parse("-- only a comment", "lua")).toEqual({});
    expect(engine.parse("return { ignored, Port = 1 }", "lua")).toEqual({ Port: 1 });
    expect(engine.patch("Port = 1 -- test", "lua", { Port: 3 })).toBe("Port = 3 -- test");
    expect(engine.patch("return {\n}\n", "lua", { Port: 3 })).toBe("return {\n    Port = 3,\n}\n");
    const list = "return { Items = {1,\n2} }";
    expect(engine.patch(list, "lua", {})).toBe(list);
  });

  it.each(["--[=[ open", "message = [[open", "message = 'open", 'message = "open\nnext = 1'])(
    "reports an unterminated literal or comment (%#)", input => {
      expect(engine.validate("SandboxVars.lua", input)).toMatchObject({ valid: false, issues: [{ key: "$syntax" }] });
      expect(() => engine.patch(input, "lua", { Port: 3 })).toThrow(/Unclosed/);
    });

  it("keeps separate top-level tables distinct when they use the same member name", () => {
    const input = "A = {\n    Port = 80,\n}\nB = {\n    Port = 81,\n}\n";
    const edited = engine.patch(input, "lua", { "A.Port": 90, "B.Name": "second", Count: 2 });
    expect(engine.parse(edited, "lua")).toEqual({ A: { Port: 90 }, B: { Port: 81, Name: "second" }, Count: 2 });
  });

  it("rejects repeated named tables instead of editing an arbitrary occurrence", () => {
    const repeated = "return {\n  Ports = {\n  },\n  Ports = {\n  },\n}\n";
    expect(() => engine.patch(repeated, "lua", { "Ports.Main": 1 })).toThrow(/duplicate Lua table/);
  });
});
