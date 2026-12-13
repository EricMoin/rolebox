/**
 * Prompt, active-role override, spawn-context, and model composition shared by
 * a registered DSH subagent provider's external `start()` and the call-site
 * `composeSpawnRequest()` seam.
 *
 * @module
 */

import { RoleMode } from "../../../../constants.ts";
import type { AgentDefinition } from "../../../types.ts";
import { mergeAgentOptions, type SpawnWarningLogger } from "./subagent-capabilities.ts";
import type { DshContentBlock } from "../contract-types.ts";
import type {
  DshActiveRoleLookup,
  DshAgentOptions,
  DshProviderRouteProbe,
  DshSpawnContextProvider,
  DshSubagentStartRequest,
} from "./subagent-contract.ts";

/** Dependencies needed to compose one spawn request. */
export interface SpawnCompositionDeps {
  /** Registered definition lookup used to resolve per-session active roles. */
  definitionOf(agentId: string): AgentDefinition | undefined;
  activeRole?: DshActiveRoleLookup;
  contextProvider?: DshSpawnContextProvider;
  providerRoutes?: DshProviderRouteProbe;
  /** Logger used for provider-route degradation warnings. */
  logger: SpawnWarningLogger;
}

export interface SpawnComposition {
  prompt: DshContentBlock[];
  agentOptions?: DshAgentOptions;
}

/**
 * Prepend the definition's system prompt to a spawn request's prompt as a
 * text ContentBlock (`{type:'text', text}` per §3.4). Returns the original
 * array untouched when there is no system prompt.
 */
function prependSystemPrompt(
  definition: AgentDefinition,
  prompt: DshContentBlock[],
): DshContentBlock[] {
  if (!definition.systemPrompt) return prompt;
  return [{ type: "text", text: definition.systemPrompt }, ...prompt];
}

/**
 * Compose the final spawn prompt in the conventional order:
 *
 *   [injected context blocks?] → [active-role systemPrompt?] →
 *   [definition systemPrompt] → [...original request prompt blocks]
 *
 * The dsh/rolebox context injection LEADS (mirroring the non-dsh path where
 * the base/context comes first and the role prompt is layered after — see
 * the Pi adapter's `before_agent_start`: `current + role.systemPrompt`),
 * ahead of the active role's complete materialized prompt and the spawned
 * definition's own prompt. Any absent layer is skipped; the request's own
 * blocks are always preserved last.
 */
function composePrompt(
  context: DshContentBlock[] | undefined,
  active: AgentDefinition | undefined,
  prompt: DshContentBlock[],
): DshContentBlock[] {
  let out = active ? prependSystemPrompt(active, prompt) : prompt;
  if (context && context.length > 0) out = [...context, ...out];
  return out;
}

/**
 * Resolve the active-role override for a spawn request, or `undefined`.
 *
 * Returns the active role's AgentDefinition when ALL of these hold:
 *   - the request carries a `sessionId` and the adapter holds an
 *     `activeRole` lookup
 *   - that session has an active role id
 *   - the id resolves to a registered definition OTHER than the spawned
 *     one (spawning the active role's own definition already carries its
 *     system prompt — a redundant prepend would duplicate it)
 *
 * Otherwise `undefined` → base behavior (definition's own prompt/model).
 */
function resolveActiveOverride(
  sessionId: string | undefined,
  spawnedId: string,
  deps: SpawnCompositionDeps,
): AgentDefinition | undefined {
  if (!sessionId || !deps.activeRole) return undefined;
  const activeId = deps.activeRole.get(sessionId);
  if (!activeId || activeId === spawnedId) return undefined;
  return deps.definitionOf(activeId);
}

/**
 * Resolve the spawn-time context blocks for a request, or `undefined`.
 *
 * The context flows ONLY when an active role exists for the session — after a
 * web-UI role switch the spawned role must receive the same context blocks
 * other sessions do. No active role (or no provider wired) leaves the spawn
 * unchanged. Note this deliberately does NOT skip the active role's
 * own definition spawn: its context still applies even when the redundant
 * prompt prepend is skipped by {@link resolveActiveOverride}.
 */
function resolveSpawnContext(
  sessionId: string | undefined,
  deps: SpawnCompositionDeps,
): DshContentBlock[] | undefined {
  if (!sessionId || !deps.activeRole) return undefined;
  const activeId = deps.activeRole.get(sessionId);
  if (!activeId) return undefined;
  return deps.contextProvider?.(sessionId);
}

/**
 * The ONE prompt/model composition shared by the provider's external `start()`
 * and `DshAgentRegistrar.composeSpawnRequest`, so the two cannot drift.
 *
 * `workerExecutionPrompt` carries graph execution guidance only. When present,
 * it suppresses the definition's role prepend and parent session context;
 * the worker boundary registers the role in the child's system section.
 */
export function resolveSpawnComposition(
  definition: AgentDefinition,
  request: DshSubagentStartRequest,
  workerExecutionPrompt: string | undefined,
  deps: SpawnCompositionDeps,
): SpawnComposition {
  const isolated = workerExecutionPrompt !== undefined || definition.mode === RoleMode.Subagent;
  const prompt = workerExecutionPrompt !== undefined
    ? [{ type: "text", text: workerExecutionPrompt } as DshContentBlock, ...request.prompt]
    : prependSystemPrompt(definition, request.prompt);
  const agentOptions = mergeAgentOptions(
    definition,
    request.agentOptions,
    deps.providerRoutes,
    deps.logger,
  );
  // Session role overrides apply to ordinary session rounds, not workers.
  const active = isolated ? undefined : resolveActiveOverride(request.sessionId, definition.id, deps);
  const context = workerExecutionPrompt !== undefined ? undefined
    : isolated ? deps.contextProvider?.(request.sessionId ?? "", definition.id)
    : resolveSpawnContext(request.sessionId, deps);
  return {
    prompt: composePrompt(context, active, prompt),
    agentOptions: active
      ? mergeAgentOptions(active, agentOptions, deps.providerRoutes, deps.logger)
      : agentOptions,
  };
}
