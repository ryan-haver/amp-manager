import { describe, expect, it } from "vitest";
import { ConfigEngine } from "../src/config-engine.js";

const engine = new ConfigEngine();

const SANDBOX = [
  "SandboxVars = {",
  "    VERSION = 5,",
  "    Zombies = 4, -- 1=Insane",
  '    Loot = "Normal",',
  "    ZombieLore = {",
  "        Speed = 2,",
  "        Strength = 2,",
  "    },",
  "}",
  "",
].join("\n");

describe("review #18.5: Lua patches", () => {
  it("adds a key to an existing subtable without replacing the subtable", () => {
    // Was: appended `ZombieLore = { Toughness = 1 },` at the root, which drops Speed and Strength.
    const patched = engine.patch(SANDBOX, "lua", { "ZombieLore.Toughness": 1 });
    expect(patched).toBe(SANDBOX.replace("        Strength = 2,\n", "        Strength = 2,\n        Toughness = 1,\n"));
    expect(engine.parse(patched, "lua")).toEqual({ VERSION: 5, Zombies: 4, Loot: "Normal", ZombieLore: { Speed: 2, Strength: 2, Toughness: 1 } });
    expect(engine.patch(SANDBOX, "lua", { ZombieLore: { Toughness: 1 } })).toBe(patched);
  });

  it("builds missing parent tables once, as valid nested Lua", () => {
    // Was: `A = { B.C = 1 },`, which is not Lua.
    expect(engine.patch(SANDBOX, "lua", { "A.B.C": 1, "A.B.D": "x", "A.E": true, DayLength: 3 })).toBe(
      SANDBOX.replace(/}\n$/, [
        "    A = {",
        "        B = {",
        "            C = 1,",
        '            D = "x",',
        "        },",
        "        E = true,",
        "    },",
        "    DayLength = 3,",
        "}",
        "",
      ].join("\n"))
    );
  });

  it("adds the missing separator before appending after an entry or subtable without a trailing comma", () => {
    const content = "SandboxVars = {\n    Zombies = 4,\n    ZombieLore = {\n        Speed = 2\n    } -- end lore\n}\n";
    expect(engine.patch(content, "lua", { DayLength: 3, "ZombieLore.Sight": 1 })).toBe(
      "SandboxVars = {\n    Zombies = 4,\n    ZombieLore = {\n        Speed = 2,\n        Sight = 1,\n    }, -- end lore\n    DayLength = 3,\n}\n"
    );
  });

  it("scopes a table whose brace is on the next line", () => {
    // Was: the root `Speed` update also rewrote ZombieLore.Speed.
    const content = "SandboxVars =\n{\n    ZombieLore =\n    {\n        Speed = 2,\n    },\n    Speed = 7,\n}\n";
    expect(engine.parse(content, "lua")).toEqual({ ZombieLore: { Speed: 2 }, Speed: 7 });
    expect(engine.patch(content, "lua", { Speed: 1, "ZombieLore.Hearing": 3 })).toBe(
      "SandboxVars =\n{\n    ZombieLore =\n    {\n        Speed = 2,\n        Hearing = 3,\n    },\n    Speed = 1,\n}\n"
    );
    expect(engine.patch(content, "lua", { "ZombieLore.Speed": 3 })).toBe(content.replace("Speed = 2,", "Speed = 3,"));
  });

  it("treats the outermost table as the root whatever it is called", () => {
    expect(engine.patch("ServerOptions = {\n    A = 1,\n}\n", "lua", { A: 2, B: 3 })).toBe("ServerOptions = {\n    A = 2,\n    B = 3,\n}\n");
    expect(engine.patch("return {\r\n    A = 1,\r\n}\r\n", "lua", { A: 2, B: 3 })).toBe("return {\r\n    A = 2,\r\n    B = 3,\r\n}\r\n");
  });

  it.each([
    [{ "my key; os.exit()": 1 }, /unsupported lua key "my key; os"/i],
    [{ "ZombieLore.bad-name": 1 }, /unsupported lua key "bad-name"/i],
    [{ end: 1 }, /unsupported lua key "end"/i],
    [{ "1st": 1 }, /unsupported lua key "1st"/i],
    [{ Loot: "bell\u0007" }, /control characters cannot be written/],
    [{ Zombies: Number.NaN }, /numbers must be finite/],
  ])("rejects update %j instead of emitting invalid Lua", (updates, message) => {
    expect(() => engine.patch(SANDBOX, "lua", updates as Record<string, unknown>)).toThrow(message);
  });

  it("refuses to add a member to a value that is not a multi-line table, or to replace a table with a scalar", () => {
    expect(() => engine.patch("SandboxVars = {\n    Z = { Speed = 2 },\n    A = 1,\n}\n", "lua", { "Z.Speed": 3 })).toThrow(/"Z" is not a multi-line table/);
    expect(() => engine.patch(SANDBOX, "lua", { "Loot.Rarity": 3 })).toThrow(/"Loot" is not a multi-line table/);
    expect(() => engine.patch(SANDBOX, "lua", { ZombieLore: 5 })).toThrow(/"ZombieLore" is a table/);
    expect(() => engine.patch("SandboxVars = {\n    L = { 1,\n      2 },\n    A = 1,\n}\n", "lua", { L: [9] })).toThrow(/spans several lines/);
  });

  it("keeps nesting right when a value opens a table on its own line", () => {
    expect(engine.patch("SandboxVars = {\n    L = { 1,\n      2 },\n    A = 1,\n}\n", "lua", { A: 9, B: 1 })).toBe("SandboxVars = {\n    L = { 1,\n      2 },\n    A = 9,\n    B = 1,\n}\n");
  });

  it("ignores assignments inside a block comment and keeps bracketed keys", () => {
    expect(engine.patch("SandboxVars = {\n    --[[ old\n    A = 0,\n    ]]\n    A = 1,\n}\n", "lua", { A: 2 })).toBe("SandboxVars = {\n    --[[ old\n    A = 0,\n    ]]\n    A = 2,\n}\n");
    expect(engine.patch('SandboxVars = {\n    ["A"] = 1,\n}\n', "lua", { A: 2 })).toBe('SandboxVars = {\n    ["A"] = 2,\n}\n');
  });

  it("round-trips strings, arrays, empty tables and nil", () => {
    const patched = engine.patch(SANDBOX, "lua", { Loot: 'a"b\\c\nd', Mods: ["x", "y"], Extra: {}, VERSION: null });
    expect(patched).toBe(
      SANDBOX
        .replace("VERSION = 5,", "VERSION = nil,")
        .replace('Loot = "Normal",', 'Loot = "a\\"b\\\\c\\nd",')
        .replace(/}\n$/, '    Mods = { "x", "y" },\n    Extra = {},\n}\n')
    );
    expect(engine.parse(patched, "lua")).toMatchObject({ VERSION: null, Loot: 'a"b\\c\nd', Mods: ["x", "y"], Extra: {} });
  });

  it("refuses a patch it cannot place instead of writing outside the table", () => {
    expect(() => engine.patch("SandboxVars = { A = 1 }\n", "lua", { B: 2 })).toThrow(/semantic verification/);
    expect(() => engine.patch("SandboxVars = {\n    A = 1,\n", "lua", { A: 2 })).toThrow(/Unbalanced curly braces/);
  });

  it("serialize rejects keys that are not Lua identifiers", () => {
    expect(() => engine.serialize({ "a-b": 1 }, "lua")).toThrow(/unsupported lua key "a-b"/i);
    expect(engine.serialize({ A: 1, T: { B: "x" } }, "lua")).toBe('SandboxVars = {\n    A = 1,\n    T = {\n        B = "x",\n    },\n}\n');
  });
});

describe("review #18.5: Lua brace check ignores strings and comments", () => {
  it("accepts braces inside string literals, long strings and comments", () => {
    const content = [
      "SandboxVars = {",
      '    Motd = "hello {name",',
      "    Other = 'a } b',",
      '    Escaped = "quote \\" then }",',
      "    -- } stray",
      "    --[[ { {",
      "    ]]",
      "    Zombies = 4,",
      "}",
      "",
    ].join("\n");
    const report = engine.validate("SandboxVars.lua", content);
    expect(report.issues).toEqual([]);
    expect(report.parsedData).toEqual({ Motd: "hello {name", Other: "a } b", Escaped: 'quote " then }', Zombies: 4 });
    // Long strings are skipped by the brace check too (the value parser does not read them).
    expect(engine.validate("SandboxVars.lua", "SandboxVars = {\n    Long = [==[ } ]] } ]==],\n}\n").issues).toEqual([]);
    expect(engine.patch('SandboxVars = {\n    Motd = "hello {name",\n    Zombies = 4,\n}\n', "lua", { Zombies: 2, Motd: "bye }" }))
      .toBe('SandboxVars = {\n    Motd = "bye }",\n    Zombies = 2,\n}\n');
  });

  it("still reports genuinely unbalanced braces", () => {
    expect(engine.validate("SandboxVars.lua", "SandboxVars = {\n    A = 1,\n").issues.map((issue) => issue.message))
      .toEqual(["Unbalanced curly braces in Lua configuration (remaining open: 1)"]);
    expect(engine.validate("SandboxVars.lua", "SandboxVars = {\n    A = 1,\n}\n}\n").issues.map((issue) => issue.message))
      .toEqual(["Unexpected closing brace '}' in Lua configuration"]);
  });
});
