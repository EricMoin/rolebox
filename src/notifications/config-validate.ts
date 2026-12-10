import type { NotificationChannelConfig, NotificationConfig, QuietHoursRange, ThrottleConfig } from "./types.ts";
import { NOTIFICATION_CHANNEL_KINDS, NOTIFICATION_EVENT_TYPES } from "./types.ts";
import type { NotificationEventType } from "./types.ts";

const TIME_PATTERN = /^\d{2}:\d{2}$/;

type ChannelList = readonly NotificationChannelConfig[];

function validateChannelKind(channel: NotificationChannelConfig, label: string): string | undefined {
  const validKinds = new Set(Object.values(NOTIFICATION_CHANNEL_KINDS));
  if (!validKinds.has(channel.kind)) return `${label} has unknown kind "${channel.kind}"`;
  return undefined;
}

function validateTopLevelChannel(channel: NotificationChannelConfig, index: number): string[] {
  const warnings: string[] = [];
  const unknown = validateChannelKind(channel, `channels[${index}]`);
  if (unknown) warnings.push(unknown);
  if (channel.kind === NOTIFICATION_CHANNEL_KINDS.Sound && !channel.soundPath) {
    warnings.push(`channels[${index}] (Sound) has an empty soundPath`);
  }
  if (channel.kind === NOTIFICATION_CHANNEL_KINDS.CustomCommand && !channel.command) {
    warnings.push(`channels[${index}] (CustomCommand) has an empty command`);
  }
  if (channel.kind === NOTIFICATION_CHANNEL_KINDS.Webhook && !channel.url) {
    warnings.push(`channels[${index}] (Webhook) has an empty url`);
  }
  if (channel.kind === NOTIFICATION_CHANNEL_KINDS.File && !channel.path) {
    warnings.push(`channels[${index}] (File) has an empty path`);
  }
  return warnings;
}

function validateChannels(channels: ChannelList, label: string): string[] {
  const warnings: string[] = [];
  for (let index = 0; index < channels.length; index++) {
    warnings.push(validateChannelKind(channels[index]!, `${label}[${index}]`) ?? "");
  }
  return warnings.filter(Boolean);
}

function validateThrottleLimits(
  limits: Partial<ThrottleConfig> | { windowMs?: number; maxPerWindow?: number },
  label: string,
): string[] {
  const warnings: string[] = [];
  if (limits.maxPerWindow !== undefined && limits.maxPerWindow < 1) {
    warnings.push(`${label}.maxPerWindow must be at least 1 (got ${limits.maxPerWindow})`);
  }
  if (limits.windowMs !== undefined && limits.windowMs <= 0) {
    warnings.push(`${label}.windowMs must be positive (got ${limits.windowMs})`);
  }
  return warnings;
}

function validateThrottle(throttle: ThrottleConfig): string[] {
  const warnings: string[] = [];
  if (throttle.maxPerWindow < 1) {
    warnings.push(`throttle.maxPerWindow must be at least 1 (got ${throttle.maxPerWindow})`);
  }
  if (throttle.windowMs <= 0) {
    warnings.push(`throttle.windowMs must be positive (got ${throttle.windowMs})`);
  }
  if (throttle.perEventType) {
    for (const [eventType, limits] of Object.entries(throttle.perEventType)) {
      if (!limits) continue;
      warnings.push(...validateThrottleLimits(limits, `throttle.perEventType.${eventType}`));
    }
  }
  return warnings;
}

function validateQuietHoursRanges(ranges: readonly QuietHoursRange[], label: string): string[] {
  const warnings: string[] = [];
  for (let index = 0; index < ranges.length; index++) {
    const range = ranges[index]!;
    if (!TIME_PATTERN.test(range.start)) warnings.push(`${label}[${index}].start is not in HH:MM format`);
    if (!TIME_PATTERN.test(range.end)) warnings.push(`${label}[${index}].end is not in HH:MM format`);
  }
  return warnings;
}

function validateEventConfig(key: string, event: NonNullable<NotificationConfig["events"]>[string]): string[] {
  if (!event) return [];
  const warnings: string[] = [];
  if (event.throttle) warnings.push(...validateThrottleLimits(event.throttle, `events.${key}.throttle`));
  if (event.channels) warnings.push(...validateChannels(event.channels, `events.${key}.channels`));
  if (event.quietHoursOverride) {
    warnings.push(...validateQuietHoursRanges(event.quietHoursOverride.ranges, `events.${key}.quietHoursOverride.ranges`));
  }
  return warnings;
}

function validateEvents(events: NotificationConfig["events"]): string[] {
  if (!events) return [];
  const warnings: string[] = [];
  const validEventTypes = new Set<string>(Object.values(NOTIFICATION_EVENT_TYPES));
  for (const [key, event] of Object.entries(events)) {
    if (!validEventTypes.has(key as NotificationEventType)) warnings.push(`events has unknown key "${key}"`);
    if (event) warnings.push(...validateEventConfig(key, event));
  }
  return warnings;
}

/**
 * Validate a `NotificationConfig` and return a list of warning strings.
 *
 * The checks are grouped by configuration area (throttle, channels, events,
 * quiet hours) so each one can be tested and extended without growing one
 * deeply nested function. Warning order matches the original top-to-bottom
 * validation order.
 */
export function validateNotificationConfig(config: NotificationConfig): string[] {
  const warnings: string[] = [];
  if (config.idleDelayMs < 0) warnings.push(`idleDelayMs is negative (${config.idleDelayMs})`);
  warnings.push(...validateThrottle(config.throttle));
  for (let index = 0; index < config.channels.length; index++) {
    warnings.push(...validateTopLevelChannel(config.channels[index]!, index));
  }
  warnings.push(...validateEvents(config.events));
  warnings.push(...validateQuietHoursRanges(config.quietHours.ranges, "quietHours.ranges"));
  if (config.questionToolNames.length === 0) {
    warnings.push("questionToolNames is empty; no tool names will trigger question events");
  }
  return warnings;
}
