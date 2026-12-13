/**
 * Shared fixture for the team runtime suites.
 *
 * `setup` creates an isolated workspace, role set, session double and initial
 * team. Every runtime/directory it creates is tracked so the calling test file
 * can release them with `cleanupTeamRuntimeFixtures`. `gateSecondSessionCreation`
 * holds the second `session.create` call behind a promise so lifecycle-control
 * races can be driven deterministically without duplicating the wrapper.
 */
import { vi } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ISessionClient } from "../../../src/platform/ports/session-client.ts";
import type { Message, SessionStatus } from "../../../src/platform/types.ts";
import type { ResolvedRole } from "../../../src/types.ts";
import { TeamRuntime } from "../../../src/team/runtime.ts";
import type { TeamMember } from "../../../src/team/types.ts";
import { removeTempTrees } from "../../helpers/temp-dirs.ts";

export const owner = { sessionID: "owner", agent: "developer" };
const directories: string[] = [];
const runtimes: TeamRuntime[] = [];

/** Dispose every runtime and remove every workspace created by `setup`. */
export async function cleanupTeamRuntimeFixtures(): Promise<void> {
  for (const runtime of runtimes.splice(0)) await runtime.dispose();
  removeTempTrees(directories);
}

/**
 * Build a team fixture. `memberProblem` models the host's role-model gate (the
 * dsh entry's "no usable provider/model" check) so its precedence against
 * authorization and team state can be pinned. `memberAuthorized` models the
 * dsh entry's role binding: a session switched to another role is unauthorized.
 */
export function setup(
  memberProblem?: (roleId: string) => string | undefined,
  memberAuthorized?: (member: TeamMember) => boolean,
  creatorPreset?: (sessionId: string) => string | undefined,
) {
  const directory = mkdtempSync(join(tmpdir(), "team-runtime-"));
  directories.push(directory);
  const roles = ["developer", "designer", "reviewer"].map(id => ({ id, config: { name: id }, subagents: [] }) as unknown as ResolvedRole);
  const messages = new Map<string, Message[]>();
  const statuses = new Map<string, SessionStatus>([["owner", { type: "busy" }]]);
  const prompts: Array<{ id: string; text: string }> = [];
  const abortedSessions: string[] = [];
  const attached: string[] = [];
  let attachFailure: string | undefined;
  let nextSession = 0;
  let accept = true;
  let aborted = true;
  let onAbort: ((id: string) => void | Promise<void>) | undefined;
  const session = {
    async create() { const id = `peer-${++nextSession}`; statuses.set(id, { type: "idle" }); return { id }; },
    async prompt(id: string, options: { parts: Array<{ text: string }> }) {
      prompts.push({ id, text: options.parts[0].text });
      if (!accept) return null;
      statuses.set(id, { type: "busy" });
      const messageId = `prompt-${prompts.length}`;
      messages.set(id, [...(messages.get(id) ?? []), {
        info: { id: messageId, sessionID: id, role: "user", time: { created: Date.now() } },
        parts: [{ type: "text", id: messageId, messageID: messageId, sessionID: id, text: options.parts[0].text }],
      }]);
      return { id: `prompt-${prompts.length}` };
    },
    async status(id: string) { return statuses.get(id) ?? null; },
    async messages(id: string) { return messages.get(id) ?? []; },
    async abort(id: string) { abortedSessions.push(id); await onAbort?.(id); if (aborted) statuses.set(id, { type: "idle" }); return aborted; },
    async attachWorkspace(id: string) { attached.push(id); if (attachFailure === id) throw new Error("Workspace registry unavailable"); },
  } as unknown as ISessionClient;
  function make(platformId = "opencode") {
    const runtime = new TeamRuntime({ directory, platformId, session, roles: () => roles, canPollStatus: true, creatorPreset,
      ...(memberProblem ? { memberProblem } : {}), ...(memberAuthorized ? { memberAuthorized } : {}) });
    runtimes.push(runtime);
    return runtime;
  }
  const runtime = make();
  const team = runtime.create(owner, "Screen", "Design and implement the screen");
  // Adding a member only records membership; the first woken event starts it.
  function wake(content = "Start the collaboration") {
    runtime.send(owner, team.id, { kind: "message", content });
  }
  async function wakePeer(content?: string) {
    wake(content);
    await runtime.tick();
  }
  function finish(id: string, messageId = `final-${id}`) {
    statuses.set(id, { type: "idle" });
    messages.set(id, [...(messages.get(id) ?? []), { info: { id: messageId, sessionID: id, role: "assistant", finish: "stop", time: { created: 1, completed: 2 } },
      parts: [{ type: "text", id: "part", messageID: messageId, sessionID: id, text: "Design ready" }] }]);
  }
  /** A host turn that ended in a structured error, as dsh reports it. */
  function fail(id: string, reason: string, messageId = `failed-${id}`) {
    statuses.set(id, { type: "idle" });
    messages.set(id, [...(messages.get(id) ?? []), { info: { id: `${messageId}-reply`, sessionID: id, role: "assistant", time: { created: 1 } }, parts: [] },
      { info: { id: messageId, sessionID: id, role: "idle", finish: "failed", error: { message: reason, code: "MODEL_ERROR" },
        time: { created: 1, completed: 2 } }, parts: [] }]);
  }
  return { runtime, team, make, finish, fail, wake, wakePeer, prompts, messages, statuses, directory, attached, session, abortedSessions,
    accept(value: boolean) { accept = value; }, abort(value: boolean) { aborted = value; },
    failAttach(id: string) { attachFailure = id; },
    onAbort(hook: (id: string) => void | Promise<void>) { onAbort = hook; } };
}

export type TeamFixture = ReturnType<typeof setup>;

export interface GatedSecondSession {
  readonly forget: ReturnType<typeof vi.fn>;
  readonly createEntered: Promise<void>;
  readonly secondSessionId: string;
  releaseCreate(): void;
}

/**
 * Hold the fixture's second `session.create` call until `releaseCreate()` and
 * record its session id. Installs a `forget` spy on the session client so callers
 * can assert conditional cleanup without repeating the wrapper.
 */
export function gateSecondSessionCreation(f: TeamFixture): GatedSecondSession {
  const forget = vi.fn();
  (f.session as unknown as { forget?: (id: string) => Promise<void> }).forget = forget;
  let createCalls = 0;
  let secondSessionId = "";
  let releaseCreate!: () => void;
  const createGate = new Promise<void>((resolve) => { releaseCreate = resolve; });
  let enteredCreate!: () => void;
  const createEntered = new Promise<void>((resolve) => { enteredCreate = resolve; });
  const originalCreate = f.session.create.bind(f.session);
  f.session.create = (async (opts: Parameters<typeof f.session.create>[0]) => {
    createCalls++;
    if (createCalls === 2) {
      enteredCreate();
      await createGate;
    }
    const info = await originalCreate(opts);
    if (info === null) throw new Error("team member session creation failed");
    if (createCalls === 2) secondSessionId = info.id;
    return info;
  }) as typeof f.session.create;
  return {
    forget,
    createEntered,
    get secondSessionId() { return secondSessionId; },
    releaseCreate() { releaseCreate(); },
  };
}
