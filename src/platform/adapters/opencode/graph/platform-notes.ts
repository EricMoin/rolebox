/**
 * Platform capability notes for the opencode-family graph host: one line per
 * installed or degraded capability (completion channel, observation read, cancel
 * port, run-notification channel).
 */

import type { OpencodeGraphSessionPort } from "./types.ts";

function buildPlatformNotes(
  session: OpencodeGraphSessionPort,
  sessionEndFeed: boolean,
  hasNotifications: boolean,
  sessionOutcomeRead: boolean,
): readonly string[] {
  const hasWait = session.wait !== undefined;
  const completion = hasWait && sessionEndFeed
    ? "completion channel: the platform's own session wait (armed once per dispatched session) AND " +
      "the entry's session-end event feed (session.idle / session.error)"
    : hasWait
      ? "completion channel: the platform's own session wait (armed once per dispatched session); " +
        "the entry reports no session-end event feed, so a host that cannot arm the wait answers " +
        "unsupported rather than pretending the attempt is watched"
      : sessionEndFeed
        ? "completion channel: the entry's session-end event feed (session.idle / session.error); " +
          "this port has no wait call to arm"
        : "completion channel: NONE — this host can neither arm a wait nor receive a session-end " +
          "feed, so every completion watch answers unsupported and an attempt is settled only by its own submission";
  // THE REAL READS, named one by one: which source supplies the STATE, whether a
  // TERMINAL-OUTCOME read is installed at all, and what each answers. A degraded
  // host says exactly which read is missing instead of implying one exists.
  const observation = session.status === undefined
    ? "observeExecution read: none — this port exposes no session status call at all, so an " +
      "execution this host holds no recorded end for answers unknown (never completed); a recorded " +
      "session end answers completed as an observation only (never a settlement)"
    : "observeExecution read: " +
      (sessionEndFeed
        ? "state from the entry's session.status event feed (busy/retry answer running; idle answers " +
          "unknown, never completed) together with the platform's own session status read"
        : "the platform's own session status read (busy/retry answer running; idle and a missing " +
          "status answer unknown, never completed), with no session.status event feed from the entry") +
      (sessionOutcomeRead
        ? ", plus the session's own terminal outcome read by the platform (succeeded answers " +
          "completed; failed and interrupted answer failed in the platform's own word); both are " +
          "taken as the last reading a synchronous port can hold, and a recorded session end waits for " +
          "the post-end outcome read before answering completed or failing"
        : "; no terminal-outcome read is installed on this port, so a recorded session end answers " +
          "completed as an observation only (never a settlement), and only the plan's own acceptance " +
          "of a submission settles an attempt");
  const cancel = session.interrupt === undefined
    ? "cancel port: NOT installed — every cancel answers unsupported and the execution stays " +
      "visible and unsettled"
    : "cancel port: installed (the platform's own interrupt/abort); an accepted interrupt is " +
      "answered requested, never confirmed";
  const notification = hasNotifications
    ? "notification channel: installed (the declaring session is prompted with the graph's terminal " +
      "or attention notice through the session wake-up channel the entry supplied, so the declaring " +
      "agent is not left polling graph_status)"
    : "notification channel: not installed: this host has no session wake-up channel, so a declared " +
      "graph's terminal state is only visible through graph_status";
  return [completion, observation, cancel, notification];
}

/**
 * One line per capability this host installed or had to degrade: the completion
 * channel, the observation read, the cancel port, and the run-notification
 * channel.
 */
export function platformNotesFor(
  session: OpencodeGraphSessionPort,
  sessionEndFeed: boolean,
  hasNotifications: boolean,
  sessionOutcomeRead: boolean,
): readonly string[] {
  return buildPlatformNotes(session, sessionEndFeed, hasNotifications, sessionOutcomeRead);
}
