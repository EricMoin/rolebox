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
];

describe("verifyZodSchemaContract runtime guard", () => {
  it("accepts the installed zod private contract and is idempotent", () => {
    expect(() => verifyZodSchemaContract()).not.toThrow();
    expect(() => verifyZodSchemaContract()).not.toThrow();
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

  it("records the concrete structural differences the decision rests on", () => {
    const intCurrent = parametersFor(CASES[0]!.shape) as {
      properties: { value: Record<string, unknown> };
    };
    const intPublic = z.toJSONSchema(z.object(CASES[0]!.shape), { io: "input" }) as {
      properties: { value: Record<string, unknown> };
    };
    expect(intCurrent.properties.value).toEqual({ type: "integer" });
    expect(intCurrent.properties.value).not.toHaveProperty("minimum");
    expect(intPublic.properties.value.minimum).toBe(-Number.MAX_SAFE_INTEGER);
    expect(intPublic.properties.value.maximum).toBe(Number.MAX_SAFE_INTEGER);

    const constraintsPublic = z.toJSONSchema(z.object(CASES[1]!.shape), { io: "input" }) as {
      properties: { value: Record<string, unknown> };
    };
    expect(constraintsPublic.properties.value.exclusiveMinimum).toBe(0);
    expect(constraintsPublic.properties.value.maximum).toBe(10);

    const nestedCurrent = parametersFor(CASES[2]!.shape) as {
      properties: { value: Record<string, unknown> };
    };
    const nestedPublic = z.toJSONSchema(z.object(CASES[2]!.shape), { io: "input" }) as {
      properties: { value: Record<string, unknown> };
    };
    expect(nestedCurrent.properties.value.additionalProperties).toBe(false);
    expect(nestedPublic.properties.value).not.toHaveProperty("additionalProperties");

    const unionCurrent = parametersFor(CASES[3]!.shape) as {
      properties: { value: Record<string, unknown> };
    };
    const unionPublic = z.toJSONSchema(z.object(CASES[3]!.shape), { io: "input" }) as {
      properties: { value: Record<string, unknown> };
    };
    expect(unionCurrent.properties.value.oneOf).toEqual([{ type: "string" }, { type: "number" }]);
    expect(unionCurrent.properties.value).not.toHaveProperty("anyOf");
    expect(unionPublic.properties.value.anyOf).toEqual([{ type: "string" }, { type: "number" }]);
    expect(unionPublic.properties.value).not.toHaveProperty("oneOf");

    const recordCurrent = parametersFor(CASES[5]!.shape) as {
      properties: { value: Record<string, unknown> };
    };
    const recordPublic = z.toJSONSchema(z.object(CASES[5]!.shape), { io: "input" }) as {
      properties: { value: Record<string, unknown> };
    };
    expect(recordCurrent.properties.value).toEqual({ type: "object", additionalProperties: true });
    expect(recordPublic.properties.value.additionalProperties).toEqual({ type: "number" });
    expect(recordPublic.properties.value.propertyNames).toEqual({ type: "string" });

    const literalCurrent = parametersFor(CASES[6]!.shape) as {
      properties: { value: Record<string, unknown> };
    };
    const literalPublic = z.toJSONSchema(z.object(CASES[6]!.shape), { io: "input" }) as {
      properties: { value: Record<string, unknown> };
    };
    expect(literalCurrent.properties.value.type).toBe("integer");
    expect(literalPublic.properties.value.type).toBe("number");

    const anyCurrent = parametersFor(CASES[7]!.shape) as Record<string, unknown>;
    const anyPublic = z.toJSONSchema(z.object(CASES[7]!.shape), { io: "input" }) as Record<string, unknown>;
    expect(anyCurrent).not.toHaveProperty("required");
    expect(anyPublic.required).toEqual(["value"]);

    const unknownCurrent = parametersFor(CASES[8]!.shape) as Record<string, unknown>;
    const unknownPublic = z.toJSONSchema(z.object(CASES[8]!.shape), { io: "input" }) as Record<string, unknown>;
    expect(unknownCurrent).not.toHaveProperty("required");
    expect(unknownPublic.required).toEqual(["value"]);

    const tupleCurrent = parametersFor(CASES[9]!.shape) as {
      properties: { value: Record<string, unknown> };
    };
    const tuplePublic = z.toJSONSchema(z.object(CASES[9]!.shape), { io: "input" }) as {
      properties: { value: Record<string, unknown> };
    };
    expect(tupleCurrent.properties.value).toEqual({});
    expect(tuplePublic.properties.value.type).toBe("array");
    expect(tuplePublic.properties.value.prefixItems).toEqual([{ type: "string" }, { type: "number" }]);
  });
});
