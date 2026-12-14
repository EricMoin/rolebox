import { describe, expect, it } from "vitest";
import {
  assertJsonSchemaDocument,
  extractJsonDocument,
  JSON_INSTANCE_MAX_SERIALIZED,
  validateJsonInstance,
} from "../../src/benchmark/json-schema.ts";

function valid(schema: Record<string, unknown>, value: unknown) {
  const result = validateJsonInstance(schema, value);
  expect(result.valid, JSON.stringify(result)).toBe(true);
}

function invalid(schema: Record<string, unknown>, value: unknown, path?: string, message?: string) {
  const result = validateJsonInstance(schema, value);
  expect(result.valid).toBe(false);
  if (result.valid) return;
  if (path) expect(result.path).toBe(path);
  if (message) expect(result.message).toContain(message);
}

describe("JSON Schema document validation", () => {
  it.each([
    [{ type: "string" }],
    [{ type: ["string", "null"] }],
    [{ enum: ["a", 1, null] }],
    [{ const: { nested: [1, true] } }],
    [{ properties: { a: { type: "string" } }, required: ["a"], additionalProperties: false }],
    [{ items: { type: "integer" }, minItems: 1, maxItems: 3, uniqueItems: true }],
    [{ minLength: 1, maxLength: 5, pattern: "^[a-z]+$" }],
    [{ minimum: 0, maximum: 10, exclusiveMinimum: -1, exclusiveMaximum: 11 }],
    [{ anyOf: [{ type: "string" }, { type: "number" }] }],
    [{ oneOf: [{ type: "string" }, { type: "number" }] }],
    [{ allOf: [{ type: "object" }, { required: ["a"], properties: { a: {} } }] }],
    [{ title: "T", description: "D", default: { nested: true } }],
  ])("accepts supported schema %j", (schema) => {
    expect(assertJsonSchemaDocument(schema)).toBe(schema);
  });

  it.each([
    ["$ref", { $ref: "#/a" }],
    ["$defs", { $defs: {} }],
    ["$schema", { $schema: "https://json-schema.org/draft/2020-12/schema" }],
    ["patternProperties", { patternProperties: { a: {} } }],
    ["propertyNames", { propertyNames: { pattern: "a" } }],
    ["dependencies", { dependencies: { a: ["b"] } }],
    ["dependentSchemas", { dependentSchemas: { a: {} } }],
    ["if", { if: { type: "string" } }],
    ["then", { then: { type: "string" } }],
    ["contains", { contains: { type: "string" } }],
    ["prefixItems", { prefixItems: [{ type: "string" }] }],
    ["format", { format: "email" }],
    ["unevaluatedProperties", { unevaluatedProperties: false }],
    ["not", { not: { type: "string" } }],
  ])("rejects the unsupported %s keyword", (_name, schema) => {
    expect(() => assertJsonSchemaDocument(schema)).toThrow("Unsupported JSON Schema keyword");
  });

  it.each([
    ["non-object", "string"],
    ["array", []],
    ["type list empty", { type: [] }],
    ["type duplicate", { type: ["string", "string"] }],
    ["type unknown", { type: "date" }],
    ["enum empty", { enum: [] }],
    ["enum oversized", { enum: Array.from({ length: 65 }, (_, index) => index) }],
    ["required empty", { required: [] }],
    ["required duplicate", { required: ["a", "a"] }],
    ["additionalProperties object", { additionalProperties: {} }],
    ["items array", { items: [{ type: "string" }] }],
    ["minItems negative", { minItems: -1 }],
    ["minItems fraction", { minItems: 1.5 }],
    ["minItems above maxItems", { minItems: 3, maxItems: 2 }],
    ["minLength above maxLength", { minLength: 3, maxLength: 2 }],
    ["uniqueItems string", { uniqueItems: "yes" }],
    ["pattern oversized", { pattern: "a".repeat(513) }],
    ["pattern invalid", { pattern: "[" }],
    ["minimum infinite", { minimum: Number.POSITIVE_INFINITY }],
    ["anyOf empty", { anyOf: [] }],
    ["anyOf oversized", { anyOf: Array.from({ length: 17 }, () => ({})) }],
    ["title oversized", { title: "t".repeat(4_097) }],
    ["reserved keyword", { ["__proto__"]: {} }],
  ])("rejects %s", (_name, schema) => {
    expect(() => assertJsonSchemaDocument(schema)).toThrow();
  });

  it("enforces depth, node and serialized size limits", () => {
    let deep: Record<string, unknown> = { type: "string" };
    for (let index = 0; index < 34; index++) deep = { properties: { a: deep } };
    expect(() => assertJsonSchemaDocument(deep)).toThrow("nesting limit");

    // 16 branches at three combinator levels exceed 2,048 schema nodes.
    let many: Record<string, unknown> = { type: "string" };
    for (let level = 0; level < 3; level++) many = { anyOf: Array.from({ length: 16 }, () => many) };
    expect(() => assertJsonSchemaDocument(many)).toThrow("node limit");

    const huge: Record<string, unknown> = { properties: {} };
    for (let index = 0; index < 200; index++) (huge.properties as Record<string, unknown>)[`property-${index}-${"x".repeat(100)}`] = { description: "d".repeat(300) };
    expect(() => assertJsonSchemaDocument(huge)).toThrow();
  });
});

describe("JSON Schema instance validation", () => {
  it("validates types, integers, enums, const and null", () => {
    valid({ type: "integer" }, 3);
    invalid({ type: "integer" }, 3.5, "$", "type");
    valid({ type: ["string", "null"] }, null);
    invalid({ type: ["string", "null"] }, false, "$", "type");
    valid({ enum: ["a", { nested: [1] }] }, { nested: [1] });
    invalid({ enum: ["a"] }, "b", "$", "enum");
    valid({ const: { a: 1 } }, { a: 1 });
    invalid({ const: { a: 1 } }, { a: 2 }, "$", "const");
    valid({}, undefined);
  });

  it("validates strings, numbers and arrays with all bounds", () => {
    valid({ minLength: 2, maxLength: 4, pattern: "^[a-z]+$" }, "abc");
    invalid({ minLength: 2 }, "a", "$", "minLength");
    invalid({ maxLength: 2 }, "abc", "$", "maxLength");
    invalid({ pattern: "^[a-z]+$" }, "ABC", "$", "pattern");
    valid({ minimum: 1, maximum: 3, exclusiveMinimum: 0, exclusiveMaximum: 4 }, 2);
    invalid({ minimum: 1 }, 0, "$", "minimum");
    invalid({ maximum: 3 }, 4, "$", "maximum");
    invalid({ exclusiveMinimum: 2 }, 2, "$", "exclusiveMinimum");
    invalid({ exclusiveMaximum: 2 }, 2, "$", "exclusiveMaximum");
    valid({ items: { type: "string" }, minItems: 1, maxItems: 3, uniqueItems: true }, ["a", "b"]);
    invalid({ minItems: 2 }, ["a"], "$", "minItems");
    invalid({ maxItems: 1 }, ["a", "b"], "$", "maxItems");
    invalid({ uniqueItems: true }, ["a", "a"], "$", "unique");
    invalid({ items: { type: "string" } }, ["a", 2], "$[1]", "type");
  });

  it("validates objects with required/additionalProperties and a JSON path", () => {
    const schema = {
      type: "object",
      required: ["status", "count"],
      properties: { status: { type: "string" }, count: { type: "integer" } },
      additionalProperties: false,
    };
    valid(schema, { status: "ok", count: 1 });
    invalid(schema, { status: "ok" }, "$.count", "required");
    invalid(schema, { status: "ok", count: 1, extra: true }, "$.extra", "additional");
    invalid(schema, { status: 1, count: 1 }, "$.status", "type");
    invalid({ properties: { "a b": { type: "string" } } }, { "a b": 1 }, "$[\"a b\"]", "type");
    // additionalProperties true (the default) allows unknown keys.
    valid({ properties: { a: { type: "string" } } }, { a: "x", b: 1 });
  });

  it("implements allOf, anyOf and oneOf with the first failing branch", () => {
    valid({ allOf: [{ type: "object" }, { required: ["a"] }] }, { a: 1 });
    invalid({ allOf: [{ type: "object" }, { required: ["a"] }] }, {}, "$.a", "required");
    valid({ anyOf: [{ type: "string" }, { type: "number" }] }, 1);
    invalid({ anyOf: [{ type: "string" }, { type: "number" }] }, true, "$", "anyOf");
    valid({ oneOf: [{ type: "string" }, { type: "number" }] }, "x");
    invalid({ oneOf: [{ type: "number" }, { type: "integer" }] }, 1, "$", "oneOf");
    valid({ oneOf: [{ type: "number" }, { type: "integer" }] }, 1.5);
  });

  it("enforces the documented serialized instance size bound at the root", () => {
    // JSON.stringify adds the two quotes, so the string lengths are chosen to
    // land exactly on and one byte above the documented 1 MiB limit.
    const atLimit = "x".repeat(JSON_INSTANCE_MAX_SERIALIZED - 2);
    expect(validateJsonInstance({ type: "string" }, atLimit)).toEqual({ valid: true });
    const overLimit = "x".repeat(JSON_INSTANCE_MAX_SERIALIZED - 1);
    const failure = validateJsonInstance({ type: "string" }, overLimit);
    expect(failure.valid).toBe(false);
    if (failure.valid) return;
    expect(failure.path).toBe("$");
    expect(failure.message).toContain("instance size limit");
  });

  it("reports a non-serializable instance instead of throwing", () => {
    const failure = validateJsonInstance({}, 1n as unknown);
    expect(failure.valid).toBe(false);
    if (failure.valid) return;
    expect(failure.path).toBe("$");
    expect(failure.message).toContain("cannot be serialized");
  });

  it("bounds schema-driven instance depth", () => {
    // The schema itself is depth-bounded, so a validating instance path can
    // never recurse past the documented limit; a deep instance without a
    // matching deep schema is simply not inspected further.
    let value: unknown = 1;
    for (let index = 0; index < 40; index++) value = { nested: value };
    expect(validateJsonInstance({ type: "object" }, value).valid).toBe(true);
    let schema: Record<string, unknown> = { type: "object" };
    for (let index = 0; index < 34; index++) schema = { type: "object", properties: { nested: schema } };
    expect(() => assertJsonSchemaDocument(schema)).toThrow("nesting limit");
  });
});

describe("JSON extraction", () => {
  it("parses a raw object or array, including surrounding whitespace", () => {
    expect(extractJsonDocument('  {"status":"ok"}  ')).toEqual({ found: true, value: { status: "ok" } });
    expect(extractJsonDocument("[1,2,3]")).toEqual({ found: true, value: [1, 2, 3] });
    expect(extractJsonDocument("null")).toEqual({ found: false });
  });

  it("parses only the first fenced json block", () => {
    expect(extractJsonDocument("prose\n```json\n{\"a\":1}\n```\ntail")).toEqual({ found: true, value: { a: 1 } });
    expect(extractJsonDocument("```json\n{\"a\":1}\n```\n```json\n{\"b\":2}\n```")).toEqual({ found: true, value: { a: 1 } });
    expect(extractJsonDocument("```JSON\n{\"a\":1}\n```")).toEqual({ found: false });
    expect(extractJsonDocument("```json\n{\"a\":1}\n")).toEqual({ found: false });
    expect(extractJsonDocument("```json\nnot json\n```")).toEqual({ found: false });
  });

  it("treats malformed raw JSON and absent JSON as not found", () => {
    for (const text of ["{not json}", "[1,", "prose only", ""]) {
      expect(extractJsonDocument(text)).toEqual({ found: false });
    }
  });
});
