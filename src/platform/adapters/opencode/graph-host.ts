/**
 * opencode family — the OUTCOME run path's host capability layer (facade).
 *
 * ONE CAPABILITY LAYER, TWO ENTRIES. {@link opencodeGraphSessionPort} adapts
 * the session abstraction BOTH opencode adapters implement (`ISessionClient`,
 * src/platform/ports/session-client.ts) to the small surface the
 * declared-graph run path needs, and {@link OpencodeGraphHost} assembles that
 * surface with a REAL `GraphApplication` / `OutcomeHost` — the same assembly
 * `src/entries/dsh.ts` and `src/entries/pi.ts` use — and hands back the
 * bound canonical tool face. The v1 entry (1.x `@opencode-ai/plugin`) and the v2
 * entry (2.x `@opencode/plugin` promise client, `ctx.session`) differ only in
 * which `ISessionClient` they pass and whether the platform has a session
 * `wait`: that difference is a VALUE in {@link OpencodeGraphHostOptions}, never a
 * second code path.
 *
 * THE EXECUTION READING IS REAL ON BOTH PLATFORMS, FROM WHATEVER THE PLATFORM
 * ACTUALLY EXPOSES. `observeExecution` reads ONE ordered chain (see the
 * observation module): an end this host recorded, the FRESH `session.status`
 * event state the entry feeds through `noteSessionStatus`, and the platform's
 * own pull read of the session — which on v2 carries the session's terminal
 * `outcome` and on v1 carries the activity state. A recorded session end
 * answers `completed` as an OBSERVATION (the plan's acceptance still decides
 * settlement), after the post-end terminal-outcome read has ruled out a
 * failure; `idle` activity and a missing status answer `unknown`. The reading
 * is TOTAL and SYNCHRONOUS: it never throws, never invents, and answers
 * `unknown` with the exact read that is missing or failed. `platformNotes`
 * names the sources this host actually has.
 *
 * WHAT THIS HOST DELIBERATELY DOES NOT INSTALL.
 *
 *  - NO `query`. The host's own durable execution index answers
 *    "does an execution already exist for this stable effect id"; an opencode
 *    session listing proves nothing about the graph effect that requested it,
 *    and rounding "I cannot see it" into `absent` would release a create right
 *    on a guess.
 *  - NO `derivedOutcomeOf`. This host installs no last-turn reader,
 *    so the run path answers `unavailable` (its own honest answer for a missing
 *    reader) instead of inventing a reading out of the session's messages. A
 *    reading is a settlement input; a fabricated one is worse than none.
 *  - NO BOOT RECOVERY. dsh and Pi call `recoverDeclaredGraphs()` /
 *    `retainAwaitingCompletions()` on boot; this host does NOT. An opencode
 *    plugin loads for EVERY CLI invocation of a shared configuration, so an
 *    automatic re-dispatch would fire from unrelated commands. A stranded run
 *    stays visible in `graph_status` and is re-armed deliberately with
 *    `graph_control {command:"retry"}`.
 *
 * THE RUN-NOTIFICATION CHANNEL IS INSTALLED WHEN THE ENTRY SUPPLIES A WAKE-UP
 * CHANNEL ({@link OpencodeGraphHostOptions.notifyClient}), AND IT IS THE SHIPPED
 * SENDER (src/platform/graph-notifications.ts) — never a second
 * implementation. A main agent that DECLARED a graph is the session a terminal
 * or attention state must WAKE: with no push it can only learn that its run
 * finished by polling `graph_status`. The channel therefore prompts the
 * DECLARING session — the graph's recorded invocation origin, which
 * `graph_declare` writes from the declaring tool call's own session
 * (src/graph/tools/declare-graph.ts) — with the same
 * `<system-reminder>[GRAPH COMPLETE] / [GRAPH BLOCKED]` payload dsh
 * (src/entries/dsh.ts) and Pi (src/entries/pi.ts) send, and with
 * `noReply: false` so the prompt RESUMES the declaring agent's loop instead of
 * delivering text it never reads. A host with no wake-up channel installs NO
 * channel and still works: it reports that in `platformNotes` rather than
 * dropping notifications silently, and a send the platform rejects stays a
 * PENDING effect that is retried — never a turn, host or plugin failure.
 *
 * THE DECLARED-GRAPH TOOL FACE IS THE ONLY FACE THIS HOST ADDS, AND A DISPATCHED
 * WORKER'S GRAPH FACE IS EXACTLY `graph_submit_outcome`. `OutcomeHost.bindTools`
 * installs `WORKER_GRANTED_GRAPH_TOOLS` (src/graph/host/tool-binding.ts),
 * so `graph_declare`, `graph_status`, `graph_audit` and `graph_control`
 * are refused for the session the host bound as an attempt's worker while
 * `graph_submit_outcome` still settles that worker's own attempt. Unlike dsh,
 * opencode has no per-sub-agent tool registry to narrow: every canonical tool is
 * registered globally, so a dispatched worker keeps the canonical face it
 * already has (hashline_read / hashline_edit / web_* / interactive_terminal) and
 * its GRAPH face is the boundary `bindTools` enforces. Nothing here invents a
 * second, path-shaped tool filter.
 *
 * THE STORE ROOT IS THE HOST'S OWN (src/graph/store/schema.ts): the entry
 * passes `graphStoreRoot(getDataDir(), workspaceDir)`, deliberately OUTSIDE the
 * workspace, because a dispatched worker runs with the workspace as its root.
 *
 * This module is the public facade; implementations live in
 * `./graph/{types,session-port,observation,completion-watch,settlement,delivery,cancel,reasons,platform-notes,host}.ts`.
 */

export type {
  OpencodeGraphSessionPort,
  OpencodeGraphSessionReading,
  OpencodeGraphHostOptions,
} from "./graph/types.ts";
export {
  opencodeGraphSessionPort,
  opencodeSessionStatusState,
} from "./graph/session-port.ts";
export {
  OpencodeGraphHost,
  openOpencodeGraphHost,
} from "./graph/host.ts";
