import { createServer } from "node:http";
import { randomBytes, createHash } from "node:crypto";
import type { AddressInfo } from "node:net";
import { existsSync, mkdirSync, writeFileSync, readFileSync, renameSync, rmSync } from "node:fs";
import { join, dirname } from "node:path";
import { GraphStore, isWorkerChannelSessionId } from "../store/graph-store.ts";
import { WORKER_DELEGATION_GRAPH_TOOLS, isGraphToolName, type GraphToolName } from "../host/tool-binding.ts";
import { z } from "zod";
import type {
  CanonicalToolDef,
  CanonicalToolContext,
  ToolResult,
} from "../../platform/types.ts";

export interface WorkerChannelGrant {
  readonly endpoint: string;
  readonly token: string;
  readonly routeFile?: string;
}

/**
 * THE BASELINE GRAPH FACE THIS REMOTE CHANNEL EXPOSES to the worker process it
 * serves.
 *
 * The list is the channel's own baseline access decision (`allowedTools`
 * below), the set the Pi worker process always registers as model-facing graph
 * tools (`src/platform/adapters/pi/execution/graph-worker.ts`) AND the host's
 * own per-call worker boundary ({@link WORKER_GRANTED_GRAPH_TOOLS},
 * `src/graph/host/tool-binding.ts`), so the baseline face a worker process is
 * HANDED, the face the channel SERVES and the face the host ENFORCES are one
 * declaration and cannot drift apart. Typed by the closed vocabulary
 * ({@link GraphToolName}), so a misspelled or renamed entry is a compile error
 * rather than a 403 a worker only discovers at runtime.
 *
 * THE BASELINE IS THE DELIVERY CHANNEL ALONE, because that is the whole
 * contract a dispatched worker holds by default: the attempt credential it was
 * handed, the prompt it was dispatched with, and its input view. It settles its
 * node by SUBMITTING AN OUTCOME — `graph_submit_outcome`. A host whose worker
 * role owns direct private subagents may additionally authorize the shared
 * downward delegation set through {@link GraphWorkerChannelOptions.delegationToolsOf};
 * the channel serves those names only for the calling worker grant that names
 * them, while `graph_audit` and every other graph tool stay outside both faces.
 * `graph_status` and `graph_audit` read the authoritative store, which the
 * boundary reserves to the declaring/operating principal, and the worker's
 * input view IS its information boundary: a worker that could read the store
 * would bypass the very view the dispatch derived for it, learning the runs,
 * nodes and effects it was never given. A forwarded non-granted `graph_status`
 * or `graph_audit` is therefore refused BY NAME through the channel's existing
 * refusal path (403, "This worker channel does not expose that tool"),
 * fail-closed, with no tool body run and no store read — the same call the host
 * refuses to the same worker in process with `worker-tool-forbidden`.
 */
export const WORKER_CHANNEL_GRAPH_TOOLS: readonly GraphToolName[] = Object.freeze([
  "graph_submit_outcome",
]);
const allowedTools: ReadonlySet<GraphToolName> = new Set(WORKER_CHANNEL_GRAPH_TOOLS);
const delegationToolNames: ReadonlySet<string> = new Set(WORKER_DELEGATION_GRAPH_TOOLS);
const tokenDigest = (token: string) => createHash("sha256").update(token).digest("hex");
const MAX_REQUEST_BYTES = 1024 * 1024;

/**
 * THE TOOL ONE WORKER-CHANNEL NAME DENOTES, WITH THE DEFINITION'S OWN TYPES.
 *
 * The channel is handed a CALLER-SUPPLIED record (`T`), while the name it
 * serves by arrives as runtime data. Resolving that name here is what keeps
 * each definition's declared types attached all the way to the call: the answer
 * is the record's own value type, so `args` stays the tool's zod shape and
 * `execute` keeps the argument type its author declared — instead of the
 * erased `z.ZodRawShape` / `{[k: string]: any}` an index signature over
 * `Record<string, CanonicalToolDef>` answers, which accepted a call the tool
 * never declared and only the runtime parse stood between.
 *
 * THE LOOKUP IS KEYED BY THE RECORD, not asserted: `name` is a key of the
 * record's own type, so `tools[name]` IS the named definition's own type, and a
 * name the record does not hold answers `undefined` for the caller to refuse.
 */
export function workerChannelToolOf<
  T extends Record<string, CanonicalToolDef>,
  K extends keyof T,
>(tools: T, name: K): T[K] | undefined {
  return holdsWorkerChannelTool(tools, name) ? tools[name] : undefined;
}

/**
 * Whether the record itself carries the name (an own property).
 *
 * A plain predicate, never an assertion: the record's own value type already
 * describes what a present name denotes, so this check establishes presence and
 * nothing more.
 */
function holdsWorkerChannelTool(tools: object, name: PropertyKey): boolean {
  return Object.prototype.hasOwnProperty.call(tools, name);
}

/**
 * PARSE ONE CALL'S ARGUMENTS AGAINST THE TOOL'S OWN DECLARED SHAPE AND RUN IT.
 *
 * `Def` carries its `Args` from the definition itself, so the value `z.object`
 * answers is exactly what `execute` declares and the two cannot drift apart: an
 * argument object that does not match the tool's shape is refused by the parse,
 * and the executed call is checked against the declared argument type rather than
 * against an index signature. The `strict` parse is the worker face's argument
 * rule and is unchanged — a call carrying a field the tool does not declare is
 * refused, as before.
 */
async function invokeWorkerChannelTool<Def extends CanonicalToolDef>(
  tool: Def,
  rawArgs: unknown,
  context: CanonicalToolContext,
): Promise<ToolResult> {
  const args = z.object(tool.args).strict().parse(rawArgs);
  return tool.execute(args, context);
}

/**
 * THE HOST'S RESPONSE ENVELOPE, READ RATHER THAN ASSERTED.
 *
 * `response.json()` is `any`, so the assertion this replaces manufactured the
 * tool's `ToolResult` from the host's convention: a 200 carrying `{ error }`
 * answered `undefined` TYPED as the tool's result, and the waiting worker could
 * not tell a result from a protocol failure. The envelope is now validated — a
 * string result, or the declared result object — so a response this protocol
 * does not define is REFUSED BY NAME instead of becoming a fabricated result.
 * A well-formed envelope is unchanged: `loose` objects keep the fields they
 * carry, and the same bytes parse to the same `ToolResult`.
 */
const workerChannelToolResult: z.ZodType<ToolResult> = z.union([
  z.string(),
  z.object({
    title: z.string().optional(),
    output: z.string(),
    metadata: z.record(z.string(), z.unknown()).optional(),
    attachments: z.array(z.object({
      type: z.literal("file"),
      mime: z.string(),
      url: z.string(),
      filename: z.string().optional(),
    })).optional(),
  }).loose(),
]);
const workerChannelEnvelope = z.object({ result: workerChannelToolResult }).loose();

/**
 * THE CHANNEL'S CALLER-SUPPLIED INPUTS.
 *
 * `routeDir` is where the per-session route files are published. It is REQUIRED
 * and passed in rather than derived here: the neutral graph layer does not own a
 * platform's session layout, so the host entry that does own it decides the
 * directory (Pi passes its native session directory). `resolveTool` is the
 * optional host-tool resolver described at the call site.
 */
export interface GraphWorkerChannelOptions {
  /** Directory the per-session `<sessionId>.channel.json` route files land in. */
  routeDir: string;
  resolveTool?(name: string, context: CanonicalToolContext): CanonicalToolDef | undefined;
  /**
   * Host-authorized downward delegation tools for the calling worker. The
   * channel serves these in addition to {@link WORKER_CHANNEL_GRAPH_TOOLS}
   * only when this resolver names them; it fails closed (no tools) when the
   * resolver is absent, throws, or returns an entry outside the shared
   * delegation vocabulary. `graph_audit` is never delegation and stays refused.
   */
  delegationToolsOf?(context: CanonicalToolContext): readonly GraphToolName[] | undefined;
}

function channelDelegationTools(
  resolve: GraphWorkerChannelOptions["delegationToolsOf"],
  context: CanonicalToolContext,
): readonly GraphToolName[] {
  if (resolve === undefined) return [];
  try {
    const resolved = resolve(context);
    if (!Array.isArray(resolved)) return [];
    return resolved.filter((name): name is GraphToolName =>
      typeof name === "string" && delegationToolNames.has(name));
  } catch {
    return [];
  }
}

/**
 * A worker submits to its owning host; it never starts a second scheduler.
 *
 * THE TOOL RECORD IS THE CALLER'S OWN TYPE. `T` is inferred from the record the
 * host passes — the concrete definitions, each with its declared `Args` — so
 * the face this channel serves keeps the tools' argument and result types
 * (see {@link workerChannelToolOf}); a record whose values are not canonical
 * tool definitions is refused at the call site rather than erased here.
 */
export async function openGraphWorkerChannel<T extends Record<string, CanonicalToolDef>>(
  tools: T,
  directory: string,
  storeRoot: string,
  options: GraphWorkerChannelOptions,
) {
  const store = GraphStore.openFile(storeRoot);
  const invocations = new Map<string, AbortController>();
  const active = new Set<{ readonly tokenDigest: string; readonly controller: AbortController }>();
  const server = createServer(async (request, response) => {
    const reply = (status: number, body: unknown) => {
      response.writeHead(status, { "content-type": "application/json" });
      response.end(JSON.stringify(body));
    };
    const authorization = request.headers.authorization;
    let caller;
    try {
      caller = typeof authorization === "string" && authorization.startsWith("Bearer ")
        ? store.workerChannels().find(record => record.tokenDigest === tokenDigest(authorization.slice(7))) : undefined;
    } catch {
      reply(503, { error: "Graph worker channel is unavailable" });
      return;
    }
    if (!caller || request.method !== "POST" || (request.url !== "/invoke" && request.url !== "/cancel")) {
      reply(403, { error: "Worker channel rejected the invocation" });
      return;
    }
    const controller = new AbortController();
    const activeEntry = { tokenDigest: caller.tokenDigest, controller };
    active.add(activeEntry);
    const aborted = () => controller.abort(new Error("Worker invocation disconnected"));
    const closed = () => { if (!response.writableEnded) aborted(); };
    let invocationKey: string | undefined;
    request.once("aborted", aborted);
    response.once("close", closed);
    try {
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of request) {
        const bytes = Buffer.from(chunk);
        size += bytes.length;
        if (size > MAX_REQUEST_BYTES) {
          reply(413, { error: "Worker invocation exceeds the size limit" });
          return;
        }
        chunks.push(bytes);
      }
      const input: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      if (request.url === "/cancel") {
        const cancellation = z.object({ callId: z.string().min(1).max(128) }).strict().parse(input);
        invocations.get(`${caller.tokenDigest}/${cancellation.callId}`)?.abort(new Error("Worker invocation cancelled"));
        reply(200, { cancelled: true });
        return;
      }
      const envelope = z.object({ tool: z.string(), args: z.record(z.string(), z.unknown()), callId: z.string().min(1).max(128).optional() }).strict().parse(input);
      if (envelope.callId) {
        const key = `${caller.tokenDigest}/${envelope.callId}`;
        if (invocations.has(key)) {
          reply(409, { error: "Duplicate worker invocation" });
          return;
        }
        invocationKey = key;
        invocations.set(key, controller);
      }
      // The name arrives as an unchecked `string`: it is narrowed into the
      // closed vocabulary FIRST, so the typed membership below is a real check
      // and a name outside the face cannot reach a tool definition at all.
      const context: CanonicalToolContext = {
        sessionID: caller.sessionId, agent: caller.agent, directory, worktree: directory,
        messageID: "worker-channel", abort: controller.signal,
        metadata() { }, async ask() { throw new Error("Worker channel cannot approve permissions"); },
      };
      const delegationTools = channelDelegationTools(options.delegationToolsOf, context);
      const tool = isGraphToolName(envelope.tool)
        ? allowedTools.has(envelope.tool) || delegationTools.includes(envelope.tool)
          ? workerChannelToolOf(tools, envelope.tool)
          : undefined
        : envelope.tool.startsWith("graph_") ? undefined : options?.resolveTool?.(envelope.tool, context);
      if (!tool) { reply(403, { error: "This worker channel does not expose that tool" }); return; }
      const result = await invokeWorkerChannelTool(tool, envelope.args, context);
      if (controller.signal.aborted) response.destroy(); else reply(200, { result });
    } catch {
      // Exceptions may contain caller data; the protocol deliberately returns no raw exception.
      if (controller.signal.aborted) response.destroy(); else reply(400, { error: "Worker invocation failed validation or execution" });
    } finally {
      request.off("aborted", aborted);
      response.off("close", closed);
      if (invocationKey) invocations.delete(invocationKey);
      active.delete(activeEntry);
    }
  });
  server.requestTimeout = 30_000;
  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => { server.off("error", reject); resolve(); });
    });
  } catch (error) { store.close(); throw error; }
  server.unref();
  const endpoint = `http://127.0.0.1:${(server.address() as AddressInfo).port}/invoke`;
  const routes = new Set<string>();
  const routeFor = (sessionId: string) => {
    if (!isWorkerChannelSessionId(sessionId)) {
      throw new Error("Worker channel session id is not a safe route filename");
    }
    return join(options.routeDir, `${sessionId}.channel.json`);
  };
  const publishRoute = (sessionId: string) => {
    const path = routeFor(sessionId);
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    const temporary = `${path}.${randomBytes(8).toString("hex")}.tmp`;
    try {
      writeFileSync(temporary, JSON.stringify({ endpoint }), { mode: 0o600, flag: "wx" });
      renameSync(temporary, path);
      routes.add(path);
    } finally { rmSync(temporary, { force: true }); }
    return path;
  };
  const removeRoute = (path: string | undefined) => {
    if (path === undefined) return;
    routes.delete(path);
    rmSync(path, { force: true });
  };
  const restoreRoute = (sessionId: string, previous: string | undefined): void => {
    const path = routeFor(sessionId);
    if (previous === undefined) {
      removeRoute(path);
      return;
    }
    const temporary = `${path}.${randomBytes(8).toString("hex")}.tmp`;
    try {
      writeFileSync(temporary, previous, { mode: 0o600, flag: "wx" });
      renameSync(temporary, path);
      routes.add(path);
    } finally {
      rmSync(temporary, { force: true });
    }
  };
  const abortSessionInvocations = (sessionId: string) => {
    const digests = new Set(
      store.workerChannels()
        .filter(record => record.sessionId === sessionId)
        .map(record => record.tokenDigest),
    );
    if (digests.size === 0) return;
    for (const entry of active) {
      if (digests.has(entry.tokenDigest)) {
        entry.controller.abort(new Error("Worker channel grant was revoked"));
      }
    }
  };
  try { for (const caller of store.workerChannels()) publishRoute(caller.sessionId); }
  catch (error) {
    for (const path of routes) rmSync(path, { force: true });
    server.close();
    store.close();
    throw error;
  }
  let closed = false;
  return {
    issue(sessionID: string, agent = ""): WorkerChannelGrant {
      if (closed) throw new Error("Worker channel is closed");
      const routeFile = routeFor(sessionID);
      const token = randomBytes(32).toString("base64url");
      const digest = tokenDigest(token);
      // PUBLISH THE ROUTE FIRST: if it cannot be written, no credential record
      // may be left behind for a token the caller never received. If the store
      // write then fails, the route we just published is rolled back.
      const previousRoute = existsSync(routeFile) ? readFileSync(routeFile, "utf8") : undefined;
      publishRoute(sessionID);
      try {
        store.rememberWorkerChannel({ tokenDigest: digest, sessionId: sessionID, agent });
      } catch (error) {
        try {
          restoreRoute(sessionID, previousRoute);
        } catch {
          // Rollback is best-effort; the original store failure is reported.
        }
        throw error;
      }
      return { endpoint, token, routeFile };
    },
    revoke(sessionID: string) {
      const routeFile = isWorkerChannelSessionId(sessionID) ? routeFor(sessionID) : undefined;
      abortSessionInvocations(sessionID);
      store.forgetWorkerChannels(sessionID);
      removeRoute(routeFile);
    },
    close() {
      if (closed) return;
      closed = true;
      for (const entry of active) entry.controller.abort();
      active.clear();
      invocations.clear();
      for (const path of routes) rmSync(path, { force: true });
      routes.clear();
      server.closeAllConnections();
      server.close();
      store.close();
    },
  };
}

export async function invokeGraphWorkerChannel(grant: WorkerChannelGrant, tool: string, args: unknown, signal?: AbortSignal) {
  const callId = randomBytes(16).toString("hex");
  const currentEndpoint = () => {
    if (grant.routeFile === undefined) return grant.endpoint;
    if (!existsSync(grant.routeFile)) {
      throw new Error("Graph worker channel route file is unavailable; the grant may have been revoked");
    }
    return z.object({ endpoint: z.string().regex(/^http:\/\/127\.0\.0\.1:[0-9]+\/invoke$/) }).strict()
      .parse(JSON.parse(readFileSync(grant.routeFile, "utf8"))).endpoint;
  };
  const send = async (endpoint: string) => {
    const response = await fetch(endpoint, {
      method: "POST", headers: { authorization: `Bearer ${grant.token}`, "content-type": "application/json", connection: "close" },
      body: JSON.stringify({ tool, args, callId }), signal,
    });
    if (response.status >= 500) throw new Error("Graph worker channel is unavailable");
    return response;
  };
  let endpoint = currentEndpoint();
  const cancel = () => {
    void fetch(endpoint.replace(/\/invoke$/, "/cancel"), {
      method: "POST", headers: { authorization: `Bearer ${grant.token}`, "content-type": "application/json", connection: "close" },
      body: JSON.stringify({ callId }),
    }).catch(() => {});
  };
  signal?.throwIfAborted();
  signal?.addEventListener("abort", cancel, { once: true });
  try {
    let response: Response | undefined;
    try { response = await send(endpoint); }
    catch (error) {
      if (tool !== "graph_submit_outcome" || !grant.routeFile || signal?.aborted) throw error;
      const deadline = Date.now() + 15_000;
      const retryable = new Error(
        "Graph host is still executing the worker invocation whose response was lost",
      );
      while (response === undefined) {
        signal?.throwIfAborted();
        try {
          endpoint = currentEndpoint();
          const attempt = await send(endpoint);
          // The FIRST request may still be executing when the retry lands:
          // the host answers the duplicate call id with 409. That is not a
          // rejection of the submission, so keep awaiting the same call.
          if (attempt.status === 409) {
            if (Date.now() >= deadline) throw retryable;
            await new Promise(resolve => setTimeout(resolve, 100));
            continue;
          }
          response = attempt;
        } catch (retryError) {
          if (retryError === retryable || signal?.aborted || Date.now() >= deadline) {
            throw retryError === retryable ? retryable : error;
          }
          await new Promise(resolve => setTimeout(resolve, 100));
        }
      }
    }
    if (!response.ok) throw new Error(`Graph host rejected the worker invocation (${response.status})`);
    const body: unknown = await response.json();
    const envelope = workerChannelEnvelope.safeParse(body);
    if (!envelope.success) {
      throw new Error(
        "Graph worker channel answered a malformed response envelope for " +
          JSON.stringify(tool) +
          ", so no tool result is fabricated",
      );
    }
    return envelope.data.result;
  } finally {
    signal?.removeEventListener("abort", cancel);
  }
}
