/**
 * Shared notification configuration resolution + manager construction.
 *
 * Both the host-agnostic NotificationService (opencode) and the Pi entry wire
 * the same NotificationManager from role configs and environment switches.
 * Keeping parsing/construction here prevents the two harness paths from
 * drifting.
 */

import { existsSync, readFileSync } from "node:fs";
import { load as loadYaml } from "js-yaml";
import { createSubLogger } from "../logger.ts";
import type { ISessionClient } from "../platform/ports/session-client.ts";
import type { ResolvedRole } from "../types.ts";
import { NotificationManager } from "./manager.ts";
import {
  DEFAULT_NOTIFICATION_CONFIG,
  parseNotificationConfig,
  resolveEnvVarsInConfig,
} from "./config.ts";
import type { NotificationConfig } from "./types.ts";

const log = createSubLogger("notification-config");

export interface NotificationSetup {
  globalConfig: NotificationConfig;
  roleConfigs: Map<string, NotificationConfig>;
}

export interface NotificationSetupOptions {
  env?: Readonly<Record<string, string | undefined>>;
}

/** Resolve the global and per-role notification configs from the environment. */
export function resolveNotificationSetup(
  resolvedRoles: readonly ResolvedRole[],
  options: NotificationSetupOptions = {},
): NotificationSetup {
  const env = options.env ?? process.env;
  let globalConfig: NotificationConfig = { ...DEFAULT_NOTIFICATION_CONFIG };
  const configPath = env.ROLEBOX_NOTIFICATIONS_CONFIG;
  if (configPath && existsSync(configPath)) {
    try {
      const raw = readFileSync(configPath, "utf-8");
      globalConfig = resolveEnvVarsInConfig(parseNotificationConfig(loadYaml(raw)));
    } catch (error) {
      log.warn("Failed to parse notification config file", {
        path: configPath,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  if (env.ROLEBOX_NOTIFICATIONS_ENABLED === "false" || env.ROLEBOX_NOTIFICATIONS_ENABLED === "0") {
    globalConfig = { ...globalConfig, enabled: false };
  }

  const roleConfigs = new Map<string, NotificationConfig>();
  for (const role of resolvedRoles) {
    if (role.config.notifications) {
      roleConfigs.set(role.id, resolveEnvVarsInConfig(parseNotificationConfig(role.config.notifications)));
    }
  }
  return { globalConfig, roleConfigs };
}

export interface NotificationManagerSetupOptions extends NotificationSetupOptions {
  resolvedRoles: readonly ResolvedRole[];
  client: ISessionClient;
  dir: string;
}

/** Resolve configs and construct a NotificationManager in one shared step. */
export function createNotificationManager(options: NotificationManagerSetupOptions): NotificationManager {
  const setup = resolveNotificationSetup(options.resolvedRoles, options);
  return new NotificationManager({
    globalConfig: setup.globalConfig,
    roleConfigs: setup.roleConfigs,
    client: options.client,
    dir: options.dir,
  });
}
