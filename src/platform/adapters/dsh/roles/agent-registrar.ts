/**
 * DshAgentRegistrar — IAgentRegistrar adapter for the dsh (DeepSeek Harness)
 * subagent catalog.
 *
 * Translates rolebox `AgentDefinition` entries into `SubagentProvider`
 * registrations on the dsh `ctx.subagents` seam
 * (`SubagentRuntime.registerProvider`), using the API surface verified in
 * `docs/dsh-plugin-contract.md` (§4.2, §4.3).
 *
 * Mapping (AgentDefinition → SubagentProvider):
 *   - `id`           → provider `name` (the unique registry key, see `list()`)
 *   - `systemPrompt` → composed into the spawn request's `prompt` as a text
 *                      ContentBlock (`{type:'text', text}` per §3.4)
 *   - `model`        → split via the shared `splitModel` helper into the spawn
 *                      request's `agentOptions.provider` + `agentOptions.model`:
 *                      a resolved `"<provider>/<model-id>"` sets BOTH fields
 *                      (provider = segment before the first slash; model = the
 *                      rest, so multi-segment ids survive), while a
 *                      bare/`"default"`/malformed model overrides `model` only
 *                      and leaves the base provider untouched.
 *                      (dsh-agent `AgentOptions` = `{provider?, model?, maxTokens?}`, §4.2)
 *
 * ── Provider-route safety path ──────────────────────────────────────────────
 * Emitting a split `provider` that dsh has NO registered llm adapter for would
 * turn a working spawn into a hard dispatch failure (`NO_ADAPTER`,
 * `dsh-llm/lib/index.js:965-966`; see `docs/dsh-provider-notes.md` §2/§4).
 * When a {@link DshProviderRouteProbe} is wired, composition checks the split
 * provider against the routes `ctx.llm.listProviders()` reports and, on a miss,
 * logs a warning and degrades to a model-only override — leaving the base
 * provider untouched so the spawn inherits the runtime default route instead of
 * failing. The warning repeats whenever composition runs for that missing route
 * (no cross-spawn dedupe). Absent a probe (no `ctx.llm` service), the split is
 * emitted unchanged (the pre-safety behavior).
 *   - `tools` / `maxSteps` → CATALOG configuration only; deliberately NOT
 *                      mapped to dsh start-time capabilities. rc.6 requires all
 *                      four `SubagentCapabilities` booleans and this provider
 *                      advertises none of the catalog-only flags — see
 *                      `buildCapabilities` in ./subagent-capabilities.ts.
 *
 * ── Per-session active-role application ─────────────────────────────────────
 * When the registrar is constructed with an `activeRole` lookup (the
 * DshRoleSwitcher's shared per-session holder), a spawn's composition consults
 * it with the spawn request's `sessionId` (threaded by DshDispatchAdapter from
 * the parent/origin session) and, when a role is active for that session,
 * PREPENDS the active role's systemPrompt to the spawned prompt and applies its
 * model override — the seam that makes a web-UI role switch actually reach the
 * spawned agent. No active role (or no sessionId on the request) falls back to
 * the definition's own behavior; spawning the active role's own definition
 * skips the redundant prepend. Named subagents retain their own role and model.
 * Graph starts instead use the attempt's prepared worker prompt, including for
 * primary-role targets.
 *
 * ── Spawn-time context injection (the system-transform counterpart) ────────
 * rolebox's `system-transform` hook (`src/hooks/system-transform.ts`) — which
 * injects the role's dynamic context blocks (available functions, memory,
 * graph state) into the agent prompt — has no hook-level implementation on
 * DSH; session-level injection now flows through DshSystemPromptAdapter
 * (system-prompt.ts — `rolebox:role` + `rolebox:context`, per-session via
 * `context.agent.id`).
 * To keep dsh's context injection flowing into a spawned agent, the registrar
 * exposes a {@link DshSpawnContextProvider} seam: when an active role exists
 * for the spawn's session, composition prepends the provider's context blocks
 * AHEAD of the active role's complete materialized prompt, so the spawned
 * agent's prompt carries BOTH the injected context AND the role prompt.
 * Absent a provider (or active role) the spawn is unchanged — base behavior.
 * For named subagents the context provider receives the target agent id;
 * graph worker prompts already contain their own functions and resources.
 *
 * This module (and its split helpers ./subagent-contract.ts,
 * ./subagent-capabilities.ts, ./subagent-composition.ts, ./subagent-errors.ts)
 * does NOT import from any host SDK package — neither the opencode plugin/SDK
 * nor any dsh package. The dsh surface is consumed structurally (duck typing)
 * against the shapes verified in the contract, which keeps the adapter SDK-free
 * and unit-testable against a fake registry double.
 *
 * Platform-artifact cleanup: `registerProvider` returns a disposer that
 * removes the provider from the dsh registry. `unregister()` (and replacement
 * of a changed definition during `register()`/`sync()`) invokes that disposer
 * — that is the platform artifact this adapter cleans up.
 *
 * The live-agent side of dsh (`ctx.agents` AgentRegistry
 * `create`/`resume`/`register`, and `AgentFactory`) is out of scope here:
 * this registrar manages the *catalog* of spawnable definitions. Actual
 * spawning is delegated in order: to an optional `onSpawn` hook when wired,
 * otherwise to an already-registered host provider named by
 * {@link DshAgentRegistrarOptions.spawnProviderName} (default `"spawn"`).
 * When neither resolves, a provider's `start()` throws
 * `DshSpawnNotWiredError` while registration/sync still work fully.
 *
 * @module
 */

import { createSubLogger } from "../../../../logger.ts";
import type { Logger, ILogObj } from "../../../../logger.ts";
import type { IAgentRegistrar } from "../../../ports/agent-registrar.ts";
import type { AgentDefinition } from "../../../types.ts";
import { buildCapabilities } from "./subagent-capabilities.ts";
import { resolveSpawnComposition, type SpawnComposition } from "./subagent-composition.ts";
import { DshSpawnNotWiredError, DshSpawnRecursionError } from "./subagent-errors.ts";
import type {
  DshActiveRoleLookup,
  DshContinuableCreateRequest,
  DshContinuableCreateSpec,
  DshProviderRouteProbe,
  DshResolvedSubagentStartRequest,
  DshSpawnContextProvider,
  DshSpawnDelegate,
  DshSubagentProvider,
  DshSubagentRun,
  DshSubagentRuntime,
  DshSubagentStartRequest,
} from "./subagent-contract.ts";

// Preserve the registrar module's original public surface.
export { DshSpawnNotWiredError, DshSpawnRecursionError } from "./subagent-errors.ts";
export { activationToRun } from "./subagent-contract.ts";
export type {
  DshActiveRoleLookup,
  DshAgentOptions,
  DshContentBlock,
  DshContinuableCreateRequest,
  DshContinuableCreateSpec,
  DshProviderRouteProbe,
  DshResolvedSubagentStartRequest,
  DshSpawnContextProvider,
  DshSpawnDelegate,
  DshSubagentActivation,
  DshSubagentActivationSpec,
  DshSubagentCapabilities,
  DshSubagentProvider,
  DshSubagentResult,
  DshSubagentRun,
  DshSubagentRuntime,
  DshSubagentStartRequest,
  DshToolRestriction,
} from "./subagent-contract.ts";

/** Module logger — swapped by {@link __setLoggerForTest} in unit tests. */
let log: Logger<ILogObj> = createSubLogger("dsh-agent-registrar");

/** @internal Test seam — swap the module-level logger for a mock. */
export function __setLoggerForTest(mockLogger: Logger<ILogObj>): void {
  log = mockLogger;
}

// ── Definition comparison helpers ──────────────────────────────────────────

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Structural value equality independent of object key order. `undefined`
 * object properties are ignored, matching JSON serialization semantics without
 * its key-order sensitivity.
 */
function valuesEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    for (let index = 0; index < a.length; index += 1) {
      if (!valuesEqual(a[index], b[index])) return false;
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

/** Compare two agent definitions by structural value. */
function definitionsEqual(a: AgentDefinition, b: AgentDefinition): boolean {
  return valuesEqual(a, b);
}

// ── Adapter implementation ─────────────────────────────────────────────────

/** Options for constructing a DshAgentRegistrar. */
export interface DshAgentRegistrarOptions {
  /**
   * The dsh `ctx.subagents` seam (SubagentRuntime). Injected so the adapter
   * stays SDK-free; tests inject a fake double.
   */
  subagents: DshSubagentRuntime;
  /**
   * Optional spawn delegate invoked by registered providers' `start()`.
   * A host supplies it here (the dsh plugin threads its own `onSpawn` config
   * through `src/entries/dsh.ts`). When omitted, `start()` delegates to the host
   * provider named by {@link spawnProviderName} (default `"spawn"`); only when
   * that provider is not registered does `start()` throw
   * `DshSpawnNotWiredError`. Registration, sync, and listing remain fully
   * functional either way.
   */
  onSpawn?: DshSpawnDelegate;
  /**
   * Name of the already-registered dsh `ctx.subagents` provider that rolebox
   * delegates real spawning to when no `onSpawn` delegate is wired. Defaults
   * to `"spawn"` — the provider `@deepseek-ai/dsh-subagent-spawn-in-process`
   * registers under its default `providerName`. Point this at any other
   * registered provider (e.g. `"fork"`). A value colliding with a rolebox
   * agent id is refused at spawn time with `DshSpawnRecursionError`.
   */
  spawnProviderName?: string;
  /**
   * Optional per-session active-role lookup (the DshRoleSwitcher's shared
   * `activeRole` holder). When present, a spawn's composition consults it with
   * the request's `sessionId` and prepends the active role's systemPrompt
   * (applying its model override) — the seam that makes a web-UI role switch
   * reach the spawned agent. Absent → base behavior.
   */
  activeRole?: DshActiveRoleLookup;
  /**
   * Optional spawn-time context provider — the dsh counterpart of the
   * `system-transform` hook (a documented no-op on dsh). When present, a
   * spawn's composition consults it with the request's `sessionId` and, when an
   * active role exists for that session, prepends the returned rolebox context
   * blocks ahead of the active role's complete materialized prompt — so dsh's
   * context injection reaches the spawned role. Absent → no context injection
   * (spawn unchanged).
   */
  contextProvider?: DshSpawnContextProvider;
  /**
   * Optional spawn-time probe for the dsh llm service's registered provider
   * routes (`ctx.llm.listProviders()`). When wired, a split definition model
   * whose provider has no registered adapter logs a warning on each composition
   * and is degraded to a model-only override (see the provider-route safety path
   * in the module docstring) instead of failing the spawn with `NO_ADAPTER`.
   * Absent → the split is emitted unchanged.
   */
  providerRoutes?: DshProviderRouteProbe;
}

/** Internal bookkeeping per registered agent. */
type Entry = {
  definition: AgentDefinition;
  provider: DshSubagentProvider;
  /** Disposer returned by `registerProvider` — the dsh platform artifact. */
  dispose: () => void;
};

/**
 * IAgentRegistrar implementation that translates rolebox AgentDefinitions
 * into dsh SubagentProvider registrations on `ctx.subagents`.
 *
 * All operations are idempotent:
 * - `register()` with an identical definition is a no-op; a changed definition
 *   disposes the previous registration before re-registering.
 * - `unregister()` of unknown ids is a no-op; known ids dispose their dsh
 *   registration (artifact cleanup) and are dropped from the local catalog.
 * - `sync()` diffs against the current catalog and applies only the delta.
 */
export class DshAgentRegistrar implements IAgentRegistrar {
  private readonly entries: Map<string, Entry> = new Map();
  private readonly subagents: DshSubagentRuntime;
  private readonly onSpawn?: DshSpawnDelegate;
  private readonly spawnProviderName?: string;
  private readonly activeRole?: DshActiveRoleLookup;
  private readonly contextProvider?: DshSpawnContextProvider;
  private readonly providerRoutes?: DshProviderRouteProbe;

  constructor(options: DshAgentRegistrarOptions) {
    this.subagents = options.subagents;
    this.onSpawn = options.onSpawn;
    this.spawnProviderName = options.spawnProviderName;
    this.activeRole = options.activeRole;
    this.contextProvider = options.contextProvider;
    this.providerRoutes = options.providerRoutes;
    if (!this.onSpawn) {
      // ONE-TIME diagnostic at registration time (NOT at first spawn): with no
      // delegate, spawning targets the host provider named by
      // `spawnProviderName`. This is informational, not a failure claim —
      // providers can register before that host provider row has applied, and
      // the loud failure is deferred to spawn time (DshSpawnNotWiredError).
      const hostName = this.spawnProviderName ?? "spawn";
      log.info(
        `DshAgentRegistrar: no onSpawn delegate wired; spawn delegation will ` +
          `target the '${hostName}' host provider registered in ctx.subagents.`,
      );
    }
  }

  // ── IAgentRegistrar implementation ───────────────────────────────────────

  /**
   * Register (or update) a batch of agent definitions.
   *
   * Idempotent: registering an identical definition is a no-op. Registering a
   * changed definition for an existing id disposes the previous dsh
   * registration first, so the dsh registry never holds duplicates.
   *
   * @param agentDefs - Agent definitions to register.
   */
  async register(agentDefs: AgentDefinition[]): Promise<void> {
    for (const def of agentDefs) {
      const existing = this.entries.get(def.id);
      if (existing && definitionsEqual(existing.definition, def)) {
        continue; // identical definition — no-op
      }
      // Build before disposing so a throwing builder leaves the old provider
      // both registered and catalogued.
      const provider = this.buildProvider(def);
      if (existing) {
        existing.dispose(); // replace: clean up the stale dsh registration
      }
      let dispose: () => void;
      try {
        dispose = this.subagents.registerProvider(provider);
      } catch (error) {
        // The old registration is already gone from the host. Drop the local
        // entry too so the catalog never claims a provider the host lacks —
        // a later retry/rollback sync sees the id as missing and re-registers.
        this.entries.delete(def.id);
        throw error;
      }
      this.entries.set(def.id, { definition: def, provider, dispose });
    }
  }

  /**
   * Unregister agents by their IDs.
   *
   * Disposes each dsh registration (removing the provider from the dsh
   * registry) and drops the local catalog entry. Silently skips ids that are
   * not currently registered.
   *
   * @param agentIds - IDs of agents to unregister.
   */
  async unregister(agentIds: string[]): Promise<void> {
    for (const id of agentIds) {
      const entry = this.entries.get(id);
      if (!entry) continue; // idempotent no-op for unknown ids
      entry.dispose();
      this.entries.delete(id);
    }
  }

  /**
   * Sync the catalog with a new complete set of agent definitions.
   *
   * Computes the diff against the current catalog:
   * - **added**: ids that are new, or whose definition changed (re-registered
   *   after disposing the stale dsh registration)
   * - **removed**: ids in the current catalog absent from the new set
   *   (disposed)
   * - **unchanged**: ids present in both with identical definitions (untouched)
   *
   * @param agentDefs - The complete new set of agent definitions.
   * @returns A diff summary with added, removed, and unchanged IDs.
   */
  async sync(
    agentDefs: AgentDefinition[],
  ): Promise<{ added: string[]; removed: string[]; unchanged: string[] }> {
    const newIds = new Set(agentDefs.map((def) => def.id));
    const newDefs = new Map(agentDefs.map((def) => [def.id, def]));

    const added: string[] = [];
    const removed: string[] = [];
    const unchanged: string[] = [];

    // Diff existing catalog entries against the new set.
    for (const [id, entry] of this.entries) {
      if (!newIds.has(id)) {
        removed.push(id);
      } else if (definitionsEqual(entry.definition, newDefs.get(id)!)) {
        unchanged.push(id);
      } else {
        added.push(id);
      }
    }

    // Brand-new ids (not present in the current catalog at all).
    for (const def of agentDefs) {
      if (!this.entries.has(def.id)) {
        added.push(def.id);
      }
    }

    // Apply removals.
    for (const id of removed) {
      const entry = this.entries.get(id);
      if (entry) {
        entry.dispose();
        this.entries.delete(id);
      }
    }

    // Apply additions (new or changed) — dispose the stale registration for
    // changed ids before re-registering.
    for (const id of added) {
      const def = newDefs.get(id)!;
      const existing = this.entries.get(id);
      // Build before disposing so a throwing builder leaves the old provider
      // both registered and catalogued.
      const provider = this.buildProvider(def);
      if (existing) existing.dispose();
      let dispose: () => void;
      try {
        dispose = this.subagents.registerProvider(provider);
      } catch (error) {
        // The old registration is already gone from the host. Drop the local
        // entry too so the catalog never claims a provider the host lacks —
        // a later retry/rollback sync sees the id as missing and re-registers.
        this.entries.delete(id);
        throw error;
      }
      this.entries.set(id, { definition: def, provider, dispose });
    }

    return { added, removed, unchanged };
  }

  /**
   * List currently registered agent IDs (the provider names registered into
   * the dsh subagent catalog).
   *
   * @returns A sorted array of registered agent IDs.
   */
  async list(): Promise<string[]> {
    return [...this.entries.keys()].sort();
  }

  // ── Additional accessor (not part of IAgentRegistrar) ────────────────────

  /**
   * Retrieve all currently registered agent definitions from the internal
   * catalog, sorted by agent id.
   *
   * Mirrors `PiAgentRegistrar.getRegisteredAgents()`: an extra accessor (the
   * `IAgentRegistrar` port only exposes id listing) for consumers that need
   * the resolved definitions — e.g. a role-switcher reading the current
   * catalog. The returned objects are the definitions stored at registration
   * time; registration, sync, and unregister semantics are unaffected.
   *
   * @returns An array of all currently registered AgentDefinitions, sorted
   *          by id.
   */
  getRegisteredAgents(): AgentDefinition[] {
    return [...this.entries.keys()]
      .sort()
      .map((id) => this.entries.get(id)!.definition);
  }

  // ── Translation helper (exposed for the spawn layer and tests) ───────────

  /**
   * Translate an AgentDefinition into a dsh SubagentProvider.
   *
   * The provider's `start()` prepends the definition's system prompt to the
   * request prompt (§3.4), merges the definition's model into
   * `agentOptions.provider` + `agentOptions.model` (§4.2; split via the shared
   * `splitModel` helper), and — when the request carries a sessionId
   * and the registrar holds an activeRole lookup — additionally prepends the
   * ACTIVE role's system prompt and applies its model override (the
   * per-session role-switch seam; see the module docstring). A split provider
   * with no registered dsh llm adapter degrades to a model-only override with
   * a warning when a `providerRoutes` probe is wired (the provider-route
   * safety path). It then delegates in order: the configured `onSpawn` hook
   * when wired, otherwise the host provider named by `spawnProviderName`
   * (default `"spawn"`). It throws `DshSpawnRecursionError` when that name
   * collides with a registered agent id, and `DshSpawnNotWiredError` when no
   * such host provider is registered.
   *
   * @param definition - The rolebox agent definition to translate.
   * @returns A SubagentProvider ready for `ctx.subagents.registerProvider`.
   */
  readonly buildProvider = (definition: AgentDefinition): DshSubagentProvider => {
    const capabilities = buildCapabilities(definition);
    return {
      name: definition.id,
      capabilities,
      inheritsParentContext: false,
      // dsh 0.3.x requires the explicit continuable flag; providers also keep
      // prepareContinuable so the 0.2.x method-presence gate takes the same
      // local activation path.
      continuable: true,
      start: async (request: DshResolvedSubagentStartRequest): Promise<DshSubagentRun> => {
        const composed = this.resolveComposition(definition, request);
        const startRequest: DshResolvedSubagentStartRequest = {
          ...request,
          prompt: composed.prompt,
          agentOptions: composed.agentOptions,
        };
        if (this.onSpawn) {
          return this.onSpawn(definition, startRequest);
        }
        // Host-provider delegation: forward the RESOLVED start request to an
        // already-registered dsh provider (default `spawn`) so the child keeps
        // this role's descriptor/provider identity and no second
        // subagent/start pair is emitted. A name colliding with a registered
        // agent id would re-enter this same start() — refuse instead.
        const hostName = this.spawnProviderName ?? "spawn";
        if (this.entries.has(hostName)) {
          throw new DshSpawnRecursionError(definition.id, hostName);
        }
        const host = this.subagents.getProvider(hostName);
        if (!host || host.start === undefined) {
          throw new DshSpawnNotWiredError(
            definition.id,
            hostName,
            this.subagents.list(),
          );
        }
        return host.start(startRequest);
      },
      // Continuable-creation capability (dsh's analogue of opencode
      // `Task(task_id=…)` resumption). Method presence is the capability the
      // dsh 0.2.x service checks before reserving any child resources
      // (`packages/subagent/subagent/src/index.ts:593-606`); a provider that
      // omits it is rejected there with `UNSUPPORTED_CAPABILITY`.
      //
      // FRESH-START declaration: this returns a spec with
      // NO `seed`, so the continuation manager materializes the child session
      // fresh — the child is NOT seeded with the parent's completed-turn
      // history (`packages/subagent/subagent/src/types.ts:237-244`; the
      // manager reads `prepared.seed` at `continuation.ts:144-145`). This is
      // the spec's only field and its absence is exactly the fresh-start
      // signal, consistent with this provider's `inheritsParentContext: false`.
      //
      // The provider deliberately touches NONE of `request` (sessionId/parent/
      // signal): the continuation manager owns the child's identity,
      // composition, prompt delivery, cold resume, ownership, and disposal, so
      // the provider must not construct or touch the child Agent.
      prepareContinuable: async (
        _request: DshContinuableCreateRequest,
      ): Promise<DshContinuableCreateSpec> => ({}),
    };
  };

  /**
   * Compose the start request for ONE spawn, at the call site.
   *
   * THE 0.2.x SEAM. On the current dsh line a provider that declares
   * `prepareContinuable` takes the LOCAL path: `SubagentRuntime.startActivation`
   * composes the child itself and NEVER calls the provider's `start()`. So the
   * role prompt, the active-role override, the spawn-context blocks and the
   * definition's model must be resolved BEFORE the start request is handed to
   * the service — this method is that one composition, and the dispatch
   * adapter / outcome delivery both call it.
   *
   * `workerExecutionPrompt` carries graph execution guidance only. When present,
   * it suppresses the definition's role prepend and parent session context;
   * the worker boundary registers the role in the child's system section.
   * An UNKNOWN agent id is forwarded
   * untouched: the provider lookup inside `startActivation` reports it by name.
   */
  composeSpawnRequest(
    agentId: string,
    request: DshSubagentStartRequest,
    workerExecutionPrompt?: string,
  ): DshSubagentStartRequest {
    const definition = this.entries.get(agentId)?.definition;
    if (definition === undefined) return request;
    const composed = this.resolveComposition(definition, request, workerExecutionPrompt);
    return {
      ...request,
      prompt: composed.prompt,
      agentOptions: composed.agentOptions,
    };
  }

  /**
   * The ONE prompt/model composition shared by the provider's external `start()`
   * and {@link composeSpawnRequest}, so the two cannot drift.
   */
  private resolveComposition(
    definition: AgentDefinition,
    request: DshSubagentStartRequest,
    workerExecutionPrompt?: string,
  ): SpawnComposition {
    return resolveSpawnComposition(definition, request, workerExecutionPrompt, {
      definitionOf: (agentId) => this.entries.get(agentId)?.definition,
      activeRole: this.activeRole,
      contextProvider: this.contextProvider,
      providerRoutes: this.providerRoutes,
      logger: { warn: (message) => log.warn(message) },
    });
  }
}
