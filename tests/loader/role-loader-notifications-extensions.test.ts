import { describe, it, expect } from "vitest";
import { discoverRoles } from "../../src/loader/role-loader.js";
import { resolveNotificationSetup } from "../../src/notifications/setup.ts";
import type { ResolvedRole } from "../../src/types.ts";
import {
  capturedLogs,
  registerRoleLoaderFixture,
  tmpDir,
  writeRoleYaml,
} from "./helpers/role-loader-fixture.ts";

registerRoleLoaderFixture();

describe("notifications and extensions fields", () => {
  it("retains and normalizes the notifications block", async () => {
    await writeRoleYaml(
      "notify-role",
      [
        "name: Notify Role",
        "prompt: Notify me",
        "notifications:",
        "  enabled: false",
        "  idleDelayMs: 2500",
        "  channels:",
        "    - kind: log",
        "      enabled: true",
        "      level: warn",
      ].join("\n"),
    );

    const config = (await discoverRoles(tmpDir)).get("notify-role");
    expect(config).toBeDefined();
    expect(config!.notifications).toBeDefined();
    expect(config!.notifications!.enabled).toBe(false);
    expect(config!.notifications!.idleDelayMs).toBe(2500);
    expect(config!.notifications!.channels).toEqual([
      { kind: "log", enabled: true, level: "warn" },
    ]);
  });

  it("retains valid extensions scopes and entries", async () => {
    await writeRoleYaml(
      "ext-role",
      [
        "name: Extension Role",
        "prompt: Load extensions",
        "extensions:",
        "  conditions:",
        "    - name: custom_cond",
        "      module: ./ext/cond.js",
        "  recovery_strategies:",
        "    - name: custom_strategy",
        "      module: ./ext/strategy.js",
        "      categories: [timeout]",
        "  recovery_patterns:",
        "    - name: custom_pattern",
        "      category: timeout",
        "      module: ./ext/pattern.js",
        "  notification_channels:",
        "    - kind: slack",
        "      module: ./ext/slack.js",
      ].join("\n"),
    );

    const config = (await discoverRoles(tmpDir)).get("ext-role");
    expect(config).toBeDefined();
    expect(config!.extensions).toEqual({
      conditions: [{ name: "custom_cond", module: "./ext/cond.js" }],
      recovery_strategies: [
        { name: "custom_strategy", module: "./ext/strategy.js", categories: ["timeout"] },
      ],
      recovery_patterns: [
        { name: "custom_pattern", category: "timeout", module: "./ext/pattern.js" },
      ],
      notification_channels: [{ kind: "slack", module: "./ext/slack.js" }],
    });
  });

  it("warns and omits malformed notifications and extensions blocks", async () => {
    await writeRoleYaml("bad-blocks", JSON.stringify({
      name: "Bad Blocks",
      prompt: "Still loads",
      notifications: ["not", "an", "object"],
      extensions: "not-an-object",
    }));

    const config = (await discoverRoles(tmpDir)).get("bad-blocks");
    expect(config).toBeDefined();
    expect(config).not.toHaveProperty("notifications");
    expect(config).not.toHaveProperty("extensions");
    const logs = capturedLogs.flat().map(String).join("\n");
    expect(logs).toContain('"notifications" must be an object');
    expect(logs).toContain('"extensions" must be an object');
  });

  it("skips malformed extension entries and unknown scopes while keeping valid ones", async () => {
    await writeRoleYaml("mixed-ext", JSON.stringify({
      name: "Mixed Ext",
      prompt: "Partially valid",
      extensions: {
        unknown_scope: [{ name: "x", module: "./x.js" }],
        conditions: [
          { name: "valid_cond", module: "./cond.js" },
          { name: "missing_module" },
          "not-an-object",
          { name: "", module: "./empty.js" },
        ],
        recovery_patterns: [
          { name: "needs_category", module: "./pattern.js" },
        ],
        notification_channels: [
          { name: "uses_name_instead_of_kind", module: "./chan.js" },
          { kind: "channel_ok", module: "./chan2.js" },
        ],
      },
    }));

    const config = (await discoverRoles(tmpDir)).get("mixed-ext");
    expect(config).toBeDefined();
    expect(config!.extensions).toEqual({
      conditions: [{ name: "valid_cond", module: "./cond.js" }],
      notification_channels: [{ kind: "channel_ok", module: "./chan2.js" }],
    });
    const logs = capturedLogs.flat().map(String).join("\n");
    expect(logs).toContain('unknown extensions scope "unknown_scope"');
    expect(logs).toContain("conditions[1].module");
    expect(logs).toContain("conditions[2] must be an object");
    expect(logs).toContain("conditions[3].name");
    expect(logs).toContain("recovery_patterns[0].category");
    expect(logs).toContain("notification_channels[0].kind");
  });

  it("feeds a loaded role's notifications into the shared notification setup", async () => {
    await writeRoleYaml(
      "notify-consumer",
      [
        "name: Notify Consumer",
        "prompt: Notify consumer",
        "notifications:",
        "  enabled: false",
        "  channels:",
        "    - kind: log",
        "      enabled: true",
      ].join("\n"),
    );

    const config = (await discoverRoles(tmpDir)).get("notify-consumer")!;
    const role: ResolvedRole = {
      id: "notify-consumer",
      config,
      prompt: config.prompt,
      skills: [],
      functions: [],
      references: [],
      subagents: [],
    };
    const setup = resolveNotificationSetup([role], { env: {} });
    expect(setup.roleConfigs.get("notify-consumer")?.enabled).toBe(false);
    expect(setup.roleConfigs.get("notify-consumer")?.channels).toEqual([
      { kind: "log", enabled: true },
    ]);
  });

  it("warns about semantic notification problems while keeping the normalized config", async () => {
    await writeRoleYaml("notif-warn", JSON.stringify({
      name: "Notif Warn",
      prompt: "Warn",
      notifications: {
        channels: [{ kind: "webhook", enabled: true }],
      },
    }));

    const config = (await discoverRoles(tmpDir)).get("notif-warn");
    expect(config?.notifications?.channels).toEqual([
      { kind: "webhook", enabled: true, url: "", headers: undefined, timeoutMs: undefined },
    ]);
    const logs = capturedLogs.flat().map(String).join("\n");
    expect(logs).toContain("Role \"notif-warn\" notifications: channels[0] (Webhook) has an empty url");
  });
});
