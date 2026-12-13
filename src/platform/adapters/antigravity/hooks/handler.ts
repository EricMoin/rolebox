/**
 * Antigravity lifecycle hook handler (`hooks.json` command contract).
 *
 * Implements Antigravity's camelCase protojson hook protocol:
 *   - `SessionStart`: activates workspace `defaultRole` (from `.rolebox/config.json`)
 *     and injects the role's prompt via `injectSteps`.
 *   - `PreInvocation`: injects the active role's prompt whenever `role_switch`
 *     activated a role not yet injected into the conversation trajectory.
 *   - `PreToolUse`: enforces the active role's `tools` and `permission.deny`
 *     policies, returning `{ decision: "deny", reason }` when blocked and
 *     `{ decision: "allow" }` otherwise (per Antigravity's `PreToolUse`
 *     contract, `decision` is required and `"allow"` delegates to the next hook
 *     or default permission policy without auto-approving prompts).
 *   - `PostToolUse`: keeps session metadata (`transcriptPath`, `workspaceDir`)
 *     fresh for the MCP session reader.
 *   - `Stop`: honors a one-shot pending continuation when `continuationActive`
 *     is `false` and the turn completed normally (`NO_TOOL_CALL`).
 */

import { applyProjectConfig, loadProjectConfig } from "../../../../project-config.ts";
import { bootstrapRoles } from "../../../../resolver/bootstrap.ts";
import { resolveRoleboxDirectories } from "../../../factory.ts";
import { findGraphWorkerRole } from "../../../../prompt/graph-worker.ts";
import type { ResolvedRole, ResolvedSubAgent } from "../../../../types.ts";
import {
  ANTIGRAVITY_POLICY_EXEMPT_TOOLS,
  antigravityRoleToolAllowed,
  hasAntigravityMcpPrefix,
  isRoleboxMcpServerName,
  normalizeAntigravityToolName,
} from "../tool-policy.ts";
import { AntigravitySessionStateStore } from "./state.ts";

/** One-shot worker launch marker embedded in worker launch prompts. */
export const WORKER_LAUNCH_MARKER_RE = /<!--\s*rolebox-worker-launch:([a-f0-9-]+)\s*-->/i;

/** Format the single-use worker launch marker comment for worker prompts. */
export function formatWorkerLaunchMarker(token: string): string {
  return `<!-- rolebox-worker-launch:${token} -->`;
}

function extractWorkerLaunchTokensFromInvokeSubagent(args?: Record<string, unknown>): string[] {
  if (!args) return [];
  const prompts: string[] = [];
  if (typeof args.Prompt === "string") prompts.push(args.Prompt);
  if (typeof args.prompt === "string") prompts.push(args.prompt);
  if (Array.isArray(args.Subagents)) {
    for (const item of args.Subagents) {
      if (typeof item === "object" && item !== null && !Array.isArray(item)) {
        const rec = item as Record<string, unknown>;
        if (typeof rec.Prompt === "string") prompts.push(rec.Prompt);
        if (typeof rec.prompt === "string") prompts.push(rec.prompt);
      }
    }
  }
  const tokens: string[] = [];
  for (const text of prompts) {
    const match = WORKER_LAUNCH_MARKER_RE.exec(text);
    if (match?.[1]) tokens.push(match[1]);
  }
  return tokens;
}

/**
 * Correlate a newly launched graph worker conversation via its one-shot host
 * launch token (works across both `ConversationService` and host-driven
 * `invoke_subagent` launches) and record the host-trusted confirmation.
 *
 * Fails closed when a launch marker is present but expired or invalid: marks
 * the conversation as a rejected worker so `defaultRole` cannot hijack it and
 * `PreToolUse` denies tool calls rather than falling back to unrestricted mode.
 */
function correlatePendingWorkerLaunch(
  store: AntigravitySessionStateStore,
  conversationId: string,
  workspaceDir: string,
  input: AntigravityHookInput,
): "matched" | "rejected" | "none" {
  if (typeof input.lastUserInput !== "string") return "none";
  const launchMatch = WORKER_LAUNCH_MARKER_RE.exec(input.lastUserInput);
  if (!launchMatch?.[1]) return "none";
  const result = store.consumeWorkerLaunchResult(launchMatch[1]);
  if (result.kind === "matched") {
    store.update(conversationId, {
      activeRoleId: result.roleId,
      injectedRoleId: result.roleId,
      isWorker: true,
      workspaceDir: result.workspaceDir,
      launchRejectedReason: undefined,
      ...(result.workerGraph ? { workerGraph: result.workerGraph } : {}),
    });

    if (result.workerGraph) {
      store.recordConfirmedWorker({
        ...result.workerGraph,
        conversationId,
        workspaceDir: result.workspaceDir,
        confirmedAt: Date.now(),
      });
    }
    return "matched";
  }

  const reason =
    result.kind === "expired"
      ? `Antigravity graph worker launch token for role '${result.roleId}' has expired; refusing unauthenticated worker execution.`
      : "Antigravity graph worker launch token is invalid or already consumed; refusing unauthenticated worker execution.";
  store.update(conversationId, {
    activeRoleId: null,
    injectedRoleId: null,
    isWorker: true,
    workspaceDir: result.kind === "expired" ? result.workspaceDir : workspaceDir,
    launchRejectedReason: reason,
  });
  return "rejected";
}

// ── Wire Shapes (Antigravity protojson camelCase) ────────────────────────────

export interface AntigravityHookToolCall {
  id?: string;
  name: string;
  args?: Record<string, unknown>;
}

export interface AntigravityHookInput {
  hookEventName?: string;
  conversationId?: string;
  workspacePaths?: string[];
  transcriptPath?: string;
  artifactDirectoryPath?: string;
  modelName?: string;
  lastUserInput?: string;
  cwd?: string;
  toolCall?: AntigravityHookToolCall;
  stepIdx?: number;
  error?: string;
  invocationNum?: number;
  initialNumSteps?: number;
  executionNum?: number;
  terminationReason?: string;
  fullyIdle?: boolean;
  continuationActive?: boolean;
}

export type AntigravityInjectStep =
  | { systemMessage: { systemMessage: string; metadata?: Record<string, unknown> } }
  | { userMessage: string }
  | { errorMessage: { userMessage: string } };

export type AntigravityHookOutput =
  | Record<string, never>
  | { injectSteps?: AntigravityInjectStep[]; terminationBehavior?: "" | "terminate" | "force_continue" }
  | {
      decision: "allow" | "auto_approve" | "deny" | "ask" | "force_ask" | "deny_unless_prior_grant";
      reason?: string;
      overwrite?: Record<string, unknown>;
      permissionOverrides?: string[];
    }
  | { overwriteResult?: string }
  | { decision: "continue" | "stop"; reason?: string };

export interface AntigravityHookHandlerOptions {
  /** Inject a custom state store (for isolated tests). */
  stateStore?: AntigravitySessionStateStore;
  /** Inject a custom role loader (for fast deterministic tests). */
  loadRoles?: (workspaceDir: string) => Promise<ResolvedRole[]>;
}

// ── Helpers ──────────────────────────────────────────────────────────────────

/**
 * Neutral pass-through decision required by Antigravity's `PreToolUse`
 * contract (`decision: "allow"` delegates to the next hook or default policy,
 * whereas omitting `decision` causes Antigravity to deny the tool call).
 */
const PRE_TOOL_ALLOW: AntigravityHookOutput = { decision: "allow" };

interface ResolvedPreToolTarget {
  displayName: string;
  policyName: string;
  normalized: string;
  isRoleboxMcp: boolean;
}

function trimmedField(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function asHookToolCall(value: unknown): AntigravityHookToolCall | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  const name = typeof record.name === "string" && record.name.length > 0 ? record.name : undefined;
  if (!name) return undefined;
  const args =
    typeof record.args === "object" && record.args !== null && !Array.isArray(record.args)
      ? (record.args as Record<string, unknown>)
      : undefined;
  return {
    ...(typeof record.id === "string" ? { id: record.id } : {}),
    name,
    ...(args ? { args } : {}),
  };
}

/**
 * Unwrap Antigravity's default lazy MCP wrapper (`call_mcp_tool`) when it
 * targets the rolebox MCP server so conversation attribution, exempt tools,
 * and role tool policies apply to the actual rolebox tool name.
 */
function resolvePreToolTarget(toolCall: AntigravityHookToolCall): ResolvedPreToolTarget {
  const rawName = toolCall.name;
  if (rawName === "call_mcp_tool") {
    const serverName =
      typeof toolCall.args?.ServerName === "string" ? toolCall.args.ServerName.trim() : "";
    const innerToolName =
      typeof toolCall.args?.ToolName === "string" ? toolCall.args.ToolName.trim() : "";
    if (isRoleboxMcpServerName(serverName) && innerToolName.length > 0) {
      return {
        displayName: innerToolName,
        policyName: innerToolName,
        normalized: normalizeAntigravityToolName(innerToolName),
        isRoleboxMcp: true,
      };
    }
    return {
      displayName: rawName,
      policyName: rawName,
      normalized: rawName,
      isRoleboxMcp: false,
    };
  }

  if (hasAntigravityMcpPrefix(rawName)) {
    return {
      displayName: rawName,
      policyName: rawName,
      normalized: normalizeAntigravityToolName(rawName),
      isRoleboxMcp: true,
    };
  }

  return {
    displayName: rawName,
    policyName: rawName,
    normalized: rawName,
    isRoleboxMcp: false,
  };
}

function resolveWorkspaceDir(input: AntigravityHookInput): string {
  if (typeof input.cwd === "string" && input.cwd.trim().length > 0) {
    return input.cwd.trim();
  }
  const firstWorkspacePath = Array.isArray(input.workspacePaths)
    ? input.workspacePaths[0]
    : undefined;
  if (typeof firstWorkspacePath === "string" && firstWorkspacePath.trim().length > 0) {
    return firstWorkspacePath.trim();
  }
  return process.cwd();
}

/**
 * Load resolved roles for a hook invocation WITHOUT mutating filesystem skill
 * symlinks (unlike `initializeRoleboxRuntime`, which calls `syncBuiltinSkills`).
 */
async function defaultLoadRoles(workspaceDir: string): Promise<ResolvedRole[]> {
  const dirs = resolveRoleboxDirectories({
    workingDir: workspaceDir,
    platformId: "antigravity",
  });
  const { resolvedRoles } = await bootstrapRoles({
    roleboxDir: dirs.roleboxDir,
    globalSkillsDir: dirs.globalSkillsDir,
    configDir: dirs.configDir,
    platformId: dirs.platformId,
    builtinDir: dirs.builtinDir,
    roleFunctionsMap: new Map(),
  });
  const projectConfig = loadProjectConfig(workspaceDir);
  if (projectConfig) {
    applyProjectConfig(resolvedRoles, projectConfig);
  }
  return resolvedRoles;
}

/** Build the system message injected when a role becomes active in Antigravity. */
export function buildRoleActivationMessage(role: ResolvedRole | ResolvedSubAgent): string {
  const sections = [
    `[rolebox] Active role: ${role.id} (${role.config.name || role.id})`,
    role.prompt,
  ];

  if (role.skills.length > 0) {
    sections.push(
      "Role skills available via `load_role_skill`:",
      ...role.skills.map((skill) => `- ${skill.name}: ${skill.description}`),
    );
  }

  if (role.subagents.length > 0) {
    sections.push(
      "Direct private children available as `graph_declare` node agents:",
      ...role.subagents.map((child) => `- ${child.id}: ${child.config.description}`),
    );
  }

  return sections.filter(Boolean).join("\n\n");
}

function recordHookMetadataIfChanged(
  store: AntigravitySessionStateStore,
  conversationId: string,
  workspaceDir: string,
  input: AntigravityHookInput,
): void {
  const existing = store.read(conversationId);
  const transcriptPath =
    typeof input.transcriptPath === "string" && input.transcriptPath.length > 0
      ? input.transcriptPath
      : undefined;
  const artifactDirectoryPath =
    typeof input.artifactDirectoryPath === "string" && input.artifactDirectoryPath.length > 0
      ? input.artifactDirectoryPath
      : undefined;

  const unchanged =
    existing !== null &&
    existing.workspaceDir === workspaceDir &&
    (transcriptPath === undefined || existing.transcriptPath === transcriptPath) &&
    (artifactDirectoryPath === undefined || existing.artifactDirectoryPath === artifactDirectoryPath);
  if (unchanged) return;

  store.update(conversationId, {
    workspaceDir,
    ...(transcriptPath !== undefined ? { transcriptPath } : {}),
    ...(artifactDirectoryPath !== undefined ? { artifactDirectoryPath } : {}),
  });
}

// ── Main Handler ─────────────────────────────────────────────────────────────

/**
 * Process one Antigravity lifecycle hook payload and return the JSON object to
 * print on stdout. Never throws on normal inputs; unknown events return `{}`.
 */
export async function handleAntigravityHook(
  input: AntigravityHookInput,
  options: AntigravityHookHandlerOptions = {},
): Promise<AntigravityHookOutput> {
  const raw = input as unknown as Record<string, unknown>;
  const event = trimmedField(raw.hookEventName);
  if (!event) return {};
  const rawConversationId = raw.conversationId;
  if (
    rawConversationId !== undefined &&
    rawConversationId !== null &&
    typeof rawConversationId !== "string"
  ) {
    return event === "PreToolUse"
      ? { decision: "deny", reason: "Invalid conversationId in PreToolUse hook payload." }
      : {};
  }
  const conversationId = trimmedField(rawConversationId);
  if (!conversationId) return event === "PreToolUse" ? PRE_TOOL_ALLOW : {};

  const store = options.stateStore ?? new AntigravitySessionStateStore();
  const loadRoles = options.loadRoles ?? defaultLoadRoles;
  const workspaceDir = resolveWorkspaceDir(input);

  switch (event) {
    case "SessionStart": {
      recordHookMetadataIfChanged(store, conversationId, workspaceDir, input);

      // Correlate a graph worker launched via CreateConversation or host-driven
      // invoke_subagent before defaultRole activation can hijack it.
      if (correlatePendingWorkerLaunch(store, conversationId, workspaceDir, input) !== "none") {
        return {};
      }

      const existing = store.read(conversationId);
      if (!existing?.isWorker) {
        store.recordWorkspaceConversation(workspaceDir, conversationId);
      }

      // Already injected (e.g. graph worker whose initial prompt carries the role).
      if (existing?.activeRoleId && existing.injectedRoleId === existing.activeRoleId) {
        return {};
      }

      let targetRoleId = existing?.activeRoleId ?? null;
      if (!targetRoleId && !existing?.isWorker) {
        const projectConfig = loadProjectConfig(workspaceDir);
        if (projectConfig?.defaultRole) {
          targetRoleId = projectConfig.defaultRole;
        }
      }

      if (!targetRoleId) return {};

      const roles = await loadRoles(workspaceDir);
      const role = findGraphWorkerRole(roles, targetRoleId);
      if (!role) return {};

      store.update(conversationId, {
        activeRoleId: role.id,
        injectedRoleId: role.id,
      });

      return {
        injectSteps: [
          {
            systemMessage: {
              systemMessage: buildRoleActivationMessage(role),
            },
          },
        ],
      };
    }

    case "PreInvocation": {
      recordHookMetadataIfChanged(store, conversationId, workspaceDir, input);
      const existing = store.read(conversationId);
      if (!existing?.isWorker) {
        correlatePendingWorkerLaunch(store, conversationId, workspaceDir, input);
      }
      const state = store.read(conversationId);
      if (state?.launchRejectedReason) {
        return {
          injectSteps: [{ errorMessage: { userMessage: state.launchRejectedReason } }],
          terminationBehavior: "terminate",
        };
      }
      if (!state?.isWorker) {
        store.recordWorkspaceConversation(workspaceDir, conversationId);
      }
      if (!state?.activeRoleId || state.activeRoleId === state.injectedRoleId) {
        return {};
      }

      const roles = await loadRoles(workspaceDir);
      const role = findGraphWorkerRole(roles, state.activeRoleId);
      if (!role) return {};

      store.update(conversationId, { injectedRoleId: role.id });
      return {
        injectSteps: [
          {
            systemMessage: {
              systemMessage: buildRoleActivationMessage(role),
            },
          },
        ],
      };
    }

    case "PreToolUse": {
      const rawToolCall = raw.toolCall;
      const toolCall = asHookToolCall(rawToolCall);
      if (rawToolCall !== undefined && rawToolCall !== null && !toolCall) {
        return {
          decision: "deny",
          reason: "Invalid toolCall in PreToolUse hook payload.",
        };
      }
      if (!toolCall) {
        return PRE_TOOL_ALLOW;
      }

      let state = store.read(conversationId);
      if (
        !state?.isWorker &&
        correlatePendingWorkerLaunch(store, conversationId, workspaceDir, input) !== "none"
      ) {
        state = store.read(conversationId);
      }
      if (state?.launchRejectedReason) {
        return {
          decision: "deny",
          reason: state.launchRejectedReason,
        };
      }
      const effectiveWorkspaceDir = state?.workspaceDir ?? workspaceDir;
      const target = resolvePreToolTarget(toolCall);

      const allowWithBridge = (): AntigravityHookOutput => {
        // Bridge host-trusted conversationId to the shared stdio MCP server
        // ONLY for permitted rolebox MCP calls so denied calls never pollute
        // the pending-call attribution queue.
        if (target.isRoleboxMcp) {
          store.recordPendingToolCall(effectiveWorkspaceDir, target.normalized, conversationId);
        }
        return PRE_TOOL_ALLOW;
      };

      if (!state?.activeRoleId) return allowWithBridge();
      if (ANTIGRAVITY_POLICY_EXEMPT_TOOLS.has(target.normalized)) return allowWithBridge();

      const roles = await loadRoles(effectiveWorkspaceDir);
      if (antigravityRoleToolAllowed(roles, state.activeRoleId, target.policyName)) {
        // Antigravity requires an explicit decision on PreToolUse; "allow"
        // delegates to the next hook or Antigravity's default permission policy.
        return allowWithBridge();
      }

      return {
        decision: "deny",
        reason: `Active rolebox role '${state.activeRoleId}' disables tool '${target.displayName}'.`,
      };
    }

    case "PostToolUse": {
      recordHookMetadataIfChanged(store, conversationId, workspaceDir, input);
      const toolCall = asHookToolCall(raw.toolCall);
      if (toolCall?.name === "invoke_subagent" && !trimmedField(raw.error)) {
        for (const token of extractWorkerLaunchTokensFromInvokeSubagent(toolCall.args)) {
          store.markWorkerLaunchDispatched(token);
        }
      }
      if (toolCall) {
        const target = resolvePreToolTarget(toolCall);
        if (target.isRoleboxMcp) {
          store.clearPendingToolCall(conversationId, target.normalized);
        }
      }
      return {};
    }

    case "PostInvocation": {
      return {};
    }

    case "Stop": {
      const state = store.read(conversationId);
      const errorText = trimmedField(raw.error);
      const terminationReason = trimmedField(raw.terminationReason);
      const isNormalStop = !errorText && (!terminationReason || terminationReason === "NO_TOOL_CALL");

      // 1. If a one-shot continuation is queued on a normal non-continuing stop,
      //    continue execution instead of treating this as a terminal stop.
      if (isNormalStop && input.continuationActive !== true && state?.pendingContinuation) {
        const reason = state.pendingContinuation;
        store.update(conversationId, { pendingContinuation: undefined });
        return {
          decision: "continue",
          reason,
        };
      }

      // 2. Intermediate / guarded stops (background work still running or
      //    continuation loop-guard stop) must not prematurely finalize a worker.
      if (isNormalStop && (input.continuationActive === true || input.fullyIdle === false)) {
        return {};
      }

      // 3. Final stop: record worker terminal state at most once (idempotent).
      if (state?.isWorker && state.workerGraph && !state.workerStopped) {
        const { graphId, nodeId, attemptId } = state.workerGraph;
        if (!store.readWorkerTerminal(graphId, attemptId)) {
          const reason = errorText || terminationReason || "STOP";
          store.recordWorkerTerminal({
            graphId,
            nodeId,
            attemptId,
            conversationId,
            outcome: isNormalStop ? "completed" : "failed",
            reason,
            stoppedAt: Date.now(),
          });
        }
        store.update(conversationId, { workerStopped: true });
      }

      return {};
    }

    default:
      return {};
  }
}
