/**
 * DSH judge host: boots the same minimal core host as a trial worker, mounts
 * the effective judge provider plugins, optionally activates the selected
 * rolebox judge role through the real `apply` + `activateRole` path, sends one
 * bounded grading prompt, and returns a strict structured verdict.
 *
 * A roleless request keeps the original behavior exactly; a roleful request
 * verifies the resolved role, its declared model, the activated session role,
 * the wire route and the actual system prompt before trusting a verdict.
 */

import { createHash, randomUUID } from "node:crypto";
import type { DshPluginContext, DshPluginDisposer } from "../../entries/dsh.ts";
import type {
  BenchmarkJudgeRequest,
  BenchmarkJudgeResponse,
} from "../judge.ts";
import type { BenchmarkJudgeHostActivation, BenchmarkPresetActivation, BenchmarkPresetRef } from "../types.ts";
import { requiredPresetModuleNames } from "../preset.ts";
import { buildJudgeInstruction, parseJudgeText } from "../judge.ts";
import { usageFromCounters } from "../usage.ts";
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
import {
  mountBenchmarkPreset,
  mountBenchmarkPresets,
  presetActivationEvidence,
  presetPromptProblem,
  readMaterializedPreset,
  resolveBenchmarkPreset,
  verifyBenchmarkPresetComposition,
  type AgentPresetRegistryLike,
} from "./dsh-presets.ts";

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
  rolebox?: DshPluginDisposer;
  preset?: BenchmarkPresetRef;
  presetRegistry?: AgentPresetRegistryLike;
  /** What the child proved about its own preset composition. */
  presetActivation?: BenchmarkPresetActivation;
  /** Resolved judge role prompt, verified against the actual system prompt. */
  rolePrompt: string;
  /** What the child proved about its own activation; parent verifies it too. */
  activation?: BenchmarkJudgeHostActivation;
  activationProblem?: string;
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

/**
 * Apply rolebox to the minimal host with the judge roles directory as the role
 * catalog and the requested judge role as the promoted primary. Mirrors the
 * trial worker's activation path; the child re-checks the resolved model so a
 * conflicting declaration is `invalid`, never silently ignored.
 */
async function activateJudgeRolebox(
  request: BenchmarkJudgeRequest,
  context: DshHostContext,
  state: JudgeState,
): Promise<void> {
  const roleId = request.roleId!;
  const rolesDirectory = request.rolesDirectory!;
  const entry = await import("../../entries/dsh.ts");
  state.rolebox = await entry.apply(
    context as unknown as DshPluginContext,
    entry.Config.parse({ roleboxDir: rolesDirectory, defaultRole: roleId }),
  );
  const role = state.rolebox.stats.resolvedRoles.find((candidate) => candidate.id === roleId);
  if (!role) throw new BenchmarkHostError("invalid", "The judge role did not resolve.");
  const declared = role.config.model;
  if (declared && declared !== request.model && declared !== `${request.provider}/${request.model}`) {
    throw new BenchmarkHostError("invalid", "The judge role model conflicts with the judge's fixed provider/model route.");
  }
  state.rolePrompt = role.prompt.trim();
  if (!state.rolePrompt) throw new BenchmarkHostError("invalid", "The judge role has no resolved prompt to verify.");
}

export async function executeDshJudge(request: BenchmarkJudgeRequest): Promise<BenchmarkJudgeResponse> {
  const started = Date.now();
  const state: JudgeState = {
    text: "", timedOut: false, calls: 0, accounted: 0, inputTokens: 0, outputTokens: 0, listeners: [],
    rolePrompt: "",
  };
  let context: DshHostContext | undefined;
  let fibers: Awaited<ReturnType<typeof bootstrapDshHost>>["fibers"] = [];
  let outcome: BenchmarkJudgeResponse;
  try {
    if ((request.preset === undefined) !== (request.presetsDirectory === undefined)) {
      throw new BenchmarkHostError("invalid", "The judge agent preset request is incomplete.");
    }
    const presetDefinition = request.preset !== undefined && request.presetsDirectory !== undefined
      ? await readMaterializedPreset(request.presetsDirectory, request.preset)
      : undefined;
    const host = await bootstrapDshHost({
      workspace: request.workspace,
      ...(request.moduleRoot ? { moduleRoot: request.moduleRoot } : {}),
      ...(request.preset !== undefined ? { presetRuntime: true } : {}),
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
    // The transport refuses an incomplete pair before spawning; a direct caller
    // must not reach rolebox with a partial role request either.
    if ((request.roleId === undefined) !== (request.rolesDirectory === undefined)) {
      throw new BenchmarkHostError("invalid", "The judge role request is incomplete.");
    }
    if (request.preset !== undefined && presetDefinition !== undefined) {
      state.preset = request.preset;
      const registry = await mountBenchmarkPresets(host, {
        default: request.preset.id,
        declarations: [presetDefinition],
      });
      state.presetRegistry = registry;
      await resolveBenchmarkPreset(registry, request.preset.id);
    }
    if (request.roleId !== undefined) {
      await activateJudgeRolebox(request, context, state);
    }
    const preset = state.preset;
    const sessionId = `benchmark-judge-${randomUUID()}`;
    const handle = await context.agents.create({
      sessionId,
      meta: { cwd: request.workspace, ...(preset !== undefined ? { agentPreset: preset.id } : {}) },
      agentOptions: { provider: request.provider, model: request.model },
      setup: async (scope: { tools: { presentAs?(mode: string): void } }) => {
        if (preset !== undefined) await mountBenchmarkPreset(state.presetRegistry!, scope, preset.id);
        scope.tools.presentAs?.("native");
      },
    });
    state.handle = handle;
    if (preset !== undefined && presetDefinition !== undefined) {
      const composition = verifyBenchmarkPresetComposition({
        registry: state.presetRegistry!,
        agent: handle.agent.ctx,
        session: handle.agent.session,
        preset: { id: preset.id, requiredModules: requiredPresetModuleNames(presetDefinition) },
      });
      state.presetActivation = presetActivationEvidence(preset, composition);
    }
    if (request.roleId !== undefined) {
      const rolebox = state.rolebox!;
      const activated = await rolebox.activateRole(request.roleId, sessionId);
      if (!activated.ok || rolebox.getActiveRole(sessionId) !== request.roleId) {
        throw new BenchmarkHostError("invalid", "The judge role could not be activated on the judge session.");
      }
    }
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
      if ((request.roleId !== undefined || request.preset !== undefined)
        && options.sessionId === sessionId && options.purpose === undefined) {
        // The resolved role prompt can arrive as `options.system` or as a
        // system-role message; verify the combined prompt like the trial worker.
        const prompt = [options.system ?? "", ...(options.messages ?? [])
          .filter(message => message.role === "system")
          .map(message => textContent(message.content))].filter(Boolean).join("\n");
        const presetProblem = request.preset === undefined ? undefined : presetPromptProblem(request.preset, prompt);
        if (options.provider !== request.provider || options.model !== request.model) {
          state.activationProblem = "The actual judge request route differs from the fixed judge provider/model.";
        } else if (request.roleId !== undefined && !prompt.includes(state.rolePrompt)) {
          state.activationProblem = "The actual judge system prompt does not contain the resolved judge role prompt.";
        } else if (presetProblem !== undefined) {
          state.activationProblem = presetProblem;
        } else if (request.roleId !== undefined && !state.activation) {
          state.activation = {
            roleId: request.roleId,
            provider: options.provider,
            model: options.model,
            promptDigest: createHash("sha256").update(prompt).digest("hex"),
          };
        }
        if (state.activationProblem) throw new BenchmarkHostError("invalid", state.activationProblem);
      }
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
    catch { if (state.activationProblem === undefined) state.timedOut = true; }
    if (state.timedOut) {
      outcome = requestFailure("timeout", "The judge request exceeded its deadline.", started);
    } else if (state.activationProblem !== undefined) {
      outcome = requestFailure("invalid", state.activationProblem, started);
    } else if (request.roleId !== undefined && !state.activation) {
      outcome = requestFailure("invalid", "No verified judge role request was observed.", started);
    } else if (request.preset !== undefined && !state.presetActivation) {
      outcome = requestFailure("invalid", "No verified judge preset composition was observed.", started);
    } else if (state.terminal !== "completed") {
      outcome = requestFailure("infra_error", `The judge turn did not complete successfully (${state.terminal ?? "missing terminal event"}).`, started);
    } else {
      const parsed = parseJudgeText(state.text);
      if (!parsed.ok) {
        outcome = requestFailure("invalid", parsed.diagnostic, started);
      } else {
        const usage = usageFromCounters({
          calls: state.calls,
          accountedCalls: state.accounted,
          inputTokens: state.inputTokens,
          outputTokens: state.outputTokens,
          costUsd: null,
        });
        outcome = {
          protocolVersion: 1,
          status: "completed",
          verdict: parsed.verdict,
          durationMs: Date.now() - started,
          terminationConfirmed: true,
          outputDigest: parsed.outputDigest,
          usage,
          ...(request.roleId !== undefined && state.activation ? { activation: state.activation } : {}),
          ...(request.preset !== undefined && state.presetActivation ? { presetActivation: state.presetActivation } : {}),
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
  // Rolebox first, exactly like the trial worker: its listeners and tools must
  // be gone before the agents/fibers it observes are disposed.
  try { await state.rolebox?.(); } catch { failed = true; }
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
