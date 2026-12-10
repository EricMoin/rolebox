/**
 * Antigravity MCP server entry point — the stdio process launched by
 * `{configDir}/plugins/rolebox/mcp_config.json` (or `rolebox mcp --harness antigravity`).
 *
 * Boots the shared rolebox runtime for the Antigravity harness: resolves
 * directories under `$ANTIGRAVITY_CONFIG_DIR` / `~/.gemini/config` (or a local
 * `./rolebox` workspace tree), loads and resolves roles, applies `.rolebox/config.json`,
 * syncs skill symlinks and native custom-agent `.md` files, and serves the
 * canonical toolset (including `role_list`, `role_current`, `role_switch`,
 * `session_*`, `graph_*`, and gated `computer_*` / `browse_*` families) over
 * newline-delimited JSON-RPC 2.0 on stdin/stdout.
 *
 * Run directly with `node dist/entries/antigravity.js`.
 * Importing this module does NOT start the server or read stdin.
 *
 * @module
 */

import { randomUUID } from "node:crypto";
import { roleboxDataDir } from "../platform/paths.ts";
import { graphStoreRoot } from "../graph/store/schema.ts";
import {
  createCodexMcpServer,
  type CodexMcpServer,
} from "../platform/adapters/codex/mcp/server.ts";
import {
  createAntigravityRuntime,
  type AntigravityRuntimeOptions,
} from "../platform/adapters/antigravity/runtime.ts";
import { syncAntigravityAgents } from "../platform/adapters/antigravity/installation/agents.ts";
import type { CanonicalToolContext } from "../platform/types.ts";
import { createSubLogger } from "../logger.ts";
import {
  bootRoleboxMcp,
  buildMcpToolInstructions,
  resolveMcpPackageVersion,
  runDirectEntry,
  serveMcpStdio,
} from "./shared/mcp-entry.ts";

/** Environment variable Antigravity sets for the active conversation ID. */
export const ANTIGRAVITY_CONVERSATION_ID_ENV = "ANTIGRAVITY_CONVERSATION_ID";

/** Generic session attribution fallback environment variable. */
export const ROLEBOX_SESSION_ID_ENV = "ROLEBOX_SESSION_ID";

/** Fallback prefix when neither metadata nor environment supplies a conversation ID. */
export const DEFAULT_ANTIGRAVITY_SESSION_ID = "antigravity";

/**
 * Graph tools that either return credential-bearing host-driven dispatches or
 * mutate/authenticate graph execution. These tools require an unambiguous
 * host-supplied conversation ID (`_meta.conversationId`, env, or an unambiguous
 * `PreToolUse` bridge) and NEVER fall back to `latestWorkspaceConversation` or
 * `latestInteractiveConversation`.
 */
const STRICT_ATTRIBUTION_TOOLS = new Set([
  "graph_declare",
  "graph_submit_outcome",
  "graph_status",
  "graph_wait",
  "graph_control",
  "graph_audit",
]);

const log = createSubLogger("antigravity");

/**
 * Resolve the conversation/session ID for one Antigravity MCP call.
 * Precedence: per-call `_meta.conversationId` / `_meta.sessionId` / `_meta.threadId`,
 * then `ANTIGRAVITY_CONVERSATION_ID`, then `ROLEBOX_SESSION_ID`, then
 * initialize `clientInfo`, then the default fallback.
 */
export function resolveAntigravitySessionId(
  clientInfo: Record<string, unknown> | undefined,
  meta?: Record<string, unknown>,
  env: Readonly<Record<string, string | undefined>> = process.env,
): string {
  for (const key of ["conversationId", "sessionId", "sessionID", "session_id", "threadId"]) {
    const value = meta?.[key];
    if (typeof value === "string" && value.trim().length > 0) return value.trim();
  }

  const agyEnv = env[ANTIGRAVITY_CONVERSATION_ID_ENV]?.trim();
  if (agyEnv) return agyEnv;

  const override = env[ROLEBOX_SESSION_ID_ENV]?.trim();
  if (override) return override;

  if (clientInfo) {
    for (const key of ["conversationId", "sessionId", "sessionID", "session_id"]) {
      const value = clientInfo[key];
      if (typeof value === "string" && value.trim().length > 0) return value.trim();
    }
  }

  return DEFAULT_ANTIGRAVITY_SESSION_ID;
}

/**
 * Build the MCP `instructions` string matching only the tool families actually
 * registered on this Antigravity server.
 */
export function buildAntigravityInstructions(
  tools: Record<string, unknown>,
  options: { conversationServiceConfigured?: boolean } = {},
): string {
  const graphExecutionGuidance = options.conversationServiceConfigured
    ? "Workers launch as Antigravity conversations via ConversationService and settle explicit outcomes with graph_submit_outcome. " +
      ("graph_wait" in tools
        ? "Call graph_wait with the returned graph_id instead of polling graph_status repeatedly; on timeout, call graph_wait again with graph_id and run_id. " +
          "Continue dependent work only after status=complete, and use graph_control for lifecycle changes."
        : "Use graph_status to inspect progress and graph_control for lifecycle changes.")
    : "Graph execution runs in host-driven subagent mode (no ConversationService LS credentials required): " +
      "graph_declare, graph_status, graph_control, and graph_wait return pending_subagent_dispatches containing exact define_subagent (for private child roles) and invoke_subagent arguments. " +
      "Launch each ready worker with Antigravity's native define_subagent (when present) and invoke_subagent tools; workers settle outcomes via graph_submit_outcome. " +
      "Wait for worker notifications (or call graph_wait / graph_status) to collect downstream dispatches (status=dispatch_required) or final outcomes (status=complete), and use graph_control for lifecycle changes.";

  return buildMcpToolInstructions(tools, [
    ...("role_switch" in tools
      ? [
          "## Antigravity rolebox roles\n" +
            "Public roles are registered as native Antigravity custom agents named rolebox--<role-id>. " +
            "Use role_list to view installed roles, role_current to check the active role, and role_switch to activate or clear a role for this conversation. " +
            "Active role tool policies are enforced by the PreToolUse lifecycle hook and this MCP server.",
        ]
      : []),
    ...("graph_declare" in tools
      ? [
          "## Antigravity rolebox graph execution\n" +
            "Public roles and direct private children of the active role can be targeted in graph_declare. " +
            graphExecutionGuidance,
        ]
      : []),
  ]);
}

export interface StartAntigravityMcpServerOptions {
  output?: NodeJS.WritableStream;
  input?: NodeJS.ReadableStream;
  computerUse?: boolean;
  browseUse?: boolean;
  directory?: string;
  env?: Readonly<Record<string, string | undefined>>;
  client?: AntigravityRuntimeOptions["client"];
  stateStore?: AntigravityRuntimeOptions["stateStore"];
  appDataDirs?: AntigravityRuntimeOptions["appDataDirs"];
  pollIntervalMs?: number;
}

/**
 * Boot the Antigravity rolebox runtime and construct the stdio MCP server
 * without starting its read loop (call `serve()` or `handleLine()`).
 */
export async function startAntigravityMcpServer(
  options: StartAntigravityMcpServerOptions = {},
): Promise<CodexMcpServer> {
  const workingDir = options.directory ?? process.cwd();
  const boot = await bootRoleboxMcp({
    workingDir,
    platformId: "antigravity",
    computerUse: options.computerUse,
    browseUse: options.browseUse,
    log,
    syncNativeAgents: ({ resolvedRoles, directories, projectDir }) => syncAntigravityAgents(resolvedRoles, {
      configDir: directories.configDir,
      ...(projectDir ? { projectDir: workingDir } : {}),
    }),
  });
  const { directories, resolvedRoles, discovered, resolved, skipped, computerUseGate, browseUseGate } = boot;

  const runtime = createAntigravityRuntime({
    roles: resolvedRoles,
    directory: workingDir,
    storeRoot: graphStoreRoot(roleboxDataDir(), workingDir),
    computerUse: computerUseGate.enabled,
    browseUse: browseUseGate.enabled,
    env: options.env,
    client: options.client,
    stateStore: options.stateStore,
    appDataDirs: options.appDataDirs,
    pollIntervalMs: options.pollIntervalMs,
  });

  const tools = runtime.tools;
  let server: CodexMcpServer | undefined;
  const connectionId = randomUUID();
  const env = options.env ?? process.env;

  const contextFactory = async (
    info: { name: string; args: Record<string, unknown>; meta?: Record<string, unknown> },
    signal: AbortSignal,
  ): Promise<CanonicalToolContext> => {
    const supplied = resolveAntigravitySessionId(server?.clientInfo, info.meta, env);
    let sessionID: string;
    if (supplied !== DEFAULT_ANTIGRAVITY_SESSION_ID) {
      sessionID = supplied;
    } else {
      const strict = STRICT_ATTRIBUTION_TOOLS.has(info.name);
      // On a shared stdio MCP server where Antigravity does not send per-call
      // `_meta.conversationId`, prefer host-trusted `PreToolUse` pending-call
      // attribution. Strict graph tools fail closed on ambiguity and never fall
      // back to latest interactive conversation pointers.
      const bridged = runtime.sessions.stateStore.consumePendingToolCall(
        workingDir,
        info.name,
        Date.now(),
        strict ? { failClosedOnAmbiguous: true } : undefined,
      );
      if (bridged) {
        sessionID = bridged;
      } else if (!strict) {
        sessionID =
          runtime.sessions.stateStore.latestWorkspaceConversation(workingDir) ??
          runtime.sessions.stateStore.latestInteractiveConversation() ??
          `${supplied}:${connectionId}`;
      } else {
        sessionID = `${supplied}:${connectionId}:unattributed:${randomUUID()}`;
      }
    }
    const agent = runtime.sessions.agentOf(sessionID);
    return {
      sessionID,
      messageID: randomUUID(),
      agent,
      directory: workingDir,
      worktree: workingDir,
      abort: signal,
      metadata() {},
      async ask() {
        // Host MCP approvals remain governed by Antigravity's native permission layer.
      },
    };
  };

  server = createCodexMcpServer({
    tools,
    sandboxState: false,
    onClose: () => runtime.close(),
    instructions: buildAntigravityInstructions(tools, {
      conversationServiceConfigured: runtime.sessions.client.configured,
    }),
    serverVersion: resolveMcpPackageVersion(),
    input: options.input,
    output: options.output,
    contextFactory,
    onError(message: string): void {
      log.warn(message);
      process.stderr.write("[rolebox antigravity] " + message + "\n");
    },
  });

  log.info("Antigravity MCP server ready", {
    discovered,
    resolved,
    skipped,
    tools: Object.keys(tools).length,
    computerUse: computerUseGate.enabled,
    computerUseReason: computerUseGate.reason,
    browseUse: browseUseGate.enabled,
    browseUseReason: browseUseGate.reason,
    roleboxDir: directories.roleboxDir,
    globalSkillsDir: directories.globalSkillsDir,
  });

  return server;
}

/** Boot the Antigravity MCP server and serve until stdin closes. */
export async function main(): Promise<void> {
  await serveMcpStdio(output => startAntigravityMcpServer({ output }));
}

runDirectEntry({
  metaUrl: import.meta.url,
  label: "antigravity",
  main,
});

/** Default export for parity with the other harness entries. */
export default { startAntigravityMcpServer, main };
