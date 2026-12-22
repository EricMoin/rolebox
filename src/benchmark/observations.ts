/**
 * Bounded benchmark observations — evidence, not a transcript.
 *
 * This is the single current schema used by the worker-result parser and the
 * run-record validator, so the child and the saved record cannot drift. Only
 * ids, names, enums, counts and booleans are stored: no model text, prompts,
 * team goals, graph node prompts, memory contents, loop summaries, function
 * artifacts or tool argument values.
 *
 * `version: 3` is a literal schema identifier for this one schema, not a
 * compatibility axis: records with another version, unknown fields or missing
 * sections are rejected. The tree records the compiled graph topology (node
 * agent, edges, loop groups, terminal outcomes, stop reason, optional origin),
 * bounded session lineage/attribution, per-agent file activity events,
 * optional bounded asset-load attempt events and trace source/total metadata.
 * Asset fields are additive optionals: a tree without them parses to the exact
 * same shape.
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
const nodeStatus = z.enum(["pending", "dispatched", "settled", "cancelled"]);
const functionPhase = z.enum(["active", "gated", "complete"]);
const graphStopReason = z.enum(["loop-exhausted", "progress-stalled", "unreachable-pending-node", "control-stopped"]);
const observationRelation = z.enum(["primary", "descendant", "other", "unknown"]);
const sessionRelation = z.enum(["primary", "descendant", "other"]);
const roleSource = z.enum(["primary-role", "graph-node", "team-member", "role-catalog", "active-role", "unknown"]);
const agentSource = z.enum(["primary-role", "graph-node", "subagent-provider", "team-member", "active-role", "unknown"]);
const lineageSource = z.enum(["primary", "subagent-start", "session-header", "graph-origin", "unknown"]);
const fileOp = z.enum(["read", "write", "delete", "other"]);
const fileResult = z.enum(["ok", "error", "unknown"]);
const readClass = z.enum(["first", "repeat", "changed"]);
const assetKind = z.enum(["skill", "reference"]);
const assetLoader = z.enum([
  "native-skill", "role-skill", "role-reference",
  "native-skill-invocation", "unknown",
]);
const assetError = z.enum([
  "not-found", "unreadable", "no-roles", "no-active-role", "denied",
  "invalid-name", "invalid-arguments", "cancelled", "unavailable",
  "invalid-output", "tool-error", "unknown",
]);

const assetEvent = z.object({
  seq: counter,
  at: counter,
  actor: z.object({
    session: label,
    roleId: label.nullable(),
    agent: label.nullable(),
    relation: observationRelation,
  }).strict(),
  graph: z.object({
    graph: label,
    node: label,
    attempt: label,
  }).strict().optional(),
  tool: label,
  loader: assetLoader,
  kind: assetKind,
  name: label,
  success: z.boolean(),
  error: assetError.optional(),
  turn: counter.optional(),
  step: counter.optional(),
  callSeq: counter.optional(),
  sessionSeq: counter.optional(),
  beforeFirstWrite: z.boolean().optional(),
  beforeFirstWriteInTurn: z.boolean().optional(),
  beforeFirstGraphDeclare: z.boolean().optional(),
}).strict();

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

const traceFileCounts = {
  reads: counter,
  writes: counter,
  deletes: counter,
  repeatedReads: counter,
  changedReads: counter,
  freshReads: counter,
  independentReads: counter,
  finalReads: counter,
  errors: counter,
} as const;

export const observationSchema = z.object({
  version: z.literal(3),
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
    origin: z.object({
      session: label,
      agent: label.optional(),
      relation: observationRelation,
    }).strict().optional(),
  }).strict()).max(32),
  sessions: z.array(z.object({
    session: label,
    parent: label.nullable(),
    primary: z.boolean(),
    kind: z.enum(["primary", "subagent", "other"]),
    relation: sessionRelation,
    roleId: label.nullable(),
    roleSource,
    agent: label.nullable(),
    agentSource,
    lineageSource,
    graph: z.object({
      graph: label,
      node: label,
      attempt: label,
    }).strict().optional(),
    tools: z.object({
      total: counter,
      errors: counter,
      byName: boundedRecord(counter, 32),
      activity: z.object({
        requests: counter, schemaChars: counter, systemChars: counter, inputChars: counter, outputChars: counter,
        repeatedReads: counter, repeatedChars: counter, repeatedFailures: counter,
        browserLaunches: counter, browserReuses: counter, terminal: boundedRecord(counter, 7),
        cacheReadTokens: counter, metered: counter,
        samples: z.array(z.object({
          name: label, images: counter, request: counter, durationMs: counter.optional(), input: counter, output: counter,
          repeat: z.boolean(), visible: z.enum(["initial", "later", "absent", "unknown"]),
          status: z.enum(["ok", "error", "denied", "unavailable", "missing", "timeout"]),
        }).strict()).max(16),
      }).strict().optional(),
    }).strict(),
    files: z.object(traceFileCounts).strict(),
    assets: z.object({
      skills: z.object({ ok: counter, failed: counter }).strict(),
      references: z.object({ ok: counter, failed: counter }).strict(),
      beforeFirstWrite: counter,
      beforeFirstWriteInTurn: counter,
      beforeFirstGraphDeclare: counter,
    }).strict().optional(),
  }).strict()).max(64),
  fileEvents: z.array(z.object({
    seq: counter,
    at: counter,
    actor: z.object({
      session: label,
      roleId: label.nullable(),
      agent: label.nullable(),
      relation: observationRelation,
    }).strict(),
    tool: label,
    op: fileOp,
    workspace: z.boolean(),
    path: label,
    version: label.nullable(),
    exists: z.boolean(),
    result: fileResult,
    readClass: readClass.optional(),
    fresh: z.boolean().optional(),
    independent: z.boolean().optional(),
    final: z.boolean().optional(),
    lastMutation: z.object({
      seq: counter,
      session: label,
      roleId: label.nullable(),
      agent: label.nullable(),
      op: z.enum(["write", "delete"]),
      version: label.nullable(),
    }).strict().optional(),
  }).strict()).max(256),
  assetEvents: z.array(assetEvent).max(256).optional(),
  trace: z.object({
    sources: z.object({
      fsObserved: z.boolean(),
      subagentStart: z.boolean(),
      sessionCreated: z.boolean(),
      graphOrigin: z.boolean(),
      assetEvents: z.boolean().optional(),
    }).strict(),
    sessions: z.object({ total: counter, stored: counter }).strict(),
    fileEvents: z.object({ total: counter, stored: counter }).strict(),
    assetEvents: z.object({ total: counter, stored: counter }).strict().optional(),
  }).strict(),
}).strict();

/** Current observation schema; any other version or shape is rejected. */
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
