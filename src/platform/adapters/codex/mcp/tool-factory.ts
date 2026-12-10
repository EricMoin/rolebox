/**
 * Codex MCP tool factory — compiles canonical tool definitions into the
 * descriptors and call results the MCP `tools/list` / `tools/call` surface
 * needs.
 *
 * Codex's MCP client never sees a rolebox-native tool object: it receives a
 * `{ name, description, inputSchema }` descriptor per tool and sends back
 * `arguments` for one call. This adapter owns that translation, including the
 * zod argument validation and the correction-text convention (a failed call is
 * an `isError` RESULT the model can self-correct from — never a thrown error
 * and never a protocol error).
 *
 * @module
 */

import { z } from "zod";
import type { IToolFactory } from "../../../ports/tool-factory.ts";
import {
  formatArgCorrection,
  parseImageDataUri,
  withDeprecation,
  zodShapeToJsonSchema,
} from "../../../tool-factory-helpers.ts";
import type { CanonicalToolDef, CanonicalToolContext, ToolResult } from "../../../types.ts";
import { formatError } from "../../../../logger.ts";

// ── Wire shapes ──────────────────────────────────────────────────────────────

/** One entry of an MCP `tools/list` response. */
export interface McpToolDescriptor {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

/** One MCP content block: model-visible text or an inline base64 image. */
export type McpContentBlock =
  | { type: "text"; text: string }
  | { type: "image"; data: string; mimeType: string };

/** One MCP `tools/call` result — content blocks plus an optional isError flag. */
export interface McpToolCallResult {
  content: McpContentBlock[];
  isError?: boolean;
}

// ── Helpers ──────────────────────────────────────────────────────────────────

/**
 * Map a canonical ToolResult to an MCP result — metadata never rides the text.
 * Image attachments become MCP `image` blocks (base64 payload without the
 * data-URI header); the text block always comes first.
 */
function toMcpResult(result: ToolResult): McpToolCallResult {
  if (typeof result === "string") {
    return { content: [{ type: "text", text: result }] };
  }
  const content: McpContentBlock[] = [{ type: "text", text: result.output }];
  for (const attachment of result.attachments ?? []) {
    if (attachment.type !== "file" || !attachment.mime.startsWith("image/")) continue;
    const image = parseImageDataUri(attachment.url);
    if (!image) continue;
    content.push({ type: "image", data: image.data, mimeType: image.mimeType });
  }
  return { content, ...(result.metadata?.error === true ? { isError: true } : {}) };
}

/** An `isError` result carrying one text block. */
function errorResult(text: string): McpToolCallResult {
  return { content: [{ type: "text", text }], isError: true };
}

// ── Factory ──────────────────────────────────────────────────────────────────

/**
 * IToolFactory adapter for the Codex MCP surface.
 *
 * `compileAll` both records the canonical definitions (so `call` can resolve a
 * tool by the server-visible name) and returns the `tools/list` descriptors.
 * `compile` alone returns an UNNAMED descriptor — MCP tool names come from the
 * registration key, which `compile` does not receive (same documented
 * limitation as PiToolFactory.compile). Prefer `compileAll`.
 */
export class CodexMcpToolFactory implements IToolFactory {
  #defs = new Map<string, CanonicalToolDef>();

  constructor(defs?: Record<string, CanonicalToolDef>) {
    if (defs) this.compileAll(defs);
  }

  compile<Args extends z.ZodRawShape>(def: CanonicalToolDef<Args>): unknown {
    return this.#describe("", def);
  }

  /**
   * Compile a record of named canonical tool definitions into MCP descriptors,
   * recording each definition for {@link call}. The record key is the
   * server-visible tool name.
   */
  compileAll(defs: Record<string, CanonicalToolDef>): Record<string, McpToolDescriptor> {
    const descriptors: Record<string, McpToolDescriptor> = {};
    for (const [name, def] of Object.entries(defs)) {
      this.#defs.set(name, def);
      descriptors[name] = this.#describe(name, def);
    }
    return descriptors;
  }

  /**
   * Execute one `tools/call`.
   *
   * Returns an `isError` result — never throws — for an unknown tool name, a
   * zod validation failure (with a correction string naming the offending
   * fields), or a tool body that throws, so a bad call can never escape to the
   * protocol layer.
   */
  async call(
    name: string,
    args: unknown,
    context: CanonicalToolContext,
  ): Promise<McpToolCallResult> {
    const def = this.#defs.get(name);
    if (!def) {
      return errorResult(
        `unknown tool: "${name}". No tool with that name is registered on this server.`,
      );
    }

    const rawArgs = args ?? {};
    // NON-strict parse: unknown top-level keys are stripped, NOT rejected —
    // mirroring the dsh adapter (src/platform/adapters/dsh/tools/tool-factory.ts),
    // which documents the same deliberate divergence from the Pi path:
    // rejecting extra keys would turn currently-valid calls into new failures.
    // The unrecognized_keys branch in formatArgCorrection still serves strict
    // sub-schemas nested inside a tool's shape.
    const parsed = z.object(def.args).safeParse(rawArgs);
    if (!parsed.success) {
      return errorResult(formatArgCorrection(parsed.error.issues, rawArgs));
    }

    try {
      const result = await def.execute(parsed.data as never, context);
      return toMcpResult(result);
    } catch (err) {
      return errorResult(`tool "${name}" failed: ${formatError(err).message}`);
    }
  }

  /** Build one descriptor; `name` is "" for the unnamed `compile` path. */
  #describe<Args extends z.ZodRawShape>(
    name: string,
    def: CanonicalToolDef<Args>,
  ): McpToolDescriptor {
    return {
      name,
      description: withDeprecation(def.description, def.deprecated),
      inputSchema: zodShapeToJsonSchema(def.args),
    };
  }
}
