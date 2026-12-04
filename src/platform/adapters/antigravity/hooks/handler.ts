/**
 * Antigravity lifecycle hook handler (`hooks.json` command contract).
 *
 * Implements Antigravity's camelCase protojson hook protocol:
 *   - `SessionStart`: activates workspace `defaultRole` (from `.rolebox/config.json`)
 *     and injects the role's prompt via `injectSteps`.
 *   - `PreInvocation`: injects the active role's prompt whenever `role_switch`
 *     activated a role not yet injected into the conversation trajectory.
 *   - `PreToolUse`: enforces the active role's `tools` and `permission.deny`
 *     policies, returning `{ decision: "deny", reason }` when blocked and `{}`
 *     otherwise (never overriding Antigravity's native permission prompts with
 *     an unconditional `"allow"`).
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
  antigravityRoleToolAllowed,
  hasAntigravityMcpPrefix,
  isAntigravityNativeToolName,
  normalizeAntigravityToolName,
} from "../tool-policy.ts";
import { AntigravitySessionStateStore } from "./state.ts";

/** One-shot worker launch marker embedded in `CreateConversation` worker prompts. */
export const WORKER_LAUNCH_MARKER_RE = /<!--\s*rolebox-worker-launch:([a-f0-9-]+)\s*-->/i;

/** Format the single-use worker launch marker comment for `CreateConversation`. */
export function formatWorkerLaunchMarker(token: string): string {
  return `<!-- rolebox-worker-launch:${token} -->`;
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
  | { decision: "allow" | "deny" | "ask" | "force_ask"; reason?: string; overwrite?: Record<string, unknown> }
  | { overwriteResult?: string }
  | { decision: "continue" | "stop"; reason?: string };

export interface AntigravityHookHandlerOptions {
  /** Inject a custom state store (for isolated tests). */
  stateStore?: AntigravitySessionStateStore;
  /** Inject a custom role loader (for fast deterministic tests). */
  loadRoles?: (workspaceDir: string) => Promise<ResolvedRole[]>;
}

// ── Helpers ──────────────────────────────────────────────────────────────────

/** Tools that remain usable so a session can always inspect or switch roles or submit graph outcomes. */
const POLICY_EXEMPT_TOOLS = new Set([
  "graph_submit_outcome",
  "role_list",
  "role_current",
  "role_switch",
]);

function resolveWorkspaceDir(input: AntigravityHookInput): string {
  if (typeof input.cwd === "string" && input.cwd.trim().length > 0) {
    return input.cwd.trim();
  }
  if (Array.isArray(input.workspacePaths) && typeof input.workspacePaths[0] === "string" && input.workspacePaths[0].trim().length > 0) {
    return input.workspacePaths[0].trim();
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
  const event = input.hookEventName?.trim();
  const conversationId = input.conversationId?.trim();
  if (!event || !conversationId) return {};

  const store = options.stateStore ?? new AntigravitySessionStateStore();
  const loadRoles = options.loadRoles ?? defaultLoadRoles;
  const workspaceDir = resolveWorkspaceDir(input);

  switch (event) {
    case "SessionStart": {
      recordHookMetadataIfChanged(store, conversationId, workspaceDir, input);

      // Correlate a graph worker even if SessionStart fires before
      // CreateConversation returns the worker's conversationId.
      if (typeof input.lastUserInput === "string") {
        const launchMatch = WORKER_LAUNCH_MARKER_RE.exec(input.lastUserInput);
        if (launchMatch?.[1]) {
          const pendingWorker = store.consumeWorkerLaunch(launchMatch[1]);
          if (pendingWorker) {
            store.update(conversationId, {
              activeRoleId: pendingWorker.roleId,
              injectedRoleId: pendingWorker.roleId,
              isWorker: true,
              workspaceDir: pendingWorker.workspaceDir,
            });
            return {};
          }
        }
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
      const state = store.read(conversationId);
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
      const toolName = input.toolCall?.name;
      if (typeof toolName !== "string" || toolName.length === 0) return {};

      const state = store.read(conversationId);
      const effectiveWorkspaceDir = state?.workspaceDir ?? workspaceDir;
      const normalized = normalizeAntigravityToolName(toolName);

      // Bridge host-trusted conversationId to the shared stdio MCP server for
      // non-native (MCP) tool calls before enforcing role policies.
      if (hasAntigravityMcpPrefix(toolName) || !isAntigravityNativeToolName(toolName)) {
        store.recordPendingToolCall(effectiveWorkspaceDir, normalized, conversationId);
      }

      if (!state?.activeRoleId) return {};
      if (POLICY_EXEMPT_TOOLS.has(normalized)) return {};

      const roles = await loadRoles(effectiveWorkspaceDir);
      if (antigravityRoleToolAllowed(roles, state.activeRoleId, toolName)) {
        // Return empty object rather than "allow" so Antigravity's native
        // permission/approval policy remains authoritative.
        return {};
      }

      return {
        decision: "deny",
        reason: `Active rolebox role '${state.activeRoleId}' disables tool '${toolName}'.`,
      };
    }

    case "PostToolUse": {
      recordHookMetadataIfChanged(store, conversationId, workspaceDir, input);
      return {};
    }

    case "PostInvocation": {
      return {};
    }

    case "Stop": {
      if (input.continuationActive === true) return {};
      if (input.terminationReason && input.terminationReason !== "NO_TOOL_CALL") return {};

      const state = store.read(conversationId);
      if (!state?.pendingContinuation) return {};

      const reason = state.pendingContinuation;
      store.update(conversationId, { pendingContinuation: undefined });
      return {
        decision: "continue",
        reason,
      };
    }

    default:
      return {};
  }
}
