/**
 * M-10 structural extraction guards. The oversized graph modules delegate
 * their pure helpers/types to owned modules; these checks keep a future edit
 * from quietly re-growing a second copy at the old site.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

function source(relativePath: string): string {
  return readFileSync(`src/graph/${relativePath}`, "utf8");
}

describe("graph oversized-module extraction", () => {
  it("keeps graph-store row validation in store-rows", () => {
    const store = source("store/graph-store.ts");
    const rows = source("store/store-rows.ts");
    expect(store).toContain('from "./store-rows.ts"');
    expect(store).not.toMatch(/\bfunction asStoreRow\(/);
    expect(store).not.toMatch(/\bfunction readApprovalRow\(/);
    expect(rows).toMatch(/\bexport function asStoreRow\(/);
    expect(rows).toMatch(/\bexport function readApprovalRow\(/);
  });

  it("keeps outcome-host shapes and diagnostics in their modules", () => {
    const host = source("host/outcome-host.ts");
    const types = source("host/outcome-host-types.ts");
    const diagnostics = source("host/outcome-host-diagnostics.ts");
    expect(host).toContain('from "./outcome-host-types.ts"');
    expect(host).toContain('from "./outcome-host-diagnostics.ts"');
    expect(host).not.toMatch(/\bexport interface OutcomeHostOptions \(/);
    expect(host).not.toMatch(/\bexport interface OutcomeHostOptions \{/);
    expect(types).toMatch(/\bexport interface OutcomeHostOptions \{/);
    expect(diagnostics).toMatch(/\bexport function describeCompletionMiss\(/);
  });

  it("keeps runtime-internals and compile support modules in use", () => {
    const runtime = source("outcome/runtime.ts");
    const internals = source("outcome/runtime-internals.ts");
    expect(runtime).toContain('from "./runtime-internals.ts"');
    expect(runtime).not.toContain("class DispatchBudgetExhaustedError");
    expect(internals).toContain("export class DispatchBudgetExhaustedError");
    expect(internals).toContain("export function withDeclaredNodeTools");

    const compile = source("compiler/compile.ts");
    const compileTypes = source("compiler/compile-types.ts");
    const support = source("compiler/compile-support.ts");
    expect(compile).toContain('from "./compile-types.ts"');
    expect(compile).toContain('from "./compile-support.ts"');
    expect(compile).toContain('from "./declaration-fields.ts"');
    expect(compile).not.toMatch(/\bexport interface CompileIssue \{/);
    expect(compileTypes).toMatch(/\bexport interface CompileIssue \{/);
    expect(support).toContain("export function unsatisfiableJoinsOf");
    expect(compile).toContain("export { unsatisfiableJoinsOf }");
  });

  it("keeps store phase writes and execution row decoding in their owned modules", () => {
    const store = source("store/graph-store.ts");
    const rows = source("store/store-rows.ts");
    const writes = source("store/execution-writes.ts");
    const control = source("store/control-writes.ts");
    const approval = source("store/approval-writes.ts");
    expect(store).toContain('from "./execution-writes.ts"');
    expect(store).toContain('from "./control-writes.ts"');
    expect(store).toContain('from "./approval-writes.ts"');

    for (const [module, names] of [
      [rows, ["decodeExecutionRow"]],
      [writes, [
        "assertConfirmableExecution",
        "claimExecutionInTransaction",
        "confirmExecutionInTransaction",
        "recordExecutionRefusal",
      ]],
      [control, ["writeControlDecisionInTransaction"]],
      [approval, ["decideApprovalRequestInTransaction"]],
    ] as const) {
      for (const name of names) {
        expect(module.match(new RegExp(`export (?:async )?function ${name}\\(`, "g"))).toHaveLength(1);
        expect(store).not.toMatch(new RegExp(`function ${name}\\(`));
      }
    }
    expect(store).not.toMatch(/function decodeExecutionRow\s*\(/);
    expect(store).not.toContain("INSERT OR IGNORE INTO ${GRAPH_STORE_TABLES.controlDecisions}");
    expect(store).not.toContain("SET state = 'created', execution_id = ?");
    expect(rows).not.toContain("SET state = 'created', execution_id = ?");
    expect(writes).toContain("SET state = 'created', execution_id = ?");
    expect(control).toContain("INSERT OR IGNORE INTO ${GRAPH_STORE_TABLES.controlDecisions}");
    expect(approval).toContain("SET status = status");
    expect(store).toContain("claimExecutionInTransaction(");
    expect(store).toContain("confirmExecutionInTransaction(");
    expect(store).toContain("writeControlDecisionInTransaction({");
    expect(store).toContain("decideApprovalRequestInTransaction(");
    expect(store).toContain("decodeExecutionRow(row, this.filePath)");
  });

  it("keeps the outcome-host phases in the assembly/recovery/cancel modules", () => {
    const host = source("host/outcome-host.ts");
    const assembly = source("host/outcome-host-assembly.ts");
    const recovery = source("host/outcome-host-recovery.ts");
    const cancel = source("host/outcome-host-cancel.ts");
    expect(host).toContain('from "./outcome-host-assembly.ts"');
    expect(host).toContain('from "./outcome-host-recovery.ts"');
    expect(host).toContain('from "./outcome-host-cancel.ts"');

    for (const [module, names] of [
      [assembly, [
        "createInputDeliveryLocation",
        "createReissueFence",
        "createCredentialReading",
        "createCompletionAuthority",
        "createDispatchOptions",
        "createRuntimeOptions",
      ]],
      [recovery, [
        "createRecoveryReportAccumulator",
        "reconcileRecoveredArmedAttempts",
        "unconfirmedExecutionsOf",
      ]],
      [cancel, [
        "cancelTargetDecisionsOf",
        "prepareCancelDeliveries",
        "deliverPreparedCancels",
        "blockedCancelDeliveryReport",
        "emptyCancelDeliveryReport",
        "completedCancelDeliveryReport",
      ]],
    ] as const) {
      for (const name of names) {
        expect(module.match(new RegExp(`export (?:async )?function ${name}\\(`, "g"))).toHaveLength(1);
        expect(host).not.toMatch(new RegExp(`function ${name}\\(`));
      }
    }
    for (const call of [
      "createInputDeliveryLocation(options)",
      "createDispatchOptions({",
      "createRuntimeOptions({",
      "createRecoveryReportAccumulator()",
      "reconcileRecoveredArmedAttempts(",
      "unconfirmedExecutionsOf({",
      "cancelTargetDecisionsOf(ledger, graphId)",
      "prepareCancelDeliveries({",
      "deliverPreparedCancels({",
    ]) {
      expect(host).toContain(call);
    }
    expect(host).not.toContain("const effectRefusals: OutcomeHostEffectRefusal[] = []");
    expect(host).not.toContain("const cancellations: OutcomeCancelDeliveryEntry[] = []");
    expect(host).not.toContain("const intent: OutcomeCancelIntentInput =");
    expect(host).not.toContain("const prepared: PreparedCancelDelivery[] = []");
    expect(host).not.toContain("the durable cancel intent could NOT be recorded");
  });

  it("keeps runtime submission/resume phases in the new outcome modules", () => {
    const runtime = source("outcome/runtime.ts");
    const mint = source("outcome/runtime-run-mint.ts");
    const reduce = source("outcome/runtime-reduce.ts");
    const settlement = source("outcome/runtime-settlement.ts");
    const resume = source("outcome/runtime-resume.ts");
    const reexecution = source("outcome/runtime-reexecution.ts");
    for (const [file, from] of [
      [runtime, "./runtime-run-mint.ts"],
      [runtime, "./runtime-reduce.ts"],
      [runtime, "./runtime-settlement.ts"],
      [runtime, "./runtime-resume.ts"],
      [runtime, "./runtime-reexecution.ts"],
    ] as const) {
      expect(file).toContain(`from "${from}"`);
    }

    for (const [module, names] of [
      [mint, ["initialLoopProgressOf", "mintRunInTransaction"]],
      [reduce, ["reduceInTransaction"]],
      [settlement, [
        "justAcceptedResultOf",
        "resolveSettlementPreconditions",
        "settlementFailureRefusals",
        "classifySubmissionVerdict",
        "acceptedSubmissionResult",
      ]],
      [resume, [
        "graphMismatchRefusal",
        "missingStateAfterStartRefusal",
        "startedResumeReport",
        "controlledResumeReport",
        "stoppedResumeReport",
        "reconciledResumeReport",
      ]],
      [reexecution, ["prepareReexecution", "mintSuccessorRunInTransaction"]],
    ] as const) {
      for (const name of names) {
        expect(module.match(new RegExp(`export (?:async )?function ${name}\\(`, "g"))).toHaveLength(1);
        expect(runtime).not.toMatch(new RegExp(`function ${name}\\(`));
      }
    }
    for (const call of [
      "mintRunInTransaction(this.runMintContext(), tx, at, {",
      "reduceInTransaction(this.reduceContext(), tx, {",
      "resolveSettlementPreconditions({",
      "settlementFailureRefusals(error, this.graphId)",
      "classifySubmissionVerdict({",
      "acceptedSubmissionResult({",
      "startedResumeReport({",
      "controlledResumeReport(state, control,",
      "stoppedResumeReport(state,",
      "reconciledResumeReport({",
      "prepareReexecution({",
      "mintSuccessorRunInTransaction(this.runMintContext(), tx, {",
    ]) {
      expect(runtime).toContain(call);
    }
    expect(runtime).not.toContain("const started: string[] = []");
    expect(runtime).not.toContain("const settledRunId = record.runId");
    expect(runtime).not.toContain("const preflight = runPreflight");
    expect(runtime).not.toContain("const persisted = input.committed");
  });

  it("routes both compiler and front-end through the shared field reader", () => {
    expect(source("compiler/parse-declaration-v3.ts")).toContain('from "./declaration-fields.ts"');
    expect(source("compiler/compile.ts")).toContain('from "./declaration-fields.ts"');
    const fields = source("compiler/declaration-fields.ts");
    for (const name of [
      "readV3OutcomeDataField",
      "readV3AcceptanceRequirementField",
      "readV3JoinField",
      "readV3BudgetField",
    ]) {
      expect(fields.match(new RegExp(`export (?:async )?function ${name}\\(`, "g"))).toHaveLength(1);
    }
  });
});
