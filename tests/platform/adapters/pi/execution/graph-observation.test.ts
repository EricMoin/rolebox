import { afterEach, expect, it, vi } from "vitest";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readPiGraphObservation } from "../../../../../src/platform/adapters/pi/execution/graph-observation.ts";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
function fixture() {
  const root = mkdtempSync(join(tmpdir(), "pi-graph-events-")); roots.push(root);
  const directory = join(root, ".rolebox", "pi-sessions"); mkdirSync(directory, { recursive: true });
  const file = join(directory, "worker.jsonl");
  return { file, read: () => readPiGraphObservation(root, "worker"), append: (event: unknown) => appendFileSync(file, JSON.stringify(event) + "\n") };
}
const ended = (stopReason: string, willRetry = false) => ({ type: "agent_end", willRetry, messages: [{ role: "assistant", stopReason }] });

it("reads a late terminal event after recovery and invalidates it when another run starts", () => {
  const f = fixture();
  expect(f.read().kind).toBe("unknown");
  f.append({ type: "agent_start" });
  f.append({ type: "turn_end", message: { role: "assistant", stopReason: "stop" } });
  expect(f.read().kind).toBe("unknown");
  f.append(ended("stop"));
  expect(f.read()).toEqual({ kind: "completed" });
  f.append({ type: "agent_start" });
  expect(f.read().kind).toBe("unknown");
});

it("distinguishes failure, pending tool work and automatic retry from success", () => {
  const f = fixture();
  for (const reason of ["error", "aborted", "length"]) { f.append(ended(reason)); expect(f.read().kind).toBe("failed"); }
  for (const reason of ["toolUse", "pending", "deferred", "future"]) { f.append(ended(reason)); expect(f.read().kind).toBe("unknown"); }
  f.append(ended("stop", true)); expect(f.read().kind).toBe("unknown");
  f.append({ type: "agent_end", messages: [{ role: "toolResult", stopReason: "stop" }] });
  expect(f.read().kind).toBe("unknown");
});

it("does not trust an incomplete or corrupt transcript", () => {
  const f = fixture();
  f.append(ended("stop")); appendFileSync(f.file, '{"type":');
  expect(f.read().kind).toBe("unknown");
  writeFileSync(f.file, "invalid\n"); f.append(ended("stop"));
  expect(f.read().kind).toBe("unknown");
});

it("narrows non-object JSON lines and malformed agent_end payloads safely", () => {
  const f = fixture();
  f.append(ended("stop"));
  appendFileSync(f.file, 'null\n[1,2]\n"text"\n7\n');
  expect(f.read()).toEqual({ kind: "completed" });

  f.append({ type: "agent_end", messages: [null, 42, "assistant"] });
  expect(f.read().kind).toBe("unknown");
  f.append({ type: "agent_end", messages: [{ role: "assistant", stopReason: 7 }] });
  expect(f.read().kind).toBe("unknown");
});

it("keeps observing a launched worker when the task announcement precedes its native terminal fact", async () => {
  const { PiOutcomeDelivery } = await import("../../../../../src/platform/adapters/pi/execution/outcome-dispatch.ts");
  let observation: import("../../../../../src/graph/host/outcome-host.ts").HostExecutionObservation = { kind: "running" };
  let announce: ((id: string, status: string) => void) | undefined;
  const settlements: string[] = [];
  const delivery = new PiOutcomeDelivery({
    directory: "/workspace", observeWorker: () => observation,
    manager: {
      launch: async () => ({ id: "task", sessionId: "native-worker", parentSessionId: "parent", depth: 1,
        status: "running", agent: "worker", prompt: "Work", startedAt: new Date(),
        progress: { toolCalls: 0, lastUpdate: new Date() }, priority: 0 }),
      onTaskTerminated: (_id, callback) => { announce = callback; },
    },
    onStartFailed() {}, onSettled: result => { settlements.push(result.kind); },
  });
  vi.useFakeTimers();
  try {
    delivery.deliver({ graphId: "late-end", planRevision: "revision", nodeId: "work", attemptId: "work#1",
      agent: "worker", outcomes: [{ id: "done", acceptance: [] }],
      prompt: "Work", credential: "fixture-credential" },
      { graphId: "late-end", effectId: "dispatch:work#1", attemptId: "work#1" }, { sessionId: "parent" });
    await vi.advanceTimersByTimeAsync(0);
    announce!("task", "error");
    expect(settlements).toEqual([]);
    observation = { kind: "failed", reason: "native process exited" };
    await vi.advanceTimersByTimeAsync(250);
    expect(settlements).toEqual(["failed"]);
    expect(vi.getTimerCount()).toBe(0);
    announce!("task", "error");
    expect(settlements).toEqual(["failed"]);
  } finally {
    delivery.close();
    vi.useRealTimers();
  }
});
