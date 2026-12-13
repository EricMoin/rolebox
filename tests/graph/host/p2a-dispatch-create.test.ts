/**
 * Phase 2A / HOST-P2-02 — the dispatch create seam keeps its two failure
 * channels honest: a synchronous throw before delivery releases the create
 * claim (and covers the dispatch-invocation callback), while a host callback
 * that fails AFTER the platform was handed the request never throws
 * synchronously and keeps the claim.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { HostOutcomeDispatch, type HostAttemptBinding } from "../../../src/graph/host/dispatch-host.ts";
import { HostExecutionIndex } from "../../../src/graph/host/execution-index.ts";
import {
  dispatchEffectKeyOf,
  type OutcomeDispatchRequest,
} from "../../../src/graph/outcome/dispatch-effects.ts";
import { removeTempTrees } from "../helpers/temp-dirs.ts";

const GRAPH_ID = "graph.p2a-dispatch";
const ATTEMPT_ID = "work#1";
const EFFECT = dispatchEffectKeyOf(GRAPH_ID, ATTEMPT_ID);

const REQUEST: OutcomeDispatchRequest = {
  graphId: GRAPH_ID,
  planRevision: "rev-1",
  nodeId: "work",
  attemptId: ATTEMPT_ID,
  agent: "agent.work",
  outcomes: [{ id: "done", acceptance: [] }],
  prompt: "Do the work.",
  credential: "cred-work-1",
};

const tmpDirs: string[] = [];
const opened: Array<{ close(): void }> = [];

function makeDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const handle of opened.splice(0)) {
    try {
      handle.close();
    } catch {
      // Already closed.
    }
  }
  removeTempTrees(tmpDirs);
  vi.restoreAllMocks();
});

function openIndex(root: string, ownerId: string): HostExecutionIndex {
  const index = HostExecutionIndex.open({ root, ownerId });
  opened.push(index);
  return index;
}

describe("HOST-P2-02 — dispatch create failure boundary", () => {
  it("releases the fenced create claim when the dispatch-invocation callback throws", () => {
    const dir = makeDir("p2a-dispatch-invocation-throw-");
    const deliver = vi.fn();
    const dispatch = new HostOutcomeDispatch({
      executions: openIndex(dir, "host-a"),
      deliver,
      dispatchInvocation: () => {
        throw new Error("origin lookup failed");
      },
    });

    expect(() => dispatch.create(REQUEST, EFFECT)).toThrow("origin lookup failed");
    expect(deliver).not.toHaveBeenCalled();
    expect(dispatch.lookup(EFFECT).kind).toBe("absent");

    const retryDeliver = vi.fn();
    const retry = new HostOutcomeDispatch({
      executions: openIndex(dir, "host-b"),
      deliver: retryDeliver,
    });
    expect(() => retry.create(REQUEST, EFFECT)).not.toThrow();
    expect(retryDeliver).toHaveBeenCalledTimes(1);
    expect(retry.lookup(EFFECT).kind).toBe("unknown");
    expect(retry.confirmStarted(EFFECT, { executionId: "exec-1" })).toBe(true);
    expect(retry.lookup(EFFECT).kind).toBe("created");
  });

  it("keeps the claim and does not throw when the post-delivery invocation read throws", () => {
    const dir = makeDir("p2a-dispatch-post-invocation-");
    const index = openIndex(dir, "host-a");
    const deliver = vi.fn();
    const bindings: HostAttemptBinding[] = [];
    const dispatch = new HostOutcomeDispatch({
      executions: index,
      deliver,
      invocation: () => {
        throw new Error("invocation read failed");
      },
      completions: { bind: (binding) => { bindings.push(binding); } },
    });

    expect(() => dispatch.create(REQUEST, EFFECT)).not.toThrow();
    expect(deliver).toHaveBeenCalledTimes(1);
    expect(index.read(EFFECT)?.state).toBe("creating");
    expect(bindings).toEqual([
      { graphId: GRAPH_ID, nodeId: "work", attemptId: ATTEMPT_ID },
    ]);
    // The claim is retained: another dispatch cannot create a second execution.
    const other = new HostOutcomeDispatch({
      executions: openIndex(dir, "host-b"),
      deliver: vi.fn(),
    });
    expect(() => other.create(REQUEST, EFFECT)).toThrow();
    expect(other.lookup(EFFECT).kind).toBe("unknown");
  });

  it("keeps the claim and does not throw when the post-delivery completion bind throws", () => {
    const dir = makeDir("p2a-dispatch-post-bind-");
    const index = openIndex(dir, "host-a");
    const deliver = vi.fn();
    const dispatch = new HostOutcomeDispatch({
      executions: index,
      deliver,
      completions: {
        bind: () => {
          throw new Error("binding sink failed");
        },
      },
    });

    expect(() => dispatch.create(REQUEST, EFFECT)).not.toThrow();
    expect(deliver).toHaveBeenCalledTimes(1);
    expect(index.read(EFFECT)?.state).toBe("creating");
    expect(dispatch.confirmStarted(EFFECT, { executionId: "exec-1" })).toBe(true);
    expect(index.read(EFFECT)?.state).toBe("created");
  });

  it("notifies onExecutionBound when an execution is confirmed or named", () => {
    const dir = makeDir("p2a-dispatch-bound-callback-");
    const index = openIndex(dir, "host-a");
    const onExecutionBound = vi.fn();
    const dispatch = new HostOutcomeDispatch({
      executions: index,
      deliver: vi.fn(),
      onExecutionBound,
    });
    expect(() => dispatch.create(REQUEST, EFFECT)).not.toThrow();
    expect(onExecutionBound).not.toHaveBeenCalled();
    expect(dispatch.confirmStarted(EFFECT, { executionId: "exec-1" })).toBe(true);
    expect(onExecutionBound).toHaveBeenCalledTimes(1);
    expect(onExecutionBound).toHaveBeenCalledWith(EFFECT, { executionId: "exec-1" });
  });
});
