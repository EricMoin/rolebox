import { afterEach, describe, expect, it } from "vitest";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSubLogger } from "../../../../../src/logger.ts";
import { DshFunctionKernel } from "../../../../../src/platform/adapters/dsh/hooks/function-kernel.ts";
import { functionRuntime } from "../../../../../src/function/runtime-state.ts";
import { functionSessionState } from "../../../../../src/function/session-state.ts";
import type { ResolvedFunction, ResolvedRole } from "../../../../../src/types.ts";

const roots: string[] = [];
afterEach(async () => {
  functionSessionState.resetAll();
  functionRuntime.resetAll();
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

async function workspace(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "bench-function-kernel-"));
  roots.push(root);
  return root;
}

function fn(name: string, overrides: Partial<ResolvedFunction> = {}): ResolvedFunction {
  return {
    name,
    description: `${name} description`,
    content: `${name} body`,
    filePath: `/fixture/${name}.md`,
    source: "role-local",
    ...overrides,
  };
}

function role(id: string, functions: ResolvedFunction[], config: Partial<ResolvedRole["config"]> = {}): ResolvedRole {
  return {
    id,
    config: Object.assign({ name: id, description: id, prompt: id }, config) as ResolvedRole["config"],
    prompt: "",
    skills: [],
    functions,
    references: [],
    subagents: [],
  };
}

function kernelFor(options: {
  workspace: string;
  roles?: ResolvedRole[];
  acting?: Record<string, string>;
  graphWorkers?: string[];
}) {
  const roles = options.roles ?? [role("coordinator", [fn("checkpoint"), fn("finish")])];
  const functions = new Map(roles.map(entry => [entry.id, entry.functions]));
  const acting = options.acting ?? { "session-a": "coordinator" };
  const log = createSubLogger("bench-function-kernel-test");
  return new DshFunctionKernel({
    roles: () => roles,
    roleFunctionsMap: functions,
    actingRole: sessionId => acting[sessionId] ?? null,
    isGraphWorker: sessionId => (options.graphWorkers ?? []).includes(sessionId ?? ""),
    workspace: options.workspace,
    log,
  });
}

const userMessage = (text: string, source: "user" | "team" = "user") => [{
  role: "user",
  source: { kind: source },
  content: [{ type: "text", text }],
}];

describe("DSH function kernel activation", () => {
  it("auto-activates lockable defaults on the first turn and injects the activation observe", async () => {
    const root = await workspace();
    const checkpoint = fn("checkpoint", {
      observe: [{ on: "activate", inject: "CHECKPOINT_ACTIVE" }],
    });
    const kernel = kernelFor({
      workspace: root,
      roles: [role("coordinator", [checkpoint], { auto_activate: ["checkpoint"] })],
    });
    expect(kernel.prepareStep("session-a", "coordinator", userMessage("hello"))).toBeUndefined();
    const rendered = kernel.render("session-a");
    expect(rendered).toContain("## Active functions");
    expect(rendered).toContain("checkpoint body");
    expect(rendered).toContain("CHECKPOINT_ACTIVE");

    const observation = kernel.getObservation(["session-a"]);
    expect(observation.primary.active).toEqual(["checkpoint"]);
    expect(observation.primary.states.checkpoint).toMatchObject({ phase: "active", turn: 0 });
    expect(observation.sessionsWithActive).toBe(1);
    // No persistence store is bound: nothing is written behind the host's back.
    expect(await readdir(root)).toEqual([]);
  });

  it("strips a |fn| prefix from the model-facing step and keeps the semantic activation", async () => {
    const root = await workspace();
    const finish = fn("finish", {
      params: { mode: "brief" },
      content: "finish body mode={{mode}}",
      transitions: [{ when: "user_approval()", deactivate: ["finish"] }],
    });
    const kernel = kernelFor({ workspace: root, roles: [role("coordinator", [finish])] });
    const rewritten = kernel.prepareStep("session-a", "coordinator", userMessage("|finish:mode=fast| do the work"));
    expect(rewritten).toHaveLength(1);
    const text = (rewritten![0]!.content as Array<{ type: string; text: string }>)[0]!.text;
    expect(text).toBe("do the work");
    expect(kernel.getObservation(["session-a"]).primary.active).toEqual(["finish"]);
    const rendered = kernel.render("session-a");
    expect(rendered).toContain("finish body");
    // The activation call args are applied to the rendered params.
    expect(rendered).toContain("fast");
  });

  it("never activates from a non-genuine (team/peer) message prefix", async () => {
    const root = await workspace();
    const finish = fn("finish");
    const kernel = kernelFor({ workspace: root, roles: [role("coordinator", [finish])] });
    const notRewritten = kernel.prepareStep("session-a", "coordinator", userMessage("|finish| do the work", "team"));
    expect(notRewritten).toBeUndefined();
    expect(kernel.getObservation(["session-a"]).primary.active).toEqual([]);
  });

  it("only activates functions owned by the acting role", async () => {
    const root = await workspace();
    const kernel = kernelFor({
      workspace: root,
      roles: [
        role("coordinator", [fn("checkpoint")]),
        role("reviewer", [fn("review")]),
      ],
      acting: { "session-a": "reviewer" },
    });
    kernel.prepareStep("session-a", "reviewer", userMessage("|checkpoint| do the work"));
    expect(kernel.getObservation(["session-a"]).primary.active).toEqual([]);
  });
});

describe("DSH function kernel observation and turn end", () => {
  it("observes tool calls and injects a correction into the next step's render", async () => {
    const root = await workspace();
    const checkpoint = fn("checkpoint", {
      observe: [
        { on: "activate", inject: "CHECKPOINT_ACTIVE" },
        { on: "tool_after", tool: "read", inject: "TOOL_SEEN" },
      ],
    });
    const kernel = kernelFor({ workspace: root, roles: [role("coordinator", [checkpoint], { auto_activate: ["checkpoint"] })] });
    kernel.prepareStep("session-a", "coordinator", userMessage("hello"));
    kernel.render("session-a");
    kernel.noteAssistantText("session-a", "working");
    kernel.observeTool("session-a", "read", { file_path: "a.txt" }, "content");
    // A tool-result pre-step carries no user message but flushes corrections.
    kernel.prepareStep("session-a", "coordinator", []);
    expect(kernel.render("session-a")).toContain("TOOL_SEEN");
    const state = kernel.getObservation(["session-a"]).primary.states.checkpoint!;
    expect(state.tools).toEqual(["read"]);
  });

  it("records a signal tool's type as evidence", async () => {
    const root = await workspace();
    const checkpoint = fn("checkpoint", {
      observe: [{ on: "tool_after", tool: "signal", set_evidence: "SIGNAL_READY" }],
    });
    const kernel = kernelFor({ workspace: root, roles: [role("coordinator", [checkpoint], { auto_activate: ["checkpoint"] })] });
    kernel.prepareStep("session-a", "coordinator", userMessage("hello"));
    kernel.observeTool("session-a", "signal", { type: "ready", payload: { done: true } }, "");
    const observation = kernel.getObservation(["session-a"]);
    expect(observation.primary.states.checkpoint!.evidence).toEqual(["SIGNAL_READY"]);
  });

  it("evaluates gates and transitions at turn end, then reports the new active set", async () => {
    const root = await workspace();
    const review = fn("review", {
      gate: "user_approval()",
      transitions: [{ when: "gate", deactivate: ["review"], activate: ["finish"] }],
    });
    const finish = fn("finish");
    const kernel = kernelFor({ workspace: root, roles: [role("coordinator", [review, finish], { auto_activate: ["review"] })] });
    kernel.prepareStep("session-a", "coordinator", userMessage("please review"));
    expect(kernel.getObservation(["session-a"]).primary.active).toEqual(["review"]);
    kernel.processTurnEnd("session-a", "review complete");
    const observation = kernel.getObservation(["session-a"]);
    // The transition deactivated review and activated finish; the primary map
    // reflects exactly the currently active functions.
    expect(observation.primary.active).toEqual(["finish"]);
    expect(observation.primary.states.review).toBeUndefined();
    expect(observation.primary.states.finish).toMatchObject({ phase: "active", turn: 0 });
  });

  it("does not satisfy a user-approval gate for a non-genuine message", async () => {
    const root = await workspace();
    const review = fn("review", {
      gate: "user_approval()",
      transitions: [{ when: "gate", deactivate: ["review"], activate: ["finish"] }],
    });
    // Auto-activation also runs for team-delivered notices; the gate must not
    // treat that as user approval, so the transition never fires.
    const kernel = kernelFor({ workspace: root, roles: [role("coordinator", [review, fn("finish")], { auto_activate: ["review"] })] });
    kernel.prepareStep("session-a", "coordinator", userMessage("peer notice", "team"));
    expect(kernel.getObservation(["session-a"]).primary.active).toEqual(["review"]);
    kernel.processTurnEnd("session-a", "");
    const observation = kernel.getObservation(["session-a"]);
    expect(observation.primary.active).toEqual(["review"]);
    expect(observation.primary.states.review).toMatchObject({ phase: "gated" });
  });

  it("captures a declared artifact from the trailing assistant text", async () => {
    const root = await workspace();
    const plan = fn("plan", {
      consumes: "plan",
      observe: [{ on: "tool_after", capture_artifact: "plan" }],
    });
    const kernel = kernelFor({ workspace: root, roles: [role("coordinator", [plan], { auto_activate: ["plan"] })] });
    kernel.prepareStep("session-a", "coordinator", userMessage("plan this"));
    expect(await readdir(root)).toEqual([]);
    kernel.processTurnEnd("session-a", "Here is the plan:\n```plan\nstep one\n```\n");
    expect(kernel.render("session-a")).toContain("step one");
    expect(await readdir(root)).toEqual([".rolebox"]);
  });
});

describe("DSH function kernel lifecycle", () => {
  it("isolates concurrent sessions and clears only the requested one", async () => {
    const root = await workspace();
    const checkpoint = fn("checkpoint");
    const kernel = kernelFor({ workspace: root, roles: [role("coordinator", [checkpoint], { auto_activate: ["checkpoint"] })] });
    kernel.prepareStep("session-a", "coordinator", userMessage("one"));
    kernel.prepareStep("session-b", "coordinator", userMessage("two"));
    expect(kernel.getObservation(["session-a", "session-b"]).sessionsWithActive).toBe(2);
    kernel.clearSession("session-a");
    expect(kernel.getObservation(["session-a"]).primary.active).toEqual([]);
    expect(kernel.getObservation(["session-b"]).primary.active).toEqual(["checkpoint"]);
  });

  it("never throws on a malformed pre-step payload and renders nothing for unknown sessions", async () => {
    const root = await workspace();
    const kernel = kernelFor({ workspace: root });
    expect(kernel.prepareStep("session-a", "coordinator", [])).toBeUndefined();
    expect(kernel.prepareStep("session-a", "coordinator", [{ role: "user", content: undefined }])).toBeUndefined();
    expect(kernel.prepareStep("session-a", "coordinator", [{ role: "user", content: [null, 1, { type: "text", text: 2 }] }])).toBeUndefined();
    expect(kernel.render("missing-session")).toBe("");
    expect(kernel.getObservation(["missing-session"])).toEqual({
      primary: { active: [], states: {} }, sessionsWithActive: 0,
    });
  });

  it("reports a session count across peer sessions without merging their state", async () => {
    const root = await workspace();
    const checkpoint = fn("checkpoint");
    const kernel = kernelFor({
      workspace: root,
      roles: [role("coordinator", [checkpoint], { auto_activate: ["checkpoint"] })],
      acting: { "session-a": "coordinator", "peer-1": "coordinator" },
    });
    kernel.prepareStep("session-a", "coordinator", userMessage("primary"));
    functionSessionState.activate("peer-1", ["checkpoint"]);
    const observation = kernel.getObservation(["session-a", "peer-1"]);
    expect(observation.primary.active).toEqual(["checkpoint"]);
    expect(observation.sessionsWithActive).toBe(2);
  });
});
