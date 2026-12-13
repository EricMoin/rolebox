import type { CodexRecord } from "./app-server/app-server.ts";

/** Upper bound on Codex pagination chains, matching the desktop bridge guard. */
export const MAX_CODEX_PAGINATION_PAGES = 64;

export interface CodexPaginationState {
  readonly method: string;
  readonly seen: Set<string>;
  pages: number;
}

export function createCodexPagination(method: string): CodexPaginationState {
  return { method, seen: new Set(), pages: 0 };
}

/** Validate one page's cursor and return the next cursor, or undefined at the end. */
export function readCodexNextCursor(page: CodexRecord, state: CodexPaginationState): string | undefined {
  state.pages += 1;
  const next = page.nextCursor;
  if (next === undefined || next === null || next === "") return undefined;
  if (typeof next !== "string") {
    throw new Error(`Codex returned an invalid pagination cursor for ${state.method}`);
  }
  if (state.seen.has(next)) {
    throw new Error(`Codex returned a repeated pagination cursor for ${state.method}`);
  }
  if (state.pages >= MAX_CODEX_PAGINATION_PAGES) {
    throw new Error(`Codex pagination for ${state.method} exceeded ${MAX_CODEX_PAGINATION_PAGES} pages`);
  }
  state.seen.add(next);
  return next;
}
