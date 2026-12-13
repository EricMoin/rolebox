/**
 * The opencode `config` hook contribution — the host-side half of rolebox's
 * hook surface.
 *
 * The opencode config document (`config.agent`, `config.command`) is the
 * host's own shape, so the contribution that writes it lives here, next to the
 * other opencode adapters, instead of in the platform-neutral core. The core
 * only forwards the handler the hosting entry supplies (`extraHandlers`).
 *
 * @module
 */

import { buildAgentConfig } from "../../../prompt/agent-config.ts";
import { STOP_LOOP_COMMAND } from "../../../loop/constants.ts";
import type { ResolvedRole, ResolvedSubAgent } from "../../../types.ts";
import {
  buildOpencodeSubAgentConfig,
  forEachOpencodeSubAgent,
} from "./subagent-config.ts";
import { createStopLoopCommandTemplate } from "./stop-loop-command.ts";

/**
 * Structural view of the opencode config document's fields this contribution
 * writes. The host owns the full type; only `agent` and `command` are read or
 * created here, and every other field travels through untouched.
 */
interface OpencodeConfigDocument {
  agent?: Record<string, unknown>;
  command?: Record<string, unknown>;
  [key: string]: unknown;
}

/**
 * Register recursive sub-agent config entries.
 *
 * v1 keeps its historical raw-tools builder (`toolGates: "raw"`); aligning it
 * with the v2 feature gates would change its generated config and is recorded
 * as a behavior decision rather than folded in here.
 */
function registerSubAgentConfigs(
  subagents: readonly ResolvedSubAgent[],
  agents: Record<string, unknown>,
): void {
  forEachOpencodeSubAgent(subagents, (sub) => {
    agents[sub.id] = buildOpencodeSubAgentConfig(sub, { toolGates: "raw" }).config;
  });
}

/**
 * Build the opencode `config` handler for a set of resolved roles.
 *
 * The returned handler registers one agent per role (plus every recursive
 * subagent), then defaults the stop-loop command when the host has not already
 * defined it. It mutates the host's config document in place, which is what
 * the host expects from a `config` hook.
 */
export function createOpencodeConfigHandler(
  resolvedRoles: ResolvedRole[],
): (config: Record<string, unknown>) => Promise<void> {
  return async (config) => {
    const document = config as OpencodeConfigDocument;

    for (const resolved of resolvedRoles) {
      const agentConfig = buildAgentConfig(resolved);
      const agents = (document.agent ??= {});
      agents[resolved.id] = agentConfig;
      registerSubAgentConfigs(resolved.subagents, agents);
    }

    document.command ??= {};
    const commands = document.command;
    if (!commands[STOP_LOOP_COMMAND]) {
      commands[STOP_LOOP_COMMAND] = createStopLoopCommandTemplate();
    }
  };
}
