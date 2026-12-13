import { afterEach, describe, it, expect } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { ArtifactStore } from "../../src/function/artifact-store.ts";
import { evaluateCondition, KNOWN_CONDITIONS, registerCondition } from "../../src/function/conditions.ts";
import type { CondEnv } from "../../src/function/conditions.ts";
import type { FnState } from "../../src/function/runtime-state.ts";
import { sessionSignalLedger } from "../../src/signal/session-signal-ledger.ts";

const tempDirs: string[] = [];
function makeTempDir(prefix = "cond-test-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function mockEnv(overrides: Partial<CondEnv> = {}): CondEnv {
  const workspaceDir = makeTempDir();
  const base: CondEnv = {
    sessionID: "test-session",
    fnName: "test-fn",
    state: {
      phase: "active",
      activatedAtTurn: 0,
      currentTurn: 0,
      evidenceObserved: {},
      toolsObserved: [],
      continuationCount: 0,
      cooldownUntilTurn: 0,
      gateSatisfied: false,
      kv: {},
      schemaVersion: 1,
    } satisfies FnState,
    artifacts: new ArtifactStore(workspaceDir),
    requiredEvidence: [],
    userMessagedThisTurn: false,
    workspaceDir,
  };
  return { ...base, ...overrides };
}

describe("evaluateCondition", () => {
  it("user_approval → false when userMessagedThisTurn=false", () => {
    const env = mockEnv({ userMessagedThisTurn: false });
    expect(evaluateCondition("user_approval", env)).toBe(false);
  });

  it("user_approval → true when userMessagedThisTurn=true", () => {
    const env = mockEnv({ userMessagedThisTurn: true });
    expect(evaluateCondition("user_approval", env)).toBe(true);
  });

  it("artifact_exists(plan) → false when no artifact", () => {
    const dir = mkdtempSync(join(tmpdir(), "cond-test-"));
    try {
      const store = new ArtifactStore(dir);
      const env = mockEnv({ artifacts: store });
      expect(evaluateCondition("artifact_exists(plan)", env)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("artifact_exists(plan) → true after store.write", () => {
    const dir = mkdtempSync(join(tmpdir(), "cond-test-"));
    try {
      const store = new ArtifactStore(dir);
      store.write("test-session", "plan", "content");
      const env = mockEnv({ artifacts: store });
      expect(evaluateCondition("artifact_exists(plan)", env)).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("plan_todos_complete → false when kv.__todos has unchecked boxes", () => {
    const env = mockEnv({
      state: {
        ...mockEnv().state,
        kv: { __todos: "- [ ] todo 1\n- [x] todo 2\n- [ ] todo 3" },
      },
    });
    expect(evaluateCondition("plan_todos_complete", env)).toBe(false);
  });

  it("plan_todos_complete → true when kv.__todos has no unchecked boxes", () => {
    const env = mockEnv({
      state: {
        ...mockEnv().state,
        kv: { __todos: "- [x] all done" },
      },
    });
    expect(evaluateCondition("plan_todos_complete", env)).toBe(true);
  });

  it("plan_todos_complete → true when kv.__todos is empty string", () => {
    const env = mockEnv({
      state: {
        ...mockEnv().state,
        kv: { __todos: "" },
      },
    });
    expect(evaluateCondition("plan_todos_complete", env)).toBe(true);
  });

  it("plan_todos_complete falls back to the plan artifact when kv.__todos is absent", () => {
    const env = mockEnv();
    env.artifacts.write(env.sessionID, "plan", "- [ ] pending");
    expect(evaluateCondition("plan_todos_complete", env)).toBe(false);
    env.artifacts.write(env.sessionID, "plan", "- [x] done");
    expect(evaluateCondition("plan_todos_complete", env)).toBe(true);
  });

  it("turn_count(3) → true when currentTurn-activatedAtTurn >= 3", () => {
    const env = mockEnv({
      state: {
        ...mockEnv().state,
        activatedAtTurn: 0,
        currentTurn: 3,
      },
    });
    expect(evaluateCondition("turn_count(3)", env)).toBe(true);
  });

  it("turn_count(3) → false when currentTurn-activatedAtTurn < 3", () => {
    const env = mockEnv({
      state: {
        ...mockEnv().state,
        activatedAtTurn: 0,
        currentTurn: 2,
      },
    });
    expect(evaluateCondition("turn_count(3)", env)).toBe(false);
  });

  it("state_eq(x=1) → true when kv.x === \"1\"", () => {
    const env = mockEnv({
      state: {
        ...mockEnv().state,
        kv: { x: 1 },
      },
    });
    expect(evaluateCondition("state_eq(x=1)", env)).toBe(true);
  });

  it("state_eq(x=1) → false when kv.x is different", () => {
    const env = mockEnv({
      state: {
        ...mockEnv().state,
        kv: { x: 2 },
      },
    });
    expect(evaluateCondition("state_eq(x=1)", env)).toBe(false);
  });

  it("{ all: [user_approval, artifact_exists(plan)] } → true when both true", () => {
    const dir = mkdtempSync(join(tmpdir(), "cond-test-"));
    try {
      const store = new ArtifactStore(dir);
      store.write("test-session", "plan", "content");
      const env = mockEnv({ artifacts: store, userMessagedThisTurn: true });
      expect(evaluateCondition({ all: ["user_approval", "artifact_exists(plan)"] }, env)).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("{ all: [user_approval, artifact_exists(plan)] } → false when one is false", () => {
    const dir = mkdtempSync(join(tmpdir(), "cond-test-"));
    try {
      const store = new ArtifactStore(dir);
      const env = mockEnv({ artifacts: store, userMessagedThisTurn: true });
      expect(evaluateCondition({ all: ["user_approval", "artifact_exists(plan)"] }, env)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("{ any: [user_approval, artifact_exists(plan)] } → true when at least one is true", () => {
    const dir = mkdtempSync(join(tmpdir(), "cond-test-"));
    try {
      const store = new ArtifactStore(dir);
      const env = mockEnv({ artifacts: store, userMessagedThisTurn: true });
      expect(evaluateCondition({ any: ["user_approval", "artifact_exists(plan)"] }, env)).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("{ any: [user_approval, artifact_exists(plan)] } → false when both false", () => {
    const dir = mkdtempSync(join(tmpdir(), "cond-test-"));
    try {
      const store = new ArtifactStore(dir);
      const env = mockEnv({ artifacts: store, userMessagedThisTurn: false });
      expect(evaluateCondition({ any: ["user_approval", "artifact_exists(plan)"] }, env)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("{ not: user_approval } → inverts", () => {
    const env = mockEnv({ userMessagedThisTurn: false });
    expect(evaluateCondition({ not: "user_approval" }, env)).toBe(true);

    const env2 = mockEnv({ userMessagedThisTurn: true });
    expect(evaluateCondition({ not: "user_approval" }, env2)).toBe(false);
  });

  it("unknown condition \"frobnicate\" → false", () => {
    const env = mockEnv();
    expect(evaluateCondition("frobnicate", env)).toBe(false);
  });

  it("undefined condition → false", () => {
    const env = mockEnv();
    expect(evaluateCondition(undefined, env)).toBe(false);
  });

  it("evidence_met → false when requiredEvidence not in evidenceObserved", () => {
    const env = mockEnv({
      requiredEvidence: ["e1", "e2"],
      state: {
        ...mockEnv().state,
        evidenceObserved: { e1: true },
      },
    });
    expect(evaluateCondition("evidence_met", env)).toBe(false);
  });

  it("evidence_met → true when all requiredEvidence observed", () => {
    const env = mockEnv({
      requiredEvidence: ["e1", "e2"],
      state: {
        ...mockEnv().state,
        evidenceObserved: { e1: true, e2: true },
      },
    });
    expect(evaluateCondition("evidence_met", env)).toBe(true);
  });

  it("evidence_met → true when requiredEvidence is empty", () => {
    const env = mockEnv({ requiredEvidence: [] });
    expect(evaluateCondition("evidence_met", env)).toBe(true);
  });

  it("tool_observed → false when tool not observed", () => {
    const env = mockEnv({
      state: {
        ...mockEnv().state,
        toolsObserved: [],
      },
    });
    expect(evaluateCondition("tool_observed(Bash)", env)).toBe(false);
  });

  it("tool_observed → true when tool was observed", () => {
    const env = mockEnv({
      state: {
        ...mockEnv().state,
        toolsObserved: ["Read", "Bash", "Write"],
      },
    });
    expect(evaluateCondition("tool_observed(Bash)", env)).toBe(true);
  });

  it("signal_observed(answer) → false when kv.__signals_observed is undefined", () => {
    const env = mockEnv({
      state: {
        ...mockEnv().state,
        kv: {},
      },
    });
    expect(evaluateCondition("signal_observed(answer)", env)).toBe(false);
  });

  it("signal_observed(answer) → false when no matching signal type (record format)", () => {
    const env = mockEnv({
      state: {
        ...mockEnv().state,
        kv: { __signals_observed: { progress: null } },
      },
    });
    expect(evaluateCondition("signal_observed(answer)", env)).toBe(false);
  });

  it("signal_observed(answer) → true when matching signal type observed (record format)", () => {
    const env = mockEnv({
      state: {
        ...mockEnv().state,
        kv: { __signals_observed: { answer: null } },
      },
    });
    expect(evaluateCondition("signal_observed(answer)", env)).toBe(true);
  });

  it("signal_observed(answer) → true among multiple observed signals (record format)", () => {
    const env = mockEnv({
      state: {
        ...mockEnv().state,
        kv: { __signals_observed: { progress: null, answer: { data: 42 }, need_approval: null } },
      },
    });
    expect(evaluateCondition("signal_observed(answer)", env)).toBe(true);
  });

  it("signal_observed(need_approval) → false when only answer was observed (record format)", () => {
    const env = mockEnv({
      state: {
        ...mockEnv().state,
        kv: { __signals_observed: { answer: null } },
      },
    });
    expect(evaluateCondition("signal_observed(need_approval)", env)).toBe(false);
  });

  it("signal_observed(answer) → true with legacy string array format (backward compat)", () => {
    const env = mockEnv({
      state: {
        ...mockEnv().state,
        kv: { __signals_observed: ["answer"] },
      },
    });
    expect(evaluateCondition("signal_observed(answer)", env)).toBe(true);
  });
});

describe("signal_observed session-ledger fallback (no active functions)", () => {
  const SID = "ledger-fallback-session";

  it("→ true when the session ledger recorded the signal type", () => {
    sessionSignalLedger.record(SID, "answer", { data: 42 });
    try {
      const env = mockEnv({ sessionID: SID });
      expect(evaluateCondition("signal_observed(answer)", env)).toBe(true);
    } finally {
      sessionSignalLedger.clearSession(SID);
    }
  });

  it("→ false for a type not recorded in the session ledger", () => {
    sessionSignalLedger.record(SID, "answer", { data: 42 });
    try {
      const env = mockEnv({ sessionID: SID });
      expect(evaluateCondition("signal_observed(blocked)", env)).toBe(false);
    } finally {
      sessionSignalLedger.clearSession(SID);
    }
  });

  it("→ false when neither the FnState nor the session ledger recorded the signal", () => {
    const env = mockEnv({ sessionID: "no-signal-session" });
    expect(evaluateCondition("signal_observed(answer)", env)).toBe(false);
  });

  it("→ true via session ledger when the FnState ledger lacks the type", () => {
    sessionSignalLedger.record(SID, "answer", { data: 42 });
    try {
      const env = mockEnv({
        sessionID: SID,
        state: {
          ...mockEnv().state,
          kv: { __signals_observed: { progress: null } },
        },
      });
      expect(evaluateCondition("signal_observed(answer)", env)).toBe(true);
      expect(evaluateCondition("signal_observed(progress)", env)).toBe(true);
    } finally {
      sessionSignalLedger.clearSession(SID);
    }
  });

  it("consults both the FnState and session ledgers when both have entries", () => {
    sessionSignalLedger.record(SID, "blocked", { reason: "waiting" });
    try {
      const env = mockEnv({
        sessionID: SID,
        state: {
          ...mockEnv().state,
          kv: { __signals_observed: { answer: { data: 1 } } },
        },
      });
      expect(evaluateCondition("signal_observed(answer)", env)).toBe(true);
      expect(evaluateCondition("signal_observed(blocked)", env)).toBe(true);
    } finally {
      sessionSignalLedger.clearSession(SID);
    }
  });
});

describe("KNOWN_CONDITIONS", () => {
  it("contains exactly the 9 closed vocabulary entries", () => {
    expect(KNOWN_CONDITIONS.size).toBe(9);
    expect(KNOWN_CONDITIONS.has("user_approval")).toBe(true);
    expect(KNOWN_CONDITIONS.has("artifact_exists")).toBe(true);
    expect(KNOWN_CONDITIONS.has("plan_todos_complete")).toBe(true);
    expect(KNOWN_CONDITIONS.has("evidence_met")).toBe(true);
    expect(KNOWN_CONDITIONS.has("tool_observed")).toBe(true);
    expect(KNOWN_CONDITIONS.has("signal_observed")).toBe(true);
    expect(KNOWN_CONDITIONS.has("turn_count")).toBe(true);
    expect(KNOWN_CONDITIONS.has("state_eq")).toBe(true);
    expect(KNOWN_CONDITIONS.has("plan_incomplete")).toBe(true);
  });
});


describe("prototype-safe condition evaluation", () => {
  it.each(["__proto__", "constructor", "toString", "hasOwnProperty", "__proto__()", "constructor()", "toString(x)"])(
    "special key %s is unknown and returns false without throwing",
    (name) => {
      const env = mockEnv({ userMessagedThisTurn: true });
      let result: unknown;
      expect(() => {
        result = evaluateCondition(name, env);
      }).not.toThrow();
      expect(result).toBe(false);
    },
  );

  it("signal_observed only matches own keys of the observation record", () => {
    const env = mockEnv({
      sessionID: "proto-signal-session",
      state: {
        ...mockEnv().state,
        kv: { __signals_observed: { answer: null } },
      },
    });
    expect(evaluateCondition("signal_observed(__proto__)", env)).toBe(false);
    expect(evaluateCondition("signal_observed(constructor)", env)).toBe(false);
    expect(evaluateCondition("signal_observed(toString)", env)).toBe(false);
    expect(evaluateCondition("signal_observed(hasOwnProperty)", env)).toBe(false);
    expect(evaluateCondition("signal_observed(answer)", env)).toBe(true);
  });

  it("signal_observed matches an explicitly recorded own key even when it is a prototype name", () => {
    const env = mockEnv({
      sessionID: "proto-signal-own-session",
      state: {
        ...mockEnv().state,
        kv: { __signals_observed: { constructor: null } },
      },
    });
    expect(evaluateCondition("signal_observed(constructor)", env)).toBe(true);
  });

  it("coerces custom condition handler results to boolean", () => {
    const env = mockEnv();
    const dispose = registerCondition("truthy_custom", () => 1 as unknown as boolean);
    try {
      expect(evaluateCondition("truthy_custom", env)).toBe(true);
      expect(typeof evaluateCondition("truthy_custom", env)).toBe("boolean");
    } finally {
      dispose();
    }
    expect(evaluateCondition("truthy_custom", env)).toBe(false);
  });

  it("supports registering and disposing a prototype-named condition safely", () => {
    const env = mockEnv();
    const dispose = registerCondition("__proto__", () => true);
    try {
      expect(evaluateCondition("__proto__", env)).toBe(true);
    } finally {
      dispose();
    }
    expect(evaluateCondition("__proto__", env)).toBe(false);
    expect(KNOWN_CONDITIONS.has("__proto__")).toBe(false);
  });
});

describe("plan_incomplete path containment", () => {
  it("ignores traversal arguments and symlinked plans outside the workspace", () => {
    const workspace = mkdtempSync(join(tmpdir(), "cond-plan-ws-"));
    const outside = mkdtempSync(join(tmpdir(), "cond-plan-out-"));
    try {
      const plans = join(workspace, ".rolebox", "plans");
      mkdirSync(plans, { recursive: true });
      writeFileSync(join(outside, "secret.md"), "- [ ] hidden", "utf-8");
      writeFileSync(join(plans, "real.md"), "- [x] done", "utf-8");
      if (process.platform !== "win32") {
        symlinkSync(join(outside, "secret.md"), join(plans, "linked.md"));
      }
      const env = mockEnv({ workspaceDir: workspace });
      expect(evaluateCondition("plan_incomplete(real)", env)).toBe(false);
      expect(evaluateCondition("plan_incomplete(../secret)", env)).toBe(false);
      if (process.platform !== "win32") {
        expect(evaluateCondition("plan_incomplete(linked)", env)).toBe(false);
      }
    } finally {
      rmSync(workspace, { recursive: true, force: true });
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it("does not treat a missing state key as equal to undefined", () => {
    const env = mockEnv({ state: { ...mockEnv().state, kv: {} } });
    expect(evaluateCondition("state_eq(missing=undefined)", env)).toBe(false);
  });
});
