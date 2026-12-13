import { declaredNodeTools, declaredNodeToolPresentation } from "../compiler/plan.ts";
import type { WorkerToolPresentation } from "../domain/worker-tools.ts";
import {
  WORKER_DELEGATION_GRAPH_TOOLS,
  type GraphToolName,
  type OutcomeWorkerPrincipal,
  type OutcomeWorkerToolGrant,
} from "./tool-binding.ts";
import {
  decodeStoredDefinition,
  readStoredDefinition,
  readStoredRunStateOf,
  type StoredDeclaredGraph,
  type StoredRunStateReading,
} from "../persistence/declared-record.ts";
import { loadGraphStoreSync } from "../store/load.ts";
import { GraphStore } from "../store/graph-store.ts";
import {
  classifyChildGraphLifecycle,
  isAttemptActiveInLedger,
  parentAttemptInactiveRefusal,
} from "./attempt-lifecycle.ts";
import type { HostDispatchExecution } from "../store/records.ts";
import { dispatchEffectKeyOf } from "../outcome/dispatch-effects.ts";
import type { OutcomeDispatchEffectKey } from "../outcome/dispatch-effects.ts";
import { readDispatchRequest } from "../outcome/runtime-readings.ts";
import type { HostAttemptBinding, HostDispatchInvocation } from "./dispatch-host.ts";
import type { HostExecutionIdentity } from "./execution-index.ts";
import type { HostWorkerAttemptRef, HostWorkerBinding } from "../outcome/host-identity.ts";
import type { HostWorkerSessionHolder } from "./identity.ts";
import type { CredentialStoreIdentity } from "../outcome/credential-isolation.ts";
import type { OutcomeHostOptions } from "./outcome-host-types.ts";
import { recordedNodeOf } from "./outcome-host-reader.ts";

interface WorkerGraphBindings {
  readonly dispatch: ReadonlyMap<string, { readonly nodeId: string; readonly attemptId: string }>;
  recorded?: StoredRunStateReading;
  recordedNodes?: ReadonlyMap<string, string | undefined>;
}

interface WorkerReadSnapshot {
  readonly revision: string;
  principals?: ReadonlyMap<string, OutcomeWorkerPrincipal>;
  readonly definitions: Map<string, StoredDeclaredGraph | undefined>;
  readonly bindings: Map<string, WorkerGraphBindings>;
  readonly grants: Map<string, BoundWorkerTools | undefined>;
}

interface BoundWorkerTools {
  readonly agent: string;
  readonly grant: OutcomeWorkerToolGrant;
}

const BASELINE_WORKER_GRANT: OutcomeWorkerToolGrant = Object.freeze({
  inheritedTools: Object.freeze([]),
});

export interface HostWorkerAccessOptions {
  readonly storeRoot: string;
  readonly sharedStore: GraphStore | undefined;
  readonly workerSessionOf:
    | ((execution: HostExecutionIdentity) => string | undefined)
    | undefined;
  readonly workerTaskToolsOf: OutcomeHostOptions["workerTaskToolsOf"];
  readonly workerDelegationPolicy: OutcomeHostOptions["workerDelegationToolsOf"];
  readonly presentationPolicy: OutcomeHostOptions["workerToolPresentationOf"];
  readonly defaultWorkerToolPresentation: WorkerToolPresentation | undefined;
  readonly workerSessions: HostWorkerSessionHolder;
  readonly isClosed: () => boolean;
  readonly executionBindingOf: (attempt: {
    readonly graphId: string;
    readonly attemptId: string;
  }) => HostExecutionIdentity | undefined;
  readonly originOf: (graphId: string) => HostDispatchInvocation | undefined;
  readonly cachedBindingFor: (principal: OutcomeWorkerPrincipal) => HostAttemptBinding | undefined;
}

/**
 * Worker-side collaborator for {@link OutcomeHost}: reverse worker-principal
 * index, policy-derived worker tool grants, and the worker tool/credential
 * boundary facts.
 *
 * Kept out of the host facade so worker authorization and its scoped store
 * snapshot cache live in one place instead of sharing the host's other state.
 */
export class HostWorkerAccess {
  private readonly workerPrincipals = new Map<string, OutcomeWorkerPrincipal>();
  private workerReadStore: GraphStore | undefined;
  private workerReadSnapshot: WorkerReadSnapshot | undefined;

  constructor(private readonly options: HostWorkerAccessOptions) {}

  /** Whether this host can derive a worker session for a confirmed execution. */
  hasWorkerDerivation(): boolean {
    return this.options.workerSessionOf !== undefined;
  }

  /** Derive the platform child session of one confirmed execution. */
  workerSessionFor(execution: HostExecutionIdentity): string | undefined {
    return this.options.workerSessionOf?.(execution);
  }

  /**
   * What this host confirmed it dispatched one attempt AS — the binding a
   * worker submission is checked against.
   */
  bindingOf(attempt: HostWorkerAttemptRef): HostWorkerBinding | undefined {
    const execution = this.options.executionBindingOf(attempt);
    if (execution === undefined) return undefined;
    const workerSessionId = this.options.workerSessionOf?.(execution);
    if (workerSessionId === undefined || workerSessionId.length === 0) return undefined;
    return Object.freeze({
      graphId: attempt.graphId,
      nodeId: attempt.nodeId,
      attemptId: attempt.attemptId,
      executionId: execution.executionId,
      ...(execution.taskId === undefined ? {} : { taskId: execution.taskId }),
      workerSessionId,
    });
  }

  /** Record one session as the worker of an attempt, from a host fact. */
  rememberPrincipal(
    effect: OutcomeDispatchEffectKey,
    execution: HostExecutionIdentity,
  ): void {
    const workerSessionOf = this.options.workerSessionOf;
    if (workerSessionOf === undefined) return;
    let workerSessionId: string | undefined;
    try {
      workerSessionId = workerSessionOf(execution);
    } catch {
      return;
    }
    if (typeof workerSessionId !== "string" || workerSessionId.length === 0) return;
    this.workerPrincipals.set(
      workerSessionId,
      Object.freeze({
        graphId: effect.graphId,
        attemptId: effect.attemptId,
        executionId: execution.executionId,
        workerSessionId,
      }),
    );
  }

  /** What this host bound one session as, or `undefined` when it bound nothing. */
  principalOf(sessionId: string): OutcomeWorkerPrincipal | undefined {
    const remembered = this.workerPrincipals.get(sessionId);
    if (remembered !== undefined) return remembered;
    return this.dispatchedPrincipalOf(sessionId);
  }

  /** Whether one credential identity is the caller's to read. */
  credentialIsCallersToRead(identity: CredentialStoreIdentity): boolean {
    const sessionId = this.options.workerSessions.currentSession();
    if (sessionId === undefined) return true;
    const principal = this.principalOf(sessionId);
    if (principal === undefined) return true;
    return (
      (principal.graphId === identity.graphId && principal.attemptId === identity.attemptId) ||
      this.options.originOf(identity.graphId)?.sessionId === sessionId
    );
  }

  /**
   * Resolve worker presentation and host authorization from verified bindings.
   * Missing or unreadable bindings and definitions provide no inherited task tools.
   */
  toolGrantOf(principal: OutcomeWorkerPrincipal): OutcomeWorkerToolGrant {
    const binding = this.nodeToolGrantOf(principal);
    if (!binding) return BASELINE_WORKER_GRANT;
    const { agent, grant } = binding;
    if (
      !this.options.workerTaskToolsOf &&
      !this.options.presentationPolicy &&
      !this.options.workerDelegationPolicy
    ) {
      return grant;
    }
    try {
      const origin = this.options.originOf(principal.graphId);
      // A lost origin cannot substantiate a preset override or a legacy code broker.
      if (!origin && this.options.presentationPolicy) return BASELINE_WORKER_GRANT;
      const tools = this.hostWorkerTools(origin, agent, grant.toolPresentation, principal);
      return Object.freeze({ ...grant, ...tools });
    } catch {
      return BASELINE_WORKER_GRANT;
    }
  }

  /** The tools/presentation one worker dispatch runs with. */
  hostWorkerTools(
    invocation: HostDispatchInvocation | undefined,
    workerAgent: string,
    declared?: WorkerToolPresentation,
    principal?: OutcomeWorkerPrincipal,
  ) {
    const inheritedTools = this.inheritedTaskTools(invocation, workerAgent);
    const delegationTools = this.resolvedDelegationTools(invocation, workerAgent, principal);
    const preset =
      invocation && this.options.presentationPolicy?.(invocation, workerAgent, inheritedTools);
    const toolPresentation =
      preset ?? declared ?? this.options.defaultWorkerToolPresentation;
    return {
      ...(inheritedTools === undefined ? {} : { inheritedTools }),
      ...(delegationTools === undefined ? {} : { delegationTools }),
      ...(toolPresentation === undefined ? {} : { toolPresentation }),
    };
  }

  declaredToolsOf(principal: OutcomeWorkerPrincipal): readonly string[] | undefined {
    return this.toolGrantOf(principal).declaredTools;
  }

  toolPresentationOf(principal: OutcomeWorkerPrincipal): WorkerToolPresentation | undefined {
    return this.toolGrantOf(principal).toolPresentation;
  }

  /**
   * Resolve a session's confirmed worker principal using the parent-graph
   * authorization path (a writable store or the shared memory store).
   */
  parentPrincipalOf(sessionId: string): OutcomeWorkerPrincipal | undefined {
    const remembered = this.workerPrincipals.get(sessionId);
    if (remembered !== undefined) return remembered;
    const workerSessionOf = this.options.workerSessionOf;
    if (workerSessionOf === undefined) return undefined;
    let store: GraphStore | undefined;
    let ownsStore = false;
    try {
      if (this.options.sharedStore !== undefined) {
        store = this.options.sharedStore;
      } else {
        store = GraphStore.openFile(this.options.storeRoot);
        ownsStore = true;
      }
      for (const row of store.readWorkerExecutions()) {
        if (row.state !== "created") continue;
        let derived: string | undefined;
        try {
          derived = workerSessionOf(row.execution);
        } catch {
          continue;
        }
        if (derived !== sessionId) continue;
        return this.principalOfRow(row, sessionId);
      }
      return undefined;
    } catch {
      return undefined;
    } finally {
      if (ownsStore && store !== undefined) {
        try {
          store.close();
        } catch {
          // The caller already has its answer/refusal.
        }
      }
    }
  }

  /**
   * Fast-path pre-await check for starting a child graph: refuses starting or
   * re-dispatching while its parent attempt is already inactive.
   */
  checkParentAttemptForGraphStart(
    childGraphId: string,
    parentPrincipal: OutcomeWorkerPrincipal,
  ) {
    let store: GraphStore | undefined;
    let ownsStore = false;
    try {
      if (this.options.sharedStore !== undefined) {
        store = this.options.sharedStore;
      } else {
        store = GraphStore.openFile(this.options.storeRoot);
        ownsStore = true;
      }
      if (isAttemptActiveInLedger(store, parentPrincipal)) return undefined;
      const lifecycle = classifyChildGraphLifecycle(store, childGraphId);
      const run = store.runs.readRun(childGraphId);
      const reexec =
        run !== undefined ? store.runs.readReexecution(childGraphId, run.runId) : undefined;
      const hasPendingReexec = reexec !== undefined && reexec.successorRunId === undefined;
      if (!hasPendingReexec && (lifecycle === "complete" || lifecycle === "stopped")) {
        return undefined;
      }
      return parentAttemptInactiveRefusal(parentPrincipal, childGraphId);
    } catch {
      return parentAttemptInactiveRefusal(parentPrincipal, childGraphId);
    } finally {
      if (ownsStore && store !== undefined) store.close();
    }
  }

  /** Release the retained worker read-only snapshot store. */
  close(): void {
    this.releaseWorkerReadStore();
  }

  private resolvedDelegationTools(
    invocation: HostDispatchInvocation | undefined,
    workerAgent: string,
    principal?: OutcomeWorkerPrincipal,
  ): readonly GraphToolName[] | undefined {
    if (!this.options.workerDelegationPolicy) return undefined;
    if (!invocation || (principal !== undefined && !this.isWorkerAttemptActive(principal))) {
      return Object.freeze([]);
    }
    try {
      const tools = this.options.workerDelegationPolicy(invocation, workerAgent);
      if (!Array.isArray(tools) || tools.length === 0) return Object.freeze([]);
      const allowed = [...new Set(tools.filter((name) => WORKER_DELEGATION_GRAPH_TOOLS.includes(name)))];
      return Object.freeze(allowed);
    } catch {
      return Object.freeze([]);
    }
  }

  private isWorkerAttemptActive(principal: OutcomeWorkerPrincipal): boolean {
    if (this.options.isClosed()) return false;
    if (this.options.sharedStore !== undefined) {
      return isAttemptActiveInLedger(this.options.sharedStore, principal);
    }
    return this.readWorkerSnapshot((store) => isAttemptActiveInLedger(store, principal)) === true;
  }

  private inheritedTaskTools(
    invocation: HostDispatchInvocation | undefined,
    workerAgent: string,
  ): readonly string[] | undefined {
    if (!this.options.workerTaskToolsOf) return undefined;
    if (!invocation) return Object.freeze([]);
    try {
      const tools = this.options.workerTaskToolsOf(invocation, workerAgent);
      return Object.freeze(
        Array.isArray(tools) && tools.every((name) => typeof name === "string" && name.length > 0)
          ? [...new Set(tools)]
          : [],
      );
    } catch {
      return Object.freeze([]);
    }
  }

  private nodeToolGrantOf(principal: OutcomeWorkerPrincipal): BoundWorkerTools | undefined {
    if (this.options.isClosed()) return undefined;
    if (this.options.sharedStore !== undefined) {
      // Memory bindings have no independently observable commit revision.
      try {
        const binding = this.options.cachedBindingFor(principal);
        if (binding === undefined) return undefined;
        const reading = readStoredDefinition(this.options.storeRoot, principal.graphId);
        return reading.kind === "ok"
          ? this.toolGrantOfPlan(reading.declared, binding.nodeId)
          : undefined;
      } catch {
        return undefined;
      }
    }
    return this.readWorkerSnapshot((store, snapshot) => {
      const key = JSON.stringify([principal.graphId, principal.attemptId]);
      if (snapshot.grants.has(key)) return snapshot.grants.get(key);
      const grant = this.readWorkerToolGrant(store, snapshot, principal);
      snapshot.grants.set(key, grant);
      return grant;
    });
  }

  private readWorkerToolGrant(
    store: GraphStore,
    snapshot: WorkerReadSnapshot,
    principal: OutcomeWorkerPrincipal,
  ): BoundWorkerTools | undefined {
    const declared = this.workerDefinitionOf(store, snapshot, principal.graphId);
    if (declared === undefined) return undefined;
    const local = this.options.cachedBindingFor(principal);
    let nodeId = local?.nodeId;
    if (nodeId === undefined) {
      const effect = dispatchEffectKeyOf(principal.graphId, principal.attemptId);
      const row = store.readExecution(effect);
      if (row === undefined || row.attemptId !== principal.attemptId) return undefined;
      nodeId = this.workerNodeOf(store, snapshot, declared, effect.effectId, principal.attemptId);
    }
    if (nodeId === undefined) return undefined;
    return this.toolGrantOfPlan(declared, nodeId);
  }

  private toolGrantOfPlan(
    declared: StoredDeclaredGraph,
    nodeId: string,
  ): BoundWorkerTools | undefined {
    const node = declared.plan.nodes.find((node) => node.id === nodeId);
    if (!node) return undefined;
    const declaredTools = declaredNodeTools(declared.plan, nodeId);
    const toolPresentation =
      declaredNodeToolPresentation(declared.plan, nodeId) ??
      this.options.defaultWorkerToolPresentation;
    const grant = Object.freeze({
      ...(declaredTools === undefined ? {} : { declaredTools }),
      ...(toolPresentation === undefined ? {} : { toolPresentation }),
    });
    return { agent: node.agent, grant };
  }

  private workerDefinitionOf(
    store: GraphStore,
    snapshot: WorkerReadSnapshot,
    graphId: string,
  ): StoredDeclaredGraph | undefined {
    if (snapshot.definitions.has(graphId)) return snapshot.definitions.get(graphId);
    const row = store.readDefinition(graphId);
    const reading = row === undefined ? undefined : decodeStoredDefinition(row);
    const declared = reading?.kind === "ok" ? reading.declared : undefined;
    snapshot.definitions.set(graphId, declared);
    return declared;
  }

  private workerNodeOf(
    store: GraphStore,
    snapshot: WorkerReadSnapshot,
    declared: StoredDeclaredGraph,
    effectId: string,
    attemptId: string,
  ): string | undefined {
    let bindings = snapshot.bindings.get(declared.graphId);
    if (bindings === undefined) {
      const dispatch = new Map<string, { nodeId: string; attemptId: string }>();
      for (const effect of store.pendingEffects(declared.graphId)) {
        const reading = readDispatchRequest(effect.payload, {
          graphId: declared.graphId,
          planRevision: declared.plan.planRevision,
        });
        if (reading.kind === "ok") dispatch.set(effect.effectId, reading.target);
      }
      bindings = { dispatch };
      snapshot.bindings.set(declared.graphId, bindings);
    }
    const dispatch = bindings.dispatch.get(effectId);
    if (dispatch?.attemptId === attemptId) return dispatch.nodeId;
    const reading = (bindings.recorded ??= readStoredRunStateOf(store, declared));
    if (reading.kind !== "recorded") {
      return recordedNodeOf(store, declared, attemptId, reading);
    }
    if (bindings.recordedNodes === undefined) {
      const nodes = new Map<string, string | undefined>();
      for (const node of reading.state.nodes) {
        if (node.attemptId === undefined) continue;
        if (!nodes.has(node.attemptId)) nodes.set(node.attemptId, node.nodeId);
        else if (nodes.get(node.attemptId) !== node.nodeId) nodes.set(node.attemptId, undefined);
      }
      bindings.recordedNodes = nodes;
    }
    return bindings.recordedNodes.get(attemptId);
  }

  private dispatchedPrincipalOf(sessionId: string): OutcomeWorkerPrincipal | undefined {
    const workerSessionOf = this.options.workerSessionOf;
    if (workerSessionOf === undefined) return undefined;
    if (this.options.sharedStore !== undefined) {
      // Memory durability tracks principals through rememberPrincipal; there is
      // no file snapshot to consult here.
      return undefined;
    }
    return this.readWorkerSnapshot((store, snapshot) => {
      if (snapshot.principals === undefined) {
        const principals = new Map<string, OutcomeWorkerPrincipal>();
        for (const row of store.readWorkerExecutions()) {
          if (row.state !== "created") continue;
          let workerSessionId: string | undefined;
          try {
            workerSessionId = workerSessionOf(row.execution);
          } catch {
            continue;
          }
          if (
            typeof workerSessionId !== "string" ||
            workerSessionId.length === 0 ||
            principals.has(workerSessionId)
          ) {
            continue;
          }
          principals.set(workerSessionId, this.principalOfRow(row, workerSessionId));
        }
        snapshot.principals = principals;
      }
      return snapshot.principals.get(sessionId);
    });
  }

  private principalOfRow(
    row: Extract<HostDispatchExecution, { state: "created" }>,
    workerSessionId: string,
  ): OutcomeWorkerPrincipal {
    return Object.freeze({
      graphId: row.graphId,
      attemptId: row.attemptId,
      executionId: row.execution.executionId,
      workerSessionId,
    });
  }

  private readWorkerSnapshot<T>(
    read: (store: GraphStore, snapshot: WorkerReadSnapshot) => T,
  ): T | undefined {
    if (this.options.isClosed()) return undefined;
    try {
      if (this.workerReadStore === undefined) {
        const loaded = loadGraphStoreSync(this.options.storeRoot);
        if (loaded.kind !== "valid") return undefined;
        this.workerReadStore = loaded.value;
      }
      const store = this.workerReadStore;
      let selected: WorkerReadSnapshot | undefined;
      const value = store.readOnlySnapshot((revision) => {
        selected = this.workerReadSnapshot?.revision === revision
          ? this.workerReadSnapshot
          : {
            revision,
            definitions: new Map(),
            bindings: new Map(),
            grants: new Map(),
          };
        return read(store, selected);
      });
      this.workerReadSnapshot = selected;
      return value;
    } catch {
      this.releaseWorkerReadStore();
      return undefined;
    }
  }

  private releaseWorkerReadStore(): void {
    this.workerReadSnapshot = undefined;
    const store = this.workerReadStore;
    this.workerReadStore = undefined;
    store?.close();
  }
}
