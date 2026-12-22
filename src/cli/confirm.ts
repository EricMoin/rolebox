/**
 * Compatibility re-exports for the shared destructive-confirmation helpers.
 * The implementation lives in `support/prompt.ts` alongside the other prompt
 * and TTY-gating primitives.
 *
 * @module
 */

export {
  confirmDestructiveAction,
  readlinePrompt,
} from "./support/prompt.ts";
export type { DestructiveConfirmationOptions } from "./support/prompt.ts";
