/**
 * Minimal platform detection seam shared by utils and the platform system
 * layer. `platform/system/index.ts` re-exports these functions for callers and
 * tests, while utils consumers import this module directly to avoid depending
 * upward on the CLI or platform layers.
 */

let platformOverride: string | undefined;

/** Resolve the current platform. Defaults to `process.platform`. */
export function currentPlatform(): string {
  return platformOverride ?? process.platform;
}

/** Test-only seam. Pass `undefined` to restore the real platform. */
export function setPlatformForTest(platform: string | undefined): void {
  platformOverride = platform;
}
