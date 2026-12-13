/**
 * The opencode-family session port adapter: projects an `ISessionClient` (v1
 * `OpencodeSessionAdapter` or v2 `Opencode2SessionAdapter`) onto the smaller
 * surface the declared-graph run path uses.
 */

import type { ISessionClient } from "../../../ports/session-client.ts";
import type {
  OpencodeGraphSessionPort,
  OpencodeGraphSessionReading,
} from "./types.ts";

/**
 * The state one `session.status` payload names, or `undefined` for anything the
 * observation port does not distinguish.
 *
 * THE ONE READER BOTH ENTRIES SHARE (v1 wraps its installed `event` handler, v2
 * observes the relay), so the two platforms' payloads are narrowed in exactly
 * one place instead of twice. Only `idle` / `busy` / `retry` are acted on; every
 * other value — a status object of another shape, a state a future version adds,
 * a null — answers `undefined` and changes nothing. The read is defensive on
 * purpose: a payload that is not the documented shape must never throw into a
 * handler or the event relay.
 */
export function opencodeSessionStatusState(
  value: unknown,
): "idle" | "busy" | "retry" | undefined {
  const raw = typeof value === "object" && value !== null
    ? (value as { type?: unknown }).type
    : value;
  return raw === "idle" || raw === "busy" || raw === "retry" ? raw : undefined;
}

/**
 * Adapt one `ISessionClient` (the v1 `OpencodeSessionAdapter` or the v2
 * `Opencode2SessionAdapter`) to {@link OpencodeGraphSessionPort}.
 *
 * `extras.wait` is installed ONLY when the caller supplies one: a synthesized
 * wait would be a fabricated end signal, and the v1 port has no such call at
 * all. `extras.interrupt` overrides the port's own `abort` — the v2 entry does
 * not need that (its `abort` IS the platform interrupt), so the override exists
 * for a host whose interrupt is a different call than its abort.
 *
 * The reads stay as thin as the port: a throwing `status`/`interrupt` is the
 * caller's to contain (the graph host answers `unknown`/`unsupported` with the
 * thrown text and never a settlement).
 */
export function opencodeGraphSessionPort(
  client: ISessionClient,
  extras?: {
    wait?: (input: { sessionID: string }) => Promise<void>;
    interrupt?: (input: { sessionID: string }) => Promise<boolean>;
    /**
     * The platform's OWN pull read, for a platform whose `ISessionClient` cannot
     * express it. v2 is exactly that case: its `ctx.session.get` carries the
     * session's terminal `outcome`, while the canonical `SessionInfo` the
     * adapter projects it onto has no outcome slot at all — so the entry, which
     * holds the real domain, builds this read over the raw call and hands it in.
     * Absent, the port reads the adapter's canonical status, which names the
     * state and no outcome.
     */
    observe?: (input: { sessionID: string }) => Promise<OpencodeGraphSessionReading | null>;
  },
): OpencodeGraphSessionPort {
  return {
    create: async (input) => {
      const created = await client.create(
        input.agent === undefined || input.agent === ""
          ? { directory: input.directory, ...(input.parentID === undefined ? {} : { parentID: input.parentID }) }
          : { directory: input.directory, agent: input.agent, ...(input.parentID === undefined ? {} : { parentID: input.parentID }) },
      );
      return created === null ? null : { id: created.id };
    },
    prompt: async (input) => {
      const accepted = await client.prompt(
        input.sessionID,
        input.agent === undefined || input.agent === ""
          ? { parts: [{ type: "text", text: input.text }] }
          : { parts: [{ type: "text", text: input.text }], agent: input.agent },
      );
      return accepted !== null;
    },
    // ONE reading, from the richest source this port has. `extras.observe` wins
    // when it is installed, because it is the platform's own read of the SAME
    // session with more in it. Otherwise the canonical `SessionStatus`
    // (src/session/types.ts) supplies the state and nothing supplies an
    // outcome — that is v1's whole reading, and the host's platformNotes say so
    // rather than implying an outcome read exists.
    status: extras?.observe ?? (async (input) => {
      const reading = await client.status(input.sessionID);
      return reading === null ? null : { state: reading.type };
    }),
    interrupt: async (input) =>
      extras?.interrupt === undefined
        ? client.abort(input.sessionID)
        : extras.interrupt(input),
    // NEVER SYNTHESIZED: absent unless the caller named a real platform call.
    ...(extras?.wait === undefined ? {} : { wait: extras.wait }),
  };
}
