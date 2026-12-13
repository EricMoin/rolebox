/**
 * Shared structural DSH contract types used across adapter areas.
 *
 * These mirrors keep the adapter free of any runtime dependency on a host SDK:
 * the dsh surface is consumed structurally (duck typing) against the shapes
 * verified in docs/dsh-plugin-contract.md, so unit tests can inject fake
 * doubles. Types live here when more than one adapter area (roles, tools,
 * session, execution) consumes them; area-specific contracts stay in their own
 * module and re-export any shared type they historically exposed.
 *
 * @module
 */

// ── Structural dsh content blocks (docs/dsh-plugin-contract.md §3.4) ────────

/**
 * Structural mirror of the dsh-llm `ContentBlock` union (§3.4;
 * `dsh-llm/lib/types/types.d.ts:39-89`): text, reasoning, image, tool-call,
 * and tool-result. ONE loose structural declaration shared by the subagent
 * registrar (prompt/output), the session adapter (message content), and the
 * tool factory (render output) — the real `ContentBlockMap` is
 * merge-extensible, so unknown members and extra fields are preserved by the
 * index signature and rolebox reads only the members it maps.
 */
export interface DshContentBlock {
  readonly type: string;
  /** `text` / `reasoning` payload. */
  readonly text?: string;
  /** Block id (`tool-call`). */
  readonly id?: string;
  /** Tool name (`tool-call`). */
  readonly name?: string;
  /**
   * Raw JSON string as produced by the model for a `tool-call`
   * (`dsh-llm/lib/types/types.d.ts:59-66`); parsed by the session adapter.
   * Absent for non-tool-call blocks.
   */
  readonly arguments?: string;
  /** Correlates a `tool-result` with its `tool-call`. */
  readonly toolCallId?: string;
  /** Nested blocks (`tool-result` content). */
  readonly content?: unknown;
  /** Whether a `tool-result` is an error. */
  readonly isError?: boolean;
  readonly [key: string]: unknown;
}
