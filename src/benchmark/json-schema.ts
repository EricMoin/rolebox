/**
 * A bounded, documented subset of JSON Schema used by the `json_schema`
 * assertion. No new dependency: unsupported keywords are rejected when the
 * suite loads instead of being silently ignored.
 *
 * Supported keywords: `type`, `enum`, `const`, `properties`, `required`,
 * `additionalProperties` (boolean only), `items` (single schema), `minItems`,
 * `maxItems`, `uniqueItems`, `minLength`, `maxLength`, `pattern`, `minimum`,
 * `maximum`, `exclusiveMinimum`, `exclusiveMaximum`, `anyOf`, `oneOf`, `allOf`
 * plus the non-validating `title`, `description` and `default`.
 */

export type JsonScalar = string | number | boolean | null;
export type JsonValue = JsonScalar | JsonValue[] | { [key: string]: JsonValue };
export type JsonSchemaDocument = Record<string, unknown>;

export const JSON_SCHEMA_MAX_DEPTH = 32;
export const JSON_SCHEMA_MAX_NODES = 2_048;
export const JSON_SCHEMA_MAX_SERIALIZED = 65_536;
export const JSON_INSTANCE_MAX_SERIALIZED = 1_048_576;

const KNOWN_KEYWORDS: ReadonlySet<string> = new Set([
  "type", "enum", "const", "properties", "required", "additionalProperties",
  "items", "minItems", "maxItems", "uniqueItems", "minLength", "maxLength",
  "pattern", "minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum",
  "anyOf", "oneOf", "allOf", "title", "description", "default",
]);

const JSON_TYPES: ReadonlySet<string> = new Set([
  "string", "number", "integer", "boolean", "object", "array", "null",
]);

const MAX_PROPERTIES = 256;
const MAX_REQUIRED = 128;
const MAX_ENUM = 64;
const MAX_COMBINATOR_BRANCHES = 16;

interface SchemaBudget {
  nodes: number;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function assertJsonValue(value: unknown, location: string, depth = 0): void {
  if (depth > JSON_SCHEMA_MAX_DEPTH) throw new Error(`${location} exceeds the JSON nesting limit`);
  if (value === null || typeof value === "boolean" || typeof value === "string") return;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new Error(`${location} must contain finite numbers`);
    return;
  }
  if (Array.isArray(value)) {
    if (value.length > 1_024) throw new Error(`${location} exceeds the array limit`);
    for (const [index, item] of value.entries()) assertJsonValue(item, `${location}[${index}]`, depth + 1);
    return;
  }
  if (!isPlainObject(value)) throw new Error(`${location} must be JSON-compatible`);
  const keys = Object.keys(value);
  if (keys.length > 1_024) throw new Error(`${location} exceeds the field limit`);
  for (const key of keys) {
    if (key === "__proto__" || key === "constructor" || key === "prototype") {
      throw new Error(`${location} contains a reserved field name`);
    }
    assertJsonValue(value[key], `${location}.${key}`, depth + 1);
  }
}

function checkSchema(node: unknown, depth: number, budget: SchemaBudget): void {
  if (++budget.nodes > JSON_SCHEMA_MAX_NODES) throw new Error("The JSON schema exceeds its node limit");
  if (depth > JSON_SCHEMA_MAX_DEPTH) throw new Error("The JSON schema exceeds its nesting limit");
  if (!isPlainObject(node)) throw new Error("A JSON schema node must be an object");
  for (const key of Object.keys(node)) {
    if (key === "__proto__" || key === "constructor" || key === "prototype") {
      throw new Error(`The JSON schema contains a reserved keyword "${key}"`);
    }
    if (!KNOWN_KEYWORDS.has(key)) throw new Error(`Unsupported JSON Schema keyword "${key}"`);
  }
  const type = node.type;
  if (type !== undefined) {
    const types = Array.isArray(type) ? type : [type];
    if (types.length === 0 || types.length > JSON_TYPES.size) throw new Error("The JSON schema type list is invalid");
    if (new Set(types).size !== types.length) throw new Error("The JSON schema type list has duplicates");
    for (const entry of types) {
      if (typeof entry !== "string" || !JSON_TYPES.has(entry)) throw new Error("The JSON schema type is unsupported");
    }
  }
  if (node.enum !== undefined) {
    if (!Array.isArray(node.enum) || node.enum.length === 0 || node.enum.length > MAX_ENUM) {
      throw new Error("The JSON schema enum must contain 1–64 values");
    }
    for (const [index, entry] of node.enum.entries()) assertJsonValue(entry, `enum[${index}]`);
  }
  if (node.const !== undefined) assertJsonValue(node.const, "const");
  if (node.properties !== undefined) {
    if (!isPlainObject(node.properties)) throw new Error("The JSON schema properties must be an object");
    const names = Object.keys(node.properties);
    if (names.length > MAX_PROPERTIES) throw new Error("The JSON schema has too many properties");
    for (const name of names) {
      if (name.length === 0 || name.length > 128) throw new Error("A JSON schema property name is invalid");
      checkSchema(node.properties[name], depth + 1, budget);
    }
  }
  if (node.required !== undefined) {
    if (!Array.isArray(node.required) || node.required.length > MAX_REQUIRED || node.required.length === 0) {
      throw new Error("The JSON schema required list is invalid");
    }
    const seen = new Set<string>();
    for (const name of node.required) {
      if (typeof name !== "string" || name.length === 0 || name.length > 128 || seen.has(name)) {
        throw new Error("The JSON schema required list is invalid");
      }
      seen.add(name);
    }
  }
  if (node.additionalProperties !== undefined && typeof node.additionalProperties !== "boolean") {
    throw new Error("The JSON schema additionalProperties must be a boolean");
  }
  if (node.items !== undefined) checkSchema(node.items, depth + 1, budget);
  for (const keyword of ["minItems", "maxItems", "minLength", "maxLength"]) {
    const value = node[keyword];
    if (value !== undefined && (!Number.isSafeInteger(value) || (value as number) < 0)) {
      throw new Error(`The JSON schema ${keyword} must be a non-negative integer`);
    }
  }
  for (const [minimumKey, maximumKey] of [["minItems", "maxItems"], ["minLength", "maxLength"]] as const) {
    const minimum = node[minimumKey];
    const maximum = node[maximumKey];
    if (typeof minimum === "number" && typeof maximum === "number" && minimum > maximum) {
      throw new Error(`The JSON schema ${minimumKey} must not exceed ${maximumKey}`);
    }
  }
  if (node.uniqueItems !== undefined && typeof node.uniqueItems !== "boolean") {
    throw new Error("The JSON schema uniqueItems must be a boolean");
  }
  if (node.pattern !== undefined) {
    if (typeof node.pattern !== "string" || node.pattern.length > 512) {
      throw new Error("The JSON schema pattern must be at most 512 characters");
    }
    try { new RegExp(node.pattern); } catch { throw new Error("The JSON schema pattern is invalid"); }
  }
  for (const keyword of ["minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum"]) {
    const value = node[keyword];
    if (value !== undefined && (typeof value !== "number" || !Number.isFinite(value))) {
      throw new Error(`The JSON schema ${keyword} must be a finite number`);
    }
  }
  for (const keyword of ["anyOf", "oneOf", "allOf"]) {
    const branches = node[keyword];
    if (branches === undefined) continue;
    if (!Array.isArray(branches) || branches.length === 0 || branches.length > MAX_COMBINATOR_BRANCHES) {
      throw new Error(`The JSON schema ${keyword} must contain 1–16 branches`);
    }
    for (const branch of branches) checkSchema(branch, depth + 1, budget);
  }
  for (const keyword of ["title", "description"]) {
    const value = node[keyword];
    if (value !== undefined && (typeof value !== "string" || value.length > 4_096)) {
      throw new Error(`The JSON schema ${keyword} must be a bounded string`);
    }
  }
  if (node.default !== undefined) assertJsonValue(node.default, "default");
}

/** Validate a schema document at suite-load time; throws a bounded message. */
export function assertJsonSchemaDocument(value: unknown): JsonSchemaDocument {
  if (!isPlainObject(value)) throw new Error("A JSON schema must be an object");
  checkSchema(value, 0, { nodes: 0 });
  let serialized: string;
  try { serialized = JSON.stringify(value); }
  catch { throw new Error("A JSON schema must be JSON-serializable"); }
  if (serialized.length > JSON_SCHEMA_MAX_SERIALIZED) throw new Error("The JSON schema exceeds its size limit");
  return value;
}

export interface JsonValidationFailure {
  readonly valid: false;
  readonly path: string;
  readonly message: string;
}

export type JsonValidation = { readonly valid: true } | JsonValidationFailure;

function fail(path: string, message: string): JsonValidationFailure {
  return { valid: false, path, message };
}

function deepEqual(left: unknown, right: unknown, depth = 0): boolean {
  if (depth > JSON_SCHEMA_MAX_DEPTH) return false;
  if (Object.is(left, right)) return true;
  if (typeof left !== typeof right || left === null || right === null) return false;
  if (Array.isArray(left) || Array.isArray(right)) {
    if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false;
    return left.every((item, index) => deepEqual(item, right[index], depth + 1));
  }
  if (typeof left !== "object") return false;
  const leftRecord = left as Record<string, unknown>;
  const rightRecord = right as Record<string, unknown>;
  const keys = Object.keys(leftRecord);
  if (keys.length !== Object.keys(rightRecord).length) return false;
  return keys.every((key) => Object.hasOwn(rightRecord, key) && deepEqual(leftRecord[key], rightRecord[key], depth + 1));
}

function typeMatches(type: string, value: unknown): boolean {
  switch (type) {
    case "string": return typeof value === "string";
    case "number": return typeof value === "number" && Number.isFinite(value);
    case "integer": return typeof value === "number" && Number.isInteger(value);
    case "boolean": return typeof value === "boolean";
    case "object": return typeof value === "object" && value !== null && !Array.isArray(value);
    case "array": return Array.isArray(value);
    case "null": return value === null;
    default: return false;
  }
}

function formatPath(path: string, segment: string): string {
  return /^[A-Za-z_][A-Za-z0-9_]*$/.test(segment) ? `${path}.${segment}` : `${path}[${JSON.stringify(segment)}]`;
}

function validateNode(schema: JsonSchemaDocument, value: unknown, path: string, depth = 0): JsonValidation {
  if (depth > JSON_SCHEMA_MAX_DEPTH) return fail(path, "JSON instance exceeds the validation depth");
  if (schema.type !== undefined) {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type];
    if (!types.some((type) => typeof type === "string" && typeMatches(type, value))) {
      return fail(path, "JSON value does not match the declared type");
    }
  }
  if (Array.isArray(schema.enum) && !schema.enum.some((entry) => deepEqual(entry, value))) {
    return fail(path, "JSON value is not one of the allowed enum values");
  }
  if (Object.hasOwn(schema, "const") && !deepEqual(schema.const, value)) {
    return fail(path, "JSON value does not equal the declared const value");
  }
  if (typeof value === "string") {
    const length = Array.from(value).length;
    if (typeof schema.minLength === "number" && length < schema.minLength) return fail(path, "JSON string is shorter than minLength");
    if (typeof schema.maxLength === "number" && length > schema.maxLength) return fail(path, "JSON string is longer than maxLength");
    if (typeof schema.pattern === "string" && !new RegExp(schema.pattern).test(value)) return fail(path, "JSON string does not match pattern");
  }
  if (typeof value === "number") {
    if (typeof schema.minimum === "number" && value < schema.minimum) return fail(path, "JSON number is below minimum");
    if (typeof schema.maximum === "number" && value > schema.maximum) return fail(path, "JSON number is above maximum");
    if (typeof schema.exclusiveMinimum === "number" && value <= schema.exclusiveMinimum) return fail(path, "JSON number is not above exclusiveMinimum");
    if (typeof schema.exclusiveMaximum === "number" && value >= schema.exclusiveMaximum) return fail(path, "JSON number is not below exclusiveMaximum");
  }
  if (Array.isArray(value)) {
    if (typeof schema.minItems === "number" && value.length < schema.minItems) return fail(path, "JSON array is shorter than minItems");
    if (typeof schema.maxItems === "number" && value.length > schema.maxItems) return fail(path, "JSON array is longer than maxItems");
    if (schema.uniqueItems === true) {
      for (let left = 0; left < value.length; left++) {
        for (let right = left + 1; right < value.length; right++) {
          if (deepEqual(value[left], value[right])) return fail(path, "JSON array items are not unique");
        }
      }
    }
    if (isPlainObject(schema.items)) {
      for (const [index, item] of value.entries()) {
        const result = validateNode(schema.items, item, `${path}[${index}]`, depth + 1);
        if (result.valid === false) return result;
      }
    }
  }
  if (isPlainObject(value)) {
    const properties = isPlainObject(schema.properties) ? schema.properties : {};
    if (Array.isArray(schema.required)) {
      for (const name of schema.required) {
        if (!Object.hasOwn(value, name)) return fail(formatPath(path, name), "JSON object is missing a required property");
      }
    }
    for (const [key, child] of Object.entries(value)) {
      if (Object.hasOwn(properties, key)) {
        const result = validateNode(properties[key] as JsonSchemaDocument, child, formatPath(path, key), depth + 1);
        if (result.valid === false) return result;
      } else if (schema.additionalProperties === false) {
        return fail(formatPath(path, key), "JSON object contains an additional property");
      }
    }
  }
  for (const keyword of ["allOf", "anyOf", "oneOf"] as const) {
    const branches = schema[keyword];
    if (!Array.isArray(branches)) continue;
    const results = branches.map((branch) => validateNode(branch as JsonSchemaDocument, value, path, depth + 1));
    const validCount = results.filter((result) => result.valid).length;
    if (keyword === "allOf" && validCount !== results.length) {
      return results.find((result) => result.valid === false) as JsonValidationFailure;
    }
    if (keyword === "anyOf" && validCount === 0) return fail(path, "JSON value matches none of the anyOf branches");
    if (keyword === "oneOf" && validCount !== 1) return fail(path, "JSON value does not match exactly one oneOf branch");
  }
  return { valid: true };
}

/** Validate a JSON instance against a load-validated schema document. */
export function validateJsonInstance(schema: JsonSchemaDocument, value: unknown): JsonValidation {
  // The documented instance bound is enforced here, not assumed from the
  // caller's own text limits.
  let serialized: string | undefined;
  try { serialized = JSON.stringify(value); }
  catch { return fail("$", "JSON value cannot be serialized for validation"); }
  if (serialized !== undefined && Buffer.byteLength(serialized, "utf8") > JSON_INSTANCE_MAX_SERIALIZED) {
    return fail("$", "JSON value exceeds the instance size limit");
  }
  return validateNode(schema, value, "$");
}

export type JsonExtraction = { readonly found: true; readonly value: JsonValue } | { readonly found: false };

/**
 * Strict single-document extraction for judge and simulator answers.
 *
 * Only two forms are accepted: the whole trimmed text is one JSON document, or
 * the whole trimmed text is exactly one fenced ```json block. Surrounding prose
 * or a second document is not a partial parse, it is invalid.
 */
export function extractExclusiveJsonDocument(text: string): JsonExtraction {
  const trimmed = text.trim();
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    try { return { found: true, value: JSON.parse(trimmed) as JsonValue }; }
    catch { return { found: false }; }
  }
  const lines = text.split(/\r?\n/);
  const starts: number[] = [];
  for (const [index, line] of lines.entries()) {
    if (line.trimEnd() === "```json") starts.push(index);
  }
  if (starts.length !== 1) return { found: false };
  const start = starts[0]!;
  let end = -1;
  for (let index = start + 1; index < lines.length; index++) {
    if (lines[index]!.trimEnd() === "```") { end = index; break; }
  }
  if (end < 0) return { found: false };
  const block = lines.slice(start, end + 1).join("\n").trim();
  if (trimmed !== block) return { found: false };
  try {
    return { found: true, value: JSON.parse(lines.slice(start + 1, end).join("\n")) as JsonValue };
  } catch { return { found: false }; }
}

/**
 * Deterministic JSON extraction shared by `json_schema` grading and the judge.
 *
 * 1. Trimmed text starting with `{` or `[` parses as a whole document.
 * 2. Otherwise the first line exactly ```json and its closing ``` fence bodies.
 * 3. Otherwise absent.
 */
export function extractJsonDocument(text: string): JsonExtraction {
  const trimmed = text.trim();
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    try { return { found: true, value: JSON.parse(trimmed) as JsonValue }; }
    catch { return { found: false }; }
  }
  const lines = text.split(/\r?\n/);
  let start = -1;
  for (const [index, line] of lines.entries()) {
    if (line.trimEnd() === "```json") { start = index; break; }
  }
  if (start < 0) return { found: false };
  let end = -1;
  for (let index = start + 1; index < lines.length; index++) {
    if (lines[index]!.trimEnd() === "```") { end = index; break; }
  }
  if (end < 0) return { found: false };
  try {
    return { found: true, value: JSON.parse(lines.slice(start + 1, end).join("\n")) as JsonValue };
  } catch {
    return { found: false };
  }
}
