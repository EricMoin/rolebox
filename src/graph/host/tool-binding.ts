import { z } from "zod";
import {
  GRAPH_TOOL_NAMES,
  WORKER_DELEGATION_GRAPH_TOOLS,
  isGraphToolName,
  isWorkerTaskTool,
  workerPresentationTools,
  type GraphToolName,
  type WorkerToolPresentation,
} from "../domain/worker-tools.ts";
export { GRAPH_TOOL_NAMES, isGraphToolName, WORKER_DELEGATION_GRAPH_TOOLS } from "../domain/worker-tools.ts";
export type { GraphToolName } from "../domain/worker-tools.ts";

import type { CanonicalToolDef, CanonicalToolContext, ToolResult } from "../../platform/types.ts";
import { readAppliedControl } from "../control/contracts.ts";
import { errorText } from "../../utils/error-text.ts";
import { logEvent, withLogScope } from "../../log/index.ts";
import {
  type OutcomeResumeResult
} from "../outcome/runtime.ts";
import {
  hostInvocationIdentity, type HostInvocationHolder,
  type HostWorkerSessionHolder
} from "./identity.ts";
import type { OutcomeCancelDeliveryReport } from "./cancel-types.ts";
// ── Tool attribution ────────────────────────────────────────────────────────

/**
 * The refusal a BOUND DISPATCHED WORKER gets for every graph tool that is not
 * its delivery channel.
 *
 * A worker's job — and the whole purpose of the attempt handoff — is to settle
 * its OWN attempt's outcome. Declaring or mutating a graph definition, reading
 * the authoritative store and controlling another attempt belong to the
 * declaring/operating principal, so the face a worker's call is judged by
 * grants exactly {@link WORKER_GRANTED_GRAPH_TOOLS} and refuses the rest by
 * name. Stable identifier; wording is not API.
 */
export const WORKER_TOOL_FORBIDDEN_CODE = "worker-tool-forbidden" as const;

/** Task tools are inherited separately; declarations cannot widen this graph control boundary. */
export const WORKER_GRANTED_GRAPH_TOOLS: readonly GraphToolName[] = Object.freeze([
  "graph_submit_outcome",
]);

/**
 * What the host bound one SESSION as: the worker of a dispatched attempt.
 *
 * Every field is a host fact — the platform named the execution
 * (the host execution confirmation) or the durable execution row carries
 * it — and the session is derived from that execution by the platform-specific
 * the host's workerSessionOf option. Nothing here comes from the
 * caller of a tool.
 */
export interface OutcomeWorkerPrincipal {
  readonly graphId: string;
  readonly attemptId: string;
  readonly executionId: string;
  readonly workerSessionId: string;
}

export interface OutcomeWorkerToolGrant {
  readonly declaredTools?: readonly string[];
  readonly inheritedTools?: readonly string[];
  readonly toolPresentation?: WorkerToolPresentation;
  readonly delegationTools?: readonly GraphToolName[];
}

/**
 * The worker-principal half of a bound tool face: which names a dispatched
 * worker may call, and what the host bound one arriving session as.
 *
 * This is the boundary rolebox can enforce without an OS/account/container
 * boundary: it is a per-call authorization against the host's own durable
 * execution binding, not a path check, a permission bit or a boolean
 * capability.
 */
export interface OutcomeWorkerToolBoundary {
  /** Graph entry points granted independently of inherited task tools. */
  readonly granted: readonly GraphToolName[];
  /** The attempt one session is the confirmed worker of, or `undefined`. */
  readonly principalOf: (sessionId: string) => OutcomeWorkerPrincipal | undefined;
  /** @deprecated Node tools lists no longer restrict worker task tools. */
  readonly declaredToolsOf?: (
    principal: OutcomeWorkerPrincipal,
  ) => readonly string[] | undefined;
  readonly presentationOf?: (principal: OutcomeWorkerPrincipal) => WorkerToolPresentation | undefined;
  readonly inheritedToolsOf?: (principal: OutcomeWorkerPrincipal) => readonly string[] | undefined;
  readonly delegationToolsOf?: (principal: OutcomeWorkerPrincipal) => readonly GraphToolName[] | undefined;
  /** Whether a bound worker session declared (owns) the target graph. */
  readonly ownsGraph?: (sessionId: string, graphId: string) => boolean;
}

/**
 * Whether ONE declared grant entry admits a tool name.
 *
 * Two spellings are legal, and both are matched against the HOST tool name the
 * call arrives with: an EXACT name (`computer_screenshot`) admits exactly that
 * name, and a TRAILING-STAR PREFIX (`computer_*`) admits every name that starts
 * with the stem. A bare `*` has no stem to prefix and matches no tool name at
 * all, so no single entry can grant the whole host tool surface.
 */
export function declaredToolAllows(entry: string, toolName: string): boolean {
  if (!entry.endsWith("*")) return entry === toolName;
  const stem = entry.slice(0, -1);
  return stem.length > 0 && toolName.startsWith(stem);
}

/**
 * The reserved namespace of the GRAPH FACE's own tools.
 *
 * Every graph tool this build ships is spelled `graph_` + name
 * (`graph_declare`, `graph_submit_outcome`, `graph_status`, `graph_audit`,
 * and `graph_control`), and the worker baseline
 * {@link WORKER_GRANTED_GRAPH_TOOLS} is drawn from the same namespace. Reserving
 * the PREFIX — rather than a list repeated here — is what keeps the rule
 * fail-closed for a graph tool this build has not shipped yet: a declaration
 * cannot admit it either, without anyone remembering to add it anywhere.
 */
export const GRAPH_TOOL_NAME_PREFIX = "graph_" as const;

/**
 * Whether one tool name belongs to the graph face's own reserved namespace.
 *
 * A NAME TEST, not a lookup: the boundary must answer for a name it has no
 * definition of (the call may never reach a registered tool), and the answer
 * must not depend on which tools a host happened to register.
 */
export function isGraphFaceToolName(toolName: string): boolean {
  return toolName.startsWith(GRAPH_TOOL_NAME_PREFIX);
}

/** Match host authorization or broker allow-lists without exposing orchestration tools. */
export function declaredToolsAllow(
  toolName: string,
  declared: readonly string[] | undefined,
): boolean {
  if (!isWorkerTaskTool(toolName)) return false;
  if (declared === undefined) return true;
  return declared.some(
    (entry) => typeof entry === "string" && declaredToolAllows(entry, toolName),
  );
}

export function workerTaskToolAllowed(
  toolName: string,
  _declared: readonly string[] | undefined,
  inherited?: readonly string[],
): boolean {
  return isWorkerTaskTool(toolName) &&
    (inherited === undefined || inherited.includes(toolName));
}

/**
 * The refusal one bound worker's non-granted tool call receives, or
 * `undefined` when the call may run.
 *
 * TOTAL and synchronous: with no boundary installed, with a granted name, with
 * no session on the call, and with a session the host bound as no worker's, the
 * answer is "run it" — the boundary only ever refuses a call it can attribute
 * to a dispatched worker, so a declarer or an unrelated session is unaffected.
 */
function workerToolRefusal(
  toolName: string,
  boundary: OutcomeWorkerToolBoundary | undefined,
  sessionId: string | undefined,
): string | undefined {
  if (boundary === undefined) return undefined;
  if (isGraphToolName(toolName) && boundary.granted.includes(toolName)) return undefined;
  if (sessionId === undefined || sessionId.length === 0) return undefined;
  const principal = boundary.principalOf(sessionId);
  if (principal === undefined) return undefined;
  let delegationTools: readonly GraphToolName[] = [];
  try {
    const resolved = boundary.delegationToolsOf?.(principal);
    if (resolved !== undefined) {
      delegationTools = resolved.filter(name => WORKER_DELEGATION_GRAPH_TOOLS.includes(name));
    }
  } catch {
    // An unreadable delegation grant never widens the worker boundary.
  }
  if (isGraphToolName(toolName) && delegationTools.includes(toolName)) return undefined;
  let presentationTools: readonly string[] = [];
  try {
    presentationTools = workerPresentationTools(boundary.presentationOf?.(principal));
  } catch {
    // An unreadable presentation never grants a capability entry point.
  }
  if (presentationTools.includes(toolName)) return undefined;
  let inherited: readonly string[] | undefined;
  try { inherited = boundary.inheritedToolsOf?.(principal); }
  catch { inherited = []; }
  if (workerTaskToolAllowed(toolName, undefined, inherited)) return undefined;
  return renderWorkerToolRefusal(
    toolName,
    [
      ...boundary.granted,
      ...delegationTools,
      ...presentationTools,
      ...(inherited ?? []).filter(isWorkerTaskTool),
    ],
    principal,
  );
}

/** Render one worker-tool refusal as the machine-readable tool result. */
function renderWorkerToolRefusal(
  toolName: string,
  granted: readonly string[],
  principal: OutcomeWorkerPrincipal,
): string {
  return JSON.stringify(
    {
      refused: true,
      code: WORKER_TOOL_FORBIDDEN_CODE,
      tool: toolName,
      graph_id: principal.graphId,
      attempt_id: principal.attemptId,
      granted_tools: [...granted],
      message:
        toolName +
        " refused [" +
        WORKER_TOOL_FORBIDDEN_CODE +
        "]: this call arrives from the session the host bound as the worker of attempt " +
        JSON.stringify(principal.attemptId) +
        " of graph " +
        JSON.stringify(principal.graphId) +
        ". Its worker entry points and resolved task-tool permissions are " +
        granted.join(", ") +
        ". The host determines the worker's task-tool grant independently of node tool lists. " +
        "recursive dispatch remains unavailable. " +
        "declaring or mutating a graph definition, reading the authoritative store " +
        "and controlling another attempt are the declaring/operating principal's " +
        "capabilities, not the worker's. Settle your own attempt's outcome with " +
        "graph_submit_outcome.",
    },
    null,
    2,
  );
}

/** How the host resolves the acting agent for one tool invocation. */
export interface OutcomeToolAttribution {
  /** The host's invocation holder. */
  readonly holder: HostInvocationHolder;
  /**
   * The holder for the session THIS call arrives from — the worker side of the
   * identity model. Entered in the same per-call async-local scope as the
   * invocation holder from the platform context, and read by the host worker
   * identity capability: the submission ingress captures the answer in the
   * call's own prologue (before its first await) and corroborates it with the
   * session the tool face threads from the same context. Omitting it leaves the
   * declared worker binding unable to name the session a submission arrives
   * from, and such a submission is refused rather than settled on its
   * credential alone.
   */
  readonly workerSession?: HostWorkerSessionHolder;
  /** Platform acting-agent resolver (`context.agent` wins when populated). */
  readonly getEffectiveAgent?: (sessionID?: string) => string;
  /**
   * THE WORKER-PRINCIPAL BOUNDARY.
   *
   * When installed, a call that arrives from a session this host bound as the
   * worker of a dispatched attempt is refused unless its tool name is in
   * `granted`. Omitted → the face grants every name (a host that cannot
   * substantiate a worker session has no worker principal to judge).
   */
  readonly workerBoundary?: OutcomeWorkerToolBoundary;
}

/**
 * Bind the outcome tool face to the host's invocation holder: every call runs
 * in its own async-local scope carrying the host's attribution of THIS
 * invocation and the worker session from the same platform context, so
 * concurrent calls never overwrite or clear each other's attribution across an
 * `await`. The submission ingress also CAPTURES the worker session in the
 * call's own synchronous prologue and requires it to agree with the session the
 * tool face threads from the same context.
 */
export function bindOutcomeToolInvocation<Tools extends Record<string, CanonicalToolDef>>(
  tools: Tools,
  attribution: OutcomeToolAttribution,
): Tools {
  const bound: Record<string, CanonicalToolDef> = {};
  for (const [name, def] of Object.entries(tools)) {
    bound[name] = withInvocation(name, def, attribution);
  }
  // The record's own type survives the bind, but the per-entry argument type
  // does not: `Object.entries` erases each entry to `CanonicalToolDef`, so
  // `withInvocation` instantiates `Args` with its default `z.ZodRawShape`, not
  // each entry's declared shape. Parsing still enforces the entry's own schema
  // at runtime; what is absent is the static tie between `parsed.data` and the
  // body's declared arguments. Threading that type through would need a cast
  // this module does not take, so nothing here may claim the tie.
  return Object.assign({ ...tools }, bound);
}

/**
 * Report what one control follow-up did, in one log line.
 *
 * A re-execution is named as such — a NEW RUN was minted — because an operator
 * reading "resumed" must be able to tell it from continuing the run that was
 * already there; refusals are counted and named by code so a follow-up that
 * could not launch is visible instead of silently absent.
 */
export function reportControlContinuation(graphId: string, result: OutcomeResumeResult): void {
  if (result.kind === "refused") {
    withLogScope({ graphId }, () =>
      logEvent("tool.control-continuation", {
        kind: "refused",
        refusals: result.refusals.map((entry) => entry.code),
      }),
    );
    return;
  }
  withLogScope({ graphId }, () =>
    logEvent("tool.control-continuation", {
      kind: result.kind,
      dispatched: result.dispatched.length,
      refusals: result.refusals.map((entry) => entry.code),
      ...(result.kind === "resumed" && result.reexecuted !== undefined
        ? {
          fromRunId: result.reexecuted.fromRunId,
          runId: result.reexecuted.runId,
          runSeq: result.reexecuted.runSeq,
          planRevision: result.reexecuted.planRevision,
        }
        : {}),
    }),
  );
}

/**
 * Hand a graph's cancel intents to the platform after a `graph_control` call.
 */
export function withCancelDelivery<Tools extends Record<string, CanonicalToolDef>>(
  tools: Tools,
  host: {
    deliverCancelIntents(graphId: string): Promise<OutcomeCancelDeliveryReport>;
    continueAfterControl(graphId: string): Promise<void>;
    releaseControlTerminatedAttempts(graphId: string): Promise<void>;
  },
): Tools {
  const control = tools["graph_control"];
  if (control === undefined) return tools;
  const inner = control.execute;
  return Object.assign({ ...tools }, {
    graph_control: {
      ...control,
      async execute(args: Record<string, unknown>, context: CanonicalToolContext) {
        const result = await inner(args, context);
        // ONLY AN APPLIED COMMAND DELIVERS. The answer's own `kind` is the service's
        // verdict: a refusal (no attribution, a caller that is not the declarer, an
        // unknown graph, an attempt that already settled) recorded nothing, and a
        // thrown store failure reached no platform either — neither has an intent to
        // hand over, and delivering on one would let an unauthorized caller make the
        // host ask a platform to stop a graph it does not own.
        const applied = readAppliedControl(requestedGraphIdOf(args), result);
        if (applied !== undefined) {
          // EACH FOLLOW-UP IS ISOLATED. The control command is already durable;
          // one follow-up failing must not skip the independent steps after it
          // (cancel delivery still runs when release throws, and a retry still
          // continues when either earlier step throws). Every failure is logged
          // with its stage and never turns the applied command into a failed
          // tool result.
          const runStep = async (stage: string, action: () => Promise<void>): Promise<void> => {
            try {
              await action();
            } catch (error) {
              withLogScope({ graphId: applied.graphId }, () =>
                logEvent("tool.control-follow-up-threw", {
                  failure: stage + ": " + errorText(error),
                }),
              );
            }
          };
          await runStep("release", () =>
            host.releaseControlTerminatedAttempts(applied.graphId),
          );
          await runStep("cancel-delivery", async () => {
            reportCancelDelivery(await host.deliverCancelIntents(applied.graphId));
          });
          // ONLY A RETRY LEAVES WORK TO HAND OVER: the effects it just wrote (a
          // superseded attempt's successor) or the order to mint a new run.
          // `continueAfterControl` is total — it reports a graph it cannot
          // continue to the host's log and never throws — so an applied
          // command is never turned into a failed tool result here.
          if (applied.command === "retry") {
            await runStep("continue", () => host.continueAfterControl(applied.graphId));
          }
        }
        return result;
      },
    },
  });
}

/**
 * The graph ONE `graph_control` call named, or `""` when the call carries none.
 *
 * The command's own zod shape requires a non-empty `graph_id`, but this wrapper
 * receives a record it did not parse itself: the graph the call named is read
 * here so the answer is corroborated against it, and a call with no usable
 * `graph_id` answers `""`, which the reader refuses.
 */
function requestedGraphIdOf(args: Record<string, unknown>): string {
  const graphId = args["graph_id"];
  return typeof graphId === "string" ? graphId : "";
}

/**
 * Bound workers with delegation tools may control ONLY graphs declared by
 * their own session, including approval commands (`approve`/`reject`).
 * Checked before `applyGraphControl` so cross-owner approval exceptions cannot
 * reach parent or sibling graphs and cannot leak their attempt identifiers.
 */
function workerGraphControlScopeRefusal(
  toolName: string,
  args: Record<string, unknown>,
  boundary: OutcomeWorkerToolBoundary | undefined,
  sessionId: string | undefined,
): string | undefined {
  if (toolName !== "graph_control" || boundary === undefined) return undefined;
  if (sessionId === undefined || sessionId.length === 0) return undefined;
  const principal = boundary.principalOf(sessionId);
  if (principal === undefined) return undefined;
  const graphId = requestedGraphIdOf(args);
  let owns = false;
  try {
    owns = graphId.length > 0 && boundary.ownsGraph?.(sessionId, graphId) === true;
  } catch {
    owns = false;
  }
  if (owns) return undefined;
  return JSON.stringify(
    {
      kind: "refused",
      graphId,
      refusals: [
        {
          code: "control-not-authorized",
          path: "$.principal",
          message:
            `graph-control refused [control-not-authorized]: dispatched worker session ` +
            `${JSON.stringify(sessionId)} may control only graphs declared by its own session; ` +
            `graph ${JSON.stringify(graphId)} is outside this worker's scope`,
        },
      ],
    },
    null,
    2,
  );
}

/**
 * Report what one cancel delivery established, per attempt.
 *
 * `confirmed` is the platform's own substantiation; every other state leaves the execution
 * visible and unsettled, which is what the log line says rather than rounding it into "cancelled".
 */
function reportCancelDelivery(report: OutcomeCancelDeliveryReport): void {
  if (report.entries.length === 0 && report.blocked === undefined) return;
  withLogScope({ graphId: report.graphId }, () =>
    logEvent("tool.cancel-delivery", {
      ...(report.blocked === undefined ? {} : { blocked: report.blocked }),
      entries: report.entries.map((entry) => entry.attemptId + ":" + entry.state),
    }),
  );
}


/**
 * The refusal a tool call with a MALFORMED ARGUMENT RECORD receives.
 *
 * THE ARGUMENT RECORD IS THE ONE UNVALIDATED VALUE ON THIS SEAM. The platform
 * parses a tool's declared shape before it calls, but this wrapper is exported
 * and receives whatever the platform hands it; re-labelling that value as the
 * declared record (an `as`) merged "the platform validated this" and "an
 * arbitrary object arrived" into one program. The wrapper therefore VALIDATES
 * the record against the tool's OWN zod shape and answers this refusal instead
 * of forwarding it. Stable identifier; wording is not API.
 */
export const TOOL_ARGUMENT_REFUSED_CODE = "tool-argument-malformed" as const;

/** Render one malformed-argument refusal as the machine-readable tool result. */
function renderToolArgumentRefusal(toolName: string, issues: readonly string[]): string {
  return JSON.stringify(
    {
      refused: true,
      code: TOOL_ARGUMENT_REFUSED_CODE,
      tool: toolName,
      issues: [...issues],
      message:
        toolName +
        " refused [" +
        TOOL_ARGUMENT_REFUSED_CODE +
        "]: the argument record this call carried does not satisfy the tool's own " +
        "declared shape" +
        (issues.length === 0 ? "" : " (" + issues.join(", ") + ")") +
        " — nothing ran, because a tool body only ever receives a record its own " +
        "schema accepted.",
    },
    null,
    2,
  );
}

function withInvocation<Args extends z.ZodRawShape>(
  name: string,
  def: CanonicalToolDef<Args>,
  attribution: OutcomeToolAttribution,
): CanonicalToolDef<Args> {
  const inner = def.execute;
  // THE TOOL'S OWN SHAPE, KEPT AS A SCHEMA. `passthrough` so a record the
  // platform enriched with keys the schema does not declare reaches the body
  // exactly as it did before: only the DECLARED arguments are checked.
  const schema = z.object(def.args).passthrough();
  return {
    ...def,
    async execute(args: unknown, context: CanonicalToolContext) {
      const agent =
        context?.agent && context.agent.length > 0
          ? context.agent
          : (attribution.getEffectiveAgent?.(context?.sessionID) ?? "");
      const identity = hostInvocationIdentity(context?.sessionID, agent);
      // THE WORKER SIDE, FROM THE SAME PLATFORM CONTEXT. The session is taken
      // RAW — the invocation identity also needs an agent, while the worker
      // binding is the session the platform itself attributes the call to. An
      // empty/absent session runs the call under no session, and a submission
      // under no session is refused by name rather than settled on its
      // credential alone.
      //
      // SCOPED, NOT SHARED. Both holders run this call in its own async-local
      // context, so concurrent calls cannot overwrite or clear each other's
      // identity/session across an `await`, and `finally` is unnecessary: the
      // scope ends with the returned promise.
      const call = async (): Promise<string | ToolResult> => {
        // THE WORKER BOUNDARY RUNS BEFORE THE TOOL BODY. A bound worker's call
        // to anything but its delivery channel is answered here, so no parse,
        // no compile, no store read and no write happens for it — and the
        // refusal is derived from the host's own binding of the session, never
        // from an argument the caller chose.
        const refused = workerToolRefusal(
          name,
          attribution.workerBoundary,
          context?.sessionID,
        );
        if (refused !== undefined) return refused;
        // THE DECLARED SHAPE IS ENFORCED, NOT ASSERTED. `args` is the one value
        // this wrapper did not parse; the tool's own schema is what turns it
        // into the body's declared argument type. A record the platform already
        // parsed satisfies the same schema, so a legitimate call is unchanged;
        // anything else is refused BY NAME instead of being re-labelled.
        const parsed = schema.safeParse(args);
        if (!parsed.success) {
          return renderToolArgumentRefusal(
            name,
            parsed.error.issues.map((issue) => issue.path.join(".") + ":" + issue.code),
          );
        }
        const controlScopeRefusal = workerGraphControlScopeRefusal(
          name,
          parsed.data,
          attribution.workerBoundary,
          context?.sessionID,
        );
        if (controlScopeRefusal !== undefined) return controlScopeRefusal;
        return await inner(parsed.data, context);
      };
      return attribution.holder.run(identity, () =>
        attribution.workerSession === undefined
          ? call()
          : attribution.workerSession.run(context?.sessionID, call),
      );
    },
  };
}
