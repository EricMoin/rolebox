/**
 * DSH judge host: boots the same minimal core host as a trial worker, mounts
 * the effective judge provider plugins, activates NO role, sends one bounded
 * grading prompt, and returns a strict structured verdict.
 */

import { randomUUID } from "node:crypto";
import type {
  BenchmarkJudgeRequest,
  BenchmarkJudgeResponse,
} from "../judge.ts";
import { buildJudgeInstruction, parseJudgeText } from "../judge.ts";
import {
  BenchmarkHostError,
  bounded,
  bootstrapDshHost,
  loadConfiguredPlugins,
  type DshAgentHandle,
  type DshHostContext,
  type DshStreamChunk,
  type DshStreamOptions,
} from "./dsh-runtime.ts";

interface JudgeState {
  text: string;
  terminal?: string;
  timedOut: boolean;
  calls: number;
  accounted: number;
  inputTokens: number;
  outputTokens: number;
  handle?: DshAgentHandle;
  listeners: Array<() => void>;
  deadline?: ReturnType<typeof setTimeout>;
}

function textContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.flatMap((block: unknown) => {
    if (!block || typeof block !== "object") return [];
    const item = block as Record<string, unknown>;
    return item.type === "text" && typeof item.text === "string" ? [item.text] : [];
  }).join("\n");
}

function count(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

function requestFailure(status: BenchmarkJudgeResponse["status"], diagnostic: string, started: number,
  terminationConfirmed = true): BenchmarkJudgeResponse {
  return { protocolVersion: 1, status, durationMs: Date.now() - started, terminationConfirmed, diagnostic };
}

export async function executeDshJudge(request: BenchmarkJudgeRequest): Promise<BenchmarkJudgeResponse> {
  const started = Date.now();
  const state: JudgeState = {
    text: "", timedOut: false, calls: 0, accounted: 0, inputTokens: 0, outputTokens: 0, listeners: [],
  };
  let context: DshHostContext | undefined;
  let fibers: Awaited<ReturnType<typeof bootstrapDshHost>>["fibers"] = [];
  let outcome: BenchmarkJudgeResponse;
  try {
    const host = await bootstrapDshHost({
      workspace: request.workspace,
      ...(request.moduleRoot ? { moduleRoot: request.moduleRoot } : {}),
      timeoutMs: request.timeoutMs,
    });
    context = host.context;
    fibers = host.fibers;
    try {
      await loadConfiguredPlugins(request.plugins, request.env, host.hostRequire, host.mount);
    } catch (error) {
      // A judge plugin that cannot be resolved/loaded/verified means the judge
      // configuration itself is invalid, not a transient infrastructure fault.
      throw error instanceof BenchmarkHostError
        ? new BenchmarkHostError("invalid", error.message)
        : error;
    }
    await host.awaitFibers();
    if (!context.llm.listProviders().some(provider => provider.id === request.provider)) {
      throw new BenchmarkHostError("invalid", "The judge provider route has no registered dsh adapter.");
    }
    const sessionId = `benchmark-judge-${randomUUID()}`;
    const handle = await context.agents.create({
      sessionId,
      meta: { cwd: request.workspace },
      agentOptions: { provider: request.provider, model: request.model },
    });
    state.handle = handle;
    const session = context.on("session/event", (eventSession, event) => {
      if (eventSession.id !== sessionId) return;
      if (event.type === "assistant/message") {
        const message = event.data.message as { content?: unknown } | undefined;
        state.text = textContent(message?.content);
      }
      if (event.type === "turn/end") {
        const reason = event.data.reason as { kind?: unknown } | undefined;
        state.terminal = typeof reason?.kind === "string" ? reason.kind : "unknown";
      }
    });
    if (session) state.listeners.push(session);
    const stream = context.on("llm/stream", (options, next) => {
      state.calls += 1;
      return (async function* (): AsyncGenerator<DshStreamChunk> {
        let usage: Record<string, unknown> | undefined;
        try {
          for await (const chunk of next()) {
            if (chunk.type === "usage") usage = chunk.usage;
            yield chunk;
          }
        } finally {
          if (usage) {
            const input = count(usage.inputTokens);
            const output = count(usage.outputTokens);
            const cacheRead = usage.cacheReadTokens === undefined ? 0 : count(usage.cacheReadTokens);
            const cacheWrite = usage.cacheWriteTokens === undefined ? 0 : count(usage.cacheWriteTokens);
            if (input !== undefined && output !== undefined && cacheRead !== undefined && cacheWrite !== undefined) {
              state.accounted += 1;
              state.inputTokens += input + cacheRead + cacheWrite;
              state.outputTokens += output;
            }
          }
        }
      })();
    });
    if (stream) state.listeners.push(stream);
    state.deadline = setTimeout(() => {
      state.timedOut = true;
      for (const agent of context!.agents.list()) agent.cancel({ kind: "user" });
    }, request.timeoutMs);
    handle.agent.followup({
      role: "user",
      source: { kind: "user" },
      id: randomUUID(),
      content: [{ type: "text", text: buildJudgeInstruction(request) }],
    });
    try { await bounded(handle.agent.whenIdle(), request.timeoutMs + 1_000); }
    catch { state.timedOut = true; }
    if (state.timedOut) {
      outcome = requestFailure("timeout", "The judge request exceeded its deadline.", started);
    } else if (state.terminal !== "completed") {
      outcome = requestFailure("infra_error", `The judge turn did not complete successfully (${state.terminal ?? "missing terminal event"}).`, started);
    } else {
      const parsed = parseJudgeText(state.text);
      if (!parsed.ok) {
        outcome = requestFailure("invalid", parsed.diagnostic, started);
      } else {
        const usage = state.calls > 0 && state.calls === state.accounted
          ? { inputTokens: state.inputTokens, outputTokens: state.outputTokens, costUsd: null, source: "host" as const }
          : undefined;
        outcome = {
          protocolVersion: 1,
          status: "completed",
          verdict: parsed.verdict,
          durationMs: Date.now() - started,
          terminationConfirmed: true,
          outputDigest: parsed.outputDigest,
          ...(usage ? { usage } : {}),
        };
      }
    }
  } catch (error) {
    const status = error instanceof BenchmarkHostError ? error.status : "infra_error";
    outcome = requestFailure(
      state.timedOut ? "timeout" : status,
      error instanceof BenchmarkHostError
        ? error.message
        : `Judge host execution failed. ${error instanceof Error ? error.message : String(error)}`,
      started,
    );
  }
  clearTimeout(state.deadline);
  const teardownFailed = context ? await teardownJudge(state, context, fibers) : false;
  if (teardownFailed) {
    return requestFailure("infra_error", "The judge did not confirm host teardown.", started, false);
  }
  return { ...outcome, durationMs: Date.now() - started };
}

async function teardownJudge(
  state: JudgeState,
  context: DshHostContext,
  fibers: Awaited<ReturnType<typeof bootstrapDshHost>>["fibers"],
): Promise<boolean> {
  let failed = false;
  try {
    const agents = context.agents.list();
    for (const agent of agents) agent.cancel({ kind: "disposed" });
    await bounded(Promise.all(agents.map(agent => agent.whenIdle())), 1_500);
    if (state.handle) await bounded(state.handle.dispose(), 1_500);
  } catch { failed = true; }
  for (const fiber of [...fibers].reverse()) {
    try { await bounded(Promise.resolve(fiber.dispose()), 1_500); } catch { failed = true; }
  }
  for (const detach of state.listeners.splice(0)) {
    try { detach(); } catch { failed = true; }
  }
  return failed;
}
