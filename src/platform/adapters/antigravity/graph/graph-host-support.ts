/**
 * Pure helpers for the Antigravity declared-graph host: worker prompt
 * construction, host-driven dispatch payloads, target validation, and tool
 * result parsing/augmentation.
 */

import type { ResolvedRole, ResolvedSubAgent } from "../../../../types.ts";
import type { ToolResult } from "../../../types.ts";
import type { OutcomeDispatchRequest } from "../../../../graph/outcome/dispatch-effects.ts";
import {
  buildAttemptDeliveryPrompt,
  type DeliveredInputView,
} from "../../../../graph/host/index.ts";
import {
  buildGraphWorkerToolGrantBlock,
  findGraphWorkerRole,
} from "../../../../prompt/graph-worker.ts";
import { formatWorkerLaunchMarker } from "../hooks/handler.ts";
import { antigravityAgentName, mapAntigravityModelTier } from "../installation/agents.ts";
import { antigravityConfigToolAllowed } from "../tool-policy.ts";
import type {
  AntigravityDefineSubagentSpec,
  AntigravitySubagentDispatch,
  AntigravitySubagentModel,
  AntigravityUnrecoverableDispatch,
} from "./graph-host-types.ts";

export const DEFAULT_HOST_DRIVEN_LAUNCH_TTL_MS = 30 * 60_000;
export const HOST_DRIVEN_NEXT_ACTION =
  "Launch each entry in pending_subagent_dispatches using Antigravity's native define_subagent " +
  "(when define_subagent is present and not yet defined in this conversation) and invoke_subagent " +
  "tools. Workers settle outcomes via graph_submit_outcome. After workers report back, call " +
  "graph_wait or graph_status to pick up downstream dispatches or final results.";
export const HOST_DRIVEN_DISPATCH_REQUIRED_REASON =
  "Launch the ready Antigravity subagent worker(s) listed in pending_subagent_dispatches " +
  "via define_subagent (if present) and invoke_subagent, then wait for them to finish or call graph_wait again.";
const NATIVE_WORKER_TOOL_INSTRUCTION =
  "Use native Antigravity tools for file and shell operations and call `graph_submit_outcome` " +
  "to settle your explicit attempt outcome.";
export const WORKER_STOPPED_WITH_ERROR_REASON = "Antigravity subagent worker stopped with an error";

export function isRunActive(phase: string | undefined): boolean {
  return phase === "executing" || phase === "ready";
}

export function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  return value as Record<string, unknown>;
}

export function hasStringOutput(value: unknown): value is { output: string } {
  const record = asRecord(value);
  return record !== undefined && typeof record.output === "string";
}

export function toolResultText(result: unknown): string | undefined {
  if (typeof result === "string") return result;
  return hasStringOutput(result) ? result.output : undefined;
}

export function buildWorkerAttemptPromptParts(
  request: OutcomeDispatchRequest,
  inputView: DeliveredInputView | undefined,
): string[] {
  return [
    buildAttemptDeliveryPrompt(request, inputView),
    buildGraphWorkerToolGrantBlock(request.declaredTools, request.toolPresentation),
    NATIVE_WORKER_TOOL_INSTRUCTION,
  ];
}

export function mapSubagentModel(role: ResolvedRole | ResolvedSubAgent): AntigravitySubagentModel {
  const tier = mapAntigravityModelTier(role.id, role.config.model, []);
  return tier === "inherit" || tier === "flash_lite" || tier === "flash" || tier === "pro"
    ? tier
    : "inherit";
}

export function attemptKey(graphId: string, attemptId: string): string {
  return `${graphId}\0${attemptId}`;
}

function formatSubagentRoleTitle(role: ResolvedRole | ResolvedSubAgent, nodeId: string): string {
  const base = (role.config.name || role.id || nodeId).trim().replace(/\s+/g, " ");
  const words = base.split(" ").filter(Boolean);
  if (words.length >= 2 && words.length <= 5) return base;
  if (words.length > 5) return words.slice(0, 5).join(" ");
  return `${base || nodeId} Worker`;
}

function buildPrivateWorkerSystemPrompt(role: ResolvedSubAgent): string {
  const sections = [
    role.prompt,
    "## Rolebox Graph Worker",
    `Your canonical rolebox agent ID is ${JSON.stringify(role.id)}.`,
    "Follow the attempt instructions in your prompt and call `graph_submit_outcome` to settle your declared outcome.",
  ];
  if (role.skills.length > 0) {
    sections.push(
      "Role skills available via `load_role_skill`:",
      ...role.skills.map((skill) => `- ${skill.name}: ${skill.description}`),
    );
  }
  return sections.filter(Boolean).join("\n\n");
}

function roleAllowsWriteTools(role: ResolvedRole | ResolvedSubAgent): boolean {
  return (
    antigravityConfigToolAllowed(role.config, "edit_file") ||
    antigravityConfigToolAllowed(role.config, "write_file") ||
    antigravityConfigToolAllowed(role.config, "run_command")
  );
}

export function resolveGraphIdArg(input: Record<string, unknown>): string | undefined {
  if (typeof input.graph_id === "string" && input.graph_id.trim().length > 0) {
    return input.graph_id.trim();
  }
  const decl = input.declaration;
  if (typeof decl === "string") {
    try {
      const parsed = asRecord(JSON.parse(decl));
      const id = parsed?.id ?? parsed?.name;
      return typeof id === "string" && id.trim().length > 0 ? id.trim() : undefined;
    } catch {
      return undefined;
    }
  }
  const record = asRecord(decl);
  const id = record?.id ?? record?.name;
  return typeof id === "string" && id.trim().length > 0 ? id.trim() : undefined;
}

export function buildHostDrivenDispatch(
  role: ResolvedRole | ResolvedSubAgent,
  request: OutcomeDispatchRequest,
  inputView: DeliveredInputView | undefined,
  launchToken: string,
): AntigravitySubagentDispatch {
  const isPrivateChild = "parentId" in role;
  const nativeName = antigravityAgentName(role.id);
  const model = mapSubagentModel(role);

  const promptParts = [
    formatWorkerLaunchMarker(launchToken),
    ...buildWorkerAttemptPromptParts(request, inputView),
  ].filter(Boolean);

  const defineSubagent: AntigravityDefineSubagentSpec | undefined = isPrivateChild
    ? {
        Name: nativeName,
        Description: role.config.description.trim() || `Rolebox graph worker ${role.id}`,
        SystemPrompt: buildPrivateWorkerSystemPrompt(role),
        EnableMCPTools: true,
        EnableWriteTools: roleAllowsWriteTools(role),
        EnableSubagentTools: false,
      }
    : undefined;

  return {
    graph_id: request.graphId,
    node_id: request.nodeId,
    attempt_id: request.attemptId,
    agent: role.id,
    role_name: role.config.name || role.id,
    model,
    launch_token: launchToken,
    ...(defineSubagent ? { define_subagent: defineSubagent } : {}),
    invoke_subagent: {
      TypeName: nativeName,
      Role: formatSubagentRoleTitle(role, request.nodeId),
      Model: model,
      Prompt: promptParts.join("\n\n"),
    },
  };
}

export function validateAntigravityGraphTargets(
  roles: readonly ResolvedRole[],
  declaration: unknown,
  actor: string,
): void {
  let value = declaration;
  if (typeof value === "string") {
    try {
      value = JSON.parse(value);
    } catch {
      return;
    }
  }
  const nodes = asRecord(value)?.nodes;
  if (!Array.isArray(nodes)) return;

  const own = findGraphWorkerRole(roles, actor);
  const allowed = new Set([
    ...roles.map((role) => role.id),
    ...(own?.subagents.map((child) => child.id) ?? []),
  ]);

  for (const node of nodes) {
    const record = asRecord(node);
    if (typeof record?.agent === "string" && !allowed.has(record.agent)) {
      throw new Error(
        "Antigravity graph targets must be public roles or a direct private child of the acting role",
      );
    }
    const presentation = asRecord(record?.toolPresentation);
    if (presentation && presentation.mode !== "native") {
      throw new Error("Antigravity graph workers currently support native tool presentation only");
    }
    const budget = asRecord(record?.budget);
    if (
      budget &&
      ["max_input_tokens", "max_output_tokens", "max_cost_usd"].some((key) =>
        Object.hasOwn(budget, key),
      )
    ) {
      throw new Error(
        "Antigravity graph workers do not yet report measured token/cost usage. " +
          "Use execution-count and timeout budgets instead of token/cost ceilings.",
      );
    }
  }
}

export function extractToolGraphId(
  toolName: string,
  input: Record<string, unknown>,
  result: ToolResult,
): string | undefined {
  const raw = toolResultText(result);
  if (raw) {
    try {
      const parsed = asRecord(JSON.parse(raw));
      if (typeof parsed?.graph_id === "string" && parsed.graph_id.trim().length > 0) {
        return parsed.graph_id.trim();
      }
    } catch {
      // Non-JSON text output (e.g. graph_status summary).
    }
  }
  if (toolName === "graph_declare" || toolName === "graph_status" || toolName === "graph_control") {
    return resolveGraphIdArg(input);
  }
  return undefined;
}

export function augmentToolResultWithHostDispatches(
  toolName: string,
  result: ToolResult,
  pending: AntigravitySubagentDispatch[],
  lost: AntigravityUnrecoverableDispatch[],
): ToolResult {
  if (pending.length === 0 && lost.length === 0) {
    return result;
  }

  const augmentText = (text: string): string => {
    try {
      const parsed = asRecord(JSON.parse(text));
      if (parsed) {
        return JSON.stringify(
          {
            ...parsed,
            execution_mode: "antigravity_subagent",
            ...(pending.length > 0
              ? { pending_subagent_dispatches: pending, next_action: HOST_DRIVEN_NEXT_ACTION }
              : {}),
            ...(lost.length > 0 ? { unrecoverable_dispatches: lost } : {}),
          },
          null,
          2,
        );
      }
    } catch {
      // Text format (e.g. graph_status summary/tree).
    }
    const parts = [text];
    if (pending.length > 0) {
      parts.push(
        "",
        "## Pending Antigravity Subagent Dispatches",
        HOST_DRIVEN_NEXT_ACTION,
        "```json",
        JSON.stringify(pending, null, 2),
        "```",
      );
    }
    if (lost.length > 0) {
      parts.push(
        "",
        "## Unrecoverable Antigravity Subagent Dispatches",
        ...lost.map((item) => `- ${item.attempt_id}: ${item.reason}`),
      );
    }
    return parts.join("\n");
  };

  if (typeof result === "string") {
    return augmentText(result);
  }
  if (hasStringOutput(result)) {
    return {
      ...result,
      output: augmentText(result.output),
    };
  }
  return result;
}
