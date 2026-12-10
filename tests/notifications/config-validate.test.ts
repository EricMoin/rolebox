import { describe, expect, it } from "vitest";
import { validateNotificationConfig } from "../../src/notifications/config-validate.ts";
import { DEFAULT_NOTIFICATION_CONFIG } from "../../src/notifications/config.ts";
import type { NotificationConfig } from "../../src/notifications/types.ts";

function config(overrides: Partial<NotificationConfig>): NotificationConfig {
  return { ...DEFAULT_NOTIFICATION_CONFIG, ...overrides };
}

describe("validateNotificationConfig grouped validation", () => {
  it("keeps warning order and covers every configuration area", () => {
    const warnings = validateNotificationConfig(config({
      idleDelayMs: -1,
      throttle: {
        windowMs: 0,
        maxPerWindow: 0,
        perEventType: { idle: { windowMs: -1, maxPerWindow: 0 } },
      },
      channels: [{ kind: "fax", enabled: true } as never, { kind: "sound", enabled: true, soundPath: "" } as never],
      events: {
        alien: { enabled: true },
        idle: {
          enabled: true,
          throttle: { windowMs: -2, maxPerWindow: 0 },
          channels: [{ kind: "pager", enabled: true } as never],
          quietHoursOverride: { enabled: true, ranges: [{ start: "9:00", end: "8:00" }] },
        },
      },
      quietHours: { enabled: true, ranges: [{ start: "7:00", end: "08:00" }] },
      questionToolNames: [],
    }));
    expect(warnings).toEqual([
      "idleDelayMs is negative (-1)",
      "throttle.maxPerWindow must be at least 1 (got 0)",
      "throttle.windowMs must be positive (got 0)",
      "throttle.perEventType.idle.maxPerWindow must be at least 1 (got 0)",
      "throttle.perEventType.idle.windowMs must be positive (got -1)",
      'channels[0] has unknown kind "fax"',
      "channels[1] (Sound) has an empty soundPath",
      'events has unknown key "alien"',
      "events.idle.throttle.maxPerWindow must be at least 1 (got 0)",
      "events.idle.throttle.windowMs must be positive (got -2)",
      'events.idle.channels[0] has unknown kind "pager"',
      "events.idle.quietHoursOverride.ranges[0].start is not in HH:MM format",
      "events.idle.quietHoursOverride.ranges[0].end is not in HH:MM format",
      "quietHours.ranges[0].start is not in HH:MM format",
      "questionToolNames is empty; no tool names will trigger question events",
    ]);
  });

  it("accepts a valid configuration without warnings", () => {
    expect(validateNotificationConfig(config({ questionToolNames: ["question"] }))).toEqual([]);
  });

  it("still validates each channel kind's required field", () => {
    const warnings = validateNotificationConfig(config({
      channels: [
        { kind: "custom_command", enabled: true, command: "" } as never,
        { kind: "webhook", enabled: true, url: "" } as never,
        { kind: "file", enabled: true, path: "" } as never,
      ],
      questionToolNames: ["question"],
    }));
    expect(warnings).toEqual([
      "channels[0] (CustomCommand) has an empty command",
      "channels[1] (Webhook) has an empty url",
      "channels[2] (File) has an empty path",
    ]);
  });
});
