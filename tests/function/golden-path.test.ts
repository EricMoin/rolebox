import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

import { ArtifactStore } from "../../src/function/artifact-store.js";
import {
  FunctionRuntimeManager,
  type FnState,
  functionRuntime as singletonRt,
} from "../../src/function/runtime-state.js";
import {
  evaluateCondition,
  type CondEnv,
} from "../../src/function/conditions.js";
import { evaluateGateAndTransitions } from "../../src/function/phase-machine.js";
import { decideContinuation } from "../../src/function/continuation.js";
import { runToolObserve } from "../../src/function/observe.js";
import { FunctionSessionState } from "../../src/function/session-state.js";
import { buildActiveArtifactBlock } from "../../src/prompt/builder.js";
import type { ResolvedFunction } from "../../src/types.js";

// ─────── ResolvedFunction definitions matching our builtins ───────

const planFn: ResolvedFunction = {
  name: "plan",
  description: "Strategic planning — investigate, then produce a verifiable plan artifact, wait for approval",
  content: "You are now in PLANNING mode. Do not make changes yet. Investigate first, then plan.",
  filePath: "/fake/plan.md",
  source: "built-in",
  phase: "plan",
  priority: 20,
  produces: "plan",
  observe: [{ on: "tool_after", capture_artifact: "plan" }],
  gate: { all: ["artifact_exists(plan)", "user_approval"] },
  transitions: [{ when: "gate", activate: ["execute"], deactivate: ["plan"] }],
};

const executeFn: ResolvedFunction = {
  name: "execute",
  description: "Execute the approved plan with per-step verification, continue until all steps done",
  content: "You are now in EXECUTION mode. You have a plan. Implement it systematically.",
  filePath: "/fake/execute.md",
  source: "built-in",
  phase: "execute",
  priority: 20,
  consumes: "plan",
  requires_evidence: ["lsp_diagnostics", "test"],
  observe: [{ on: "tool_after", tool: "todowrite", sync_todos: true }],
  continue_until: { all: ["plan_todos_complete", "evidence_met"] },
  continue_max: 5,
};

const SID = "gp-session";

const PLAN_OUTPUT = `I'll investigate and create a plan.

\`\`\`plan
Goal: Build X — a simple HTTP server.

Steps:
- [ ] 1. Create project scaffolding and install dependencies
- [ ] 2. Implement the HTTP server with error handling
- [ ] 3. Write unit tests for all endpoints
- [ ] 4. Run lsp_diagnostics and the test suite

Verification: lsp_diagnostics on all changed files, npm test passes.
\`\`\`

The plan is ready for your review.`;

const TODOS_ONE_DONE = [
  { content: "1. Create project scaffolding and install dependencies", status: "completed" },
  { content: "2. Implement the HTTP server with error handling", status: "pending" },
  { content: "3. Write unit tests for all endpoints", status: "pending" },
  { content: "4. Run lsp_diagnostics and the test suite", status: "pending" },
];

const TODOS_THREE_DONE = [
  { content: "1. Create project scaffolding and install dependencies", status: "completed" },
  { content: "2. Implement the HTTP server with error handling", status: "completed" },
  { content: "3. Write unit tests for all endpoints", status: "completed" },
  { content: "4. Run lsp_diagnostics and the test suite", status: "pending" },
];

const TODOS_ALL_DONE = [
  { content: "1. Create project scaffolding and install dependencies", status: "completed" },
  { content: "2. Implement the HTTP server with error handling", status: "completed" },
  { content: "3. Write unit tests for all endpoints", status: "completed" },
  { content: "4. Run lsp_diagnostics and the test suite", status: "completed" },
];

// ─────── Helpers ────────────────────────────────────────────────────

function makeEnv(
  sessionID: string,
  fnName: string,
  state: FnState,
  artifacts: ArtifactStore,
  workspaceDir: string,
  overrides: Partial<CondEnv> = {},
): CondEnv {
  return {
    sessionID,
    fnName,
    state,
    artifacts,
    requiredEvidence: [],
    userMessagedThisTurn: false,
    workspaceDir,
    ...overrides,
  };
}

// ─────── Test Suite ─────────────────────────────────────────────────

describe("Golden Path: plan → approve → execute → continue-until-done", () => {
  let tmpDir: string;
  let artifacts: ArtifactStore;
  let sessions: FunctionSessionState;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "rolebox-gp-"));
    artifacts = new ArtifactStore(tmpDir);
    sessions = new FunctionSessionState();

    singletonRt.setStoreDirectory(tmpDir);
    singletonRt.recover();
  });

  afterEach(() => {
    // Cancel any pending runtime debounce timer and clear every test session.
    singletonRt.resetAll();
    try { rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
  });

  function activatePlan(): FnState {
    sessions.activate(SID, ["plan"]);
    const planSt = singletonRt.init(SID, "plan", 1);
    planSt.currentTurn = 1;
    planSt.activatedAtTurn = 1;
    singletonRt.markDirty();
    return planSt;
  }

  function capturePlanArtifact(): string | null {
    runToolObserve({
      sessionID: SID,
      tool: "write",
      activeFns: [planFn],
      artifacts,
      lastAssistantText: PLAN_OUTPUT,
    });
    return artifacts.read(SID, "plan");
  }

  function approvePlanAndTransition(planSt: FnState) {
    planSt.currentTurn += 1;
    planSt.continuationCount = 0;
    const tr = evaluateGateAndTransitions(
      planFn,
      makeEnv(SID, "plan", planSt, artifacts, tmpDir, { userMessagedThisTurn: true }),
    );
    sessions.activate(SID, tr.activate);
    sessions.deactivate(SID, "plan");
    return tr;
  }

  function startExecute(): FnState {
    const execSt = singletonRt.init(SID, "execute", 1);
    execSt.currentTurn = 2;
    execSt.activatedAtTurn = 2;
    singletonRt.markDirty();
    return execSt;
  }

  function observeExecuteTool(tool: string, toolArgs?: unknown): void {
    runToolObserve({
      sessionID: SID,
      tool,
      activeFns: [executeFn],
      artifacts,
      lastAssistantText: null,
      ...(toolArgs === undefined ? {} : { toolArgs }),
    });
  }

  function makeExecEnv(execSt: FnState): CondEnv {
    return makeEnv(SID, "execute", execSt, artifacts, tmpDir, {
      requiredEvidence: executeFn.requires_evidence ?? [],
    });
  }

  /** Run the plan stage through the approved execute start, for execute-focused tests. */
  function reachExecuteStage(): { planSt: FnState; planContent: string; execSt: FnState } {
    const planSt = activatePlan();
    const planContent = capturePlanArtifact();
    if (planContent === null) throw new Error("plan artifact was not captured");
    approvePlanAndTransition(planSt);
    return { planSt, planContent, execSt: startExecute() };
  }

  it("activates plan, captures the plan artifact through production observe, and transitions on approval", () => {
    const planSt = activatePlan();
    expect(sessions.isActive(SID, "plan")).toBe(true);

    const planContent = capturePlanArtifact();
    expect(planContent).not.toBeNull();
    expect(planContent).toContain("Build X");
    expect(planContent).toContain("- [ ] 1.");

    const tr = approvePlanAndTransition(planSt);
    expect(planSt.gateSatisfied).toBe(true);
    expect(planSt.phase).toBe("active");
    expect(tr.activate).toContain("execute");
    expect(tr.deactivate).toContain("plan");
    expect(sessions.isActive(SID, "execute")).toBe(true);
    expect(sessions.isActive(SID, "plan")).toBe(false);
  });

  it("injects the consumed plan artifact into execute and observes todos and evidence", () => {
    const { planContent, execSt } = reachExecuteStage();

    const injectedArtifact = buildActiveArtifactBlock("plan", planContent);
    expect(injectedArtifact).toContain("## Active artifact: plan");
    expect(injectedArtifact).toContain("Build X");

    observeExecuteTool("todowrite", { todos: TODOS_ONE_DONE });
    expect(execSt.kv["__todos"]).toContain("[x] 1.");
    expect(execSt.kv["__todos"]).toContain("[ ] 2.");

    observeExecuteTool("lsp_diagnostics");
    expect(execSt.evidenceObserved.lsp_diagnostics).toBe(true);

    observeExecuteTool("todowrite", { todos: TODOS_THREE_DONE });
    observeExecuteTool("test");
    expect(execSt.evidenceObserved.test).toBe(true);
  });

  it("keeps continue_until unmet while todos remain and fires one bounded continuation", () => {
    const { execSt } = reachExecuteStage();
    observeExecuteTool("todowrite", { todos: TODOS_THREE_DONE });
    observeExecuteTool("lsp_diagnostics");
    observeExecuteTool("test");

    execSt.currentTurn += 1;
    const execEnv = makeExecEnv(execSt);
    expect(evaluateCondition(executeFn.continue_until!, execEnv)).toBe(false);

    const decision = decideContinuation({
      fnName: "execute",
      st: execSt,
      reason: "completion condition not yet met",
      cfg: { globalMaxTurns: 25, perFnMax: executeFn.continue_max ?? 5 },
      totalContinuationsThisBurst: 0,
    });
    expect(decision.shouldContinue).toBe(true);
    expect(decision.reminder).toContain("auto-continue");
    expect(decision.reminder).toContain("1/5");
    expect(execSt.continuationCount).toBe(1);
  });

  it("satisfies continue_until once every todo and required evidence are observed", () => {
    const { execSt } = reachExecuteStage();
    observeExecuteTool("todowrite", { todos: TODOS_ALL_DONE });
    observeExecuteTool("lsp_diagnostics");
    observeExecuteTool("test");

    execSt.currentTurn += 1;
    expect(evaluateCondition(executeFn.continue_until!, makeExecEnv(execSt))).toBe(true);
  });

  it("persists the approved plan and completed execute state across a runtime restart", () => {
    const planSt = activatePlan();
    const planContent = capturePlanArtifact();
    expect(planContent).not.toBeNull();
    const tr = approvePlanAndTransition(planSt);
    expect(tr.activate).toContain("execute");
    const execSt = startExecute();

    observeExecuteTool("todowrite", { todos: TODOS_ONE_DONE });
    observeExecuteTool("lsp_diagnostics");
    observeExecuteTool("todowrite", { todos: TODOS_THREE_DONE });
    observeExecuteTool("test");
    execSt.currentTurn += 1;

    const execEnv = makeExecEnv(execSt);
    expect(evaluateCondition(executeFn.continue_until!, execEnv)).toBe(false);
    const decision = decideContinuation({
      fnName: "execute",
      st: execSt,
      reason: "completion condition not yet met",
      cfg: { globalMaxTurns: 25, perFnMax: executeFn.continue_max ?? 5 },
      totalContinuationsThisBurst: 0,
    });
    expect(decision.shouldContinue).toBe(true);

    observeExecuteTool("todowrite", { todos: TODOS_ALL_DONE });
    observeExecuteTool("lsp_diagnostics");
    observeExecuteTool("test");
    execSt.currentTurn += 1;
    expect(evaluateCondition(executeFn.continue_until!, execEnv)).toBe(true);

    singletonRt.flushSync();
    const recoveredRt = new FunctionRuntimeManager();
    recoveredRt.setStoreDirectory(tmpDir);
    recoveredRt.recover();

    const recSt = recoveredRt.get(SID, "execute");
    expect(recSt).toBeDefined();
    expect(recSt!.evidenceObserved.lsp_diagnostics).toBe(true);
    expect(recSt!.evidenceObserved.test).toBe(true);
    expect(recSt!.continuationCount).toBe(1);
    expect(recSt!.kv["__todos"]).toContain("[x] 4.");

    const recPlanSt = recoveredRt.get(SID, "plan");
    expect(recPlanSt).toBeDefined();
    expect(recPlanSt!.gateSatisfied).toBe(true);
  });
});
