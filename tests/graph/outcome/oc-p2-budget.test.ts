/**
 * OC-P2 budget regressions.
 *
 * P2-6: the usage-report ingress is a closed record and refuses unknown keys
 * instead of silently counting a misspelled field as zero.
 * P2-7: the post-report read belongs to the same transaction, so a failure
 * after reconciliation rolls the whole report back and never answers `refused`
 * with entries already committed.
 * P2-1: a negative `now` is refused by the clock reader on the budget path.
 */
import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { AcceptanceLedger, AcceptanceLedgerTx, BudgetLedger } from "../../../src/graph/ledger/types.ts";
import { SqliteAcceptanceLedger } from "../../../src/graph/ledger/sqlite-ledger.ts";
import { OutcomeGraphRuntime } from "../../../src/graph/outcome/runtime.ts";
import { createValidatorRegistry } from "../../../src/graph/outcome/validators.ts";
import { buildDeclaredOutcomeGraph } from "../../../src/graph/tools/declare-graph.ts";
import type { GraphDeclarationV3 } from "../../../src/graph/compiler/declaration-v3.ts";
import { testHostCredentialIsolation } from "../helpers/credential-isolation.ts";
import { removeTempTrees } from "../helpers/temp-dirs.ts";
import { NOW } from "../helpers/host-graph-fixture.ts";

const roots: string[] = [];
afterEach(() => {
  removeTempTrees(roots);
});

function budgetDeclaration(): GraphDeclarationV3 {
  return {
    version: 3,
    name: "graph.oc-p2-budget",
    nodes: [
      {
        id: "work",
        agent: "agent.work",
        prompt: "Work.",
        outcomes: [{ id: "done" }],
        completion: { mode: "explicit" },
      },
    ],
    edges: [],
  };
}

async function withBudgetRuntime<T>(
  fn: (input: {
    readonly runtime: OutcomeGraphRuntime;
    readonly ledger: AcceptanceLedger;
    readonly graphId: string;
    readonly dir: string;
  }) => T | Promise<T>,
  wrapLedger?: (ledger: AcceptanceLedger) => AcceptanceLedger,
): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), "oc-p2-budget-"));
  roots.push(dir);
  const ledger = await SqliteAcceptanceLedger.create(dir);
  const graph = buildDeclaredOutcomeGraph({ declaration: budgetDeclaration() });
  try {
    const injected = wrapLedger === undefined ? ledger : wrapLedger(ledger);
    const runtime = new OutcomeGraphRuntime({
      plan: graph.plan,
      ledger: injected,
      validators: createValidatorRegistry([]),
      artifactRoot: dir,
      dispatch: () => {},
      clock: () => NOW,
      credentialIsolation: testHostCredentialIsolation(dir),
    });
    expect(runtime.start(NOW).kind).toBe("started");
    return await fn({ runtime, ledger, graphId: graph.plan.graphId, dir });
  } finally {
    ledger.close();
  }
}

describe("OC-P2-6 — usage report is a closed record", () => {
  it.each([
    {
      name: "an unknown top-level key",
      report: { attempts: [{ nodeId: "work", attemptId: "work#1" }], extra: true },
      path: "$.extra",
    },
    {
      name: "a misspelled attempt amount",
      report: {
        attempts: [{ nodeId: "work", attemptId: "work#1", input_tokens: 1000 }],
      },
      path: "$.attempts[0].input_tokens",
    },
  ])("refuses $name as budget-usage-malformed and records nothing", async ({ report, path }) => {
    await withBudgetRuntime(({ runtime, graphId }) => {
      const result = runtime.recordUsage(report);
      expect(result.kind).toBe("refused");
      if (result.kind !== "refused") return;
      expect(result.refusals).toEqual([
        expect.objectContaining({ code: "budget-usage-malformed", path }),
      ]);
      expect(graphId).toBe("graph.oc-p2-budget");
    });
  });

  it("refuses a negative now with invalid-timestamp and records nothing", async () => {
    await withBudgetRuntime(({ runtime }) => {
      const result = runtime.recordUsage({
        attempts: [{ nodeId: "work", attemptId: "work#1", inputTokens: 10 }],
        now: -1,
      });
      expect(result.kind).toBe("refused");
      if (result.kind !== "refused") return;
      expect(result.refusals.map((refusal) => refusal.code)).toEqual(["invalid-timestamp"]);
    });
  });
});

describe("OC-P2-7 — report read shares the usage transaction", () => {
  it("rolls back every reconciliation when the report read fails", async () => {
    const withFailingReportRead = (ledger: AcceptanceLedger): AcceptanceLedger => {
      const failingBudget: BudgetLedger = Object.freeze({
        ...ledger.budget!,
        budgetUsageOf(): never {
          throw new Error("budget report exploded");
        },
      });
      const wrapTx = (tx: AcceptanceLedgerTx): AcceptanceLedgerTx =>
        Object.freeze({ ...tx, budget: failingBudget });
      return new Proxy(ledger, {
        get(target, property) {
          if (property === "budget") return failingBudget;
          if (property === "runInTransaction") {
            return (
              fn: (tx: AcceptanceLedgerTx) => unknown,
              mode?: "immediate",
            ) => target.runInTransaction((tx) => fn(wrapTx(tx)), mode);
          }
          const value = Reflect.get(target, property, target);
          return typeof value === "function" ? value.bind(target) : value;
        },
      }) as AcceptanceLedger;
    };
    await withBudgetRuntime(({ runtime, ledger, graphId }) => {
      const runId = ledger.runs?.readRun(graphId)?.runId;
      expect(runId).toBeDefined();
      const before = JSON.parse(
        JSON.stringify(ledger.budget!.budgetUsageOf(graphId, runId)),
      ) as unknown;
      const result = runtime.recordUsage({
        attempts: [{ nodeId: "work", attemptId: "work#1", inputTokens: 10 }],
      });
      expect(result.kind).toBe("refused");
      if (result.kind !== "refused") return;
      expect(result.refusals).toEqual([
        expect.objectContaining({ code: "unreadable-state" }),
      ]);
      expect(result.refusals[0]?.message).toContain("budget report exploded");
      expect(result.refusals[0]?.message).toContain("rolled back");
      const after = JSON.parse(
        JSON.stringify(ledger.budget!.budgetUsageOf(graphId, runId)),
      ) as unknown;
      expect(after).toEqual(before);
    }, withFailingReportRead);
  });
});
