import { describe, expect, it } from "vitest";
import { BepInExAdapter } from "../src/bepinex-adapter.js";

const adapter = new BepInExAdapter();
const cfg = (content: string) => adapter.validateConfig("Server.cfg", content);
const xml = (content: string) => adapter.validateConfig("serverconfig.xml", content);

describe("BepInEx setting types and section aliases", () => {
  it("rejects empty files and nameless settings", async () => {
    expect((await cfg("\r\n")).valid).toBe(false);
    expect(await cfg("[S]\n=empty\n[ ]")).toMatchObject({ valid: false, issues: [{ key: "line:2" }, { key: "line:3" }] });
  });

  it("retains sections named like their settings and values ending in a bracket", async () => {
    const result = await cfg([
      "[Server]", "Server=false", "Tag=welcome [PvE]", "Speed=1.5", "# Setting type: Boolean", "",
      "Other=plain", ";comment", "[Server]", "ServerPort=2456", "Support=enabled",
    ].join("\r\n"));
    expect(result.issues).toEqual([]);
    expect(result.parsedData).toMatchObject({
      Server: { Server: false, Tag: "welcome [PvE]", Speed: 1.5, ServerPort: 2456, Other: "plain" },
      "Server.Server": false, "Server.Speed": 1.5,
    });
  });

  it.each([
    ["Byte", "000255", "256"], ["UInt16", "+65535", "-1"], ["Int16", "-32768", "-32769"],
    ["Int32", "2147483647", "1.3"], ["UInt32", "4294967295", "one"],
    ["Int64", "-9223372036854775808", "9223372036854775808"],
    ["UInt64", "18446744073709551615", "99999999999999999999999999"],
  ])("checks the declared %s range without rounding integer strings", async (type, good, bad) => {
    const prefix = "[Stats]\n# Setting type: " + type + "\nValue=";
    const valid = await cfg(prefix + good);
    expect(valid.issues).toEqual([]);
    if (type.endsWith("64")) expect(valid.parsedData.Value).toBe(good);
    expect(await cfg(prefix + bad)).toMatchObject({ valid: false, issues: [{ key: "Stats.Value", severity: "Medium" }] });
  });

  it("applies port constraints to ServerPort and accepts integer world sizes only", async () => {
    const settings = await cfg("[S]\nServerPort=70000\nPort=0\nQueryPort=1.5\nWorldSize=1024.5\nWorldGenSize=bad");
    expect(settings.issues.map(i => i.key)).toEqual(["S.ServerPort", "S.Port", "S.QueryPort", "S.WorldSize", "S.WorldGenSize"]);
    expect((await cfg("[S]\nServerPort=65535\nPort=1\nWorld Size=1024\nWorldGenSize=32768")).valid).toBe(true);
  });
});

describe("7 Days to Die XML configuration", () => {
  it("requires a complete ServerSettings root in serverconfig.xml", async () => {
    for (const bad of [" ", "<Other/>", "<ServerSettings/><S/>", "<ServerSettings><!-- broken</ServerSettings>"]) {
      expect(await xml(bad)).toMatchObject({ valid: false, issues: [{ key: "ServerSettings" }] });
    }
    expect((await xml("<ServerSettings/>")).valid).toBe(true);
    expect((await adapter.validateConfig("plugin.xml", "<Plugin/>")).valid).toBe(true);
    expect((await adapter.validateConfig("plugin.xml", "<Plugin>")).valid).toBe(false);
  });

  it("reports incomplete properties without silently skipping them", async () => {
    const result = await xml('<ServerSettings><property name=" " value="v"/><property value="1"/><property name="Port"/></ServerSettings>');
    expect(result.issues.map(i => i.key)).toEqual(["property", "property", "Port"]);
    expect(result.valid).toBe(false);
  });

  it("decodes entities, quoted delimiters and reversed attributes", async () => {
    const body = '<ServerSettings><property value="Bob\'s world &amp; town > 2" name="ServerName"/>' +
      '<property name="WebDashboardPort" value="&#50;6900"/><property name="Support" value="true"/></ServerSettings>';
    for (const content of [body, '<?xml version="1.0"?>' + body]) {
      const result = await adapter.validateConfig("server.cfg", content);
      expect(result).toMatchObject({ valid: true, format: "xml", parsedData: { ServerName: "Bob's world & town > 2", WebDashboardPort: 26900 } });
    }
  });

  it("retains independent value errors on a structurally incomplete document", async () => {
    const result = await xml('<ServerSettings><property name="Port" value="0x10"/><property name="WorldSize" value="12345.5"/>' +
      '<property name="ServerMaxPlayerCount" value="251"/>');
    expect(result.issues.map(i => i.key)).toEqual(["ServerSettings", "Port", "WorldSize", "ServerMaxPlayerCount"]);
  });
});
