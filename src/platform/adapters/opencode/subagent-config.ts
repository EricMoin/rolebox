/**
 * Shared sub-agent builder projection for opencode v2 in-process agent
 * registration.
 *
 * The builder forces `mode: "subagent"` and `hidden: true` through the shared
 * `buildAgentConfig` assembly, whose global computer/browse-use gates
 * materialize explicit per-tool denials, and projects the same
 * `ResolvedSubAgent` display name. Keeping the field projection and recursive
 * sub-agent traversal here prevents the v2 agent registration from drifting.
 */

import {
  buildAgentConfig,
  type RoleboxAgentConfig,
} from "../../../prompt/agent-config.ts";
import { RoleMode } from "../../../constants.ts";
import type { ResolvedSubAgent } from "../../../types.ts";

export interface OpencodeSubAgentConfigResult {
  /** Display name used by hosts whose agent entries carry a name. */
  readonly name: string;
  /** The assembled agent config in the shared `RoleboxAgentConfig` shape. */
  readonly config: RoleboxAgentConfig;
}

/** The display name the opencode adapters derive for a resolved sub-agent. */
export function opencodeSubAgentDisplayName(sub: ResolvedSubAgent): string {
  return sub.config.name !== "" ? sub.config.name : sub.id;
}

/**
 * Build one sub-agent config from a resolved sub-agent.
 */
export function buildOpencodeSubAgentConfig(
  sub: ResolvedSubAgent,
): OpencodeSubAgentConfigResult {
  const name = opencodeSubAgentDisplayName(sub);
  return {
    name,
    config: buildAgentConfig({
      ...sub,
      config: { ...sub.config, mode: RoleMode.Subagent },
    }),
  };
}

/** Visit every sub-agent in declaration order, descending into nested ones. */
export function forEachOpencodeSubAgent(
  subagents: readonly ResolvedSubAgent[],
  visit: (sub: ResolvedSubAgent) => void,
): void {
  for (const sub of subagents) {
    visit(sub);
    if (sub.subagents.length > 0) forEachOpencodeSubAgent(sub.subagents, visit);
  }
}
