import { z } from "zod";
import { createSubLogger } from "../logger.ts";
import { logEvent, withLogScope } from "../log/index.ts";
import { appendCorrection } from "./context.ts";
import type { HookState } from "./state.ts";
import type { HookDeps } from "./deps.ts";

const log = createSubLogger("hook-tool-before");

/**
 * Registry of tool name → zod raw shape (the `args` field of each ToolDefinition).
 * Populated by registerToolSchemas() when tools are created in plugin-hooks.ts.
 */
interface CompiledToolSchema {
  shape: z.ZodRawShape;
  validator: ReturnType<typeof z.object>;
}

const toolSchemaRegistry = new Map<string, CompiledToolSchema>();

export function registerToolSchema(toolName: string, args: z.ZodRawShape): void {
  toolSchemaRegistry.set(toolName, {
    shape: args,
    validator: z.object(args).strict(),
  });
}

// ── Deprecated tool registry ──────────────────────────────────────────────

/**
 * Registry of tool name → deprecation message string.
 * Populated by registerDeprecatedTool() when tools are assembled.
 * Checked in handleToolBefore() to emit runtime warnings.
 */
const deprecatedToolRegistry = new Map<string, string>();

/**
 * Register a tool as deprecated so that runtime invocations emit a warning.
 * @param toolName - The tool name to mark deprecated.
 * @param message - Optional migration hint shown in the warning log.
 */
export function registerDeprecatedTool(toolName: string, message?: string): void {
  deprecatedToolRegistry.set(toolName, message ?? "");
}

/**
 * Drop every tool schema/deprecation marker. Called before a tool service
 * re-registers its surface (e.g. hot reload) so removed tools stop being
 * validated or warned about.
 */
export function clearToolSchemas(): void {
  toolSchemaRegistry.clear();
  deprecatedToolRegistry.clear();
}

/** Alias describing the combined schema + deprecation registry. */
export const clearToolRegistrations = clearToolSchemas;

import type { HookContext } from "./custom/types.ts";

function hookContext(
  input: { sessionID: string },
  state: HookState,
  name: string,
  logName: string,
): HookContext {
  return {
    hookName: name,
    config: undefined,
    sessionID: input.sessionID,
    inject: (text: string) => appendCorrection(state.pendingCorrections, input.sessionID, text),
    log: createSubLogger(logName),
  };
}

async function runToolBeforeHooks(
  input: { tool: string; sessionID: string; callID: string },
  output: { args: any },
  state: HookState | undefined,
  deps: HookDeps | undefined,
  phase: "before" | "after",
): Promise<void> {
  if (!deps || !state) return;
  if (phase === "before") {
    // Built-in hooks: before phase (runs before custom hooks)
    await deps.builtInHooks?.runHooks(
      "tool.execute.before",
      "before",
      () => hookContext(input, state, "[builtin.before]", "hook:builtin-before"),
      { tool: input.tool, args: output.args },
      deps.builtinConfig ?? {},
    );
    await deps.customHooks.runHooks(
      "tool.execute.before",
      "before",
      () => hookContext(input, state, "[custom.before]", "hook:custom-before"),
      { tool: input.tool, args: output.args },
    );
    return;
  }
  // Custom hooks: after phase
  await deps.customHooks.runHooks(
    "tool.execute.before",
    "after",
    () => hookContext(input, state, "[custom.after]", "hook:custom-after"),
    { tool: input.tool, args: output.args },
  );
  // Built-in hooks: after phase (runs after custom hooks)
  await deps.builtInHooks?.runHooks(
    "tool.execute.before",
    "after",
    () => hookContext(input, state, "[builtin.after]", "hook:builtin-after"),
    { tool: input.tool, args: output.args },
    deps.builtinConfig ?? {},
  );
}

function warnDeprecatedTool(input: { tool: string; sessionID: string }): void {
  // ── Deprecated tool warning ───────────────────────────────────────────
  const depMsg = deprecatedToolRegistry.get(input.tool);
  if (depMsg === undefined) return;
  // One event for both branches: the deprecation hint is data and is simply
  // absent for a tool registered without one.
  withLogScope({ sessionId: input.sessionID, tool: input.tool }, () =>
    logEvent("tool-before.deprecated-tool", { deprecation: depMsg || undefined }));
}

interface ValidationIssue {
  code: string;
  message: string;
  path: PropertyKey[];
  keys?: string[];
}

function formatValidationError(
  toolName: string,
  issues: ReadonlyArray<ValidationIssue>,
  schema: z.ZodRawShape,
): { message: string; unknownKeys: string[] } {
  // Separate unknown-key errors from other validation errors
  const unknownKeys: string[] = [];
  const otherErrors: string[] = [];

  for (const issue of issues) {
    if (issue.code === "unrecognized_keys") {
      if (issue.keys) unknownKeys.push(...issue.keys);
    } else {
      const path = issue.path.length > 0 ? issue.path.join(".") : "(root)";
      otherErrors.push(`  - ${path}: ${issue.message}`);
    }
  }

  const validParams = Object.keys(schema);
  const lines: string[] = [];

  if (unknownKeys.length > 0) {
    lines.push(
      `Invalid tool call: '${toolName}' does not accept parameter(s): ${unknownKeys.map((k) => `'${k}'`).join(", ")}.`,
    );
    lines.push("");
    lines.push(`Valid parameters for '${toolName}': ${validParams.join(", ")}`);
    lines.push("");
    lines.push("Remove the unsupported parameter(s) and call again. Do not retry with the same parameters.");
  }

  if (otherErrors.length > 0) {
    lines.push("Parameter validation errors:");
    lines.push(otherErrors.join("\n"));
    lines.push("");
    lines.push(`Valid parameters: ${validParams.join(", ")}`);
  }

  return { message: lines.join("\n"), unknownKeys };
}

function validateToolArgs(
  input: { tool: string; sessionID: string },
  output: { args: any },
  compiled: CompiledToolSchema,
): void {
  // .strict() rejects unknown keys instead of silently stripping them
  const result = compiled.validator.safeParse(output.args);

  if (!result.success) {
    const { message, unknownKeys } = formatValidationError(input.tool, result.error.issues, compiled.shape);
    log.debug("validation failed", { tool: input.tool, unknownKeys, sessionID: input.sessionID });
    // Throw to abort tool execution — opencode returns the error as a tool result
    throw new Error(message);
  }

  // Validation passed — update args with the parsed result (normalized)
  output.args = result.data;
}

function blockDispatchOutputIfRunning(
  input: { tool: string },
  output: { args: any },
  deps: HookDeps | undefined,
): void {
  // Guard: block dispatch_output on running/pending tasks
  if (input.tool !== "dispatch_output" || !deps?.dispatchManager) return;
  const taskId = (output.args as { task_id?: string }).task_id;
  if (!taskId) return;
  const task = deps.dispatchManager.getTask(taskId);
  if (!task || (task.status !== "running" && task.status !== "pending")) return;
  throw new Error(
    `dispatch_output blocked: task ${taskId} is still running (status: ${task.status}). ` +
    `Wait for the <system-reminder> completion notification before calling dispatch_output.`,
  );
}

/**
 * Pre-execution hook: validates tool parameters with zod .strict() mode.
 *
 * If the model passes unknown parameters (e.g. hallucinated `block=true` on
 * dispatch_output), zod's default .strip() mode silently removes them — the tool
 * returns "still running" and the model enters a polling loop because it thinks
 * its blocking request was ignored.
 *
 * Using .strict() here makes unknown keys a validation error. We throw with a
 * clear message listing the valid parameters, so the model can self-correct.
 */
export async function handleToolBefore(
  input: { tool: string; sessionID: string; callID: string },
  output: { args: any },
  state?: HookState,
  deps?: HookDeps,
): Promise<void> {
  await runToolBeforeHooks(input, output, state, deps, "before");
  warnDeprecatedTool(input);

  const compiled = toolSchemaRegistry.get(input.tool);
  if (!compiled) return; // Unknown tool — let opencode handle it

  validateToolArgs(input, output, compiled);
  blockDispatchOutputIfRunning(input, output, deps);
  await runToolBeforeHooks(input, output, state, deps, "after");
}
