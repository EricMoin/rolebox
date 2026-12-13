/**
 * Structural DSH tools contract types and compile-time guards.
 *
 * Verified against docs/dsh-plugin-contract.md §3.2-§3.5, §4.2 (tarball
 * citations: `dsh-tools/lib/types/index.d.ts:106-124` ToolDefinition register
 * input; `dsh-tools/lib/types/schema.d.ts:177-239` defineTool/DefineToolOptions;
 * `dsh-tools/lib/types/schema.d.ts:9-84` ParameterSchemaSpec/ValueSchemaSpec
 * DSL; `dsh-tools/lib/types/index.d.ts:97-108` ToolOutputDefinition.render;
 * `dsh-tools/lib/types/index.d.ts:196-220` ToolExecutionInput.signal).
 *
 * `@deepseek-ai/dsh-tools` types are mirrored structurally so this adapter
 * never gains a runtime (value) dependency on a host package.
 *
 * @module
 */

import type { DshContentBlock } from "../contract-types.ts";

// ── Structural dsh-tools types (loose mirrors of the verified DSL) ─────────

/** Annotation keywords shared by every author-facing value-schema node
 * (dsh-tools schema.d.ts:11-19). Non-validating. */
export interface DshValueSchemaAnnotations {
  description?: string;
  title?: string;
  default?: unknown;
  examples?: unknown;
}

/**
 * Author-facing value-schema DSL — a discriminated union mirroring the real
 * `ValueSchemaSpec` (dsh-tools schema.d.ts:20-72). Modelled as a union rather
 * than a flat bag of optional fields so the `object` variant's
 * `additionalProperties` is REQUIRED exactly as the harness declares it
 * (schema.d.ts:56-61) — a flat optional field let an object node omit the
 * openness that rc.6 mandates.
 */
export interface DshStringValueSchema extends DshValueSchemaAnnotations {
  type: "string";
  enum?: readonly string[];
  const?: string;
}
export interface DshNumberValueSchema extends DshValueSchemaAnnotations {
  type: "number";
  enum?: readonly number[];
  const?: number;
}
export interface DshIntegerValueSchema extends DshValueSchemaAnnotations {
  type: "integer";
  enum?: readonly number[];
  const?: number;
}
export interface DshBooleanValueSchema extends DshValueSchemaAnnotations {
  type: "boolean";
  enum?: readonly boolean[];
  const?: boolean;
}
export interface DshNullValueSchema extends DshValueSchemaAnnotations {
  type: "null";
  enum?: readonly null[];
  const?: null;
}
export interface DshArrayValueSchema extends DshValueSchemaAnnotations {
  type: "array";
  /** Item schema; absent accepts any JSON item. */
  items?: DshValueSchemaSpec;
}
export interface DshObjectValueSchema extends DshValueSchemaAnnotations {
  type: "object";
  /** Per-property schema. */
  properties?: DshParameterSchemaSpec;
  /** Object openness (`false` rejects undeclared keys) — REQUIRED (rc.6). */
  additionalProperties: boolean;
}
export interface DshJsonValueSchema extends DshValueSchemaAnnotations {
  type: "json";
}
export interface DshOneOfValueSchema extends DshValueSchemaAnnotations {
  /** Exact-one union; ≥2 branches. */
  oneOf: readonly DshValueSchemaSpec[];
}
/** One author-facing value-schema node for any lossless JSON value root. */
export type DshValueSchemaSpec =
  | DshStringValueSchema
  | DshNumberValueSchema
  | DshIntegerValueSchema
  | DshBooleanValueSchema
  | DshNullValueSchema
  | DshArrayValueSchema
  | DshObjectValueSchema
  | DshJsonValueSchema
  | DshOneOfValueSchema;

/**
 * One implicit parameter-root property: a value spec plus per-property
 * requiredness (dsh-tools schema.d.ts:74-76). Requiredness is NEVER a
 * top-level `required` array in the DSL.
 */
export type DshParameterPropertySpec = DshValueSchemaSpec & { required?: true };

/**
 * Tool parameter schema — an implicit open object root keyed by property
 * name (dsh-tools schema.d.ts:81-84). This is the INTERNAL author DSL the
 * zod mapper produces; it is NOT what `register()` consumes. Compile it to
 * `DshJsonSchema` with `dslParameterMapToJsonSchema()` first.
 */
export type DshParameterSchemaSpec = {
  [key: string]: DshParameterPropertySpec;
};

/**
 * Standard JSON Schema (the enforced raw subset, dsh-tools contract §3.3).
 * This is what `register()` stores, the LLM wire serializes, and Code Mode's
 * SDK renderers read. Annotation-only `{}` is the unconstrained-JSON form.
 */
export interface DshJsonSchema {
  type?: "string" | "number" | "integer" | "boolean" | "null" | "array" | "object";
  /** Property schemas for `type: "object"`. */
  properties?: Record<string, DshJsonSchema>;
  /** REQUIRED top-level array (never per-property) — lifted from the DSL. */
  required?: string[];
  /** Object openness for `type: "object"`. */
  additionalProperties?: boolean;
  /** Item schema for `type: "array"`; absent accepts any JSON item. */
  items?: DshJsonSchema;
  /** Exact-one union; ≥2 branches. */
  oneOf?: DshJsonSchema[];
  /** Allowed scalar values. */
  enum?: Array<string | number | boolean | null>;
  /** Single allowed scalar value. */
  const?: string | number | boolean | null;
  /** Annotation keywords (non-validating). */
  description?: string;
  title?: string;
  default?: unknown;
  examples?: unknown;
}

/**
 * Loose mirror of `ToolRunContext` — the second argument of `defineTool`'s
 * `execute`. Only the fields this adapter reads are typed; the dsh host
 * supplies the real object at runtime. rc.6 declares `callId`,
 * `deferContext`, and `concludeTurn` REQUIRED on the real `ToolRunContext`
 * (`dsh-tools/lib/types/index.d.ts:197,290,299`), so they are required here.
 */
export interface DshToolRunContext {
  /** REQUIRED caller-owned cancellation (contract §3.5). */
  signal: AbortSignal;
  /** REQUIRED provider-issued call id (`index.d.ts:197`). */
  callId: string;
  rootCallId?: string;
  toolSet?: unknown;
  /** The agent on whose behalf the call runs (scope routing key). */
  agent?: {
    id?: string;
    session?: { id?: string; header?: { cwd?: string } };
  };
  /** REQUIRED — defer context onto this call's result (`index.d.ts:290`). */
  deferContext(context: unknown): void;
  /** REQUIRED — mark the result terminal for the agent turn (`index.d.ts:299`). */
  concludeTurn(): void;
}

// ── Structural dsh presentation types (loose mirrors of presentation.ts) ────

/**
 * Loose mirror of the dsh `ToolCallKind` vocabulary
 * (`packages/core/tools/src/presentation.ts:15`) — the icon/treatment category
 * a pure `presentCall` projection may declare. `other` is the client default.
 */
export type DshToolCallKind =
  | "read"
  | "edit"
  | "delete"
  | "move"
  | "search"
  | "execute"
  | "fetch"
  | "other";

/**
 * Loose mirror of the dsh `GenericCallView` (`presentation.ts:53-75`): the
 * default pending-call card. Only the fields rolebox projects are modelled; the
 * dsh host owns the full `ToolCallView` union (`generic | terminal | diff`) and
 * a UI bridge switches on `card`.
 */
export interface DshGenericCallView {
  card: "generic";
  /** Always-visible short label describing THIS call. */
  title: string;
  /** Icon/treatment category (client default: `other`). */
  kind?: DshToolCallKind;
  /** Salient input for a detail view (not the full raw args object). */
  rawInput?: unknown;
  /** Follow-along file locations (a read's path + optional 1-based line). */
  locations?: Array<{ path: string; line?: number }>;
}
/** The pending-call render intent a tool may declare (generic arm only). */
export type DshToolCallView = DshGenericCallView;

/**
 * Loose mirror of the dsh `GenericResultView` (`presentation.ts:146-155`): the
 * completed-state card. Omitted fields keep the pending title and render the
 * raw result content.
 */
export interface DshGenericResultView {
  card: "generic";
  /** Replacement title for the completed call. */
  title?: string;
  /** UI-facing result content (harness ContentBlocks). */
  content?: DshContentBlock[];
}
/** The completed-state render intent a tool may declare (generic arm only). */
export type DshToolResultView = DshGenericResultView;

/**
 * The completed outcome handed to `presentResult` — the subset of the dsh
 * `ToolResult` (`index.ts:283-295`) rolebox reads: whether the call failed and
 * the durable `meta` payload projected by `output.presentationMeta`.
 */
export interface DshPresentResult {
  /** The final model-facing content (or the rendered error text on failure). */
  content: DshContentBlock[];
  /** Whether the call failed. */
  isError: boolean;
  /** The tool-private presentation payload projected by `output.presentationMeta`. */
  meta?: unknown;
}

/**
 * The register-ready definition: what `ctx.tools.register()` stores — the
 * structural mirror of the harness `ToolDefinition` register input
 * (`dsh-tools/lib/types/index.d.ts:106-124`), NOT `defineTool()` options.
 * `parameters` is already standard JSON Schema (`DshJsonSchema`) because
 * `register()` does NOT compile it, and `output.schema` is raw JSON Schema
 * (`DshJsonSchema`) for the same reason. The dsh plugin layer calls
 * `ctx.tools.register(compiled)` directly.
 *
 * The presentation/execution members (`presentCall`, `presentResult`,
 * `output.presentationMeta`, `timeoutMs`, `isConcurrencySafe`) are all OPTIONAL
 * and are emitted only for tools where rolebox has truthful data — see
 * `DSH_TOOL_PRESENTATION`. Their absence is the honest dsh generic fallback,
 * never a placeholder.
 */
export interface DshToolDefinition {
  name: string;
  description: string;
  parameters: DshJsonSchema;
  output: {
    schema: DshJsonSchema;
    render(args: unknown, value: unknown): DshContentBlock[];
    /**
     * Pure, replay-safe projection of the canonical ToolResult's own display
     * metadata into the durable `tool/result` `meta` payload
     * (`index.ts:210`). Computed only for top-level calls and MUST depend only
     * on `args` + `value`, so a session-log replay reconstructs identical meta.
     * Omitted when rolebox has no truthful display metadata for the tool.
     * A declared projector must return lossless JSON; null means no metadata.
     */
    presentationMeta?(args: unknown, value: unknown): unknown;
  };
  /**
   * Cooperative tool-call timeout budget in milliseconds (`index.ts:247`).
   * Omitted for every rolebox tool: the canonical contract carries no fixed,
   * tool-wide deadline, and the tools' per-call timeout arguments are not a
   * fixed cooperative budget — declaring one would kill legitimate long calls.
   */
  timeoutMs?: number;
  /**
   * Pure synchronous classifier for overlap with sibling calls (`index.ts:261`).
   * Declared only for rolebox tools whose body provably reads and mutates no
   * parent-owned state (see `DSH_TOOL_PRESENTATION`); omitted elsewhere.
   */
  isConcurrencySafe?(args: unknown): boolean;
  /**
   * Pending-state render intent, derived from `args` alone (`index.ts:271`).
   * Pure and side-effect-free — dsh may call it during live streaming AND a
   * session-log replay. Omitted when rolebox has no truthful call view.
   */
  presentCall?(args: unknown): DshToolCallView | undefined;
  /**
   * Completed-state render intent, from `args` and the durable result
   * (`index.ts:279`). Pure and side-effect-free for the same replay reason.
   * Omitted when rolebox has no truthful result view.
   */
  presentResult?(args: unknown, result: DshPresentResult): DshToolResultView | undefined;
  execute(args: Record<string, unknown>, exec: DshToolRunContext): Promise<unknown>;
}

// ── Compile-time contract guard ──────────────────────────────────────
// Erased at emit. `npm run typecheck` fails if any rc.6-required member is
// loosened to optional: the conditional resolves to `false`, which violates
// `_AllRequired`'s `readonly true[]` constraint. Mirrors the test-only
// assertion in tests/platform/adapters/dsh/tools/tool-factory.test.ts (tests are
// not part of the `tsc` include, so the guard lives here to actually gate the
// build).
type _IsRequired<T, K extends keyof T> = undefined extends T[K] ? false : true;
type _AllRequired<T extends readonly true[]> = T;
type _DshToolRunContextRequiredGuard = _AllRequired<
  [
    _IsRequired<DshToolRunContext, "signal">,
    _IsRequired<DshToolRunContext, "callId">,
    _IsRequired<DshToolRunContext, "deferContext">,
    _IsRequired<DshToolRunContext, "concludeTurn">,
  ]
>;
