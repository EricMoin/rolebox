/**
 * DSH simulator host: boots the same minimal core host as a trial worker, mounts
 * the simulator's own provider plugins, optionally activates a rolebox
 * simulated-user role through the real `apply` + `activateRole` path and/or a
 * DSH agent preset, sends one bounded answering instruction, and returns the
 * strict JSON answer batch.
 *
 * This host is deliberately separate from the trial host: it never mounts the
 * ask seam (a simulated user cannot ask questions), never shares the target's
 * activated agent or session, and verifies the route, the active role prompt and
 * the live preset composition before trusting an answer. Every failure is
 * `invalid` (unscored configuration/evidence) or `infra_error` (unscored
 * infrastructure), never a target task failure.
 */

import { createHash, randomUUID } from "node:crypto";
import type { DshPluginContext, DshPluginDisposer } from "../../entries/dsh.ts";
import {
  buildSimulatorInstructionParts,
  parseSimulatorAnswers,
  type BenchmarkSimulatorRequest,
  type BenchmarkSimulatorResponse,
} from "../interaction.ts";
import type {
  BenchmarkInteractionAnswer,
  BenchmarkPresetActivation,
  BenchmarkPresetRef,
  BenchmarkRoleActivation,
} from "../types.ts";
import { requiredPresetModuleNames } from "../preset.ts";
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

interface SimulatorState {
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
  /** Resolved simulator role prompt, verified against the actual system prompt. */
  rolePrompt: string;
  /** What the child proved about its own role activation. */
  activation?: BenchmarkRoleActivation;
  activationProblem?: string;
  /** The single instruction exceeded its size budget. */
  inputTruncated: boolean;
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

function requestFailure(
  status: BenchmarkSimulatorResponse["status"],
  diagnostic: string,
  started: number,
  terminationConfirmed = true,
): BenchmarkSimulatorResponse {
  return { protocolVersion: 1, status, durationMs: Date.now() - started, terminationConfirmed, diagnostic };
}

/**
 * Apply rolebox to the minimal host with the simulator roles directory as the
 * catalog and the requested simulator role as the promoted primary. The model
 * rule is re-checked here too: a conflicting declaration is `invalid`, never a
 * silent route change.
 */
async function activateSimulatorRolebox(
  request: BenchmarkSimulatorRequest,
  context: DshHostContext,
  state: SimulatorState,
): Promise<void> {
  const roleId = request.roleId!;
  const rolesDirectory = request.rolesDirectory!;
  const entry = await import("../../entries/dsh.ts");
  state.rolebox = await entry.apply(
    context as unknown as DshPluginContext,
    entry.Config.parse({ roleboxDir: rolesDirectory, defaultRole: roleId }),
  );
  const role = state.rolebox.stats.resolvedRoles.find((candidate) => candidate.id === roleId);
  if (!role) throw new BenchmarkHostError("invalid", "The simulator role did not resolve.");
  const declared = role.config.model;
  if (declared && declared !== request.model && declared !== `${request.provider}/${request.model}`) {
    throw new BenchmarkHostError("invalid", "The simulator role model conflicts with the simulator's fixed provider/model route.");
  }
  state.rolePrompt = role.prompt.trim();
  if (!state.rolePrompt) throw new BenchmarkHostError("invalid", "The simulator role has no resolved prompt to verify.");
}

/** One isolated answering episode; the caller owns the process. */
export async function executeDshSimulator(request: BenchmarkSimulatorRequest): Promise<BenchmarkSimulatorResponse> {
  const started = Date.now();
  const state: SimulatorState = {
    text: "", timedOut: false, calls: 0, accounted: 0, inputTokens: 0, outputTokens: 0, listeners: [],
    rolePrompt: "", inputTruncated: false,
  };
  let context: DshHostContext | undefined;
  let fibers: Awaited<ReturnType<typeof bootstrapDshHost>>["fibers"] = [];
  let outcome: BenchmarkSimulatorResponse;
  try {
    if ((request.roleId === undefined) !== (request.rolesDirectory === undefined)) {
      throw new BenchmarkHostError("invalid", "The simulator role request is incomplete.");
    }
    if ((request.preset === undefined) !== (request.presetsDirectory === undefined)) {
      throw new BenchmarkHostError("invalid", "The simulator agent preset request is incomplete.");
    }
    // A materialized preset is re-checked before the host exists: a stale or
    // tampered file is an infrastructure fault of this run, an id mismatch is a
    // configuration mismatch.
    const presetDefinition = request.preset !== undefined && request.presetsDirectory !== undefined
      ? await readMaterializedPreset(request.presetsDirectory, request.preset)
      : undefined;
    const instruction = buildSimulatorInstructionParts(request);
    state.inputTruncated = instruction.truncated;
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
      // A simulator plugin that cannot be resolved/loaded/verified means the
      // simulator configuration itself is invalid, not a transient fault.
      throw error instanceof BenchmarkHostError
        ? new BenchmarkHostError("invalid", error.message)
        : error;
    }
    await host.awaitFibers();
    if (!context.llm.listProviders().some(provider => provider.id === request.provider)) {
      throw new BenchmarkHostError("invalid", "The simulator provider route has no registered dsh adapter.");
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
      await activateSimulatorRolebox(request, context, state);
    }
    const preset = state.preset;
    const sessionId = `benchmark-simulator-${randomUUID()}`;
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
        throw new BenchmarkHostError("invalid", "The simulator role could not be activated on the simulator session.");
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
      if (options.sessionId === sessionId && options.purpose === undefined) {
        // The route is fixed for the simulator too: an adapter that changes it
        // invalidates the answer, exactly like the judge.
        const prompt = [options.system ?? "", ...(options.messages ?? [])
          .filter(message => message.role === "system")
          .map(message => textContent(message.content))].filter(Boolean).join("\n");
        const presetProblem = request.preset === undefined ? undefined : presetPromptProblem(request.preset, prompt);
        if (options.provider !== request.provider || options.model !== request.model) {
          state.activationProblem = "The actual simulator request route differs from the fixed simulator provider/model.";
        } else if (request.roleId !== undefined && !prompt.includes(state.rolePrompt)) {
          state.activationProblem = "The actual simulator system prompt does not contain the resolved simulator role prompt.";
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
      content: [{ type: "text", text: instruction.text }],
    });
    try { await bounded(handle.agent.whenIdle(), request.timeoutMs + 1_000); }
    catch { if (state.activationProblem === undefined) state.timedOut = true; }
    if (state.timedOut) {
      outcome = requestFailure("timeout", "The simulator request exceeded its deadline.", started);
    } else if (state.activationProblem !== undefined) {
      outcome = requestFailure("invalid", state.activationProblem, started);
    } else if (request.roleId !== undefined && !state.activation) {
      outcome = requestFailure("invalid", "No verified simulator role request was observed.", started);
    } else if (request.preset !== undefined && !state.presetActivation) {
      outcome = requestFailure("invalid", "No verified simulator preset composition was observed.", started);
    } else if (state.terminal !== "completed") {
      outcome = requestFailure(
        "infra_error",
        `The simulator turn did not complete successfully (${state.terminal ?? "missing terminal event"}).`,
        started,
      );
    } else {
      const parsed = parseSimulatorAnswers(state.text, request.questions);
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
        const answers: BenchmarkInteractionAnswer[] = parsed.answers;
        outcome = {
          protocolVersion: 1,
          status: "completed",
          answers,
          durationMs: Date.now() - started,
          terminationConfirmed: true,
          outputDigest: parsed.outputDigest,
          inputTruncated: state.inputTruncated,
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
        : `Simulator host execution failed. ${error instanceof Error ? error.message : String(error)}`,
      started,
    );
  }
  clearTimeout(state.deadline);
  const teardownFailed = context ? await teardownSimulator(state, context, fibers) : false;
  if (teardownFailed) {
    return requestFailure("infra_error", "The simulator did not confirm host teardown.", started, false);
  }
  return { ...outcome, durationMs: Date.now() - started };
}

async function teardownSimulator(
  state: SimulatorState,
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
