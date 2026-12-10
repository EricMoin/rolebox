import type { NotificationChannelConfig } from "./types.ts";
import type { NotificationChannel } from "./channels.ts";
import { createChannels } from "./channels.ts";
import { createSubLogger } from "../logger.ts";
import { createHash } from "node:crypto";

const log = createSubLogger("NotificationManager");

/** Cache identity for one channel configuration, independent of credential-bearing values. */
export function channelConfigFingerprint(configs: NotificationChannelConfig[]): string {
  return createHash("sha256").update(JSON.stringify(configs)).digest("hex");
}

/** Full resolver cache key: the role/global slot plus the exact channel configs. */
export function channelCacheKey(
  baseKey: string,
  configs: NotificationChannelConfig[],
): string {
  return `${baseKey}\0${channelConfigFingerprint(configs)}`;
}

/**
 * Resolve notification channels for a base cache slot plus these exact configs,
 * lazily creating them. The composed key includes the config fingerprint, so
 * event/role overrides cannot reuse another configuration's channels; the
 * promise is cached to prevent races between concurrent notifications.
 */
export async function resolveChannels(
  channelCache: Map<string, NotificationChannel[] | Promise<NotificationChannel[]>>,
  baseKey: string,
  configs: NotificationChannelConfig[],
): Promise<NotificationChannel[]> {
  const cacheKey = channelCacheKey(baseKey, configs);
  const cached = channelCache.get(cacheKey);

  if (cached !== undefined) {
    if (Array.isArray(cached)) return cached;
    return cached;
  }

  const creationPromise = createChannels(configs);
  channelCache.set(cacheKey, creationPromise);

  try {
    const channels = await creationPromise;
    channelCache.set(cacheKey, channels);
    return channels;
  } catch (err) {
    channelCache.delete(cacheKey);
    log.warn("Failed to create notification channels", { err });
    return [];
  }
}
