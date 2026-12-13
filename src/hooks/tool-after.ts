import { functionSessionState } from "../function/session-state.ts";
import { functionRuntime } from "../function/runtime-state.ts";
import { ArtifactStore } from "../function/artifact-store.ts";
import { loadHandlers, safeCall } from "../function/handlers-loader.ts";
import { FunctionContext } from "../function/context.ts";
import { runToolObserve } from "../function/observe.ts";
import { collectRoleFunctions, fetchLastAssistantText, appendCorrection, createHookContext } from "./context.ts";
import { drainHandlerContext } from "./drain-handler.ts";
import { createSubLogger, formatError } from "../logger.ts";
import { logEvent, withLogScope } from "../log/index.ts";
import type { HookState } from "./state.ts";
import type { HookDeps } from "./deps.ts";

const log = createSubLogger("hook-tool-after");

export async function handleToolAfter(
  input: { sessionID?: string; tool?: string; args?: unknown },
  output: unknown,
  state: HookState,
  deps: HookDeps,
): Promise<void> {
  if (!input.sessionID || !input.tool) return;
  const sid: string = input.sessionID;
  const toolName: string = input.tool;

  // Defense-in-depth: if dispatch_output returned "still running" (edge cases),
  // inject a correction to prevent repeated polling
  if (toolName === "dispatch_output" && typeof output === "string" && output.includes("still running")) {
    appendCorrection(state.pendingCorrections, sid,
      "WARNING: dispatch_output was called on a task that is still running. " +
      "Do NOT call dispatch_output again for this task_id. " +
      "Wait for the <system-reminder> notification.",
    );
  }

  const toolArgs = input.args;
  const contextFor = (hookName: string, logName: string) => () =>
    createHookContext(state, {
      hookName,
      logName,
      sessionID: sid,
      agent: state.sessionAgentRegistry.get(sid),
      includeAgent: true,
    });

  // Built-in hooks: before phase (runs before custom hooks)
  await deps.builtInHooks?.runHooks(
    "tool.execute.after",
    "before",
    contextFor("[builtin.before]", "hook:builtin-before"),
    { tool: toolName, args: toolArgs, output },
    deps.builtinConfig ?? {},
  );

  // Custom hooks: before phase
  await deps.customHooks.runHooks(
    "tool.execute.after",
    "before",
    contextFor("[custom.before]", "hook:custom-before"),
    { tool: toolName, args: toolArgs, output },
  );

  // --- function OBSERVE ---
  const activeNames = functionSessionState.getActive(input.sessionID);
  const agentId = state.sessionAgentRegistry.get(sid);
  const allFns = activeNames.size > 0 ? collectRoleFunctions(deps.roleFunctionsMap, agentId) : [];
  const activeFns = allFns.filter((f) => activeNames.has(f.name));

  if (activeFns.length > 0) {
    const userMessagedThisTurn = state.userMessagedThisTurn.has(sid);
    let artifacts: ArtifactStore | undefined;
    const artifactStore = (): ArtifactStore => (artifacts ??= new ArtifactStore(deps.dir));
    let lastAssistantText: string | null = null;

    // Tier-1: function observe
    try {
      const needsText = activeFns.some((f) =>
        (f.observe ?? []).some(
          (s) => s.on === "tool_after" && s.capture_artifact && (!s.tool || s.tool === toolName),
        ),
      );
      lastAssistantText = needsText
        ? await fetchLastAssistantText(deps.session, input.sessionID)
        : null;
      const injects = runToolObserve({
        sessionID: input.sessionID, tool: toolName,
        activeFns, artifacts: artifactStore(), lastAssistantText,
        toolArgs: input.args,
        toolOutput: output,
        workspaceDir: deps.dir,
        userMessagedThisTurn,
      });
      for (const inj of injects) {
        appendCorrection(state.pendingCorrections, input.sessionID, inj);
      }
    } catch (err) {
      withLogScope({ sessionId: sid }, () =>
        logEvent("tool-after.observe-failed", { error: formatError(err).message }));
    }

    // --- Tier-2 handlers: onToolAfter ---
    for (const fn of activeFns) {
      if (!fn.handlers) continue;
      try {
        const mod = await loadHandlers(fn.filePath, fn.handlers);
        const onToolAfter = mod?.onToolAfter;
        if (!mod || !onToolAfter) continue;
        const ctx = new FunctionContext(
          input.sessionID, fn.name, functionRuntime, artifactStore(),
          lastAssistantText ?? null, fn.state_schema_version ?? 1,
        );
        await safeCall(() => onToolAfter.call(mod, ctx, { tool: toolName, args: input.args }));
        drainHandlerContext(ctx, input.sessionID, fn.name, state.pendingCorrections, functionSessionState, functionRuntime, allFns);
      } catch (err) {
        withLogScope({ sessionId: sid }, () =>
          logEvent("tool-after.handler-failed", { error: formatError(err).message }));
      }
    }
  }

  // Custom hooks: after phase
  await deps.customHooks.runHooks(
    "tool.execute.after",
    "after",
    contextFor("[custom.after]", "hook:custom-after"),
    { tool: toolName, args: toolArgs, output },
  );

  // Built-in hooks: after phase (runs after custom hooks)
  await deps.builtInHooks?.runHooks(
    "tool.execute.after",
    "after",
    contextFor("[builtin.after]", "hook:builtin-after"),
    { tool: toolName, args: toolArgs, output },
    deps.builtinConfig ?? {},
  );
}
