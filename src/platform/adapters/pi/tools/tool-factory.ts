/**
 * Pi tool factory adapter — implements IToolFactory by compiling
 * canonical tool definitions into Pi's native tool format.
 *
 * Pi's registerTool format (from its ExtensionAPI):
 *   pi.registerTool({
 *     name, label, description,
 *     parameters: TypeBox schema (JSON Schema compatible),
 *     execute(toolCallId, params, signal, onUpdate, ctx) { ... }
 *   })
 *
 * Since @earendil-works/pi-coding-agent is an optional peer dependency,
 * this adapter uses loose typing (no direct import from Pi).
 */

import { z } from "zod";
import type { IToolFactory } from "../../../ports/tool-factory.ts";
import { zodShapeToJsonSchema } from "../../../tool-factory-helpers.ts";
import {
  imageAttachmentBlocks,
  type ToolResultContentBlock,
} from "../../shared/tool-result-content.ts";
import type { CanonicalHostToolCall, CanonicalToolDef, CanonicalToolContext, ToolResult } from "../../../types.ts";
import { interceptToolBefore } from "./tool-interceptor.ts";
import type { ToolInterceptorHooks } from "./tool-interceptor.ts";
import { MEMORY_TOOL_NAMES } from "../../../../memory/tool-policy.ts";
import { extensionNonEmptyString, extensionSessionId, isExtensionRecord } from "../extension-api.ts";

// ── Helpers ──────────────────────────────────────────────────────────────────

/**
 * Convert a kebab-case, snake_case, or camelCase name to Title Case for the label.
 */
function toLabel(name: string): string {
  return name
    .replace(/[-_]/g, " ")
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .replace(/\b\w/g, (c) => c.toUpperCase());
}

/**
 * Map a canonical ToolResult to Pi's { content, details } format.
 * Canonical results can be either a plain string or a structured object
 * with output, metadata, and attachments.
 *
 * Pi's model-facing content-block vocabulary
 * (`@earendil-works/pi-ai/dist/types.d.ts:256-260`) is the shared
 * text-plus-base64-image union: `data` is the bare base64 payload — Pi adds
 * the data-URI header itself from `mimeType`. Image attachment conversion uses
 * the shared Pi/Codex boundary (`shared/tool-result-content.ts`): only a
 * `type: "file"` attachment whose `mime` starts with `image/` AND whose `url`
 * is a base64 `data:` URI becomes an `image` block AFTER the text block. Every
 * other attachment — PDFs included, which keep arriving as their existing text
 * line — and every malformed data URI is skipped silently. `metadata` never
 * rides the text; it stays in `details`.
 */
export function toPiResult(
  result: ToolResult,
): { content: ToolResultContentBlock[]; details: Record<string, unknown> } {
  if (typeof result === "string") {
    return { content: [{ type: "text", text: result }], details: {} };
  }
  const content: ToolResultContentBlock[] = [
    { type: "text", text: result.output },
    ...imageAttachmentBlocks(result.attachments),
  ];
  return { content, details: result.metadata ?? {} };
}

/**
 * Construct a CanonicalToolContext from Pi's tool execute parameters.
 *
 * Pi passes these parameters to every tool execute callback:
 *   - toolCallId: unique identifier for this invocation
 *   - signal: AbortSignal for cancellation
 *   - onUpdate: progress-reporting callback
 *   - ctx: platform context object (session, directory, utility methods)
 *
 * Since Pi's context shape is not imported (optional peer dep), we extract
 * fields by convention and provide sensible fallbacks.
 */
/**
 * Resolve a STABLE session id from Pi's tool-execute context.
 *
 * Pi's extension context (`createContext()`) exposes no direct
 * `sessionID`/`sessionId` field — it carries `sessionManager` (a
 * SessionManager instance whose `sessionId` is stable for the whole
 * session). Falling back to `toolCallId` is a LAST RESORT because a
 * fresh toolCallId is minted per invocation, which would make every
 * call look like a different session (breaking owner-scoped state such
 * as interactive terminal sessions).
 */
function firstNonEmptyString(...values: unknown[]): string | undefined {
  for (const value of values) {
    if (typeof value === "string" && value.length > 0) return value;
  }
  return undefined;
}

function extractPiSessionId(c: Record<string, unknown>, toolCallId: string): string {
  const direct =
    extensionNonEmptyString(c, "sessionID") ??
    extensionNonEmptyString(c, "session_id") ??
    extensionNonEmptyString(c, "sessionId");
  if (direct !== undefined) return direct;
  const fromSessionManager = extensionSessionId({ sessionManager: c.sessionManager });
  if (fromSessionManager !== undefined) return fromSessionManager;
  const propertyId = extensionNonEmptyString(c.sessionManager, "sessionId");
  if (propertyId !== undefined) return propertyId;
  return toolCallId;
}

/** A never-aborting signal used when the host passes no `signal`. */
const NEVER_ABORTED_SIGNAL = new AbortController().signal;

/**
 * Normalize the outcome `ctx.executeTool()` resolves to.
 *
 * Pi's nested-call contract is that the promise NEVER rejects for tool
 * failures: unknown tools, validation errors, blocked calls and thrown errors
 * come back as an outcome with `isError: true` (and often `result.isError`).
 * The worker broker needs the plain content/details/error shape so its
 * formatting preserves text, images, structured details and failure state
 * instead of serializing the host envelope.
 */
export function normalizePiHostToolOutcome(outcome: unknown): Record<string, unknown> {
  const envelope = isExtensionRecord(outcome) ? outcome : {};
  const result = isExtensionRecord(envelope.result) ? envelope.result : envelope;
  const rawContent = result.content;
  const content = Array.isArray(rawContent)
    ? rawContent
    : typeof rawContent === "string"
      ? [{ type: "text", text: rawContent }]
      : [];
  const isError = envelope.isError === true || result.isError === true;
  return {
    content,
    ...("details" in result ? { details: result.details } : {}),
    ...("structuredContent" in result ? { structuredContent: result.structuredContent } : {}),
    isError,
    ...(typeof envelope.durationMs === "number" ? { durationMs: envelope.durationMs } : {}),
  };
}

function piHostToolCall(executeTool: unknown, ctx: Record<string, unknown>): CanonicalHostToolCall | undefined {
  if (typeof executeTool !== "function") return undefined;
  return async (name, args, options) => normalizePiHostToolOutcome(
    await (executeTool as (
      toolName: string,
      toolArgs: unknown,
      callOptions?: { signal?: AbortSignal },
    ) => Promise<unknown>).call(
      ctx,
      name,
      args,
      options?.signal === undefined ? {} : { signal: options.signal },
    ),
  );
}

function toCanonicalContext(
  toolCallId: string,
  signal: AbortSignal | undefined,
  _onUpdate: unknown,
  ctx: unknown,
): CanonicalToolContext {
  const c: Record<string, unknown> = isExtensionRecord(ctx) ? ctx : {};
  const directory = firstNonEmptyString(c.directory, c.dir, c.cwd) ?? "";
  const worktree =
    firstNonEmptyString(c.worktree, c.workTree, c.workspace, c.root) ?? directory;
  const hostToolCall = piHostToolCall(c.executeTool, c);

  return {
    sessionID: extractPiSessionId(c, toolCallId),
    messageID:
      firstNonEmptyString(c.messageID, c.message_id, c.messageId) ?? toolCallId,
    agent: firstNonEmptyString(c.agent, c.agentName, c.agent_name) ?? "",
    directory,
    worktree,
    abort: signal ?? NEVER_ABORTED_SIGNAL,
    metadata(input) {
      const fn = c.metadata;
      if (typeof fn === "function") {
        (fn as (input: { title?: string; metadata?: Record<string, unknown> }) => void)(input);
      }
    },
    async ask(input) {
      const fn = c.ask;
      if (typeof fn === "function") {
        await (
          fn as (
            input: {
              permission: string;
              patterns: string[];
              always: string[];
              metadata: Record<string, unknown>;
            },
          ) => Promise<void>
        )(input);
      }
    },
    ...(hostToolCall === undefined ? {} : { hostToolCall }),
  };
}

// ── Factory ──────────────────────────────────────────────────────────────────

/**
 * IToolFactory adapter for the Pi platform.
 *
 * Compiles CanonicalToolDefs into Pi-compatible tool definition objects
 * that can be passed to pi.registerTool().
 *
 * Prefer compileAll() over compile() because Pi tool definitions require
 * a name (the record key), which is only available in compileAll().
 */
export class PiToolFactory implements IToolFactory {
  /** Optional hook wiring for the tool-execution interceptor (subtask S9). */
  #hooks: ToolInterceptorHooks | undefined;
  #memoryRoleFor: ((sessionID: string) => string | null | undefined) | undefined;

  constructor(hooks?: ToolInterceptorHooks, memoryRoleFor?: (sessionID: string) => string | null | undefined) {
    this.#hooks = hooks;
    this.#memoryRoleFor = memoryRoleFor;
  }

  compile<Args extends z.ZodRawShape>(def: CanonicalToolDef<Args>): unknown {
    // compile() does not receive a tool name, which Pi requires for
    // registration. Use compileAll() when names are available, or
    // patch the name on the returned object.
    return this.#compileNamed("", def);
  }

  /**
   * Internal helper — compile a single CanonicalToolDef with an explicit name.
   */
  #compileNamed<Args extends z.ZodRawShape>(
    name: string,
    def: CanonicalToolDef<Args>,
  ): Record<string, unknown> {
    const jsonSchema = zodShapeToJsonSchema(def.args);
    // Capture the interceptor wiring — the returned execute closure runs in
    // the context of the tool object, not the factory, so `this` is unsafe.
    const hooks = this.#hooks;
    const memoryRoleFor = this.#memoryRoleFor;

    return {
      name,
      label: name ? toLabel(name) : "",
      description: def.description,
      parameters: jsonSchema,
      async execute(
        toolCallId: string,
        params: Record<string, unknown>,
        signal?: AbortSignal,
        onUpdate?: unknown,
        ctx?: Record<string, unknown>,
      ): Promise<{ content: ToolResultContentBlock[]; details: Record<string, unknown> }> {
        const context = toCanonicalContext(toolCallId, signal, onUpdate, ctx);
        if (!context.agent && (name === "context_assemble" || MEMORY_TOOL_NAMES.some(tool => tool === name))) {
          context.agent = memoryRoleFor?.(context.sessionID) ?? "";
        }
        // Subtask S9 — tool-execution interceptor: run the shared
        // handleToolBefore pipeline (strict zod validation, deprecated
        // warnings, custom-hook before/after phases, correction injection)
        // BEFORE invoking the canonical def. Validation failures return an
        // error string listing valid parameters instead of throwing into Pi.
        const check = await interceptToolBefore(
          name,
          toolCallId,
          (params ?? {}) as Record<string, unknown>,
          context,
          hooks,
        );
        if (!check.ok) return toPiResult(check.error);
        // The interceptor validated/normalized the args against the registered
        // zod schema; narrow the validated record to the tool's inferred args
        // type once at this boundary.
        const result = await def.execute(
          check.value as z.infer<z.ZodObject<Args>>,
          context,
        );
        return toPiResult(result);
      },
    };
  }

  /**
   * Compile a record of named canonical tool definitions into a record of
   * Pi-compatible tool objects. The record key becomes the tool's `name`
   * and drives the auto-generated `label`.
   */
  compileAll(defs: Record<string, CanonicalToolDef>): Record<string, unknown> {
    const result: Record<string, unknown> = {};
    for (const [name, def] of Object.entries(defs)) {
      result[name] = this.#compileNamed(name, def);
    }
    return result;
  }
}
