/**
 * OpencodeAgentRegistrar — IAgentRegistrar adapter for the opencode platform.
 *
 * Writes agent definition files to `~/.claude/agents/` as markdown files
 * tagged with the rolebox marker comment. This is the same file-writing
 * behavior the sync module previously implemented directly.
 *
 * Does NOT import from `@opencode-ai/plugin` or `@opencode-ai/sdk`.
 *
 * @module
 */

import path from "node:path";
import {
  writeFileSync,
  readFileSync,
  mkdirSync,
  readdirSync,
  unlinkSync,
} from "node:fs";
import { dump as dumpYaml } from "js-yaml";
import type { IAgentRegistrar } from "../../ports/agent-registrar.ts";
import type { AgentDefinition } from "../../types.ts";
import { ROLEBOX_AGENT_MARKER } from "../../../constants.ts";
import { agentsDir } from "../../../utils/paths.ts";
import { createSubLogger, formatError } from "../../../logger.ts";

const log = createSubLogger("sync");

/** A sync result: the IDs that were successfully added, removed and left unchanged. */
export interface OpencodeAgentSyncResult {
  added: string[];
  removed: string[];
  unchanged: string[];
}

export type OpencodeAgentRegistrarOperation =
  | "prepare-directory"
  | "read-directory"
  | "read"
  | "write"
  | "remove";

/** One filesystem operation the registrar could not complete. */
export interface OpencodeAgentRegistrarFailure {
  readonly operation: OpencodeAgentRegistrarOperation;
  readonly agentId?: string;
  readonly path: string;
  readonly message: string;
}

/**
 * Raised when one or more agent-file operations fail. `failures` carries every
 * failed operation; a `sync()` failure also carries the partial `result` that
 * contains ONLY the operations that actually succeeded.
 */
export class OpencodeAgentRegistrarError extends Error {
  readonly failures: readonly OpencodeAgentRegistrarFailure[];
  readonly result?: OpencodeAgentSyncResult;

  constructor(
    failures: readonly OpencodeAgentRegistrarFailure[],
    result?: OpencodeAgentSyncResult,
  ) {
    super(describeFailures(failures));
    this.name = "OpencodeAgentRegistrarError";
    this.failures = failures;
    if (result !== undefined) this.result = result;
  }
}

function describeFailures(failures: readonly OpencodeAgentRegistrarFailure[]): string {
  const details = failures
    .map((failure) => {
      const subject = failure.agentId === undefined ? failure.path : `${failure.agentId} (${failure.path})`;
      return `${failure.operation} ${subject}: ${failure.message}`;
    })
    .join("; ");
  return `opencode agent registrar failed for ${String(failures.length)} operation(s): ${details}`;
}

function failureOf(
  operation: OpencodeAgentRegistrarOperation,
  filePath: string,
  error: unknown,
  agentId?: string,
): OpencodeAgentRegistrarFailure {
  return {
    operation,
    ...(agentId === undefined ? {} : { agentId }),
    path: filePath,
    message: formatError(error).message,
  };
}

function isErrnoCode(error: unknown, code: string): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    (error as { code?: unknown }).code === code
  );
}

/**
 * Serialize an AgentDefinition into the markdown file content expected by
 * opencode agent file discovery (oh-my-openagent reads `~/.claude/agents/*.md`).
 *
 * The frontmatter is generated through js-yaml so a name/description/model
 * containing colons, newlines, quotes or `---` stays a scalar value instead of
 * breaking or injecting into the YAML document. The frontmatter MUST start on
 * line 1, so the rolebox marker lives in the markdown body right after it.
 */
function serializeAgentFile(agent: AgentDefinition): string {
  const frontmatter: Record<string, string> = {
    name: agent.name,
    description: agent.description,
  };
  if (agent.mode) frontmatter.mode = agent.mode;
  if (agent.model) frontmatter.model = agent.model;
  const yaml = dumpYaml(frontmatter, { lineWidth: -1, noRefs: true }).trimEnd();
  return `---\n${yaml}\n---\n\n${ROLEBOX_AGENT_MARKER}\n\n${agent.systemPrompt}`;
}

function sortResult(result: OpencodeAgentSyncResult): OpencodeAgentSyncResult {
  result.added.sort();
  result.removed.sort();
  result.unchanged.sort();
  return result;
}

/**
 * IAgentRegistrar implementation for the opencode platform.
 *
 * Writes agent definitions to `~/.claude/agents/{id}.md`. Uses the
 * ROLEBOX_AGENT_MARKER comment to identify files managed by rolebox,
 * allowing stale files to be cleaned up on subsequent syncs.
 */
export class OpencodeAgentRegistrar implements IAgentRegistrar {
  private readonly agentsDirPath: string;

  constructor(agentsDirOverride?: string) {
    this.agentsDirPath = agentsDirOverride ?? agentsDir();
  }

  async register(agentDefs: AgentDefinition[]): Promise<void> {
    this.ensureDirectoryOrThrow();
    const failures: OpencodeAgentRegistrarFailure[] = [];
    for (const agent of agentDefs) {
      const filePath = this.agentPath(agent.id);
      const content = serializeAgentFile(agent);
      try {
        writeFileSync(filePath, content, "utf-8");
      } catch (err) {
        failures.push(failureOf("write", filePath, err, agent.id));
      }
    }
    if (failures.length > 0) throw new OpencodeAgentRegistrarError(failures);
  }

  async unregister(agentIds: string[]): Promise<void> {
    const failures: OpencodeAgentRegistrarFailure[] = [];
    for (const id of agentIds) {
      const filePath = this.agentPath(id);
      let text: string;
      try {
        text = readFileSync(filePath, "utf-8");
      } catch (err) {
        // A missing agent file is already unregistered; anything else is a real failure.
        if (isErrnoCode(err, "ENOENT") || isErrnoCode(err, "ENOTDIR")) continue;
        failures.push(failureOf("read", filePath, err, id));
        continue;
      }
      if (!text.includes(ROLEBOX_AGENT_MARKER)) continue;
      try {
        unlinkSync(filePath);
      } catch (err) {
        if (isErrnoCode(err, "ENOENT")) continue;
        failures.push(failureOf("remove", filePath, err, id));
      }
    }
    if (failures.length > 0) throw new OpencodeAgentRegistrarError(failures);
  }

  async sync(agentDefs: AgentDefinition[]): Promise<OpencodeAgentSyncResult> {
    this.ensureDirectoryOrThrow();

    const failures: OpencodeAgentRegistrarFailure[] = [];
    const newDefs = new Map(agentDefs.map((def) => [def.id, def]));
    const added: string[] = [];
    const removed: string[] = [];
    const unchanged: string[] = [];
    const existing = new Map<string, string>();
    const unreadableIds = new Set<string>();

    let entries: string[];
    try {
      entries = readdirSync(this.agentsDirPath);
    } catch (err) {
      throw new OpencodeAgentRegistrarError([
        failureOf("read-directory", this.agentsDirPath, err),
      ]);
    }

    // Scan existing rolebox-managed files deterministically.
    for (const file of [...entries].sort()) {
      if (!file.endsWith(".md")) continue;
      const id = file.slice(0, -3);
      const filePath = path.join(this.agentsDirPath, file);
      let text: string;
      try {
        text = readFileSync(filePath, "utf-8");
      } catch (err) {
        if (isErrnoCode(err, "ENOENT")) continue;
        unreadableIds.add(id);
        failures.push(failureOf("read", filePath, err, id));
        continue;
      }
      if (text.includes(ROLEBOX_AGENT_MARKER)) existing.set(id, text);
    }

    const pendingWrites: AgentDefinition[] = [];
    for (const id of [...existing.keys()].sort()) {
      const newDef = newDefs.get(id);
      const filePath = this.agentPath(id);
      if (!newDef) {
        try {
          unlinkSync(filePath);
          removed.push(id);
        } catch (err) {
          if (isErrnoCode(err, "ENOENT")) continue;
          failures.push(failureOf("remove", filePath, err, id));
        }
        continue;
      }
      if (existing.get(id) === serializeAgentFile(newDef)) {
        unchanged.push(id);
      } else {
        pendingWrites.push(newDef);
      }
    }

    const scheduled = new Set(pendingWrites.map((def) => def.id));
    for (const def of agentDefs) {
      if (existing.has(def.id) || unreadableIds.has(def.id) || scheduled.has(def.id)) continue;
      scheduled.add(def.id);
      pendingWrites.push(def);
    }

    for (const def of pendingWrites) {
      const filePath = this.agentPath(def.id);
      try {
        writeFileSync(filePath, serializeAgentFile(def), "utf-8");
        added.push(def.id);
      } catch (err) {
        failures.push(failureOf("write", filePath, err, def.id));
      }
    }

    const result = sortResult({ added, removed, unchanged });
    if (failures.length > 0) throw new OpencodeAgentRegistrarError(failures, result);
    return result;
  }

  async list(): Promise<string[]> {
    try {
      mkdirSync(this.agentsDirPath, { recursive: true });
    } catch (err) {
      log.warn("Failed to create agent directory for listing", {
        dir: this.agentsDirPath,
        error: formatError(err),
      });
    }
    const result: string[] = [];
    try {
      const entries = readdirSync(this.agentsDirPath);
      for (const file of [...entries].sort()) {
        if (!file.endsWith(".md")) continue;
        const filePath = path.join(this.agentsDirPath, file);
        try {
          const text = readFileSync(filePath, "utf-8");
          if (text.includes(ROLEBOX_AGENT_MARKER)) {
            result.push(file.slice(0, -3));
          }
        } catch {
          // Skip unreadable files.
        }
      }
    } catch (err) {
      if (!isErrnoCode(err, "ENOENT")) {
        log.warn("Failed to read agents directory", {
          dir: this.agentsDirPath,
          error: formatError(err),
        });
      }
    }
    return result.sort();
  }

  private ensureDirectoryOrThrow(): void {
    try {
      mkdirSync(this.agentsDirPath, { recursive: true });
    } catch (err) {
      throw new OpencodeAgentRegistrarError([
        failureOf("prepare-directory", this.agentsDirPath, err),
      ]);
    }
  }

  private agentPath(agentId: string): string {
    return path.join(this.agentsDirPath, `${agentId}.md`);
  }
}
