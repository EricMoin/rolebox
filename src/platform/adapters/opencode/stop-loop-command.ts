/**
 * Shared loop-stop command vocabulary for the opencode v1 config hook and the
 * opencode v2 command registration.
 */

import { STOP_LOOP_SIGNAL } from "../../../loop/constants.ts";

/** The description both opencode command registrations carry. */
export const STOP_LOOP_COMMAND_DESCRIPTION = "Stop the active loop";

/**
 * The v1 config-document command template. The host expands the template into
 * a user message containing {@link STOP_LOOP_SIGNAL}, which the shared
 * `chat.message` hook then handles.
 */
export interface OpencodeStopLoopCommandTemplate {
  template: string;
  description: string;
}

export function createStopLoopCommandTemplate(): OpencodeStopLoopCommandTemplate {
  return {
    template: STOP_LOOP_SIGNAL,
    description: STOP_LOOP_COMMAND_DESCRIPTION,
  };
}
