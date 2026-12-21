import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it, vi } from "vitest";

const contracts = "generate-amp-contracts";
const tools = "generate-tool-reference";
const generated = "packages/amp-client/src/contracts.generated.ts";
const reference = "docs/MCP_TOOLS_REFERENCE.md";
const bundled = "config/AMP_API_Spec.json";
const controller = "packages/amp-client/spec/2.8.0.8-controller.json";
const minecraft = "packages/amp-client/spec/2.8.0.10-minecraft.json";
const schemas = "../../mcp-server/dist/schemas.js";

afterEach(() => {
  vi.doUnmock(schemas);
  vi.restoreAllMocks();
  vi.resetModules();
});

// Capture all generated output in memory. The generators resolve their files
// relative to import.meta.url, independently of the caller's working directory.
async function run(script: string, args: string[] = [], replacements: Record<string, string | null> = {}) {
  const argv = process.argv;
  const read = fs.readFileSync;
  const exists = fs.existsSync;
  const fileName = (file: unknown) => file instanceof URL ? path.relative(process.cwd(), fileURLToPath(file)).split(path.sep).join("/") : "";
  const writes: { name: string; text: string }[] = [];
  try {
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    vi.spyOn(fs, "writeFileSync").mockImplementation((file, text) => {
      if (args.length) throw new Error("Check mode attempted a write");
      writes.push({ name: fileName(file), text: String(text) });
    });
    vi.spyOn(fs, "existsSync").mockImplementation(file => replacements[fileName(file)] !== null && exists(file));
    vi.spyOn(fs, "readFileSync").mockImplementation(((file: fs.PathOrFileDescriptor, encoding?: BufferEncoding) => {
      const key = fileName(file);
      return Object.hasOwn(replacements, key) ? replacements[key] : read(file, encoding);
    }) as typeof fs.readFileSync);
    process.argv = [process.execPath, path.resolve("scripts", script + ".mjs"), ...args];
    vi.resetModules();
    const entry = "../../../scripts/" + script + ".mjs";
    await import(entry);
    return writes;
  } finally {
    process.argv = argv;
    vi.restoreAllMocks();
  }
}

it.each([
  [contracts, generated, "AMP contracts differ"],
  [tools, reference, "Tool reference is stale"],
])("rebuilds %s reproducibly and checks published files without writing", async (script, name, message) => {
  const expected = fs.readFileSync(name, "utf8").replaceAll("\r\n", "\n");
  await expect(run(script)).resolves.toEqual([{ name, text: expected }]);
  await expect(run(script, ["--check"], { [name]: expected.replaceAll("\n", "\r\n") })).resolves.toEqual([]);
  await expect(run(script, ["--check"], { [name]: expected + "stale" })).rejects.toThrow(message);
});

it("rejects an absent contract table and misspelled or repeated check flags", async () => {
  await expect(run(contracts, ["--check"], { [generated]: null })).rejects.toThrow("AMP contracts differ");
  for (const args of [["--chek"], ["--check", "--check"]]) {
    await expect(run(contracts, args)).rejects.toThrow("Usage: generate-amp-contracts");
  }
});

const arg = { Name: "kind", TypeName: "Kind", Optional: false, ParamEnumValues: { Read: 1, Write: 2 } };
const operation = { ReturnTypeName: "String", Parameters: [arg], IsComplexType: false };

it.each([
  { ...operation, ReturnTypeName: "  " },
  { ...operation, IsComplexType: "false" },
  { ...operation, Parameters: [arg, arg] },
  ...[{ Name: "sessionId" }, { TypeName: " " }, { Optional: 0 }, { ParamEnumValues: [] },
    { ParamEnumValues: false }, { ParamEnumValues: { invalid: 0.25 } }].map(change =>
    ({ ...operation, Parameters: [{ ...arg, ...change }] })),
])("rejects invalid API field declarations before generation (%#)", async declaration => {
  await expect(run(contracts, [], { [bundled]: JSON.stringify({ Example: { Read: declaration } }) })).rejects.toThrow("Example/Read");
});

it("compares all fields of the shared backup-list contract and rejects inconsistent enums", async () => {
  const backup = { ReturnTypeName: "IEnumerable<JObject>", Parameters: [], IsComplexType: false };
  await expect(run(contracts, [], { [minecraft]: JSON.stringify({ LocalFileBackupPlugin: { GetBackups: backup } }) }))
    .rejects.toMatchObject({ code: "ERR_ASSERTION" });
  const mismatch = { ...operation, Parameters: [{ ...arg, ParamEnumValues: { Read: 1, Write: 3 } }] };
  await expect(run(contracts, [], {
    [bundled]: JSON.stringify({ Example: { Read: operation } }),
    [controller]: JSON.stringify({ Example: { Read: mismatch } }),
  })).rejects.toMatchObject({ code: "ERR_ASSERTION" });
});

it("classifies parameter reordering separately from a changed manager signature", async () => {
  const other = { Name: "message", TypeName: "String", Optional: true };
  const entry = { ...operation, Parameters: [arg, other] };
  const observed = { ...entry, Parameters: [other, arg] };
  const revised = { ...observed, IsComplexType: true };
  const [result] = await run(contracts, [], {
    [bundled]: "\uFEFF" + JSON.stringify({ Example: { Read: entry } }),
    [controller]: JSON.stringify({ Example: { Read: observed, Added: operation } }),
    [minecraft]: JSON.stringify({ Example: { Read: revised, Added: operation } }),
  });
  expect(result.text).toContain("AMP_REVISED_CONTRACTS = {\n} as const;");
  expect(result.text).toContain('AMP_CONTROLLER_ADDITIONS = {\n  "Example/Added"');
  expect(result.text).toContain('AMP_MANAGER_REVISIONS = {\n  "Example/Read"');
  expect(result.text).toContain("AMP_MANAGER_ADDITIONS = {\n} as const;");
});

it("escapes Markdown cells and lists tools with no required fields", async () => {
  vi.doMock(schemas, () => ({
    MCP_TOOL_DEFINITIONS: [{ name: "amp_list_instances", description: "Inventory | count\nand status", inputSchema: {} }],
    MCP_RESOURCE_DEFINITIONS: [{ uri: "amp://example", description: "First | second" }],
    MCP_PROMPT_DEFINITIONS: [{ name: "preview", arguments: [], description: "Review\nonly" }],
  }));
  const [output] = await run(tools);
  expect(output.text).toContain("Inventory \\| count and status");
  expect(output.text).toContain("First \\| second");
  expect(output.text).toContain("None | Review only");
});
