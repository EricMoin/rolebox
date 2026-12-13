/**
 * Phase 3C — host boundary, cleanup, logging and privacy behavior fixes.
 *
 * Each case exercises one fixed observable behavior from the host P3 list:
 * lifecycle classification of a half-initialized child, logged/silent failure
 * classification, durable-binding lookup failure vs absence, injective cache
 * keys, total control continuation and privacy-safe dispatch error summaries.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { classifyChildGraphLifecycle } from "../../../src/graph/host/attempt-lifecycle.ts";
import { recordedNodeOf, HostExecutionReader } from "../../../src/graph/host/outcome-host-reader.ts";
import { unconfirmedExecutionsOf } from "../../../src/graph/host/outcome-host-recovery.ts";
import { HostDispatchCompletionBridge } from "../../../src/graph/host/completion-bridge.ts";
import { HostCredentialVault } from "../../../src/graph/host/credential-vault.ts";
import { HostOutcomeDispatch } from "../../../src/graph/host/dispatch-host.ts";
import {
  attemptCacheKeyOf,
  executionCacheKeyOf,
  type HostExecutionIndex,
} from "../../../src/graph/host/execution-index.ts";
import { HostInvocationOrigins } from "../../../src/graph/host/invocation-origins.ts";
import { OutcomeHost } from "../../../src/graph/host/outcome-host.ts";
import { dispatchEffectKeyOf } from "../../../src/graph/outcome/dispatch-effects.ts";
import { createValidatorRegistry } from "../../../src/graph/outcome/validators.ts";
import { graphStoreFilePath } from "../../../src/graph/store/schema.ts";
import { configureLogging } from "../../../src/log/index.ts";
import { createMemorySink, type MemorySink } from "../../../src/log/sinks/memory.ts";
import type { AcceptanceLedgerTx } from "../../../src/graph/ledger/types.ts";
import type { PendingEffectRecord } from "../../../src/graph/ledger/types.ts";
import { beginLogTest, endLogTest } from "../../helpers/log.ts";

const roots: string[] = [];
let logState: { env: Record<string, string | undefined>; dir: string };
let memory: MemorySink;

beforeEach(() => {
  logState = beginLogTest();
  memory = createMemorySink({ capacity: 128 });
  configureLogging({ sinks: [memory], level: "debug" });
});

afterEach(() => {
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  endLogTest(logState);
});

function tempRoot(prefix: string): string {
  const root = mkdtempSync(join(tmpdir(), prefix));
  roots.push(root);
  return root;
}

// ── Child-graph lifecycle classification ────────────────────────────────────

describe("classifyChildGraphLifecycle — half-initialized rows", () => {
  function ledgerOf(input: {
    run?: unknown;
    control?: unknown;
    state?: unknown;
  }): AcceptanceLedgerTx {
    return {
      runs: {
        readRun: () => input.run,
        readRunControl: () => input.control,
      },
      readGraphState: () => input.state,
    } as unknown as AcceptanceLedgerTx;
  }

  it("calls a run without its state row unreadable rather than unstarted", () => {
    const ledger = ledgerOf({ run: { runId: "run-1" }, state: undefined });
    expect(classifyChildGraphLifecycle(ledger, "g")).toBe("unreadable");
  });

  it("keeps genuinely absent rows unstarted and classifies real states", () => {
    expect(classifyChildGraphLifecycle(ledgerOf({}), "g")).toBe("unstarted");
    const run = { runId: "run-1" };
    const state = (body: unknown) => ({ body });
    expect(classifyChildGraphLifecycle(
      ledgerOf({ run, state: state({ phase: "executing", nodes: [] }) }),
      "g",
    )).toBe("executing");
    expect(classifyChildGraphLifecycle(
      ledgerOf({ run, state: state({ phase: "complete", nodes: [] }) }),
      "g",
    )).toBe("complete");
    expect(classifyChildGraphLifecycle(
      ledgerOf({ run, state: state({ phase: "stopped", nodes: [] }) }),
      "g",
    )).toBe("stopped");
    expect(classifyChildGraphLifecycle(
      ledgerOf({
        run,
        control: { command: "cancel" },
        state: state({ phase: "executing", nodes: [] }),
      }),
      "g",
    )).toBe("stopped");
  });
});

// ── Recovery logging ────────────────────────────────────────────────────────

describe("recovery failure reporting", () => {
  it("logs a throwing execution-row read for an unconfirmed effect instead of dropping it silently", () => {
    const effect = {
      graphId: "g",
      effectId: "dispatch:work#1",
      attemptId: "work#1",
      kind: "dispatch",
      payload: {},
      createdAt: 1,
      status: "pending",
    } as unknown as PendingEffectRecord;
    const result = unconfirmedExecutionsOf({
      graphId: "g",
      planRevision: "rev-1",
      unsettledEffects: [effect],
      readExecution: () => {
        throw new Error("row read exploded");
      },
    });
    expect(result).toEqual([]);
    const record = memory
      .records()
      .find((entry) =>
        entry.message.includes("reading an execution row for an unconfirmed effect failed"),
      );
    expect(record).toBeDefined();
    expect(record?.scope).toEqual({});
    expect(record?.fields).toMatchObject({
      graphId: "g",
      effectId: "dispatch:work#1",
      attemptId: "work#1",
    });
    expect(String(record?.fields.failure)).toContain("row read exploded");
  });

  it("logs a structured warning when two nodes claim one recorded attempt", () => {
    const declared = { graphId: "g" } as never;
    const ambiguous = {
      kind: "recorded",
      updatedAt: 1,
      state: {
        nodes: [
          { nodeId: "alpha", attemptId: "work#1", status: "settled" },
          { nodeId: "beta", attemptId: "work#1", status: "settled" },
        ],
      },
    } as never;
    expect(recordedNodeOf({} as never, declared, "work#1", ambiguous)).toBeUndefined();
    const record = memory
      .records()
      .find((entry) => entry.message.includes("attributes one attempt to more than one node"));
    expect(record).toBeDefined();
    expect(record?.scope).toEqual({ graphId: "g", attemptId: "work#1" });
    expect(record?.fields).toEqual({ nodes: ["alpha", "beta"] });

    const unambiguous = {
      kind: "recorded",
      updatedAt: 1,
      state: { nodes: [{ nodeId: "alpha", attemptId: "work#1", status: "settled" }] },
    } as never;
    expect(recordedNodeOf({} as never, declared, "work#1", unambiguous)).toBe("alpha");
  });
});

// ── Durable binding lookup failure vs absence ───────────────────────────────

describe("durable completion binding lookups", () => {
  it("reports a throwing durable source as a lookup failure distinct from absent", async () => {
    const root = tempRoot("p3c-binding-failed-");
    const vault = HostCredentialVault.open({ root, durability: "memory" });
    try {
      const runtimeProvider = vi.fn(() => {
        throw new Error("runtime must not be requested for an unresolved binding");
      });
      const failed = new HostDispatchCompletionBridge({
        runtime: runtimeProvider,
        credentials: vault,
        bindings: {
          resolve: () => {
            throw new Error("store exploded with host-private text");
          },
        },
      });
      expect(failed.bindingFor({ graphId: "g", attemptId: "work#1" })).toBeUndefined();
      const failedReport = await failed.complete({ graphId: "g", attemptId: "work#1" });
      expect(runtimeProvider).not.toHaveBeenCalled();
      expect(failedReport.kind).toBe("unbound");
      if (failedReport.kind !== "unbound") return;
      expect(failedReport.reason).toContain("could not be read");
      expect(failedReport.reason).toContain("UNKNOWN rather than absent");
      expect(failedReport.reason).not.toContain("store exploded");
      const logRecord = memory
        .records()
        .find((entry) => entry.message.includes("reading the durable delivery binding failed"));
      expect(logRecord?.fields).toEqual({
        graphId: "g",
        attemptId: "work#1",
        failure: "Error",
      });

      const absent = new HostDispatchCompletionBridge({
        runtime: runtimeProvider,
        credentials: vault,
        bindings: { resolve: () => undefined },
      });
      const absentReport = await absent.complete({ graphId: "g", attemptId: "work#1" });
      expect(absentReport.kind).toBe("unbound");
      if (absentReport.kind !== "unbound") return;
      expect(absentReport.reason).toContain("neither this process nor the host's durable record");
      expect(absentReport.reason).not.toContain("could not be read");
    } finally {
      vault.close();
    }
  });

  it("distinguishes an unreadable durable store from an absent one in HostExecutionReader", () => {
    const readerFor = (storeRoot: string) =>
      new HostExecutionReader({
        storeRoot,
        sharedStore: undefined,
        durability: "file",
        executions: {} as HostExecutionIndex,
        platformNamedExecution: () => undefined,
        observeExecution: undefined,
        clock: () => 0,
      });
    const absentRoot = tempRoot("p3c-reader-absent-");
    expect(
      readerFor(absentRoot).durableBindingOf({ graphId: "g", attemptId: "work#1" }),
    ).toBeUndefined();
    const corruptRoot = tempRoot("p3c-reader-corrupt-");
    writeFileSync(graphStoreFilePath(corruptRoot), "not a sqlite store");
    expect(() =>
      readerFor(corruptRoot).durableBindingOf({ graphId: "g", attemptId: "work#1" }),
    ).toThrow(/unreadable|could not be read/);
  });
});

// ── Cache-key injectivity ───────────────────────────────────────────────────

describe("in-memory host cache keys", () => {
  it("encodes effect and attempt keys injectively when ids contain NUL", () => {
    const effectA = { graphId: "a", effectId: "\u0000b", attemptId: "x" };
    const effectB = { graphId: "a\u0000", effectId: "b", attemptId: "x" };
    expect(executionCacheKeyOf(effectA)).not.toBe(executionCacheKeyOf(effectB));
    expect(attemptCacheKeyOf({ graphId: "a", attemptId: "\u0000b" })).not.toBe(
      attemptCacheKeyOf({ graphId: "a\u0000", attemptId: "b" }),
    );

    const root = tempRoot("p3c-cache-keys-");
    const vault = HostCredentialVault.open({ root, durability: "memory" });
    try {
      const bridge = new HostDispatchCompletionBridge({
        runtime: () => {
          throw new Error("not settled in this case");
        },
        credentials: vault,
      });
      bridge.bind({ graphId: "a", nodeId: "first", attemptId: "\u0000b" });
      bridge.bind({ graphId: "a\u0000", nodeId: "second", attemptId: "b" });
      expect(bridge.bound).toBe(2);
      expect(bridge.cachedBindingFor({ graphId: "a", attemptId: "\u0000b" })?.nodeId).toBe(
        "first",
      );
      expect(bridge.cachedBindingFor({ graphId: "a\u0000", attemptId: "b" })?.nodeId).toBe(
        "second",
      );
    } finally {
      vault.close();
    }
  });
});

// ── Total control continuation ──────────────────────────────────────────────

describe("continueAfterControl totality", () => {
  it("logs a throwing origin read instead of rejecting the continuation", async () => {
    const root = tempRoot("p3c-continue-");
    const host = OutcomeHost.open({
      workspaceDir: root,
      storeRoot: join(root, "store"),
      durability: "memory",
      validators: createValidatorRegistry([]),
      deliver: () => {},
    });
    const originGet = vi
      .spyOn(HostInvocationOrigins.prototype, "get")
      .mockImplementation(() => {
        throw new Error("origin read exploded");
      });
    try {
      await expect(host.continueAfterControl("graph-x")).resolves.toBeUndefined();
    } finally {
      originGet.mockRestore();
      host.close();
    }
    const record = memory.records().find((entry) => entry.code === "host.control-continuation.failed");
    expect(record).toBeDefined();
    expect(record?.scope).toEqual({ graphId: "graph-x" });
    expect(record?.fields).toEqual({ failure: "Error" });
  });
});

// ── Dispatch error-log privacy ──────────────────────────────────────────────

describe("dispatch-host error summaries", () => {
  it("logs only the error name/code and never quotes the host message", () => {
    const secret = "secret-platform-text-from-SQL";
    const executions = {
      lookup: () => ({ kind: "absent" as const }),
      read: () => undefined,
      confirmExecution: () => {
        const error = new Error(secret);
        (error as Error & { code?: string }).code = "SQLITE_BUSY";
        throw error;
      },
    } as unknown as HostExecutionIndex;
    const dispatch = new HostOutcomeDispatch({
      executions,
      deliver: () => {},
      query: {
        lookup: () => ({ kind: "created" as const, execution: { executionId: "exec-1" } }),
      },
    });
    const result = dispatch.lookup(dispatchEffectKeyOf("graph-1", "work#1"));
    expect(result).toEqual({ kind: "created", execution: { executionId: "exec-1" } });
    const record = memory.records().find((entry) => entry.code === "dispatch.binding-failed");
    expect(record).toBeDefined();
    expect(record?.fields).toEqual({
      executionId: "exec-1",
      failure: "Error (SQLITE_BUSY)",
    });
    expect(JSON.stringify(record)).not.toContain(secret);
  });
});
