import { describe, expect, it } from "vitest";
import { ConfigEngine } from "../src/config-engine.js";

const engine = new ConfigEngine();

const TUPLE = 'OptionSettings=(Difficulty=None,DayTimeSpeedRate=1.000000,ServerName="Default Palworld Server",ServerDescription="x,Rate=1",Rate=2.0,CrossplayPlatforms=(Steam,Xbox,PS5,Mac),bEnablePlayerToPlayerDamage=False)';
const PALWORLD = `; hdr\n[ServerSettings]\nServerName=AMP\nMaxPlayers=16\n\n[/Script/Pal.PalGameWorldSettings]\n${TUPLE}\n`;

describe("review #18.4: INI patches resolve to exactly one target", () => {
  it("edits only the tuple member for an unqualified PalWorldSettings key", () => {
    // Was: also wrote a bogus `DayTimeSpeedRate=2.5` line above [ServerSettings].
    expect(engine.patch(PALWORLD, "ini", { DayTimeSpeedRate: 2.5 })).toBe(PALWORLD.replace("DayTimeSpeedRate=1.000000", "DayTimeSpeedRate=2.5"));
  });

  it("accepts every explicit spelling of a tuple member", () => {
    const expected = PALWORLD.replace("DayTimeSpeedRate=1.000000", "DayTimeSpeedRate=3");
    for (const key of ["OptionSettings.DayTimeSpeedRate", "/Script/Pal.PalGameWorldSettings.DayTimeSpeedRate", "/Script/Pal.PalGameWorldSettings.OptionSettings.DayTimeSpeedRate"]) {
      expect(engine.patch(PALWORLD, "ini", { [key]: 3 })).toBe(expected);
    }
  });

  it("refuses an unqualified key that names more than one place, listing the candidates", () => {
    expect(() => engine.patch(PALWORLD, "ini", { ServerName: "New" })).toThrow(
      'Ambiguous ini key "ServerName": it matches [ServerSettings] ServerName, OptionSettings.ServerName in [/Script/Pal.PalGameWorldSettings]; qualify it as "Section.ServerName"'
    );
    expect(() => engine.patch("[A]\nPort=1\n[B]\nPort=2\n", "ini", { Port: 9 })).toThrow(
      'Ambiguous ini key "Port": it matches [A] Port, [B] Port; qualify it as "Section.Port"'
    );
    expect(() => engine.patch('[S]\nO=(A=1)\n[T]\nO=(A=5)\n', "ini", { "O.A": 6 })).toThrow('Ambiguous ini key "O.A": it matches O.A in [S], O.A in [T]');
  });

  it("keeps an explicit section exact", () => {
    expect(engine.patch(PALWORLD, "ini", { "ServerSettings.ServerName": "New", ServerSettings: { MaxPlayers: 32 } }))
      .toBe(PALWORLD.replace("ServerName=AMP", "ServerName=New").replace("MaxPlayers=16", "MaxPlayers=32"));
    expect(engine.patch(PALWORLD, "ini", { "OptionSettings.ServerName": "Mine" })).toBe(PALWORLD.replace('"Default Palworld Server"', '"Mine"'));
    expect(engine.patch('[S]\nO=(A=1,B="x")\n[T]\nO=(A=5)\n', "ini", { "T.O.A": 6, "S.A": 7 })).toBe('[S]\nO=(A=7,B="x")\n[T]\nO=(A=6)\n');
  });

  it("lets a root-scope line win over the same key inside a section", () => {
    expect(engine.patch("Port=1\n[A]\nPort=2\n", "ini", { Port: 9 })).toBe("Port=9\n[A]\nPort=2\n");
  });

  it("refuses an unqualified key that is absent from a file with sections, and a missing tuple member", () => {
    expect(() => engine.patch(PALWORLD, "ini", { ExpRate: 2 })).toThrow(/key "ExpRate" was not found; qualify it as "Section.ExpRate"/);
    expect(() => engine.patch(PALWORLD, "ini", { "OptionSettings.ExpRate": 2 })).toThrow(/tuple "OptionSettings" has no member "ExpRate"/);
  });

  it("patches and appends root keys in a sectionless file (Project Zomboid servertest.ini)", () => {
    expect(engine.patch("; pz\nMaxPlayers=16\nPVP=true\nMods=a;b\n", "ini", { MaxPlayers: 32, PVP: false, Mods: "a;b;c", NewKey: 1 }))
      .toBe("; pz\nMaxPlayers=32\nPVP=false\nMods=a;b;c\nNewKey=1\n");
  });

  it("writes lowercase booleans on plain lines, True/False in tuples, and null as empty", () => {
    expect(engine.patch("[S]\nbEnabled=False\nName=x\n", "ini", { "S.bEnabled": true, "S.Name": null, "S.New": false })).toBe("[S]\nbEnabled=true\nName=\nNew=false\n");
    expect(engine.patch(PALWORLD, "ini", { bEnablePlayerToPlayerDamage: true, Difficulty: null }))
      .toBe(PALWORLD.replace("bEnablePlayerToPlayerDamage=False", "bEnablePlayerToPlayerDamage=True").replace("Difficulty=None", "Difficulty="));
  });

  it("edits several members of one tuple, keeping quoted slots quoted", () => {
    expect(engine.patch('[S]\nO=(A=1,B="x",C=True,D="")\n', "ini", { A: 2, B: "y", C: false, D: "secret" })).toBe('[S]\nO=(A=2,B="y",C=False,D="secret")\n');
  });

  it("does not edit text inside a quoted tuple string", () => {
    // Was: `ServerDescription="x,Rate=5,Rate=5` (value rewritten inside the string, closing quote lost).
    expect(engine.patch(PALWORLD, "ini", { Rate: 5 })).toBe(PALWORLD.replace(",Rate=2.0,", ",Rate=5,"));
  });

  it("refuses to overwrite a nested tuple value but still edits its neighbours", () => {
    // Was: `CrossplayPlatforms=Steam,Xbox,PS5,Mac)` (group opened, never closed).
    expect(() => engine.patch(PALWORLD, "ini", { CrossplayPlatforms: "Steam" })).toThrow(/nested tuple and list values cannot be patched/);
    expect(engine.parse(PALWORLD, "ini")).toMatchObject({ "/Script/Pal.PalGameWorldSettings": { OptionSettings: { CrossplayPlatforms: "(Steam,Xbox,PS5,Mac)", Rate: 2 } } });
  });

  it("rejects object values instead of writing [object Object]", () => {
    expect(() => engine.patch(PALWORLD, "ini", { "/Script/Pal.PalGameWorldSettings": { OptionSettings: { DayTimeSpeedRate: 2.5 } } })).toThrow(/objects cannot be written/);
    expect(() => engine.patch("[S]\nA=1\n", "ini", { "S.A": [{ x: 1 }] })).toThrow(/objects cannot be written/);
  });

  it("replaces duplicate-key lists in place and collapses them for a scalar", () => {
    const content = "[S]\nActiveMods=1\nActiveMods=2\nX=1\n";
    expect(engine.patch(content, "ini", { "S.ActiveMods": [7, 8, 9] })).toBe("[S]\nActiveMods=7\nActiveMods=8\nActiveMods=9\nX=1\n");
    expect(engine.patch(content, "ini", { "S.ActiveMods": 9 })).toBe("[S]\nActiveMods=9\nX=1\n");
    expect(engine.patch(content, "ini", { "S.ActiveMods": [] })).toBe("[S]\nX=1\n");
  });

  it("appends to the right section, creates new sections, and keeps the final newline and line endings", () => {
    expect(engine.patch("[A]\nx=1\n\n; about b\n[B]\ny=2\n", "ini", { "A.z": 3, "B.w": 4, "C.v": 5 })).toBe("[A]\nx=1\nz=3\n\n; about b\n[B]\ny=2\nw=4\n\n[C]\nv=5\n");
    expect(engine.patch("[A]\r\nx = 1\r\n", "ini", { "A.x": 3, "A.y": 4 })).toBe("[A]\r\nx = 3\r\ny=4\r\n");
    expect(engine.patch("", "ini", { "S.a": 1 })).toBe("[S]\na=1\n");
    expect(engine.patch("a=1", "ini", { b: 2 })).toBe("a=1\nb=2");
  });

  it("writes a byte-order mark back", () => {
    expect(engine.patch("﻿[S]\r\na=1\r\n", "ini", { "S.a": 2 })).toBe("﻿[S]\r\na=2\r\n");
  });
});

describe("review: semantic verification for line formats", () => {
  it("refuses an INI patch that would shadow a tuple line with a plain key", () => {
    expect(() => engine.patch("[S]\nO=(A=1)\n", "ini", { "S.O": "x" })).toThrow(/semantic verification/);
  });

  it("accepts values that differ from the re-parse only by type coercion", () => {
    expect(engine.patch("[S]\nA=1\nB=x\nC=1\n", "ini", { "S.A": "5", "S.B": "True", "S.C": 1.5 })).toBe("[S]\nA=5\nB=True\nC=1.5\n");
    expect(engine.patch("a=1\na=2\nb=3\n", "properties", { a: 9, b: null, c: [1, 2], d: '"quoted"', e: "null" })).toBe('a=9\na=9\nb=\nc=1,2\nd="quoted"\ne=null\n');
  });
});
