/**
 * Structurally probed optional dsh services and the live-agent prompt injector.
 *
 * These are duck-typed host seams: a missing, throwing or non-conforming
 * optional service degrades to "absent" instead of failing plugin boot.
 */

import { randomUUID } from "node:crypto";
import { createSubLogger } from "../../../../logger.ts";
import type { DshPromptInjector, DshSessionStoreLike } from "../session/session.ts";
import type { DshMemoryScoutLlm } from "../memory/memory-scout.ts";

const log = createSubLogger("dsh-plugin");

function probeFailed(service: string, error: unknown, stage: "property" | "get" | "call"): void {
  log.debug("optional dsh service probe failed", {
    service,
    stage,
    error: error instanceof Error ? error.message : String(error),
  });
}

/** The optional-service surface every probe reads. */
export interface DshServiceContext {
  readonly agents?: unknown;
  readonly llm?: unknown;
  readonly systemPrompt?: unknown;
  readonly skills?: unknown;
  readonly attachments?: unknown;
  get?(name: string): unknown;
}

// ── Structural dsh live-agent surface (contract §4.2, duck-typed) ──────────
//
// rolebox's graph-notify reminders are delivered through
// `ISessionClient.prompt(...)` (the SAME path opencode/Pi use). The dsh
// SessionStore has no `prompt` — prompting is driven by the live agent loop —
// so the plugin routes reminders through the live `Agent` surface instead:
// `ctx.agents.get(sessionId)` → the agent's delivery members. rc.6 exposes
// three (runtime-types.d.ts): `steer` (:123 — an idle driver starts a turn; a
// running driver consumes it at its next step boundary), `followup` (:115 —
// queues an ordinary follow-up turn and wakes the driver), and `inject`
// (:132 — queues model-facing context WITHOUT waking an idle driver). Only the
// members graph-notify needs are declared; the dsh surface is consumed
// structurally (SDK-free), so a missing / non-conforming `ctx.agents` resolves
// to "absent" and the plugin degrades cleanly.

/**
 * Producer-owned `notice` message source for the rolebox dsh entry.
 *
 * dsh's V4 session format admits only PRODUCER-OWNED source kinds:
 * `MessageSourceMap` has "no shared catch-all `plugin` kind"
 * (`deepseek-harness/packages/llm/llm/src/message.ts:103-115`), and V4
 * admission (`assertV4RowAdmission` / `assertV4MessageSources`,
 * `deepseek-harness/packages/session/session-format-v3-to-v4/src/message-sources.ts`)
 * refuses the released shared wrapper with `format v4 message requires a
 * producer-owned source kind` — both when encoding the row for persistence and
 * when decoding it again. `rolebox` is therefore this producer's own kind;
 * messages migrated out of released V3 logs surface the same producer as
 * `plugin:rolebox`
 * (`deepseek-harness/.agents/notes/implemented/architecture/2026-09-09-producer-owned-message-sources.md`).
 */
interface DshRoleboxNoticeSource {
  readonly kind: "rolebox";
  readonly form: "notice";
  readonly summary: string;
}

/**
 * Minimal structural dsh `UserMessage` carrying a
 * {@link DshRoleboxNoticeSource} (message.d.ts:120-133). The members are
 * declared locally — the adapter stays SDK-free — and the signature is what
 * makes the delivered message statically checked at its single construction
 * site ({@link buildAgentPromptInjector}).
 */
interface DshUserMessageLike {
  readonly id: string;
  readonly role: "user";
  readonly content: ReadonlyArray<{
    readonly type: "text";
    readonly text: string;
  }>;
  readonly source: DshRoleboxNoticeSource;
}

/** Minimal structural dsh `Agent` (the live agent backing a session). */
export interface DshAgentLike {
  readonly id: string;
  /** The session backing this live agent, when the host exposes it. */
  readonly session?: NonNullable<ReturnType<DshSessionStoreLike["get"]>>;
  /** Wake the driver with steering (idle starts a turn). rc.6 runtime-types.d.ts:123. */
  steer?(message: DshUserMessageLike): unknown | Promise<unknown>;
  /** Queue a follow-up turn and wake the driver. rc.6 runtime-types.d.ts:115. */
  followup?(message: DshUserMessageLike): unknown | Promise<unknown>;
  /** Queue context WITHOUT waking an idle driver. rc.6 runtime-types.d.ts:132. */
  inject?(message: DshUserMessageLike): unknown | Promise<unknown>;
}

/** Minimal structural dsh `AgentRegistry` (`ctx.agents`). */
export interface DshAgentRegistryLike {
  /** Look up the live agent for a session id (§4.2 `get`). */
  get(id: string): DshAgentLike | undefined;
}

/** Minimal structural dsh `LlmRuntime` (`ctx.llm`, `@deepseek-ai/dsh-llm`). */
export interface DshLlmRuntimeLike {
  /**
   * Registered provider routes. `LlmProviderInfo.id` is the "Provider route key
   * used by `GenerateOptions.provider`"
   * (`dsh-llm/lib/types/types.d.ts:131-138`; `listProviders()` at
   * `index.d.ts:234`). Only `id` is read.
   */
  listProviders(): ReadonlyArray<{ id: string }>;
  /**
   * One-shot streaming call (`LlmRuntime.stream(GenerateOptions)`). Probed
   * separately: it is the seam the memory query scout consumes, and a host
   * without it keeps deterministic-only turn recall. Left `unknown` here
   * because the scout's request type is its own structural subset — see
   * {@link DshMemoryScoutLlm}.
   */
  stream?: unknown;
}

/**
 * The probed llm service plus the `stream` seam the memory scout needs. The
 * runtime probe only requires `listProviders`, so the scout narrows on the
 * function before installing; the cast is a checked downcast of that probe.
 */
export interface DshScoutLlmService extends DshMemoryScoutLlm {
  listProviders(): ReadonlyArray<{ id: string }>;
}

/**
 * Narrow the probed llm runtime to the scout's one-shot stream seam.
 *
 * @param llm - The probed llm service (or `undefined` when absent).
 * @returns The service when it exposes `stream`, else `undefined`.
 */
export function scoutLlmOf(llm: DshLlmRuntimeLike | undefined): DshScoutLlmService | undefined {
  if (llm === undefined || typeof llm.stream !== "function") return undefined;
  return llm as DshScoutLlmService;
}

/**
 * Structurally probe the cordis ctx for the dsh live-agent registry
 * (`ctx.agents`, `@deepseek-ai/dsh-agent`).
 *
 * The service is optional: it is mounted ONLY when the `dsh-agent` /
 * `dsh-agent-loop` bundle rows are present (full profiles). Minimal/headless
 * profiles have no live agent registry, so this probe returns `undefined` and
 * the plugin keeps booting with graph-notify degraded to the engine's default
 * no-op marker (same graceful path as `probeWebServer` / `probeSystemPrompt`).
 *
 * Like `probeSystemPrompt`, the property read is NOT trusted as the whole
 * probe — a service mounted by a SIBLING plugin fiber (the real profile shape)
 * is invisible to the property-resolver walk — so a throw on `ctx.agents`
 * falls through to the named-service resolver `ctx.get("agents")`, which reads
 * the shared reflect store across fibers. Both paths probe `get(id)` to
 * confirm the service is the agent registry (not some unrelated `agents`
 * service). The probe is deliberately NOT gated on the `inject` roster: an
 * optional service must not gate plugin activation.
 */
export function probeAgentRegistry(
  ctx: DshServiceContext,
): DshAgentRegistryLike | undefined {
  let service: unknown;
  try {
    service = ctx.agents;
  } catch (error) {
    // Sibling-fiber service (full profile) — the property read throws; fall
    // through to the cross-fiber named-service resolver below.
    probeFailed("agents", error, "property");
    service = undefined;
  }
  if (service === undefined && typeof ctx.get === "function") {
    try {
      service = ctx.get("agents");
    } catch (error) {
      probeFailed("agents", error, "get");
      return undefined;
    }
  }
  if (
    service !== undefined &&
    service !== null &&
    typeof (service as { get?: unknown }).get === "function"
  ) {
    return service as DshAgentRegistryLike;
  }
  return undefined;
}

/** Minimal structural dsh Workspace (`@deepseek-ai/dsh-workspace`), duck-typed. */
export interface DshWorkspaceLike {
  /** Attach a session id to this workspace's grouping accounting. */
  attachSession(sessionId: string): Promise<void>;
}

/** Minimal structural dsh Workspace registry — path lookup only. */
export interface DshWorkspaceRegistryLike {
  /** The workspace record whose directory is `path`, when one is registered. */
  resolveByPath(path: string): Promise<DshWorkspaceLike | undefined>;
}

/**
 * Structurally probe the cordis ctx for the dsh Workspace registry
 * (`ctx.get("workspaceRegistry")`, `@deepseek-ai/dsh-workspace`).
 *
 * The service is OPTIONAL: a headless profile has no Workspace registry, so
 * this probe returns `undefined` and a team peer keeps whatever placement the
 * host's agent factory gave it — the same graceful path as
 * {@link probeAgentRegistry}. It is read through the named-service resolver
 * `ctx.get("workspaceRegistry")` (a sibling-plugin fiber's service is invisible
 * to the property-resolver walk) and accepted only when it exposes a callable
 * `resolveByPath`. Never injected via the `inject` roster — an optional service
 * must not gate plugin activation.
 */
export function probeWorkspaceRegistry(
  ctx: DshServiceContext,
): DshWorkspaceRegistryLike | undefined {
  if (typeof ctx.get !== "function") return undefined;
  let service: unknown;
  try {
    service = ctx.get("workspaceRegistry");
  } catch (error) {
    probeFailed("workspaceRegistry", error, "get");
    return undefined;
  }
  if (
    service !== undefined &&
    service !== null &&
    typeof (service as { resolveByPath?: unknown }).resolveByPath === "function"
  ) {
    return service as DshWorkspaceRegistryLike;
  }
  return undefined;
}

/** Minimal structural dsh agent-preset registry (`@deepseek-ai/dsh-agent-preset-registry`). */
export interface DshAgentPresetRegistryLike {
  /** Resolve an identity without starting an Agent; omit `id` for the default. */
  resolve(id?: string): Promise<{ id: string }>;
  /** Bind an unpublished Agent to the preset, mounting its scoped composition. */
  mount(agentCtx: unknown, id?: string): Promise<{ id: string }>;
  presetForSession?(session: NonNullable<ReturnType<DshSessionStoreLike["get"]>>): string | null;
}

/**
 * Structurally probe the cordis ctx for the dsh agent-preset registry
 * (`ctx.get("agentPresets")`, `@deepseek-ai/dsh-agent-preset-registry`).
 *
 * The service is OPTIONAL: the Web profile mounts it and composes each new
 * conversation from a preset (the per-agent capability set — tools, prompt
 * sections, loops), while headless/minimal profiles have no preset registry.
 * This probe returns `undefined` there and a team peer keeps the host's
 * process-wide composition, the same graceful path as
 * {@link probeWorkspaceRegistry}. It is read through the named-service resolver
 * `ctx.get("agentPresets")` and accepted only when both `resolve` and `mount`
 * are callable. Never injected via the `inject` roster — an optional service
 * must not gate plugin activation.
 */
export function probeAgentPresets(
  ctx: DshServiceContext,
): DshAgentPresetRegistryLike | undefined {
  if (typeof ctx.get !== "function") return undefined;
  let service: unknown;
  try {
    service = ctx.get("agentPresets");
  } catch (error) {
    probeFailed("agentPresets", error, "get");
    return undefined;
  }
  if (
    service !== undefined &&
    service !== null &&
    typeof (service as { resolve?: unknown }).resolve === "function" &&
    typeof (service as { mount?: unknown }).mount === "function"
  ) {
    return service as DshAgentPresetRegistryLike;
  }
  return undefined;
}

/**
 * Bound a `notice` source summary to the dsh context-summary cap
 * `CONTEXT_SUMMARY_MAX_CHARS` (120): the first line trimmed, ellipsized when
 * longer (`len <= 120 ? s : s.slice(0, 119) + "…"`). Mirrors
 * `boundContextSummary` (`@deepseek-ai/dsh-llm/lib/types/message.js:15-19`)
 * without importing dsh-llm — the adapter stays SDK-free.
 */
function boundNoticeSummary(text: string): string {
  const firstLine = (text.split(/\r?\n/, 1)[0] ?? "").trim();
  const summary = firstLine || text.trim();
  return summary.length <= 120 ? summary : `${summary.slice(0, 119)}…`;
}

/**
 * Build a {@link DshPromptInjector} over an optional dsh agent registry.
 *
 * The injector resolves the live `Agent` for a target session and delivers
 * the reminder as a full rc.6 `UserMessage` (message.d.ts:120-133). The
 * delivery member is chosen from `options.noReply` with the same semantics as
 * opencode/Pi (`triggerTurn = !noReply`), so dsh does not diverge:
 *
 *   - `noReply: true`  → deliver WITHOUT waking an idle driver: the non-waking
 *     `inject` member only (rc.6 runtime-types.d.ts:124-132; never
 *     `steer`/`followup`). Absent → `null`.
 *   - `noReply: false` → deliver with a WAKING member — `steer` (an idle driver
 *     starts a turn; a running driver consumes it at its next step boundary,
 *     :116-123), then `followup` (:110-115). Absent → `null` (never silently
 *     no-wake an explicit wake request).
 *   - `noReply: undefined` → legacy best-effort: waking members preferred, the
 *     non-waking `inject` fallback last.
 *
 * A missing registry, a session with no live agent, an agent exposing none of
 * the required members, or a throwing / rejecting delivery all degrade to
 * `null` (the reminder is dropped the same way a missing emperor session is)
 * rather than failing the graph engine. The `Agent` surface is duck-typed, so
 * the injector is best-effort and defensive.
 *
 * The message carries a per-injection unique `id` (a randomUUID string — a
 * branded `MessageId` is satisfied structurally at this duck-typed boundary):
 * the host inbox dedupes on `message.id`, so a shared or absent id would
 * silently drop the second of two consecutive reminders.
 */
export function buildAgentPromptInjector(
  registryOrSource:
    | DshAgentRegistryLike
    | (() => DshAgentRegistryLike | undefined)
    | undefined,
): DshPromptInjector | undefined {
  if (!registryOrSource) return undefined;
  const resolveRegistry = (): DshAgentRegistryLike | undefined =>
    typeof registryOrSource === "function" ? registryOrSource() : registryOrSource;
  return {
    async inject(
      sessionId: string,
      text: string,
      options?: { agent?: string; noReply?: boolean },
    ): Promise<{ id: string } | null> {
      let agent: DshAgentLike | undefined;
      try {
        const registry = resolveRegistry();
        if (!registry) return null;
        agent = registry.get(sessionId);
      } catch (error) {
        probeFailed("agents", error, "call");
        return null;
      }
      if (!agent) return null;

      // Delivery member selection (see the docstring): noReply:true → non-waking
      // `inject` only; noReply:false → waking `steer`/`followup` only; undefined
      // → legacy waking-preferred-with-inject-fallback. `.bind(agent)` preserves
      // the method receiver.
      const deliver:
        | ((message: DshUserMessageLike) => unknown | Promise<unknown>)
        | undefined =
        options?.noReply === true
          ? typeof agent.inject === "function"
            ? agent.inject.bind(agent)
            : undefined
          : options?.noReply === false
            ? typeof agent.steer === "function"
              ? agent.steer.bind(agent)
              : typeof agent.followup === "function"
                ? agent.followup.bind(agent)
                : undefined
            : typeof agent.steer === "function"
              ? agent.steer.bind(agent)
              : typeof agent.followup === "function"
                ? agent.followup.bind(agent)
                : typeof agent.inject === "function"
                  ? agent.inject.bind(agent)
                  : undefined;
      if (!deliver) return null;

      // The reminder text already carries the graph marker + the resolved
      // agent (buildGraphCompletionText embeds `agent: <id>`), so the agent is
      // delivered inline in the body. A full dsh UserMessage needs id / role /
      // content / source (message.d.ts:120-133); the source is the
      // producer-owned `rolebox` `notice` kind declared above, carrying a
      // summary bounded to the context-summary cap.
      const id = randomUUID();
      const message: DshUserMessageLike = {
        id,
        role: "user",
        content: [{ type: "text", text }],
        source: {
          kind: "rolebox",
          form: "notice",
          summary: boundNoticeSummary(text),
        },
      };
      try {
        // Fire-and-forget: resolve a sync or async delivery uniformly, treat
        // a rejection as a degradation.
        await Promise.resolve(deliver(message));
        return { id };
      } catch (error) {
        log.debug("agent prompt delivery failed", {
          sessionId,
          error: error instanceof Error ? error.message : String(error),
        });
        return null;
      }
    },
  };
}


/**
 * Resolve the rolebox directories for the dsh platform, applying the
 * `roleboxDir` / `skillsDir` config overrides on top of `dshPlatformPaths()`
 * (which resolves `$DSH_HOME` or `~/.dsh` — contract §5.1).
 */
