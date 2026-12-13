/**
 * zod arguments → author DSL → register-ready raw JSON Schema for the DSH tool
 * factory.
 *
 * ── register-ready raw JSON Schema (parameters AND output.schema) ───────────
 * The dsh plugin registers each compiled tool via `ctx.tools.register(def)`
 * DIRECTLY — it does NOT wrap the definition in `defineTool()` (the adapter
 * MUST NOT value-import `@deepseek-ai/dsh-tools`; type-only imports erase at
 * build time). This is load-bearing: unlike `defineTool()`, `register()`
 * performs NO `parameters` compilation — verified at source, it only asserts
 * `output.schema` and then stores the definition object as-is (dsh-tools
 * lib/index.js:2755-2763). Only `defineTool()` (lib/index.js:836-845) compiles
 * the author DSL into raw JSON Schema via `parameterSchemaSpecToJsonSchema`.
 *
 * Therefore BOTH `parameters` and `output.schema` MUST already be standard
 * JSON Schema (the enforced raw subset, §3.3): object/array/string/number/
 * integer/boolean/null types, annotation-only `{}` = unconstrained JSON.
 * Downstream consumers read them as JSON Schema — the LLM request serializer
 * onto the wire, and Code Mode's SDK renderers (`jsonSchemaToTs`,
 * lib/index.js:1613/:2320). Emitting the author DSL here (per-property
 * `required:true` with no top-level `required` array) leaked onto the wire and
 * DeepSeek rejected the request with HTTP 400 "Invalid schema for function …".
 *
 * Consequently this module emits register-ready raw JSON Schema for
 * `parameters` by compiling its internal author-DSL mapping exactly as
 * `defineTool()` would (see `dslParameterMapToJsonSchema`).
 *
 * The zod args → DSL mapping is hand-rolled against the documented DSL subset
 * and verified against the installed zod@4 runtime: each zod node maps to the
 * closest DSL node (string/number/integer/boolean/null/array/object/json/oneOf
 * with per-property `required: true`, `description`, `enum`, `const`, `items`,
 * `additionalProperties`, and `default` annotations where expressible).
 * Unrepresentable zod constructs (tuple, intersection, date, lazy) degrade
 * to the `json` node (unconstrained lossless JSON) — documented, never
 * rejected.
 *
 * @module
 */

import { z } from "zod";
import type {
  DshJsonSchema,
  DshObjectValueSchema,
  DshParameterSchemaSpec,
  DshValueSchemaAnnotations,
  DshValueSchemaSpec,
} from "./tool-types.ts";

/** Minimal structural view of zod's internal `_def` (verified on zod@4.1.8). */
interface ZodDef {
  type?: string;
  innerType?: z.ZodTypeAny;
  defaultValue?: unknown;
  entries?: Record<string, unknown>;
  options?: z.ZodTypeAny[];
  element?: z.ZodTypeAny;
  shape?: Record<string, z.ZodTypeAny>;
  values?: unknown[];
  out?: z.ZodTypeAny;
  checks?: Array<{ isInt?: boolean; format?: string }>;
}

function defOf(schema: z.ZodTypeAny): ZodDef {
  return (schema as unknown as { _def?: ZodDef })._def ?? {};
}

let zodSchemaContractVerified = false;

/**
 * Runtime guard for the private zod `_def` structural contract this mapper
 * reads. The mapping tests are the primary contract; this assertion makes a
 * future zod upgrade that changes the internal shape fail loudly at compile
 * time instead of silently degrading every schema to `{ type: "json" }`.
 */
export function verifyZodSchemaContract(): void {
  if (zodSchemaContractVerified) return;
  const stringDef = defOf(z.string());
  const numberDef = defOf(z.number());
  const optionalDef = defOf(z.string().optional());
  const objectDef = defOf(z.object({ value: z.string() }));
  const arrayDef = defOf(z.array(z.string()));
  if (
    stringDef.type !== "string" ||
    numberDef.type !== "number" ||
    optionalDef.type !== "optional" ||
    optionalDef.innerType === undefined ||
    objectDef.type !== "object" ||
    typeof objectDef.shape !== "object" ||
    arrayDef.type !== "array" ||
    arrayDef.element === undefined
  ) {
    throw new Error(
      "DshToolFactory requires zod's structural _def contract; the installed zod version is incompatible with the schema mapper",
    );
  }
  zodSchemaContractVerified = true;
}

/** Coerce any zod instance (incl. internal `$ZodType` from ZodRawShape) to
 * the public `ZodTypeAny` surface this mapper reads. */
function asZodType(schema: unknown): z.ZodTypeAny {
  return schema as z.ZodTypeAny;
}

/** Whether a value is lossless JSON (safe as a `default` annotation). */
function isLosslessJson(v: unknown): boolean {
  return (
    v === null ||
    typeof v === "string" ||
    typeof v === "boolean" ||
    (typeof v === "number" && Number.isFinite(v))
  );
}

/**
 * Merge a wrapper node's annotations over its inner mapping. zod stores
 * `.describe()` on the exact wrapper it was called on, so neither side may be
 * discarded; an outer description wins when both layers carry one.
 */
function mergeAnnotations(
  node: DshValueSchemaSpec,
  ann: DshValueSchemaAnnotations,
): DshValueSchemaSpec {
  return ann.description === undefined ? node : { ...node, description: ann.description };
}

/**
 * Map one zod schema to the closest dsh value-schema DSL node.
 * Lossy constructs degrade to `{ type: "json" }` (documented, never rejected).
 */
function zodToDsh(schema: unknown): DshValueSchemaSpec {
  const node = asZodType(schema);
  const def = defOf(node);
  const type = def.type;

  // Annotation: description rides any node; default rides the DSL annotation.
  const ann: DshValueSchemaAnnotations = {};
  if (typeof node.description === "string") {
    ann.description = node.description;
  }

  switch (type) {
    case "optional":
      // zod attaches `.describe()` to whichever wrapper it was called on, so
      // the outer wrapper's annotation must merge over the inner mapping.
      return mergeAnnotations(zodToDsh(def.innerType), ann);
    case "default": {
      const inner = zodToDsh(def.innerType);
      if (isLosslessJson(def.defaultValue)) inner.default = def.defaultValue;
      return mergeAnnotations(inner, ann);
    }
    case "nullable":
      return { ...ann, oneOf: [zodToDsh(def.innerType), { type: "null" }] };
    case "string": {
      const entries = def.entries;
      if (entries && typeof entries === "object") {
        const vals = Object.values(entries).filter((v): v is string => typeof v === "string");
        if (vals.length > 0) return { ...ann, type: "string", enum: vals };
      }
      return { ...ann, type: "string" };
    }
    case "enum": {
      const vals = Object.values(def.entries ?? {});
      const allString = vals.every((v) => typeof v === "string");
      return allString
        ? { ...ann, type: "string", enum: vals as string[] }
        : { ...ann, type: "json" };
    }
    case "number": {
      const isInt =
        (node as unknown as { isInt?: boolean }).isInt === true ||
        def.checks?.some((c) => c.isInt === true || c.format === "safeint") === true;
      return isInt ? { ...ann, type: "integer" } : { ...ann, type: "number" };
    }
    case "boolean":
      return { ...ann, type: "boolean" };
    case "null":
      return { ...ann, type: "null" };
    case "literal": {
      const v = def.values?.[0];
      if (typeof v === "string") return { ...ann, type: "string", const: v };
      if (typeof v === "number")
        return Number.isInteger(v)
          ? { ...ann, type: "integer", const: v }
          : { ...ann, type: "number", const: v };
      if (typeof v === "boolean") return { ...ann, type: "boolean", const: v };
      if (v === null) return { ...ann, type: "null", const: null };
      return { ...ann, type: "json" };
    }
    case "array": {
      const items = def.element ? zodToDsh(def.element) : undefined;
      return items ? { ...ann, type: "array", items } : { ...ann, type: "array" };
    }
    case "object": {
      const properties: DshParameterSchemaSpec = {};
      for (const [key, child] of Object.entries(def.shape ?? {})) {
        const childNode = asZodType(child);
        const mapped = zodToDsh(child);
        // Per-property requiredness: optional/default wrappers are optional.
        properties[key] = childNode.isOptional()
          ? mapped
          : { ...mapped, required: true as const };
      }
      return { ...ann, type: "object", properties, additionalProperties: false };
    }
    case "record":
      // z.record → open object; the DSL cannot express a value-type for
      // additionalProperties (boolean only), so the record value schema is
      // dropped by design.
      return { ...ann, type: "object", additionalProperties: true };
    case "union": {
      const options = def.options ?? [];
      if (options.length >= 2) {
        return { ...ann, oneOf: options.map((o) => zodToDsh(o)) };
      }
      return options[0] ? zodToDsh(options[0]) : { ...ann, type: "json" };
    }
    case "pipe":
      // preprocess/transform — declare the output (validated) schema.
      return def.out ? zodToDsh(def.out) : { ...ann, type: "json" };
    case "any":
    case "unknown":
    case "tuple":
    case "intersection":
    case "lazy":
    case "date":
    case "undefined":
    default:
      // Unrepresentable in the DSL subset → unconstrained lossless JSON.
      return { ...ann, type: "json" };
  }
}

/**
 * Map a zod args shape (ZodRawShape) to the DSL parameter map.
 *
 * Internal cross-module helper shared with `tool-factory.ts` (not re-exported
 * from the tool-factory public facade).
 */
export function zodShapeToDsh(shape: z.ZodRawShape): DshParameterSchemaSpec {
  verifyZodSchemaContract();
  const parameters: DshParameterSchemaSpec = {};
  for (const [key, schema] of Object.entries(shape)) {
    const mapped = zodToDsh(schema);
    // Per-property requiredness at the implicit open-object root: optional /
    // default wrappers are optional, everything else is required.
    parameters[key] = asZodType(schema).isOptional()
      ? mapped
      : { ...mapped, required: true as const };
  }
  return parameters;
}

// ── Author DSL → register-ready raw JSON Schema ──────────────────────────────

/**
 * Compile one author-DSL value node to raw JSON Schema, mirroring
 * `defineTool()`'s internal compiler (dsh-tools lib/index.js:769-793). The
 * author `json` node (and any untyped node) becomes the annotation-only `{}`.
 */
function dslValueToJsonSchema(node: DshValueSchemaSpec): DshJsonSchema {
  const ann = jsonAnnotations(node);

  if ("oneOf" in node) {
    return { ...ann, oneOf: node.oneOf.map((branch) => dslValueToJsonSchema(branch)) };
  }

  switch (node.type) {
    case "string":
    case "number":
    case "integer":
    case "boolean":
    case "null": {
      const out: DshJsonSchema = { ...ann, type: node.type };
      if (node.enum !== undefined) out.enum = [...node.enum];
      if (node.const !== undefined) out.const = node.const;
      return out;
    }
    case "array": {
      const out: DshJsonSchema = { ...ann, type: "array" };
      if (node.items !== undefined) out.items = dslValueToJsonSchema(node.items);
      return out;
    }
    case "object":
      return dslObjectToJsonSchema(node, ann);
    case "json":
    default:
      return ann;
  }
}

/** Copy the annotation keywords shared by every raw value node. */
function jsonAnnotations(node: DshValueSchemaSpec): DshJsonSchema {
  const out: DshJsonSchema = {};
  if (node.description !== undefined) out.description = node.description;
  if (node.title !== undefined) out.title = node.title;
  if (node.default !== undefined) out.default = node.default;
  if (node.examples !== undefined) out.examples = node.examples;
  return out;
}

/**
 * Compile one author-DSL property map (object `properties` or the implicit
 * parameter root) to raw `{ properties, required }`, lifting per-property
 * `required: true` into the top-level array (dsh-tools lib/index.js:600-646).
 */
function dslPropertiesToRaw(spec: DshParameterSchemaSpec): {
  properties: Record<string, DshJsonSchema>;
  required: string[];
} {
  const properties: Record<string, DshJsonSchema> = {};
  const required: string[] = [];
  for (const [key, prop] of Object.entries(spec)) {
    const { required: req, ...valueNode } = prop;
    properties[key] = dslValueToJsonSchema(valueNode as DshValueSchemaSpec);
    if (req === true) required.push(key);
  }
  return { properties, required };
}

/** Compile an author-DSL `object` node to raw JSON Schema. */
function dslObjectToJsonSchema(node: DshObjectValueSchema, ann: DshJsonSchema): DshJsonSchema {
  const out: DshJsonSchema = {
    ...ann,
    type: "object",
    additionalProperties: node.additionalProperties,
  };
  if (node.properties !== undefined) {
    const { properties, required } = dslPropertiesToRaw(node.properties);
    out.properties = properties;
    if (required.length > 0) out.required = required;
  }
  return out;
}

/**
 * Compile the implicit parameter root (a per-property author-DSL map) to the
 * object-rooted raw JSON Schema `register()` stores.
 */
export function dslParameterMapToJsonSchema(spec: DshParameterSchemaSpec): DshJsonSchema {
  const { properties, required } = dslPropertiesToRaw(spec);
  const out: DshJsonSchema = { type: "object", properties };
  if (required.length > 0) out.required = required;
  return out;
}
