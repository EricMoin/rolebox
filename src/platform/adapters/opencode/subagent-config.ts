/**
 * Shared sub-agent builder projection for the opencode v1 config hook and the
 * opencode v2 in-process agent registration.
 *
 * Both paths force `mode: "subagent"` and `hidden: true` and project the same
 * `ResolvedSubAgent` display name. They differ ONLY in the feature-gate policy:
 *
 *  - v2 maps through the shared `buildAgentConfig` assembly, whose global
 *    computer/browse-use gates materialize explicit per-tool denials;
 *  - v1 has always forwarded the raw `tools` map without applying those family
 *    gates. Aligning v1 to the gates would change its generated config, so it
 *    stays an explicit mode here and is tracked as a behavior decision rather
 *    than silently unified.
 *
 * Keeping both modes in one module ensures the shared field projection and the
 * recursive sub-agent traversal cannot drift between the two adapters.
 */

import {
  buildAgentConfig,
  transformPermission,
  type RoleboxAgentConfig,
} from "../../../prompt/agent-config.ts";
import { RoleMode } from "../../../constants.ts";
import type { ResolvedSubAgent } from "../../../types.ts";

export interface OpencodeSubAgentConfigOptions {
  /**
   * `"config"` runs the shared `buildAgentConfig` feature gates (v2);
   * `"raw"` preserves v1's historical raw `tools` forwarding.
   */
  readonly toolGates: "config" | "raw";
}

export interface OpencodeSubAgentConfigResult {
  /** Display name used by hosts whose agent entries carry a name. */
  readonly name: string;
  /** The assembled agent config in the shared `RoleboxAgentConfig` shape. */
  readonly config: RoleboxAgentConfig;
}

/** The display name both opencode paths derive for a resolved sub-agent. */
export function opencodeSubAgentDisplayName(sub: ResolvedSubAgent): string {
  return sub.config.name !== "" ? sub.config.name : sub.id;
}

/**
 * Build one sub-agent config from a resolved sub-agent.
 *
 * The `"config"` branch is byte-for-byte the `buildAgentConfig` call the v2
 * registrar always made. The `"raw"` branch preserves the v1 config hook's
 * exact field projection (truthy optional fields, direct permission transform,
 * raw tools).
 */
export function buildOpencodeSubAgentConfig(
  sub: ResolvedSubAgent,
  options: OpencodeSubAgentConfigOptions,
): OpencodeSubAgentConfigResult {
  const name = opencodeSubAgentDisplayName(sub);
  if (options.toolGates === "config") {
    return {
      name,
      config: buildAgentConfig({
        ...sub,
        config: { ...sub.config, mode: RoleMode.Subagent },
      }),
    };
  }
  const config: RoleboxAgentConfig = {
    prompt: sub.prompt,
    mode: RoleMode.Subagent,
    hidden: true,
  };
  if (sub.config.description) config.description = sub.config.description;
  if (sub.config.model) config.model = sub.config.model;
  if (sub.config.color) config.color = sub.config.color;
  if (sub.config.variant) config.variant = sub.config.variant;
  if (sub.config.temperature !== undefined) config.temperature = sub.config.temperature;
  if (sub.config.top_p !== undefined) config.top_p = sub.config.top_p;
  if (sub.config.tools) config.tools = sub.config.tools;
  if (sub.config.permission) config.permission = transformPermission(sub.config.permission);
  return { name, config };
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
