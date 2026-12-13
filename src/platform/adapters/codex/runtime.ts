import type { ResolvedRole } from "../../../types.ts";
import { createLoadRoleSkillTool } from "../../../asset/skill-tool.ts";
import { buildCanonicalTools } from "../../tool-assembly.ts";
import { codexCapabilities } from "../../capabilities.ts";
import type { CanonicalToolContext, CanonicalToolDef, ToolResult } from "../../types.ts";
import { CodexGraphHost } from "./graph/graph-host.ts";
import { CodexSessionAdapter, type CodexSessionOptions } from "./session.ts";
import { codexRoleToolAllowed } from "./tool-policy.ts";
import { CodexParentNotifications } from "./graph/parent-notifications.ts";

export interface CodexRuntimeOptions {
  directory: string;
  storeRoot: string;
  roles: readonly ResolvedRole[];
  computerUse?: boolean;
  browseUse?: boolean;
  rpcFactory?: CodexSessionOptions["rpcFactory"];
  env?: Readonly<Record<string, string | undefined>>;
  codexHome?: string;
}

function disabledToolResult(name: string): ToolResult {
  return { output: `The acting role's policy disables ${name}.`, metadata: { error: true } };
}

export function createCodexRuntime(options: CodexRuntimeOptions) {
  const sessions = new CodexSessionAdapter({
    directory: options.directory,
    roles: options.roles,
    rpcFactory: options.rpcFactory,
    ...(options.env === undefined ? {} : { env: options.env }),
  });
  const parentNotifications = new CodexParentNotifications({
    codexHome: options.codexHome,
    env: options.env,
  });
  const graph = new CodexGraphHost({ ...options, sessions, parentNotifications });
  const assembled = buildCanonicalTools({
    directory: options.directory,
    resolvedRoles: [...options.roles],
    capabilities: codexCapabilities(),
    sessionClient: sessions,
    outcomeGraphTools: graph.createTools(),
    getEffectiveAgent: id => sessions.agentOf(id),
    computerUse: options.computerUse,
    browseUse: options.browseUse,
    extraTools: { load_role_skill: createLoadRoleSkillTool([...options.roles]) },
  });
  if (assembled.session_diff) {
    assembled.session_diff = {
      ...assembled.session_diff,
      description: "Read Codex's recorded unified file patches, optionally through a completed turn or message. These are recorded changes, not current working-tree contents.",
      execute: async (input, context) => {
        // MCP schema validation has already checked the required fields; read
        // them defensively so the override does not rely on type assertions.
        const sessionId = typeof input.session_id === "string" ? input.session_id : "";
        const messageId = typeof input.message_id === "string" ? input.message_id : undefined;
        const patches = await sessions.patches(sessionId, {
          directory: context.directory,
          ...(messageId === undefined ? {} : { messageID: messageId }),
        });
        return patches.length === 0
          ? "No recorded file changes in this Codex session."
          : patches.map(
            change => `### ${change.file}\n\n\`\`\`diff\n${change.patch}\n\`\`\``,
          ).join("\n\n");
      },
    };
  }
  if (assembled.session_fork) {
    assembled.session_fork = {
      ...assembled.session_fork,
      description: "Fork a Codex session at a completed turn boundary. message_id must be the turn ID or its final message ID; Codex cannot truncate the middle of a turn. Requires host sandbox metadata.",
    };
  }
  const tools: Record<string, CanonicalToolDef> = Object.fromEntries(
    Object.entries(assembled).map(([name, tool]) => [
      name,
      {
        ...tool,
        execute: (input: Record<string, unknown>, context: CanonicalToolContext) => sessions.inSession(context.sessionID, async () => {
          if (name !== "graph_submit_outcome" && !codexRoleToolAllowed(options.roles, context.agent, name)) {
            return disabledToolResult(name);
          }
          return tool.execute(input, context);
        }),
      } satisfies CanonicalToolDef,
    ]),
  );
  sessions.setTools(tools);
  return {
    tools,
    sessions,
    graph,
    close() {
      graph.close();
      sessions.close();
    },
  };
}
