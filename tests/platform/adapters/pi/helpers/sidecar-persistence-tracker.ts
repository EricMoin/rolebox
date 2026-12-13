/**
 * Test-only tracker for Pi sidecar persistence writes.
 *
 * The production process session and runner queue sidecar appends/system-prompt
 * writes fire-and-forget (best-effort, never throwing). Tests that delete their
 * temp workspace must join those writes first; otherwise the deletion races the
 * pending fs operations and the adapter logs spurious ENOENT warnings. The
 * wrapper delegates to the real sidecar module and only records in-flight
 * promises so teardown can drain them before changing cwd or removing the tree.
 */

type SidecarPersisterModule =
  typeof import("../../../../../src/platform/adapters/pi/session/sidecar-persister.ts");

const pending = new Set<Promise<unknown>>();

function track<T>(promise: Promise<T>): Promise<T> {
  pending.add(promise);
  const settle = (): void => {
    pending.delete(promise);
  };
  void promise.then(settle, settle);
  return promise;
}

/**
 * Wrap the real sidecar module so `appendEvent` and `writeSystemPrompt` stay
 * observable to `drainSidecarPersistence`. All other exports pass through.
 */
export function trackSidecarPersistence(actual: SidecarPersisterModule): SidecarPersisterModule {
  return {
    ...actual,
    appendEvent(sessionId, event) {
      return track(actual.appendEvent(sessionId, event));
    },
    writeSystemPrompt(sessionId, text) {
      return track(actual.writeSystemPrompt(sessionId, text));
    },
  };
}

/**
 * Wait until every tracked sidecar write has settled, then yield one
 * setImmediate turn so downstream microtasks in the runner's write chain
 * (warnings / pruning) finish while the fixture workspace is still current.
 */
export async function drainSidecarPersistence(): Promise<void> {
  while (pending.size > 0) {
    await Promise.allSettled([...pending]);
  }
  await new Promise<void>((resolve) => setImmediate(resolve));
}
