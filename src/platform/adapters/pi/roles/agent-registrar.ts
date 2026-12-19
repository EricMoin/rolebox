/**
 * PiAgentRegistrar — IAgentRegistrar adapter for Pi (plugin) platform agents.
 *
 * Maintains an in-memory registry of AgentDefinitions. Does NOT import from
 * any Pi SDK (@opencode-ai/plugin or @opencode-ai/sdk). The actual Pi API
 * hookup (pi.on("before_agent_start", ...)) happens in the extension entry
 * point, not here.
 *
 * Exports additional helper methods so the extension entry point can read
 * the current registry state when handling Pi events.
 *
 * @module
 */

import type { IAgentRegistrar } from "../../../ports/agent-registrar.ts";
import type { AgentDefinition } from "../../../types.ts";

// ── Deep comparison helper ─────────────────────────────────────────────────

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Structural value equality independent of object key order. `undefined`
 * object properties are ignored, matching the previous JSON serialization
 * semantics without its key-order sensitivity.
 */
function valuesEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      if (!valuesEqual(a[i], b[i])) return false;
    }
    return true;
  }
  if (!isRecord(a) || !isRecord(b)) return false;
  const aKeys = Object.keys(a).filter((key) => a[key] !== undefined);
  const bKeys = Object.keys(b).filter((key) => b[key] !== undefined);
  if (aKeys.length !== bKeys.length) return false;
  for (const key of aKeys) {
    if (!Object.hasOwn(b, key) || !valuesEqual(a[key], b[key])) return false;
  }
  return true;
}

/**
 * Compare two agent definitions by value.
 *
 * @param a - First agent definition.
 * @param b - Second agent definition.
 * @returns `true` if both definitions are deeply equal.
 */
function definitionsEqual(a: AgentDefinition, b: AgentDefinition): boolean {
  return valuesEqual(a, b);
}

// ── Adapter implementation ─────────────────────────────────────────────────

/**
 * IAgentRegistrar implementation that manages agent definitions in memory.
 *
 * Agents are keyed by their `id` field. The registrar supports batch
 * register/unregister, diff-based sync, and listing.
 *
 * The extension entry point uses the exported `getRegisteredAgents()` and
 * `getSkillPaths()` helpers to inject agent configurations into Pi's
 * `before_agent_start` and `resources_discover` events.
 */
export class PiAgentRegistrar implements IAgentRegistrar {
  /** Internal agent registry, keyed by agent ID. */
  private readonly agents: Map<string, AgentDefinition> = new Map();

  /** Skill directory paths associated with each agent ID (all of them, de-duplicated). */
  private readonly skillPaths: Map<string, Set<string>> = new Map();

  // ── IAgentRegistrar implementation ───────────────────────────────────────

  /**
   * Register (or replace) a batch of agent definitions.
   *
   * Registering an already-present agent ID replaces the stored definition.
   * `sync()` reports unchanged when the replacement has identical content.
   *
   * @param agentDefs - Agent definitions to register.
   */
  async register(agentDefs: AgentDefinition[]): Promise<void> {
    for (const def of agentDefs) {
      this.agents.set(def.id, def);
    }
  }

  /**
   * Unregister agents by their IDs.
   *
   * Removes the agent definition and its associated skill path (if any).
   * Silently skips IDs that are not currently registered.
   *
   * @param agentIds - IDs of agents to unregister.
   */
  async unregister(agentIds: string[]): Promise<void> {
    for (const id of agentIds) {
      this.agents.delete(id);
      this.skillPaths.delete(id);
    }
  }

  /**
   * Sync the registry with a new complete set of agent definitions.
   *
   * Computes the diff against the current state:
   * - **added**: IDs in the new set that are either new or whose definition changed
   * - **removed**: IDs in the current set that are absent from the new set
   * - **unchanged**: IDs present in both sets with identical definitions
   *
   * Applies the computed changes to the internal registry.
   *
   * @param agentDefs - The complete new set of agent definitions.
   * @returns A diff summary with added, removed, and unchanged IDs.
   */
  async sync(
    agentDefs: AgentDefinition[],
  ): Promise<{ added: string[]; removed: string[]; unchanged: string[] }> {
    const newDefs = new Map(agentDefs.map((def) => [def.id, def]));

    const added: string[] = [];
    const removed: string[] = [];
    const unchanged: string[] = [];

    // Determine which existing agents are removed, unchanged or changed.
    for (const [id, existingDef] of this.agents) {
      if (!newDefs.has(id)) {
        removed.push(id);
        continue;
      }
      const newDef = newDefs.get(id)!;
      if (definitionsEqual(existingDef, newDef)) {
        unchanged.push(id);
      } else {
        added.push(id);
      }
    }

    // Determine which agents are new (not in current registry at all).
    for (const id of newDefs.keys()) {
      if (!this.agents.has(id)) {
        added.push(id);
      }
    }

    // Apply changes: add/update all new definitions.
    for (const def of newDefs.values()) {
      this.agents.set(def.id, def);
    }

    // Remove agents that are no longer present.
    for (const id of removed) {
      this.agents.delete(id);
      this.skillPaths.delete(id);
    }

    return { added, removed, unchanged };
  }

  /**
   * List currently registered agent IDs.
   *
   * @returns A sorted array of registered agent IDs.
   */
  async list(): Promise<string[]> {
    return [...this.agents.keys()].sort();
  }

  // ── Additional helpers for extension entry point ─────────────────────────

  /**
   * Retrieve all currently registered agent definitions.
   *
   * Used by the extension entry point when handling Pi's `before_agent_start`
   * event to inject agent system prompts into the Pi runtime.
   *
   * @returns An array of all currently registered AgentDefinitions.
   */
  getRegisteredAgents(): AgentDefinition[] {
    return [...this.agents.values()];
  }

  /**
   * Register a skill directory path for a specific agent.
   *
   * Skill paths are contributed to Pi's `resources_discover` event so that
   * Pi knows which skill files to load for each agent.
   *
   * @param agentId - The agent ID to associate the skill path with.
   * @param path    - The filesystem path to the skill directory.
   */
  registerSkillPath(agentId: string, path: string): void {
    let paths = this.skillPaths.get(agentId);
    if (paths === undefined) {
      paths = new Set();
      this.skillPaths.set(agentId, paths);
    }
    paths.add(path);
  }

  /**
   * Retrieve all registered skill directory paths.
   *
   * Multiple skills on one agent contribute multiple directories; identical
   * directories registered for one or more agents appear once. Used by the
   * extension entry point when handling Pi's `resources_discover` event to
   * tell Pi which skill resources are available.
   *
   * @returns An array of unique filesystem paths to skill directories.
   */
  getSkillPaths(): string[] {
    const union = new Set<string>();
    for (const paths of this.skillPaths.values()) {
      for (const path of paths) union.add(path);
    }
    return [...union];
  }

  /**
   * Retrieve the skill directory paths registered for one agent (role or
   * subagent), in registration order.
   *
   * Used by the extension entry point's `resources_discover` handler to scope
   * skill resources to the session's active role/agent. Returns an empty array
   * when the agent has no registered skill paths (or is unknown).
   *
   * @param agentId - The agent ID whose skill paths should be returned.
   * @returns An array of filesystem paths registered for that agent.
   */
  getSkillPathsForAgent(agentId: string): string[] {
    const paths = this.skillPaths.get(agentId);
    return paths === undefined ? [] : [...paths];
  }

  /**
   * Remove every previously registered skill path for a specific agent.
   *
   * @param agentId - The agent ID whose skill paths should be removed.
   */
  unregisterSkillPath(agentId: string): void {
    this.skillPaths.delete(agentId);
  }
}
