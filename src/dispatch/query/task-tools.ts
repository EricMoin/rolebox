/**
 * task-tools.ts — Restored legacy `task_*` compatibility surface.
 *
 * The legacy task_* tools were renamed to dispatch_* in commit 18e3f68 and
 * later consolidated into the graph execution engine (Phase C). The external
 * test suite still expects the legacy names, so this module restores them as
 * THIN ADAPTERS over the surviving subsystems — it must NOT duplicate logic
 * that already lives in the dispatch/graph/query/progress/checkpoint modules.
 *
 * Each factory returns a real CanonicalToolDef (via defineTool) backed by the
 * DispatchManager and its subservices. They are wired into the platform via
 * `taskToolsOverride` in buildCanonicalTools (see src/platform/tool-assembly.ts
 * and src/core/services/tool-service.ts), mirroring the dispatch_* and loop_*
 * restoration pattern.
 */

import { defineTool, type CanonicalToolContext } from "../../platform/ports/tool-factory.ts";
import { z } from "zod";
import type { DispatchManager } from "../core/manager.ts";
import type { DispatchInput, DispatchTask } from "../types.ts";
import {
  extractResultBlock,
  readResultSidecar,
  resultSidecarPath,
} from "../completion/result-extractor.ts";
import { formatDuration, formatDurationBetween } from "./format-utils.ts";
import { escapeMarkdownTableCell, formatTimestamp } from "../../utils/text-format.ts";
import {
  formatBudgetLimit,
  formatBudgetPercent,
  formatBudgetRemaining,
} from "../budget/budget-tracker.ts";
import { createSubLogger } from "../../logger.ts";
import { logEvent } from "../../log/index.ts";
import {
  WorkspacePathError,
  resolveWithinRoot,
  writeFileWithinRoot,
} from "../../utils/workspace-path.ts";

const log = createSubLogger("task:tools");

/** Dispatch task statuses considered terminal (no longer in-flight). */
const TERMINAL_STATUSES = new Set(["completed", "error", "cancelled", "timeout"]);
/** Terminal statuses that reopenForContinuation can actually reopen. */
const REOPENABLE_STATUSES = new Set(["completed", "error", "timeout"]);

/** Ordered dispatch task statuses used as chronology columns. */
const STATUS_COLUMNS = [
  "pending",
  "running",
  "completed",
  "awaiting_approval",
  "error",
  "cancelled",
  "timeout",
] as const;

/**
 * Render a `Date` as `YYYY-MM-DD HH:mm:ss` in UTC.
 *
 * One-line delegation to the canonical `formatTimestamp`; an invalid `Date`
 * now renders `unknown` instead of throwing `RangeError: Invalid Date`.
 */
function formatDate(date: Date): string {
  return formatTimestamp(date.getTime());
}

/** Parse an optional ISO date argument, returning a clear error for invalid input. */
function parseOptionalDate(
  value: string | undefined,
  field: "from_date" | "to_date",
): { ok: true; ms?: number } | { ok: false; error: string } {
  if (value === undefined) return { ok: true };
  const ms = new Date(value).getTime();
  if (Number.isNaN(ms)) {
    return { ok: false, error: `Invalid ${field}: "${value}" is not a valid ISO 8601 date` };
  }
  return { ok: true, ms };
}

// ── task_search ────────────────────────────────────────────────────────────

export function createTaskSearchTool(
  dispatchManager: DispatchManager,
  directory: string,
) {
  return defineTool({
    description:
      "Search dispatch task history by query text, status, or date range. Searches task prompt, description, and agent name. Returns a markdown table of matching tasks with status, duration, and an optional result preview. Rolebox adds task history search with status/query filtering on top of the host's native surface.",
    args: {
      query: z
        .string()
        .min(1)
        .describe("Search query — matched against task prompt, description, and agent name (case-insensitive substring)"),
      status: z
        .enum(["pending", "running", "completed", "awaiting_approval", "error", "cancelled", "timeout"])
        .optional()
        .describe("Filter by task status"),
      from_date: z
        .string()
        .optional()
        .describe("ISO 8601 — only tasks started after this date"),
      to_date: z
        .string()
        .optional()
        .describe("ISO 8601 — only tasks started before this date"),
      limit: z
        .number()
        .int()
        .min(1)
        .max(100)
        .optional()
        .default(20)
        .describe("Max results (default 20)"),
      include_result: z
        .boolean()
        .optional()
        .default(false)
        .describe("Include a truncated preview of the task result text (first 200 chars)"),
    },
    async execute(input, context: CanonicalToolContext) {
      const tasks = dispatchManager.getTasksByParent(context.sessionID);
      if (tasks.length === 0) {
        return "No dispatch tasks found.";
      }

      const fromParsed = parseOptionalDate(input.from_date, "from_date");
      if (!fromParsed.ok) return `Error: ${fromParsed.error}`;
      const toParsed = parseOptionalDate(input.to_date, "to_date");
      if (!toParsed.ok) return `Error: ${toParsed.error}`;

      const query = input.query.toLowerCase();

      let filtered = tasks.filter((t) => {
        const searchText = [t.prompt ?? "", t.description ?? "", t.agent ?? ""]
          .join(" ")
          .toLowerCase();
        return searchText.includes(query);
      });

      if (input.status) {
        filtered = filtered.filter((t) => t.status === input.status);
      }
      if (fromParsed.ms !== undefined) {
        const fromMs = fromParsed.ms;
        filtered = filtered.filter((t) => t.startedAt.getTime() >= fromMs);
      }
      if (toParsed.ms !== undefined) {
        const toMs = toParsed.ms;
        filtered = filtered.filter((t) => t.startedAt.getTime() <= toMs);
      }

      filtered.sort((a, b) => b.startedAt.getTime() - a.startedAt.getTime());
      const limited = filtered.slice(0, input.limit ?? 20);

      if (limited.length === 0) {
        return `No tasks matching "${input.query}".`;
      }

      const header =
        "| Task ID | Agent | Status | Started | Duration | Description |" +
        (input.include_result ? " Result Preview |" : "") +
        "\n|---|---|---|---|---|---|" +
        (input.include_result ? "---|" : "");

      const rows = limited.map((t) => {
        const duration = formatDuration(t);
        const desc = (t.description ?? t.prompt ?? "").slice(0, 60);
        const cells = [
          t.id,
          t.agent,
          t.status,
          formatDate(t.startedAt),
          duration,
          desc,
        ].map(escapeMarkdownTableCell);
        if (input.include_result) {
          cells.push(escapeMarkdownTableCell(getResultPreview(t, directory)));
        }
        return `| ${cells.join(" | ")} |`;
      });

      return `## Task Search Results: "${input.query}"\n\nFound ${filtered.length} matching task(s)${filtered.length > limited.length ? ` (showing first ${limited.length})` : ""}.\n\n${header}\n${rows.join("\n")}`;
    },
  });
}

/** Max preview chars for task_search result column and graph node summaries. */
function truncatePreview(text: string, maxChars: number): string {
  const preview = text.slice(0, maxChars);
  return preview.length === maxChars ? preview + "..." : preview;
}

/**
 * Read a task result preview from the recorded sidecar path, falling back to
 * the workspace-derived path when the recorded file is missing/empty or
 * unreadable. Degrades to "(no result)" / "(error reading result)".
 */
function getResultPreview(task: DispatchTask, directory: string): string {
  const candidates: string[] = [];
  if (task.result?.sidecarPath) candidates.push(task.result.sidecarPath);
  const derived = resultSidecarPath(task.id, directory);
  if (!candidates.includes(derived)) candidates.push(derived);

  let lastError: unknown;
  for (const sidecarPath of candidates) {
    try {
      const text = readResultSidecar(sidecarPath);
      if (text) {
        return truncatePreview(extractResultBlock(text).result, 200);
      }
    } catch (err) {
      lastError = err;
    }
  }
  if (lastError !== undefined) {
    logEvent("tools.result-preview-failed", { taskId: task.id, error: String(lastError) });
    return "(error reading result)";
  }
  return "(no result)";
}

// ── task_budget ────────────────────────────────────────────────────────────

export function createTaskBudgetTool(dispatchManager: DispatchManager) {
  return defineTool({
    description:
      "Query budget usage — token/cost consumption, remaining quota, and trigger limits (request- and session-level) for the current session. Rolebox adds dispatch budget tracking on top of the host's native surface.",
    args: {
      session_id: z
        .string()
        .optional()
        .describe("Session ID to inspect; only the current tool-context session's own budget is visible (omit to use it)"),
    },
    async execute(input, context: CanonicalToolContext) {
      const sessionID = input.session_id ?? context.sessionID;
      if (sessionID !== context.sessionID) {
        return "No budget found for the requested session.";
      }
      const budgetTracker = dispatchManager.getBudgetTracker();
      const config = dispatchManager.getConfig();

      const requestUsage = budgetTracker.getRequestUsage(sessionID);
      const requestStatus = budgetTracker.isRequestBudgetExceeded(sessionID);

      const lines: string[] = [];
      lines.push(`## Task Budget: \`${sessionID}\``);
      lines.push("");
      if (requestStatus.exceeded) {
        lines.push(`**Request budget exceeded:** ${requestStatus.reason}`);
        lines.push("");
      }

      lines.push("### Request-level Usage (cumulative across all dispatched sessions)");
      lines.push("");
      lines.push("| Metric | Current | Limit | % Used | Remaining |");
      lines.push("|--------|---------|-------|--------|-----------|");
      lines.push(
        `| Input Tokens | ${requestUsage.inputTokens} | ${formatBudgetLimit(config.maxInputTokensPerRequest)} | ` +
          `${formatBudgetPercent(requestUsage.inputTokens, config.maxInputTokensPerRequest)} | ` +
          `${formatBudgetRemaining(requestUsage.inputTokens, config.maxInputTokensPerRequest)} |`,
      );
      lines.push(
        `| Output Tokens | ${requestUsage.outputTokens} | ${formatBudgetLimit(config.maxOutputTokensPerRequest)} | ` +
          `${formatBudgetPercent(requestUsage.outputTokens, config.maxOutputTokensPerRequest)} | ` +
          `${formatBudgetRemaining(requestUsage.outputTokens, config.maxOutputTokensPerRequest)} |`,
      );
      lines.push(
        `| Cost (USD) | ${requestUsage.cost.toFixed(6)} | ${formatBudgetLimit(config.maxCostPerRequest)} | ` +
          `${formatBudgetPercent(requestUsage.cost, config.maxCostPerRequest)} | ` +
          `${formatBudgetRemaining(requestUsage.cost, config.maxCostPerRequest)} |`,
      );
      lines.push("");
      lines.push("### Per-session Limits");
      lines.push("");
      lines.push("| Metric | Limit |");
      lines.push("|--------|-------|");
      lines.push(`| Input Tokens | ${formatBudgetLimit(config.maxInputTokensPerSession)} |`);
      lines.push(`| Cost (USD) | ${formatBudgetLimit(config.maxCostPerSession)} |`);

      return lines.join("\n");
    },
  });
}

// ── task_graph ──────────────────────────────────────────────────────────────

interface TaskNode {
  task: DispatchTask;
  children: TaskNode[];
}

function buildChildren(
  dispatchManager: DispatchManager,
  parentSessionId: string,
  currentDepth: number,
  maxDepth: number,
  visited: Set<string>,
): TaskNode[] {
  if (visited.has(parentSessionId)) return [];
  visited.add(parentSessionId);

  const tasks = dispatchManager.getTasksByParent(parentSessionId);
  if (tasks.length === 0) return [];

  const nodes: TaskNode[] = [];
  for (const task of tasks) {
    const grandchildren = currentDepth < maxDepth
      ? buildChildren(dispatchManager, task.sessionId, currentDepth + 1, maxDepth, visited)
      : [];
    nodes.push({ task, children: grandchildren });
  }
  return nodes;
}

function collectCompletedIds(children: TaskNode[], ids: string[]): void {
  for (const node of children) {
    if (node.task.status === "completed") {
      ids.push(node.task.id);
    }
    collectCompletedIds(node.children, ids);
  }
}

async function fetchPreviews(
  dispatchManager: DispatchManager,
  taskIds: string[],
  previews: Map<string, string>,
): Promise<void> {
  await Promise.all(
    taskIds.map(async (id) => {
      const result = await dispatchManager.getResult(id);
      if (result.kind === "ok" && (result.resultText || result.text)) {
        const preview = (result.resultText || result.text).slice(0, 100);
        previews.set(id, preview.length === 100 ? preview + "..." : preview);
      }
    }),
  );
}

function renderTree(
  rootTask: DispatchTask | undefined,
  children: TaskNode[],
  previews: Map<string, string>,
  showStatus: boolean,
  rootSession: string,
  maxDepth: number,
): string {
  const lines: string[] = [];
  lines.push(`## Task Graph: \`${rootSession}\``);
  lines.push("");

  if (rootTask) {
    const status = showStatus ? ` [${rootTask.status}] ${rootTask.agent}` : "";
    lines.push(`- Root: \`${rootTask.id}\`${status}`);
  }

  if (children.length === 0) {
    lines.push("");
    lines.push("No child tasks found.");
  }

  for (const node of children) {
    lines.push(renderNode(node, previews, showStatus, 1));
  }

  lines.push("");
  lines.push(`(Max depth expanded: ${maxDepth})`);
  return lines.join("\n");
}

function renderNode(
  node: TaskNode,
  previews: Map<string, string>,
  showStatus: boolean,
  level: number,
): string {
  const indent = "  ".repeat(level);
  const status = showStatus ? ` [${node.task.status}] ${node.task.agent}` : "";
  const preview = previews.get(node.task.id);
  let line = `${indent}- \`${node.task.id}\`${status}`;
  if (preview) {
    line += ` — ${preview}`;
  }
  const childLines = node.children.map((c) => renderNode(c, previews, showStatus, level + 1));
  return [line, ...childLines].join("\n");
}

export function createTaskGraphTool(dispatchManager: DispatchManager) {
  return defineTool({
    description:
      "Visualise the dispatch task dependency tree. Builds a parent-child tree from DispatchTask parentSessionId/sessionId relations. Shows an indented tree with status, agent, and optional result summaries. When no root is given, renders each task dispatched by the calling session as a root. Rolebox adds dependency-tree visualisation on top of the host's native task listing.",
    args: {
      root_session: z
        .string()
        .optional()
        .describe("Session ID to use as tree root — shows all tasks dispatched from this session. When omitted, uses each task dispatched by the calling session as a root."),
      depth: z
        .number()
        .int()
        .min(1)
        .max(20)
        .optional()
        .default(5)
        .describe("Max nesting depth to expand (default 5, max 20)"),
      include_status: z
        .boolean()
        .optional()
        .default(true)
        .describe("Include task status and agent in each node label (default true)"),
    },
    async execute(input, context: CanonicalToolContext) {
      const maxDepth = input.depth ?? 5;
      const showStatus = input.include_status !== false;

      const allTasks = dispatchManager.getTasksByParent(context.sessionID);
      if (allTasks.length === 0) {
        return "No dispatch tasks found.";
      }
      const allowedRoots = new Set([context.sessionID, ...allTasks.map((t) => t.sessionId)]);

      // getTasksByParent already scopes allTasks to this caller's direct
      // children, so each one is a root of its own subtree.
      const roots =
        input.root_session !== undefined
          ? (allowedRoots.has(input.root_session)
            ? [{ sessionId: input.root_session, label: input.root_session }]
            : [])
          : allTasks.map((t) => ({ sessionId: t.sessionId, label: t.sessionId }));

      if (roots.length === 0) {
        return input.root_session !== undefined
          ? `No task tree found for session: ${input.root_session}`
          : "No dispatch tasks found.";
      }

      const sections: string[] = [];
      for (const root of roots) {
        const rootTask = allTasks.find((t) => t.sessionId === root.sessionId);
        const visited = new Set<string>();
        const children = buildChildren(dispatchManager, root.sessionId, 1, maxDepth, visited);

        const completedIds: string[] = [];
        if (rootTask && rootTask.status === "completed") completedIds.push(rootTask.id);
        collectCompletedIds(children, completedIds);
        const previews = new Map<string, string>();
        if (completedIds.length > 0) {
          await fetchPreviews(dispatchManager, completedIds, previews);
        }
        sections.push(renderTree(rootTask, children, previews, showStatus, root.label, maxDepth));
      }

      return sections.join("\n\n");
    },
  });
}

// ── task_retry ─────────────────────────────────────────────────────────────

export function createTaskRetryTool(dispatchManager: DispatchManager) {
  return defineTool({
    description:
      "Retry a failed dispatch task — reopens the original session for continuation via DispatchManager.reopenForContinuation(). Only tasks in completed, error or timeout state can be retried (cancelled tasks cannot be reopened). The original session is reused so all prior context is preserved. Rolebox adds task retry on top of the host's native surface.",
    args: {
      task_id: z
        .string()
        .min(1)
        .describe("ID of the task to retry"),
      modify_prompt: z
        .string()
        .optional()
        .describe("Optional text to prepend to the original task prompt before retrying"),
      reset_budget: z
        .boolean()
        .optional()
        .default(false)
        .describe("When true, the retry does not count toward the parent session's dispatch budget limit"),
    },
    async execute(input, context: CanonicalToolContext) {
      const { task_id, modify_prompt, reset_budget } = input;

      if (dispatchManager.getTaskOwnership(task_id, context.sessionID) !== "owned") {
        return `Task \`${task_id}\` not found. It may have been cleaned up or never existed.`;
      }
      const task = dispatchManager.getTask(task_id);
      if (!task) {
        return `Task \`${task_id}\` not found. It may have been cleaned up or never existed.`;
      }
      if (!TERMINAL_STATUSES.has(task.status)) {
        return `Task \`${task_id}\` is still ${task.status}. Cancel it first before retrying.`;
      }
      if (!REOPENABLE_STATUSES.has(task.status)) {
        return `Task \`${task_id}\` cannot be retried from status '${task.status}'.`;
      }

      const prompt = modify_prompt ? modify_prompt + "\n" + task.prompt : task.prompt;

      const budgetTracker = dispatchManager.getBudgetTracker();
      let rollbackBudgetReset: (() => void) | undefined;
      if (reset_budget) {
        rollbackBudgetReset = budgetTracker.resetSessionUsage(task.sessionId, task.parentSessionId);
        log.debug(`task_retry id=${task_id}: budget reset for session ${task.sessionId.slice(0, 12)}`);
      }

      const dispatchInput: DispatchInput = {
        subagent: task.agent,
        prompt,
        run_in_background: true,
        description: task.description,
        timeout_ms: task.timeoutMs,
      };

      const parentContext = {
        sessionID: context.sessionID,
        agent: context.agent,
        directory: context.directory,
      };

      try {
        const retriedTask = await dispatchManager.reopenForContinuation(task_id, dispatchInput, parentContext);
        log.debug(`task_retry id=${task_id} status=${retriedTask.status} agent=${retriedTask.agent}`, {
          tag: "task-retry",
          taskId: task_id,
        });
        return `Retried task \`${task_id}\` (status: ${retriedTask.status}, agent: ${retriedTask.agent}). Use dispatch_output(\`${retriedTask.id}\`) to fetch its result when complete.`;
      } catch (err) {
        // A failed retry must not permanently reduce the budget accounting.
        rollbackBudgetReset?.();
        const message = err instanceof Error ? err.message : String(err);
        logEvent("tools.retry-failed", { taskId: task_id, error: message });
        return `Retry failed for task \`${task_id}\`: ${message}`;
      }
    },
  });
}

// ── task_chronology ────────────────────────────────────────────────────────

type GroupByMode = "hour" | "day" | "agent";

function bucketKey(task: { startedAt: Date; agent: string }, groupBy: GroupByMode): string {
  switch (groupBy) {
    case "hour": {
      // Bucket in UTC to stay consistent with task_search's UTC display.
      const iso = task.startedAt.toISOString();
      return `${iso.slice(0, 13)}:00Z`;
    }
    case "day":
      return task.startedAt.toISOString().slice(0, 10);
    case "agent":
      return task.agent;
  }
}

function buildTable(
  buckets: Array<{ key: string; count: number; statusCounts: Record<string, number> }>,
  groupBy: GroupByMode,
  fromDate: string | undefined,
  toDate: string | undefined,
): string {
  const lines: string[] = [
    "## Task Chronology",
    "",
    `Grouped by: ${groupBy}`,
    `Range: ${fromDate || "beginning"} to ${toDate || "now"}`,
    "",
  ];

  const header = ["Bucket", "Count", ...STATUS_COLUMNS.map((s) => s.charAt(0).toUpperCase() + s.slice(1))];
  const separator = ["--------", "-------", ...STATUS_COLUMNS.map(() => "---------")];

  lines.push("| " + header.join(" | ") + " |");
  lines.push("| " + separator.join(" | ") + " |");

  for (const b of buckets) {
    const row = [b.key, String(b.count), ...STATUS_COLUMNS.map((s) => String(b.statusCounts[s]))];
    lines.push("| " + row.join(" | ") + " |");
  }

  return lines.join("\n");
}

export function createTaskChronologyTool(manager: DispatchManager) {
  return defineTool({
    description:
      "Show time-bucketed task activity. Returns a markdown table grouped by hour, day, or agent with status distribution counts. Rolebox adds time-bucketed task chronology on top of the host's native surface.",
    args: {
      group_by: z
        .enum(["hour", "day", "agent"])
        .optional()
        .default("hour")
        .describe("Bucket grouping"),
      from_date: z
        .string()
        .optional()
        .describe("ISO 8601 — filter tasks started from this date"),
      to_date: z
        .string()
        .optional()
        .describe("ISO 8601 — filter tasks started until this date"),
    },
    async execute(input, context: CanonicalToolContext) {
      const allTasks = manager.getTasksByParent(context.sessionID);
      if (allTasks.length === 0) {
        return "No tasks found.";
      }

      const fromParsed = parseOptionalDate(input.from_date, "from_date");
      if (!fromParsed.ok) return `Error: ${fromParsed.error}`;
      const toParsed = parseOptionalDate(input.to_date, "to_date");
      if (!toParsed.ok) return `Error: ${toParsed.error}`;

      const filtered = allTasks.filter((task) => {
        const startedAt = task.startedAt.getTime();
        if (fromParsed.ms !== undefined && startedAt < fromParsed.ms) return false;
        if (toParsed.ms !== undefined && startedAt > toParsed.ms) return false;
        return true;
      });

      if (filtered.length === 0) {
        return "No tasks in the specified date range.";
      }

      const groupBy = input.group_by ?? "hour";
      const bucketMap = new Map<string, { count: number; statusCounts: Record<string, number> }>();

      for (const task of filtered) {
        const key = bucketKey(task, groupBy);
        if (!bucketMap.has(key)) {
          const statusCounts: Record<string, number> = {};
          for (const s of STATUS_COLUMNS) statusCounts[s] = 0;
          bucketMap.set(key, { count: 0, statusCounts });
        }
        const bucket = bucketMap.get(key)!;
        bucket.count++;
        bucket.statusCounts[task.status] = (bucket.statusCounts[task.status] ?? 0) + 1;
      }

      const entries = [...bucketMap.entries()].sort(([a], [b]) => a.localeCompare(b));
      const buckets = entries.map(([key, data]) => ({ key, ...data }));

      return buildTable(buckets, groupBy, input.from_date, input.to_date);
    },
  });
}

// ── task_export ────────────────────────────────────────────────────────────

export function createTaskExportTool(
  manager: DispatchManager,
  directory: string,
) {
  return defineTool({
    description: "Export a completed task's full result to a file (markdown or JSON). Rolebox adds per-task export on top of the host's native surface.",
    args: {
      task_id: z.string().describe("Task ID to export"),
      format: z
        .enum(["markdown", "json"])
        .optional()
        .default("markdown")
        .describe("Output format: 'markdown' or 'json'"),
      export_path: z
        .string()
        .optional()
        .describe("File path relative to project root (worktree)"),
      output_path: z
        .string()
        .optional()
        .describe("Alias of export_path (legacy pre-rename name). Used only when export_path is absent."),
      include_prompt: z
        .boolean()
        .optional()
        .default(true)
        .describe("Include the task prompt in output"),
    },
    async execute(input, context: CanonicalToolContext) {
      const taskId = input.task_id;

      if (manager.getTaskOwnership(taskId, context.sessionID) !== "owned") {
        return `Task not found: ${taskId}`;
      }
      const task = manager.getTask(taskId);

      // Validate caller input and path confinement BEFORE any result fetch /
      // materialization side effects, and reuse the shared symlink-safe root
      // resolver + atomic writer.
      const exportPath = input.export_path ?? input.output_path;
      if (!exportPath) {
        return "Error: export_path (or output_path) is required to write the export file.";
      }
      const root = context.worktree || context.directory || "";
      let fullPath: string;
      try {
        fullPath = resolveWithinRoot(root, exportPath);
      } catch (err) {
        const message = err instanceof WorkspacePathError ? err.message : String(err);
        return `Error: ${message}`;
      }

      let result: Awaited<ReturnType<DispatchManager["getResult"]>>;
      try {
        result = await manager.getResult(taskId);
      } catch (err) {
        return `Task result error for ${taskId}: ${err instanceof Error ? err.message : String(err)}`;
      }

      if (result.kind === "not_found") {
        return `Task not found: ${taskId}`;
      }
      if (result.kind === "incomplete") {
        return `Task result unavailable for ${taskId}: ${result.error ?? "task is still running"}`;
      }
      if (result.kind === "expired") {
        return `Task result expired: ${taskId}`;
      }
      if (result.kind === "fetch_error") {
        return `Task result fetch error: ${result.error}`;
      }

      const meta: {
        id: string;
        agent: string | undefined;
        description: string | undefined;
        status: string | undefined;
        startedAt: Date | undefined;
        completedAt: Date | undefined;
        prompt: string | undefined;
      } = task
        ? {
            id: task.id,
            agent: task.agent,
            description: task.description,
            status: task.status,
            startedAt: task.startedAt,
            completedAt: task.completedAt,
            prompt: task.prompt,
          }
        : {
            id: taskId,
            agent: undefined,
            description: undefined,
            status: undefined,
            startedAt: undefined,
            completedAt: undefined,
            prompt: undefined,
          };

      const resultContent = result.resultText || result.text || "";

      let content: string;
      if (input.format === "json") {
        content = JSON.stringify(
          {
            task_id: meta.id,
            agent: meta.agent ?? null,
            description: meta.description ?? null,
            status: meta.status ?? null,
            started_at: meta.startedAt?.toISOString() ?? null,
            completed_at: meta.completedAt?.toISOString() ?? null,
            prompt: input.include_prompt ? (meta.prompt ?? null) : null,
            result: resultContent,
          },
          null,
          2,
        );
      } else {
        const duration =
          meta.startedAt && meta.completedAt
            ? formatDurationBetween(meta.startedAt, meta.completedAt)
            : "N/A";

        const lines: string[] = [];
        lines.push("# Task Export");
        lines.push("");
        lines.push(`- **Task ID:** ${meta.id}`);
        lines.push(`- **Agent:** ${meta.agent ?? "unknown"}`);
        lines.push(`- **Description:** ${meta.description || "N/A"}`);
        lines.push(`- **Status:** ${meta.status ?? "unknown"}`);
        lines.push(`- **Started:** ${meta.startedAt?.toISOString() ?? "N/A"}`);
        lines.push(`- **Completed:** ${meta.completedAt?.toISOString() || "N/A"}`);
        lines.push(`- **Duration:** ${duration}`);
        lines.push("");

        if (input.include_prompt && meta.prompt) {
          lines.push("## Prompt");
          lines.push("");
          lines.push(meta.prompt);
          lines.push("");
        }

        lines.push("## Result");
        lines.push("");
        lines.push(resultContent);
        content = lines.join("\n");
      }

      try {
        fullPath = writeFileWithinRoot(root, exportPath, content);
      } catch (err) {
        const message = err instanceof WorkspacePathError ? err.message : String(err);
        return `Error writing export for task ${taskId}: ${message}`;
      }

      return `Exported task ${taskId} to ${fullPath} (${content.length} chars, ${input.format} format)`;
    },
  });
}

// ── Aggregated surface ─────────────────────────────────────────────────────

/**
 * Build the restored legacy `task_*` tool surface.
 *
 * Thin adapters over the surviving subsystems (dispatch manager, budget,
 * result extraction, and query formatting). Consumed via `taskToolsOverride`
 * in buildCanonicalTools (see src/platform/tool-assembly.ts and
 * src/core/services/tool-service.ts).
 */
export function createTaskTools(
  manager: DispatchManager,
  directory: string,
): Record<string, ReturnType<typeof defineTool>> {
  return {
    task_search: createTaskSearchTool(manager, directory),
    task_budget: createTaskBudgetTool(manager),
    task_graph: createTaskGraphTool(manager),
    task_retry: createTaskRetryTool(manager),
    task_chronology: createTaskChronologyTool(manager),
    task_export: createTaskExportTool(manager, directory),
  };
}
