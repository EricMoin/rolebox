/**
 * Shared canonical tool-context fixture for asset/tool tests across slices.
 */

import type { CanonicalToolContext } from "../../src/platform/types.ts";

/** Supply an owning role id (via `agent`) when exercising private subagent assets. */
export function makeToolContext(
  overrides: Partial<CanonicalToolContext> = {},
): CanonicalToolContext {
  return {
    sessionID: "test-session",
    messageID: "test-message",
    agent: "",
    directory: process.cwd(),
    worktree: process.cwd(),
    abort: new AbortController().signal,
    metadata: () => {},
    ask: async () => {},
    ...overrides,
  };
}
