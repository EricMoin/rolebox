/**
 * Bounded benchmark observations — evidence, not a transcript.
 *
 * This is the single schema used by the worker-result parser and the run-record
 * validator, so the child and the saved record cannot drift. Only ids, names,
 * enums, counts and booleans are stored: no model text, prompts, team goals,
 * graph node prompts, memory contents, loop summaries, function artifacts or
 * tool argument values.
 *
 * Version 1 records the minimal graph state (node id/status/outcome). Version 2
 * adds the compiled graph topology (node agent, edges, loop groups, terminal
 * outcomes, stop reason). Both versions stay readable; the collector always
 * emits version 2.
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
const graphStopReason = z.enum(["loop-exhausted", "progress-stalled", "unreachable-pending-node"]);

const commonSections = {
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
};

const observationV1Schema = z.object({
  version: z.literal(1),
  ...commonSections,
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
}).strict();

const observationV2Schema = z.object({
  version: z.literal(2),
  ...commonSections,
  graphs: z.array(z.object({
    id: label,
    phase: graphPhase,
    attempts: counter,
    loops: counter,
    nodes: z.array(z.object({
      id: label,
      agent: label,
      status: nodeStatus,
      outcome: label.optional(),
    }).strict()).max(64),
    edges: z.array(z.object({
      from: label,
      to: label,
      outcome: label,
    }).strict()).max(128),
    loopGroups: z.array(z.object({
      id: label,
      nodes: z.array(label).max(64),
      maxTraversals: counter,
      continuationOutcome: label,
      exitOutcome: label,
      traversals: counter,
    }).strict()).max(16),
    terminalOutcomes: z.array(z.object({
      node: label,
      outcome: label,
    }).strict()).max(64),
    stopReason: graphStopReason.optional(),
  }).strict()).max(32),
}).strict();

/**
 * Shared observation schema: exact v1 or v2 shape. A historical v1 record stays
 * readable; anything else (unknown version, extra/missing fields) is rejected.
 */
export const observationSchema = z.discriminatedUnion("version", [observationV1Schema, observationV2Schema]);

export type BenchmarkObservationsV1 = z.infer<typeof observationV1Schema>;
export type BenchmarkObservationsV2 = z.infer<typeof observationV2Schema>;
export type BenchmarkObservations = BenchmarkObservationsV1 | BenchmarkObservationsV2;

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
