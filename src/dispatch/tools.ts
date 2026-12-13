import { defineTool } from "../platform/ports/tool-factory.ts";
import { writeFileWithinRoot } from "../utils/workspace-path.ts";
import { errorText } from "../utils/error-text.ts";
import { z } from "zod";
import type { DispatchManager } from "./core/manager.ts";
import type { DispatchInput } from "./types.ts";
import { metrics } from "./persistence/metrics.ts";
import { DEFAULT_MAX_RESULT_CHARS } from "./completion/result-extractor.ts";
import { getDataDir } from "../cli/paths.ts";
import { parentContextFromTool, buildCompletedOutput } from "./tool-helpers.ts";
import { createDispatchStatusTool } from "./query/task-status.ts";
import type { CanonicalToolDef } from "../platform/types.ts";

/** Shared rejection text for task-scoped tools. */
function taskNotFound(taskId: string): string {
  return `Task '${taskId}' not found.`;
}

function taskNotAwaitingApproval(taskId: string): string {
  return `Task '${taskId}' is not awaiting approval.`;
}

/**
 * dispatch tools — compatibility shims over the DispatchManager.
 *
 * Phase C removed these tools and consolidated multi-agent work into the
 * graph_* engine. They were re-approved for restoration as thin compatibility
 * shims that keep the imperative dispatch_* surface working for callers who
 * still use it. The graph_* tools remain untouched — dispatch_* and graph_*
 * are independent namespaces that coexist.
 *
 * Each factory delegates to the corresponding DispatchManager method, so no
 * graph logic is duplicated here.
 */

export function createDispatchTool(
  manager: DispatchManager,
  resolvedSubagents: Map<string, { parentFullId: string }>,
  _subagentModelKey?: Map<string, string>,
  getEffectiveAgent?: () => string,
): CanonicalToolDef {
  return defineTool({
    description:
      "Dispatch work to a subagent. Run synchronously or in the background. " +
      "Sync returns the subagent's output text directly. Background returns a task ID and session ID with instructions to await a completion notification.",
    args: {
      subagent: z.string().describe("The subagent to dispatch to"),
      prompt: z.string().describe("The task prompt for the subagent"),
      run_in_background: z
        .boolean()
        .describe("Whether to run the task in the background"),
      description: z
        .string()
        .optional()
        .describe("Human-readable description of the task"),
      session_id: z
        .string()
        .optional()
        .describe(
          "Task ID from a previous dispatch to re-prompt and continue work",
        ),
      timeout_ms: z
        .number()
        .int()
        .min(1)
        .optional()
        .describe(
          "Per-task timeout in milliseconds. Overrides the background default timeout. Only applies to background tasks.",
        ),
    },
    async execute(input, context) {
      // Resolve the effective acting agent. On opencode `context.agent` is
      // populated natively. On Pi it is always empty, so fall back to the
      // platform-provided resolver (role switcher / child-process seed).
      const effectiveAgent =
        context.agent && context.agent.length > 0
          ? context.agent
          : getEffectiveAgent?.() ?? "";

      if (!resolvedSubagents.has(input.subagent)) {
        const available = [...resolvedSubagents]
          .filter(([, entry]) => entry.parentFullId === effectiveAgent)
          .map(([id]) => id).join(", ");
        return `Invalid subagent: '${input.subagent}'. Available subagents: ${available || "(none)"}`;
      }

      const entry = resolvedSubagents.get(input.subagent);
      if (entry && entry.parentFullId !== effectiveAgent) {
        const availableChildren = [...resolvedSubagents.entries()]
          .filter(([, v]) => v.parentFullId === effectiveAgent)
          .map(([k]) => k);
        return `Subagent '${input.subagent}' is not a direct child of your agent '${effectiveAgent}'. You can only dispatch to your direct children: ${availableChildren.join(", ") || "(none)"}`;
      }

      const parentCtx = parentContextFromTool({
        sessionID: context.sessionID,
        agent: effectiveAgent,
        directory: context.directory,
      });

      const dispatchInput: DispatchInput = {
        subagent: input.subagent,
        prompt: input.prompt,
        run_in_background: input.run_in_background,
        description: input.description,
        session_id: input.session_id,
        timeout_ms: input.timeout_ms,
      };

      if (input.run_in_background) {
        try {
          const task = input.session_id
            ? await manager.reopenForContinuation(input.session_id, dispatchInput, parentCtx)
            : await manager.launch(dispatchInput, parentCtx);

          if (task.status === "error" && task.error) {
            return [
              "Background task could not be launched.\n",
              `Task ID: ${task.id}`,
              `Description: ${input.description || "N/A"}`,
              "",
              `${task.error}`,
            ].join("\n");
          }

          return [
            "Background task launched.\n",
            `Task ID: ${task.id}`,
            `Session ID: ${task.sessionId}`,
            `Description: ${input.description || "N/A"}`,
            "",
            "You will receive a <system-reminder> notification when this task completes.",
            "Do NOT call dispatch_output to poll — wait for the notification first.",
            "Use dispatch_output(task_id=\"" + task.id + "\") only AFTER receiving the <system-reminder>.",
          ].join("\n");
        } catch (error) {
          return [
            "Background dispatch failed.\n",
            `Subagent: ${input.subagent}`,
            `Description: ${input.description || "N/A"}`,
            "",
            errorText(error),
          ].join("\n");
        }
      }

      try {
        const result = await manager.executeSync(dispatchInput, parentCtx);
        return result;
      } catch (error) {
        return [
          "Sync dispatch failed.\n",
          `Subagent: ${input.subagent}`,
          `Description: ${input.description || "N/A"}`,
          "",
          errorText(error),
        ].join("\n");
      }
    },
  });
}

export function createDispatchOutputTool(manager: DispatchManager): CanonicalToolDef {
  return defineTool({
    description:
      "Retrieve output from a completed background task. Call ONLY after receiving the task's <system-reminder> completion notification. There is no blocking mode — never poll this tool to wait for a task to finish.",
    args: {
      task_id: z
        .string()
        .describe("The task ID returned by the dispatch tool"),
      max_chars: z
        .number()
        .int()
        .min(1)
        .optional()
        .default(DEFAULT_MAX_RESULT_CHARS)
        .describe(
          "Maximum characters to return in the inline result body. Results larger than this are spilled to a file.",
        ),
      offset: z
        .number()
        .int()
        .min(0)
        .optional()
        .default(0)
        .describe("Start position in the result text (0-based)."),
      tail: z
        .boolean()
        .optional()
        .describe(
          "Return the last max_chars characters of the result instead of a window from offset.",
        ),
    },
    async execute(input, context) {
      const dir = context?.directory ?? getDataDir();

      if (manager.getTaskOwnership(input.task_id, context.sessionID) !== "owned") {
        return [
          "Task Not Found",
          "",
          `No task found with ID: ${input.task_id}`,
        ].join("\n");
      }

      const task = manager.getTask(input.task_id);

      if (!task) {
        let result;
        try {
          result = await manager.getResult(input.task_id);
        } catch (err) {
          return [
            "Task Result Error",
            "",
            `Task ID: ${input.task_id}`,
            `Error reading result: ${errorText(err)}`,
          ].join("\n");
        }
        if (result.kind === "expired") {
          return [
            "Task Expired",
            "",
            `Task ID: ${input.task_id}`,
            "This task was cleaned up before its result could be retrieved.",
          ].join("\n");
        }
        if (result.kind === "not_found") {
          return [
            "Task Not Found",
            "",
            `No task found with ID: ${input.task_id}`,
          ].join("\n");
        }
        if (result.kind === "fetch_error") {
          return [
            "Task Result Error",
            "",
            `Task ID: ${input.task_id}`,
            `Error fetching result: ${result.error ?? "unknown error"}`,
          ].join("\n");
        }
        if (result.kind === "incomplete") {
          return [
            "Task Incomplete",
            "",
            `Task ID: ${input.task_id}`,
            result.error ?? "Task has not reached a terminal state.",
          ].join("\n");
        }
        // Sidecar survival — render with whatever text we have.
        try {
          return buildCompletedOutput(
            { id: input.task_id },
            result,
            {
              maxChars: input.max_chars ?? DEFAULT_MAX_RESULT_CHARS,
              offset: input.offset ?? 0,
              tail: input.tail,
            },
            dir,
          );
        } catch (err) {
          return [
            "Task Result Error",
            "",
            `Task ID: ${input.task_id}`,
            `Error reading result: ${errorText(err)}`,
          ].join("\n");
        }
      }

      if (task.status === "completed") {
        let result;
        try {
          result = await manager.getResult(input.task_id);
        } catch (err) {
          return [
            "Task Result Error",
            "",
            `Task ID: ${task.id}`,
            `Description: ${task.description ?? "N/A"}`,
            `Error reading result: ${errorText(err)}`,
          ].join("\n");
        }
        if (result.kind === "fetch_error") {
          return [
            "Task Result Error",
            "",
            `Task ID: ${task.id}`,
            `Description: ${task.description ?? "N/A"}`,
            `Status: ${task.status}`,
            `Error fetching result: ${result.error ?? "unknown error"}`,
          ].join("\n");
        }
        if (result.kind !== "ok") {
          return [
            "Task Result Error",
            "",
            `Task ID: ${task.id}`,
            `Description: ${task.description ?? "N/A"}`,
            `Result unavailable: ${result.error ?? result.kind}`,
          ].join("\n");
        }
        try {
          return buildCompletedOutput(
            task,
            result,
            {
              maxChars: input.max_chars ?? DEFAULT_MAX_RESULT_CHARS,
              offset: input.offset ?? 0,
              tail: input.tail,
            },
            dir,
          );
        } catch (err) {
          return [
            "Task Result Error",
            "",
            `Task ID: ${task.id}`,
            `Description: ${task.description ?? "N/A"}`,
            `Error rendering result: ${errorText(err)}`,
          ].join("\n");
        }
      }

      if (
        task.status === "error" ||
        task.status === "cancelled" ||
        task.status === "timeout"
      ) {
        const statusLabel = {
          error: "Task Error",
          cancelled: "Task Cancelled",
          timeout: "Task Timeout",
        }[task.status];
        return [
          statusLabel,
          "",
          `Task ID: ${task.id}`,
          `Description: ${task.description ?? "N/A"}`,
          `Status: ${task.status}`,
          task.error ? `Error: ${task.error}` : "",
        ]
          .filter(Boolean)
          .join("\n");
      }

      return `Task still running — run dispatch_output after <system-reminder>

Task ID: ${task.id}
Description: ${task.description ?? "N/A"}
Status: ${task.status}

Do NOT call dispatch_output again. You will receive a <system-reminder>
notification when this task completes. Call dispatch_output only AFTER
receiving that notification.`;
    },
  });
}

export function createDispatchCancelTool(manager: DispatchManager): CanonicalToolDef {
  return defineTool({
    description: "Cancel a running background task. Use when a dispatched task is no longer needed or is stuck. Returns a confirmation or error message.",
    args: {
      task_id: z
        .string()
        .describe("The task ID returned by the dispatch tool"),
    },
    async execute(input, context) {
      if (manager.getTaskOwnership(input.task_id, context.sessionID) !== "owned") {
        return taskNotFound(input.task_id);
      }
      const task = manager.getTask(input.task_id);
      if (!task) {
        return taskNotFound(input.task_id);
      }
      if (
        task.status === "completed" ||
        task.status === "error" ||
        task.status === "cancelled" ||
        task.status === "timeout"
      ) {
        return `Task '${input.task_id}' is already ${task.status} and cannot be cancelled.`;
      }
      const cancelled = await manager.cancelTask(input.task_id);
      if (!cancelled) {
        return `Task '${input.task_id}' could not be cancelled (status: ${task.status}).`;
      }
      return `Task '${input.task_id}' cancelled.`;
    },
  });
}

export function createDispatchApproveTool(manager: DispatchManager): CanonicalToolDef {
  return defineTool({
    description:
      "Approve a dispatched task paused in awaiting_approval (HITL). Resolves the task to completed and notifies the parent once.",
    args: {
      task_id: z.string().describe("The task ID to approve"),
    },
    async execute(input, context) {
      if (manager.getTaskOwnership(input.task_id, context.sessionID) !== "owned") {
        return taskNotFound(input.task_id);
      }
      const approved = await manager.approveTask(input.task_id);
      if (!approved) {
        return taskNotAwaitingApproval(input.task_id);
      }
      return `Task '${input.task_id}' approved.`;
    },
  });
}

export function createDispatchRejectTool(manager: DispatchManager): CanonicalToolDef {
  return defineTool({
    description:
      "Reject a dispatched task paused in awaiting_approval (HITL). Resolves the task to error with the provided reason and notifies the parent once.",
    args: {
      task_id: z.string().describe("The task ID to reject"),
      reason: z.string().optional().describe("Reason stored on the task error"),
    },
    async execute(input, context) {
      if (manager.getTaskOwnership(input.task_id, context.sessionID) !== "owned") {
        return taskNotFound(input.task_id);
      }
      const rejected = await manager.rejectTask(input.task_id, input.reason);
      if (!rejected) {
        return taskNotAwaitingApproval(input.task_id);
      }
      return `Task '${input.task_id}' rejected.`;
    },
  });
}

export function createDispatchMetricsTool(): CanonicalToolDef {
  return defineTool({
    description:
      "Retrieve runtime metrics snapshot for the dispatch subsystem — counters, gauges, and histograms. Returns a human-readable summary or JSON. Optionally exports the snapshot JSON to a file.",
    args: {
      format: z
        .enum(["summary", "json"])
        .optional()
        .default("summary")
        .describe("Output format: 'summary' for human-readable, 'json' for machine parsing"),
      export_path: z
        .string()
        .optional()
        .describe("Optional workspace-relative file path to write the snapshot JSON atomically. Falls back to ROLEBOX_METRICS_EXPORT, also confined to the workspace."),
    },
    async execute(input, context) {
      const snap = metrics.snapshot();
      const jsonStr = JSON.stringify(snap, null, 2);

      // Export to file if requested (arg takes precedence over env var). Both
      // sources are caller/operator input and neither may escape the workspace.
      const exportPath = input.export_path || process.env.ROLEBOX_METRICS_EXPORT;
      if (exportPath) {
        const root = context?.worktree || context?.directory || "";
        try {
          writeFileWithinRoot(root, exportPath, jsonStr);
        } catch (error) {
          return `dispatch_metrics export failed: ${errorText(error)}`;
        }
      }

      if (input.format === "json") {
        return jsonStr;
      }

      // Build human-readable summary
      const lines: string[] = ["## Dispatch Metrics", ""];

      // Counters
      const counterKeys = Object.keys(snap.counters);
      if (counterKeys.length > 0) {
        lines.push("### Counters");
        for (const key of counterKeys) {
          lines.push(`  ${key}: ${snap.counters[key].value}`);
        }
        lines.push("");
      }

      // Gauges
      const gaugeKeys = Object.keys(snap.gauges);
      if (gaugeKeys.length > 0) {
        lines.push("### Gauges");
        for (const key of gaugeKeys) {
          lines.push(`  ${key}: ${snap.gauges[key].value}`);
        }
        lines.push("");
      }

      // Histograms
      const histKeys = Object.keys(snap.histograms);
      if (histKeys.length > 0) {
        lines.push("### Histograms");
        for (const key of histKeys) {
          const h = snap.histograms[key];
          lines.push(`  ${key}: count=${h.count} sum=${h.sum}`);
          const bucketEntries = Object.entries(h.buckets).filter(([, v]) => v > 0);
          if (bucketEntries.length > 0) {
            for (const [b, v] of bucketEntries) {
              lines.push(`    ≤${b}ms: ${v}`);
            }
          }
        }
        lines.push("");
      }

      if (counterKeys.length === 0 && gaugeKeys.length === 0 && histKeys.length === 0) {
        lines.push("  (no metrics recorded — ROLEBOX_METRICS may be disabled)");
        lines.push("");
      }

      lines.push("Labels follow low-cardinality conventions (agent id, status, concurrency key).");
      return lines.join("\n");
    },
  });
}

/**
 * Aggregate factory returning the full compatibility `dispatch_*` tool set.
 * Keys: dispatch, dispatch_output, dispatch_status, dispatch_cancel, dispatch_metrics,
 * approve_task, reject_task.
 * These are real CanonicalToolDefs backed by the provided DispatchManager.
 */
export function createDispatchTools(
  manager: DispatchManager,
  resolvedSubagents: Map<string, { parentFullId: string }>,
  subagentModelKey?: Map<string, string>,
  getEffectiveAgent?: () => string,
): Record<string, CanonicalToolDef> {
  return {
    dispatch: createDispatchTool(manager, resolvedSubagents, subagentModelKey, getEffectiveAgent),
    dispatch_output: createDispatchOutputTool(manager),
    dispatch_status: createDispatchStatusTool(manager),
    dispatch_cancel: createDispatchCancelTool(manager),
    dispatch_metrics: createDispatchMetricsTool(),
    approve_task: createDispatchApproveTool(manager),
    reject_task: createDispatchRejectTool(manager),
  };
}
