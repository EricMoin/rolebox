/**
 * Phase 2A / HOST-P2-03..07 — host durability isolation, memory-mode worker
 * principal binding, and total/error-isolated observation + recovery entries.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { GraphDeclarationV3 } from "../../../src/graph/compiler/declaration-v3.ts";
import {
  OutcomeHost,
  WORKER_TOOL_FORBIDDEN_CODE,
  type HostExecutionObservation,
} from "../../../src/graph/host/outcome-host.ts";
import type { HostExecutionIdentity } from "../../../src/graph/host/index.ts";
import { dispatchEffectKeyOf } from "../../../src/graph/outcome/dispatch-effects.ts";
import type { OutcomeDispatchRequest } from "../../../src/graph/outcome/runtime.ts";
import { GraphStore } from "../../../src/graph/store/graph-store.ts";
import { GRAPH_STORE_FILE } from "../../../src/graph/store/schema.ts";
import {
  buildDeclaredOutcomeGraph,
  persistDeclaredGraph,
} from "../../../src/graph/tools/declare-graph.ts";
import type { CanonicalToolContext, CanonicalToolDef } from "../../../src/platform/types.ts";
import {
  EMPTY_VALIDATORS,
  PLAIN_GRAPH_ID,
  plainDeclaration,
} from "../helpers/host-graph-fixture.ts";
import { removeTempTrees } from "../helpers/temp-dirs.ts";

const tmpDirs: string[] = [];
const openHosts: OutcomeHost[] = [];

function makeDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

function trackHost(host: OutcomeHost): OutcomeHost {
  openHosts.push(host);
  return host;
}

afterEach(() => {
  for (const host of openHosts.splice(0)) {
    try {
      host.close();
    } catch {
      // Already closed.
    }
  }
  vi.restoreAllMocks();
  removeTempTrees(tmpDirs);
});

function toolContext(sessionID: string): CanonicalToolContext {
  return {
    sessionID,
    agent: "agent.worker",
    messageID: "m1",
    directory: "/tmp",
    worktree: "/tmp",
    abort: new AbortController().signal,
    metadata: () => {},
    ask: async () => {},
  };
}

const FAN_OUT: GraphDeclarationV3 = {
  version: 3,
  name: "graph.p2a.memory-fan-out",
  nodes: [
    { id: "alpha", agent: "agent.alpha", prompt: "Do alpha.", outcomes: [{ id: "done" }] },
    { id: "beta", agent: "agent.beta", prompt: "Do beta.", outcomes: [{ id: "done" }] },
  ],
  edges: [],
};

async function confirmedHost(
  prefix: string,
  observeExecution?: (execution: HostExecutionIdentity) => HostExecutionObservation,
): Promise<OutcomeHost> {
  const dir = makeDir(prefix);
  const storeRoot = join(dir, "host-store");
  persistDeclaredGraph(
    buildDeclaredOutcomeGraph({ declaration: plainDeclaration() }),
    storeRoot,
  );
  let host: OutcomeHost | undefined;
  host = OutcomeHost.open({
    workspaceDir: dir,
    storeRoot,
    validators: EMPTY_VALIDATORS,
    declareInvocationIdentity: false,
    ...(observeExecution === undefined ? {} : { observeExecution }),
    deliver: (request, effect) => {
      host?.confirmExecution(effect, { executionId: "exec-" + request.attemptId });
    },
  });
  trackHost(host);
  const started = await host.startDeclaredGraph(PLAIN_GRAPH_ID, {
    sessionId: "session.declarer",
    agent: "agent.orchestrator",
  });
  expect(started.kind).toBe("started");
  return host;
}

async function fanOutMemoryHost(prefix: string) {
  const dir = makeDir(prefix);
  const storeRoot = join(dir, "host-store");
  persistDeclaredGraph(
    buildDeclaredOutcomeGraph({ declaration: FAN_OUT }),
    storeRoot,
  );
  const deliveries: OutcomeDispatchRequest[] = [];
  const host = trackHost(
    OutcomeHost.open({
      workspaceDir: dir,
      storeRoot,
      durability: "memory",
      validators: EMPTY_VALIDATORS,
      declareInvocationIdentity: false,
      workerSessionOf: (execution) => execution.executionId,
      query: {
        lookup: (probe) =>
          Object.freeze({
            kind: "created" as const,
            execution: Object.freeze({
              executionId: "platform:" + probe.effect.attemptId,
            }),
          }),
        prime: async () => {},
      },
      deliver: (request) => {
        // The platform confirmation callback never reached this process.
        deliveries.push(request);
      },
    }),
  );
  const started = await host.startDeclaredGraph(FAN_OUT.name, {
    sessionId: "session.declarer",
    agent: "agent.orchestrator",
  });
  const alpha = deliveries.find((request) => request.nodeId === "alpha");
  const beta = deliveries.find((request) => request.nodeId === "beta");
  if (alpha === undefined || beta === undefined) throw new Error("fixture: missing delivery");
  return {
    host,
    started,
    deliveries,
    alpha,
    beta,
    alphaSession: "platform:" + alpha.attemptId,
    betaSession: "platform:" + beta.attemptId,
  };
}

function bindPlatformLookups(
  host: OutcomeHost,
  requests: readonly OutcomeDispatchRequest[],
): void {
  for (const request of requests) {
    host.dispatch.lookup(dispatchEffectKeyOf(FAN_OUT.name, request.attemptId));
  }
}

describe("HOST-P2-03 — memory durability does not read workspace-file bindings", () => {
  it("reports unbound instead of resolving an earlier file host's durable binding", async () => {
    const dir = makeDir("p2a-memory-durable-");
    const storeRoot = join(dir, "host-store");
    persistDeclaredGraph(
      buildDeclaredOutcomeGraph({ declaration: plainDeclaration() }),
      storeRoot,
    );

    let fileHost: OutcomeHost | undefined;
    fileHost = OutcomeHost.open({
      workspaceDir: dir,
      storeRoot,
      durability: "file",
      validators: EMPTY_VALIDATORS,
      deliver: (request, effect) => {
        fileHost?.confirmExecution(effect, { executionId: "file-exec-" + request.attemptId });
      },
    });
    trackHost(fileHost);
    const started = await fileHost.startDeclaredGraph(PLAIN_GRAPH_ID, {
      sessionId: "session.declarer",
      agent: "agent.orchestrator",
    });
    expect(started.kind).toBe("started");
    fileHost.close();

    const memoryHost = trackHost(
      OutcomeHost.open({
        workspaceDir: dir,
        storeRoot,
        durability: "memory",
        validators: EMPTY_VALIDATORS,
        deliver: () => {},
      }),
    );
    const report = await memoryHost.complete(PLAIN_GRAPH_ID, "work#1");
    expect(report.kind).toBe("unbound");
    if (report.kind === "unbound") {
      expect(report.reason).toContain("neither this process nor the host's durable record");
    }
  });
});

describe("HOST-P2-04 — memory-mode worker principal is bound from platform-query confirmations", () => {
  it("records the platform-bound principal for each dispatched worker session", async () => {
    const {
      host,
      started,
      deliveries,
      alpha,
      beta,
      alphaSession,
      betaSession,
    } = await fanOutMemoryHost("p2a-memory-principal-");
    expect(started.kind).toBe("started");
    expect(deliveries.map((request) => request.nodeId).sort()).toEqual(["alpha", "beta"]);

    expect(host.workerPrincipalOf(alphaSession)).toBeUndefined();

    // The platform's own answer binds the execution through the adapter's
    // lookup path (bindPlatformExecution), which must feed the host's index.
    for (const request of [alpha, beta]) {
      const answer = host.dispatch.lookup(dispatchEffectKeyOf(FAN_OUT.name, request.attemptId));
      expect(answer.kind).toBe("created");
    }
    expect(host.workerPrincipalOf(alphaSession)).toEqual({
      graphId: FAN_OUT.name,
      attemptId: alpha.attemptId,
      executionId: alphaSession,
      workerSessionId: alphaSession,
    });
    expect(host.workerPrincipalOf(betaSession)).toEqual({
      graphId: FAN_OUT.name,
      attemptId: beta.attemptId,
      executionId: betaSession,
      workerSessionId: betaSession,
    });
  });

  it("restricts bound worker tools to the calling attempt's credential", async () => {
    const { host, alpha, beta, alphaSession } = await fanOutMemoryHost(
      "p2a-memory-credential-",
    );
    bindPlatformLookups(host, [alpha, beta]);
    const tools: Record<string, CanonicalToolDef> = {
      graph_submit_outcome: {
        description: "credential probe",
        args: {},
        async execute() {
          return JSON.stringify({
            own: host.credentials.has({
              graphId: FAN_OUT.name,
              nodeId: "alpha",
              attemptId: alpha.attemptId,
            }),
            other: host.credentials.has({
              graphId: FAN_OUT.name,
              nodeId: "beta",
              attemptId: beta.attemptId,
            }),
          });
        },
      },
    };
    const bound = host.bindTools(tools);

    const credentialScope = JSON.parse(
      String(await bound.graph_submit_outcome.execute({}, toolContext(alphaSession))),
    ) as Record<string, unknown>;
    expect(credentialScope).toEqual({ own: true, other: false });
  });

  it("refuses a forbidden worker tool before its body runs", async () => {
    const { host, alpha, beta, alphaSession } = await fanOutMemoryHost(
      "p2a-memory-forbidden-",
    );
    bindPlatformLookups(host, [alpha, beta]);
    let declareRan = false;
    const tools: Record<string, CanonicalToolDef> = {
      graph_declare: {
        description: "declare attempt",
        args: {},
        async execute() {
          declareRan = true;
          return "declared";
        },
      },
    };
    const bound = host.bindTools(tools);

    const refusal = String(
      await bound.graph_declare.execute({}, toolContext(alphaSession)),
    );
    expect(declareRan).toBe(false);
    expect((JSON.parse(refusal) as Record<string, unknown>).code).toBe(
      WORKER_TOOL_FORBIDDEN_CODE,
    );
  });
});

describe("HOST-P2-05 — settleFinishedAttempt reports a throwing completion channel as unsettled", () => {
  it("returns an unsettled report instead of rejecting", async () => {
    const dir = makeDir("p2a-settle-total-");
    const storeRoot = join(dir, "host-store");
    persistDeclaredGraph(
      buildDeclaredOutcomeGraph({ declaration: plainDeclaration() }),
      storeRoot,
    );
    const host = trackHost(
      OutcomeHost.open({
        workspaceDir: dir,
        storeRoot,
        durability: "memory",
        validators: EMPTY_VALIDATORS,
        declareInvocationIdentity: false,
        deliver: () => {},
      }),
    );
    vi.spyOn(host, "complete").mockRejectedValue(new Error("completion channel failed"));

    const report = await host.settleFinishedAttempt(PLAIN_GRAPH_ID, "work#1");
    expect(report.kind).toBe("unsettled");
    if (report.kind === "unsettled") {
      expect(report.reason).toContain("completion channel failed");
      expect(report.refusals).toEqual([]);
    }
  });
});

describe("HOST-P2-06 — recovery sweep stays total when inventory/approval sweep fails", () => {
  it("reports a blocked store instead of throwing when the graph inventory cannot be read", async () => {
    const dir = makeDir("p2a-inventory-total-");
    const storeRoot = join(dir, "host-store");
    mkdirSync(storeRoot, { recursive: true });
    writeFileSync(join(storeRoot, GRAPH_STORE_FILE), "{ not json", "utf8");
    const host = trackHost(
      OutcomeHost.open({
        workspaceDir: dir,
        storeRoot,
        durability: "memory",
        validators: EMPTY_VALIDATORS,
        deliver: () => {},
      }),
    );

    expect(host.sweepApprovalDeadlines(1_700_000_000_000)).toEqual([]);
    const report = await host.recoverDeclaredGraphs();
    expect(report.storeBlocked).toContain("corrupt storage");
    expect(report.started).toEqual([]);
    expect(report.resumed).toEqual([]);
    expect(report.refused).toEqual([]);
  });

  it("continues the sweep when the approval deadline sweep throws", async () => {
    const dir = makeDir("p2a-sweep-total-");
    const storeRoot = join(dir, "host-store");
    const host = trackHost(
      OutcomeHost.open({
        workspaceDir: dir,
        storeRoot,
        durability: "memory",
        validators: EMPTY_VALIDATORS,
        deliver: () => {},
      }),
    );
    const sweep = vi.spyOn(host, "sweepApprovalDeadlines").mockImplementation(() => {
      throw new Error("approval sweep failed");
    });
    try {
      const report = await host.recoverDeclaredGraphs();
      expect(report.refused).toEqual([]);
      expect(report.storeBlocked).toBeUndefined();
    } finally {
      sweep.mockRestore();
    }
  });
});

describe("HOST-P2-07 — observation cache failures do not discard authoritative observations", () => {
  it("returns a completed observation even when caching it fails", async () => {
    const observe = vi.fn(() => ({ kind: "completed" as const }));
    const host = await confirmedHost("p2a-observe-cache-write-", observe);
    vi.spyOn(GraphStore.prototype, "rememberExecutionObservation").mockImplementation(() => {
      throw new Error("cache write failed");
    });

    const reading = host.recordExecutionObservation(PLAIN_GRAPH_ID, "work#1");
    expect(reading).toEqual({ kind: "completed" });
    expect(observe).toHaveBeenCalledTimes(1);
  });

  it("asks the port when the observation cache read fails", async () => {
    const observe = vi.fn(() => ({ kind: "failed" as const, reason: "worker crashed" }));
    const host = await confirmedHost("p2a-observe-cache-read-", observe);
    vi.spyOn(GraphStore.prototype, "readExecutionObservation").mockImplementation(() => {
      throw new Error("cache read failed");
    });

    const reading = host.recordExecutionObservation(PLAIN_GRAPH_ID, "work#1");
    expect(observe).toHaveBeenCalledTimes(1);
    expect(reading).toEqual({ kind: "failed", reason: "worker crashed" });
  });

  it("names a throwing observation port distinctly from a cache failure", async () => {
    const host = await confirmedHost("p2a-observe-port-throw-", () => {
      throw new Error("platform observation failed");
    });
    const reading = host.recordExecutionObservation(PLAIN_GRAPH_ID, "work#1");
    expect(reading.kind).toBe("unknown");
    if (reading.kind === "unknown") {
      expect(reading.reason).toContain("observation port failed");
    }
  });

  it("names a cache read failure when no observation port is installed", async () => {
    const host = await confirmedHost("p2a-observe-cache-noport-");
    vi.spyOn(GraphStore.prototype, "readExecutionObservation").mockImplementation(() => {
      throw new Error("cache read failed");
    });
    const reading = host.recordExecutionObservation(PLAIN_GRAPH_ID, "work#1");
    expect(reading.kind).toBe("unknown");
    if (reading.kind === "unknown") {
      expect(reading.reason).toContain("observation cache read failed");
    }
  });
});
