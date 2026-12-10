/**
 * Read-window helpers shared by the page driver and public re-exports.
 */

import { READ_DEFAULT_MAX_CHARS, READ_MAX_CHARS } from "./playwright-config.ts";
export { READ_DEFAULT_MAX_CHARS, READ_MAX_CHARS };

/** Clamp a requested read cap into `[1, READ_MAX_CHARS]`. */
export function clampReadMaxChars(value?: number | null): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return READ_DEFAULT_MAX_CHARS;
  return Math.min(Math.max(Math.trunc(value), 1), READ_MAX_CHARS);
}

/**
 * Cut read content to the cap at a line boundary when one is close enough, so a
 * markdown table or code block is not split through the middle.
 */
export function truncateReadContent(content: string, maxChars: number): { content: string; truncated: boolean } {
  if (content.length <= maxChars) return { content, truncated: false };
  const head = content.slice(0, maxChars);
  const lastNewline = head.lastIndexOf("\n");
  const cut = lastNewline > maxChars * 0.8 ? head.slice(0, lastNewline) : head;
  const remaining = content.length - cut.length;
  return {
    content: `${cut}\n\n[... truncated: ${remaining} more characters]`,
    truncated: true,
  };
}
