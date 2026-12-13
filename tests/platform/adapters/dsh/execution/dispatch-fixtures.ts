/**
 * Shared fixture for the split DSH dispatch test files.
 *
 * Owns the controllable dsh sub-agent service double, the temporary store
 * directory and the per-test adapter instance. Each split test file registers
 * setupDispatchFixture/teardownDispatchFixture as its own hooks.
 *
 * @module
 */

import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { DshDispatchAdapter } from "../../../../../src/platform/adapters/dsh/execution/dispatch.ts";
import type { DshSubagentDispatchRuntime, DshSubagentResult } from "../../../../../src/platform/adapters/dsh/execution/dispatch.ts";
import type {
  DshContinuableCreateRequest,
  DshContinuableCreateSpec,
  DshSubagentActivation,
  DshSubagentActivationSpec,
  DshSubagentProvider,
  DshSubagentRun,
  DshSubagentStartRequest,
  DshResolvedSubagentStartRequest,
} from "../../../../../src/platform/adapters/dsh/roles/agent-registrar.ts";
import { removeTempTree } from "../../../../helpers/temp-dirs.ts";

/** A controllable dsh run: the `result` promise settles via complete()/fail(). */
export class FakeRun implements DshSubagentRun {
  readonly id: string;
  disposeCalls = 0;
  result: Promise<DshSubagentResult>;
  private resolveResult!: (value: DshSubagentResult) => void;
  private rejectResult!: (err: unknown) => void;

  constructor(id: string) {
    this.id = id;
    this.result = new Promise<DshSubagentResult>((resolve, reject) => {
      this.resolveResult = resolve;
      this.rejectResult = reject;
    });
  }

  /** Settle the run like a real dsh provider finishing (never rejects). */
  complete(result: DshSubagentResult): void {
    this.resolveResult(result);
  }

  /** Reject the run's result promise (defensive path in the adapter). */
  fail(err: unknown): void {
    this.rejectResult(err);
  }

  async dispose(): Promise<void> {
    this.disposeCalls++;
  }
}

/**
 * Fake `SubagentRuntime` (`ctx.subagents`) mirroring the dsh 0.2.x seam's
 * provider delegation. `startActivation(spec)` resolves the provider registered
 * under `spec.provider` and ROUTES on `prepareContinuable`, exactly as the real
 * runtime does (`packages/subagent/subagent/src/index.ts:269-284`):
 *
 *   - a provider that DECLARES it takes dsh's LOCAL path
 *     (`manager.startLocal`): the runtime composes the child itself and never
 *     calls the provider's `start()`. Every rolebox agent provider declares it in
 *     production, so a caller that needs role materialization must compose the
 *     request at the CALL SITE (`DshAgentRegistrar.composeSpawnRequest`) first;
 *   - a provider without it takes the EXTERNAL path: `start()` is called with
 *     the resolved request (descriptor stamped) and its run is projected onto
 *     the activation. That is the path {@link seedProvider} providers take, so a
 *     provider-level spawn rejection still surfaces through the seam instead of
 *     being swallowed.
 *
 * Records every activation's request.
 *
 * Each provider seeded via {@link seedProvider} yields a controllable run.
 * Per-agent behavior:
 *   - `autoComplete.get(agent)` — the run completes on a macrotask with the
 *     given result (normal graph flow).
 *   - `autoError.get(agent)` — starting the agent REJECTS with the message
 *     (provider-level spawn failure → engine escalate / loop round error).
 *   - otherwise — the run stays pending until the test calls
 *     `completeRun(runId, result)`.
 */
export class FakeSubagentService implements DshSubagentDispatchRuntime {
  readonly providers = new Map<string, DshSubagentProvider>();
  readonly started: Array<{ name: string; request: DshSubagentStartRequest }> = [];
  readonly runs = new Map<string, FakeRun>();
  readonly autoComplete = new Map<string, DshSubagentResult>();
  readonly autoError = new Map<string, string>();
  private seq = 0;

  registerProvider(provider: DshSubagentProvider): () => void {
    this.providers.set(provider.name, provider);
    return () => {
      this.providers.delete(provider.name);
    };
  }

  getProvider(name: string): DshSubagentProvider | undefined {
    return this.providers.get(name);
  }

  list(): string[] {
    return [...this.providers.keys()];
  }

  /**
   * Mirror dsh's service-side continuable gate
   * (`packages/subagent/subagent/src/index.ts:271-273`, dsh 0.2.x): resolving a
   * provider's detached continuable-creation contribution throws a typed
   * `UNSUPPORTED_CAPABILITY` error when the provider does not implement
   * `prepareContinuable`, and otherwise delegates to it. Method PRESENCE IS the
   * capability, so this is exactly the surface a continuity-capable rolebox
   * provider must survive without rejection.
   */
  async prepareContinuable(
    name: string,
    request: DshContinuableCreateRequest,
  ): Promise<DshContinuableCreateSpec> {
    const provider = this.providers.get(name);
    if (!provider) {
      throw new Error(`dsh subagent provider "${name}" is not registered`);
    }
    if (provider.prepareContinuable === undefined) {
      const err = new Error(
        `subagent provider "${provider.name}" does not support continuable children ` +
          "(no prepareContinuable capability)",
      );
      (err as { code?: string }).code = "UNSUPPORTED_CAPABILITY";
      throw err;
    }
    return provider.prepareContinuable(request);
  }

  /**
   * dsh 0.2.x `SubagentRuntime.startActivation` — the only entry that
   * establishes a child on this line. See the class docstring for the routing.
   */
  async startActivation(spec: DshSubagentActivationSpec): Promise<DshSubagentActivation> {
    this.started.push({
      name: spec.provider,
      request: { ...spec.request, label: spec.label, signal: spec.signal },
    });
    const provider = this.providers.get(spec.provider);
    if (!provider) {
      throw new Error(`dsh subagent provider "${spec.provider}" is not registered`);
    }
    const prepareContinuable = provider.prepareContinuable;
    if (prepareContinuable !== undefined) {
      // LOCAL path: the runtime owns identity, composition and prompt delivery,
      // so the provider's own start() is deliberately not called. The fake still
      // has to hand the engine a controllable run.
      const requestedChildId = spec.childId ?? `dsh-child-${++this.seq}`;
      await prepareContinuable({
        sessionId: requestedChildId,
        parent: spec.request.parent,
        signal: spec.signal,
      });
      const run = this.mintRun(spec.provider);
      return {
        childId: run.id,
        messageId: `dsh-message-${run.id}`,
        result: run.result,
        dispose: () => run.dispose(),
      };
    }
    const start = provider.start;
    if (start === undefined) {
      throw new Error(
        `dsh subagent provider "${spec.provider}" declares neither prepareContinuable nor start`,
      );
    }
    // EXTERNAL path: the service stamps the detached one-shot descriptor before
    // dispatching to the provider (SUBAGENT_DESCRIPTOR_VERSION === 2).
    const run = await start({
      ...spec.request,
      label: spec.label,
      signal: spec.signal,
      descriptor: { version: 2, mode: "one-shot", provider: spec.provider },
    });
    return { childId: run.id, result: run.result, dispose: () => run.dispose() };
  }

  /** Manually settle a specific run (for controllable tests). */
  completeRun(runId: string, result: DshSubagentResult): void {
    this.runs.get(runId)?.complete(result);
  }

  /** Mint the controllable run a start yields (or reject when autoError names it). */
  private mintRun(name: string): FakeRun {
    const rejectMsg = this.autoError.get(name);
    if (rejectMsg) throw new Error(rejectMsg);
    const id = `dsh-run-${++this.seq}`;
    const run = new FakeRun(id);
    this.runs.set(id, run);
    const auto = this.autoComplete.get(name);
    if (auto) {
      queueMicrotask(() => run.complete(auto));
    }
    return run;
  }

  /**
   * Register a provider for an agent so the adapter's mapping guard passes.
   * The seeded provider is EXTERNAL (no `prepareContinuable`), so the runtime
   * routes to its `start()`, which yields the controllable run (or rejects when
   * `autoError` names it).
   */
  seedProvider(name: string): void {
    this.providers.set(name, {
      name,
      capabilities: {
        agentOptions: true,
        agentPreset: false,
        outputSchema: false,
        depthLimit: false,
      },
      inheritsParentContext: false,
      start: async () => this.mintRun(name),
    });
  }
}

/** Drain pending promise continuations (one macrotask turn) without a fixed delay. */
export const flushAsyncWork = () => new Promise<void>((resolve) => setImmediate(resolve));

export const outputBlock = (text: string) => [{ type: "text", text }];

// ── Shared setup ────────────────────────────────────────────────────────────

/**
 * Sentinel live parent `Agent` resolved for every spawn by the shared
 * fixture's resolver. The adapter forwards the SAME reference onto the start
 * request (dsh requires `parent: Agent`).
 */
export const fakeParent = { id: "fake-parent-agent", inject: () => undefined };

export const fx = {
  tmpDir: "",
  service: null as unknown as FakeSubagentService,
  dispatch: null as unknown as DshDispatchAdapter,
  logDetaches: [] as Array<() => void>,
};

export function setupDispatchFixture(): void {
  fx.tmpDir = mkdtempSync(join(tmpdir(), "rolebox-dsh-dispatch-"));
  fx.service = new FakeSubagentService();
  fx.dispatch = new DshDispatchAdapter({
    subagents: fx.service,
    directory: fx.tmpDir,
    parentResolver: () => fakeParent,
  });
}

export function teardownDispatchFixture(): void {
  for (const detach of fx.logDetaches.splice(0)) detach();
  // Release the fixture's stores, then remove the tree ONCE — a removal that
  // throws must not leave the directory queued for the next sweep.
  removeTempTree(fx.tmpDir);
}

