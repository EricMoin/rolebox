import { describe, it, expect, beforeEach } from "vitest";
import { registerCondition, evaluateCondition, KNOWN_CONDITIONS, type CondEnv } from "../../src/function/conditions.ts";
import { functionRuntime } from "../../src/function/runtime-state.ts";
import { ArtifactStore } from "../../src/function/artifact-store.ts";

function makeEnv(): CondEnv {
  return {
    sessionID: "test-ses",
    fnName: "test-fn",
    state: functionRuntime.init("test-ses", "test-fn", 1),
    artifacts: new ArtifactStore("/tmp"),
    requiredEvidence: [],
    userMessagedThisTurn: false,
    workspaceDir: "/tmp",
  };
}

describe("Function Conditions Registry", () => {
  it("built-in conditions exist in KNOWN_CONDITIONS", () => {
    expect(KNOWN_CONDITIONS.has("user_approval")).toBe(true);
    expect(KNOWN_CONDITIONS.has("artifact_exists")).toBe(true);
    expect(KNOWN_CONDITIONS.has("plan_todos_complete")).toBe(true);
    expect(KNOWN_CONDITIONS.has("evidence_met")).toBe(true);
    expect(KNOWN_CONDITIONS.has("tool_observed")).toBe(true);
    expect(KNOWN_CONDITIONS.has("turn_count")).toBe(true);
    expect(KNOWN_CONDITIONS.has("state_eq")).toBe(true);
  });

  it("registerCondition adds a custom condition to KNOWN_CONDITIONS", () => {
    registerCondition("my_custom_check", (_arg, _env) => true);
    expect(KNOWN_CONDITIONS.has("my_custom_check")).toBe(true);
  });

  it("registered condition is evaluable via evaluateCondition", () => {
    registerCondition("always_true", (_arg, _env) => true);
    registerCondition("always_false", (_arg, _env) => false);
    const env = makeEnv();
    expect(evaluateCondition("always_true", env)).toBe(true);
    expect(evaluateCondition("always_false", env)).toBe(false);
  });

  it("registered condition receives arg and env", () => {
    let receivedArg = "";
    let receivedSession = "";
    registerCondition("capture_args", (arg, env) => {
      receivedArg = arg;
      receivedSession = env.sessionID;
      return true;
    });
    const env = makeEnv();
    evaluateCondition("capture_args(hello)", env);
    expect(receivedArg).toBe("hello");
    expect(receivedSession).toBe("test-ses");
  });

  it("unknown condition evaluates to false", () => {
    const env = makeEnv();
    expect(evaluateCondition("nonexistent_condition", env)).toBe(false);
  });

  it("conditions compose with all/any/not", () => {
    registerCondition("yes", () => true);
    registerCondition("no", () => false);
    const env = makeEnv();
    expect(evaluateCondition({ all: ["yes", "yes"] }, env)).toBe(true);
    expect(evaluateCondition({ all: ["yes", "no"] }, env)).toBe(false);
    expect(evaluateCondition({ any: ["no", "yes"] }, env)).toBe(true);
    expect(evaluateCondition({ not: "yes" }, env)).toBe(false);
    expect(evaluateCondition({ not: "no" }, env)).toBe(true);
  });
});

describe("condition registry disposer", () => {
  it("restores the previous handler and known vocabulary", () => {
    const original = KNOWN_CONDITIONS.size;
    const disposeFirst = registerCondition("disposer_cond", () => true);
    const disposeSecond = registerCondition("disposer_cond", () => false);
    const env = makeEnv();
    expect(evaluateCondition("disposer_cond", env)).toBe(false);
    disposeSecond();
    expect(evaluateCondition("disposer_cond", env)).toBe(true);
    disposeFirst();
    expect(KNOWN_CONDITIONS.has("disposer_cond")).toBe(false);
    expect(KNOWN_CONDITIONS.size).toBe(original);
  });
});
