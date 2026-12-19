/**
 * Pi memory query scout tests — the optional bounded LLM query scout in
 * `src/platform/adapters/pi/memory/memory-runtime.ts` using a fake Pi
 * extension context (`modelRegistry.streamSimple` / `complete`). No real
 * model call is made.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createPiMemoryRuntime,
  type PiMemoryRuntimeOptions,
} from "../../../../../src/platform/adapters/pi/memory/memory-runtime.ts";
import { MemoryStore } from "../../../../../src/memory/store.ts";
import type { ResolvedRole } from "../../../../../src/types.ts";

const SESSION = "session-scout";
const PROMPT = "deployment migration";
const MEMORY_TOOLS = [
  "memory_read",
  "memory_recall",
  "memory_list",
  "memory_write",
  "memory_update",
];

function makeRole(id: string, overrides?: Partial<ResolvedRole>): ResolvedRole {
  return {
    id,
    config: { name: id, description: id, prompt: id },
    prompt: id,
    skills: [],
    functions: [],
    references: [],
    subagents: [],
    ...overrides,
  };
}

async function* textChunks(text: string): AsyncIterable<unknown> {
  yield { type: "start", partial: { content: [] } };
  yield { type: "text_delta", contentIndex: 0, delta: text, partial: { content: [] } };
  yield {
    type: "done",
    reason: "stop",
    message: { content: [{ type: "text", text }], stopReason: "stop" },
  };
}

async function* errorChunks(): AsyncIterable<unknown> {
  yield { type: "error", reason: "error", error: { stopReason: "error", content: [] } };
}

function fenced(queries: readonly string[]): string {
  return "```json\n" + JSON.stringify({ queries }) + "\n```";
}

interface FakeCall {
  model: unknown;
  context: Record<string, unknown>;
  options: Record<string, unknown>;
}

function fakeStreamCtx(response: string | (() => AsyncIterable<unknown>)) {
  const calls: FakeCall[] = [];
  const model = { provider: "example-provider", id: "example-model" };
  const modelRegistry = {
    streamSimple(
      modelArg: unknown,
      context: Record<string, unknown>,
      options: Record<string, unknown>,
    ) {
      calls.push({ model: modelArg, context, options });
      return typeof response === "string" ? textChunks(response) : response();
    },
  };
  return {
    calls,
    ctx: {
      model,
      modelRegistry,
      sessionManager: { getEntries: () => [] },
    },
  };
}

function fakeCompleteCtx(response: unknown) {
  const calls: FakeCall[] = [];
  const model = { provider: "example-provider", id: "example-model" };
  const modelRegistry = {
    async complete(
      modelArg: unknown,
      context: Record<string, unknown>,
      options: Record<string, unknown>,
    ) {
      calls.push({ model: modelArg, context, options });
      if (response instanceof Error) throw response;
      return response;
    },
  };
  return {
    calls,
    ctx: {
      model,
      modelRegistry,
      sessionManager: { getEntries: () => [] },
    },
  };
}

describe("Pi memory query scout", () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "rolebox-pi-memory-scout-"));
  });
  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(root, { recursive: true, force: true });
  });

  function seed(overrides: {
    title?: string;
    content?: string;
    tags?: string[];
    relevance?: "high" | "medium" | "low";
  } = {}): string {
    const store = MemoryStore.open(root);
    try {
      return store.write({
        scope: "workspace",
        role_id: "shared",
        category: "fact",
        title: overrides.title ?? "Misc note",
        content: overrides.content ?? "Unrelated workspace content.",
        tags: overrides.tags ?? [],
        relevance: overrides.relevance ?? "medium",
        session_id: "seed-session",
        source_sessions: ["seed-session"],
      });
    } finally {
      store.close();
    }
  }

  function seedLarge(): void {
    for (let index = 0; index < 20; index += 1) {
      seed({
        title: `Misc note ${index}`,
        content: `Unrelated workspace content number ${index}.`,
      });
    }
  }

  function fixture(overrides: {
    roles?: ResolvedRole[];
    runtime?: Partial<PiMemoryRuntimeOptions>;
  } = {}) {
    const roles = overrides.roles ?? [makeRole("role-a")];
    const runtime = createPiMemoryRuntime({
      roles: () => roles,
      workspace: () => root,
      availableTools: () => MEMORY_TOOLS,
      ...overrides.runtime,
    });
    return {
      roles,
      runtime,
      async turn(ctx: Record<string, unknown> | undefined, prompt = PROMPT, roleId = "role-a") {
        return runtime.renderTurn({
          sessionId: SESSION,
          agentId: roleId,
          ctx,
          event: { type: "before_agent_start", messageType: "user", prompt },
        });
      },
    };
  }

  it("does not call the model in auto mode when workspace memory is small", async () => {
    const f = fixture();
    seed({ title: "Deployment migration", content: "Deterministic content." });
    const { calls, ctx } = fakeStreamCtx(fenced(["rollout gate"]));

    const result = await f.turn(ctx);

    expect(calls).toHaveLength(0);
    expect(result.recall).toContain("Deterministic content.");
  });

  it("calls the model in auto mode with large memory and no deterministic hits", async () => {
    const f = fixture();
    seedLarge();
    const scoutEntry = seed({
      title: "Rollout gate",
      content: "Check the rollout gate before the release.",
      relevance: "high",
    });
    const { calls, ctx } = fakeStreamCtx(fenced(["release notes", "rollout"]));

    const result = await f.turn(ctx);

    expect(calls).toHaveLength(1);
    expect(calls[0]!.model).toEqual({ provider: "example-provider", id: "example-model" });
    expect(calls[0]!.options.maxTokens).toBe(600);
    expect(calls[0]!.options.temperature).toBe(0);
    expect(calls[0]!.options.sessionId).toBe(SESSION);
    expect(calls[0]!.options.signal).toBeInstanceOf(AbortSignal);
    expect(String(calls[0]!.context.systemPrompt)).toContain("JSON");
    const messages = calls[0]!.context.messages as Array<{ content: Array<{ text?: string }> }>;
    expect(messages[0]!.content[0]!.text).toBe(PROMPT);
    expect(result.recall).toContain("## Relevant memory");
    expect(result.recall).toContain(scoutEntry);
    expect(result.recall).toContain("Check the rollout gate before the release.");
  });

  it("does not call the model in auto mode with two deterministic hits", async () => {
    const f = fixture();
    seedLarge();
    seed({ title: "Deployment migration one", content: "Deployment migration notes." });
    seed({ title: "Deployment migration two", content: "Deployment migration notes again." });
    const { calls, ctx } = fakeStreamCtx(fenced(["release notes"]));

    const result = await f.turn(ctx);

    expect(calls).toHaveLength(0);
    expect(result.recall).toContain("Deployment migration notes.");
  });

  it("does not count session-focus entries as strong deterministic hits", async () => {
    const f = fixture();
    seedLarge();
    seed({ title: "Focus", content: "Deployment migration focus.", tags: ["session-focus"] });
    const { calls, ctx } = fakeStreamCtx(fenced(["release notes"]));

    await f.turn(ctx);

    expect(calls).toHaveLength(1);
  });

  it("scouts in always mode even with small memory and never in deterministic mode", async () => {
    const always = fixture({
      roles: [makeRole("role-a", {
        config: { name: "role-a", description: "a", prompt: "a", memory: { recall_mode: "always" } },
      })],
    });
    seed({ title: "Rollout gate", content: "Check the rollout gate.", relevance: "high" });
    const first = fakeStreamCtx(fenced(["rollout gate"]));
    const alwaysResult = await always.turn(first.ctx);
    expect(first.calls).toHaveLength(1);
    expect(alwaysResult.recall).toContain("Check the rollout gate.");

    const deterministic = fixture({
      roles: [makeRole("role-a", {
        config: {
          name: "role-a",
          description: "a",
          prompt: "a",
          memory: { recall_mode: "deterministic" },
        },
      })],
    });
    seedLarge();
    const second = fakeStreamCtx(fenced(["release notes"]));
    await deterministic.turn(second.ctx);
    expect(second.calls).toHaveLength(0);
  });

  it("skips the scout for recall: false, workers and short prompts", async () => {
    const optedOut = fixture({
      roles: [makeRole("role-a", {
        config: { name: "role-a", description: "a", prompt: "a", memory: { recall: false } },
      })],
    });
    seedLarge();
    const a = fakeStreamCtx(fenced(["release notes"]));
    expect((await optedOut.turn(a.ctx)).recall).toBe("");
    expect(a.calls).toHaveLength(0);

    const worker = fixture({ runtime: { isWorker: () => true } });
    seedLarge();
    const b = fakeStreamCtx(fenced(["release notes"]));
    await worker.turn(b.ctx);
    expect(b.calls).toHaveLength(0);

    const short = fixture();
    seedLarge();
    const c = fakeStreamCtx(fenced(["release notes"]));
    await short.turn(c.ctx, "fix");
    expect(c.calls).toHaveLength(0);
  });

  it("keeps deterministic recall when the host has no model-call seam", async () => {
    const f = fixture({ runtime: { maxEntries: 1 } });
    seed({ title: "Deployment migration", content: "Deterministic content." });
    const ctx = { sessionManager: { getEntries: () => [] } };
    const result = await f.turn(ctx);
    expect(result.recall).toContain("Deterministic content.");
  });

  it("times out under a hard deadline even when the provider ignores abort", async () => {
    const f = fixture({
      roles: [makeRole("role-a", {
        config: { name: "role-a", description: "a", prompt: "a", memory: { recall_mode: "always" } },
      })],
      runtime: { scoutTimeoutMs: 25 },
    });
    seed({ title: "Deployment migration", content: "Deterministic content." });
    let returned = false;
    const { calls, ctx } = fakeStreamCtx(() => ({
      [Symbol.asyncIterator]() {
        return {
          next: () => new Promise<IteratorResult<unknown>>(() => {}),
          return: async () => {
            returned = true;
            return { done: true as const, value: undefined };
          },
        };
      },
    }));

    const started = Date.now();
    const result = await f.turn(ctx);

    expect(Date.now() - started).toBeLessThan(1000);
    expect(calls).toHaveLength(1);
    expect(returned).toBe(true);
    expect(result.recall).toContain("Deterministic content.");
  });

  it("handles stream errors, invalid JSON and empty query lists fail-open", async () => {
    const f = fixture({
      roles: [makeRole("role-a", {
        config: { name: "role-a", description: "a", prompt: "a", memory: { recall_mode: "always" } },
      })],
    });
    seed({ title: "Deployment migration", content: "Deterministic content." });

    const errored = fakeStreamCtx(errorChunks);
    const first = await f.turn(errored.ctx);
    expect(errored.calls).toHaveLength(1);
    expect(first.recall).toContain("Deterministic content.");

    const invalid = fixture({
      roles: [makeRole("role-a", {
        config: { name: "role-a", description: "a", prompt: "a", memory: { recall_mode: "always" } },
      })],
    });
    const invalidCtx = fakeStreamCtx("not json at all");
    expect((await invalid.turn(invalidCtx.ctx)).recall).toContain("Deterministic content.");

    const empty = fixture({
      roles: [makeRole("role-a", {
        config: { name: "role-a", description: "a", prompt: "a", memory: { recall_mode: "always" } },
      })],
    });
    const emptyCtx = fakeStreamCtx('{"queries":[]}');
    expect((await empty.turn(emptyCtx.ctx)).recall).toContain("Deterministic content.");
  });

  it("uses complete() when streamSimple is unavailable", async () => {
    const f = fixture({
      roles: [makeRole("role-a", {
        config: { name: "role-a", description: "a", prompt: "a", memory: { recall_mode: "always" } },
      })],
    });
    seed({ title: "Rollout gate", content: "Check the rollout gate.", relevance: "high" });
    const { calls, ctx } = fakeCompleteCtx({
      role: "assistant",
      stopReason: "stop",
      content: [{ type: "text", text: fenced(["rollout gate"]) }],
    });

    const result = await f.turn(ctx);

    expect(calls).toHaveLength(1);
    expect(result.recall).toContain("Check the rollout gate.");
  });

  it("accepts block-end stream events structurally", async () => {
    const f = fixture({
      roles: [makeRole("role-a", {
        config: { name: "role-a", description: "a", prompt: "a", memory: { recall_mode: "always" } },
      })],
    });
    seed({ title: "Rollout gate", content: "Check the rollout gate.", relevance: "high" });
    const model = { provider: "example-provider", id: "example-model" };
    const calls: FakeCall[] = [];
    const ctx = {
      model,
      modelRegistry: {
        streamSimple(modelArg: unknown, context: Record<string, unknown>, options: Record<string, unknown>) {
          calls.push({ model: modelArg, context, options });
          return (async function* () {
            yield { type: "block-end", index: 0, block: { type: "text", text: fenced(["rollout gate"]) } };
          })();
        },
      },
    };

    const result = await f.turn(ctx);
    expect(calls).toHaveLength(1);
    expect(result.recall).toContain("Check the rollout gate.");
  });

  it("sanitizes, deduplicates and caps offered queries", async () => {
    const f = fixture({
      roles: [makeRole("role-a", {
        config: { name: "role-a", description: "a", prompt: "a", memory: { recall_mode: "always" } },
      })],
    });
    seed({ title: "Alpha note", content: "alpha content.", relevance: "high" });
    seed({ title: "Beta note", content: "beta content.", relevance: "high" });
    seed({ title: "Gamma note", content: "gamma content.", relevance: "high" });
    seed({ title: "Delta note", content: "delta content.", relevance: "high" });
    const { ctx } = fakeStreamCtx(JSON.stringify({
      queries: ["  Alpha  ", "alpha", "", "beta", "x".repeat(81), "gamma", "delta"],
    }));

    const result = await f.turn(ctx);

    expect(result.recall).toContain("alpha content.");
    expect(result.recall).toContain("beta content.");
    expect(result.recall).toContain("gamma content.");
    expect(result.recall).not.toContain("delta content.");
  });
});
