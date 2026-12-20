/**
 * opencode family — the host capability layer behind the declared-graph tool face.
 *
 * WHAT THIS FILE PROVES, AND HOW. Every case drives a REAL
 * `OpencodeGraphHost` — a real `GraphApplication`, a real `OutcomeHost`, a real
 * SQLite acceptance ledger under a temp-dir store root — over a FAKE session
 * port, so the declared-graph path runs END TO END WITH NO LLM: a graph is
 * declared through the shipped `graph_declare` tool from a parent session, the
 * delivery creates a worker session and hands it the attempt prompt (the ONE
 * channel the credential travels over), and the WORKER SESSION settles its own
 * attempt through `graph_submit_outcome`. The authoritative answer is then read
 * back through `graph_status`.
 *
 * THE v2 SHAPES THIS FILE RELIES ON ARE THE INSTALLED 2.0.18 DECLARATIONS:
 *  - `SessionDomain = Pick<SessionApi, "create" | ... | "wait" | "context"> & {
 *    hook }` (node_modules/@opencode/plugin/dist/promise/session.d.ts:143-145)
 *    — `wait` is the v2 plugin's turn-end signal and has NO v1 counterpart in
 *    `ISessionClient` (src/platform/ports/session-client.ts:19-113);
 *  - `SessionWaitInput = { sessionID }` / `SessionWaitOutput = void`
 *    (node_modules/@opencode/client/dist/effect/api/api.d.ts:367-371) — what a
 *    wait resolves to, and why a resolved wait may never be read as an outcome;
 *  - the canonical `SessionStatus` union (src/session/types.ts:141-150), which
 *    the observation port projects onto idle / busy / retry.
 *
 * The shared host/session/tool fixtures and per-test lifecycle live in
 * `./graph-host-fixtures.ts`; observation behavior is covered by
 * `graph-host-observation.test.ts`, delivery/cancel/watch/cache behavior by
 * `graph-host-delivery.test.ts`, and the declaring session's wake-up channel by
 * `graph-host-notifications.test.ts`.
 */

import { describe, expect, it } from "vitest";
import { existsSync } from "node:fs";
import { getDataDir } from "../../../../src/cli/paths.ts";
import type { GraphDeclarationV3 } from "../../../../src/graph/compiler/declaration-v3.ts";
import {
  WORKER_GRANTED_GRAPH_TOOLS,
  WORKER_TOOL_FORBIDDEN_CODE,
} from "../../../../src/graph/host/tool-binding.ts";
import {
  graphStoreFilePath,
  graphStoreRoot,
} from "../../../../src/graph/store/schema.ts";
import { openOpencode2GraphHost } from "../../../../src/platform/adapters/opencode2/index.ts";
import {
  OTHER,
  SINGLE,
  SINGLE_NAME,
  callTool,
  declareAndDeliver,
  installGraphHostFixture,
  makeContext,
  makeSession,
  makeTmpDir,
  makeV2Client,
  nodeOf,
  openHost,
  readStatus,
  settleWindow,
  track,
  waitFor,
} from "./graph-host-fixtures.ts";

installGraphHostFixture();

describe("opencode graph host — the declared-graph tool face", () => {
  it.each(["v1", "v2"] as const)("%s delivers triggered review feedback and retry context", async (version) => {
    const workspace = makeTmpDir("opencode-repair-feedback-");
    let sequence = 0;
    const session = makeSession({ create: async () => ({ id: `worker_${++sequence}` }) });
    const v2 = makeV2Client();
    const host = version === "v1"
      ? openHost(session, { workspace, sessionEndFeed: true }).host
      : track(openOpencode2GraphHost({ directory: workspace, client: v2.client, wait: v2.wait, env: {} }));
    const prompts = () => (version === "v1" ? session.prompts : v2.prompts)
      .filter(prompt => prompt.sessionID !== "session-parent");
    const tools = host.createTools();
    const parent = makeContext("session-parent", "agent.parent", workspace);
    const declaration: GraphDeclarationV3 = {
      version: 3, name: "repair-feedback",
      nodes: [
        { id: "work", agent: "agent.work", prompt: "Implement and repair.", completion: { mode: "explicit" },
          outcomes: [{ id: "done", data: { schema: "json-object", version: 1 }, acceptance: [{ validator: "schema", version: 1 }] }],
          inputs: [{ from: "review", outcome: "revise", when: "triggered" }] },
        { id: "review", agent: "agent.review", prompt: "Review.", outcomes: [{ id: "revise" }, { id: "pass" }],
          inputs: [{ from: "work", outcome: "done" }] },
      ],
      edges: [{ from: "work", to: "review", outcome: "done" }, { from: "review", to: "work", outcome: "revise" }],
      loop_groups: [{ id: "repair", nodes: ["work", "review"], max_traversals: 2, continuation_outcome: "revise", exit_outcome: "pass" }],
    };
    await callTool(tools, "graph_declare", { declaration }, parent);
    await waitFor(() => prompts().length === 1, "initial work");
    expect(prompts()[0]?.text).not.toContain("## Accepted upstream results");
    const contract = JSON.stringify({ outcomes: declaration.nodes[0]?.outcomes, completion: { mode: "explicit" } }, null, 2);
    expect(prompts()[0]?.text).toContain(contract);
    const submit = async (index: number, nodeId: string, outcomeId: string, data: object) => {
      const prompt = prompts()[index];
      if (!prompt) throw new Error("fixture: missing prompt");
      const credential = /credential: (\S+)/.exec(prompt.text)?.[1];
      const answer = JSON.parse(await callTool(tools, "graph_submit_outcome", {
        graph_id: declaration.name, node_id: nodeId, outcome_id: outcomeId, credential, data,
      }, makeContext(prompt.sessionID, `agent.${nodeId}`, workspace)));
      expect(answer.decision).toBe("accepted");
    };
    await submit(0, "work", "done", { changed: "implementation" });
    await waitFor(() => prompts().length === 2, "review");
    await submit(1, "review", "revise", { items: [{ id: "cleanup", problem: "Missing cleanup" }] });
    await waitFor(() => prompts().length === 3, "repair");
    const repair = prompts()[2]!;
    expect(repair.text).toContain(contract);
    expect(repair.text).toContain('Producer: "review"; outcome: "revise"; attempt: "review#2"');
    expect(repair.text).toContain('"problem":"Missing cleanup"');
    expect(host.host.workerPrincipalOf(repair.sessionID)?.attemptId).toBe("work#3");
    expect(host.host.workerPrincipalOf("session-parent")).toBeUndefined();
    host.noteSessionEnded(repair.sessionID, "errored");
    await settleWindow();
    const retried = JSON.parse(await callTool(tools, "graph_control", {
      graph_id: declaration.name, node_id: "work", command: "retry", reason: "Worker interrupted after editing; inspect existing work",
    }, parent));
    expect(retried.kind).toBe("applied");
    await waitFor(() => prompts().length === 4, "repair retry");
    expect(prompts()[3]?.text).toContain("Worker interrupted after editing; inspect existing work");
    expect(prompts()[3]?.text).toContain('Producer: "review"; outcome: "revise"; attempt: "review#2"');
    expect(prompts()[3]?.text).toContain('"problem":"Missing cleanup"');
  });

  it("renders the worker handoff prompt boilerplate once per delivery", async () => {
    const session = makeSession();
    const { host, workspace } = openHost(session, { sessionEndFeed: true });

    const delivery = await declareAndDeliver(host, session, workspace);

    expect(delivery.text).toContain(
      "Use the task tools authorized for this worker. Call them directly when exposed.",
    );
    expect(delivery.text).toContain("Worker entry points are shell, execute, graph_submit_outcome.");
    expect(delivery.text).not.toContain("Worker entry points are bash");
    expect(
      delivery.text.match(/Graph control tools and recursive agent dispatch remain unavailable\./g),
    ).toHaveLength(1);
    expect(delivery.text).not.toContain("JSON fallback");
    expect(delivery.text).not.toContain("host may derive an outcome");
  });

  it("registers exactly the five declared-graph tools", () => {
    const { host } = openHost(makeSession(), { sessionEndFeed: true });
    expect(Object.keys(host.createTools()).sort()).toEqual([
      "graph_audit",
      "graph_control",
      "graph_declare",
      "graph_status",
      "graph_submit_outcome",
    ]);
  });

  it("settles a real single-node graph end to end with no LLM", async () => {
    const session = makeSession();
    const { host, workspace } = openHost(session, { sessionEndFeed: true });
    const tools = host.createTools();
    const parent = makeContext("session-parent", "agent.parent", workspace);

    const delivery = await declareAndDeliver(host, session, workspace);
    expect(delivery.graphId).toBe(SINGLE_NAME);
    // THE PROMPT IS THE DELIVERY'S OWN RENDER: the plan prompt plus the attempt
    // handoff (src/graph/host/delivery.ts:14-43), and the credential travels
    // ONLY here.
    expect(delivery.text).toContain("Do the one thing.");
    expect(delivery.text).toContain("[rolebox outcome protocol — attempt handoff]");
    expect(delivery.text).toContain("solo");
    // The delivery asked the port to create the worker in THIS workspace, and
    // the session the platform named is the one the host confirmed.
    expect(session.createCalls).toEqual([{ directory: workspace, agent: "agent.worker", parentID: "session-parent" }]);
    expect(host.observeExecution({ executionId: delivery.workerSession }).kind).toBe("running");

    // The worker session submits its own attempt's outcome, carrying back the
    // credential its delivery prompt handed it.
    const submitted = JSON.parse(
      await callTool(
        tools,
        "graph_submit_outcome",
        {
          graph_id: delivery.graphId,
          node_id: "solo",
          outcome_id: "done",
          credential: delivery.credential,
        },
        makeContext(delivery.workerSession, "agent.worker", workspace),
      ),
    ) as { decision: string; verdict: string; attempt_id: string; settled_nodes?: readonly string[] };
    expect(submitted.decision).toBe("accepted");
    expect(submitted.verdict).toBe("committed");
    expect(submitted.settled_nodes).toEqual(["solo"]);

    const status = await readStatus(tools, delivery.graphId, parent);
    const solo = nodeOf(status, "solo");
    expect(solo.status).toBe("settled");
    expect(solo.outcomeId).toBe("done");
    expect(status.phase).toBe("complete");
    // The credential is not echoed back by the status surface either.
    expect(JSON.stringify(status)).not.toContain(delivery.credential);
  });

  it("settles the same way through the v2 factory and its own store root", async () => {
    const workspace = makeTmpDir("opencode-graph-v2-ws-");
    const client = makeV2Client();
    const host = track(
      openOpencode2GraphHost({
        directory: workspace,
        client: client.client,
        wait: client.wait,
        env: {},
      }),
    );
    const tools = host.createTools();
    const parent = makeContext("session-parent", "agent.parent", workspace);
    const declared = JSON.parse(
      await callTool(tools, "graph_declare", { declaration: SINGLE }, parent),
    ) as { persisted: boolean; start: { kind: string }; graph_id: string };
    expect(declared.persisted).toBe(true);
    await waitFor(() => client.prompts.length === 1, "the v2 delivery prompt");
    const prompt = client.prompts[0];
    if (prompt === undefined) throw new Error("fixture: no v2 prompt was delivered");
    // THE STORE ROOT IS THE HOST'S OWN, under the data dir and outside the
    // workspace — the graph the v2 entry declares lives there.
    const storeRoot = graphStoreRoot(getDataDir(), workspace);
    expect(existsSync(graphStoreFilePath(storeRoot))).toBe(true);
    expect(storeRoot.startsWith(workspace)).toBe(false);
    // The v2 completion channel is the platform's own wait plus the event feed,
    // and the observation read is the (degraded, always-null) v2 status.
    const notes = host.platformNotes.join(" | ");
    expect(notes).toContain("session wait");
    expect(notes).toContain("session status");
    expect(notes).toContain("cancel port: installed");

    const credential = /credential: (\S+)/.exec(prompt.text)?.[1];
    if (credential === undefined) throw new Error("fixture: the v2 prompt carried no credential");
    const submitted = JSON.parse(
      await callTool(
        tools,
        "graph_submit_outcome",
        { graph_id: declared.graph_id, node_id: "solo", outcome_id: "done", credential },
        makeContext(client.sessions[0] ?? "", "agent.worker", workspace),
      ),
    ) as { decision: string };
    expect(submitted.decision).toBe("accepted");
  });
});

// ── The worker boundary ─────────────────────────────────────────────────────

describe("opencode graph host — the dispatched worker's graph face", () => {
  it("refuses the declarer entries for the bound worker and grants graph_submit_outcome", async () => {
    const session = makeSession();
    const { host, workspace } = openHost(session, { sessionEndFeed: true });
    const tools = host.createTools();
    const delivery = await declareAndDeliver(host, session, workspace);
    const worker = makeContext(delivery.workerSession, "agent.worker", workspace);
    const parent = makeContext("session-parent", "agent.parent", workspace);

    // THE WORKER'S WHOLE GRAPH FACE IS `graph_submit_outcome`: the host bound
    // this session as the attempt's worker, so declaring and controlling are
    // refused BEFORE the tool body runs.
    const refusedDeclare = JSON.parse(
      await callTool(tools, "graph_declare", { declaration: OTHER }, worker),
    ) as { refused?: boolean; code?: string; tool?: string; granted_tools?: readonly string[] };
    expect(refusedDeclare.refused).toBe(true);
    expect(refusedDeclare.code).toBe(WORKER_TOOL_FORBIDDEN_CODE);
    expect(refusedDeclare.tool).toBe("graph_declare");
    expect(refusedDeclare.granted_tools).toEqual([...WORKER_GRANTED_GRAPH_TOOLS]);

    const refusedControl = JSON.parse(
      await callTool(
        tools,
        "graph_control",
        { graph_id: delivery.graphId, command: "cancel", reason: "the worker tried" },
        worker,
      ),
    ) as { refused?: boolean; code?: string; tool?: string };
    expect(refusedControl.refused).toBe(true);
    expect(refusedControl.code).toBe(WORKER_TOOL_FORBIDDEN_CODE);
    expect(refusedControl.tool).toBe("graph_control");

    // The SAME boundary refuses the worker's status read, and the refused
    // declaration wrote nothing: the declarer's own inventory does not list the
    // graph the worker tried to declare.
    const refusedStatus = JSON.parse(
      await callTool(tools, "graph_status", { graph_id: OTHER.name, format: "json" }, worker),
    ) as { refused?: boolean; code?: string };
    expect(refusedStatus.refused).toBe(true);
    expect(refusedStatus.code).toBe(WORKER_TOOL_FORBIDDEN_CODE);
    const inventory = JSON.parse(
      await callTool(tools, "graph_status", { scope: "all", format: "json" }, parent),
    ) as { graphs: ReadonlyArray<{ graph_id: string }> };
    expect(inventory.graphs.map((graph) => graph.graph_id)).toEqual([SINGLE_NAME]);

    // graph_submit_outcome is NOT refused for the worker: a bogus credential is
    // answered by the submission ingress, never by the worker boundary.
    const submission = await callTool(
      tools,
      "graph_submit_outcome",
      { graph_id: delivery.graphId, node_id: "solo", outcome_id: "done", credential: "not-the-credential" },
      worker,
    );
    expect(submission).not.toContain(WORKER_TOOL_FORBIDDEN_CODE);

    // THE PARENT'S OWN FACE STILL PASSES, with the same tool and a real graph.
    const parentDeclare = JSON.parse(
      await callTool(tools, "graph_declare", { declaration: OTHER }, parent),
    ) as { persisted: boolean; start: { kind: string } };
    expect(parentDeclare.persisted).toBe(true);
    expect(parentDeclare.start.kind).toBe("started");
  });
});
