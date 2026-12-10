/**
 * Outcome-graph runtime factory for the dsh entry.
 *
 * The entry owns host context and boot wiring; this module owns one workspace's
 * declared-graph host/application/toolset construction. Dependencies are passed
 * explicitly so platform code does not import entry code and the entry's apply
 * path stays focused on lifecycle wiring.
 */

import type { CanonicalToolDef } from "../../../types.ts";
import { GraphApplication } from "../../../../graph/application/graph-application.ts";
import { GraphWait } from "../../../../graph/application/graph-wait.ts";
import { createGraphWaitTool } from "../../../../graph/tools/wait.ts";
import type { OutcomeHost } from "../../../../graph/host/outcome-host.ts";
import { graphStoreRoot } from "../../../../graph/store/schema.ts";
import { findGraphWorkerRole, workerDelegationToolsForRole } from "../../../../graph/policy/worker-delegation.ts";
import {
  COMPLETION_POLICY_AUTHORIZATION_ENV,
  describeCompletionPolicyIssue,
} from "../../../../graph/policy/declarations.ts";
import type { ResolvedRole } from "../../../../types.ts";
import type { createSubLogger } from "../../../../logger.ts";
import { roleboxDataDir } from "../../../paths.ts";
import { createGraphNotificationSender } from "../../../graph-notifications.ts";
import { DshOutcomeDelivery } from "../execution/outcome-dispatch.ts";
import { prepareDshGraphWorkerExecutionPrompt } from "../execution/worker-prompt.ts";
import { roleToolPreload } from "../preset-discovery.ts";
import type { installDshGraphWorkerBoundary } from "../execution/graph-worker.ts";
import type { DshAgentRegistrar } from "../roles/agent-registrar.ts";
import type { DshSessionAdapter } from "../session/session.ts";
import type { createDshMemoryContext } from "../memory/memory-context.ts";
import type { createDshComputerContext } from "../context/computer-context.ts";
import type { createDshBrowseContext } from "../context/browse-context.ts";

type DeliveryOptions = ConstructorParameters<typeof DshOutcomeDelivery>[0];

export interface DshGraphRuntimeDeps {
  readonly resolvedRoles: ResolvedRole[];
  readonly publishedToolNames: Map<string, string>;
  readonly canonicalToolNames: Map<string, string>;
  readonly registrar: DshAgentRegistrar;
  readonly hasSystemPrompt: boolean;
  readonly memoryContext: ReturnType<typeof createDshMemoryContext>;
  readonly computerContext: ReturnType<typeof createDshComputerContext>;
  readonly browseContext: ReturnType<typeof createDshBrowseContext>;
  readonly workerBoundary: ReturnType<typeof installDshGraphWorkerBoundary> | undefined;
  readonly sessionAdapter: DshSessionAdapter;
  readonly subscribeExecutionEvents: NonNullable<DeliveryOptions["subscribeExecutionEvents"]>;
  readonly readExecutionEvents: NonNullable<DeliveryOptions["readExecutionEvents"]>;
  readonly subagents: DeliveryOptions["subagents"];
  readonly parentResolver: (sessionId: string) => unknown;
  readonly agentToolDiscovery: (sessionId: string) => "native" | "discover" | "absent";
  readonly sessionUsesDiscoveryPreset: (sessionId: string | undefined) => boolean;
  readonly isGraphWorkerSession: (sessionId: string | undefined) => boolean;
  readonly workerTaskToolName: (sessionId: string | undefined, workerRoleId: string) => string[];
  readonly effectiveGraphAgent: (sessionID?: string) => string;
  readonly notifyRoleboxChanged: (reason: "graph") => void;
  readonly log: ReturnType<typeof createSubLogger>;
}

export function openDshGraphRuntime(
  deps: DshGraphRuntimeDeps,
  workspace: string,
) {
  const {
    resolvedRoles,
    publishedToolNames,
    canonicalToolNames,
    registrar,
    memoryContext,
    computerContext,
    browseContext,
    workerBoundary,
    sessionAdapter,
    agentToolDiscovery,
    sessionUsesDiscoveryPreset,
    workerTaskToolName,
    effectiveGraphAgent,
    notifyRoleboxChanged,
    log,
  } = deps;
  let outcomeHost: OutcomeHost | undefined;
  const outcomeDelivery = new DshOutcomeDelivery({
    subscribeExecutionEvents: deps.subscribeExecutionEvents,
    readExecutionEvents: deps.readExecutionEvents,
    subagents: deps.subagents,
    // Execution context travels with the attempt; the worker boundary puts
    // the target role into the child's scoped system section before its first turn.
    workerExecutionPrompt: (request) => {
      const prompt = prepareDshGraphWorkerExecutionPrompt(resolvedRoles, request.agent, workspace,
        request.declaredTools, request.toolPresentation, publishedToolNames);
      const memory = deps.hasSystemPrompt ? "" : memoryContext.render({ session: { header: { cwd: workspace } } }, request.agent, request);
      const computer = deps.hasSystemPrompt ? "" : computerContext({ session: { header: { cwd: workspace } } }, request.agent, request);
      // The fallback path carries the browse workflow block too: a headless
      // profile has no system-prompt registry, and a worker that may browse
      // must still read the snapshot/act/verify rules.
      const browse = deps.hasSystemPrompt ? "" : browseContext({ session: { header: { cwd: workspace } } }, request.agent, request);
      return [prompt, memory, computer, browse].filter(Boolean).join("\n\n");
    },
    composeRequest: (agent, request, workerExecutionPrompt) =>
      registrar.composeSpawnRequest(agent, request, workerExecutionPrompt),
    startWorker: async (label, start, request) => workerBoundary!.start(label, start, {
      ...request,
      delegationTools: workerDelegationToolsForRole(resolvedRoles, request.agent, publishedToolNames),
    }),
    parentResolver: deps.parentResolver,
    onStartFailed: (_request, effect, reason) => {
      outcomeHost?.reportDeliveryFailure(effect, reason);
    },
    onStarted: (_request, effect, execution) => {
      // The platform named the subagent run it created: the host records the
      // FACT, which is what lets a restart reconcile the effect instead of
      // reporting it as an unknown create.
      outcomeHost?.confirmExecution(effect, execution);
    },
    onSettled: (settlement) => {
      const { request } = settlement;
      outcomeHost?.recordExecutionObservation(request.graphId, request.attemptId);
      if (settlement.kind === "failed") {
        void outcomeHost?.failObservedExecution(request.graphId, request.nodeId, request.attemptId)
          .catch((error: unknown) => log.warn("Graph failure settlement failed", { error: error instanceof Error ? error.message : String(error) }));
        log.warn("dsh outcome dispatch: attempt did not complete", {
          graphId: request.graphId,
          nodeId: request.nodeId,
          attemptId: request.attemptId,
          reason: settlement.reason,
        });
        return;
      }
      // THE ONE ENTRY FOR "THE EXECUTION ENDED" (DEFECT 2). The run reached its
      // end; whether that end SETTLES the attempt is the host's decision, and
      // the outcome may come from the plan's pinned completion OR from the
      // outcome the WORKER'S OWN LAST TURN declared. `complete` alone could not
      // do that: an attempt whose worker answered in prose had no channel at
      // all.
      void outcomeHost
        ?.settleFinishedAttempt(request.graphId, request.attemptId)
        .then((report) => {
          // Any settlement moves the graph state the console renders.
          notifyRoleboxChanged("graph");
          log.debug("dsh outcome completion settled", {
            graphId: request.graphId,
            attemptId: request.attemptId,
            kind: report.kind,
            // WHICH CHANNEL SETTLED IT, when one did: the plan's pinned
            // completion or the worker-declared outcome. `unsettled` is the
            // honest third answer, and its reason is logged so a stranded
            // attempt is diagnosable from the boot log alone.
            ...(report.kind === "settled" ? { channel: report.channel } : {}),
            ...(report.kind === "unsettled" ? { reason: report.reason } : {}),
          });
        })
        .catch((err: unknown) => {
          log.warn("dsh outcome completion failed", {
            graphId: request.graphId,
            attemptId: request.attemptId,
            error: err instanceof Error ? err.message : String(err),
          });
        });
    },
  });
  // THE HOST'S OWN STATE ROOT IS NOT THE WORKSPACE. A dispatched worker runs
  // with the workspace as its root, so keeping the store under
  // `<workspace>/.rolebox/state` handed every worker the directory. This is the
  // one path-shaped part of the boundary — `credential-vault.ts` states why it
  // is not isolation by itself and what the vault does NOT put on disk.
  const outcomeStoreRoot = graphStoreRoot(roleboxDataDir(), workspace);
  // THE SHIPPED CAPABILITY SET IS BUILT ONCE AND SHARED (P4 items 1, 3, 4).
  //
  // ONE validator registry and ONE completion-policy registry are handed to the
  // HOST (the run path) and to the TOOLSET (graph_declare's compile step), so
  // compile and run resolve against the same source of truth: a plan can only
  // pin a registration this process will look up at acceptance, and a natural
  // mapping can only be authorized by a policy revision this process installed.
  //
  // WHY THE ENVIRONMENT IS THE AUTHORIZATION SURFACE. Completion policies are
  // declarations in reviewed source; the operator who launches the host
  // authorizes exact `id@revision` pairs through
  // `ROLEBOX_GRAPH_COMPLETION_POLICIES` (see
  // `src/graph/policy/declarations.ts`, which documents the JSON document).
  // Nothing in a graph declaration, a workspace file or a worker submission can
  // add an authorization: the loader recomputes each digest from the reviewed
  // or operator-declared body and installs nothing else. With no configuration
  // the registry is EMPTY and a natural mapping that requests an `id@revision`
  // is refused as `completion-policy-unknown` (the id is not installed);
  // `completion-policy-unavailable` names the other two shapes — a natural
  // mapping with no `completion_policy` request at all, or a compile with no
  // policy registry handed to it. Never silently downgraded to explicit.
  //
  // THE TRUSTED COMMAND POLICY, when an operator configures one, is what a
  // `command-exit` acceptance requirement is judged by; it is host
  // configuration keyed by (graph, node, outcome), so a worker can neither
  // author nor select the command.
  const graphWait = new GraphWait(outcomeStoreRoot);
  const sendGraphNotification = createGraphNotificationSender(sessionAdapter);
  const graphApplication = GraphApplication.open({
    notifications: {
      send: async notification => {
        // Dispatched graph workers wait synchronously in-turn via graph_wait;
        // sending async followup notifications would either wake a settled
        // worker redundantly or retry forever once DSH disposes the worker.
        if (deps.isGraphWorkerSession(notification.sessionId) || outcomeHost?.workerPrincipalOf(notification.sessionId)) {
          return true;
        }
        return sendGraphNotification(notification);
      },
    },
    workspaceDir: workspace,
    storeRoot: outcomeStoreRoot,
    deliver: outcomeDelivery.deliver,
    defaultWorkerToolPresentation: { mode: "native" },
    workerDelegationToolsOf: (_invocation, workerRoleId) =>
      workerDelegationToolsForRole(resolvedRoles, workerRoleId, publishedToolNames),
    workerToolPresentationOf: (invocation, workerRoleId, authorized) => {
      if (invocation.sessionId !== undefined) {
        const discovery = agentToolDiscovery(invocation.sessionId);
        if (discovery === "native") return undefined;
        if (discovery === "absent") {
          // During recovery the declaring agent may not have resumed yet. Its
          // recorded preset, when known, is authoritative over the host default.
          return sessionUsesDiscoveryPreset(invocation.sessionId)
            ? { mode: "discover", preload: [] }
            : undefined;
        }
      } else {
        // No declaring session: only a recorded discovery preset can decide.
        return sessionUsesDiscoveryPreset(undefined)
          ? { mode: "discover", preload: [] }
          : undefined;
      }
      const role = findGraphWorkerRole(resolvedRoles, workerRoleId);
      const preload = roleToolPreload(role?.config, publishedToolNames).filter(name => authorized?.includes(name));
      return { mode: "discover", preload };
    },
    workerTaskToolsOf: (invocation, workerRoleId) =>
      workerTaskToolName(invocation.sessionId, workerRoleId),
    // The registry and the credential RECORDS are durable; no credential VALUE
    // is (the vault default), because this host cannot substantiate the
    // platform boundary a durable value would need.
    //
    // THE SHIPPED ACCEPTANCE PRIMITIVES (P4 items 2 and 4): schema, artifact,
    // command exit and human approval are installed here, each with a real
    // implementation, and the SAME registry is handed to the toolset below so a
    // declaration is compiled against exactly what the run path can check.
    env: process.env,
    // Natural completion is authorized by the operator's configuration, and the
    // run path corroborates a plan's pinned revision against the same registry
    // graph_declare compiled with.

    declareInvocationIdentity: false,
    // The platform's own child-session fact, read back from the confirmed
    // execution: for a local dsh run the run id IS the published child session
    // id, so the worker of an attempt is the session `onStarted` reported.
    workerSessionOf: (execution) => execution.executionId,
    // THE PLATFORM PORTS (P2 part 2 / F3). The dispatch adapter's own question
    // — "does an execution already exist for this stable effect id, and which
    // one?" — is answered from the dsh child listing by the run's durable label,
    // and the boot sweep's terminal read and re-subscribe are installed too.
    // dsh's answers are what the platform can substantiate: the query can NAME
    // an execution and can never prove one absent, the terminal read is
    // `unknown` (no durable outcome exists on the surface rolebox consumes),
    // and the watch is `unsupported` (a run's result promise belongs to the
    // process that started it). Each of those is REPORTED by the host, never
    // rounded into a launch, a settlement or a silent strand.
    query: outcomeDelivery.executionQuery,
    observeExecution: outcomeDelivery.observeExecution,
    // THE PLATFORM'S READING OF THE WORKER'S OWN LAST TURN (DEFECT 2): the
    // outcome an execution that ended WITHOUT its pinned completion declared
    // for itself. The adapter records a reading exactly where it already reads
    // the child's events (the execution-query prime and the completion watch)
    // and answers `unavailable` for an execution it has not read — never a
    // guess, and never a credential.
    derivedOutcomeOf: outcomeDelivery.derivedOutcomeOf,
    watchCompletion: outcomeDelivery.watchCompletion,
    // THE PLATFORM CANCEL PORT (P3). A trusted cancel command's durable intents
    // are handed to dsh through this: a run THIS process started is aborted
    // through its run handle and confirmed by its own `result` promise
    // (`stopReason === "aborted"`); a run it did not start is answered
    // `unsupported` or `requested` — never "cancelled" — because dsh's
    // `interrupt()` returns void and substantiates nothing.
    cancelExecution: outcomeDelivery.cancelExecution,
  });
  outcomeHost = graphApplication.host;

  const capabilities = graphApplication.capabilities;
  for (const issue of capabilities.completionPolicyIssues) {
    log.warn("dsh outcome graph: completion-policy configuration", {
      issue: describeCompletionPolicyIssue(issue),
    });
  }
  for (const issue of capabilities.approvalPolicyIssues) {
    log.warn("graph approval-policy configuration", { issue });
  }
  for (const issue of capabilities.commandPolicyIssues) {
    log.warn("dsh outcome graph: trusted command policy", {
      index: issue.index,
      issue: issue.message,
    });
  }
  log.info("dsh outcome graph capabilities installed", {
    validators: capabilities.validatorIds.join(","),
    commandBindings: capabilities.commandBindings,
    completionPolicies: capabilities.authorizedCompletionPolicies
      .map((ref) => ref.id + "@" + ref.revision)
      .join(","),
    completionPolicyEnv: COMPLETION_POLICY_AUTHORIZATION_ENV,
  });

  // The outcome toolset: the four entries that operate on a DECLARED graph.
  // No manager / dispatch seam is injected, so it can never build a legacy
  // engine; the outcome deps are the host layer above.
  const runtimeTools: Record<string, CanonicalToolDef> = {
    ...graphApplication.createTools(
      effectiveGraphAgent,
      () => notifyRoleboxChanged("graph"),
    ),
    ...outcomeHost.bindTools({ graph_wait: createGraphWaitTool(graphWait) }, effectiveGraphAgent),
  };
  // Boot recovery for declared graphs: a graph interrupted by the previous
  // process is continued from its persisted state, and one that was declared
  // but never started gets its first execution — through the same runtime entry
  // the declaration seam uses. The sweep names each graph's recorded declaring
  // invocation, so a pending effect re-arms under the parent it belongs to.
  // Best-effort: a failure is logged, never gates boot.
  void outcomeHost
    .recoverDeclaredGraphs()
    .then(async (report) => {
      // THE AWAITING INVENTORY IS CONSUMED, NOT JUST PRINTED (F4). Every
      // confirmed execution the sweep is still waiting on is handed back to the
      // platform adapter, which re-subscribes where dsh supports it and reports
      // the ones it cannot keep observing. On dsh the watch is `unsupported`
      // (a run's result promise belongs to the process that started it), so the
      // report names each execution nobody is listening to — the observable
      // block, never a silent strand — and the next boot sweep re-asks.
      const watching = await outcomeHost?.retainAwaitingCompletions(
        report.awaitingCompletion,
        { onSettled: () => notifyRoleboxChanged("graph") },
      );
      if (
        watching !== undefined &&
        (watching.watched.length > 0 ||
          watching.settled.length > 0 ||
          watching.unwatched.length > 0)
      ) {
        log.warn("dsh outcome graph observation", {
          watched: watching.watched,
          settled: watching.settled,
          unwatched: watching.unwatched.map(
            (entry) =>
              entry.graphId + ":" + entry.attemptId + ":" + entry.executionId,
          ),
        });
      }
    })
    .catch((err: unknown) => {
      log.warn("dsh outcome graph recovery failed", {
        error: err instanceof Error ? err.message : String(err),
      });
    });

  return { host: outcomeHost, application: graphApplication, waiter: graphWait, delivery: outcomeDelivery,
    tools: runtimeTools, workspace, storeRoot: outcomeStoreRoot };
}
