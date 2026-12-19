/**
 * Pi process-session spawn orchestration: prepare the temp system-prompt file
 * and child session, assemble the CLI command/env (including graph-worker
 * grants), hand off to the process runner, and persist the effective prompt
 * beside the transcript once the child is accepted.
 *
 * @module
 */

import { mkdtempSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Logger, ILogObj } from "../../../../logger.ts";
import type { IEventBridge } from "../../../ports/event-bridge.ts";
import type { WorkerChannelGrant } from "../../../../graph/application/worker-channel.ts";
import type { OutcomeDispatchRequest } from "../../../../graph/outcome/dispatch-effects.ts";
import { piWorkerSpawnTools, piWorkerToolAllowed, type PiWorkerToolConfig } from "../tools/worker-tools.ts";
import { resolveSpawnCommand } from "../../../system/spawn-command.ts";
import { buildProcessSystemPrompt } from "../../../../prompt/process-system-prompt.ts";
import { childSessionFile } from "./child-session.ts";
import {
  getSidecarPath,
  writeSystemPrompt,
} from "./sidecar-persister.ts";
import type { PiJsonEvent, ProcessRecord } from "./process-session-types.ts";
import {
  buildSpawnArgs,
  cleanupTempDir,
  resolvePiBinary,
} from "./process-session-helpers.ts";
import { launchPiProcess } from "./process-runner.ts";

export interface SpawnPiProcessInput {
  readonly id: string;
  readonly model: string;
  readonly tools: string[];
  readonly promptText: string;
  readonly record: ProcessRecord;
  readonly agentId?: string;
  readonly systemPrompt?: string;
  readonly log: Logger<ILogObj>;
  readonly eventBridge?: IEventBridge;
  /** Active graph-worker dispatch scope, when this launch is a worker. */
  readonly graphDispatch?: { request?: OutcomeDispatchRequest };
  readonly graphWorkerChannel?: (
    sessionId: string,
    agent?: string,
    config?: PiWorkerToolConfig,
  ) => WorkerChannelGrant;
  readonly graphWorkerToolConfig?: (
    request: OutcomeDispatchRequest | undefined,
    baseline: readonly string[],
  ) => PiWorkerToolConfig;
  readonly processTimeoutMs: number;
  readonly sigkillGraceMs: number;
  /** Receives parsed stdout events for the CURRENT run only. */
  onEvent(event: PiJsonEvent): void;
}

/**
 * Start one Pi child process for `input.record`.
 *
 * The spawned process uses:
 *   pi --mode json -p --session <nativeSessionFile> --model <model>
 *      --tools <tools> --append-system-prompt <tmpfile> "Task: <prompt>"
 */
export async function spawnPiProcessSession(input: SpawnPiProcessInput): Promise<void> {
  const { id, model, tools, promptText, record, agentId, systemPrompt, log } = input;
  // Begin a fresh run generation synchronously, before any await, so async
  // handlers/finalizers from a previous child can never settle or mutate the
  // record once this spawn is requested.
  const runId = record.runId + 1;
  record.runId = runId;
  // Set up the sidecar path before spawning.
  record.sidecarPath = getSidecarPath(id);
  record.exitCode = null;
  record.exited = false;
  record.idleEmitted = false;
  record.abortRequested = false;
  record.stderr = "";
  record.lastActivityEmittedAt = 0;

  // Create a temp directory for this session's artifacts.
  const tmpDir = mkdtempSync(join(tmpdir(), `pi-process-${id.slice(0, 8)}-`));
  const sysPromptPath = join(tmpDir, "system-prompt.txt");

  let launched = false;
  let effectivePrompt = "";
  try {
    // Write the effective system prompt to the temp file (delivered via
    // --append-system-prompt). Falls back to the record's config when no
    // explicit prompt is passed (e.g. reopenForContinuation).
    // If there is no system prompt, an empty file is written.
    const graphDispatch = input.graphDispatch;
    const workerTools = graphDispatch && input.graphWorkerToolConfig?.(graphDispatch.request, tools);
    effectivePrompt = buildProcessSystemPrompt({
      agentConfig: record.agentConfig,
      agentId,
      systemPrompt,
      graphWorkerActive: graphDispatch !== undefined,
      graphDispatchAgent: graphDispatch?.request?.agent,
      workerTools,
      workerToolAllowed: workerTools ? (name) => piWorkerToolAllowed(name, workerTools) : undefined,
      teamMember: record.agentConfig.teamMember === true,
      log,
    });
    await writeFile(sysPromptPath, effectivePrompt, "utf-8");

    // Build CLI arguments (ordering locked by buildSpawnArgs + unit tests).
    const nativeSessionFile = await childSessionFile(process.cwd(), id);
    const args = buildSpawnArgs(model, workerTools ? piWorkerSpawnTools(workerTools) : tools, sysPromptPath, promptText, undefined, nativeSessionFile);

    log.debug("Spawning Pi process", { id, model, toolCount: tools.length, agent: agentId });

    // Seed the child process with its own agent identity so that its dispatch
    // tool (which sees an empty `context.agent` on Pi) can resolve *its* direct
    // children for nested dispatch. Read back in pi-extension.ts at startup.
    const childEnv = { ...process.env };
    if (agentId) {
      childEnv.ROLEBOX_ACTIVE_AGENT = agentId;
    }
    // Team peer children get member-only team tools against the same workspace
    // store and fixed seeded role. Non-team children must not inherit a
    // parent's team marker when a team peer itself spawns a child.
    delete childEnv.ROLEBOX_TEAM_MEMBER;
    delete childEnv.ROLEBOX_TEAM_WORKSPACE;
    if (record.agentConfig.teamMember) {
      childEnv.ROLEBOX_TEAM_MEMBER = "1";
      childEnv.ROLEBOX_TEAM_WORKSPACE = record.agentConfig.teamWorkspace ?? process.cwd();
    }

    // How THIS system starts that binary. An npm-installed pi on Windows is a
    // `pi.cmd` batch shim, which CreateProcess cannot start at all, so the
    // resolved path goes through the shell the system descriptor names
    // (COMSPEC) with every argument quoted for it; every other system — and
    // every non-batch binary — keeps the direct `[executable, ...args]` vector.
    const command = resolveSpawnCommand(resolvePiBinary(), args);
    if (input.graphWorkerChannel && graphDispatch) {
      const grant = input.graphWorkerChannel(id, agentId, workerTools);
      childEnv.ROLEBOX_GRAPH_WORKER_ENDPOINT = grant.endpoint;
      childEnv.ROLEBOX_GRAPH_WORKER_TOKEN = grant.token;
      if (grant.routeFile) childEnv.ROLEBOX_GRAPH_WORKER_ROUTE = grant.routeFile;
      if (workerTools) childEnv.ROLEBOX_GRAPH_WORKER_TOOLS = JSON.stringify(workerTools);
      // NO OS PROFILE IS APPLIED HERE. This path has no host sandbox service to
      // resolve the session's policy, so rolebox no longer wraps the child in a
      // boundary of its own: it spawns the resolved pi binary directly and the
      // child's boundary is whatever the host session gives that process. See
      // docs/graph-outcome-protocol.md, "Worker execution boundary".
    }

    await launchPiProcess({
      id,
      record,
      runId,
      command,
      env: childEnv,
      tmpDir,
      log,
      timeoutMs: input.processTimeoutMs,
      sigkillGraceMs: input.sigkillGraceMs,
      eventBridgeOf: () => input.eventBridge,
      onEvent: (event) => {
        if (record.runId !== runId) {
          log.debug("Ignoring event from superseded Pi run", { id, runId });
          return;
        }
        input.onEvent(event);
      },
    });
    launched = true;
  } catch (error) {
    if (!launched) {
      await cleanupTempDir(tmpDir);
    }
    throw error;
  }

  // Persist the effective system prompt NEXT TO the transcript
  // (`.rolebox/pi-sessions/{id}.systemprompt.txt`) so a completed or
  // failed child's prompt can be inspected after the temp dir is cleaned
  // up on exit. Best-effort; pruned in lockstep with the sidecar by
  // pruneSidecars(). Done only after the child was accepted by the runner:
  // a pre-spawn failure must not leave a persisted prompt behind, and a
  // superseded run must not write a prompt for the newer run.
  if (record.runId === runId && record.proc !== null) {
    void writeSystemPrompt(id, effectivePrompt)
      .then((ok) => {
        if (ok === false) {
          log.warn("Failed to persist Pi session system prompt", { id });
        }
      })
      .catch(() => {});
  }
}
