import { applyParams } from "../function/file-resolver.ts";
import { functionSessionState } from "../function/session-state.ts";
import { functionRuntime } from "../function/runtime-state.ts";
import { ArtifactStore } from "../function/artifact-store.ts";
import { evaluateGateAndTransitions } from "../function/phase-machine.ts";
import type { CondEnv } from "../function/conditions.ts";
import { buildFunctionBlock, buildActiveArtifactBlock, buildAvailableFunctionsBlock } from "../prompt/builder.ts";
import { buildMemoryContext, wantsMemorySummaries } from "../memory/context.ts";
import { MemoryStore } from "../memory/store.ts";
import { buildComputerContext } from "../computer/context.ts";
import { buildBrowseContext } from "../browse/context.ts";
import { COMPUTER_TOOL_NAMES, decideComputerToolGrant } from "../loader/computer-grants.ts";
import { BROWSE_TOOL_NAMES, decideBrowseToolGrant } from "../loader/browse-grants.ts";
import { MEMORY_TOOL_NAMES, memoryToolEnabled } from "../memory/tool-policy.ts";
import { buildReminder } from "../prompt/reminder.ts";
import { collectRoleFunctions, createHookContext, applySelfDeactivation } from "./context.ts";
import { createSubLogger } from "../logger.ts";
import { logEvent, withLogScope } from "../log/index.ts";
import type { ResolvedFunction } from "../types.ts";
import type { HookState } from "./state.ts";
import type { HookDeps } from "./deps.ts";
import { buildGraphWorkerRolePrompt, findGraphWorkerRole } from "../prompt/graph-worker.ts";

const log = createSubLogger("hook-sys-xform");

type TransformInput = { sessionID?: string; agent?: string };
type TransformOutput = { system: string[] };
type TransformPhase = "before" | "after";

async function runTransformHooks(
  input: TransformInput,
  output: TransformOutput,
  state: HookState,
  deps: HookDeps,
  sid: string,
  phase: TransformPhase,
): Promise<void> {
  const contextFor = (hookName: string, logName: string) =>
    createHookContext(state, {
      hookName,
      logName,
      sessionID: sid,
      agent: input.agent,
      includeAgent: true,
    });
  if (phase === "before") {
    await deps.builtInHooks?.runHooks(
      "system.transform",
      "before",
      () => contextFor("[builtin.before]", "hook:builtin-before"),
      { system: output.system },
      deps.builtinConfig ?? {},
    );
    await deps.customHooks.runHooks(
      "system.transform",
      "before",
      () => contextFor("[custom.before]", "hook:custom-before"),
      { system: output.system },
    );
    return;
  }
  await deps.customHooks.runHooks(
    "system.transform",
    "after",
    () => contextFor("[custom.after]", "hook:custom-after"),
    { system: output.system },
  );
  await deps.builtInHooks?.runHooks(
    "system.transform",
    "after",
    () => contextFor("[builtin.after]", "hook:builtin-after"),
    { system: output.system },
    deps.builtinConfig ?? {},
  );
}

function replaceGraphWorkerPrompt(
  input: TransformInput,
  output: TransformOutput,
  state: HookState,
  deps: HookDeps,
  sid: string,
): void {
  const agentId = input.agent ?? state.sessionAgentRegistry.get(sid);
  const role = agentId === undefined ? undefined : findGraphWorkerRole([...deps.roleMap.values()], agentId);
  if (role === undefined) return;
  const workerPrompt = buildGraphWorkerRolePrompt(role);
  const prompts = [...new Set([role.prompt, workerPrompt])].filter(Boolean).sort((a, b) => b.length - a.length);
  if (prompts.length === 0) return;
  // Match the longer form first: either prompt can contain the other as a prefix.
  const pattern = new RegExp(prompts.map(prompt => prompt.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|"), "g");
  let injected = false;
  // The shared system-transform interface keeps this array; the host entry owns
  // how host context and the role prompt are combined.
  for (let index = 0; index < output.system.length; index += 1) {
    output.system[index] = output.system[index].replace(pattern, () => {
      const replacement = injected ? "" : workerPrompt;
      injected = true;
      return replacement;
    });
  }
  if (!injected && workerPrompt) output.system.push(workerPrompt);
}

function injectPendingCorrection(
  sid: string,
  output: TransformOutput,
  state: HookState,
): void {
  const correction = state.pendingCorrections.get(sid);
  if (!correction) return;
  output.system.push(correction);
  state.pendingCorrections.delete(sid);
  log.debug("guardrail correction injected", { sessionID: sid });
}

function injectAvailableFunctionsBlock(agentId: string | undefined, output: TransformOutput, deps: HookDeps): void {
  if (!agentId) return;
  const agentFunctions = deps.roleFunctionsMap.get(agentId);
  if (!agentFunctions || agentFunctions.length === 0) return;
  const availBlock = buildAvailableFunctionsBlock(agentFunctions);
  if (availBlock) output.system.push(availBlock);
}

function injectToolContextBlocks(
  agentId: string | undefined,
  output: TransformOutput,
  deps: HookDeps,
  sid: string,
): void {
  const available = new Set(deps.availableTools?.(sid) ?? []);
  const familyRoles = [...deps.roleMap.values()];
  const computerTools = COMPUTER_TOOL_NAMES.filter(name => available.has(name) &&
    decideComputerToolGrant({ toolName: name, roleId: agentId, roles: familyRoles }).granted);
  const computerBlock = buildComputerContext({ tools: computerTools });
  if (computerBlock) output.system.push(computerBlock);

  // The browse workflow block, from the same two restrictions: the tool must be
  // registered on this host (the gate let it through) and the acting role's
  // tools: map must grant it. With no browse tool registered the block is "",
  // so a host that does not offer the family injects nothing.
  const browseTools = BROWSE_TOOL_NAMES.filter(name => available.has(name) &&
    decideBrowseToolGrant({ toolName: name, roleId: agentId, roles: familyRoles }).granted);
  const browseBlock = buildBrowseContext({ tools: browseTools });
  if (browseBlock) output.system.push(browseBlock);
}

function buildRoleMemoryBlock(
  agentId: string | undefined,
  deps: HookDeps,
  sid: string,
): string {
  if (!agentId) return "";
  const role = findGraphWorkerRole([...deps.roleMap.values()], agentId);
  if (!role) return "";
  const available = deps.availableTools ? new Set(deps.availableTools(sid)) : undefined;
  const tools = MEMORY_TOOL_NAMES.filter((name) =>
    memoryToolEnabled(name, role.config.tools) && (available === undefined || available.has(name)));
  const options = { roleId: agentId, config: role.config.memory, tools };
  if (!wantsMemorySummaries(role.config.memory, tools)) return buildMemoryContext(options);
  let owned: MemoryStore | undefined;
  try {
    const store = deps.memoryStoreProvider?.() ?? (owned = MemoryStore.open(deps.dir));
    return buildMemoryContext({ ...options, store });
  } catch (err) {
    withLogScope({ sessionId: sid }, () =>
      logEvent("sys-xform.memory-inject-failed", { error: String(err) }));
    return buildMemoryContext(options);
  } finally {
    owned?.close();
  }
}

function collectActiveFunctionDefinitions(
  sid: string,
  activeNames: ReadonlySet<string>,
  allFunctions: ResolvedFunction[],
): ResolvedFunction[] {
  const seen = new Set<string>();
  const activeFunctions: ResolvedFunction[] = [];
  for (const fn of allFunctions) {
    if (!activeNames.has(fn.name) || seen.has(fn.name)) continue;
    const call = functionSessionState.getCall(sid, fn.name);
    if (call && fn.params && Object.keys(call.args).length > 0) {
      activeFunctions.push({ ...fn, content: applyParams(fn, call) });
    } else {
      activeFunctions.push(fn);
    }
    seen.add(fn.name);
  }
  return activeFunctions;
}

function advanceFunctionKernel(
  state: HookState,
  deps: HookDeps,
  sid: string,
  activeFunctions: ResolvedFunction[],
  allFunctions: ResolvedFunction[],
): ArtifactStore {
  const runtimeStates = functionRuntime.all(sid);
  const userMessagedThisTurn = state.userMessagedSessions.has(sid);
  state.userMessagedSessions.delete(sid);
  for (const [, st] of runtimeStates) {
    st.currentTurn += 1;
  }
  const artifacts = new ArtifactStore(deps.dir);
  for (const fn of activeFunctions) {
    const st = functionRuntime.get(sid, fn.name);
    if (!st) continue;
    const env: CondEnv = {
      sessionID: sid,
      fnName: fn.name,
      state: st,
      artifacts,
      requiredEvidence: fn.requires_evidence ?? [],
      userMessagedThisTurn,
      workspaceDir: deps.dir,
    };
    const tr = evaluateGateAndTransitions(fn, env);
    // Transitions apply immediately in function order; later functions in this
    // loop observe the active set updated by earlier ones.
    for (const name of tr.activate) {
      const wasActive = functionSessionState.isActive(sid, name);
      functionSessionState.activate(sid, [name]);
      const resolved = allFunctions.find((f) => f.name === name);
      const st2 = functionRuntime.init(sid, name, resolved?.state_schema_version ?? 1);
      if (!wasActive) st2.activatedAtTurn = st2.currentTurn;
    }
    applySelfDeactivation(functionSessionState, sid, fn.name, tr.deactivate);
  }
  functionRuntime.markDirty();
  return artifacts;
}

function guardAndSortFunctions(
  sid: string,
  output: TransformOutput,
  activeFunctions: ResolvedFunction[],
): ResolvedFunction[] {
  const activeSet = functionSessionState.getActive(sid);
  const guarded: ResolvedFunction[] = [];
  for (const fn of activeFunctions) {
    const missing = (fn.requires ?? []).filter((d) => !activeSet.has(d));
    if (missing.length > 0) {
      output.system.push(buildReminder({
        fields: [
          { label: "fn", value: fn.name },
          { label: "requires", value: missing.map((m) => `'${m}'`).join(", ") },
        ],
        action: "activate required functions first",
        compact: true,
      }));
      continue;
    }
    guarded.push(fn);
  }
  guarded.sort((a, b) => (a.priority ?? 50) - (b.priority ?? 50));
  return guarded;
}

function injectFunctionBlocks(
  sid: string,
  output: TransformOutput,
  guarded: ResolvedFunction[],
  artifacts: ArtifactStore,
): void {
  output.system.push(buildFunctionBlock(guarded));
  for (const fn of guarded) {
    if (!fn.consumes) continue;
    const content = artifacts.read(sid, fn.consumes);
    if (content) output.system.push(buildActiveArtifactBlock(fn.consumes, content));
  }
}

function logAugmented(output: TransformOutput, addedFunctions: number): void {
  const totalChars = output.system.reduce((sum, s) => sum + s.length, 0);
  log.debug("System prompt augmented", { totalChars, addedFunctions });
}

export async function handleSystemTransform(
  input: TransformInput,
  output: TransformOutput,
  state: HookState,
  deps: HookDeps,
): Promise<void> {
  if (!input.sessionID) return;
  const sid: string = input.sessionID;
  if (deps.isGraphWorker?.(sid)) {
    // Current contract: graph worker turns only swap in the worker-role prompt
    // and skip hook phases, pending corrections and tool/memory/function
    // augmentation. Whether that narrower worker surface is the intended
    // policy still needs owner confirmation (recorded in phase notes).
    replaceGraphWorkerPrompt(input, output, state, deps, sid);
    return;
  }

  await runTransformHooks(input, output, state, deps, sid, "before");
  injectPendingCorrection(sid, output, state);

  const agentId = input.agent ?? state.sessionAgentRegistry.get(sid);
  injectAvailableFunctionsBlock(agentId, output, deps);
  injectToolContextBlocks(agentId, output, deps, sid);
  const memoryBlock = buildRoleMemoryBlock(agentId, deps, sid);
  if (memoryBlock) output.system.push(memoryBlock);

  const activeNames = functionSessionState.getActive(sid);
  if (activeNames.size === 0) {
    logAugmented(output, 0);
    await runTransformHooks(input, output, state, deps, sid, "after");
    return;
  }

  const allFunctions = collectRoleFunctions(deps.roleFunctionsMap, agentId);
  const activeFunctions = collectActiveFunctionDefinitions(sid, activeNames, allFunctions);
  const artifacts = advanceFunctionKernel(state, deps, sid, activeFunctions, allFunctions);
  const guarded = guardAndSortFunctions(sid, output, activeFunctions);
  if (guarded.length === 0) {
    logAugmented(output, 0);
    await runTransformHooks(input, output, state, deps, sid, "after");
    return;
  }

  injectFunctionBlocks(sid, output, guarded, artifacts);
  logAugmented(output, guarded.length);
  await runTransformHooks(input, output, state, deps, sid, "after");
}
