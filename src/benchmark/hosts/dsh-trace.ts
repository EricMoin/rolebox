/**
 * Bounded, fail-soft capture of graph-execution trace evidence from real DSH
 * host events.
 *
 * The recorder owns only safe derived data: opaque session/provider ids,
 * tool names and counts, workspace-relative or hashed paths and hashed
 * filesystem version tokens. Raw paths, raw version tokens, tool arguments,
 * tool results and model/session payload text are never retained.
 *
 * Every listener method is non-throwing: `fs/observed` listeners must not fail
 * a tool call, and other host events must never change trial status.
 */

import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { isAbsolute, normalize, relative, resolve, sep } from "node:path";
import type {
  DshFsObservationLike,
  DshFsTargetLike,
  DshSessionCreatedLike,
  DshSubagentRunInfoLike,
  DshToolExecutionLike,
} from "./dsh-runtime.ts";

const MAX_FILE_EVENTS = 256;
/** Latest mutation per path across all observed events (not just retained ones). */
const MAX_FINAL_PATHS = 512;
const MAX_SESSIONS = 512;
const MAX_LABEL = 200;
const MAX_AT = 2_147_483_647;
const MAX_PENDING_CALLS = 512;
const MAX_CATALOG_DEPTH = 16;

export type DshTraceFileOp = "read" | "write" | "delete" | "other";
export type DshTraceFileResult = "ok" | "error" | "unknown";
export type DshTraceReadClass = "first" | "repeat" | "changed";
export type DshTraceParentSource = "subagent-start" | "session-header";

export interface DshTraceInputFileEvent {
  seq: number;
  at: number;
  session: string;
  tool: string;
  op: DshTraceFileOp;
  workspace: boolean;
  path: string;
  version: string | null;
  exists: boolean;
  result: DshTraceFileResult;
}

export interface DshTraceLastMutation {
  seq: number;
  session: string;
  op: "write" | "delete";
  version: string | null;
}

export interface DshTraceFinalMutation {
  workspace: boolean;
  path: string;
  seq: number;
  op: "write" | "delete";
}

export interface DshTraceFileEvent extends DshTraceInputFileEvent {
  readClass?: DshTraceReadClass;
  fresh?: boolean;
  independent?: boolean;
  /** True when the read observed the final write on its path (no later observed mutation). */
  final?: boolean;
  lastMutation?: DshTraceLastMutation;
}

export interface DshTraceSessionTool {
  name: string;
  count: number;
}

export interface DshTraceSessionEvidence {
  session: string;
  firstSeenSeq: number;
  parent?: string;
  parentSource?: DshTraceParentSource;
  subagentStart: boolean;
  headerSubagent: boolean;
  provider?: string;
  tools: {
    total: number;
    errors: number;
    byName: DshTraceSessionTool[];
  };
}

export interface DshTraceEvidenceSources {
  fsObserved: boolean;
  subagentStart: boolean;
  sessionCreated: boolean;
}

export interface DshTraceEvidence {
  sources: DshTraceEvidenceSources;
  sessions: DshTraceSessionEvidence[];
  sessionsTotal: number;
  fileEvents: DshTraceFileEvent[];
  fileEventsTotal: number;
}

export interface DshTraceRecorder {
  recordSessionCreated(session: DshSessionCreatedLike | undefined): void;
  recordSubagentStart(info: DshSubagentRunInfoLike | undefined): void;
  recordToolResult(
    exec: DshToolExecutionLike | undefined,
    result: { isError?: unknown } | undefined,
  ): void;
  recordFsObserved(
    target: DshFsTargetLike | undefined,
    observation: DshFsObservationLike | undefined,
    actor: DshToolExecutionLike | undefined,
  ): void;
  snapshot(): DshTraceEvidence;
}

export interface RoleCatalogSource {
  readonly id: string;
  readonly subagents?: ReadonlyArray<RoleCatalogSource>;
}

function sha256Hex(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

/** Hash an opaque host fs version token into a comparable same-trial token. */
export function hashVersion(raw: string): string {
  return `v1:${sha256Hex(`rolebox-bench-fs-version\0${raw}`).slice(0, 16)}`;
}

function hashedPath(prefix: string, value: string): string {
  return `${prefix}${sha256Hex(`rolebox-bench-path\0${value}`).slice(0, 16)}`;
}

function hasControlOrFormat(value: string): boolean {
  return /[\p{Cc}\p{Cf}]/u.test(value);
}

function resolveWorkspaceRoot(workspace: string): string {
  try {
    const real = realpathSync.native(workspace);
    if (typeof real === "string" && real.length > 0) return real;
  } catch { /* fall through to lexical resolution */ }
  return resolve(workspace);
}

/**
 * Convert a host fs target into a safe path token.
 *
 * Prefers the backend's stable `targetKey` identity. Paths inside the
 * workspace become workspace-relative POSIX paths when bounded and clean,
 * otherwise `~long/<hex16>`; anything outside (including symlinks resolving
 * outside) becomes `~external/<hex16>`. No raw path or basename is retained.
 */
export function normalizeWorkspaceTarget(
  workspaceReal: string,
  target: DshFsTargetLike | undefined,
): { workspace: boolean; path: string } {
  let identity: string | undefined;
  let fromTargetKey = false;
  if (target && typeof target === "object") {
    if (typeof target.targetKey === "string" && target.targetKey.length > 0) {
      identity = target.targetKey;
      fromTargetKey = true;
    } else if (typeof target.displayPath === "string" && target.displayPath.length > 0) {
      identity = target.displayPath;
    }
  }
  if (identity === undefined) {
    return { workspace: false, path: hashedPath("~external/", "") };
  }
  const opaqueIdentity = /^[A-Za-z][A-Za-z0-9+.-]*:\/\//u.test(identity);
  let resolvedIdentity: string;
  let pathLike: boolean;
  if (isAbsolute(identity)) {
    resolvedIdentity = normalize(identity);
    pathLike = true;
  } else if (fromTargetKey || opaqueIdentity) {
    // An opaque backend key is not a local path; never resolve it into the workspace.
    resolvedIdentity = identity;
    pathLike = false;
  } else {
    resolvedIdentity = resolve(workspaceReal, identity);
    pathLike = true;
  }
  if (pathLike) {
    const root = normalize(workspaceReal);
    const relativePath = relative(root, resolvedIdentity);
    const inside = relativePath !== ""
      && relativePath !== ".."
      && !relativePath.startsWith(`..${sep}`)
      && !isAbsolute(relativePath);
    if (inside) {
      const normalized = relativePath.split(sep).join("/");
      if (normalized.length <= MAX_LABEL && !hasControlOrFormat(normalized)) {
        return { workspace: true, path: normalized };
      }
      return { workspace: true, path: hashedPath("~long/", normalized) };
    }
    return { workspace: false, path: hashedPath("~external/", resolvedIdentity) };
  }
  return { workspace: false, path: hashedPath("~external/", resolvedIdentity) };
}

/**
 * Flatten resolved roles into agent-id -> root role-id mappings. Nested
 * subagents map to the root role; no string-splitting heuristic is used.
 */
export function flattenRoleCatalog(
  roles: ReadonlyArray<RoleCatalogSource>,
): Array<{ agent: string; roleId: string }> {
  const out: Array<{ agent: string; roleId: string }> = [];
  const seen = new Set<string>();
  const visit = (role: RoleCatalogSource | undefined, rootRoleId: string, depth: number): void => {
    if (!role || typeof role !== "object" || depth > MAX_CATALOG_DEPTH) return;
    if (typeof role.id !== "string" || role.id.length === 0) return;
    if (!seen.has(role.id)) {
      seen.add(role.id);
      out.push({ agent: role.id, roleId: rootRoleId });
    }
    const subagents = Array.isArray(role.subagents) ? role.subagents : [];
    for (const subagent of subagents) visit(subagent, rootRoleId, depth + 1);
  };
  if (!Array.isArray(roles)) return out;
  for (const role of roles) {
    if (!role || typeof role !== "object" || typeof role.id !== "string" || role.id.length === 0) continue;
    visit(role, role.id, 0);
  }
  return out;
}

function filePathKey(workspace: boolean, path: string): string {
  return `${workspace ? "w" : "e"}\0${path}`;
}

/**
 * Derive per-read classification/flags in capture order.
 *
 * `fresh` compares the read version to the latest *preceding* write on the
 * same path. `final` additionally requires that no later write/delete on that
 * path exists in the complete observed universe: when `finalMutations` is
 * omitted, the universe is the supplied event list; when supplied, it carries
 * the latest write/delete per path across every observed event (including
 * events beyond the retained storage cap). Inputs are never mutated.
 */
export function deriveReadFlags<T extends DshTraceInputFileEvent>(
  events: ReadonlyArray<T>,
  finalMutations?: ReadonlyArray<DshTraceFinalMutation>,
): DshTraceFileEvent[] {
  const ordered = events
    .map((event, index) => ({ event, index }))
    .sort((left, right) => left.event.seq - right.event.seq || left.index - right.index)
    .map(({ event }) => event);
  const latestByPath = new Map<string, DshTraceFinalMutation>();
  const remember = (mutation: DshTraceFinalMutation): void => {
    const key = filePathKey(mutation.workspace, mutation.path);
    const current = latestByPath.get(key);
    if (current === undefined || mutation.seq >= current.seq) latestByPath.set(key, mutation);
  };
  if (finalMutations === undefined) {
    for (const event of ordered) {
      if (event.op === "write" || event.op === "delete") {
        remember({ workspace: event.workspace, path: event.path, seq: event.seq, op: event.op });
      }
    }
  } else {
    for (const mutation of finalMutations) {
      if (!mutation || typeof mutation !== "object") continue;
      if (typeof mutation.path !== "string" || typeof mutation.seq !== "number" || !Number.isFinite(mutation.seq)) continue;
      if (mutation.op !== "write" && mutation.op !== "delete") continue;
      remember({
        workspace: mutation.workspace === true,
        path: mutation.path,
        seq: mutation.seq,
        op: mutation.op,
      });
    }
  }
  const lastMutation = new Map<string, { seq: number; session: string; op: "write" | "delete"; version: string | null }>();
  const lastRead = new Map<string, { seq: number; exists: boolean; version: string | null }>();
  const out: DshTraceFileEvent[] = [];
  for (const event of ordered) {
    const pathKey = filePathKey(event.workspace, event.path);
    const readKey = `${event.session}\0${pathKey}`;
    const base: DshTraceInputFileEvent = {
      seq: event.seq,
      at: event.at,
      session: event.session,
      tool: event.tool,
      op: event.op,
      workspace: event.workspace,
      path: event.path,
      version: event.version,
      exists: event.exists,
      result: event.result,
    };
    if (event.op === "read") {
      const mutation = lastMutation.get(pathKey);
      const previous = lastRead.get(readKey);
      let readClass: DshTraceReadClass;
      if (!previous) {
        readClass = "first";
      } else if (previous.exists && event.exists && previous.version !== null && previous.version === event.version
        && (mutation === undefined || mutation.seq <= previous.seq)) {
        readClass = "repeat";
      } else {
        readClass = "changed";
      }
      const fresh = event.exists === true && event.version !== null
        && mutation !== undefined && mutation.op === "write" && mutation.version === event.version;
      const independent = fresh && mutation !== undefined && event.session !== mutation.session;
      const finalMutation = latestByPath.get(pathKey);
      const final = fresh && mutation !== undefined
        && finalMutation !== undefined && finalMutation.seq === mutation.seq;
      out.push({
        ...base,
        readClass,
        fresh,
        independent,
        final,
        ...(mutation !== undefined
          ? { lastMutation: { seq: mutation.seq, session: mutation.session, op: mutation.op, version: mutation.version } }
          : {}),
      });
      lastRead.set(readKey, { seq: event.seq, exists: event.exists, version: event.version });
      continue;
    }
    if (event.op === "write" || event.op === "delete") {
      lastMutation.set(pathKey, { seq: event.seq, session: event.session, op: event.op, version: event.version });
    }
    out.push(base);
  }
  return out;
}

interface SessionState {
  firstSeenSeq: number;
  parent?: string;
  parentSource?: DshTraceParentSource;
  subagentStart: boolean;
  headerSubagent: boolean;
  provider?: string;
  totalTools: number;
  errorTools: number;
  byName: Map<string, number>;
}

interface StoredRawEvent extends DshTraceInputFileEvent {
  callId?: string;
}

export interface DshTraceRecorderOptions {
  workspace: string;
  startedAt: number;
}

export interface DshTraceEvidenceInput {
  sources?: Partial<DshTraceEvidenceSources>;
  sessions?: ReadonlyArray<DshTraceSessionEvidence>;
  sessionsTotal?: number;
  fileEvents?: ReadonlyArray<DshTraceInputFileEvent>;
  finalMutations?: ReadonlyArray<DshTraceFinalMutation>;
  fileEventsTotal?: number;
}

/** Pure assembly helper for tests and callers that already captured safe raw events. */
export function buildTraceEvidence(input: DshTraceEvidenceInput): DshTraceEvidence {
  const sessions = Array.isArray(input.sessions) ? [...input.sessions] : [];
  const events = Array.isArray(input.fileEvents) ? input.fileEvents : [];
  return {
    sources: {
      fsObserved: input.sources?.fsObserved === true,
      subagentStart: input.sources?.subagentStart === true,
      sessionCreated: input.sources?.sessionCreated === true,
    },
    sessions,
    sessionsTotal: typeof input.sessionsTotal === "number" ? input.sessionsTotal : sessions.length,
    fileEvents: deriveReadFlags(events, input.finalMutations),
    fileEventsTotal: typeof input.fileEventsTotal === "number" ? input.fileEventsTotal : events.length,
  };
}

/** Create one bounded, non-throwing trace recorder for a trial. */
export function createDshTraceRecorder(options: DshTraceRecorderOptions): DshTraceRecorder {
  const workspaceReal = resolveWorkspaceRoot(typeof options.workspace === "string" ? options.workspace : ".");
  const startedAt = Number.isFinite(options.startedAt) ? options.startedAt : Date.now();
  const sessions = new Map<string, SessionState>();
  const seenSessionIds = new Set<string>();
  let nextSessionSeq = 1;
  const rawEvents: StoredRawEvent[] = [];
  const finalMutations = new Map<string, DshTraceFinalMutation>();
  let fileEventSeq = 0;
  const pendingByCallId = new Map<string, StoredRawEvent[]>();

  const ensureSession = (sessionId: unknown): SessionState | undefined => {
    if (typeof sessionId !== "string" || sessionId.length === 0) return undefined;
    const existing = sessions.get(sessionId);
    if (existing) return existing;
    if (seenSessionIds.has(sessionId)) return undefined;
    seenSessionIds.add(sessionId);
    if (sessions.size >= MAX_SESSIONS) return undefined;
    const state: SessionState = {
      firstSeenSeq: nextSessionSeq++,
      subagentStart: false,
      headerSubagent: false,
      totalTools: 0,
      errorTools: 0,
      byName: new Map(),
    };
    sessions.set(sessionId, state);
    return state;
  };

  const sessionIdOf = (exec: DshToolExecutionLike | undefined): string | undefined => {
    const agent = exec?.agent;
    if (typeof agent?.session?.id === "string" && agent.session.id.length > 0) return agent.session.id;
    if (typeof agent?.id === "string" && agent.id.length > 0) return agent.id;
    return undefined;
  };

  const classifyOp = (tool: string, observationKind: unknown): DshTraceFileOp => {
    // Rolebox tools may register under the collision prefix (`rb_<name>`); the
    // canonical name decides the op, so the prefixed alias classifies the same.
    const canonical = tool.startsWith("rb_") ? tool.slice(3) : tool;
    if (canonical === "read" || canonical === "read_image" || canonical === "hashline_read") return "read";
    if (canonical === "write" || canonical === "edit" || canonical === "hashline_edit") return "write";
    if (canonical === "apply_patch") return observationKind === "absent" ? "delete" : "write";
    return "other";
  };

  return {
    recordSessionCreated(session) {
      try {
        if (!session || typeof session !== "object") return;
        const state = ensureSession(session.id);
        if (!state) return;
        const header = session.header;
        if (!header || typeof header !== "object") return;
        if (typeof header.parentSession === "string" && header.parentSession.length > 0
          && state.parentSource !== "subagent-start") {
          state.parent = header.parentSession;
          state.parentSource = "session-header";
        }
        if (header.origin === "subagent") state.headerSubagent = true;
      } catch { /* fail-soft listener */ }
    },

    recordSubagentStart(info) {
      try {
        if (!info || typeof info !== "object") return;
        const state = ensureSession(info.id);
        if (!state) return;
        state.subagentStart = true;
        if (typeof info.parentSessionId === "string" && info.parentSessionId.length > 0) {
          state.parent = info.parentSessionId;
          state.parentSource = "subagent-start";
        }
        if (typeof info.provider === "string" && info.provider.length > 0) {
          state.provider = info.provider;
        }
      } catch { /* fail-soft listener */ }
    },

    recordToolResult(exec, result) {
      try {
        if (!exec || typeof exec !== "object") return;
        const sessionId = sessionIdOf(exec);
        const state = sessionId ? ensureSession(sessionId) : undefined;
        const isError = result?.isError === true;
        if (state) {
          state.totalTools += 1;
          if (isError) state.errorTools += 1;
          const name = typeof exec.name === "string" && exec.name.length > 0 ? exec.name : "unknown";
          state.byName.set(name, (state.byName.get(name) ?? 0) + 1);
        }
        const callId = typeof exec.callId === "string" && exec.callId.length > 0 ? exec.callId : undefined;
        if (callId !== undefined) {
          const pending = pendingByCallId.get(callId);
          if (pending) {
            const outcome: DshTraceFileResult = isError ? "error" : "ok";
            for (const event of pending) event.result = outcome;
            pendingByCallId.delete(callId);
          }
        }
      } catch { /* fail-soft listener */ }
    },

    recordFsObserved(target, observation, actor) {
      try {
        if (!actor || typeof actor !== "object") return;
        const sessionId = sessionIdOf(actor);
        if (!sessionId) return;
        ensureSession(sessionId);
        const tool = typeof actor.name === "string" && actor.name.length > 0 ? actor.name : "unknown";
        const observationKind = observation && typeof observation === "object" ? observation.kind : undefined;
        const exists = observationKind === "present";
        const rawVersion = observation && typeof observation === "object" ? observation.version : undefined;
        const version = exists && typeof rawVersion === "string" ? hashVersion(rawVersion) : null;
        const op = classifyOp(tool, observationKind);
        const normalized = normalizeWorkspaceTarget(workspaceReal, target);
        const now = Date.now();
        const elapsed = now - startedAt;
        const at = Math.min(MAX_AT, Math.max(0, Number.isFinite(elapsed) ? Math.trunc(elapsed) : 0));
        fileEventSeq += 1;
        const seq = fileEventSeq;
        // Track the latest mutation per path over ALL observed events before the
        // stored-prefix cap, so a retained read can be proven non-final by a
        // later mutation that is itself no longer stored.
        if (op === "write" || op === "delete") {
          const pathKey = filePathKey(normalized.workspace, normalized.path);
          if (finalMutations.has(pathKey) || finalMutations.size < MAX_FINAL_PATHS) {
            finalMutations.set(pathKey, { workspace: normalized.workspace, path: normalized.path, seq, op });
          }
        }
        const callId = typeof actor.callId === "string" && actor.callId.length > 0 ? actor.callId : undefined;
        if (rawEvents.length >= MAX_FILE_EVENTS) return;
        // A missing-path READ is always an error — the read proved the target
        // absent, regardless of how the tool encodes its failure (a native
        // read_absent error, or a hashline tool's string error contract). Pin
        // it and do not join it to a later non-error tool result.
        const missingRead = op === "read" && !exists;
        const event: StoredRawEvent = {
          seq,
          at,
          session: sessionId,
          tool,
          op,
          workspace: normalized.workspace,
          path: normalized.path,
          version,
          exists,
          result: missingRead ? "error" : "unknown",
          ...(callId !== undefined ? { callId } : {}),
        };
        rawEvents.push(event);
        if (!missingRead && callId !== undefined) {
          const pending = pendingByCallId.get(callId);
          if (pending) pending.push(event);
          else pendingByCallId.set(callId, [event]);
          while (pendingByCallId.size > MAX_PENDING_CALLS) {
            const oldest = pendingByCallId.keys().next().value;
            if (oldest === undefined) break;
            pendingByCallId.delete(oldest);
          }
        }
      } catch { /* fail-soft listener: never fail a tool call */ }
    },

    snapshot() {
      try {
        const sessionList: DshTraceSessionEvidence[] = [...sessions.entries()].map(([session, state]) => ({
          session,
          firstSeenSeq: state.firstSeenSeq,
          ...(state.parent !== undefined ? { parent: state.parent } : {}),
          ...(state.parentSource !== undefined ? { parentSource: state.parentSource } : {}),
          subagentStart: state.subagentStart,
          headerSubagent: state.headerSubagent,
          ...(state.provider !== undefined ? { provider: state.provider } : {}),
          tools: {
            total: state.totalTools,
            errors: state.errorTools,
            byName: [...state.byName.entries()]
              .map(([name, count]) => ({ name, count }))
              .sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0)),
          },
        }));
        return {
          sources: { fsObserved: false, subagentStart: false, sessionCreated: false },
          sessions: sessionList,
          sessionsTotal: seenSessionIds.size,
          fileEvents: deriveReadFlags(rawEvents, [...finalMutations.values()]),
          fileEventsTotal: fileEventSeq,
        };
      } catch {
        return {
          sources: { fsObserved: false, subagentStart: false, sessionCreated: false },
          sessions: [],
          sessionsTotal: 0,
          fileEvents: [],
          fileEventsTotal: 0,
        };
      }
    },
  };
}
