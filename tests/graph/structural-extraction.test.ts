/**
 * M-10 structural extraction guards. The oversized graph modules delegate
 * their pure helpers/types to owned modules; these checks keep a future edit
 * from quietly re-growing a second copy at the old site.
 *
 * All checks inspect the TypeScript AST through `tests/helpers/ast-inspect.ts`,
 * so comments and strings cannot satisfy or fail a structural guard.
 */
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  callsMatching,
  classDeclarations,
  functionDeclarationCount,
  functionDeclarations,
  hasCall,
  hasExport,
  hasIdentifier,
  hasImport,
  hasNewExpression,
  identifiers,
  importedBindings,
  importsResolvingTo,
  interfaceDeclarations,
  literalOccurrences,
  methodDeclarations,
  newExpressions,
  propertyAccesses,
  propertyDeclarations,
  readSource,
  stringLiterals,
  stringLiteralsContaining,
  variableDeclarations,
  type CallLikeQuery,
  type ParsedSource,
} from "../helpers/ast-inspect.ts";

const sourceCache = new Map<string, ParsedSource>();

function source(relativePath: string): ParsedSource {
  const file = resolve("src/graph", relativePath);
  const cached = sourceCache.get(file);
  if (cached !== undefined) return cached;
  const parsed = readSource(file);
  sourceCache.set(file, parsed);
  return parsed;
}

function definedFunctionNames(parsed: ParsedSource, names: readonly string[]): string[] {
  const wanted = new Set(names);
  return functionDeclarations(parsed)
    .map(info => info.name)
    .filter((name): name is string => name !== undefined && wanted.has(name));
}

function exportedFunctionCounts(parsed: ParsedSource): Map<string, number> {
  const counts = new Map<string, number>();
  for (const info of functionDeclarations(parsed, { exported: true })) {
    if (info.name === undefined) continue;
    counts.set(info.name, (counts.get(info.name) ?? 0) + 1);
  }
  return counts;
}

function expectCall(parsed: ParsedSource, query: CallLikeQuery): void {
  expect(hasCall(parsed, query), JSON.stringify(query)).toBe(true);
}

function isWordChar(char: string): boolean {
  return (char >= "a" && char <= "z") ||
    (char >= "A" && char <= "Z") ||
    (char >= "0" && char <= "9") ||
    char === "_";
}

function containsWord(text: string, word: string): boolean {
  let from = 0;
  for (;;) {
    const index = text.indexOf(word, from);
    if (index < 0) return false;
    const before = index === 0 ? "" : text[index - 1]!;
    const after = text[index + word.length] ?? "";
    if (!isWordChar(before) && !isWordChar(after)) return true;
    from = index + 1;
  }
}

function malformedRowConstructions(parsed: ParsedSource) {
  return newExpressions(parsed, {
    callee: "GraphStoreFormatError",
    args: [{ kind: "string", value: "malformed-row" }],
  });
}

describe("graph oversized-module extraction", () => {
  it("keeps row and envelope reading on the shared reader architecture", () => {
    const store = source("store/graph-store.ts");
    const readers = source("store/row-readers.ts");
    const rows = source("store/store-rows.ts");
    const ledger = source("store/ledger-tables.ts");
    const budget = source("store/budget-tables.ts");
    expect(hasImport(store, "./store-rows.ts")).toBe(true);
    expect(definedFunctionNames(store, ["asRow", "asStoreRow"])).toEqual([]);
    expect(definedFunctionNames(store, ["readApprovalRow"])).toEqual([]);
    for (const name of [
      "asRow",
      "asStoreRow",
      "readStoreText",
      "readStoreClosedText",
      "isClosedRecord",
      "malformedRow",
      "unreadableRow",
    ]) {
      expect(functionDeclarationCount(readers, name, { exported: true }), name).toBeGreaterThan(0);
    }
    expect(hasImport(rows, "./row-readers.ts")).toBe(true);
    expect(definedFunctionNames(rows, [
      "asRow",
      "asStoreRow",
      "readText",
      "readStoreText",
      "readEpoch",
      "readStoreEpoch",
      "readStoreInteger",
      "readStoreJson",
      "readOptionalStoreText",
      "readOptionalStoreEpoch",
      "readStoreClosedText",
      "requireStoreIdentifier",
      "requireStoreEpoch",
    ])).toEqual([]);
    expect(malformedRowConstructions(rows)).toEqual([]);
    expect(functionDeclarationCount(rows, "readApprovalRow", { exported: true })).toBeGreaterThan(0);
    expect(functionDeclarationCount(rows, "decodeExecutionRow", { exported: true })).toBeGreaterThan(0);
    expect(hasImport(ledger, "./row-readers.ts")).toBe(true);
    expect(definedFunctionNames(ledger, ["readEpoch", "readJsonBody", "requireEpoch"])).toEqual([]);
    expect(hasImport(budget, "./row-readers.ts")).toBe(true);
    expect(definedFunctionNames(budget, ["readCount", "readAmount", "readOptionalAmount"])).toEqual([]);
  });

  it("keeps outcome-host shapes and diagnostics in their modules", () => {
    const host = source("host/outcome-host.ts");
    const types = source("host/outcome-host-types.ts");
    const diagnostics = source("host/outcome-host-diagnostics.ts");
    expect(hasImport(host, "./outcome-host-types.ts")).toBe(true);
    expect(hasImport(host, "./outcome-host-diagnostics.ts")).toBe(true);
    expect(interfaceDeclarations(host, { name: "OutcomeHostOptions", exported: true })).toEqual([]);
    expect(interfaceDeclarations(types, { name: "OutcomeHostOptions", exported: true }).length)
      .toBeGreaterThan(0);
    expect(functionDeclarationCount(diagnostics, "describeCompletionMiss", { exported: true }))
      .toBeGreaterThan(0);
  });

  it("keeps runtime-internals and compile support modules in use", () => {
    const runtime = source("outcome/runtime.ts");
    const coordination = source("outcome/runtime-coordination.ts");
    const startup = source("outcome/runtime-startup.ts");
    const internals = source("outcome/runtime-internals.ts");
    expect(hasImport(runtime, "./runtime-internals.ts")).toBe(true);
    expect(classDeclarations(runtime, { name: "DispatchBudgetExhaustedError" })).toEqual([]);
    expect(hasImport(coordination, "./runtime-internals.ts")).toBe(true);
    expect(importedBindings(coordination).some(binding =>
      binding.specifier === "./runtime-internals.ts" && binding.importedName === "withDeclaredNodeTools"
    )).toBe(true);
    expect(hasCall(coordination, "withDeclaredNodeTools")).toBe(true);
    expect(hasImport(startup, "./runtime-internals.ts")).toBe(true);
    expect(hasIdentifier(startup, "DispatchBudgetExhaustedError")).toBe(true);
    expect(classDeclarations(internals, { name: "DispatchBudgetExhaustedError", exported: true }).length)
      .toBeGreaterThan(0);
    expect(functionDeclarationCount(internals, "withDeclaredNodeTools", { exported: true }))
      .toBeGreaterThan(0);

    const compile = source("compiler/compile.ts");
    const compileNode = source("compiler/compile-node.ts");
    const compileTypes = source("compiler/compile-types.ts");
    const support = source("compiler/compile-support.ts");
    expect(hasImport(compile, "./compile-types.ts")).toBe(true);
    expect(hasImport(compile, "./compile-support.ts")).toBe(true);
    expect(hasImport(compileNode, "./declaration-fields.ts")).toBe(true);
    expect(interfaceDeclarations(compile, { name: "CompileIssue", exported: true })).toEqual([]);
    expect(interfaceDeclarations(compileTypes, { name: "CompileIssue", exported: true }).length)
      .toBeGreaterThan(0);
    expect(functionDeclarationCount(support, "unsatisfiableJoinsOf", { exported: true }))
      .toBeGreaterThan(0);
    expect(hasExport(compile, "unsatisfiableJoinsOf", { kind: "named" })).toBe(true);
  });

  it("keeps store phase writes and execution row decoding in their owned modules", () => {
    const facade = source("store/graph-store.ts");
    const composition = source("store/graph-store-class.ts");
    const rows = source("store/store-rows.ts");
    const writes = source("store/execution-writes.ts");
    const control = source("store/control-writes.ts");
    const approval = source("store/approval-writes.ts");
    const executions = source("store/store-execution-bindings.ts");
    const runs = source("store/store-runs.ts");
    const approvals = source("store/store-approvals.ts");
    expect(hasImport(executions, "./execution-writes.ts")).toBe(true);
    expect(hasImport(runs, "./control-writes.ts")).toBe(true);
    expect(hasImport(approvals, "./approval-writes.ts")).toBe(true);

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
        expect(functionDeclarationCount(module, name, { exported: true }), name).toBe(1);
        for (const surface of [facade, composition]) {
          expect(functionDeclarations(surface, { name }), name).toEqual([]);
        }
      }
    }
    for (const surface of [facade, composition]) {
      for (const callee of [
        "claimExecutionInTransaction",
        "confirmExecutionInTransaction",
        "writeControlDecisionInTransaction",
        "decideApprovalRequestInTransaction",
        "decodeExecutionRow",
      ]) {
        expect(callsMatching(surface, { callee }), `${surface.fileName}: ${callee}`).toEqual([]);
      }
      expect(literalOccurrences(surface, "INSERT OR IGNORE INTO ${GRAPH_STORE_TABLES.controlDecisions}"))
        .toBe(0);
      expect(literalOccurrences(surface, "SET state = 'created', execution_id = ?")).toBe(0);
    }
    expect(literalOccurrences(rows, "SET state = 'created', execution_id = ?")).toBe(0);
    expect(literalOccurrences(writes, "SET state = 'created', execution_id = ?")).toBeGreaterThan(0);
    expect(literalOccurrences(control, "INSERT OR IGNORE INTO ${GRAPH_STORE_TABLES.controlDecisions}"))
      .toBeGreaterThan(0);
    expect(literalOccurrences(approval, "SET status = status")).toBeGreaterThan(0);
    expect(hasCall(executions, "claimExecutionInTransaction")).toBe(true);
    expect(hasCall(executions, "confirmExecutionInTransaction")).toBe(true);
    expect(hasCall(executions, {
      callee: "decodeExecutionRow",
      args: ["row", "this.filePath"],
      argCount: 2,
    })).toBe(true);
    expect(hasCall(runs, {
      callee: "writeControlDecisionInTransaction",
      args: [{ kind: "object" }],
    })).toBe(true);
    expect(hasCall(approvals, { callee: "decideApprovalRequestInTransaction" })).toBe(true);
  });

  it("keeps the graph store split into focused modules behind a thin re-export facade", () => {
    const facade = source("store/graph-store.ts");
    const composition = source("store/graph-store-class.ts");
    const views = source("store/store-views.ts");
    expect(hasImport(facade, "./graph-store-class.ts")).toBe(true);
    expect(hasExport(facade, "GraphStore", { kind: "named" })).toBe(true);
    expect(classDeclarations(facade, { name: "GraphStore" })).toEqual([]);
    expect(propertyAccesses(facade, { name: "db", expressionText: "this" })).toEqual([]);
    expect(identifiers(facade, "GRAPH_STORE_TABLES")).toEqual([]);
    for (const module of [
      "store-types.ts",
      "store-connection.ts",
      "store-transactions.ts",
      "store-low-level.ts",
      "store-ledger-surface.ts",
      "store-definitions.ts",
      "store-execution-bindings.ts",
      "store-host-records.ts",
      "store-runs.ts",
      "store-approvals.ts",
      "store-views.ts",
    ]) {
      expect(hasImport(composition, `./${module}`), module).toBe(true);
      expect(importsResolvingTo(source(`store/${module}`), [
        resolve("src/graph/store/graph-store.ts"),
        resolve("src/graph/store/graph-store-class.ts"),
      ]), module).toEqual([]);
    }
    for (const callee of ["this.db.query", "this.db.run"]) {
      expect(callsMatching(composition, { callee })).toEqual([]);
      expect(callsMatching(views, { callee })).toEqual([]);
    }
    expect(stringLiteralsContaining(composition, "CREATE TEMP TABLE")).toEqual([]);
    expectCall(composition, { callee: "createRunsView", args: ["this"], argCount: 1 });
    expectCall(composition, { callee: "createApprovalsView", args: ["this"], argCount: 1 });
    expectCall(composition, { callee: "createBudgetView", args: ["this.budgetTables"], argCount: 1 });
    expectCall(composition, { callee: "createTransactionView", args: ["this"] });
    const sqlKeywords = ["SELECT", "INSERT", "UPDATE", "DELETE"];
    expect(
      stringLiterals(views)
        .filter(literal => sqlKeywords.some(keyword => containsWord(literal.text, keyword)))
        .map(literal => literal.text),
    ).toEqual([]);
  });

  it("keeps the outcome-host phases in the assembly/recovery/cancel modules", () => {
    const host = source("host/outcome-host.ts");
    const assembly = source("host/outcome-host-assembly.ts");
    const recovery = source("host/outcome-host-recovery.ts");
    const cancel = source("host/outcome-host-cancel.ts");
    const coordinator = source("host/outcome-host-cancel-coordinator.ts");
    expect(hasImport(host, "./outcome-host-assembly.ts")).toBe(true);
    expect(hasImport(host, "./outcome-host-recovery.ts")).toBe(true);
    expect(hasImport(host, "./outcome-host-cancel-coordinator.ts")).toBe(true);
    expect(hasImport(coordinator, "./outcome-host-cancel.ts")).toBe(true);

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
        "sweepApprovalDeadlinesOf",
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
        expect(functionDeclarationCount(module, name, { exported: true }), name).toBe(1);
        expect(functionDeclarations(host, { name }), name).toEqual([]);
      }
    }
    expectCall(host, { callee: "createInputDeliveryLocation", args: ["options"], argCount: 1 });
    expectCall(host, { callee: "createDispatchOptions", args: [{ kind: "object" }] });
    expectCall(host, { callee: "createRuntimeOptions", args: [{ kind: "object" }] });
    expectCall(host, { callee: "createRecoveryReportAccumulator", argCount: 0 });
    expectCall(host, { callee: "reconcileRecoveredArmedAttempts" });
    expectCall(host, { callee: "unconfirmedExecutionsOf", args: [{ kind: "object" }] });
    for (const call of [
      { callee: "cancelTargetDecisionsOf", args: ["ledger", "graphId"], argCount: 2 },
      { callee: "prepareCancelDeliveries", args: [{ kind: "object" }] },
      { callee: "deliverPreparedCancels", args: [{ kind: "object" }] },
    ] as const) {
      expectCall(coordinator, call);
      expect(callsMatching(host, call)).toEqual([]);
    }
    const movedDeclarations = variableDeclarations(host).filter(variable =>
      (variable.name === "effectRefusals" &&
        variable.typeText === "OutcomeHostEffectRefusal[]" &&
        variable.initializerText === "[]") ||
      (variable.name === "cancellations" &&
        variable.typeText === "OutcomeCancelDeliveryEntry[]" &&
        variable.initializerText === "[]") ||
      (variable.name === "intent" && variable.typeText === "OutcomeCancelIntentInput") ||
      (variable.name === "prepared" &&
        variable.typeText === "PreparedCancelDelivery[]" &&
        variable.initializerText === "[]")
    );
    expect(movedDeclarations).toEqual([]);
    expect(stringLiteralsContaining(host, "the durable cancel intent could NOT be recorded")).toEqual([]);
  });

  it("keeps outcome-host collaborators in their own modules", () => {
    const host = source("host/outcome-host.ts");
    const reader = source("host/outcome-host-reader.ts");
    const worker = source("host/outcome-host-worker.ts");
    const coordinator = source("host/outcome-host-cancel-coordinator.ts");
    const settlement = source("host/outcome-host-settlement.ts");
    expect(hasImport(host, "./outcome-host-reader.ts")).toBe(true);
    expect(hasImport(host, "./outcome-host-worker.ts")).toBe(true);
    expect(hasImport(host, "./outcome-host-cancel-coordinator.ts")).toBe(true);
    expect(hasImport(host, "./outcome-host-settlement.ts")).toBe(true);
    for (const name of ["HostExecutionReader", "HostWorkerAccess", "HostCancelCoordinator"]) {
      expect(hasNewExpression(host, { callee: name, args: [{ kind: "object" }] }), name).toBe(true);
    }
    expect(hasCall(host, "settleFinishedAttemptThroughChannels")).toBe(true);
    expect(classDeclarations(reader, { name: "HostExecutionReader", exported: true }).length)
      .toBeGreaterThan(0);
    expect(functionDeclarationCount(reader, "declaredGraphInventoryOf", { exported: true }))
      .toBeGreaterThan(0);
    expect(classDeclarations(worker, { name: "HostWorkerAccess", exported: true }).length)
      .toBeGreaterThan(0);
    expect(classDeclarations(coordinator, { name: "HostCancelCoordinator", exported: true }).length)
      .toBeGreaterThan(0);
    const settlementFunctions = functionDeclarations(settlement, {
      name: "settleFinishedAttemptThroughChannels",
      exported: true,
    });
    expect(settlementFunctions.length).toBeGreaterThan(0);
    expect(settlementFunctions.every(info => info.async)).toBe(true);
    for (const name of ["HostExecutionReader", "HostWorkerAccess", "HostCancelCoordinator"]) {
      expect(classDeclarations(host, { name }), name).toEqual([]);
    }
    expect(functionDeclarations(host, { name: "settleFinishedAttemptThroughChannels" })).toEqual([]);
    expect(hasCall(host, {
      callee: "this.reads.observeExecutionOf",
      args: ["execution"],
      argCount: 1,
      returned: true,
    })).toBe(true);
    expect(propertyDeclarations(host, { name: "workerReadSnapshot" })).toEqual([]);
    expect(methodDeclarations(reader, { name: "observeExecutionOf" }).some(method =>
      method.parameters.length === 1 &&
      method.parameters[0]?.name === "execution" &&
      method.parameters[0]?.typeText === "HostExecutionIdentity"
    )).toBe(true);
  });

  it("keeps runtime submission/resume phases in the new outcome modules", () => {
    const runtime = source("outcome/runtime.ts");
    const coordination = source("outcome/runtime-coordination.ts");
    const startup = source("outcome/runtime-startup.ts");
    const submission = source("outcome/runtime-submission-channel.ts");
    const completion = source("outcome/runtime-completion-channels.ts");
    const resumeFlow = source("outcome/runtime-resume-flow.ts");
    const mint = source("outcome/runtime-run-mint.ts");
    const reduce = source("outcome/runtime-reduce.ts");
    const settlement = source("outcome/runtime-settlement.ts");
    const resume = source("outcome/runtime-resume.ts");
    const reexecution = source("outcome/runtime-reexecution.ts");
    for (const [parsed, importedFrom] of [
      [runtime, "./runtime-coordination.ts"],
      [runtime, "./runtime-startup.ts"],
      [runtime, "./runtime-resume-flow.ts"],
      [runtime, "./runtime-submission-channel.ts"],
      [runtime, "./runtime-completion-channels.ts"],
      [coordination, "./runtime-recovery.ts"],
      [startup, "./runtime-run-mint.ts"],
      [startup, "./runtime-reexecution.ts"],
      [submission, "./runtime-reduce.ts"],
      [submission, "./runtime-settlement.ts"],
      [resumeFlow, "./runtime-resume.ts"],
      [completion, "./runtime-submission-channel.ts"],
    ] as const) {
      expect(hasImport(parsed, importedFrom), importedFrom).toBe(true);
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
      const counts = exportedFunctionCounts(module);
      for (const name of names) {
        expect(counts.get(name) ?? 0, name).toBe(1);
        expect(functionDeclarations(runtime, { name }), name).toEqual([]);
      }
    }
    for (const [module, calls] of [
      [startup, [
        { callee: "mintRunInTransaction", args: [
          "coordination.runMintContext()",
          "tx",
          "at",
          { kind: "object" },
        ] },
        { callee: "prepareReexecution", args: [{ kind: "object" }] },
        { callee: "mintSuccessorRunInTransaction", args: [
          "coordination.runMintContext()",
          "tx",
          { kind: "object" },
        ] },
      ]],
      [submission, [
        { callee: "reduceInTransaction", args: [
          "coordination.reduceContext()",
          "tx",
          { kind: "object" },
        ] },
        { callee: "resolveSettlementPreconditions", args: [{ kind: "object" }] },
        { callee: "settlementFailureRefusals", args: ["error", "coordination.graphId"], argCount: 2 },
        { callee: "classifySubmissionVerdict", args: [{ kind: "object" }] },
        { callee: "acceptedSubmissionResult", args: [{ kind: "object" }] },
      ]],
      [resumeFlow, [
        { callee: "startedResumeReport", args: [{ kind: "object" }] },
        { callee: "controlledResumeReport", args: [{ kind: "object" }] },
        { callee: "stoppedResumeReport", args: [{ kind: "object" }] },
        { callee: "reconciledResumeReport", args: [{ kind: "object" }] },
      ]],
    ] as const) {
      for (const call of calls) expectCall(module, call);
    }
    for (const parsed of [runtime, coordination, startup, submission, completion, resumeFlow]) {
      const movedLocals = variableDeclarations(parsed).filter(variable =>
        (variable.name === "started" &&
          variable.typeText === "string[]" &&
          variable.initializerText === "[]") ||
        (variable.name === "settledRunId" &&
          variable.typeText === undefined &&
          variable.initializerText === "record.runId") ||
        (variable.name === "preflight" &&
          variable.typeText === undefined &&
          variable.initializerText === "runPreflight") ||
        (variable.name === "persisted" &&
          variable.typeText === undefined &&
          variable.initializerText === "input.committed")
      );
      expect(movedLocals, parsed.fileName).toEqual([]);
    }
    expect(callsMatching(runtime, { callee: "resolveSettlementPreconditions" })).toEqual([]);
    expect(callsMatching(runtime, { callee: "reduceInTransaction" })).toEqual([]);
    expect(callsMatching(runtime, { callee: "mintRunInTransaction" })).toEqual([]);
    expect(classDeclarations(runtime, { name: "OutcomeCompletionChannels" })).toEqual([]);
  });

  it("keeps the four closed-envelope readers on one shared envelope helper", () => {
    const helper = source("outcome/closed-envelope.ts");
    expect(functionDeclarationCount(helper, "readClosedEnvelope", { exported: true })).toBe(1);
    for (const module of [
      "outcome/proposal.ts",
      "outcome/natural-completion.ts",
      "outcome/host-derived.ts",
      "outcome/runtime-readings.ts",
    ]) {
      expect(hasImport(source(module), "./closed-envelope.ts"), module).toBe(true);
    }
  });

  it("keeps graph notification derivation, envelope decoding and rendering behind the facade", () => {
    const facade = source("application/graph-notifications.ts");
    const notices = source("application/graph-run-notices.ts");
    const envelope = source("application/graph-notification-envelope.ts");
    const render = source("application/graph-notification-render.ts");
    const types = source("application/graph-notification-types.ts");
    const delivery = source("application/graph-notification-delivery.ts");
    expect(hasImport(facade, "./graph-run-notices.ts")).toBe(true);
    expect(hasImport(facade, "./graph-notification-render.ts")).toBe(true);
    expect(hasImport(facade, "./graph-notification-delivery.ts")).toBe(true);
    expect(hasImport(facade, "./graph-notification-types.ts")).toBe(true);
    for (const name of ["GraphNotifications", "graphRunNotices", "graphNotificationText"]) {
      expect(hasExport(facade, name, { kind: "named" }), name).toBe(true);
    }
    expect(classDeclarations(delivery, { name: "GraphNotifications", exported: true }).length)
      .toBeGreaterThan(0);
    expect(hasImport(delivery, "./graph-notification-envelope.ts")).toBe(true);
    expect(functionDeclarationCount(notices, "graphRunNotices", { exported: true })).toBeGreaterThan(0);
    expect(functionDeclarationCount(envelope, "readDelivery", { exported: true })).toBeGreaterThan(0);
    expect(functionDeclarationCount(render, "graphNotificationText", { exported: true }))
      .toBeGreaterThan(0);
    expect(interfaceDeclarations(types, { name: "GraphNotification", exported: true }).length)
      .toBeGreaterThan(0);
    expect(functionDeclarations(facade, { name: "graphRunNotices" })).toEqual([]);
    expect(classDeclarations(facade, { name: "GraphNotifications" })).toEqual([]);
    expect(functionDeclarations(facade, { name: "readDelivery" })).toEqual([]);
    expect(functionDeclarations(facade, { name: "graphNotificationText" })).toEqual([]);
  });

  it("routes both compiler and front-end through the shared field reader", () => {
    expect(hasImport(source("compiler/parse-declaration-v3.ts"), "./declaration-fields.ts")).toBe(true);
    expect(hasImport(source("compiler/compile-node.ts"), "./declaration-fields.ts")).toBe(true);
    expect(hasImport(source("compiler/compile-acceptance.ts"), "./declaration-fields.ts")).toBe(true);
    const fields = source("compiler/declaration-fields.ts");
    const counts = exportedFunctionCounts(fields);
    for (const name of [
      "readV3OutcomeDataField",
      "readV3AcceptanceRequirementField",
      "readV3JoinField",
      "readV3BudgetField",
    ]) {
      expect(counts.get(name) ?? 0, name).toBe(1);
    }
  });
});
