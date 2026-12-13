/**
 * DSH wire-schema contract for the zod → author-DSL → raw JSON Schema mapper.
 *
 * The mapper deliberately reads zod's private `_def` structure (guarded by
 * verifyZodSchemaContract). These cases lock the exact current wire schema and
 * record why the public zod JSON-Schema API cannot replace it: bounds,
 * closed objects, oneOf, record openness/value dropping, any requiredness,
 * tuples and the `$schema` header all differ.
 */
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { defineTool } from "../../../../../src/platform/ports/tool-factory.ts";
import {
  DshToolFactory,
  verifyZodSchemaContract,
} from "../../../../../src/platform/adapters/dsh/tools/tool-factory.ts";
import { zodShapeToJsonSchema } from "../../../../../src/platform/tool-factory-helpers.ts";

function parametersFor(shape: z.ZodRawShape): Record<string, unknown> {
  const factory = new DshToolFactory();
  const tool = defineTool({
    description: "schema contract probe",
    args: shape,
    async execute() { return "ok"; },
  });
  return (factory.compileAll({ probe: tool }) as Record<string, { parameters: Record<string, unknown> }>)
    .probe!.parameters;
}

const CASES: ReadonlyArray<{
  readonly name: string;
  readonly shape: z.ZodRawShape;
  readonly expected: Record<string, unknown>;
}> = [
  {
    name: "integer drops safe-integer bounds",
    shape: { value: z.number().int() },
    expected: {
      type: "object",
      properties: { value: { type: "integer" } },
      required: ["value"],
    },
  },
  {
    name: "number constraints collapse to integer",
    shape: { value: z.number().int().positive().max(10) },
    expected: {
      type: "object",
      properties: { value: { type: "integer" } },
      required: ["value"],
    },
  },
  {
    name: "nested object is closed with optional keys omitted from required",
    shape: { value: z.object({ inner: z.string(), count: z.number().optional() }).describe("outer") },
    expected: {
      type: "object",
      properties: {
        value: {
          description: "outer",
          type: "object",
          additionalProperties: false,
          properties: {
            inner: { type: "string" },
            count: { type: "number" },
          },
          required: ["inner"],
        },
      },
      required: ["value"],
    },
  },
  {
    name: "union uses oneOf",
    shape: { value: z.union([z.string(), z.number()]) },
    expected: {
      type: "object",
      properties: { value: { oneOf: [{ type: "string" }, { type: "number" }] } },
      required: ["value"],
    },
  },
  {
    name: "nullable uses oneOf with null",
    shape: { value: z.string().nullable() },
    expected: {
      type: "object",
      properties: { value: { oneOf: [{ type: "string" }, { type: "null" }] } },
      required: ["value"],
    },
  },
  {
    name: "record is an open object with the value schema dropped",
    shape: { value: z.record(z.string(), z.number()) },
    expected: {
      type: "object",
      properties: { value: { type: "object", additionalProperties: true } },
      required: ["value"],
    },
  },
  {
    name: "integer literal stays integer const",
    shape: { value: z.literal(3) },
    expected: {
      type: "object",
      properties: { value: { type: "integer", const: 3 } },
      required: ["value"],
    },
  },
  {
    name: "any is unconstrained and remains optional",
    shape: { value: z.any() },
    expected: { type: "object", properties: { value: {} } },
  },
  {
    name: "unknown is unconstrained and remains optional",
    shape: { value: z.unknown() },
    expected: { type: "object", properties: { value: {} } },
  },
  {
    name: "tuple degrades to unconstrained JSON but stays required",
    shape: { value: z.tuple([z.string(), z.number()]) },
    expected: {
      type: "object",
      properties: { value: {} },
      required: ["value"],
    },
  },
  {
    name: "annotations, defaults, arrays and key order compose",
    shape: {
      name: z.string().describe("nm"),
      count: z.number().default(2),
      flag: z.boolean().optional(),
      nested: z.object({ id: z.number().int() }),
      tags: z.array(z.string()),
    },
    expected: {
      type: "object",
      properties: {
        name: { description: "nm", type: "string" },
        count: { default: 2, type: "number" },
        flag: { type: "boolean" },
        nested: {
          type: "object",
          additionalProperties: false,
          properties: { id: { type: "integer" } },
          required: ["id"],
        },
        tags: { type: "array", items: { type: "string" } },
      },
      required: ["name", "nested", "tags"],
    },
  },
  {
    name: "description on an optional wrapper is preserved in either order",
    shape: {
      outer: z.string().optional().describe("outer optional"),
      inner: z.string().describe("inner optional").optional(),
    },
    expected: {
      type: "object",
      properties: {
        outer: { description: "outer optional", type: "string" },
        inner: { description: "inner optional", type: "string" },
      },
    },
  },
  {
    name: "description and default compose across default wrapper orderings",
    shape: {
      outer: z.string().default("both").describe("outer default"),
      inner: z.number().describe("inner default").default(3),
    },
    expected: {
      type: "object",
      properties: {
        outer: { description: "outer default", default: "both", type: "string" },
        inner: { description: "inner default", default: 3, type: "number" },
      },
    },
  },
  {
    name: "description on a nullable wrapper is preserved",
    shape: {
      outer: z.string().nullable().describe("outer nullable"),
      inner: z.number().describe("inner nullable").nullable(),
    },
    expected: {
      type: "object",
      properties: {
        outer: { description: "outer nullable", oneOf: [{ type: "string" }, { type: "null" }] },
        inner: { oneOf: [{ description: "inner nullable", type: "number" }, { type: "null" }] },
      },
      required: ["outer", "inner"],
    },
  },
  {
    name: "outer description wins when wrapper and inner both carry one",
    shape: { value: z.string().describe("inner").optional().describe("outer") },
    expected: {
      type: "object",
      properties: { value: { description: "outer", type: "string" } },
    },
  },
];

describe("verifyZodSchemaContract runtime guard", () => {
  it("accepts the installed zod private contract and is idempotent", () => {
    expect(verifyZodSchemaContract()).toBeUndefined();
    expect(verifyZodSchemaContract()).toBeUndefined();
  });

  it("compiles deterministically around the guard check", () => {
    const first = JSON.stringify(parametersFor(CASES[10]!.shape));
    verifyZodSchemaContract();
    expect(JSON.stringify(parametersFor(CASES[10]!.shape))).toBe(first);
  });
});

describe("current DSH wire schema", () => {
  it.each(CASES)("$name", ({ shape, expected }) => {
    const actual = parametersFor(shape);
    expect(actual).toEqual(expected);
    expect(JSON.stringify(actual)).toBe(JSON.stringify(expected));
    expect(JSON.stringify(actual)).not.toContain("$schema");
  });

  it("has no additionalProperties key at the implicit parameter root", () => {
    const actual = parametersFor({ value: z.string() });
    expect(Object.keys(actual)).toEqual(["type", "properties", "required"]);
    expect(actual).not.toHaveProperty("additionalProperties");
  });
});

describe("public zod JSON Schema cannot reproduce the wire contract", () => {
  it.each(CASES)("$name differs from z.toJSONSchema and the shared helper", ({ shape }) => {
    const current = JSON.stringify(parametersFor(shape));
    const publicSchema = z.toJSONSchema(z.object(shape), { io: "input" }) as Record<string, unknown>;
    const helper = zodShapeToJsonSchema(shape);
    expect(JSON.stringify(publicSchema)).not.toBe(current);
    expect(JSON.stringify(helper)).not.toBe(current);
    expect(publicSchema.$schema).toBe("https://json-schema.org/draft/2020-12/schema");
    expect(helper.$schema).toBe("https://json-schema.org/draft/2020-12/schema");
  });
});
