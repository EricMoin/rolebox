/**
 * Phase 2A — outcome runtime P2/P3 boundary regressions:
 *   - P2-3: host-completion with a pending node answers node-not-dispatched;
 *   - P3-26: host-derived malformed credential refusal names its channel code;
 *   - P2-4: capability readers preserve the original method receiver;
 *   - P3-15: untrusted readers read fields once and contain hostile getters.
 */
import { describe, expect, it } from "vitest";

import { buildDeclaredOutcomeGraph } from "../../../src/graph/tools/declare-graph.ts";
import type { OutcomeGraphState } from "../../../src/graph/outcome/graph-state.ts";
import { naturalCompletionProposalOf } from "../../../src/graph/outcome/natural-completion.ts";
import { resolveSettlementIdentity } from "../../../src/graph/outcome/settlement-identity.ts";
import {
  readCurrentHostIdentity,
  readHostIdentityCapability,
  readCurrentWorkerSession,
  readHostWorkerBindingFor,
  type HostInvocationIdentity,
  type HostWorkerAttemptRef,
  type HostWorkerBinding,
} from "../../../src/graph/outcome/host-identity.ts";
import {
  readCredentialIsolationAdapter,
  readCredentialIsolationStore,
} from "../../../src/graph/outcome/credential-isolation.ts";
import {
  readDispatchRequest,
  readHostCompletionFact,
} from "../../../src/graph/outcome/runtime-readings.ts";

const plan = buildDeclaredOutcomeGraph({
  declaration: {
    version: 3,
    name: "p2.identity",
    nodes: [{ id: "work", agent: "agent.work", prompt: "Do the work.", outcomes: [{ id: "done" }] }],
    edges: [],
  },
}).plan;

const context = {
  graphId: plan.graphId,
  plan,
  planRevision: plan.planRevision,
};

const proposal = naturalCompletionProposalOf({
  nodeId: "work",
  outcomeId: "done",
  credential: undefined,
});

const execution = { executionId: "exec-1" };

describe("P2-3 — host-completion pending node has its own refusal", () => {
  it("returns node-not-dispatched for a pending node instead of attempt-mismatch", () => {
    const state = {
      nodes: [{ nodeId: "work", status: "pending", arrivals: [] }],
    } as unknown as OutcomeGraphState;
    const reading = resolveSettlementIdentity({
      context,
      proposal,
      state,
      hostIdentity: { kind: "absent" },
      source: "natural-completion",
      expectedAttemptId: "work#1",
      hostCompletion: execution,
    });
    expect(reading.kind).toBe("refused");
    if (reading.kind !== "refused") return;
    expect(reading.refusal.code).toBe("node-not-dispatched");
    expect(reading.refusal.path).toBe("$.nodeId");
  });

  it("keeps attempt-mismatch for a node with no recorded attempt and for a different attempt", () => {
    const absent = {
      nodes: [],
    } as unknown as OutcomeGraphState;
    const missing = resolveSettlementIdentity({
      context,
      proposal,
      state: absent,
      hostIdentity: { kind: "absent" },
      source: "natural-completion",
      expectedAttemptId: "work#1",
      hostCompletion: execution,
    });
    expect(missing.kind).toBe("refused");
    if (missing.kind === "refused") {
      expect(missing.refusal.code).toBe("attempt-mismatch");
      expect(missing.refusal.message).toContain("records no attempt");
    }

    const dispatched = {
      nodes: [
        {
          nodeId: "work",
          status: "dispatched",
          attemptId: "work#2",
          attemptSeq: 2,
          attemptCredentialDigest: "sha256:" + "0".repeat(64),
          dispatchedAt: 1,
          arrivals: [],
        },
      ],
    } as unknown as OutcomeGraphState;
    const other = resolveSettlementIdentity({
      context,
      proposal,
      state: dispatched,
      hostIdentity: { kind: "absent" },
      source: "natural-completion",
      expectedAttemptId: "work#1",
      hostCompletion: execution,
    });
    expect(other.kind).toBe("refused");
    if (other.kind === "refused") {
      expect(other.refusal.code).toBe("attempt-mismatch");
      expect(other.refusal.message).toContain("work#2");
    }
  });
});

describe("P3-26 — malformed host-completion credential code follows the source", () => {
  const withCredential = naturalCompletionProposalOf({
    nodeId: "work",
    outcomeId: "done",
    credential: "credential:bearer",
  });
  const state = {
    nodes: [{ nodeId: "work", status: "pending", arrivals: [] }],
  } as unknown as OutcomeGraphState;

  it("uses malformed-host-derived-completion for the host-derived channel", () => {
    const reading = resolveSettlementIdentity({
      context,
      proposal: withCredential,
      state,
      hostIdentity: { kind: "absent" },
      source: "host-derived",
      expectedAttemptId: "work#1",
      hostCompletion: execution,
    });
    expect(reading.kind).toBe("refused");
    if (reading.kind !== "refused") return;
    expect(reading.refusal.code).toBe("malformed-host-derived-completion");
    expect(reading.refusal.path).toBe("$.credential");
  });

  it("keeps malformed-natural-delivery for the natural-completion channel", () => {
    const reading = resolveSettlementIdentity({
      context,
      proposal: withCredential,
      state,
      hostIdentity: { kind: "absent" },
      source: "natural-completion",
      expectedAttemptId: "work#1",
      hostCompletion: execution,
    });
    expect(reading.kind).toBe("refused");
    if (reading.kind === "refused") {
      expect(reading.refusal.code).toBe("malformed-natural-delivery");
    }
  });
});

describe("P2-4 — host capability readers preserve method receivers", () => {
  const ALICE: HostInvocationIdentity = { sessionId: "session-1", agentId: "agent-1" };
  const BOB: HostInvocationIdentity = { sessionId: "session-2", agentId: "agent-2" };

  it("reads a plain-record identity capability whose state lives on a symbol", () => {
    const key = Symbol("identity");
    const holder: { current: HostInvocationIdentity | undefined } = { current: ALICE };
    const capability = {
      version: 1 as const,
      id: "host:plain-record",
      [key]: holder,
      current(): HostInvocationIdentity | undefined {
        return this[key].current;
      },
    };
    const read = readHostIdentityCapability(capability);
    expect(read).toBeDefined();
    expect(read?.current()).toEqual(ALICE);
    expect(readCurrentHostIdentity(capability)).toEqual({
      kind: "identified",
      identity: ALICE,
    });

    // The wrapper does not freeze/copy the state: updates on the host's record
    // remain visible.
    holder.current = BOB;
    expect(read?.current()).toEqual(BOB);
    expect(readCurrentHostIdentity(capability)).toEqual({
      kind: "identified",
      identity: BOB,
    });
  });

  it("reads a plain-record worker capability with receiver-bound methods", () => {
    const WORK_ATTEMPT: HostWorkerAttemptRef = {
      graphId: "graph-1",
      nodeId: "work",
      attemptId: "work#1",
    };
    const binding: HostWorkerBinding = {
      ...WORK_ATTEMPT,
      executionId: "exec-1",
      workerSessionId: "child-session:work#1",
    };
    const key = Symbol("worker-state");
    const capability = {
      version: 1 as const,
      id: "host:plain-worker",
      [key]: {
        current: ALICE,
        session: "child-session:work#1",
        binding,
      },
      current(): HostInvocationIdentity | undefined {
        return this[key].current;
      },
      currentSession(): string | undefined {
        return this[key].session;
      },
      bindingFor(_attempt: HostWorkerAttemptRef): HostWorkerBinding | undefined {
        return this[key].binding;
      },
    };
    expect(readCurrentWorkerSession(capability)).toEqual({
      kind: "identified",
      sessionId: "child-session:work#1",
    });
    const reading = readHostWorkerBindingFor(capability, WORK_ATTEMPT);
    expect(reading.kind).toBe("binding");
    if (reading.kind === "binding") {
      expect(reading.binding).toEqual(binding);
    }
  });

  it("reads a plain-record credential store whose state lives on a symbol", () => {
    const key = Symbol("entries");
    const entries = new Map<string, string>();
    const store = {
      [key]: entries,
      remember(identity: { attemptId: string }, credential: string): undefined {
        this[key].set(identity.attemptId, credential);
        return undefined;
      },
      resolve(identity: { attemptId: string }): string | undefined {
        return this[key].get(identity.attemptId);
      },
    };
    const adapter: unknown = {
      version: 3,
      id: "host:plain-store",
      credentialStoreRoot: "/host/root",
      guarantees: { digestOnlyPersistedState: true, perAttemptDelivery: true },
      durableCredentialStore: "none",
      store,
    };
    const read = readCredentialIsolationAdapter(adapter);
    expect(read?.version).toBe(3);
    if (read?.version !== 3) return;
    const identity = { graphId: "graph-1", nodeId: "work", attemptId: "work#1" };
    expect(read.store.remember(identity, "credential:plain")).toBeUndefined();
    expect(entries.get("work#1")).toBe("credential:plain");
    expect(read.store.resolve(identity)).toBe("credential:plain");
    expect(Object.isFrozen(read.store)).toBe(true);

    // The runtime's own resolution path re-reads the adapter; the resulting
    // store must keep the same receiver semantics.
    const reRead = readCredentialIsolationStore(read);
    expect(reRead).toBeDefined();
    if (reRead === undefined) return;
    const second = { graphId: "graph-1", nodeId: "work", attemptId: "work#2" };
    reRead.remember(second, "credential:second");
    expect(reRead.resolve(second)).toBe("credential:second");
  });
});

describe("P3-15 — untrusted readers are total and read fields once", () => {
  it("contains a throwing payload getter as a malformed dispatch effect", () => {
    const payload = {
      get graphId(): string {
        throw new Error("hostile getter");
      },
    };
    const reading = readDispatchRequest(payload, {
      graphId: plan.graphId,
      planRevision: plan.planRevision,
    });
    expect(reading.kind).toBe("malformed");
    if (reading.kind === "malformed") {
      expect(reading.message).toContain("could not be read");
    }
  });

  it("reports a host-completion field failure from the cached value without re-reading it", () => {
    let reads = 0;
    const value: Record<string, unknown> = {
      attemptId: "work#1",
      executionId: "exec-1",
    };
    Object.defineProperty(value, "nodeId", {
      enumerable: true,
      get() {
        reads += 1;
        if (reads === 1) return 42;
        throw new Error("second read");
      },
    });
    const reading = readHostCompletionFact(value);
    expect(reads).toBe(1);
    expect(reading.kind).toBe("malformed");
    if (reading.kind !== "malformed") return;
    expect(reading.issues.map((issue) => issue.path)).toContain("$.nodeId");
  });
});
