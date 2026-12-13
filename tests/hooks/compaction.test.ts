import { describe, it, expect } from "vitest";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { handleCompacting } from "../../src/hooks/compaction.ts";

// ── Helpers ─────────────────────────────────────────────────────────────────

function makeTempDir(): string {
  return mkdtempSync(join(tmpdir(), "compaction-test-"));
}

function writeStateFile(stateDir: string, prefix: string, content: object): void {
  mkdirSync(stateDir, { recursive: true });
  // Use a fixed hash suffix for the test
  writeFileSync(join(stateDir, `${prefix}-testhash123.json`), JSON.stringify(content, null, 2), "utf-8");
}

// ── Compaction Hook Tests ───────────────────────────────────────────────────

describe("handleCompacting", () => {
  it("injects runtime state context when state files exist", async () => {
    const dir = makeTempDir();
    try {
      const stateDir = join(dir, ".rolebox", "state");
      writeStateFile(stateDir, "dispatch", {
        version: 5,
        tasks: [{
          id: "bg_abc123",
          agent: "emperor--jinyiwei",
          status: "running",
          startedAt: "2026-07-04T10:30:00Z",
          parentSessionId: "test-session",
          sessionId: "child-session",
        }],
      });
      writeStateFile(stateDir, "loops", {
        version: 1,
        loops: [{
          id: "l1",
          state: {
            agent: "reviewer", current: 2, total: 5, phase: "awaiting_worker",
            originSessionId: "test-session",
          },
        }],
      });

      const output = { context: [] as string[], prompt: undefined as string | undefined };
      await handleCompacting({ sessionID: "test-session" }, output, dir);

      expect(output.context).toHaveLength(1);
      const text = output.context[0];

      // Verify key content
      expect(text).toContain("## Rolebox Runtime State (preserve across compaction)");
      expect(text).toContain("bg_abc123");
      expect(text).toContain("emperor--jinyiwei");
      expect(text).toContain("running");
      expect(text).toContain("l1");
      expect(text).toContain("reviewer");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("produces no context when no state files exist", async () => {
    const dir = makeTempDir();
    try {
      const output = { context: [] as string[], prompt: "keep-me" };
      await handleCompacting({ sessionID: "test-session" }, output, dir);

      expect(output.context).toEqual([]);
      expect(output.prompt).toBe("keep-me");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("does not crash on corrupt state files", async () => {
    const dir = makeTempDir();
    try {
      const stateDir = join(dir, ".rolebox", "state");
      mkdirSync(stateDir, { recursive: true });
      writeFileSync(join(stateDir, "dispatch-testhash123.json"), "corrupt json", "utf-8");

      const output = { context: [] as string[], prompt: undefined as string | undefined };
      await handleCompacting({ sessionID: "test-session" }, output, dir);

      // No crash — output context should be empty since the file is corrupt
      expect(output.context).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("does not modify output.prompt", async () => {
    const dir = makeTempDir();
    try {
      const stateDir = join(dir, ".rolebox", "state");
      writeStateFile(stateDir, "dispatch", {
        version: 5,
        tasks: [{ id: "bg_1", agent: "a", status: "running", parentSessionId: "test-session" }],
      });

      const output = { context: [] as string[], prompt: "keep-me" };
      await handleCompacting({ sessionID: "test-session" }, output, dir);

      expect(output.prompt).toBe("keep-me");
      expect(output.context).toHaveLength(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("handleCompacting — context budget", () => {
  it("keeps the injected context within the character budget and counts header/newlines", async () => {
    const dir = makeTempDir();
    try {
      const stateDir = join(dir, ".rolebox", "state");
      const loops = Array.from({ length: 60 }, (_, index) => ({
        id: `loop-${index}`,
        state: {
          agent: `agent-${index}`,
          current: 1,
          total: 100,
          phase: "dispatching",
          originSessionId: "test-session",
        },
      }));
      writeStateFile(stateDir, "loops", { version: 1, loops });

      const output = { context: [] as string[], prompt: undefined as string | undefined };
      await handleCompacting({ sessionID: "test-session" }, output, dir);
      expect(output.context).toHaveLength(1);
      const text = output.context[0];
      expect(text.length).toBeLessThanOrEqual(2000);
      expect(text.startsWith("## Rolebox Runtime State (preserve across compaction)")).toBe(true);
      expect(text).toContain("### Loop Coordinator");
      expect(text).toContain("loop-0");
      expect(text).toContain("additional state truncated");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("keeps partial state from one oversized section instead of dropping everything", async () => {
    const dir = makeTempDir();
    try {
      const stateDir = join(dir, ".rolebox", "state");
      const longPhase = "phase-".repeat(20);
      writeStateFile(stateDir, "fnstate", {
        version: 1,
        sessions: [{
          sessionId: "test-session",
          fns: Array.from({ length: 200 }, (_, index) => ({
            name: `function-${index}`,
            state: { phase: longPhase },
          })),
        }],
      });
      const output = { context: [] as string[], prompt: undefined as string | undefined };
      await handleCompacting({ sessionID: "test-session" }, output, dir);
      const text = output.context[0] ?? "";
      expect(text.length).toBeLessThanOrEqual(2000);
      expect(text).toContain("### Function State");
      expect(text).toContain("function-0");
      expect(text).toContain("additional state truncated");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("handleCompacting — session isolation and multi-file reads", () => {
  it("never injects another session's tasks, function state or loops", async () => {
    const dir = makeTempDir();
    try {
      const stateDir = join(dir, ".rolebox", "state");
      writeStateFile(stateDir, "dispatch", {
        version: 5,
        tasks: [
          { id: "own-task", agent: "a", status: "running", parentSessionId: "session-a", sessionId: "worker-a" },
          { id: "foreign-task", agent: "b", status: "running", parentSessionId: "session-b", sessionId: "worker-b" },
        ],
      });
      writeStateFile(stateDir, "fnstate", {
        version: 1,
        sessions: [
          { sessionId: "session-a", fns: [{ name: "own-fn", state: { phase: "active" } }] },
          { sessionId: "session-b", fns: [{ name: "foreign-fn", state: { phase: "active" } }] },
        ],
      });
      writeStateFile(stateDir, "loops", {
        version: 3,
        loops: [
          { id: "own-loop", state: { agent: "a", current: 1, total: 2, phase: "dispatching", originSessionId: "session-a" } },
          { id: "foreign-loop", state: { agent: "b", current: 1, total: 2, phase: "dispatching", originSessionId: "session-b" } },
        ],
      });

      const output = { context: [] as string[], prompt: undefined as string | undefined };
      await handleCompacting({ sessionID: "session-a" }, output, dir);
      const text = output.context.join("\n");
      expect(text).toContain("own-task");
      expect(text).toContain("own-fn");
      expect(text).toContain("own-loop");
      expect(text).not.toContain("foreign-task");
      expect(text).not.toContain("foreign-fn");
      expect(text).not.toContain("foreign-loop");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("follows dispatch child sessions transitively into the compaction scope", async () => {
    const dir = makeTempDir();
    try {
      const stateDir = join(dir, ".rolebox", "state");
      writeStateFile(stateDir, "dispatch", {
        version: 5,
        tasks: [{
          id: "grandchild-task", agent: "a", status: "running",
          parentSessionId: "child", sessionId: "grandchild",
        }],
      });
      writeStateFile(stateDir, "fnstate", {
        version: 1,
        sessions: [{ sessionId: "grandchild", fns: [{ name: "deep-fn", state: { phase: "active" } }] }],
      });
      // The parent edge connecting the current session to the child lives in
      // another dispatch file: state must aggregate every dispatch file.
      writeStateFile(stateDir, "dispatch-other", {
        version: 5,
        tasks: [{ id: "child-edge", agent: "a", status: "completed", parentSessionId: "root", sessionId: "child" }],
      });

      const output = { context: [] as string[], prompt: undefined as string | undefined };
      await handleCompacting({ sessionID: "root" }, output, dir);
      const text = output.context.join("\n");
      expect(text).toContain("child-edge");
      expect(text).toContain("grandchild-task");
      expect(text).toContain("deep-fn");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
