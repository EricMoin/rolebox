import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  formatArgCorrection,
  isAbsentAtPath,
  parseImageDataUri,
  withDeprecation,
  zodShapeToJsonSchema,
} from "../../src/platform/tool-factory-helpers.ts";
import { defineTool } from "../../src/platform/ports/tool-factory.ts";
import { DshToolFactory, verifyZodSchemaContract } from "../../src/platform/adapters/dsh/tools/tool-factory.ts";
import type { DshToolDefinition } from "../../src/platform/adapters/dsh/tools/tool-factory.ts";

describe("shared tool-factory helpers (M-10)", () => {
  it("formats corrections with readable type phrases (article + int→integer)", () => {
    const parsed = z.object({
      options: z.object({}),
      tags: z.array(z.string()),
      count: z.number().int(),
    }).safeParse({ options: 1, tags: "x", count: 1.5 });
    expect(parsed.success).toBe(false);
    if (parsed.success) return;
    const text = formatArgCorrection(parsed.error.issues, { options: 1, tags: "x", count: 1.5 });
    expect(text).toContain('"options" must be an object');
    expect(text).toContain('"tags" must be an array');
    expect(text).toContain('"count" must be an integer');
    expect(text).not.toContain("must be a int");

    const nested = z.object({ outer: z.object({ inner: z.string() }) }).safeParse({ outer: {} });
    expect(nested.success).toBe(false);
    if (!nested.success) expect(formatArgCorrection(nested.error.issues, { outer: {} })).toContain('missing required property "outer.inner"');
    expect(isAbsentAtPath({ a: undefined }, ["a"])).toBe(true);
    expect(isAbsentAtPath({ a: null }, ["a"])).toBe(false);
  });

  it("uses io:input JSON Schema and the narrow image data-URI boundary", () => {
    const shape = { limit: z.number().default(10), flag: z.coerce.boolean().optional() };
    const schema = zodShapeToJsonSchema(shape) as {
      type?: string;
      properties?: Record<string, Record<string, unknown>>;
    };
    expect(schema.type).toBe("object");
    expect(schema.properties?.limit?.default).toBe(10);
    expect(schema.properties?.flag?.type).toBe("boolean");

    expect(withDeprecation("desc", true)).toBe("desc\n\n[DEPRECATED]");
    expect(withDeprecation("desc", { since: "1", message: "use x" } as never)).toContain("[DEPRECATED]");
    expect(parseImageDataUri("data:image/png;base64,AAAA")).toEqual({ mimeType: "image/png", data: "AAAA" });
    expect(parseImageDataUri("data:text/plain;base64,AAAA")).toBeUndefined();
    expect(parseImageDataUri("https://example.test/a.png")).toBeUndefined();
  });

  it("pins the installed zod internal contract for the DSH schema mapper", () => {
    expect(() => verifyZodSchemaContract()).not.toThrow();
  });

  it("applies the shared correction format inside the DSH factory", async () => {
    const factory = new DshToolFactory();
    const tool = defineTool({
      description: "typed tool",
      args: { count: z.number().int(), options: z.object({}) },
      async execute() { return "ok"; },
    });
    const compiled = factory.compileAll({ typed: tool }) as Record<string, DshToolDefinition>;
    const exec = { signal: new AbortController().signal, callId: "c", deferContext: () => {}, concludeTurn: () => {} };
    const value = await compiled.typed.execute({ count: 1.5, options: 3 }, exec);
    expect(String(value)).toContain('"count" must be an integer');
    expect(String(value)).toContain('"options" must be an object');
  });
});
