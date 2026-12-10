import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  createNotificationManager,
  resolveNotificationSetup,
} from "../../src/notifications/setup.ts";
import { DEFAULT_NOTIFICATION_CONFIG } from "../../src/notifications/config.ts";
import type { ResolvedRole } from "../../src/types.ts";
import type { NotificationConfig } from "../../src/notifications/types.ts";
import type { ISessionClient } from "../../src/platform/ports/session-client.ts";

let directory: string | undefined;

afterEach(() => {
  if (directory !== undefined) rmSync(directory, { recursive: true, force: true });
  directory = undefined;
});

function role(id: string, notifications?: unknown): ResolvedRole {
  return {
    id,
    prompt: "prompt",
    skills: [],
    functions: [],
    references: [],
    subagents: [],
    config: {
      name: id,
      description: id,
      prompt: "prompt",
      ...(notifications === undefined ? {} : { notifications: notifications as NotificationConfig }),
    },
  };
}

const client = {} as ISessionClient;

describe("shared notification setup", () => {
  it("resolves env switches, YAML config paths and per-role configs", () => {
    directory = mkdtempSync(join(tmpdir(), "rolebox-notification-setup-"));
    const configPath = join(directory, "notifications.yaml");
    writeFileSync(configPath, "enabled: true\n");
    const roles = [role("reviewer", { enabled: false }), role("builder")];
    const enabled = resolveNotificationSetup(roles, {
      env: { ROLEBOX_NOTIFICATIONS_CONFIG: configPath },
    });
    expect(enabled.globalConfig.enabled).toBe(true);
    expect(enabled.roleConfigs.has("reviewer")).toBe(true);
    expect(enabled.roleConfigs.has("builder")).toBe(false);

    const disabled = resolveNotificationSetup(roles, {
      env: { ROLEBOX_NOTIFICATIONS_ENABLED: "false" },
    });
    expect(disabled.globalConfig.enabled).toBe(false);
  });

  it("uses defaults when no config source exists and counts env 0 as disabled", () => {
    const defaults = resolveNotificationSetup([], { env: {} });
    expect(defaults.globalConfig.enabled).toBe(DEFAULT_NOTIFICATION_CONFIG.enabled);
    expect(resolveNotificationSetup([], { env: { ROLEBOX_NOTIFICATIONS_ENABLED: "0" } }).globalConfig.enabled).toBe(false);
  });

  it("constructs a manager through the shared factory", async () => {
    const manager = createNotificationManager({
      resolvedRoles: [role("reviewer", { enabled: false })],
      client,
      dir: "/tmp/rolebox-notifications",
      env: { ROLEBOX_NOTIFICATIONS_ENABLED: "false" },
    });
    expect(manager).toBeDefined();
    await manager.dispose();
  });

  it("leaves both hosts on the shared implementation", () => {
    const root = join(import.meta.dirname, "../..");
    const pi = readFileSync(join(root, "src/entries/pi.ts"), "utf-8");
    const service = readFileSync(join(root, "src/core/services/notification-service.ts"), "utf-8");
    for (const source of [pi, service]) {
      expect(source).toContain("createNotificationManager");
    }
    expect(pi).toContain('from "../notifications/setup.ts"');
    expect(pi).not.toContain("parseNotificationConfig");
    expect(pi).not.toContain("js-yaml");
    expect(pi).not.toContain("node:fs");
    expect(pi).not.toMatch(/(?::\s*any\b|\bas\s+any\b)/);
  });
});
