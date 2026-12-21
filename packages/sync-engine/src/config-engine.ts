import { isDeepStrictEqual } from "node:util";
import { isScalar, parseDocument, stringify as stringifyYaml } from "yaml";
import * as jsonc from "jsonc-parser";
import * as TOML from "@iarna/toml";
import * as path from "node:path";
import { assertSafeObject } from "./safety.js";
import { stripBom } from "./bounded-text.js";
import type {
  ConfigFormat,
  ConfigValidationIssue,
  ConfigValidationReport,
  DiagnosticSeverity,
} from "@amp-manager/types";

export interface ConfigSchemaRule {
  key: string;
  required?: boolean;
  type?: "string" | "number" | "boolean" | "array" | "object";
  min?: number;
  max?: number;
  allowedValues?: unknown[];
  pattern?: RegExp | string;
  severity?: DiagnosticSeverity;
  message?: string;
  suggestedValue?: unknown;
  validate?: (value: unknown, allData: Record<string, unknown>) => string | null | undefined;
}

export type ConfigSchemaInput =
  | ConfigSchemaRule[]
  | Record<string, Omit<ConfigSchemaRule, "key"> & { key?: string }>;

const MAX_CONFIG_BYTES = 8 * 1024 * 1024;
const ARRAY_INDEX = /^(?:0|[1-9]\d*)$/;
const UNSAFE_KEY_SEGMENTS = new Set(["__proto__", "prototype", "constructor"]);
const XML_NAME = /^[A-Za-z_][A-Za-z0-9_.:-]*$/;
const LUA_IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/;
const LUA_RESERVED = new Set([
  "and", "break", "do", "else", "elseif", "end", "false", "for", "function", "goto", "if", "in",
  "local", "nil", "not", "or", "repeat", "return", "then", "true", "until", "while",
]);
const SEMANTIC_VERIFICATION_ERROR = "Unsupported patch: semantic verification detected unrequested configuration changes";

/** Where a line-format patch landed, as a path into the parsed data, and the value it wrote. */
interface ResolvedUpdate {
  path: string[];
  value: unknown;
}

interface IniTupleMember {
  key: string;
  valueStart: number;
  valueEnd: number;
}

interface XmlPropertyTag {
  name: string;
  nameEnd: number;
  value?: { start: number; end: number; quote: '"' | "'" };
}

type LuaInsertNode = Map<string, LuaInsertNode> | { leaf: unknown };

/**
 * Multi-format configuration parser, serializer, validator, and guarded key-value patcher.
 * Supports `properties`, `ini`, `toml`, `yaml`, `json`, `xml`, and `lua`.
 */
export class ConfigEngine {
  /**
   * Detects the configuration format from a file path or extension.
   */
  public detectFormat(filePath: string): ConfigFormat {
    const lower = path.basename(filePath).toLowerCase();
    const ext = path.extname(lower);

    if (ext === ".properties" || lower === "server.properties") {
      return "properties";
    }
    if (ext === ".ini" || ext === ".cfg" && lower.includes("settings")) {
      return "ini";
    }
    if (ext === ".toml") {
      return "toml";
    }
    if (ext === ".yml" || ext === ".yaml") {
      return "yaml";
    }
    if (ext === ".json" || ext === ".jsonc") {
      return "json";
    }
    if (ext === ".xml" || ext === ".sbc" || ext === ".sbs" || lower.endsWith("dedicated.cfg") || lower === "serverconfig.xml") {
      return "xml";
    }
    if (ext === ".lua") {
      return "lua";
    }
    if (ext === ".cfg") {
      return "ini";
    }

    return "properties";
  }

  /**
   * Parses configuration content into a structured key-value object.
   */
  public parse(content: string, format: ConfigFormat): Record<string, unknown> {
    if (Buffer.byteLength(content, "utf8") > MAX_CONFIG_BYTES) throw new Error("Configuration byte limit exceeded");
    content = stripBom(content);
    switch (format) {
      case "properties":
        return this.parseProperties(content);
      case "ini":
        return this.parseIni(content);
      case "toml":
        return this.parseToml(content);
      case "yaml":
        return this.parseYaml(content);
      case "json":
        return this.parseJson(content);
      case "xml":
        return this.parseXml(content);
      case "lua":
        return this.parseLua(content);
      default:
        throw new Error(`Unsupported config format: ${String(format)}`);
    }
  }

  /**
   * Serializes a structured object into the specified configuration format.
   */
  public serialize(data: Record<string, unknown>, format: ConfigFormat): string {
    assertSafeObject(data);
    if (format === "properties" || format === "ini") this.validateLineUpdates(data, format);
    switch (format) {
      case "properties":
        return this.serializeProperties(data);
      case "ini":
        return this.serializeIni(data);
      case "toml": {
        // Use the same TOML implementation in both directions. Quoted keys
        // with dots, dates and nested arrays must survive a full rewrite.
        const output = TOML.stringify(data as Parameters<typeof TOML.stringify>[0]);
        if (!isDeepStrictEqual(structuredClone(this.parse(output, "toml")), structuredClone(data))) {
          throw new Error("Unsupported TOML serialization would change configuration values");
        }
        return output;
      }
      case "yaml":
        return stringifyYaml(data);
      case "json":
        return JSON.stringify(data, null, 2) + "\n";
      case "xml":
        return this.serializeXml(data);
      case "lua":
        return `SandboxVars = ${this.serializeLuaTable(data, 0)}\n`;
      default:
        throw new Error(`Unsupported config format: ${String(format)}`);
    }
  }

  /**
   * Patches supported values, preserving comments where possible and verifying structured-format semantics.
   */
  public patch(content: string, format: ConfigFormat, updates: Record<string, unknown>): string {
    if (Buffer.byteLength(content, "utf8") > MAX_CONFIG_BYTES) throw new Error("Configuration byte limit exceeded");
    // Windows editors prepend a byte-order mark: patch the text without it and write it back.
    const body = stripBom(content);
    const bom = content.slice(0, content.length - body.length);
    assertSafeObject(updates);
    if (format === "properties" || format === "ini") this.validateLineUpdates(updates, format);
    if (format === "properties" && body.split(/\r?\n/).some(line => (line.match(/\\+$/)?.[0].length ?? 0) % 2 === 1)) {
      throw new Error("Unsupported properties continuation; edit the logical value explicitly");
    }
    if (["json", "yaml", "toml"].includes(format)) {
      // Parse and verify before returning text to any caller, including direct library callers.
      const expected = this.parse(body, format);
      // Reject aliased YAML updates below if editing one key would mutate another alias.
      const independent = format === "yaml" ? JSON.parse(JSON.stringify(expected)) : structuredClone(expected);
      for (const [key, value] of Object.entries(this.flattenUpdates(updates))) this.setValueByPath(independent, key, value);
      const result = this.patchContent(body, format, updates);
      if (!isDeepStrictEqual(structuredClone(this.parse(result, format)), independent)) throw new Error(SEMANTIC_VERIFICATION_ERROR);
      return bom + result;
    }
    // Line formats are edited as text: re-parse and prove that only the resolved keys changed.
    const before = this.parse(body, format);
    const resolved: ResolvedUpdate[] = [];
    const result = this.patchContent(body, format, updates, resolved);
    this.verifyLinePatch(before, this.parse(result, format), resolved);
    return bom + result;
  }

  private verifyLinePatch(
    before: Record<string, unknown>,
    after: Record<string, unknown>,
    resolved: ResolvedUpdate[]
  ): void {
    const expected = structuredClone(before);
    for (const { path: keyPath, value } of resolved) {
      let cursor = expected;
      for (const part of keyPath.slice(0, -1)) {
        const next = Object.hasOwn(cursor, part) ? cursor[part] : undefined;
        if (next === null || typeof next !== "object" || Array.isArray(next)) cursor[part] = {};
        cursor = cursor[part] as Record<string, unknown>;
      }
      cursor[keyPath[keyPath.length - 1]] = value;
    }
    if (!isDeepStrictEqual(this.comparableConfig(expected), this.comparableConfig(after))) {
      throw new Error(SEMANTIC_VERIFICATION_ERROR);
    }
  }

  /**
   * Line formats carry no types, so compare what a re-parse can observe: scalars as coerced text,
   * empty values as absent, and a one-element list as its element (duplicate INI keys).
   */
  private comparableConfig(value: unknown): unknown {
    if (Array.isArray(value)) {
      const items = value.map(item => this.comparableConfig(item)).filter(item => item !== "");
      return items.length === 0 ? "" : items.length === 1 ? items[0] : items;
    }
    if (value !== null && typeof value === "object") {
      const out: Record<string, unknown> = {};
      for (const key of Object.keys(value).sort()) {
        const item = this.comparableConfig((value as Record<string, unknown>)[key]);
        if (item !== "") out[key] = item;
      }
      return Object.keys(out).length === 0 ? "" : out;
    }
    const scalar = this.coerceScalar(String(value ?? ""));
    return scalar === null ? "" : String(scalar);
  }

  private validateLineUpdates(data: Record<string, unknown>, format: "properties" | "ini"): void {
    const value = (item: unknown): void => {
      if (typeof item === "string") {
        if (/[\x00-\x1f\x7f]/.test(item) || (item.match(/\\+$/)?.[0].length ?? 0) % 2 === 1 || (format === "ini" && /["\\,()=]/.test(item))) throw new Error(`Unsafe or unsupported ${format} value; control characters, continuations and tuple delimiters cannot be patched`);
      } else if (Array.isArray(item)) item.forEach(value);
      else if (item && typeof item === "object") {
        if (format === "properties") throw new Error("Unsupported properties object value");
        this.validateLineUpdates(item as Record<string, unknown>, format);
      } else if (item !== null && item !== undefined && typeof item !== "boolean" && (typeof item !== "number" || !Number.isFinite(item))) throw new Error("Unsupported configuration value");
    };
    for (const [key, item] of Object.entries(data)) {
      const additive = format === "ini" && /^(?:[A-Za-z0-9_./-]+\.)?\+[A-Za-z0-9_-]+$/.test(key);
      if (!additive && !/^[A-Za-z0-9_./-]+$/.test(key)) throw new Error(`Unsafe or unsupported ${format} key`);
      value(item);
    }
  }

  private patchContent(
    content: string,
    format: ConfigFormat,
    updates: Record<string, unknown>,
    resolved: ResolvedUpdate[] = []
  ): string {
    // patch() has checked the byte budget, update keys and source format.
    switch (format) {
      case "properties":
        return this.patchProperties(content, updates, resolved);
      case "ini":
        return this.patchIni(content, updates, resolved);
      case "toml":
        return this.patchToml(content, updates);
      case "yaml":
        return this.patchYaml(content, updates);
      case "json":
        return this.patchJson(content, updates);
      case "xml":
        return this.patchXml(content, updates, resolved);
      case "lua":
        return this.patchLua(content, updates, resolved);
    }
  }

  /**
   * Validates configuration syntax and optional schema rules, returning a `ConfigValidationReport`.
   */
  public validate(
    filePath: string,
    content: string,
    schemaRules?: ConfigSchemaInput
  ): ConfigValidationReport {
    const format = this.detectFormat(filePath);
    const issues: ConfigValidationIssue[] = [];
    let parsedData: Record<string, unknown> = {};
    try {
      if (Buffer.byteLength(content, "utf8") > MAX_CONFIG_BYTES) throw new Error("Configuration byte limit exceeded");
      content = stripBom(content);
      const syntaxError = this.checkSyntax(content, format);
      if (syntaxError) throw new Error(syntaxError);
      parsedData = this.parse(content, format);
    } catch (err) {
      issues.push({
        key: "$syntax",
        value: null,
        severity: "Critical",
        message: err instanceof Error ? err.message : String(err),
      });
    }

    if (schemaRules && issues.length === 0) {
      const normalizedRules: ConfigSchemaRule[] = Array.isArray(schemaRules)
        ? schemaRules
        : Object.entries(schemaRules).map(([k, rule]) => ({
            ...rule,
            key: rule.key ?? k,
          }));

      for (const rule of normalizedRules) {
        const value = this.getValueByPath(parsedData, rule.key);
        const severity: DiagnosticSeverity = rule.severity ?? "High";

        if (value === undefined || value === null || value === "") {
          if (rule.required) {
            issues.push({
              key: rule.key,
              value,
              severity,
              message: rule.message ?? `Required configuration key "${rule.key}" is missing`,
              suggestedValue: rule.suggestedValue,
            });
          }
          continue;
        }

        if (rule.type) {
          const actualType = Array.isArray(value) ? "array" : typeof value;
          if (actualType !== rule.type) {
            issues.push({
              key: rule.key,
              value,
              severity,
              message:
                rule.message ??
                `Expected "${rule.key}" to be of type ${rule.type}, but got ${actualType}`,
              suggestedValue: rule.suggestedValue,
            });
            continue;
          }
        }

        if (typeof value === "number") {
          if (rule.min !== undefined && value < rule.min) {
            issues.push({
              key: rule.key,
              value,
              severity,
              message:
                rule.message ??
                `Value for "${rule.key}" (${value}) is below minimum allowed (${rule.min})`,
              suggestedValue: rule.suggestedValue ?? rule.min,
            });
          }
          if (rule.max !== undefined && value > rule.max) {
            issues.push({
              key: rule.key,
              value,
              severity,
              message:
                rule.message ??
                `Value for "${rule.key}" (${value}) exceeds maximum allowed (${rule.max})`,
              suggestedValue: rule.suggestedValue ?? rule.max,
            });
          }
        }

        if (rule.allowedValues && !rule.allowedValues.includes(value)) {
          issues.push({
            key: rule.key,
            value,
            severity,
            message:
              rule.message ??
              `Value for "${rule.key}" must be one of: ${rule.allowedValues.join(", ")}`,
            suggestedValue: rule.suggestedValue ?? rule.allowedValues[0],
          });
        }

        if (rule.pattern && typeof value === "string") {
          const regex = new RegExp(rule.pattern);
          if (!regex.test(value)) {
            issues.push({
              key: rule.key,
              value,
              severity,
              message:
                rule.message ??
                `Value for "${rule.key}" ("${value}") does not match pattern ${String(regex)}`,
              suggestedValue: rule.suggestedValue,
            });
          }
        }

        if (rule.validate) {
          const customError = rule.validate(value, parsedData);
          if (customError) {
            issues.push({
              key: rule.key,
              value,
              severity,
              message: customError,
              suggestedValue: rule.suggestedValue,
            });
          }
        }
      }
    }

    const hasBlockingIssues = issues.some(
      (i) => i.severity === "Critical" || i.severity === "High" || i.severity === "Medium"
    );

    return {
      filePath,
      format,
      valid: !hasBlockingIssues,
      parsedData,
      issues,
    };
  }

  // ==========================================================================
  // SHARED SCALAR & PATH HELPERS
  // ==========================================================================

  private coerceScalar(raw: string): unknown {
    const trimmed = raw.trim();
    if (trimmed === "") {
      return "";
    }
    if (trimmed === "true" || trimmed === "True" || trimmed === "TRUE") {
      return true;
    }
    if (trimmed === "false" || trimmed === "False" || trimmed === "FALSE") {
      return false;
    }
    if (trimmed === "null" || trimmed === "~") {
      return null;
    }

    if (
      (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
      (trimmed.startsWith("'") && trimmed.endsWith("'"))
    ) {
      return trimmed.slice(1, -1).replace(/\\"/g, '"').replace(/\\n/g, "\n");
    }

    if (/^-?(?:0|[1-9]\d*)(?:\.\d+)?$/.test(trimmed)) {
      const num = Number(trimmed);
      if (Number.isFinite(num) && (Number.isSafeInteger(num) || trimmed.includes("."))) {
        return num;
      }
    }

    return trimmed;
  }

  private getValueByPath(obj: Record<string, unknown>, keyPath: string): unknown {
    if (Object.hasOwn(obj, keyPath)) {
      return obj[keyPath];
    }
    const parts = keyPath.split(".");
    let cursor: unknown = obj;
    for (const part of parts) {
      if (cursor === null || cursor === undefined || typeof cursor !== "object") {
        return undefined;
      }
      if (Array.isArray(cursor)) {
        if (!ARRAY_INDEX.test(part) || Number(part) >= cursor.length) return undefined;
        cursor = cursor[Number(part)];
      } else {
        cursor = Object.hasOwn(cursor, part) ? (cursor as Record<string, unknown>)[part] : undefined;
      }
    }
    return cursor;
  }

  private setValueByPath(
    obj: Record<string, unknown>,
    keyPath: string,
    value: unknown
  ): void {
    assertSafeObject({ [keyPath]: value });
    const parts = keyPath.split(".");
    let cursor: Record<string, unknown> = obj;

    for (let i = 0; i < parts.length - 1; i++) {
      const part = parts[i];
      const nextPart = parts[i + 1];
      const nextIsIndex = ARRAY_INDEX.test(nextPart);

      if (!Object.hasOwn(cursor, part) || cursor[part] === null || typeof cursor[part] !== "object") {
        cursor[part] = nextIsIndex ? [] : {};
      }
      cursor = cursor[part] as Record<string, unknown>;
    }

    const lastPart = parts[parts.length - 1];
    cursor[lastPart] = value;
  }

  /**
   * The hand-written parsers assign by key, where `obj["__proto__"] = x` leaves no own key for a
   * later scan to find. Refuse unsafe names at the point of use instead of scanning the raw text,
   * which also rejected comments and values that merely mention these words.
   */
  private assertSafeKey(key: string): void {
    if (key.split(".").some((part) => UNSAFE_KEY_SEGMENTS.has(part))) {
      throw new Error("Unsafe configuration property name");
    }
  }

  private flattenUpdates(
    updates: Record<string, unknown>,
    prefix = ""
  ): Record<string, unknown> {
    const flat: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(updates)) {
      const fullKey = prefix ? `${prefix}.${k}` : k;
      if (
        v !== null &&
        typeof v === "object" &&
        !Array.isArray(v) &&
        Object.keys(v as Record<string, unknown>).length > 0
      ) {
        Object.assign(flat, this.flattenUpdates(v as Record<string, unknown>, fullKey));
      } else {
        flat[fullKey] = v;
      }
    }
    return flat;
  }

  private checkSyntax(content: string, format: ConfigFormat, expectedRoot?: string): string | null {
    if (format === "xml") {
      const trimmed = content.trim();
      if (!trimmed.startsWith("<") || !trimmed.endsWith(">")) {
        return "XML content must start with '<' and end with '>'";
      }
      const openTags: string[] = [];
      let foundRoot = false;
      let afterToken = 0;
      // One token per alternative: comment | CDATA | processing instruction | doctype |
      // tag with quote-aware attributes | a '<' that starts none of those.
      const tokenRegex =
        /<!--[\s\S]*?-->|<!\[CDATA\[[\s\S]*?\]\]>|<\?[\s\S]*?\?>|<![^>]*>|<(\/?)([A-Za-z_][A-Za-z0-9_.:-]*)((?:\s+[A-Za-z_][A-Za-z0-9_.:-]*\s*=\s*(?:"[^"]*"|'[^']*'))*)\s*(\/?)>|(<)/g;
      let match: RegExpExecArray | null;
      while ((match = tokenRegex.exec(trimmed)) !== null) {
        if (!openTags.length && trimmed.slice(afterToken, match.index).trim()) return "Unexpected text outside XML root";
        afterToken = tokenRegex.lastIndex;
        if (match[5] !== undefined) {
          return "Malformed XML markup: '<' does not start a well-formed tag, comment or declaration";
        }
        const tagName = match[2];
        if (tagName === undefined) {
          if (match[0].startsWith("<!--") && !match[0].endsWith("-->")) {
            return "Unclosed XML comment '<!--'";
          }
          if (match[0].startsWith("<![CDATA[") && !match[0].endsWith("]]>")) {
            return "Unclosed XML CDATA section";
          }
          continue;
        }
        if (match[1] === "/") {
          if (match[3] !== "" || match[4] === "/") {
            return `Malformed XML closing tag </${tagName}>`;
          }
          const expected = openTags.pop();
          if (expected !== tagName) {
            return `Mismatched XML closing tag </${tagName}> (expected </${expected ?? "none"}>)`;
          }
        } else {
          if (!openTags.length) {
            if (foundRoot) return "XML configuration contains multiple root elements";
            if (expectedRoot && expectedRoot !== tagName) return `Expected XML root <${expectedRoot}>`;
            foundRoot = true;
          }
          if (match[4] !== "/") openTags.push(tagName);
        }
      }
      if (!foundRoot) return "Missing XML root element";
      if (openTags.length > 0) {
        return `Unclosed XML tags: ${openTags.join(", ")}`;
      }
    }

    return null;
  }

  // ==========================================================================
  // 1. PROPERTIES (`server.properties`)
  // ==========================================================================

  private parseProperties(content: string): Record<string, unknown> {
    const result: Record<string, unknown> = {};
    const lines = content.split(/\r?\n/);

    for (const rawLine of lines) {
      const trimmed = rawLine.trim();
      if (!trimmed || trimmed.startsWith("#") || trimmed.startsWith("!")) {
        continue;
      }

      const sepIdx = rawLine.search(/[:=]/);

      if (sepIdx === -1) {
        continue;
      }

      const key = rawLine.slice(0, sepIdx).trim();
      const rawVal = rawLine.slice(sepIdx + 1).trim();
      this.assertSafeKey(key);
      result[key] = this.coerceScalar(rawVal);
    }

    return result;
  }

  private serializeProperties(data: Record<string, unknown>): string {
    const lines: string[] = [];
    for (const [k, v] of Object.entries(data)) {
      lines.push(`${k}=${v === null || v === undefined ? "" : String(v)}`);
    }
    return lines.join("\n") + "\n";
  }

  private patchProperties(
    content: string,
    updates: Record<string, unknown>,
    resolved: ResolvedUpdate[]
  ): string {
    const lineBreak = content.includes("\r\n") ? "\r\n" : "\n";
    const lines = content.split(/\r?\n/);
    const remainingKeys = new Set(Object.keys(updates));
    for (const [key, val] of Object.entries(updates)) {
      resolved.push({ path: [key], value: val === null || val === undefined ? "" : String(val) });
    }

    const updatedLines = lines.map((line) => {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#") || trimmed.startsWith("!")) {
        return line;
      }

      const sepIdx = line.search(/[:=]/);

      if (sepIdx === -1) {
        return line;
      }

      const key = line.slice(0, sepIdx).trim();
      if (Object.hasOwn(updates, key)) {
        remainingKeys.delete(key);
        const sep = line[sepIdx];
        const newVal = updates[key];
        return `${line.slice(0, sepIdx)}${sep}${newVal === null || newVal === undefined ? "" : String(newVal)}`;
      }
      return line;
    });

    for (const key of remainingKeys) {
      const val = updates[key];
      if (updatedLines.length > 0 && updatedLines[updatedLines.length - 1] === "") {
        updatedLines.splice(
          updatedLines.length - 1,
          0,
          `${key}=${val === null || val === undefined ? "" : String(val)}`
        );
      } else {
        updatedLines.push(`${key}=${val === null || val === undefined ? "" : String(val)}`);
      }
    }

    return updatedLines.join(lineBreak);
  }

  // ==========================================================================
  // 2. INI (`PalWorldSettings.ini`, `GameUserSettings.ini`, `servertest.ini`)
  // ==========================================================================

  private parseUnrealTuple(tuple: string): Record<string, unknown> {
    // Read exactly the same spans that the patcher would edit.
    const result: Record<string, unknown> = {};
    for (const { key, valueStart, valueEnd } of this.splitIniTuple(tuple)) {
      this.assertSafeKey(key);
      result[key] = this.coerceScalar(tuple.slice(valueStart, valueEnd));
    }
    return result;
  }

  /**
   * Locates the top-level members of an Unreal `(A=1,B="x,y",C=(D,E))` tuple so a value can be
   * replaced by offset. Ignore delimiters in strings and nested groups.
   */
  private splitIniTuple(tuple: string): IniTupleMember[] {
    const members: IniTupleMember[] = [];
    const end = tuple.length - 1;
    const addMember = (from: number, to: number): void => {
      const eqIdx = tuple.indexOf("=", from);
      if (eqIdx === -1 || eqIdx >= to) return;
      let valueStart = eqIdx + 1;
      let valueEnd = to;
      while (valueStart < valueEnd && /\s/.test(tuple[valueStart])) valueStart++;
      while (valueEnd > valueStart && /\s/.test(tuple[valueEnd - 1])) valueEnd--;
      members.push({ key: tuple.slice(from, eqIdx).trim(), valueStart, valueEnd });
    };

    let inQuotes = false;
    let parenDepth = 0;
    let start = 1;
    for (let i = 1; i < end; i++) {
      const ch = tuple[i];
      if (inQuotes && ch === "\\") {
        i++;
      } else if (ch === '"') {
        inQuotes = !inQuotes;
      } else if (!inQuotes) {
        if (ch === "(") parenDepth++;
        else if (ch === ")") {
          parenDepth--;
          if (parenDepth < 0) throw new Error("Unbalanced parentheses in INI tuple");
        } else if (ch === "," && parenDepth === 0) {
          addMember(start, i);
          start = i + 1;
        }
      }
    }
    if (inQuotes || parenDepth !== 0) throw new Error("Unclosed string or group in INI tuple");
    addMember(start, end);
    return members;
  }

  private parseIni(content: string): Record<string, unknown> {
    const result: Record<string, unknown> = {};
    const sections = new Set<string>();
    let currentSection: string | null = null;
    const lines = content.split(/\r?\n/);

    for (const rawLine of lines) {
      const trimmed = rawLine.trim();
      if (!trimmed || trimmed.startsWith(";") || trimmed.startsWith("#")) {
        continue;
      }

      if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
        currentSection = trimmed.slice(1, -1).trim();
        if (!currentSection) continue;
        this.assertSafeKey(currentSection);
        if (!sections.has(currentSection)) {
          if (Object.hasOwn(result, currentSection)) throw new Error("INI key conflicts with section name");
          sections.add(currentSection);
          result[currentSection] = {};
        }
        continue;
      }

      const eqIdx = rawLine.indexOf("=");
      if (eqIdx === -1) {
        continue;
      }

      const key = rawLine.slice(0, eqIdx).trim();
      if (!currentSection && sections.has(key)) throw new Error("INI key conflicts with section name");
      const rawVal = rawLine.slice(eqIdx + 1).trim();
      this.assertSafeKey(key);

      let parsedVal: unknown;
      if (rawVal.startsWith("(") && rawVal.endsWith(")") && rawVal.includes("=")) {
        parsedVal = this.parseUnrealTuple(rawVal);
      } else {
        parsedVal = this.coerceScalar(rawVal);
      }

      const targetScope = currentSection
        ? (result[currentSection] as Record<string, unknown>)
        : result;

      if (Object.hasOwn(targetScope, key)) {
        const existing = targetScope[key];
        if (Array.isArray(existing)) {
          existing.push(parsedVal);
        } else {
          targetScope[key] = [existing, parsedVal];
        }
      } else {
        targetScope[key] = parsedVal;
      }
    }

    return result;
  }

  private formatIniScalar(val: unknown, tuple = false): string {
    if (val === null || val === undefined) return "";
    if (typeof val === "object") throw new Error("Unsupported nested INI value");
    if (tuple && typeof val === "string") return `"${val}"`;
    if (tuple && typeof val === "boolean") return val ? "True" : "False";
    return String(val);
  }

  private serializeIni(data: Record<string, unknown>): string {
    const lines: string[] = [];
    const sections: Array<[string, Record<string, unknown>]> = [];

    for (const [k, v] of Object.entries(data)) {
      if (Array.isArray(v)) {
        for (const item of v) {
          lines.push(`${k}=${this.formatIniScalar(item)}`);
        }
      } else if (v !== null && typeof v === "object") {
        sections.push([k, v as Record<string, unknown>]);
      } else {
        lines.push(`${k}=${this.formatIniScalar(v)}`);
      }
    }

    for (const [secName, secObj] of sections) {
      if (lines.length > 0) {
        lines.push("");
      }
      lines.push(`[${secName}]`);
      for (const [k, v] of Object.entries(secObj)) {
        if (Array.isArray(v)) {
          for (const item of v) {
            lines.push(`${k}=${this.formatIniScalar(item)}`);
          }
        } else if (v !== null && typeof v === "object") {
          const tupleEntries = Object.entries(v as Record<string, unknown>).map(
            ([tk, tv]) => `${tk}=${this.formatIniScalar(tv, true)}`
          );
          lines.push(`${k}=(${tupleEntries.join(",")})`);
        } else {
          lines.push(`${k}=${this.formatIniScalar(v)}`);
        }
      }
    }

    return lines.join("\n") + "\n";
  }

  private patchIni(
    content: string,
    updates: Record<string, unknown>,
    resolved: ResolvedUpdate[]
  ): string {
    const lineBreak = content.includes("\r\n") ? "\r\n" : "\n";
    const lines = content.split(/\r?\n/);

    // Normalize updates into (section | null, key, value) operations
    interface IniPatchOp {
      section: string | null;
      key: string;
      value: unknown;
    }

    const ops: IniPatchOp[] = [];
    for (const [rawKey, rawVal] of Object.entries(updates)) {
      if (
        rawVal !== null &&
        typeof rawVal === "object" &&
        !Array.isArray(rawVal)
      ) {
        for (const [subKey, subVal] of Object.entries(rawVal as Record<string, unknown>)) {
          ops.push({ section: rawKey, key: subKey, value: subVal });
        }
      } else if (rawKey.includes(".") && !rawKey.startsWith("[")) {
        const dotIdx = rawKey.lastIndexOf(".");
        const sec = rawKey.slice(0, dotIdx);
        const key = rawKey.slice(dotIdx + 1);
        ops.push({ section: sec, key, value: rawVal });
      } else {
        ops.push({ section: null, key: rawKey, value: rawVal });
      }
    }

    const label = (op: IniPatchOp): string =>
      op.section === null ? op.key : `${op.section}.${op.key}`;
    const scalarText = (value: unknown, op: IniPatchOp): string => {
      if (value !== null && typeof value === "object") {
        throw new Error(
          `Unsupported ini value for "${label(op)}": objects cannot be written; address a tuple member as "TupleKey.Member"`
        );
      }
      return value === null || value === undefined ? "" : String(value);
    };
    const valueTexts = (op: IniPatchOp): string[] =>
      (Array.isArray(op.value) ? op.value : [op.value]).map((item) => scalarText(item, op));

    // Index the file first, so every update resolves to exactly one target before any line changes.
    interface IniLine {
      section: string | null;
      key: string;
      eqIdx: number;
      isTuple: boolean;
      members: IniTupleMember[];
      tupleStart: number;
    }

    const model: Array<IniLine | undefined> = new Array(lines.length);
    const sectionTail = new Map<string, number>(); // last key (or header) line of a section's first block
    const finishedSections = new Set<string>();
    let currentSection: string | null = null;
    let hasSections = false;
    let rootTail = -1;
    let lastNonBlank = -1;

    for (let index = 0; index < lines.length; index++) {
      const line = lines[index];
      const trimmed = line.trim();
      if (trimmed) lastNonBlank = index;
      if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
        if (currentSection !== null) finishedSections.add(currentSection);
        const name = trimmed.slice(1, -1).trim();
        currentSection = name === "" ? null : name;
        hasSections = true;
        if (currentSection !== null && !finishedSections.has(currentSection)) {
          sectionTail.set(currentSection, index);
        }
        continue;
      }
      if (!trimmed || trimmed.startsWith(";") || trimmed.startsWith("#")) continue;
      const eqIdx = line.indexOf("=");
      if (eqIdx === -1) continue;

      if (currentSection === null) rootTail = index;
      else if (!finishedSections.has(currentSection)) sectionTail.set(currentSection, index);

      const rawVal = line.slice(eqIdx + 1);
      const lineVal = rawVal.trim();
      // Unreal tuple line like OptionSettings=(...)
      const isTuple = lineVal.startsWith("(") && lineVal.endsWith(")") && lineVal.includes("=");
      model[index] = {
        section: currentSection,
        key: line.slice(0, eqIdx).trim(),
        eqIdx,
        isTuple,
        members: isTuple ? this.splitIniTuple(lineVal) : [],
        tupleStart: eqIdx + 1 + (rawVal.length - rawVal.trimStart().length),
      };
    }

    const plainLines = (section: string | null, key: string): number[] => {
      const hits: number[] = [];
      model.forEach((entry, index) => {
        if (entry && !entry.isTuple && entry.section === section && entry.key === key) hits.push(index);
      });
      return hits;
    };
    const memberHits = (key: string, accept: (entry: IniLine) => boolean): Array<[number, number]> => {
      const hits: Array<[number, number]> = [];
      model.forEach((entry, index) => {
        if (!entry || !entry.isTuple || !accept(entry)) return;
        entry.members.forEach((member, memberIdx) => {
          if (member.key === key) hits.push([index, memberIdx]);
        });
      });
      return hits;
    };
    const namesTuple = (entry: IniLine, name: string): boolean =>
      entry.key === name || (entry.section !== null && `${entry.section}.${entry.key}` === name);
    const describeMember = ([lineIdx, memberIdx]: [number, number]): string => {
      const entry = model[lineIdx] as IniLine;
      const where = entry.section === null ? "" : ` in [${entry.section}]`;
      return `${entry.key}.${entry.members[memberIdx].key}${where}`;
    };

    const replacements = new Map<number, string[]>();
    const insertions = new Map<number, string[]>(); // lines to add after an index (-1 = top of file)
    const memberEdits = new Map<number, Map<number, string>>();
    const newSections = new Map<string, string[]>();

    const writePlain = (op: IniPatchOp, section: string | null, hits: number[]): void => {
      const first = lines[hits[0]];
      const eqIdx = (model[hits[0]] as IniLine).eqIdx;
      const prefix = first.slice(0, eqIdx + 1) + (/^[ \t]*/.exec(first.slice(eqIdx + 1)) as RegExpExecArray)[0];
      const texts = valueTexts(op);
      // Duplicate keys form one list: the first line carries the new value(s), the rest are dropped.
      replacements.set(hits[0], texts.map((text) => `${prefix}${text}`));
      for (const extra of hits.slice(1)) replacements.set(extra, []);
      resolved.push({
        path: section === null ? [op.key] : [section, op.key],
        value: Array.isArray(op.value) ? texts : texts[0],
      });
    };

    const writeMember = (op: IniPatchOp, lineIdx: number, memberIdx: number): void => {
      const entry = model[lineIdx] as IniLine;
      const member = entry.members[memberIdx];
      const oldValue = lines[lineIdx].slice(entry.tupleStart).slice(member.valueStart, member.valueEnd);
      if (Array.isArray(op.value) || oldValue.startsWith("(")) {
        throw new Error(
          `Unsupported ini patch for "${label(op)}": nested tuple and list values cannot be patched`
        );
      }
      const text = scalarText(op.value, op);
      const wasQuoted = oldValue.length >= 2 && oldValue.startsWith('"') && oldValue.endsWith('"');
      const formatted = wasQuoted
        ? `"${text}"`
        : typeof op.value === "boolean"
        ? op.value
          ? "True"
          : "False"
        : text;
      const edits = memberEdits.get(lineIdx) ?? new Map<number, string>();
      edits.set(memberIdx, formatted);
      memberEdits.set(lineIdx, edits);
      resolved.push({
        path: [...(entry.section === null ? [] : [entry.section]), entry.key, op.key],
        value: text,
      });
    };

    const appendKey = (op: IniPatchOp, section: string | null, after: number): void => {
      const texts = valueTexts(op);
      insertions.set(after, [...(insertions.get(after) ?? []), ...texts.map((text) => `${op.key}=${text}`)]);
      resolved.push({
        path: section === null ? [op.key] : [section, op.key],
        value: Array.isArray(op.value) ? texts : texts[0],
      });
    };

    // Unreal applies +, -, ! and . directives in order. Replacing an explicit
    // additive list is safe only when it is the sole operation for this key.
    const additiveKeys = new Set(ops.filter(op => op.key.startsWith("+")).map(op => op.key));
    for (const entry of model) if (entry?.key.startsWith("+")) additiveKeys.add(entry.key);
    for (const op of ops) {
      const additive = op.key.startsWith("+");
      const base = additive ? op.key.slice(1) : op.key;
      if (additiveKeys.has("+" + base)) {
        const inScope = (entry: { section: string | null }) => op.section === null || entry.section === op.section;
        const mixed = new Set([base, "-" + base, "!" + base, "." + base]);
        if (additive && (ops.some(other => inScope(other) && mixed.has(other.key)) ||
            model.some(entry => entry && inScope(entry) && (mixed.has(entry.key) || (entry.key === op.key && entry.isTuple))))) {
          throw new Error("Unsupported ini patch for mixed array operations or tuple arrays");
        }
        if (!additive && model.some(entry => entry && inScope(entry) && entry.key === "+" + base) &&
            !model.some(entry => entry && inScope(entry) && entry.key === base)) {
          throw new Error("Ambiguous ini array key. Use the explicit +Key spelling to replace an additive list");
        }
      }
      if (op.section !== null) {
        // Explicit section: an exact key in that section, else one member of a tuple it names.
        const section = op.section;
        const plain = plainLines(section, op.key);
        if (plain.length > 0) {
          writePlain(op, section, plain);
          continue;
        }
        const members = memberHits(op.key, (entry) => entry.section === section || namesTuple(entry, section));
        if (members.length > 1) {
          throw new Error(
            `Ambiguous ini key "${label(op)}": it matches ${members.map(describeMember).join(", ")}`
          );
        }
        if (members.length === 1) {
          writeMember(op, members[0][0], members[0][1]);
          continue;
        }
        const tail = sectionTail.get(section);
        if (tail !== undefined) {
          appendKey(op, section, tail);
          continue;
        }
        if (model.some((entry) => entry !== undefined && entry.isTuple && namesTuple(entry, section))) {
          throw new Error(`Unsupported ini patch: tuple "${section}" has no member "${op.key}"`);
        }
        const texts = valueTexts(op);
        newSections.set(section, [...(newSections.get(section) ?? []), ...texts.map((text) => `${op.key}=${text}`)]);
        resolved.push({ path: [section, op.key], value: Array.isArray(op.value) ? texts : texts[0] });
        continue;
      }

      // Unqualified key: a root-scope line wins; otherwise it must name exactly one place.
      const rootPlain = plainLines(null, op.key);
      if (rootPlain.length > 0) {
        writePlain(op, null, rootPlain);
        continue;
      }
      const sections: string[] = [];
      model.forEach((entry) => {
        if (entry && !entry.isTuple && entry.section !== null && entry.key === op.key && !sections.includes(entry.section)) {
          sections.push(entry.section);
        }
      });
      const members = memberHits(op.key, () => true);
      if (sections.length + members.length > 1) {
        const candidates = [
          ...sections.map((section) => `[${section}] ${op.key}`),
          ...members.map(describeMember),
        ];
        throw new Error(
          `Ambiguous ini key "${op.key}": it matches ${candidates.join(", ")}; qualify it as "Section.${op.key}"`
        );
      }
      if (sections.length === 1) {
        writePlain(op, sections[0], plainLines(sections[0], op.key));
        continue;
      }
      if (members.length === 1) {
        writeMember(op, members[0][0], members[0][1]);
        continue;
      }
      if (hasSections) {
        throw new Error(
          `Unsupported ini patch: key "${op.key}" was not found; qualify it as "Section.${op.key}" to add it`
        );
      }
      appendKey(op, null, rootTail !== -1 ? rootTail : lastNonBlank);
    }

    const outLines: string[] = [...(insertions.get(-1) ?? [])];
    lines.forEach((line, index) => {
      const replacement = replacements.get(index);
      const edits = memberEdits.get(index);
      if (replacement) {
        outLines.push(...replacement);
      } else if (edits) {
        const entry = model[index] as IniLine;
        let tuple = line.slice(entry.tupleStart);
        // Right to left, so the offsets of earlier members stay valid.
        for (const [memberIdx, formatted] of [...edits.entries()].sort((a, b) => b[0] - a[0])) {
          const member = entry.members[memberIdx];
          tuple = tuple.slice(0, member.valueStart) + formatted + tuple.slice(member.valueEnd);
        }
        outLines.push(line.slice(0, entry.tupleStart) + tuple);
      } else {
        outLines.push(line);
      }
      outLines.push(...(insertions.get(index) ?? []));
    });

    if (newSections.size > 0) {
      // Before any trailing blank lines, so the file keeps its final newline.
      let at = outLines.length;
      while (at > 0 && outLines[at - 1].trim() === "") at--;
      const block: string[] = [];
      for (const [sec, secLines] of newSections.entries()) {
        if (at > 0 || block.length > 0) block.push("");
        block.push(`[${sec}]`, ...secLines);
      }
      outLines.splice(at, 0, ...block);
    }

    return outLines.join(lineBreak);
  }

  // ==========================================================================
  // 3. TOML (`mods.toml`, `neoforge.mods.toml`, `config.toml`)
  // ==========================================================================

  /** Index complete, single-line statements. Inside a multi-line value a
   * bracketed line is data, even if it looks exactly like a table header. */
  private tomlStatements(lines: string[]): Array<{ text: string; separator: number } | undefined> {
    let quote = "";
    let depth = 0;
    return lines.map(line => {
      const continuation = quote !== "" || depth !== 0;
      let end = line.length;
      let separator = -1;
      for (let i = 0; i < line.length; i++) {
        const ch = line[i];
        if (quote) {
          if (quote[0] === '"' && ch === "\\") { i++; continue; }
          if (line.startsWith(quote, i)) {
            i += quote.length - 1;
            quote = "";
          }
        } else if (ch === "#") { end = i; break; }
        else if (ch === "'" || ch === '"') {
          quote = line.startsWith(ch.repeat(3), i) ? ch.repeat(3) : ch;
          i += quote.length - 1;
        } else if (ch === "=" && separator === -1) separator = i;
        else if (ch === "[" || ch === "{") depth++;
        else if (ch === "]" || ch === "}") depth--;
      }
      return continuation || quote || depth ? undefined : { text: line.slice(0, end), separator };
    });
  }
  private parseToml(content: string): Record<string, unknown> {
    const parsed = TOML.parse(content);
    assertSafeObject(parsed);
    return parsed;
  }

  private formatTomlValue(val: unknown): string {
    if (typeof val === "string") {
      return JSON.stringify(val);
    }
    if (typeof val === "number" || typeof val === "boolean") {
      return String(val);
    }
    if (val !== null && typeof val === "object") {
      return TOML.stringify.value(val as Parameters<typeof TOML.stringify.value>[0]);
    }
    throw new Error("Unsupported TOML setting value");
  }

  private patchToml(content: string, updates: Record<string, unknown>): string {
    const lineBreak = content.includes("\r\n") ? "\r\n" : "\n";
    const lines = content.split(/\r?\n/);
    const flat = this.flattenUpdates(updates);
    const appliedKeys = new Set<string>();

    let currentSection = "";
    const arrayTableCounters = new Map<string, number>();
    const statements = this.tomlStatements(lines);
    const sections = new Map<string, { start: number; end: number }>();
    let span = { start: 0, end: lines.length };
    sections.set("", span);

    const outLines = lines.map((line, index) => {
      const statement = statements[index];
      if (!statement) return line;
      const cleaned = statement.text.trim();
      if (!cleaned) return line;

      // The complete input is already parsed. Any remaining non-assignment
      // statement is a table heading, even with '=' inside a quoted name.
      if (statement.separator === -1) {
        const array = cleaned.startsWith("[[");
        const name = cleaned.slice(array ? 2 : 1, array ? -2 : -1).trim()
          .split(".").map(part => part.trim().replace(/^["']|["']$/g, "")).join(".");
        if (array) {
          const idx = arrayTableCounters.get(name) ?? 0;
          arrayTableCounters.set(name, idx + 1);
          currentSection = `${name}.${idx}`;
        } else currentSection = name;
        span.end = index;
        span = { start: index + 1, end: lines.length };
        sections.set(currentSection, span);
        return line;
      }
      const key = line.slice(0, statement.separator).trim().replace(/^["']|["']$/g, "");
      const qualifiedKey = currentSection ? `${currentSection}.${key}` : key;
      // A bare key addresses the root table only. Repeated tables require an index.
      if (Object.hasOwn(flat, qualifiedKey)) {
        appliedKeys.add(qualifiedKey);
        const prefix = line.slice(0, statement.separator + 1);
        const comment = line.slice(statement.text.length);
        return `${prefix} ${this.formatTomlValue(flat[qualifiedKey])}${comment ? " " + comment : ""}`;
      }
      return line;
    });

    // Append any remaining unapplied keys
    const remainingBySection = new Map<string, Array<[string, unknown]>>();
    for (const [k, v] of Object.entries(flat)) {
      if (appliedKeys.has(k)) continue;
      const dotIdx = k.lastIndexOf(".");
      const sec = dotIdx !== -1 ? k.slice(0, dotIdx) : "";
      const leafKey = dotIdx !== -1 ? k.slice(dotIdx + 1) : k;
      const list = remainingBySection.get(sec) ?? [];
      list.push([leafKey, v]);
      remainingBySection.set(sec, list);
    }

    // Collect insertions against original line numbers, then emit in one pass.
    // Reopening a table at EOF is invalid TOML, even for an empty table.
    const insertions = new Map<number, string[]>();
    const appended: string[] = [];
    for (const [sec, entries] of remainingBySection) {
      const added = entries.map(([k, v]) => k + " = " + this.formatTomlValue(v));
      const section = sections.get(sec);
      if (!section) {
        if (arrayTableCounters.has(sec)) throw new Error("Ambiguous TOML array table. Specify the row index");
        if (appended.length) appended.push("");
        appended.push("[" + sec + "]", ...added);
        continue;
      }
      let at = section.end;
      while (at > section.start && (section.end === lines.length ? !lines[at - 1].trim() : statements[at - 1]?.text.trim() === "")) at--;
      if (!sec && at === 0 && section.end !== lines.length) {
        // Leave comments immediately above the first header attached to it.
        at = section.end;
        while (at > 0 && lines[at - 1].trim() !== "") at--;
        added.push("");
      }
      insertions.set(at, added);
    }

    const result: string[] = [];
    for (let index = 0; index <= outLines.length; index++) {
      const extra = insertions.get(index);
      if (extra) result.push(...extra);
      if (index < outLines.length) result.push(outLines[index]);
    }
    if (appended.length) {
      let at = result.length;
      while (at > 0 && result[at - 1].trim() === "") at--;
      result.splice(at, 0, ...(at ? [""] : []), ...appended);
    }
    return result.join(lineBreak);
  }

  // ==========================================================================
  // 4. YAML (`paper-global.yml`, `spigot.yml`, `config.yml`)
  // ==========================================================================

  private yamlDocument(content: string) {
    const document = parseDocument(content, { strict: true, uniqueKeys: true, version: "1.2" });
    if (document.errors.length || document.warnings.length) throw new Error(`Invalid or unsupported YAML: ${[...document.errors, ...document.warnings].map(error => error.message).join("; ")}`);
    const parsed = document.toJS({ maxAliasCount: 100 });
    if (parsed !== null && (typeof parsed !== "object" || Array.isArray(parsed))) throw new Error("YAML configuration root must be a mapping");
    assertSafeObject(parsed);
    return document;
  }

  private parseYaml(content: string): Record<string, unknown> {
    return this.yamlDocument(content).toJS({ maxAliasCount: 100 }) ?? {};
  }

  private patchYaml(content: string, updates: Record<string, unknown>): string {
    const document = this.yamlDocument(content);
    const entries = Object.entries(this.flattenUpdates(updates));
    const edits: Array<{ start: number; end: number; text: string }> = [];

    // Replace only the scalar token when possible. The YAML document's emitter
    // would otherwise re-indent or wrap unrelated settings and comments.
    for (const [key, value] of entries) {
      const node = document.getIn(key.split("."), true);
      if (!isScalar(node) || !node.range || node.range[0] === node.range[1] ||
          node.type === "BLOCK_LITERAL" || node.type === "BLOCK_FOLDED" ||
          (value !== null && !["string", "number", "boolean"].includes(typeof value))) break;

      const [start, end] = node.range;
      let text = JSON.stringify(value);
      if (typeof value === "string" && !/[\x00-\x1f\x7f]/.test(value)) {
        if (node.type === "QUOTE_SINGLE") text = "'" + value.replace(/'/g, "''") + "'";
        else if (node.type !== "QUOTE_DOUBLE" && /^[\w./-]+$/.test(value)) {
          text = stringifyYaml(value, { lineWidth: 0 }).trimEnd();
        }
      }
      edits.push({ start, end, text });
    }
    if (edits.length === entries.length) {
      const pieces: string[] = [];
      let cursor = 0;
      for (const { start, end, text } of edits.sort((a, b) => a.start - b.start)) {
        if (start < cursor) throw new Error(SEMANTIC_VERIFICATION_ERROR);
        pieces.push(content.slice(cursor, start), text);
        cursor = end;
      }
      pieces.push(content.slice(cursor));
      return pieces.join("");
    }

    // Structural changes need the document model to preserve YAML semantics.
    for (const [key, value] of entries) document.setIn(key.split("."), value);
    const indent = content.match(/^ +(?=\S)/m)?.[0].length;
    let output = document.toString({ lineWidth: 0, ...(indent && indent <= 8 ? { indent } : {}) });
    if (content && !content.endsWith("\n")) output = output.replace(/\n$/, "");
    return content.includes("\r\n") ? output.replace(/\n/g, "\r\n") : output;
  }

  // ==========================================================================
  // 5. JSON (`enshrouded_server.json`, `mod-list.json`)
  // ==========================================================================

  private parseJson(content: string): Record<string, unknown> {
    const errors: jsonc.ParseError[] = [];
    const tree = jsonc.parseTree(content, errors, { allowTrailingComma: true, disallowComments: false });
    if (errors.length || !tree) throw new Error(`Invalid JSON syntax: ${errors.map(error => jsonc.printParseErrorCode(error.error)).join(", ")}`);
    const inspect = (node: jsonc.Node, depth: number): void => {
      if (depth > 128) throw new Error("JSON nesting limit exceeded");
      const children = node.children ?? [];
      if (node.type === "object") {
        const keys = new Set<string>();
        for (const property of children) {
          const key = property.children?.[0].value as string;
          if (keys.has(key)) throw new Error(`Duplicate JSON key: ${key}`);
          keys.add(key);
        }
      }
      for (const child of children) inspect(child, depth + 1);
    };
    inspect(tree, 0);
    if (tree.type !== "object") throw new Error("JSON configuration root must be an object");
    const parsed = jsonc.getNodeValue(tree) as Record<string, unknown>;
    assertSafeObject(parsed);
    return parsed;
  }

  private patchJson(content: string, updates: Record<string, unknown>): string {
    let result = content;
    for (const [key, value] of Object.entries(this.flattenUpdates(updates))) {
      let cursor: unknown = this.parseJson(result);
      const parts = key.split(".").map(part => {
        // Match setValueByPath when creating arrays under missing keys.
        const segment = (Array.isArray(cursor) || cursor === undefined) && ARRAY_INDEX.test(part) ? Number(part) : part;
        cursor = cursor && typeof cursor === "object" ? (cursor as Record<string, unknown>)[part] : undefined;
        return segment;
      });
      result = jsonc.applyEdits(result, jsonc.modify(result, parts, value, { formattingOptions: { insertSpaces: true, tabSize: 2, eol: content.includes("\r\n") ? "\r\n" : "\n" } }));
    }
    return result;
  }

  // ==========================================================================
  // 6. XML (`serverconfig.xml` for 7 Days to Die / Space Engineers)
  // ==========================================================================

  /** Inspect settings without losing diagnostics for readable properties in an incomplete document. */
  public inspectXmlSettings(content: string, expectedRoot?: string) {
    if (Buffer.byteLength(content, "utf8") > MAX_CONFIG_BYTES) {
      return { error: "Configuration byte limit exceeded", properties: [] };
    }
    const error = this.checkSyntax(content, "xml", expectedRoot);
    const properties = this.findXmlProperties(content, this.maskXmlComments(content), true).map(tag => ({
      name: tag.name.trim(),
      value: tag.value && this.decodeXmlEntities(content.slice(tag.value.start, tag.value.end)),
    }));
    return { error, properties };
  }

  /** Preserve offsets while hiding comments, CDATA and processing instructions. */
  private maskXmlComments(content: string): string {
    return content.replace(/<!--[\s\S]*?-->|<!\[CDATA\[[\s\S]*?\]\]>|<\?[\s\S]*?\?>/g,
      token => token.replace(/[^\r\n]/g, " "));
  }

  private decodeXmlEntities(text: string): string {
    const named: Record<string, string> = { lt: "<", gt: ">", amp: "&", quot: '"', apos: "'" };
    return text.replace(
      /&(?:(lt|gt|amp|quot|apos)|#(\d{1,7})|#[xX]([0-9a-fA-F]{1,6}));/g,
      (whole: string, name: string | undefined, dec: string | undefined, hex: string | undefined) => {
        if (name !== undefined) return named[name];
        const code = dec !== undefined ? Number(dec) : parseInt(hex as string, 16);
        const valid = code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff);
        return valid ? String.fromCodePoint(code) : whole;
      }
    );
  }

  /** Escapes text for element content, or for an attribute delimited by `quote`. */
  private escapeXml(text: string, quote?: '"' | "'"): string {
    const escaped = text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
    if (quote === undefined) return escaped;
    return escaped
      .replace(quote === '"' ? /"/g : /'/g, quote === '"' ? "&quot;" : "&apos;")
      .replace(/[\t\n\r]/g, (ch) => `&#${ch.charCodeAt(0)};`);
  }

  private xmlScalarText(key: string, val: unknown): string {
    if (val !== null && typeof val === "object") {
      throw new Error(`Unsupported xml value for "${key}": objects and arrays cannot be written`);
    }
    const text = val === null || val === undefined ? "" : String(val);
    if (/[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(text)) {
      throw new Error(`Unsafe or unsupported xml value for "${key}": control characters cannot be written`);
    }
    return text;
  }

  /**
   * Finds live `<property name=".." value=".."/>` tags with attributes in any order and either
   * quote style. `masked` locates the tags; offsets and names refer to the unmasked `content`.
   */
  private findXmlProperties(content: string, masked: string, includeIncomplete = false): XmlPropertyTag[] {
    const found: XmlPropertyTag[] = [];
    const tagRegex =
      /<property\b((?:\s+[A-Za-z_][A-Za-z0-9_.:-]*\s*=\s*(?:"[^"]*"|'[^']*'))*)\s*\/?>/gi;
    let tag: RegExpExecArray | null;
    while ((tag = tagRegex.exec(masked)) !== null) {
      const attrsStart = tag.index + "<property".length;
      const attrRegex = /([A-Za-z_][A-Za-z0-9_.:-]*)\s*=\s*("[^"]*"|'[^']*')/g;
      let name: string | undefined;
      let nameEnd = -1;
      let value: XmlPropertyTag["value"];
      let attr: RegExpExecArray | null;
      while ((attr = attrRegex.exec(tag[1])) !== null) {
        const end = attrsStart + attr.index + attr[0].length - 1; // the closing quote
        const start = end - (attr[2].length - 2);
        const attrName = attr[1].toLowerCase();
        if (attrName === "name" && name === undefined) {
          name = this.decodeXmlEntities(content.slice(start, end));
          nameEnd = end + 1;
        } else if (attrName === "value" && value === undefined) {
          value = { start, end, quote: attr[2][0] as '"' | "'" };
        }
      }
      if (name || includeIncomplete) {
        found.push({ name: name ?? "", nameEnd, value });
      }
    }
    return found;
  }

  private parseXml(content: string): Record<string, unknown> {
    const result: Record<string, unknown> = {};
    // Comments are not configuration: a commented-out element must not be reported as live.
    const live = this.maskXmlComments(content);

    // 1. 7 Days to Die style: <property name="Key" value="Val" /> (attributes in either order)
    for (const prop of this.findXmlProperties(content, live)) {
      if (prop.value === undefined) continue;
      this.assertSafeKey(prop.name);
      result[prop.name] = this.coerceScalar(
        this.decodeXmlEntities(content.slice(prop.value.start, prop.value.end))
      );
    }

    // 2. Space Engineers / standard XML leaf element style: <TagName>ScalarValue</TagName>
    const elemRegex = /<([A-Za-z_][A-Za-z0-9_.:-]*)>([^<>]+)<\/\1>/g;
    let match: RegExpExecArray | null;
    while ((match = elemRegex.exec(live)) !== null) {
      const tagName = match[1];
      const textVal = this.decodeXmlEntities(match[2]).trim();
      if (!Object.hasOwn(result, tagName)) {
        this.assertSafeKey(tagName);
        result[tagName] = this.coerceScalar(textVal);
      }
    }

    return result;
  }

  private serializeXml(data: Record<string, unknown>): string {
    const lines: string[] = ['<?xml version="1.0"?>', "<ServerSettings>"];
    for (const [k, v] of Object.entries(data)) {
      lines.push(
        `  <property name="${this.escapeXml(k, '"')}" value="${this.escapeXml(this.xmlScalarText(k, v), '"')}"/>`
      );
    }
    lines.push("</ServerSettings>");
    return lines.join("\n") + "\n";
  }

  private patchXml(
    content: string,
    updates: Record<string, unknown>,
    resolved: ResolvedUpdate[]
  ): string {
    let updated = content;
    const usesPropertyTags =
      this.findXmlProperties(content, this.maskXmlComments(content)).length > 0;

    for (const [key, val] of Object.entries(updates)) {
      if (!XML_NAME.test(key)) {
        throw new Error(`Unsafe or unsupported xml key "${key}"`);
      }
      const strVal = this.xmlScalarText(key, val);
      resolved.push({ path: [key], value: strVal });

      // Locate targets in the comment-masked text, then splice the unmasked text by offset: no
      // regex replacement string is involved, so `$` in a value is written literally.
      const masked = this.maskXmlComments(updated);
      const properties = this.findXmlProperties(updated, masked);
      const exact = properties.filter((prop) => prop.name === key);
      if (exact.length > 0) {
        // Right to left, so the offsets of earlier tags stay valid.
        for (const prop of exact.reverse()) {
          updated = prop.value
            ? updated.slice(0, prop.value.start) +
              this.escapeXml(strVal, prop.value.quote) +
              updated.slice(prop.value.end)
            : `${updated.slice(0, prop.nameEnd)} value="${this.escapeXml(strVal, '"')}"${updated.slice(prop.nameEnd)}`;
        }
        continue;
      }

      const escapedKey = key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const elemSource = `<(${escapedKey})(?:>[^<>]*<\\/${escapedKey}>|\\s*\\/>)`;
      const elem = new RegExp(elemSource).exec(masked);
      if (elem) {
        updated =
          updated.slice(0, elem.index) +
          `<${key}>${this.escapeXml(strVal)}</${key}>` +
          updated.slice(elem.index + elem[0].length);
        continue;
      }

      // XML names are case-sensitive. Adding "serverport" beside "ServerPort" is almost never what
      // was meant, and editing the other spelling would change a key that was not requested.
      const lowerKey = key.toLowerCase();
      const nearProperty = properties.find((prop) => prop.name.toLowerCase() === lowerKey);
      const nearElement = new RegExp(elemSource, "i").exec(masked);
      if (nearProperty || nearElement) {
        const existing = nearProperty ? nearProperty.name : (nearElement as RegExpExecArray)[1];
        throw new Error(
          `Unsupported xml patch: "${key}" differs only by letter case from existing "${existing}"`
        );
      }

      // Insert before the closing root tag
      const closeStart = masked.trimEnd().lastIndexOf("</");
      if (
        closeStart === -1 ||
        !/^<\/[A-Za-z_][A-Za-z0-9_.:-]*\s*>$/.test(masked.trimEnd().slice(closeStart))
      ) {
        throw new Error("Unsupported xml patch: no closing root element to insert a new key before");
      }
      const newTag = usesPropertyTags
        ? `  <property name="${this.escapeXml(key, '"')}" value="${this.escapeXml(strVal, '"')}"/>`
        : `  <${key}>${this.escapeXml(strVal)}</${key}>`;
      const lineBreak = content.includes("\r\n") ? "\r\n" : "\n";
      let at = closeStart;
      while (at > 0 && (updated[at - 1] === " " || updated[at - 1] === "\t")) at--;
      if (at > 0 && updated[at - 1] === "\n") {
        // The closing tag has its own line: add the new line above it.
        at--;
        if (at > 0 && updated[at - 1] === "\r") at--;
        updated = updated.slice(0, at) + lineBreak + newTag + updated.slice(at);
      } else {
        updated =
          updated.slice(0, closeStart) + lineBreak + newTag + lineBreak + updated.slice(closeStart);
      }
    }

    return updated;
  }

  // ==========================================================================
  // 7. LUA (Project Zomboid `SandboxVars.lua`)
  // ==========================================================================

  /**
   * Scan comments and quoted values once with Lua's matching long delimiters.
   * Preserve character offsets for edits. Convert long strings to quoted text
   * for the value parser so commas, braces and comments inside them stay data.
   */
  private luaCode(content: string, editing = false): string {
    const longOpen = /\[(=*)\[/y;
    const pieces: string[] = [];
    let depth = 0;
    let start = 0;
    for (let i = 0; i < content.length; i++) {
      const ch = content[i];
      if (ch === '"' || ch === "'") {
        for (i++; i < content.length && content[i] !== ch && content[i] !== "\n"; i++) {
          if (content[i] === "\\") i++;
        }
        if (content[i] !== ch) throw new Error("Unclosed quoted string in Lua configuration");
        continue;
      }
      const comment = ch === "-" && content[i + 1] === "-";
      if (comment || ch === "[") {
        longOpen.lastIndex = comment ? i + 2 : i;
        const open = longOpen.exec(content);
        if (!open && !comment) continue;
        let end: number;
        if (open) {
          end = content.indexOf("]" + open[1] + "]", longOpen.lastIndex);
          if (end < 0) throw new Error("Unclosed long string or comment in Lua configuration");
          end += open[0].length;
        } else {
          const newline = content.indexOf("\n", i);
          end = newline < 0 ? content.length : newline;
        }
        pieces.push(content.slice(start, i));
        const token = content.slice(i, end);
        if (comment) pieces.push(token.replace(/[^\r\n]/g, " "));
        else if (editing) {
          // A multi-line literal cannot be replaced by a single-line edit.
          pieces.push(token.replace(/[^\r\n]/g, token.includes("\n") ? "\0" : "x"));
        } else {
          pieces.push(JSON.stringify(content.slice(longOpen.lastIndex, end - open![0].length).replace(/^\r?\n/, "")));
        }
        start = end;
        i = end - 1;
      } else if (ch === "{") {
        depth++;
      } else if (ch === "}" && --depth < 0) {
        throw new Error("Unexpected closing brace '}' in Lua configuration");
      }
    }
    if (depth) throw new Error("Unbalanced curly braces in Lua configuration (remaining open: " + depth + ")");
    pieces.push(content.slice(start));
    return pieces.join("");
  }

  /** A single outer table is the document, multiple assignments keep their names. */
  private luaRoot(source: string): string | undefined {
    const root = /^(?:return\s*|[a-zA-Z_]\w*\s*=\s*)?\{([\s\S]*)\}\s*;?$/.exec(source.trim());
    return root && this.splitLuaEntries(source).length === 1 ? root[1] : undefined;
  }

  private parseLua(content: string): Record<string, unknown> {
    const code = this.luaCode(content);
    return this.parseLuaTableBody(this.luaRoot(code) ?? code);
  }

  private parseLuaTableBody(body: string): Record<string, unknown> {
    const result: Record<string, unknown> = {};
    const entries = this.splitLuaEntries(body);

    for (const trimmed of entries) {
      const eqIdx = trimmed.indexOf("=");
      if (eqIdx === -1) continue;

      let key = trimmed.slice(0, eqIdx).trim();
      if (key.startsWith("[") && key.endsWith("]")) {
        key = key.slice(1, -1).trim().replace(/^["']|["']$/g, "");
      }
      this.assertSafeKey(key);

      result[key] = this.parseLuaValue(trimmed.slice(eqIdx + 1).trim());
    }

    return result;
  }

  private parseLuaValue(trimmed: string): unknown {
    if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
      const inner = trimmed.slice(1, -1).trim();
      if (!inner) return {};
      // '=' inside a quoted list item or a nested table is not a named key.
      if (/^(?:[a-zA-Z_][\w.]*|\[[^\]]+\])\s*=/.test(inner)) return this.parseLuaTableBody(inner);
      return this.splitLuaEntries(inner).map(item => this.parseLuaValue(item));
    }
    const quote = trimmed[0];
    if (trimmed.length >= 2 && (quote === '"' || quote === "'") && trimmed.endsWith(quote)) {
      return trimmed
        .slice(1, -1)
        .replace(/\\([\\"'nrt])/g, (_m, ch: string) =>
          ch === "n" ? "\n" : ch === "r" ? "\r" : ch === "t" ? "\t" : ch
        );
    }
    return trimmed === "nil" ? null : this.coerceScalar(trimmed);
  }

  private splitLuaEntries(body: string): string[] {
    const entries: string[] = [];
    let current = "";
    let quote = "";
    let braceDepth = 0;

    for (let i = 0; i < body.length; i++) {
      const ch = body[i];
      if (quote) {
        if (ch === "\\") {
          current += ch + body[++i];
          continue;
        }
        if (ch === quote) quote = "";
      } else if (ch === "'" || ch === '"') {
        quote = ch;
      } else {
        if (ch === "{") braceDepth++;
        else if (ch === "}") braceDepth--;
        else if (ch === "\n" && braceDepth === 0 && current.trimEnd().endsWith("=")) {
          // `Name =` with its value (usually `{`) on the next line is still one entry.
        } else if ((ch === "," || ch === ";" || ch === "\n") && braceDepth === 0) {
          if (current.trim()) {
            entries.push(current.trim());
          }
          current = "";
          continue;
        }
      }
      current += ch;
    }

    if (current.trim()) {
      entries.push(current.trim());
    }

    return entries;
  }

  private formatLuaValue(val: unknown): string {
    if (typeof val === "string") {
      // JSON escapes are valid Lua for quotes, backslashes, \n, \r and \t; other control
      // characters would be written as \uXXXX, which Lua does not understand.
      if (/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(val)) {
        throw new Error("Unsafe or unsupported lua value; control characters cannot be written");
      }
      return JSON.stringify(val);
    }
    if (typeof val === "number" && !Number.isFinite(val)) {
      throw new Error("Unsupported lua value; numbers must be finite");
    }
    if (typeof val === "number" || typeof val === "boolean") {
      return String(val);
    }
    if (Array.isArray(val)) {
      return `{ ${val.map((v) => this.formatLuaValue(v)).join(", ")} }`;
    }
    if (val !== null && typeof val === "object") {
      if (Object.keys(val).length === 0) {
        return "{}";
      }
      return this.serializeLuaTable(val as Record<string, unknown>, 1);
    }
    return "nil";
  }

  private serializeLuaTable(data: Record<string, unknown>, indentLevel: number): string {
    const pad = "    ".repeat(indentLevel);
    const innerPad = "    ".repeat(indentLevel + 1);
    const lines: string[] = ["{"];

    for (const [k, v] of Object.entries(data)) {
      this.assertLuaIdentifier(k);
      if (v !== null && typeof v === "object" && !Array.isArray(v)) {
        lines.push(`${innerPad}${k} = ${this.serializeLuaTable(v as Record<string, unknown>, indentLevel + 1)},`);
      } else {
        lines.push(`${innerPad}${k} = ${this.formatLuaValue(v)},`);
      }
    }

    lines.push(`${pad}}`);
    return lines.join("\n");
  }

  private assertLuaIdentifier(name: string): void {
    if (!LUA_IDENTIFIER.test(name) || LUA_RESERVED.has(name)) {
      throw new Error(`Unsafe or unsupported lua key "${name}"`);
    }
  }

  /** Net `{` minus `}` in one line of Lua code, ignoring braces inside string literals. */
  private luaBraceDelta(code: string): number {
    let delta = 0;
    let quote = "";
    for (let i = 0; i < code.length; i++) {
      const ch = code[i];
      if (quote) {
        if (ch === "\\") i++;
        else if (ch === quote) quote = "";
      } else if (ch === '"' || ch === "'") {
        quote = ch;
      } else if (ch === "{") {
        delta++;
      } else if (ch === "}") {
        delta--;
      }
    }
    return delta;
  }

  private patchLua(
    content: string,
    updates: Record<string, unknown>,
    resolved: ResolvedUpdate[]
  ): string {
    const lineBreak = content.includes("\r\n") ? "\r\n" : "\n";
    const lines = content.split(/\r?\n/);
    const flat = this.flattenUpdates(updates);
    const appliedKeys = new Set<string>();

    const code = this.luaCode(content, true);
    const codeLines = code.split(/\r?\n/);
    for (const [key, value] of Object.entries(flat)) {
      const parts = key.split(".");
      parts.forEach((part) => this.assertLuaIdentifier(part));
      resolved.push({ path: parts, value });
    }

    interface LuaFrame {
      path: string[];
      lastEntryLine: number; // last code line directly inside this table (-1 while empty)
      entryIndent: string | null;
      openIndent: string;
    }

    const tableStack: LuaFrame[] = [];
    const tables = new Map<string, LuaFrame & { closeLine: number }>(); // "" is the root table
    const scalarKeys = new Set<string>(); // keys whose value is not a multi-line table
    const outLines = lines.slice();
    const hasRoot = this.luaRoot(code) !== undefined;
    let pendingName: string | null = null;

    for (let index = 0; index < lines.length; index++) {
      const line = lines[index];
      const codePart = codeLines[index].trimEnd();
      const commentPart = line.slice(codePart.length).trim();
      const trimmed = codePart.trim();

      if (!trimmed) {
        continue;
      }

      const top = tableStack.length > 0 ? tableStack[tableStack.length - 1] : undefined;
      const heldName = pendingName;
      pendingName = null;

      // Check table open: `TableName = {`, `return {`, or `{` on the line after `TableName =`
      const tableOpenMatch = trimmed.match(/^([a-zA-Z_][a-zA-Z0-9_]*)\s*=\s*\{$/);
      if (tableOpenMatch || trimmed === "{" || /^return\s*\{$/.test(trimmed)) {
        const tableName = tableOpenMatch ? tableOpenMatch[1] : heldName;
        const isRoot = !top && hasRoot;
        const openIndent = (/^\s*/.exec(line) as RegExpExecArray)[0];
        if (top && top.entryIndent === null) {
          top.entryIndent = openIndent;
        }
        tableStack.push({
          path: isRoot ? [] : [...(top?.path ?? []), tableName ?? `#${index}`],
          lastEntryLine: -1,
          entryIndent: null,
          openIndent,
        });
        continue;
      }

      if (trimmed === "}" || trimmed === "}," || trimmed === "};") {
        // luaCode validated the full brace sequence before indexing lines.
        const frame = tableStack.pop()!;
        const tableKey = frame.path.join(".");
        if (tables.has(tableKey)) throw new Error("Ambiguous duplicate Lua table: " + tableKey);
        tables.set(tableKey, { ...frame, closeLine: index });
        if (tableStack.length > 0) {
          tableStack[tableStack.length - 1].lastEntryLine = index;
        }
        continue;
      }

      const heldMatch = trimmed.match(/^([a-zA-Z_][a-zA-Z0-9_]*)\s*=$/);
      if (heldMatch) {
        pendingName = heldMatch[1];
        continue;
      }

      if (top) {
        top.lastEntryLine = index;
      }
      const braceDelta = this.luaBraceDelta(codePart);

      const kvMatch = codePart.match(
        /^(\s*)([a-zA-Z_][a-zA-Z0-9_]*|\[\s*(?:"[^"]*"|'[^']*')\s*\])\s*=\s*(.+?)(,?)\s*$/
      );
      if (kvMatch) {
        const [, leadingWs, keyText, , trailingComma] = kvMatch;
        const key = keyText.startsWith("[") ? keyText.slice(1, -1).trim().slice(1, -1) : keyText;
        if (top && top.entryIndent === null) {
          top.entryIndent = leadingWs;
        }
        const qualifiedKey = [...(top ? top.path : []), key].join(".");
        scalarKeys.add(qualifiedKey);

        if (Object.hasOwn(flat, qualifiedKey)) {
          if (braceDelta !== 0 || codePart.includes("\0")) {
            throw new Error(`Unsupported lua patch: the value of "${qualifiedKey}" spans several lines`);
          }
          appliedKeys.add(qualifiedKey);
          const formatted = this.formatLuaValue(flat[qualifiedKey]);
          // Table entries are comma-separated; a top-level assignment is a statement.
          const comma = trailingComma || (top ? "," : "");
          const suffix = commentPart ? ` ${commentPart.trim()}` : "";
          outLines[index] = `${leadingWs}${keyText} = ${formatted}${comma}${suffix}`;
        }
      }

      // Braces that open or close on a line with other code still change the nesting. Such
      // tables are tracked for scoping only: they are never offered as an insertion point.
      for (let opened = 0; opened < braceDelta; opened++) {
        tableStack.push({
          path: [...(top ? top.path : []), `#${index}`],
          lastEntryLine: -1,
          entryIndent: null,
          openIndent: "",
        });
      }
      for (let closed = 0; closed > braceDelta; closed--) {
        tableStack.pop();
        if (tableStack.length > 0) {
          tableStack[tableStack.length - 1].lastEntryLine = index;
        }
      }
    }

    // Insert any unapplied keys into the table they belong to, just above its closing brace
    const unapplied = Object.entries(flat).filter(([k]) => !appliedKeys.has(k));
    if (unapplied.length > 0) {
      const groups = new Map<string, Map<string, LuaInsertNode>>();
      for (const [k, v] of unapplied) {
        const parts = k.split(".");
        if (tables.has(k)) {
          throw new Error(`Unsupported lua patch: "${k}" is a table; patch its members instead`);
        }
        // The deepest enclosing table that already exists as a multi-line block.
        let depth = parts.length - 1;
        while (depth > 0 && !tables.has(parts.slice(0, depth).join("."))) depth--;
        for (let i = depth + 1; i < parts.length; i++) {
          const parent = parts.slice(0, i).join(".");
          if (scalarKeys.has(parent)) {
            throw new Error(
              `Unsupported lua patch: "${parent}" is not a multi-line table, so "${k}" cannot be added to it`
            );
          }
        }
        const tableKey = parts.slice(0, depth).join(".");
        let node: Map<string, LuaInsertNode> = groups.get(tableKey) ?? new Map<string, LuaInsertNode>();
        groups.set(tableKey, node);
        // Missing parents are created once and shared by every new key beneath them.
        for (const part of parts.slice(depth, -1)) {
          const existing: LuaInsertNode | undefined = node.get(part);
          const child: Map<string, LuaInsertNode> =
            existing instanceof Map ? existing : new Map<string, LuaInsertNode>();
          node.set(part, child);
          node = child;
        }
        node.set(parts[parts.length - 1], { leaf: v });
      }

      const emit = (node: Map<string, LuaInsertNode>, indent: string, separator: string): string[] => {
        const emitted: string[] = [];
        for (const [name, child] of node) {
          if (child instanceof Map) {
            emitted.push(`${indent}${name} = {`, ...emit(child, `${indent}    `, ","), `${indent}}${separator}`);
          } else {
            emitted.push(`${indent}${name} = ${this.formatLuaValue(child.leaf)}${separator}`);
          }
        }
        return emitted;
      };

      // Bottom of the file first, so earlier line numbers stay valid while lines are added.
      const targets = [...groups.entries()]
        .map(([tableKey, node]) => {
          const table = tables.get(tableKey);
          return { table, node, position: table?.closeLine ?? -1 };
        })
        .sort((a, b) => b.position - a.position);
      for (const { table, node } of targets) {
        if (!table) {
          // No enclosing table: top-level assignments after the last line of code.
          let at = outLines.length;
          while (at > 0 && outLines[at - 1].trim() === "") at--;
          outLines.splice(at, 0, ...emit(node, "", ""));
          continue;
        }
        if (table.lastEntryLine !== -1 && outLines[table.lastEntryLine] === lines[table.lastEntryLine]) {
          // Edited members already have a separator. For an untouched line
          // insert one immediately before any trailing spaces and comment.
          const entry = outLines[table.lastEntryLine];
          const codeEnd = codeLines[table.lastEntryLine].trimEnd().length;
          if (!/[,;]$/.test(entry.slice(0, codeEnd))) {
            outLines[table.lastEntryLine] = `${entry.slice(0, codeEnd)},${entry.slice(codeEnd)}`;
          }
        }
        outLines.splice(
          table.closeLine,
          0,
          ...emit(node, table.entryIndent ?? `${table.openIndent}    `, ",")
        );
      }
    }

    return outLines.join(lineBreak);
  }
}
