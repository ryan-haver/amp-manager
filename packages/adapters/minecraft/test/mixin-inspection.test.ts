import { describe, expect, it, vi } from "vitest";
import {
  classifyModEnvironment, createMockJarBuffer, createMockMixinClassBuffer, extractMixinsFromEntries,
  inspectJarBuffer, JarNotInspectedError, MAX_JAR_CLASS_SCAN_BYTES, parseMixinTargetsFromClass,
  type JarEntrySource,
} from "../src/jar-inspector.js";

const unavailable = new JarNotInspectedError("over_budget", "class too large");
const neutral = { modId: "test", loader: "generic", mixinInfo: extractMixinsFromEntries(new Map()) } as const;

// Non-executable class metadata with a visible annotation, member attributes, a nested
// annotation and non-string constants. Only the top-level mixin target is relevant.
function annotatedClass(nesting = 0) {
  const word = (n: number) => [n >> 8, n & 255];
  const utf8 = (s: string) => [1, ...word(s.length), ...Buffer.from(s)];
  const attr = (id: number, payload: number[]) => [...word(id), 0, 0, ...word(payload.length), ...payload];
  const tag = (s: string) => s.charCodeAt(0);
  const annotation = [
    ...word(1), ...word(2), ...word(4),
    ...word(3), ...Array(nesting).fill([tag("["), 0, 1]).flat(), tag("s"), ...word(4),
    ...word(5), tag("e"), ...word(7), ...word(8),
    ...word(5), tag("@"), ...word(2), ...word(1), ...word(3), tag("s"), ...word(8),
    ...word(5), tag("I"), ...word(9),
  ];
  return Buffer.from([
    0xca, 0xfe, 0xba, 0xbe, 0, 0, 0, 52, ...word(15),
    ...utf8("RuntimeVisibleAnnotations"), ...utf8("Lorg/spongepowered/asm/mixin/Mixin;"),
    ...utf8("targets"), ...utf8("example.World"), ...utf8("Other"), ...utf8("I"), ...utf8("LKind;"), ...utf8("ignored"),
    3, 0, 0, 0, 1, 5, ...Buffer.alloc(8), 6, ...Buffer.alloc(8), 15, 1, 0, 1,
    ...Buffer.alloc(8), // access flags, this class, super, no interfaces
    ...word(1), ...word(2), ...word(5), ...word(6), ...word(1), ...attr(5, [0, 0]),
    ...word(0), ...word(2), ...attr(5, []), ...attr(1, annotation),
  ]);
}

describe("mixin inspection with incomplete sources", () => {
  it("reads the visible annotation while skipping attributes, constants and nested targets", () => {
    expect(parseMixinTargetsFromClass(annotatedClass())).toEqual(["example.World"]);
    expect(parseMixinTargetsFromClass(annotatedClass(20))).toEqual([]);
  });

  it("retains broken config names, de-duplicates declarations and ignores blank target strings", () => {
    const config = "config.json";
    const source: JarEntrySource = {
      entryNames: [config, "bad.mixins.json", "empty.mixins.json", "gone.mixins.json", "Test.class"],
      has: () => true,
      read: (name) => {
        if (name === config) return Buffer.from('{"mixins":["Test"]}');
        if (name === "Test.class") return createMockMixinClassBuffer({ className: "Test", stringTargets: [" ", "example.Read"] });
        if (name === "bad.mixins.json") return Buffer.from("not JSON");
        if (name === "empty.mixins.json") return Buffer.from("[]");
        return undefined;
      },
    };
    expect(extractMixinsFromEntries(source, [{ config }, { config, environment: "client" }])).toEqual({
      mixinConfigs: ["config.json", "bad.mixins.json", "empty.mixins.json", "gone.mixins.json"],
      mixinTargets: ["example.Read"], hasClientMixins: true, hasCommonOrServerMixins: true,
    });
  });

  it("stops collecting target classes at the read budget and still classifies later configs", () => {
    const read = vi.fn((name: string) => {
      if (name === "ui.json") return Buffer.from('{"client":["Gone","Large","Never"]}');
      if (name === "common.json") return Buffer.from('{"mixins":["Later"]}');
      if (name === "Large.class") throw unavailable;
      return undefined;
    });
    const result = extractMixinsFromEntries({ entryNames: [], read, has: () => true }, ["ui.json", "common.json"]);
    expect(result).toMatchObject({ hasClientMixins: true, hasCommonOrServerMixins: true, mixinTargets: [] });
    expect(read.mock.calls.map(([name]) => name)).toEqual(["ui.json", "Gone.class", "Large.class", "common.json"]);
  });

  it("propagates unexpected class-read failures for both target and side inspection", () => {
    const entries = {
      entryNames: ["Example.class"], has: () => true,
      read: (name: string) => {
        if (name === "mod.json") return Buffer.from('{"mixins":["Example"]}');
        throw new Error("file read failed");
      },
    };
    expect(() => extractMixinsFromEntries(entries, ["mod.json"])).toThrow("file read failed");
    expect(() => classifyModEnvironment({ ...neutral, entries })).toThrow("file read failed");
  });

  it("avoids a client-only verdict when evidence is missing or too large", () => {
    const client = Buffer.from("net/minecraft/client/Example");
    const entries = {
      entryNames: ["Seen.class", "Skipped.class"], has: () => true,
      read: (name: string) => name === "Seen.class" ? client : undefined,
    };
    expect(classifyModEnvironment({ ...neutral, entries })).toBe("unknown");
    expect(classifyModEnvironment({ ...neutral, entries: { ...entries, read: () => { throw unavailable; } } })).toBe("unknown");
    const block = Buffer.alloc(1024 * 1024);
    client.copy(block);
    const classes = new Map<string, Buffer>();
    for (let i = 0; i <= MAX_JAR_CLASS_SCAN_BYTES / block.length; i++) classes.set(i + ".class", block);
    expect(classifyModEnvironment({ ...neutral, entries: classes })).toBe("unknown");
    expect(classifyModEnvironment({ ...neutral, entries, loader: "paper" })).toBe("server_only");
    expect(classifyModEnvironment({ ...neutral, entries, hasCommonEntrypoint: true })).toBe("unknown");
  });

  it("does not silently suppress a backing storage failure inside a nested JAR", () => {
    const descriptor = JSON.stringify({ id: "outer", jars: ["child.jar"] });
    const child = createMockJarBuffer({ "fabric.mod.json": '{"id":"inner"}' });
    const bytes = createMockJarBuffer({ "fabric.mod.json": descriptor, "child.jar": child }, { compress: false });
    const childStart = bytes.indexOf(child);
    const slice = bytes.subarray.bind(bytes);
    const fault = vi.spyOn(bytes, "subarray").mockImplementation((start, end) => {
      if (start === childStart) throw new Error("nested read failed");
      return slice(start, end);
    });
    try {
      expect(() => inspectJarBuffer(bytes)).toThrow("nested read failed");
    } finally {
      fault.mockRestore();
    }
  });
});
