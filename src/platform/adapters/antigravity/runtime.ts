/**
 * Antigravity runtime assembler.
 *
 * Composes `AntigravitySessionAdapter`, `AntigravityGraphHost`, role-switching
 * tools (`role_list`, `role_current`, `role_switch`), `load_role_skill`, and
 * the canonical rolebox toolset with active-role policy enforcement.
 */

import type { ResolvedRole } from "../../../types.ts";
import { createLoadRoleSkillTool } from "../../../asset/skill-tool.ts";
import { BrowseSessionManager } from "../../../browse/session.ts";
import { BROWSE_DEFAULT_VIEWPORT } from "../../../browse/tool-helpers.ts";
import { buildCanonicalTools } from "../../tool-assembly.ts";
import { antigravityCapabilities } from "../../capabilities.ts";
import { createSubLogger } from "../../../logger.ts";
import type { CanonicalToolDef } from "../../types.ts";
import { AntigravityGraphHost } from "./graph/graph-host.ts";
import { AntigravitySessionAdapter, type AntigravitySessionOptions } from "./session.ts";
import { createAntigravityRoleTools } from "./role-tools.ts";
import { ANTIGRAVITY_POLICY_EXEMPT_TOOLS, antigravityRoleToolAllowed } from "./tool-policy.ts";

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export interface AntigravityRuntimeOptions {
  directory: string;
  storeRoot: string;
  roles: readonly ResolvedRole[];
  computerUse?: boolean;
  browseUse?: boolean;
  env?: Readonly<Record<string, string | undefined>>;
  client?: AntigravitySessionOptions["client"];
  stateStore?: AntigravitySessionOptions["stateStore"];
  appDataDirs?: AntigravitySessionOptions["appDataDirs"];
  pollIntervalMs?: number;
}

export function createAntigravityRuntime(options: AntigravityRuntimeOptions) {
  const log = createSubLogger("antigravity-runtime");
  const sessions = new AntigravitySessionAdapter({
    directory: options.directory,
    roles: options.roles,
    env: options.env,
    client: options.client,
    stateStore: options.stateStore,
    appDataDirs: options.appDataDirs,
    pollIntervalMs: options.pollIntervalMs,
  });

  const graph = new AntigravityGraphHost({
    directory: options.directory,
    storeRoot: options.storeRoot,
    roles: options.roles,
    sessions,
    env: options.env,
    pollIntervalMs: options.pollIntervalMs,
  });

  const browseManager = options.browseUse === true
    ? new BrowseSessionManager({ worktree: options.directory, viewport: BROWSE_DEFAULT_VIEWPORT })
    : undefined;

  const assembled = buildCanonicalTools({
    directory: options.directory,
    resolvedRoles: [...options.roles],
    capabilities: antigravityCapabilities(),
    sessionClient: sessions,
    outcomeGraphTools: graph.createTools(),
    getEffectiveAgent: (id) => sessions.agentOf(id),
    computerUse: options.computerUse,
    browseUse: options.browseUse,
    ...(browseManager ? { browseManager } : {}),
    extraTools: {
      load_role_skill: createLoadRoleSkillTool([...options.roles]),
      ...createAntigravityRoleTools(options.roles, sessions),
    },
  });

  if (assembled.session_diff) {
    assembled.session_diff = {
      ...assembled.session_diff,
      description:
        "Inspect recorded session diffs. Note: Antigravity's ConversationService does not expose per-conversation file diffs, so this returns no diffs on Antigravity.",
    };
  }
  if (assembled.session_fork) {
    assembled.session_fork = {
      ...assembled.session_fork,
      description:
        "Fork a session. Note: Antigravity's ConversationService does not expose a native conversation fork RPC, so this operation is unsupported on Antigravity.",
    };
  }

  const tools: Record<string, CanonicalToolDef> = Object.fromEntries(
    Object.entries(assembled).map(([name, tool]) => [
      name,
      {
        ...tool,
        execute: async (input, context) => {
          if (
            !ANTIGRAVITY_POLICY_EXEMPT_TOOLS.has(name) &&
            !antigravityRoleToolAllowed(options.roles, context.agent, name)
          ) {
            return {
              output: `The acting role's policy disables ${name}.`,
              metadata: { error: true },
            };
          }
          return tool.execute(input, context);
        },
      } satisfies CanonicalToolDef,
    ]),
  );

  return {
    tools,
    sessions,
    graph,
    close() {
      const failures: string[] = [];
      try {
        graph.close();
      } catch (error) {
        failures.push(`graph: ${errorMessage(error)}`);
      }
      try {
        sessions.close();
      } catch (error) {
        failures.push(`sessions: ${errorMessage(error)}`);
      }
      if (browseManager) {
        void browseManager.dispose().catch((error: unknown) => {
          log.warn("Antigravity browse manager dispose failed", {
            error: errorMessage(error),
          });
        });
      }
      if (failures.length > 0) {
        log.warn("Antigravity runtime close encountered errors", { failures: failures.join("; ") });
      }
    },
  };
}
