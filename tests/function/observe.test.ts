import { afterEach, describe, it, expect } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  registerObserveHandler,
  runActivateObserve,
  runCustomObserve,
  runTextCapture,
  runToolObserve,
} from "../../src/function/observe.js";
import { functionRuntime } from "../../src/function/runtime-state.js";
import { ArtifactStore } from "../../src/function/artifact-store.js";
import type { ResolvedFunction } from "../../src/types.js";
import { beginLogTest, endLogTest } from "../helpers/log.ts";
import { configureLogging } from "../../src/log/index.ts";
import { createMemorySink } from "../../src/log/sinks/memory.ts";

const tempDirs: string[] = [];
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}
afterEach(() => {
  functionRuntime.resetAll();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeFn(overrides: Partial<ResolvedFunction> = {}): ResolvedFunction {
  return {
    name: "plan",
    description: "",
    content: "",
    filePath: "",
    source: "built-in",
    ...overrides,
  };
}

describe("runToolObserve", () => {
  it("marks evidence when observe matches tool", () => {
    const fn = makeFn({
      observe: [{ on: "tool_after", tool: "test", set_evidence: "test" }],
    });
    functionRuntime.init("sid-1", "plan", 1);

    runToolObserve({
      sessionID: "sid-1",
      tool: "test",
      activeFns: [fn],
      artifacts: new ArtifactStore(makeTempDir("obs-")),
      lastAssistantText: null,
    });

    const st = functionRuntime.get("sid-1", "plan");
    expect(st).toBeDefined();
    expect(st!.evidenceObserved.test).toBe(true);
    expect(st!.toolsObserved).toContain("test");
  });

  it("captures fenced artifact from lastAssistantText", () => {
    const dir = makeTempDir("obs-");
    const fn = makeFn({
      observe: [{ on: "tool_after", capture_artifact: "plan" }],
    });
    functionRuntime.init("sid-2", "plan", 1);

    runToolObserve({
      sessionID: "sid-2",
      tool: "bash",
      activeFns: [fn],
      artifacts: new ArtifactStore(dir),
      lastAssistantText: "Here is the plan:\n```plan\nline1\nline2\n```\ndone",
    });

    const store = new ArtifactStore(dir);
    const artifact = store.read("sid-2", "plan");
    expect(artifact).toBe("line1\nline2");

    rmSync(dir, { recursive: true, force: true });
  });

  it("syncs todos into kv.__todos on todowrite from toolArgs", () => {
    const fn = makeFn({
      observe: [{ on: "tool_after", sync_todos: true }],
    });
    functionRuntime.init("sid-3", "plan", 1);

    runToolObserve({
      sessionID: "sid-3",
      tool: "todowrite",
      activeFns: [fn],
      artifacts: new ArtifactStore(makeTempDir("obs-")),
      lastAssistantText: null,
      toolArgs: {
        todos: [
          { content: "Step 1", status: "completed" },
          { content: "Step 2", status: "pending" },
          { content: "Step 3", status: "in_progress" },
        ],
      },
    });

    const st = functionRuntime.get("sid-3", "plan");
    expect(st).toBeDefined();
    expect(st!.kv.__todos).toContain("- [x] Step 1");
    expect(st!.kv.__todos).toContain("- [ ] Step 2");
    expect(st!.kv.__todos).toContain("- [ ] Step 3");
  });

  it("clears kv.__todos when todowrite reports an empty list", () => {
    const fn = makeFn({
      observe: [{ on: "tool_after", sync_todos: true }],
    });
    functionRuntime.init("sid-3-empty", "plan", 1);
    const artifacts = new ArtifactStore(makeTempDir("obs-"));

    runToolObserve({
      sessionID: "sid-3-empty",
      tool: "todowrite",
      activeFns: [fn],
      artifacts,
      lastAssistantText: null,
      toolArgs: { todos: [{ content: "Step 1", status: "pending" }] },
    });
    expect(functionRuntime.get("sid-3-empty", "plan")!.kv.__todos).toBe("- [ ] Step 1");

    runToolObserve({
      sessionID: "sid-3-empty",
      tool: "todowrite",
      activeFns: [fn],
      artifacts,
      lastAssistantText: null,
      toolArgs: { todos: [] },
    });
    expect(functionRuntime.get("sid-3-empty", "plan")!.kv.__todos).toBe("");
  });

  it("auto-marks requires_evidence when tool matches", () => {
    const fn = makeFn({
      requires_evidence: ["lsp_diagnostics"],
    });
    functionRuntime.init("sid-4", "plan", 1);

    runToolObserve({
      sessionID: "sid-4",
      tool: "lsp_diagnostics",
      activeFns: [fn],
      artifacts: new ArtifactStore(makeTempDir("obs-")),
      lastAssistantText: null,
    });

    const st = functionRuntime.get("sid-4", "plan");
    expect(st).toBeDefined();
    expect(st!.evidenceObserved.lsp_diagnostics).toBe(true);
  });

  it("ignores observe with non-matching tool", () => {
    const fn = makeFn({
      observe: [{ on: "tool_after", tool: "bash" }],
    });
    functionRuntime.init("sid-5", "plan", 1);

    runToolObserve({
      sessionID: "sid-5",
      tool: "write",
      activeFns: [fn],
      artifacts: new ArtifactStore(makeTempDir("obs-")),
      lastAssistantText: null,
    });

    const st = functionRuntime.get("sid-5", "plan");
    expect(st).toBeDefined();
    // No observe spec matched, so no evidence set
    expect(st!.evidenceObserved).toEqual({});
  });

  it("ignores observe with non-matching on type", () => {
    const fn = makeFn({
      observe: [{ on: "activate" }],
    });
    functionRuntime.init("sid-6", "plan", 1);

    runToolObserve({
      sessionID: "sid-6",
      tool: "test",
      activeFns: [fn],
      artifacts: new ArtifactStore(makeTempDir("obs-")),
      lastAssistantText: null,
    });

    const st = functionRuntime.get("sid-6", "plan");
    expect(st).toBeDefined();
    expect(st!.evidenceObserved).toEqual({});
  });

  it("when_output.contains matches and fires spec", () => {
    const fn = makeFn({
      observe: [{ on: "tool_after", tool: "test_tool", set_evidence: "ev", when_output: { contains: "success" } }],
    });
    functionRuntime.init("sid-7", "plan", 1);

    runToolObserve({
      sessionID: "sid-7",
      tool: "test_tool",
      activeFns: [fn],
      artifacts: new ArtifactStore(makeTempDir("obs-")),
      lastAssistantText: null,
      toolOutput: "operation success",
    });

    const st = functionRuntime.get("sid-7", "plan");
    expect(st).toBeDefined();
    expect(st!.evidenceObserved.ev).toBe(true);
  });

  it("when_output.contains does not match and skips spec", () => {
    const fn = makeFn({
      observe: [{ on: "tool_after", tool: "test_tool", set_evidence: "ev", when_output: { contains: "success" } }],
    });
    functionRuntime.init("sid-8", "plan", 1);

    runToolObserve({
      sessionID: "sid-8",
      tool: "test_tool",
      activeFns: [fn],
      artifacts: new ArtifactStore(makeTempDir("obs-")),
      lastAssistantText: null,
      toolOutput: "operation failed",
    });

    const st = functionRuntime.get("sid-8", "plan");
    expect(st).toBeDefined();
    expect(st!.evidenceObserved.ev).toBeUndefined();
  });

  it("when_output.not_contains suppresses spec on matching output", () => {
    const fn = makeFn({
      observe: [{ on: "tool_after", tool: "test_tool", set_evidence: "ev", when_output: { not_contains: "still running" } }],
    });
    functionRuntime.init("sid-9", "plan", 1);

    runToolObserve({
      sessionID: "sid-9",
      tool: "test_tool",
      activeFns: [fn],
      artifacts: new ArtifactStore(makeTempDir("obs-")),
      lastAssistantText: null,
      toolOutput: "Task is still running",
    });

    const st = functionRuntime.get("sid-9", "plan");
    expect(st).toBeDefined();
    expect(st!.evidenceObserved.ev).toBeUndefined();
  });

  it("when_output.not_contains allows spec on non-matching output", () => {
    const fn = makeFn({
      observe: [{ on: "tool_after", tool: "test_tool", set_evidence: "ev", when_output: { not_contains: "still running" } }],
    });
    functionRuntime.init("sid-10", "plan", 1);

    runToolObserve({
      sessionID: "sid-10",
      tool: "test_tool",
      activeFns: [fn],
      artifacts: new ArtifactStore(makeTempDir("obs-")),
      lastAssistantText: null,
      toolOutput: "Task Result\nhello",
    });

    const st = functionRuntime.get("sid-10", "plan");
    expect(st).toBeDefined();
    expect(st!.evidenceObserved.ev).toBe(true);
  });

  it("when_args.match fires spec when tool args match all conditions", () => {
    const fn = makeFn({
      observe: [
        { on: "tool_after", tool: "signal", set_evidence: "signal_answer", when_args: { match: { type: "answer" } } },
      ],
    });
    functionRuntime.init("sid-12", "plan", 1);

    runToolObserve({
      sessionID: "sid-12",
      tool: "signal",
      activeFns: [fn],
      artifacts: new ArtifactStore(makeTempDir("obs-")),
      lastAssistantText: null,
      toolArgs: { type: "answer" },
    });

    const st = functionRuntime.get("sid-12", "plan");
    expect(st).toBeDefined();
    expect(st!.evidenceObserved.signal_answer).toBe(true);
  });

  it("when_args.match skips spec when tool args do not match", () => {
    const fn = makeFn({
      observe: [
        { on: "tool_after", tool: "signal", set_evidence: "signal_answer", when_args: { match: { type: "answer" } } },
      ],
    });
    functionRuntime.init("sid-13", "plan", 1);

    runToolObserve({
      sessionID: "sid-13",
      tool: "signal",
      activeFns: [fn],
      artifacts: new ArtifactStore(makeTempDir("obs-")),
      lastAssistantText: null,
      toolArgs: { type: "blocked" },
    });

    const st = functionRuntime.get("sid-13", "plan");
    expect(st).toBeDefined();
    expect(st!.evidenceObserved.signal_answer).toBeUndefined();
  });

  it("when_args.match skips spec when toolArgs is undefined", () => {
    const fn = makeFn({
      observe: [
        { on: "tool_after", tool: "signal", set_evidence: "signal_answer", when_args: { match: { type: "answer" } } },
      ],
    });
    functionRuntime.init("sid-14", "plan", 1);

    runToolObserve({
      sessionID: "sid-14",
      tool: "signal",
      activeFns: [fn],
      artifacts: new ArtifactStore(makeTempDir("obs-")),
      lastAssistantText: null,
      // toolArgs intentionally omitted — when_args should skip
    });

    const st = functionRuntime.get("sid-14", "plan");
    expect(st).toBeDefined();
    expect(st!.evidenceObserved.signal_answer).toBeUndefined();
  });

  it("when_args.not_match fires spec when tool args do not match any excluded key", () => {
    const fn = makeFn({
      observe: [
        { on: "tool_after", tool: "signal", set_evidence: "signal_ok", when_args: { not_match: { type: "blocked" } } },
      ],
    });
    functionRuntime.init("sid-15", "plan", 1);

    runToolObserve({
      sessionID: "sid-15",
      tool: "signal",
      activeFns: [fn],
      artifacts: new ArtifactStore(makeTempDir("obs-")),
      lastAssistantText: null,
      toolArgs: { type: "answer" },
    });

    const st = functionRuntime.get("sid-15", "plan");
    expect(st).toBeDefined();
    expect(st!.evidenceObserved.signal_ok).toBe(true);
  });

  it("when_args.not_match skips spec when tool args match an excluded key", () => {
    const fn = makeFn({
      observe: [
        { on: "tool_after", tool: "signal", set_evidence: "signal_ok", when_args: { not_match: { type: "blocked" } } },
      ],
    });
    functionRuntime.init("sid-16", "plan", 1);

    runToolObserve({
      sessionID: "sid-16",
      tool: "signal",
      activeFns: [fn],
      artifacts: new ArtifactStore(makeTempDir("obs-")),
      lastAssistantText: null,
      toolArgs: { type: "blocked" },
    });

    const st = functionRuntime.get("sid-16", "plan");
    expect(st).toBeDefined();
    expect(st!.evidenceObserved.signal_ok).toBeUndefined();
  });

  it("when_args.match compares nested objects independent of key order", () => {
    const fn = makeFn({
      observe: [{
        on: "tool_after",
        tool: "test_tool",
        set_evidence: "matched",
        when_args: { match: { payload: { a: 1, b: [true, { c: "x" }] } } },
      }],
    });
    functionRuntime.init("sid-args-order", "plan", 1);

    runToolObserve({
      sessionID: "sid-args-order",
      tool: "test_tool",
      activeFns: [fn],
      artifacts: new ArtifactStore(makeTempDir("obs-")),
      lastAssistantText: null,
      toolArgs: { payload: { b: [true, { c: "x" }], a: 1 } },
    });

    expect(functionRuntime.get("sid-args-order", "plan")!.evidenceObserved.matched).toBe(true);
  });

  it("when_args.match requires the argument key to exist even when expected is undefined", () => {
    const fn = makeFn({
      observe: [{
        on: "tool_after",
        tool: "test_tool",
        set_evidence: "matched",
        when_args: { match: { missing: undefined } },
      }],
    });
    functionRuntime.init("sid-args-missing", "plan", 1);

    runToolObserve({
      sessionID: "sid-args-missing",
      tool: "test_tool",
      activeFns: [fn],
      artifacts: new ArtifactStore(makeTempDir("obs-")),
      lastAssistantText: null,
      toolArgs: {},
    });

    expect(functionRuntime.get("sid-args-missing", "plan")!.evidenceObserved.matched).toBeUndefined();
  });

  it("handles circular tool args and outputs without aborting later observers", () => {
    const fnHostile = makeFn({
      name: "hostile",
      observe: [
        { on: "tool_after", tool: "test_tool", set_evidence: "bad_args", when_args: { match: { payload: { a: 1 } } } },
        { on: "tool_after", tool: "test_tool", set_evidence: "bad_output", when_output: { contains: "x" } },
      ],
    });
    const fnGood = makeFn({
      name: "good",
      observe: [{ on: "tool_after", tool: "test_tool", inject: "still-observed" }],
    });
    functionRuntime.init("sid-hostile", "hostile", 1);
    functionRuntime.init("sid-hostile", "good", 1);
    const circular: Record<string, unknown> = { a: 1 };
    circular.self = circular;

    let injects: string[] = [];
    expect(() => {
      injects = runToolObserve({
        sessionID: "sid-hostile",
        tool: "test_tool",
        activeFns: [fnHostile, fnGood],
        artifacts: new ArtifactStore(makeTempDir("obs-")),
        lastAssistantText: null,
        toolArgs: { payload: circular },
        toolOutput: circular,
      });
    }).not.toThrow();

    expect(injects).toEqual(["still-observed"]);
    const st = functionRuntime.get("sid-hostile", "hostile")!;
    expect(st.evidenceObserved.bad_args).toBeUndefined();
    expect(st.evidenceObserved.bad_output).toBeUndefined();
  });

  it("requires_evidence auto-mark suppressed when output-gated observe covers same tool+evidence", () => {
    const fn = makeFn({
      requires_evidence: ["test_tool"],
      observe: [{ on: "tool_after", tool: "test_tool", set_evidence: "test_tool", when_output: { not_contains: "still running" } }],
    });
    functionRuntime.init("sid-11", "plan", 1);

    // Call with output that should NOT match the observe spec
    runToolObserve({
      sessionID: "sid-11",
      tool: "test_tool",
      activeFns: [fn],
      artifacts: new ArtifactStore(makeTempDir("obs-")),
      lastAssistantText: null,
      toolOutput: "still running",
    });

    const st = functionRuntime.get("sid-11", "plan");
    expect(st).toBeDefined();
    // Auto-mark should be suppressed because output-gated observe covers same tool+evidence
    // AND the when_output condition prevents the spec from firing
    expect(st!.evidenceObserved.test_tool).toBeUndefined();
  });
});

describe("runTextCapture (idle-time artifact capture)", () => {
  it("captures a fenced artifact from completed assistant text", () => {
    const dir = makeTempDir("txtcap-");
    const fn = makeFn({ observe: [{ on: "tool_after", capture_artifact: "plan" }] });

    runTextCapture({
      sessionID: "tc-1",
      activeFns: [fn],
      artifacts: new ArtifactStore(dir),
      assistantText: "Final plan below.\n```plan\nGoal: ship\n- [ ] 1. do it\n```\nWaiting for approval.",
    });

    const artifact = new ArtifactStore(dir).read("tc-1", "plan");
    expect(artifact).toBe("Goal: ship\n- [ ] 1. do it");
    rmSync(dir, { recursive: true, force: true });
  });

  it("does not write an artifact when the fence is absent", () => {
    const dir = makeTempDir("txtcap-");
    const fn = makeFn({ observe: [{ on: "tool_after", capture_artifact: "plan" }] });

    runTextCapture({
      sessionID: "tc-2",
      activeFns: [fn],
      artifacts: new ArtifactStore(dir),
      assistantText: "Here are some thoughts, but no plan block yet.",
    });

    expect(new ArtifactStore(dir).read("tc-2", "plan")).toBeNull();
    rmSync(dir, { recursive: true, force: true });
  });

  it("ignores sync_todos and evidence specs (capture_artifact only)", () => {
    const dir = makeTempDir("txtcap-");
    const fn = makeFn({
      name: "execute",
      observe: [
        { on: "tool_after", tool: "todowrite", sync_todos: true },
        { on: "tool_after", set_evidence: "test" },
      ],
    });
    functionRuntime.init("tc-3", "execute", 1);

    runTextCapture({
      sessionID: "tc-3",
      activeFns: [fn],
      artifacts: new ArtifactStore(dir),
      assistantText: "- [ ] 1. pending todo",
    });

    const st = functionRuntime.get("tc-3", "execute");
    expect(st!.kv.__todos).toBeUndefined();
    expect(st!.evidenceObserved).toEqual({});
    rmSync(dir, { recursive: true, force: true });
  });
});


describe("ObserveSpec.when guard", () => {
  it("runToolObserve skips the entire spec when its condition is false", () => {
    const dir = makeTempDir("obs-when-");
    try {
      const artifacts = new ArtifactStore(dir);
      const fn = makeFn({
        observe: [{
          on: "tool_after",
          tool: "bash",
          when: "user_approval",
          set_evidence: "approved",
          inject: "approval noted",
          capture_artifact: "plan",
          capture_payload_as: "payload",
        }],
      });
      functionRuntime.init("sid-when-false", "plan", 1);

      const injects = runToolObserve({
        sessionID: "sid-when-false",
        tool: "bash",
        activeFns: [fn],
        artifacts,
        lastAssistantText: "```plan\ncaptured\n```",
        toolArgs: { type: "signal", payload: { answer: 42 } },
        workspaceDir: dir,
        userMessagedThisTurn: false,
      });

      expect(injects).toEqual([]);
      const st = functionRuntime.get("sid-when-false", "plan")!;
      expect(st.evidenceObserved.approved).toBeUndefined();
      expect(artifacts.exists("sid-when-false", "plan")).toBe(false);
      expect(artifacts.exists("sid-when-false", "payload")).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("runToolObserve fires the spec when its condition is true", () => {
    const dir = makeTempDir("obs-when-");
    try {
      const artifacts = new ArtifactStore(dir);
      const fn = makeFn({
        observe: [{
          on: "tool_after",
          tool: "bash",
          when: "user_approval",
          set_evidence: "approved",
          inject: "approval noted",
          capture_artifact: "plan",
        }],
      });
      functionRuntime.init("sid-when-true", "plan", 1);

      const injects = runToolObserve({
        sessionID: "sid-when-true",
        tool: "bash",
        activeFns: [fn],
        artifacts,
        lastAssistantText: "```plan\ncaptured\n```",
        workspaceDir: dir,
        userMessagedThisTurn: true,
      });

      expect(injects).toEqual(["approval noted"]);
      const st = functionRuntime.get("sid-when-true", "plan")!;
      expect(st.evidenceObserved.approved).toBe(true);
      expect(artifacts.read("sid-when-true", "plan")).toBe("captured");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("runToolObserve evaluates composite when conditions", () => {
    const dir = makeTempDir("obs-when-");
    try {
      const artifacts = new ArtifactStore(dir);
      artifacts.write("sid-when-composite", "plan", "ready");
      const fn = makeFn({
        observe: [{
          on: "tool_after",
          tool: "bash",
          when: { all: ["user_approval", "artifact_exists(plan)"] },
          set_evidence: "matched",
        }, {
          on: "tool_after",
          tool: "bash",
          when: { not: "user_approval" },
          set_evidence: "negative",
        }],
      });
      functionRuntime.init("sid-when-composite", "plan", 1);

      runToolObserve({
        sessionID: "sid-when-composite",
        tool: "bash",
        activeFns: [fn],
        artifacts,
        lastAssistantText: null,
        workspaceDir: dir,
        userMessagedThisTurn: false,
      });

      const st = functionRuntime.get("sid-when-composite", "plan")!;
      expect(st.evidenceObserved.matched).toBeUndefined();
      expect(st.evidenceObserved.negative).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("runActivateObserve honors when before injecting", () => {
    const dir = makeTempDir("obs-when-");
    try {
      const fn = makeFn({
        observe: [
          { on: "activate", when: "user_approval", inject: "conditional" },
          { on: "activate", inject: "always" },
        ],
      });
      functionRuntime.init("sid-act-when", "plan", 1);

      expect(runActivateObserve({
        sessionID: "sid-act-when",
        activeFns: [fn],
        workspaceDir: dir,
        userMessagedThisTurn: false,
      })).toEqual(["always"]);

      expect(runActivateObserve({
        sessionID: "sid-act-when",
        activeFns: [fn],
        workspaceDir: dir,
        userMessagedThisTurn: true,
      })).toEqual(["conditional", "always"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("runTextCapture honors when on tool_after capture specs", () => {
    const dir = makeTempDir("obs-when-");
    try {
      const artifacts = new ArtifactStore(dir);
      const fn = makeFn({
        observe: [{ on: "tool_after", when: "user_approval", capture_artifact: "plan" }],
      });
      functionRuntime.init("sid-text-when", "plan", 1);
      const text = "```plan\nfrom text\n```";

      runTextCapture({
        sessionID: "sid-text-when",
        activeFns: [fn],
        artifacts,
        assistantText: text,
        workspaceDir: dir,
        userMessagedThisTurn: false,
      });
      expect(artifacts.exists("sid-text-when", "plan")).toBe(false);

      runTextCapture({
        sessionID: "sid-text-when",
        activeFns: [fn],
        artifacts,
        assistantText: text,
        workspaceDir: dir,
        userMessagedThisTurn: true,
      });
      expect(artifacts.read("sid-text-when", "plan")).toBe("from text");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("runCustomObserve error isolation", () => {
  it("isolates a throwing handler and keeps processing remaining specs", () => {
    const eventName = "test_throwing_observe_event";
    let calls = 0;
    const unregister = registerObserveHandler(eventName, () => {
      calls += 1;
      if (calls === 1) throw new Error("boom");
      return ["recovered"];
    });
    try {
      const fn = makeFn({ observe: [{ on: eventName }, { on: eventName }] });
      functionRuntime.init("sid-custom-throw", "plan", 1);

      const injects = runCustomObserve({
        sessionID: "sid-custom-throw",
        eventName,
        activeFns: [fn],
      });

      expect(calls).toBe(2);
      expect(injects).toEqual(["recovered"]);
    } finally {
      unregister();
    }
  });

  it("warns when replacing an existing observe handler", () => {
    const logState = beginLogTest();
    const memory = createMemorySink({ capacity: 16 });
    configureLogging({ sinks: [memory], level: "debug" });
    const eventName = "test_overwrite_observe_event";
    const unregisterFirst = registerObserveHandler(eventName, () => []);
    let unregisterSecond: (() => void) | undefined;
    try {
      unregisterSecond = registerObserveHandler(eventName, () => []);
      const warning = memory.records().find((record) =>
        record.level === "warn" && record.message.includes(eventName),
      );
      expect(warning).toBeDefined();
    } finally {
      unregisterSecond?.();
      unregisterFirst();
      endLogTest(logState);
    }
  });
});
