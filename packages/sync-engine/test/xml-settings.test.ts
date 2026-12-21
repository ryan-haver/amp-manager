import { describe, expect, it } from "vitest";
import { ConfigEngine } from "../src/config-engine.js";

const engine = new ConfigEngine();
describe("XML property inspection and editing", () => {
  it("never reads or edits sample properties inside CDATA, instructions or comments", () => {
    const hidden = '<property name="ServerPort" value="1"/>';
    const prefix = '<S><?example ' + hidden + '?><![CDATA[' + hidden + ']]><!-- ' + hidden + ' -->';
    const xml = prefix + '<property value="2456" name="ServerPort"/></S>';
    expect(engine.parse(xml, "xml").ServerPort).toBe(2456);
    expect(engine.inspectXmlSettings(xml, "S")).toEqual({ error: null, properties: [{ name: "ServerPort", value: "2456" }] });
    expect(engine.patch(xml, "xml", { ServerPort: 2458 })).toBe(prefix + '<property value="2458" name="ServerPort"/></S>');
  });

  it("preserves incomplete properties as diagnostics without exposing them as valid settings", () => {
    const xml = '<S><property value="first"/><property name="a"/><property name="b" value="a &amp; b > c"/></S>';
    expect(engine.inspectXmlSettings(xml).properties).toEqual([
      { name: "", value: "first" }, { name: "a", value: undefined }, { name: "b", value: "a & b > c" },
    ]);
    expect(engine.parse(xml, "xml")).toEqual({ b: "a & b > c" });
  });

  it.each([
    ["<S/><S/>", "multiple root"], ["<S/> extra <S/>", "outside XML root"], ["<Other/>", "Expected XML root"],
    ["<!-- nothing -->", "Missing XML root"], ["<S><![CDATA[<sample></S>", "Unclosed XML CDATA"],
    ["<S></S a='1'>", "Malformed XML closing"], ["</S>", "expected </none>"],
  ])("reports the structural error for %s", (xml, expected) => {
    expect(engine.inspectXmlSettings(xml, "S").error).toContain(expected);
  });

  it("limits property inspection before scanning an oversized buffer", () => {
    expect(engine.inspectXmlSettings("<S/>" + " ".repeat(8 * 1024 * 1024))).toEqual({
      error: "Configuration byte limit exceeded", properties: [],
    });
  });
});
