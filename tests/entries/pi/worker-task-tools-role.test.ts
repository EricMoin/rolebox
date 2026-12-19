/**
 * Pi entry — inherited worker task tools resolve the compiled graph node's
 * worker role, never the declaring session's role.
 *
 * A worker node must inherit tools from its own `tools:` map even when the
 * declaring session's role carries a different map (for child subagent
 * workers whose call-time role guard is skipped, this resolver is the only
 * enforcement of the worker role's tool policy).
 */

import { describe, expect, it } from "vitest";
import { createPiWorkerTaskToolsResolver } from "../../../src/entries/pi.ts";
import type { ResolvedRole } from "../../../src/types.ts";

function makeRole(id: string, tools?: Record<string, boolean>): ResolvedRole {
  return {
    id,
    config: {
      name: id,
      description: `${id} role`,
      prompt: `You are ${id}.`,
      ...(tools === undefined ? {} : { tools }),
    },
    prompt: `You are ${id}.`,
    skills: [],
    functions: [],
    references: [],
    subagents: [],
  };
}

describe("Pi entry — inherited worker task tools use the worker role", () => {
  it("filters with the node worker role's tools map instead of the declaring role's", () => {
    const declaring = makeRole("declarer", { read: false, write: true });
    const worker = makeRole("worker", { read: true, write: false, "docs_*": false });
    const hostToolNames = [
      "read",
      "write",
      "docs_read",
      "bash",
      "graph_submit_outcome",
      "dispatch",
    ];
    const resolver = createPiWorkerTaskToolsResolver(
      [declaring, worker],
      () => hostToolNames,
    );

    // The invocation carries the declaring role/session; the host's explicit
    // second argument (worker agent) must select the worker role's map.
    const inherited = resolver(
      { sessionId: "declaring-session", agent: "declarer" },
      "worker",
    );
    expect(inherited).toEqual(["read", "bash"]);
  });

  it("keeps worker tools the declaring role disables and drops tools the worker role disables", () => {
    const declaring = makeRole("declarer", { "*": false });
    const worker = makeRole("worker", { bash: false, "write": false });
    const resolver = createPiWorkerTaskToolsResolver(
      [declaring, worker],
      () => ["bash", "read", "write", "task_search"],
    );

    expect(
      resolver({ sessionId: "declaring-session", agent: "declarer" }, "worker"),
    ).toEqual(["read", "task_search"]);
  });
});
