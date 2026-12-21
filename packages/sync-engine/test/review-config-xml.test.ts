import { describe, expect, it } from "vitest";
import { ConfigEngine } from "../src/config-engine.js";

const engine = new ConfigEngine();
const syntaxIssues = (file: string, content: string) =>
  engine.validate(file, content).issues.map((issue) => issue.message);

const SEVEN_DAYS = [
  '<?xml version="1.0"?>',
  "<ServerSettings>",
  "  <!-- GENERAL SERVER SETTINGS -->",
  '  <property name="ServerName"\t\t\t\t\tvalue="My Game Host"/>\t\t\t<!-- Whatever you want the name of the server to be. -->',
  '  <property name="ServerPort" value="26900"/>',
  '  <property name="ServerPassword" value="old" />',
  '  <!-- <property name="TelnetPassword" value="commented-out"/> -->',
  '  <property name="EACEnabled" value="true"/>',
  "</ServerSettings>",
  "",
].join("\n");

const SPACE_ENGINEERS = [
  '<?xml version="1.0"?>',
  '<MyConfigDedicated xmlns:xsd="http://www.w3.org/2001/XMLSchema" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">',
  "  <SessionSettings>",
  "    <GameMode>Survival</GameMode>",
  "    <Mods />",
  '    <Scenario xsi:nil="true" />',
  "  </SessionSettings>",
  "  <Administrators />",
  "  <ServerName>Old</ServerName>",
  "  <ServerPasswordHash />",
  "  <ServerPort>27016</ServerPort>",
  "</MyConfigDedicated>",
].join("\n");

describe("review #5: XML syntax check accepts well-formed files", () => {
  it("validates a 7 Days to Die serverconfig.xml with self-closing property tags", () => {
    const report = engine.validate("serverconfig.xml", SEVEN_DAYS);
    expect(report.issues).toEqual([]);
    expect(report.valid).toBe(true);
    expect(report.parsedData).toEqual({ ServerName: "My Game Host", ServerPort: 26900, ServerPassword: "old", EACEnabled: true });
  });

  it("validates a Space Engineers config with namespaced attributes and `<Tag />` elements", () => {
    const report = engine.validate("SpaceEngineers-Dedicated.cfg", SPACE_ENGINEERS);
    expect(report.format).toBe("xml");
    expect(report.issues).toEqual([]);
    expect(report.parsedData).toEqual({ GameMode: "Survival", ServerName: "Old", ServerPort: 27016 });
  });

  it("accepts its own serialize() output", () => {
    const xml = engine.serialize({ ServerPort: 26900, ServerName: `Bob's "Server" & co` }, "xml");
    expect(xml).toBe('<?xml version="1.0"?>\n<ServerSettings>\n  <property name="ServerPort" value="26900"/>\n  <property name="ServerName" value="Bob\'s &quot;Server&quot; &amp; co"/>\n</ServerSettings>\n');
    const report = engine.validate("serverconfig.xml", xml);
    expect(report.issues).toEqual([]);
    expect(report.parsedData).toEqual({ ServerPort: 26900, ServerName: `Bob's "Server" & co` });
  });

  it.each([
    ["a tag inside a comment", "<S>\n<!-- <old> -->\n<a>1</a>\n</S>"],
    ["a closing tag inside a comment", "<S>\n<!-- </S> -->\n<a>1</a>\n</S>"],
    ["a tag inside CDATA", "<S><a><![CDATA[<b>]]></a></S>"],
    ["'>' inside an attribute value", '<S><p name="a" value="x>y"></p></S>'],
    ["'/>' inside an attribute value", '<S><p name="a" value="x/>y"/></S>'],
    ["a single-quoted attribute", `<S><p value='a "b" c' /></S>`],
    ["a declaration, doctype and byte-order mark", '﻿<?xml version="1.0" encoding="utf-8"?>\n<!DOCTYPE S>\n<S><a>1</a></S>'],
    ["attributes spread over several lines", '<S><property name="B"\n   value="2"\n/></S>'],
  ])("accepts %s", (_label, content) => {
    expect(syntaxIssues("x.xml", content)).toEqual([]);
  });

  it.each([
    ["<S><a></b></S>", "Mismatched XML closing tag </b> (expected </a>)"],
    ["<MyConfigDedicated><ServerPort>27016</WrongClosingTag></MyConfigDedicated>", "Mismatched XML closing tag </WrongClosingTag> (expected </ServerPort>)"],
    ["<S><a></S>", "Mismatched XML closing tag </S> (expected </a>)"],
    ['<S>\n  <property name="ServerPort" value="1"/>\n<!-- no closing root -->', "Unclosed XML tags: S"],
    ["<S><!-- oops <a>1</a></S>", "Unclosed XML comment '<!--'"],
    ["<S><a>1 < 2</a></S>", "Malformed XML markup: '<' does not start a well-formed tag, comment or declaration"],
    ["<S><a x=1></a></S>", "Malformed XML markup: '<' does not start a well-formed tag, comment or declaration"],
  ])("still rejects malformed %j", (content, message) => {
    expect(syntaxIssues("x.xml", content)).toEqual([message]);
  });
});

describe("review #5/#18.3: XML parse and patch", () => {
  it("neither parses nor patches a commented-out element", () => {
    const content = '<S>\n  <!-- <property name="Port" value="1"/> <Gone>1</Gone> -->\n  <property name="Port" value="2"/>\n</S>';
    expect(engine.parse(content, "xml")).toEqual({ Port: 2 });
    expect(engine.patch(content, "xml", { Port: 3 })).toBe('<S>\n  <!-- <property name="Port" value="1"/> <Gone>1</Gone> -->\n  <property name="Port" value="3"/>\n</S>');
  });

  it.each([
    ["p@$$word", "p@$$word"],
    ["a$&b", "a$&amp;b"],
    ["a$1b$`c$'d", "a$1b$`c$'d"],
  ])("writes `$` sequences in %j literally", (value, written) => {
    const patched = engine.patch(SEVEN_DAYS, "xml", { ServerPassword: value });
    // A function replacer: a replacement *string* would reinterpret `$` here just as the bug did.
    expect(patched).toBe(SEVEN_DAYS.replace('value="old" />', () => `value="${written}" />`));
    expect(engine.parse(patched, "xml").ServerPassword).toBe(value);
  });

  it("escapes markup in attribute values instead of injecting elements, and round-trips it", () => {
    const hostile = 'x"/><property name="EACEnabled" value="false';
    const patched = engine.patch(SEVEN_DAYS, "xml", { ServerPassword: hostile, ServerPort: "Tom & Jerry <1>" });
    expect(patched).toContain('<property name="ServerPassword" value="x&quot;/&gt;&lt;property name=&quot;EACEnabled&quot; value=&quot;false" />');
    expect(patched).toContain('<property name="ServerPort" value="Tom &amp; Jerry &lt;1&gt;"/>');
    expect(engine.validate("serverconfig.xml", patched).issues).toEqual([]);
    expect(engine.parse(patched, "xml")).toEqual({ ServerName: "My Game Host", ServerPort: "Tom & Jerry <1>", ServerPassword: hostile, EACEnabled: true });
  });

  it("keeps the attribute's own quote style, either attribute order, and values containing an apostrophe", () => {
    const content = `<S>\n  <property name="Host" value="Bob's Server"/>\n  <property value="1" name="Rev"/>\n  <property name='Single' value='a "q"'/>\n</S>`;
    expect(engine.parse(content, "xml")).toEqual({ Host: "Bob's Server", Rev: 1, Single: 'a "q"' });
    expect(engine.patch(content, "xml", { Host: "New", Rev: 2, Single: `it's "x"` })).toBe(
      `<S>\n  <property name="Host" value="New"/>\n  <property value="2" name="Rev"/>\n  <property name='Single' value='it&apos;s "x"'/>\n</S>`
    );
  });

  it("decodes the predefined and numeric entities on parse and encodes whitespace on write", () => {
    expect(engine.parse('<S><property name="A" value="a &amp; b &lt;c&gt; &quot;d&quot; &apos;e&apos; &#65;&#x42; &bogus; &#0;"/><T>x &amp; y</T></S>', "xml"))
      .toEqual({ A: `a & b <c> "d" 'e' AB &bogus; &#0;`, T: "x & y" });
    expect(engine.patch('<S>\n  <property name="A" value="1"/>\n</S>', "xml", { A: "a\nb\tc" })).toBe('<S>\n  <property name="A" value="a&#10;b&#9;c"/>\n</S>');
  });

  it("patches leaf elements, replaces `<Tag />`, escapes element text and appends new keys before the root close", () => {
    expect(engine.patch(SPACE_ENGINEERS, "xml", { ServerName: "A & B <1>", ServerPasswordHash: "abc", GameMode: "Creative", PauseGameWhenEmpty: true })).toBe(
      SPACE_ENGINEERS
        .replace("<GameMode>Survival</GameMode>", "<GameMode>Creative</GameMode>")
        .replace("<ServerName>Old</ServerName>", "<ServerName>A &amp; B &lt;1&gt;</ServerName>")
        .replace("<ServerPasswordHash />", "<ServerPasswordHash>abc</ServerPasswordHash>")
        .replace("\n</MyConfigDedicated>", "\n  <PauseGameWhenEmpty>true</PauseGameWhenEmpty>\n</MyConfigDedicated>")
    );
  });

  it("appends a new property with the file's line endings and never inside a trailing comment", () => {
    expect(engine.patch('<S>\r\n  <property name="A" value="1"/>\r\n</S>\r\n<!-- end -->\r\n', "xml", { B: "p@$$" }))
      .toBe('<S>\r\n  <property name="A" value="1"/>\r\n  <property name="B" value="p@$$"/>\r\n</S>\r\n<!-- end -->\r\n');
    expect(engine.patch("<S><a>1</a></S>", "xml", { b: 2 })).toBe("<S><a>1</a>\n  <b>2</b>\n</S>");
  });

  it("matches keys case-sensitively and refuses a key that differs only by case", () => {
    const content = '<S>\n  <property name="serverport" value="1"/>\n  <property name="ServerPort" value="2"/>\n</S>';
    expect(engine.patch(content, "xml", { ServerPort: 3 })).toBe('<S>\n  <property name="serverport" value="1"/>\n  <property name="ServerPort" value="3"/>\n</S>');
    expect(() => engine.patch(SEVEN_DAYS, "xml", { servername: "x" })).toThrow(/differs only by letter case from existing "ServerName"/);
    expect(() => engine.patch(SPACE_ENGINEERS, "xml", { gamemode: "x" })).toThrow(/differs only by letter case from existing "GameMode"/);
  });

  it.each([
    [{ "Max Players": 2 }, /unsupported xml key "Max Players"/i],
    [{ 'K" value="1"/><evil x="': 2 }, /unsupported xml key/i],
    [{ "a b><c": 2 }, /unsupported xml key/i],
    [{ ServerName: { nested: 1 } }, /objects and arrays cannot be written/],
    [{ ServerName: [1, 2] }, /objects and arrays cannot be written/],
    [{ ServerName: "bell\u0007" }, /control characters cannot be written/],
  ])("rejects unsafe update %j instead of writing it", (updates, message) => {
    expect(() => engine.patch(SEVEN_DAYS, "xml", updates as Record<string, unknown>)).toThrow(message);
  });

  it("refuses to write a key into a document that has no root element", () => {
    expect(() => engine.patch("", "xml", { A: 1 })).toThrow(/no closing root element/);
  });

  it("writes null as an empty value and booleans as text", () => {
    expect(engine.patch(SEVEN_DAYS, "xml", { ServerPassword: null, EACEnabled: false })).toBe(
      SEVEN_DAYS.replace('value="old" />', 'value="" />').replace('name="EACEnabled" value="true"', 'name="EACEnabled" value="false"')
    );
  });
});
