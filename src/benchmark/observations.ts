/**
 * Bounded benchmark observations — evidence, not a transcript.
 *
 * This is the single schema used by the worker-result parser and the run-record
 * validator, so the child and the saved record cannot drift. Only ids, names,
 * enums, counts and booleans are stored: no model text, prompts, team goals,
 * graph node prompts, memory contents, loop summaries, function artifacts or
 * tool argument values.
 */

import { z } from "zod";

const label = z.string().max(200);
const counter = z.number().int().nonnegative();
const reservedKeys = new Set(["__proto__", "constructor", "prototype"]);

function noReservedKeys(value: Record<string, unknown>): boolean {
  return !Object.keys(value).some((key) => reservedKeys.has(key));
}

/**
 * Scan the raw input before zod normalizes it: `.record()` drops a `__proto__`
 * own key instead of surfacing it to the refine, which would silently accept
 * the value rather than reject it.
 */
function hasReservedKey(value: unknown, depth = 0): boolean {
  if (depth > 8 || value === null || typeof value !== "object") return false;
  if (Array.isArray(value)) return value.some((item) => hasReservedKey(item, depth + 1));
  return Object.keys(value).some((key) => reservedKeys.has(key)
    || hasReservedKey((value as Record<string, unknown>)[key], depth + 1));
}

function boundedRecord<T extends z.ZodTypeAny>(value: T, maximum: number) {
  return z.record(z.string().max(200), value)
    .refine((record) => Object.keys(record).length <= maximum, `exceeds ${maximum} entries`)
    .refine(noReservedKeys, "contains a reserved key");
}

const loopPhase = z.enum([
  "activating", "dispatching", "awaiting_worker", "summarizing", "finalizing",
  "complete", "cancelled", "interrupted", "error",
]);

const graphPhase = z.enum(["ready", "executing", "complete", "stopped"]);
const nodeStatus = z.enum(["pending", "dispatched", "settled"]);
const functionPhase = z.enum(["active", "gated", "complete"]);

const observationSchema = z.object({
  version: z.literal(1),
  turns: z.object({ count: counter, completed: counter }).strict(),
  tools: z.object({
    total: counter,
    errors: counter,
    byName: boundedRecord(counter, 129),
  }).strict(),
  team: z.object({
    reported: z.boolean(),
    teams: counter,
    members: counter,
    peerSessions: counter,
    events: counter,
    peerMessages: counter,
    turns: counter,
    deliveries: counter,
    errors: counter,
  }).strict(),
  graphs: z.array(z.object({
    id: label,
    phase: graphPhase,
    attempts: counter,
    loops: counter,
    nodes: z.array(z.object({
      id: label,
      status: nodeStatus,
      outcome: label.optional(),
    }).strict()).max(64),
  }).strict()).max(32),
  loops: z.array(z.object({
    phase: loopPhase,
    agent: label,
    total: counter,
    current: counter,
    rounds: counter,
    failed: z.boolean(),
  }).strict()).max(32),
  memory: z.object({
    available: z.boolean(),
    total: counter,
    byScope: boundedRecord(counter, 32),
  }).strict(),
  functions: z.object({
    active: z.array(label).max(64),
    sessions: counter,
    states: boundedRecord(z.object({
      phase: functionPhase,
      turn: counter,
      evidence: z.array(label).max(32),
      tools: z.array(label).max(64),
    }).strict(), 64),
  }).strict(),
  hooks: boundedRecord(z.object({
    roleId: label,
    events: z.array(label).max(16),
    invocations: counter,
    failures: counter,
  }).strict(), 64),
  subagents: z.object({
    sessions: counter,
    graphNodes: counter,
    teamMembers: counter,
  }).strict(),
  skills: z.object({ loaded: z.array(label).max(64) }).strict(),
  references: z.object({ loaded: z.array(label).max(64) }).strict(),
  /**
   * Interaction evidence, present only when the suite configures a responder.
   * Counts and ids only: never a question string, answer or model text.
   */
  interactions: z.object({
    responder: z.enum(["script", "simulator"]),
    asks: counter,
    answered: counter,
    aborted: counter,
    timedOut: counter,
    cancelled: counter,
    unmatched: counter,
    invalid: counter,
    infraError: counter,
    simulator: z.object({
      role: label.nullable(),
      preset: label.nullable(),
      roleVerified: z.boolean(),
      presetVerified: z.boolean(),
      inputTokens: counter.nullable(),
      outputTokens: counter.nullable(),
    }).strict().optional(),
  }).strict().optional(),
}).strict();

export type BenchmarkObservations = z.infer<typeof observationSchema>;

/**
 * Record-level schema. Reserved keys are rejected on the raw input before zod
 * normalizes the object: `.record()` drops a `__proto__` own key instead of
 * surfacing it to the per-record refine.
 */
export const benchmarkObservationsSchema: z.ZodType<BenchmarkObservations> = z.unknown()
  .superRefine((value, ctx) => {
    if (hasReservedKey(value)) {
      ctx.addIssue({ code: "custom", message: "Observations contain a reserved record key" });
    }
  })
  .pipe(observationSchema);

/** Parse untrusted observation evidence, returning `undefined` when invalid. */
export function parseBenchmarkObservations(value: unknown): BenchmarkObservations | undefined {
  const parsed = benchmarkObservationsSchema.safeParse(value);
  return parsed.success ? parsed.data : undefined;
}
