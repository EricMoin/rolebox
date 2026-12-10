/**
 * Shared helpers for the host tool factories (DSH, Codex, Pi).
 *
 * These behaviors are part of the model-visible contract and must not drift
 * between harnesses:
 * - deprecation notice wording;
 * - zod validation correction wording (including article/`int` normalization);
 * - zod shape → JSON Schema conversion (`io: "input"`, top-level object);
 * - base64 image data-URI boundary for inline tool-result images.
 *
 * Host-specific concerns (DSH's author-DSL subset, Pi/Codex result envelopes,
 * canonical context fallbacks) stay in the individual factories.
 */

import { z, toJSONSchema } from "zod";
import type { CanonicalToolDef } from "./types.ts";

/** Append the canonical deprecation notice to a tool description. */
export function withDeprecation(
  description: string,
  deprecated: CanonicalToolDef["deprecated"],
): string {
  if (!deprecated) return description;
  if (deprecated === true) return `${description}\n\n[DEPRECATED]`;
  return `${description}\n\n[DEPRECATED] ${deprecated.message}`;
}

/**
 * Whether the value addressed by a zod issue path is ABSENT from the raw
 * incoming args (as opposed to present-but-invalid). An explicit `undefined`
 * at the leaf counts as absent, matching zod's missing-value semantics.
 */
export function isAbsentAtPath(input: unknown, path: readonly PropertyKey[]): boolean {
  let cursor: unknown = input;
  for (const segment of path) {
    if (cursor === null || typeof cursor !== "object") return true;
    const record = cursor as Record<PropertyKey, unknown>;
    if (!(segment in record)) return true;
    cursor = record[segment];
  }
  return cursor === undefined;
}

/**
 * The model-facing type phrase for the expected-type token zod reports: the
 * right article plus a readable noun ("an object", "an array", "an integer" —
 * zod names the integer token "int").
 */
export function expectedTypePhrase(expected: string): string {
  const word = expected === "int" ? "integer" : expected;
  return `${/^[aeiou]/i.test(word) ? "an" : "a"} ${word}`;
}

/**
 * Render a zod validation failure as a model-facing correction STRING in the
 * shared host style, e.g.
 *   invalid arguments: missing required property "objective"
 *   invalid arguments: "text" must be a string
 */
export function formatArgCorrection(
  issues: readonly z.core.$ZodIssue[],
  input: unknown,
): string {
  const clauses: string[] = [];
  for (const issue of issues) {
    if (issue.code === "unrecognized_keys") {
      for (const key of issue.keys) clauses.push(`unrecognized property "${key}"`);
      continue;
    }
    const path = issue.path.length > 0 ? issue.path.join(".") : "(root)";
    if (isAbsentAtPath(input, issue.path)) {
      clauses.push(`missing required property "${path}"`);
      continue;
    }
    if (issue.code === "invalid_type") {
      clauses.push(`"${path}" must be ${expectedTypePhrase(issue.expected)}`);
      continue;
    }
    clauses.push(`"${path}" ${issue.message}`);
  }
  return `invalid arguments: ${clauses.join("; ")}`;
}

/**
 * Convert a ZodRawShape to a JSON Schema object using zod's built-in
 * `toJSONSchema` utility in `io: "input"` mode so defaults and coercions are
 * described as the caller must send them. The top-level `type` is forced to
 * `"object"`.
 */
export function zodShapeToJsonSchema(shape: z.ZodRawShape): Record<string, unknown> {
  const schema = toJSONSchema(z.object(shape), { io: "input" }) as Record<string, unknown>;
  return { ...schema, type: "object" };
}

/** Base64 image data URI, `data:<image/*>;base64,<payload>`. */
const IMAGE_DATA_URI = /^data:(image\/[^;,]+);base64,([A-Za-z0-9+/=]+)$/;

/** Parse a base64 image data URI into its media type and payload, or undefined. */
export function parseImageDataUri(url: unknown): { data: string; mimeType: string } | undefined {
  if (typeof url !== "string") return undefined;
  const match = IMAGE_DATA_URI.exec(url);
  if (!match) return undefined;
  return { data: match[2], mimeType: match[1] };
}
