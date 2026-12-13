/**
 * Optional web-console wiring for the dsh entry.
 *
 * Everything here runs only when the host mounts the optional `webServer`
 * service: the state/log directory watchers that feed the SSE change channel,
 * and the composed `/rolebox` route plus the separate `/rolebox/logs` route.
 * Extracted from `src/entries/dsh.ts` with identical registration order,
 * flags, logs and failure degradation.
 *
 * @module
 */

import type { RoleboxDirectories } from "../../../factory.ts";
import type { ResolvedFunction, ResolvedRole } from "../../../../types.ts";
import type { Logger } from "../../../../logger.ts";
import type { LoopCoordinator } from "../../../../loop/coordinator.ts";
import type { CopilotDraftFragment } from "../../../../copilot/types.ts";
import type { DshAgentRegistrar } from "../roles/agent-registrar.ts";
import type { DshRoleSwitcher } from "../roles/role-switcher.ts";
import type { DshSessionAdapter } from "../session/session.ts";
import type { DshPluginContext } from "./plugin-contract.ts";
import type { DshPluginConfig } from "./plugin-config.ts";
import type { DshWebServerRouteRegistrar } from "../web/routes/web-route-contract.ts";
import type { RoleboxChangeReason } from "../web/routes/web-rolebox-monitor-route.ts";
import {
  DshRoleSwitchWebRoute,
  ROLE_SWITCH_ROUTE_PREFIX,
} from "../web/routes/web-role-switch-route.ts";
import { DshRoleboxMonitorWebRoute } from "../web/routes/web-rolebox-monitor-route.ts";
import {
  DshRoleboxLogsWebRoute,
  ROLEBOX_LOGS_ROUTE_PREFIX,
} from "../web/routes/web-rolebox-logs-route.ts";
import { DshCopilotSuggestWebRoute } from "../web/routes/web-copilot-route.ts";
import { createCopilotSuggester } from "../web/copilot-suggest.ts";
import { watchRoleboxState } from "../web/watch-rolebox-state.ts";
import { DshRoleboxReloader } from "../roles/rolebox-reload.ts";
import { probeLlm } from "./service-probes.ts";
import { readLiveEngineGraphs } from "../../../state/engine.ts";
import { stateDirFor } from "../../../../utils/state-paths.ts";
import { metrics } from "../../../../dispatch/persistence/metrics.ts";
import { watchLogSource } from "../../../../log/index.ts";

/**
 * Mutable change-signal sink for the web console's `/rolebox/events` channel.
 *
 * Producers are constructed before the monitor route exists, so the sink is a
 * no-op until bound; the reason is purely a label for the console's status
 * line.
 */
export type DshRoleboxChangeReason = RoleboxChangeReason;

export interface DshRoleboxChangeBus {
  notify(reason: DshRoleboxChangeReason): void;
  bind(sink: (reason: DshRoleboxChangeReason) => void): void;
}

export function createRoleboxChangeBus(): DshRoleboxChangeBus {
  let sink: (reason: DshRoleboxChangeReason) => void = () => {};
  return {
    notify: (reason) => sink(reason),
    bind: (next) => {
      sink = next;
    },
  };
}

/**
 * Arm the state-directory and log-source watchers when the web server exists.
 *
 * Both watchers only feed the web console SSE channel; a headless host mounts
 * no webServer, so they are not armed at all.
 */
export function armDshWebWatchers(options: {
  readonly webServer: DshWebServerRouteRegistrar | undefined;
  readonly changes: DshRoleboxChangeBus;
  readonly disposers: Array<() => void>;
}): void {
  if (!options.webServer) return;
  options.disposers.push(
    watchRoleboxState(process.cwd(), () => {
      options.changes.notify("file");
    }),
  );
  options.disposers.push(
    watchLogSource(undefined, () => {
      options.changes.notify("log");
    }),
  );
}

/** Registration outcome flags reported on the plugin stats. */
export interface DshWebSurfaceRegistration {
  readonly webRouteRegistered: boolean;
  readonly monitorRouteRegistered: boolean;
  readonly logsRouteRegistered: boolean;
}

export interface DshWebSurfaceOptions {
  readonly ctx: DshPluginContext;
  readonly webServer: DshWebServerRouteRegistrar | undefined;
  readonly config: DshPluginConfig;
  readonly dirs: RoleboxDirectories;
  readonly log: Logger;
  readonly resolvedRoles: ResolvedRole[];
  readonly roleFunctionsMap: Map<string, ResolvedFunction[]>;
  readonly registrar: DshAgentRegistrar;
  readonly registerRoleSnapshotTools: (roles: ResolvedRole[]) => number;
  readonly refreshSkillCatalog: () => void;
  readonly roleSwitcher: DshRoleSwitcher;
  readonly actingRole: (sessionId: string) => string | null;
  readonly sessionAdapter: DshSessionAdapter;
  readonly projectCopilotFragment: CopilotDraftFragment | undefined;
  readonly globalCopilotFragment: CopilotDraftFragment | undefined;
  readonly loopCoordinator: LoopCoordinator;
  readonly changes: DshRoleboxChangeBus;
  readonly disposers: Array<() => void>;
}

/** Register the composed `/rolebox` route and the `/rolebox/logs` route. */
export function registerDshWebSurfaces(
  options: DshWebSurfaceOptions,
): DshWebSurfaceRegistration {
  const {
    ctx,
    webServer,
    config,
    dirs,
    log,
    resolvedRoles,
    roleFunctionsMap,
    registrar,
    registerRoleSnapshotTools,
    refreshSkillCatalog,
    roleSwitcher,
    actingRole,
    sessionAdapter,
    projectCopilotFragment,
    globalCopilotFragment,
    loopCoordinator,
    changes,
    disposers,
  } = options;
  let webRouteRegistered = false;
  let monitorRouteRegistered = false;
  let logsRouteRegistered = false;
  if (!webServer) {
    log.debug(
      "No host web server service on ctx — skipping /rolebox route registration",
    );
    return { webRouteRegistered, monitorRouteRegistered, logsRouteRegistered };
  }

  // Composed `/rolebox` prefix route: role-switch surface + monitor surface +
  // copilot suggestion path. The real host webserver rejects a duplicate
  // `(kind, path)` registration, so these MUST share one registration.
  try {
    const roleboxReloader = new DshRoleboxReloader({
      directories: dirs,
      resolvedRoles,
      roleFunctionsMap,
      registrar,
      refreshRoleSnapshotTools: registerRoleSnapshotTools,
      refreshSkills: refreshSkillCatalog,
      ...(config.defaultRole ? { defaultRole: config.defaultRole } : {}),
    });
    const roleSwitchRoute = new DshRoleSwitchWebRoute(
      roleSwitcher,
      ctx.sessions,
      { reload: () => roleboxReloader.reload() },
    );
    // Composer draft suggester. The optional llm service is re-probed per
    // request so a late-mounted service is observed; absent still degrades to
    // `disabled/llm-unavailable` on the route instead of failing the boot.
    if (!probeLlm(ctx)) {
      log.debug(
        "No host llm service on ctx — copilot draft suggestions disabled until mounted",
      );
    }
    const suggestRoute = new DshCopilotSuggestWebRoute(
      createCopilotSuggester({
        roles: resolvedRoles,
        activeRole: actingRole,
        defaultRoleId: config.activeRole,
        sessionClient: sessionAdapter,
        llmProvider: () => probeLlm(ctx),
        projectFragment: projectCopilotFragment,
        globalFragment: globalCopilotFragment,
      }),
    );
    const monitorRoute = new DshRoleboxMonitorWebRoute(
      roleSwitcher,
      ctx.sessions,
      loopCoordinator,
      process.cwd(),
      {
        // ONE `/rolebox` prefix registration for every host surface. The
        // suggester owns its exact path for every method (so a non-POST
        // reaches its 405); every other request falls through to the
        // role-switch handler.
        delegate: (req, res) => {
          if (suggestRoute.owns(req)) return suggestRoute.handle(req, res);
          return roleSwitchRoute.handle(req, res);
        },
        readEngineGraphs: (workspaceDir, sessionId) =>
          readLiveEngineGraphs(stateDirFor(workspaceDir), sessionId),
        metricsSnapshot: () => metrics.snapshot(),
      },
    );
    // From here on, every producer's signal reaches the SSE channel. Set
    // before `register` so no change can be missed between the two.
    changes.bind((reason) => monitorRoute.notifyChanged(reason));
    const dispose = monitorRoute.register(webServer);
    disposers.push(dispose);
    webRouteRegistered = true;
    monitorRouteRegistered = true;
    log.info("Rolebox routes registered on host web server", {
      prefix: ROLE_SWITCH_ROUTE_PREFIX,
      surfaces: "role-switch + monitor + copilot draft",
    });
  } catch (err) {
    log.warn("Rolebox route registration failed — degrading", {
      error: err instanceof Error ? err.message : String(err),
    });
  }

  // The log view (`GET /rolebox/logs`) is its OWN prefix registration on a
  // SEPARATE try/catch, so a failure of either surface leaves the other (and
  // the plugin) running.
  try {
    // No `logDir` / `logFile`: the route reads wherever the logging kernel
    // writes; the source is never taken from a request.
    const logsRoute = new DshRoleboxLogsWebRoute();
    disposers.push(logsRoute.register(webServer));
    logsRouteRegistered = true;
    log.info("Rolebox logs route registered on host web server", {
      prefix: ROLEBOX_LOGS_ROUTE_PREFIX,
      surface: "log view (read-only GET)",
    });
  } catch (err) {
    log.warn("Rolebox logs route registration failed — degrading", {
      error: err instanceof Error ? err.message : String(err),
    });
  }
  return { webRouteRegistered, monitorRouteRegistered, logsRouteRegistered };
}
