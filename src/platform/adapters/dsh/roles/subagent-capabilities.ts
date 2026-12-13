/**
 * Provider capabilities and model/provider route resolution for DSH subagent
 * providers.
 *
 * @module
 */

import { splitModel } from "../../../model-ref.ts";
import type { AgentDefinition } from "../../../types.ts";
import type {
  DshAgentOptions,
  DshProviderRouteProbe,
  DshSubagentCapabilities,
} from "./subagent-contract.ts";

/** Diagnostic sink used when a split provider route cannot be served. */
export interface SpawnWarningLogger {
  warn(message: string): void;
}

/**
 * Build the dsh SubagentCapabilities advertised by a rolebox provider.
 *
 * dsh 0.2.x requires FOUR booleans — `agentOptions`, `agentPreset`,
 * `outputSchema`, `depthLimit`
 * (`packages/subagent/subagent/src/types.ts:123-129`) — and
 * `assertCapabilities` truthy-checks each matching request option before
 * establishing the child
 * (`packages/subagent/subagent/src/index.ts:631-651`): a start carrying
 * `agentOptions` is REJECTED with `UNSUPPORTED_CAPABILITY` unless the provider
 * declares `agentOptions` truthy. rolebox's composition emits its definition's
 * model override as `agentOptions`, so rolebox declares `agentOptions: true`.
 * It requests no independent preset and reads none of the other request fields,
 * so those are advertised `false`.
 *
 * `AgentDefinition.maxSteps` and `.tools` are CATALOG configuration, not dsh
 * start-capabilities — they map to no request option this provider honors, so
 * they are deliberately not reflected here.
 */
export function buildCapabilities(_definition: AgentDefinition): DshSubagentCapabilities {
  return {
    agentOptions: true,
    agentPreset: false,
    outputSchema: false,
    depthLimit: false,
  };
}

/**
 * Merge the definition's model override into the spawn request's agentOptions
 * (`AgentOptions`, §4.2). A resolved `"<provider>/<model-id>"` is split via the
 * shared {@link splitModel} helper and sets BOTH fields — `provider` and
 * `model` — so the spawn routes through the definition's provider instead of
 * inheriting the runtime default's route. A null split (bare name, `"default"`,
 * or malformed) keeps the legacy behavior: it overrides `model` only and
 * leaves the base `provider` untouched. The definition wins over the runtime
 * default; the base object is returned untouched when the definition has no
 * model.
 *
 * Provider-route safety path: when a {@link DshProviderRouteProbe} is supplied
 * and the split provider is NOT among the routes it reports, the provider is
 * dropped — a warning is logged for that composition and the result overrides
 * `model` only, leaving the base provider intact, so an unregistered route
 * degrades to the runtime default instead of failing the spawn with `NO_ADAPTER`.
 * A probe throw is treated as "no routes registered" (degrade). No probe → the
 * split is emitted unchanged.
 */
export function mergeAgentOptions(
  definition: AgentDefinition,
  base: DshAgentOptions | undefined,
  providerRoutes: DshProviderRouteProbe | undefined,
  logger: SpawnWarningLogger,
): DshAgentOptions | undefined {
  if (!definition.model) return base;
  const ref = splitModel(definition.model);
  if (!ref) return { ...(base ?? {}), model: definition.model };
  const routes = providerRoutes ? probeRoutes(providerRoutes) : undefined;
  // `undefined` from the probe means the optional llm service is not mounted
  // (possibly late); preserve the split unchanged rather than degrading it.
  if (routes !== undefined && !routes.includes(ref.provider)) {
    logger.warn(
      `DshAgentRegistrar: provider route '${ref.provider}' for agent ` +
        `'${definition.id}' (model '${definition.model}') has no registered dsh ` +
        `llm adapter; degrading to model-only '${ref.id}' so the spawn inherits ` +
        `the runtime default provider instead of failing with NO_ADAPTER.`,
    );
    return { ...(base ?? {}), model: ref.id };
  }
  return { ...(base ?? {}), provider: ref.provider, model: ref.id };
}

/**
 * Query a {@link DshProviderRouteProbe} for registered routes, degrading to an
 * empty route list on a throw. `undefined` is reserved for "llm service not
 * mounted" so the split is emitted unchanged; a mounted service that throws is
 * treated as "no routes" so the spawn takes the safe model-only path.
 */
function probeRoutes(probe: DshProviderRouteProbe): readonly string[] | undefined {
  try {
    return probe();
  } catch {
    return [];
  }
}
