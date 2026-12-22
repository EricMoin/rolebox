import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { access, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";

export const inject = ["llm", "agents"];

function shortHash(value) {
  return createHash("sha256").update(value).digest("hex").slice(0, 12);
}

/** Write an empty authoritative graph ledger so the settlement read is blocked. */
function blockGraphLedger() {
  const dataDir = process.env.ROLEBOX_DATA_DIR?.trim() || join(homedir(), ".local", "share", "rolebox");
  const root = join(dataDir, "host", shortHash(realpathSync.native(process.cwd())));
  mkdirSync(root, { recursive: true });
  writeFileSync(join(root, "graph-acceptance-ledger.sqlite"), "");
}

/**
 * Wait for an OBSERVABLE signal instead of sleeping: the host commits the
 * dispatch execution's `created` row when its start continuation names the
 * run (the live run handle is installed synchronously in that same turn), so
 * from that moment the cancel port can address the execution. The wait returns
 * as soon as the fact is visible and keeps waiting under load up to the
 * deadline — no fixed delay is assumed anywhere.
 */
async function waitForConfirmedExecution(graphId, deadlineMs) {
  const dataDir = process.env.ROLEBOX_DATA_DIR?.trim() || join(homedir(), ".local", "share", "rolebox");
  const file = join(
    dataDir,
    "host",
    shortHash(realpathSync.native(process.cwd())),
    "graph-acceptance-ledger.sqlite",
  );
  const deadline = Date.now() + deadlineMs;
  while (true) {
    if (existsSync(file)) {
      let db;
      try {
        db = new DatabaseSync(file, { readOnly: true });
        const row = db.prepare(
          "SELECT execution_id FROM host_dispatch_executions " +
            "WHERE graph_id = ? AND state = 'created' LIMIT 1",
        ).get(graphId);
        if (row && typeof row.execution_id === "string" && row.execution_id.length > 0) return true;
      } catch {
        // The store may still be initializing or busy; wait and read again.
      } finally {
        try { db?.close(); } catch { /* best effort */ }
      }
    }
    if (Date.now() >= deadline) return false;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}

/** Persist an interrupted loop so the host's recovery path restores a failed loop. */
function restoreFailedLoop() {
  const dshHome = process.env.DSH_HOME?.trim() || join(homedir(), ".dsh");
  const directory = join(dshHome, ".rolebox", "state");
  mkdirSync(directory, { recursive: true });
  const state = {
    originSessionId: "restored-benchmark-session",
    agent: "fixture",
    basePrompt: "Restored fixture loop.",
    mode: "fresh",
    total: 2,
    current: 0,
    phase: "awaiting_worker",
    cancelRequested: false,
    startedAt: 1,
    updatedAt: 1,
    roundStartedAt: 1,
    schemaVersion: 1,
  };
  writeFileSync(join(directory, `loops-${shortHash(dshHome)}.json`), JSON.stringify({ version: 3, loops: [{ id: "restored-loop", state }] }));
}

function messageText(messages) {
  return (messages ?? []).flatMap(message => typeof message.content === "string" ? [message.content] :
    (message.content ?? []).filter(block => block.type === "text").map(block => block.text)).join("\n");
}

/** Tool result text, newest last. */
function toolTexts(messages) {
  return (messages ?? []).filter(message => message.role === "tool")
    .map(message => typeof message.content === "string" ? message.content : messageText([message]));
}

function lastToolText(messages) {
  return toolTexts(messages).at(-1) ?? "";
}

/** Number of completed tool calls visible in the model history. */
function toolResultCount(messages) {
  return (messages ?? []).filter(message => message.role === "tool").length;
}

/** System prompt plus system-role messages: the real prompt a host proved. */
function systemPrompt(options) {
  const parts = [options.system ?? ""];
  for (const message of options.messages ?? []) {
    if (message.role === "system") parts.push(messageText([message]));
  }
  return parts.filter(Boolean).join("\n");
}

function withDeadline(promise, milliseconds, label) {
  return Promise.race([promise, new Promise((_, reject) => {
    const timer = setTimeout(() => reject(new Error(`fixture ${label} timed out`)), milliseconds);
    timer.unref?.();
  })]);
}

function toolCallEvents(name, args, usage = { inputTokens: 7, cacheReadTokens: 3, outputTokens: 5 }) {
  const events = [
    { type: "block-start", index: 0, blockType: "tool-call" },
    { type: "block-end", index: 0, block: { type: "tool-call", id: randomUUID(), name, arguments: JSON.stringify(args) } },
  ];
  if (usage) events.push({ type: "usage", usage });
  events.push({ type: "finish", reason: { kind: "tool-calls" } });
  return events;
}

function textEvents(text, usage = { inputTokens: 7, cacheReadTokens: 3, outputTokens: 5 }) {
  const events = [
    { type: "block-start", index: 0, blockType: "text" },
    { type: "block-end", index: 0, block: { type: "text", text } },
  ];
  if (usage) events.push({ type: "usage", usage });
  events.push({ type: "finish", reason: { kind: "stop" } });
  return events;
}

function askToolEvents(questions) {
  return toolCallEvents("ask_user_question", { questions });
}

function teamIdFromMessages(messages) {
  for (const message of [...(messages ?? [])].reverse()) {
    if (message.role !== "tool") continue;
    const text = (message.content ?? []).find(block => block.type === "text")?.text;
    if (!text) continue;
    try {
      const value = JSON.parse(text);
      if (Array.isArray(value) && value[0]?.id) return value[0].id;
      if (value && typeof value === "object" && value.ownerSessionId && value.id) return value.id;
    } catch { /* not a team payload */ }
  }
  return undefined;
}

export async function apply(ctx, config) {
  const hostRequire = createRequire(config.runtimeAnchor);
  const { LlmAdapter } = await import(pathToFileURL(hostRequire.resolve("@deepseek-ai/dsh-llm")).href);
  class ScriptedAdapter extends LlmAdapter {
    async *stream(options) {
      if (config.mode === "ask" || config.mode === "ask-rounds") {
        // One real ask_user_question call, then a marker derived from the tool
        // result: the surface the interaction responder actually answered.
        const history = JSON.stringify(options.messages ?? []);
        const question = {
          id: "confirm",
          header: "Confirm",
          question: "Overwrite the existing file?",
          options: [{ label: "yes" }, { label: "no" }],
        };
        const rounds = config.rounds ?? [[question]];
        if (config.mode === "ask-rounds") {
          const asked = (history.match(/"name":"ask_user_question"/g) ?? []).length;
          if (asked < rounds.length) {
            for (const event of askToolEvents(rounds[asked])) yield event;
            return;
          }
          const toolText = lastToolText(options.messages).replace(/\s+/g, " ");
          for (const event of textEvents(toolText.includes('"yes"') ? "MULTI_ROUND_YES" : `MULTI_ROUND_OTHER:${toolText.slice(0, 200)}`)) yield event;
          return;
        }
        if (!history.includes('"name":"ask_user_question"')) {
          for (const event of askToolEvents(config.questions ?? [question])) yield event;
          return;
        }
        const toolText = lastToolText(options.messages);
        const marker = /"code"\s*:\s*"ASK_ABORTED"|SCRIPT_ABORT/.test(toolText) ? "USER_ABORTED"
          : /"code"\s*:\s*"ASK_TIMED_OUT"|SCRIPT_TIMEOUT/.test(toolText) ? "USER_TIMED_OUT"
            : /SCRIPT_INVALID|SCRIPT_ON_UNMATCHED|SIMULATOR_INVALID|SIMULATOR_TIMEOUT|SIMULATOR_INFRA|simulated answer|simulator/i.test(toolText) ? "USER_INVALID"
              : toolText.includes('"yes"') ? "USER_ANSWERED_YES"
                : `USER_OTHER:${toolText.replace(/\s+/g, " ").slice(0, 300)}`;
        for (const event of textEvents(marker)) yield event;
        return;
      }
      if (config.mode === "ask-delegated") {
        // Exercise the real gated answerer: a subagent caller must be rejected
        // by the host rule before the waterfall, and a non-primary peer must be
        // delegated (there is no other answerer, so the service reports it).
        const service = typeof ctx.get === "function" ? ctx.get("userQuestions") : undefined;
        if (!service) {
          for (const event of textEvents("NO_QUESTION_SERVICE")) yield event;
          return;
        }
        const probes = {};
        const parent = ctx.agents.get(options.sessionId);
        let child;
        try {
          child = await ctx.agents.create({
            sessionId: `child-${randomUUID()}`,
            parentAgent: parent,
            meta: { cwd: process.cwd(), parentSession: options.sessionId, origin: "subagent" },
            agentOptions: { provider: "example-provider", model: "scripted" },
            setup: scope => { scope.tools.presentAs?.("native"); },
          });
          try {
            await withDeadline(service.ask({ questions: [{ id: "child-q", question: "May the child ask?" }], agent: child.agent }), 5_000, "child ask");
            probes.child = { accepted: true };
          } catch (error) {
            probes.child = { accepted: false, code: error?.code ?? null, name: error?.name ?? null };
          }
        } finally {
          try { await child?.dispose(); } catch { /* evidence only */ }
        }
        let peer;
        try {
          peer = await ctx.agents.create({
            sessionId: `peer-${randomUUID()}`,
            meta: { cwd: process.cwd() },
            agentOptions: { provider: "example-provider", model: "scripted" },
            setup: scope => { scope.tools.presentAs?.("native"); },
          });
          try {
            await withDeadline(service.ask({ questions: [{ id: "peer-q", question: "May the peer ask?" }], agent: peer.agent }), 5_000, "peer ask");
            probes.peer = { accepted: true };
          } catch (error) {
            probes.peer = { accepted: false, code: error?.code ?? null, name: error?.name ?? null };
          }
        } finally {
          try { await peer?.dispose(); } catch { /* evidence only */ }
        }
        await writeFile(join(process.cwd(), "ask-delegated.json"), JSON.stringify(probes));
        for (const event of textEvents("DELEGATED_PROBE_DONE")) yield event;
        return;
      }
      if (config.mode === "ask-cancel") {
        // One real ask_user_question call; once the simulator child signals it
        // started, cancel the target agent so the pending ask is aborted while
        // the child is in flight (host-level cancellation seam).
        const history = JSON.stringify(options.messages ?? []);
        if (!history.includes('"name":"ask_user_question"')) {
          const question = {
            id: "confirm",
            header: "Confirm",
            question: "Overwrite the existing file?",
            options: [{ label: "yes" }, { label: "no" }],
          };
          for (const event of askToolEvents(config.questions ?? [question])) yield event;
          if (typeof config.cancelMarker === "string") {
            const marker = config.cancelMarker;
            const sessionId = options.sessionId;
            void (async () => {
              const deadline = Date.now() + 30_000;
              let found = false;
              while (Date.now() < deadline) {
                try { await access(marker); found = true; break; } catch { await new Promise(resolve => setTimeout(resolve, 20)); }
              }
              if (!found) return;
              ctx.agents.get(sessionId)?.cancel?.({ kind: "user" });
            })();
          }
          return;
        }
        for (const event of textEvents("ASK_CANCEL_DONE")) yield event;
        return;
      }
      if (config.mode === "simulator" || config.mode === "simulator-timeout") {
        if (typeof config.startedFile === "string") {
          await writeFile(config.startedFile, JSON.stringify({ pid: process.pid, at: Date.now() }));
        }
        if (config.mode === "simulator-timeout") {
          await new Promise((resolve, reject) => {
            if (options.signal?.aborted) return reject(options.signal.reason);
            options.signal?.addEventListener("abort", () => reject(options.signal.reason), { once: true });
          });
          return;
        }
        const prompt = systemPrompt(options);
        let text;
        if (config.rawText !== undefined) {
          text = config.rawText;
        } else if (config.roleMarker && !prompt.includes(config.roleMarker)) {
          text = "ROLE_MARKER_MISSING";
        } else if (config.presetMarker && !prompt.includes(config.presetMarker)) {
          text = "PRESET_MARKER_MISSING";
        } else {
          let answers = config.answers;
          if (!answers) {
            const instruction = messageText(options.messages);
            const questions = JSON.parse((instruction.match(/Questions: (\[.*\])\n/) ?? [])[1] ?? "[]");
            answers = questions.map(question => ({
              id: question.id,
              selected: [(question.options ?? ["ok"])[0]],
            }));
          }
          text = "```json\n" + JSON.stringify({ answers }) + "\n```";
        }
        for (const event of textEvents(text, config.usage === null
          ? undefined
          : { inputTokens: 9, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 4 })) yield event;
        return;
      }
      if (config.mode === "workspace" && JSON.stringify(options.messages).includes("APPLY_WORKSPACE_FIX")) {
        const history = JSON.stringify(options.messages);
        const name = !history.includes('"name":"read"') ? "read" : !history.includes('"name":"edit"') ? "edit" : undefined;
        if (name) {
          const args = name === "read" ? { file_path: "src/sum.mjs" } : {
            file_path: "src/sum.mjs", old_string: "return values.reduce((total, value) => total + value);",
            new_string: "return values.reduce((total, value) => total + value, 0);",
          };
          yield { type: "block-start", index: 0, blockType: "tool-call" };
          yield { type: "block-end", index: 0, block: { type: "tool-call", id: randomUUID(), name, arguments: JSON.stringify(args) } };
          yield { type: "usage", usage: { inputTokens: 7, cacheReadTokens: 3, outputTokens: 5 } };
          yield { type: "finish", reason: { kind: "tool-calls" } };
          return;
        }
      }
      if (config.mode === "loop" && options.sessionId?.startsWith("benchmark-") && !JSON.stringify(options.messages).includes('"name":"loop_start"')) {
        yield { type: "block-start", index: 0, blockType: "tool-call" };
        yield { type: "block-end", index: 0, block: { type: "tool-call", id: randomUUID(), name: "loop_start", arguments: JSON.stringify({ prompt: "Complete each fixture loop round.", iterations: 2, mode: "fresh" }) } };
        yield { type: "usage", usage: { inputTokens: 7, cacheReadTokens: 3, outputTokens: 5 } };
        yield { type: "finish", reason: { kind: "tool-calls" } };
        return;
      }
      if (config.mode === "skill") {
        const history = JSON.stringify(options.messages);
        if (!history.includes('"name":"skill"')) {
          yield { type: "block-start", index: 0, blockType: "tool-call" };
          yield { type: "block-end", index: 0, block: { type: "tool-call", id: randomUUID(), name: "skill", arguments: JSON.stringify({ name: "fixture-note" }) } };
          yield { type: "usage", usage: { inputTokens: 7, cacheReadTokens: 3, outputTokens: 5 } };
          yield { type: "finish", reason: { kind: "tool-calls" } };
          return;
        }
        yield { type: "block-start", index: 0, blockType: "text" };
        yield { type: "block-end", index: 0, block: { type: "text", text: history.includes("NATIVE_SKILL_LOADED") ? "NATIVE_SKILL_LOADED" : "Skill did not load" } };
        yield { type: "usage", usage: { inputTokens: 7, cacheReadTokens: 3, outputTokens: 5 } };
        yield { type: "finish", reason: { kind: "stop" } };
        return;
      }
      if (config.mode === "graph-stopped") {
        const history = JSON.stringify(options.messages);
        const text = messageText(options.messages);
        const isPrimary = options.sessionId?.startsWith("benchmark-") ?? false;
        const graphIdFromPrompt = text.match(/graph_id:\s+([^\s]+)/)?.[1];
        const nodeId = text.match(/node_id:\s+([^\s]+)/)?.[1];
        const credential = text.match(/credential:\s+([^\s]+)/)?.[1];
        if (!isPrimary && graphIdFromPrompt && nodeId) {
          if (!history.includes('"name":"graph_submit_outcome"')) {
            yield { type: "block-start", index: 0, blockType: "tool-call" };
            yield { type: "block-end", index: 0, block: { type: "tool-call", id: randomUUID(), name: "graph_submit_outcome",
              arguments: JSON.stringify({ graph_id: graphIdFromPrompt, node_id: nodeId, outcome_id: "failed", credential,
                data: { marker: "produced" } }) } };
            yield { type: "usage", usage: { inputTokens: 7, cacheReadTokens: 3, outputTokens: 5 } };
            yield { type: "finish", reason: { kind: "tool-calls" } };
            return;
          }
          yield { type: "block-start", index: 0, blockType: "text" };
          yield { type: "block-end", index: 0, block: { type: "text", text: "WORKER_DONE" } };
          yield { type: "usage", usage: { inputTokens: 7, cacheReadTokens: 3, outputTokens: 5 } };
          yield { type: "finish", reason: { kind: "stop" } };
          return;
        }
        if (!history.includes('"name":"graph_declare"')) {
          // The stranded node feeds on an outcome the producer never submits,
          // so the run stops with an unreachable pending node.
          yield { type: "block-start", index: 0, blockType: "tool-call" };
          yield { type: "block-end", index: 0, block: { type: "tool-call", id: randomUUID(), name: "graph_declare",
            arguments: JSON.stringify({ declaration: { version: 3, name: "benchmark.stopped", nodes: [
              { id: "produce", agent: "fixture--worker", prompt: "Produce a fixture result.", outcomes: [{ id: "done" }, { id: "failed" }] },
              { id: "stranded", agent: "fixture--worker", prompt: "This node can never be reached.",
                inputs: [{ from: "produce", outcome: "done" }], outcomes: [{ id: "done" }] },
            ], edges: [{ from: "produce", to: "stranded", outcome: "done" }] } }) } };
          yield { type: "usage", usage: { inputTokens: 7, cacheReadTokens: 3, outputTokens: 5 } };
          yield { type: "finish", reason: { kind: "tool-calls" } };
          return;
        }
        yield { type: "block-start", index: 0, blockType: "text" };
        yield { type: "block-end", index: 0, block: { type: "text", text: "GRAPH_STOPPED" } };
        yield { type: "usage", usage: { inputTokens: 7, cacheReadTokens: 3, outputTokens: 5 } };
        yield { type: "finish", reason: { kind: "stop" } };
        return;
      }
      if (config.mode === "graph" || config.mode === "graph-empty-wake" || config.mode === "graph-aborted-wake") {
        const history = JSON.stringify(options.messages);
        const text = (options.messages ?? []).flatMap(message => typeof message.content === "string" ? [message.content] :
          (message.content ?? []).filter(block => block.type === "text").map(block => block.text)).join("\n");
        const graphId = text.match(/graph_id:\s+([^\s]+)/)?.[1];
        const nodeId = text.match(/node_id:\s+([^\s]+)/)?.[1];
        const credential = text.match(/credential:\s+([^\s]+)/)?.[1];
        let tool;
        let args;
        if (graphId && !history.includes('"name":"graph_submit_outcome"')) {
          tool = "graph_submit_outcome";
          args = { graph_id: graphId, node_id: nodeId, outcome_id: "done", credential,
            data: { marker: nodeId === "produce" ? "accepted-input" : "consumed-input" } };
        } else if (!graphId && !history.includes('"name":"graph_declare"')) {
          tool = "graph_declare";
          args = { declaration: { version: 3, name: "benchmark.graph", nodes: [
            { id: "produce", agent: "fixture--worker", prompt: "Produce a fixture result.", outcomes: [{ id: "done" }] },
            { id: "consume", agent: "fixture--worker", prompt: "Consume the producer result.", inputs: [{ from: "produce", outcome: "done" }], outcomes: [{ id: "done" }] },
          ], edges: [{ from: "produce", to: "consume", outcome: "done" }] } };
        }
        if (tool) {
          yield { type: "block-start", index: 0, blockType: "tool-call" };
          yield { type: "block-end", index: 0, block: { type: "tool-call", id: randomUUID(), name: tool, arguments: JSON.stringify(args) } };
          yield { type: "usage", usage: { inputTokens: 7, cacheReadTokens: 3, outputTokens: 5 } };
          yield { type: "finish", reason: { kind: "tool-calls" } };
          return;
        }
        if (!graphId && !text.includes("[GRAPH COMPLETE]")) {
          yield { type: "block-start", index: 0, blockType: "text" };
          yield { type: "block-end", index: 0, block: { type: "text", text: "Awaiting graph completion" } };
          yield { type: "usage", usage: { inputTokens: 7, cacheReadTokens: 3, outputTokens: 5 } };
          yield { type: "finish", reason: { kind: "stop" } };
          return;
        }
        if (config.mode === "graph-empty-wake") {
          // The wake turn completes without assistant text (tool-only/empty).
          yield { type: "finish", reason: { kind: "stop" } };
          return;
        }
        if (config.mode === "graph-aborted-wake") {
          // The wake turn ends unsuccessfully after emitting an assistant reply
          // candidate; the reply must not become the default final reply.
          yield { type: "block-start", index: 0, blockType: "text" };
          yield { type: "block-end", index: 0, block: { type: "text", text: "ABORTED_WAKE_TEXT" } };
          yield { type: "finish", reason: { kind: "error", failure: { code: "FIXTURE_WAKE_ABORT", message: "Scripted wake abort" } } };
          return;
        }
      }
      if (config.mode === "graph-multi") {
        const history = JSON.stringify(options.messages);
        const text = messageText(options.messages);
        const isPrimary = options.sessionId?.startsWith("benchmark-") ?? false;
        const graphId = text.match(/graph_id:\s+([^\s]+)/)?.[1];
        const nodeId = text.match(/node_id:\s+([^\s]+)/)?.[1];
        const credential = text.match(/credential:\s+([^\s]+)/)?.[1];
        if (!isPrimary && graphId && nodeId) {
          if (!history.includes('"name":"graph_submit_outcome"')) {
            const marker = join(process.cwd(), "driven-done.txt");
            const deadline = Date.now() + 8_000;
            while (!existsSync(marker) && Date.now() < deadline) {
              await new Promise(resolve => setTimeout(resolve, 20));
            }
            // Give the second driven turn time to finish before the graph
            // completes, so the wake turn strictly follows the episode.
            await new Promise(resolve => setTimeout(resolve, 150));
            yield { type: "block-start", index: 0, blockType: "tool-call" };
            yield { type: "block-end", index: 0, block: { type: "tool-call", id: randomUUID(), name: "graph_submit_outcome",
              arguments: JSON.stringify({ graph_id: graphId, node_id: nodeId, outcome_id: "done", credential,
                data: { marker: nodeId === "produce" ? "accepted-input" : "consumed-input" } }) } };
            yield { type: "usage", usage: { inputTokens: 7, cacheReadTokens: 3, outputTokens: 5 } };
            yield { type: "finish", reason: { kind: "tool-calls" } };
            return;
          }
          yield { type: "block-start", index: 0, blockType: "text" };
          yield { type: "block-end", index: 0, block: { type: "text", text: "WORKER_DONE" } };
          yield { type: "usage", usage: { inputTokens: 7, cacheReadTokens: 3, outputTokens: 5 } };
          yield { type: "finish", reason: { kind: "stop" } };
          return;
        }
        if (!isPrimary) {
          yield { type: "block-start", index: 0, blockType: "text" };
          yield { type: "block-end", index: 0, block: { type: "text", text: "WORKER_IDLE" } };
          yield { type: "usage", usage: { inputTokens: 7, cacheReadTokens: 3, outputTokens: 5 } };
          yield { type: "finish", reason: { kind: "stop" } };
          return;
        }
        if (!history.includes('"name":"graph_declare"')) {
          yield { type: "block-start", index: 0, blockType: "tool-call" };
          yield { type: "block-end", index: 0, block: { type: "tool-call", id: randomUUID(), name: "graph_declare",
            arguments: JSON.stringify({ declaration: { version: 3, name: "benchmark.multi", nodes: [
              { id: "produce", agent: "fixture--worker", prompt: "Produce a fixture result.", outcomes: [{ id: "done" }] },
              { id: "consume", agent: "fixture--worker", prompt: "Consume the producer result.", inputs: [{ from: "produce", outcome: "done" }], outcomes: [{ id: "done" }] },
            ], edges: [{ from: "produce", to: "consume", outcome: "done" }] } }) } };
          yield { type: "usage", usage: { inputTokens: 7, cacheReadTokens: 3, outputTokens: 5 } };
          yield { type: "finish", reason: { kind: "tool-calls" } };
          return;
        }
        if (text.includes("[GRAPH COMPLETE]")) {
          yield { type: "block-start", index: 0, blockType: "text" };
          yield { type: "block-end", index: 0, block: { type: "text", text: "GRAPH_WAKE_FINAL" } };
          yield { type: "usage", usage: { inputTokens: 7, cacheReadTokens: 3, outputTokens: 5 } };
          yield { type: "finish", reason: { kind: "stop" } };
          return;
        }
        const drivenTurn = Math.max(1, (options.messages ?? []).filter(message => message.role === "user").length - 1);
        if (drivenTurn >= 2) {
          await writeFile(join(process.cwd(), "driven-done.txt"), "done");
          yield { type: "block-start", index: 0, blockType: "text" };
          yield { type: "block-end", index: 0, block: { type: "text", text: "SECOND_DRIVEN" } };
          yield { type: "usage", usage: { inputTokens: 7, cacheReadTokens: 3, outputTokens: 5 } };
          yield { type: "finish", reason: { kind: "stop" } };
          return;
        }
        yield { type: "block-start", index: 0, blockType: "text" };
        yield { type: "block-end", index: 0, block: { type: "text", text: "WAITING_FIRST" } };
        yield { type: "usage", usage: { inputTokens: 7, cacheReadTokens: 3, outputTokens: 5 } };
        yield { type: "finish", reason: { kind: "stop" } };
        return;
      }
      if (config.mode === "trace-utilities") {
        const text = messageText(options.messages);
        const step = toolResultCount(options.messages);
        const names = new Set((options.tools ?? []).map(tool => tool.name));
        if (options.sessionId?.startsWith("benchmark-")) {
          if (!step) {
            const catalog = ["read", "hashline_read", "interactive_terminal", "browse_open", "bash", "glob", "grep", "role_tools"]
              .filter(name => names.has(name)).join(",");
            if (catalog !== "read,hashline_read,interactive_terminal,browse_open") throw Error("Unexpected native tools: " + catalog);
            yield* toolCallEvents("graph_declare", { declaration: {
              version: 3, name: "benchmark.utilities", nodes: [
                { id: "check", agent: "fixture--worker", prompt: "Check utilities.",
                  ...(config.presentation !== "native" && { toolPresentation: { mode: "discover",
                    preload: config.presentation === "preload"
                      ? ["hashline_read", "interactive_terminal", "browse_open", "browse_eval", "browse_screenshot"]
                      : ["hashline_read"] } }),
                  outcomes: [{ id: "done" }] },
              ], edges: [],
            } });
          } else yield* textEvents(text.includes("[GRAPH COMPLETE]") ? "UTILITIES_DONE" : "Waiting");
          return;
        }
        const steps = [
          ["hashline_read", { filePath: "." }],
          ["hashline_read", { filePath: "." }],
          ...(config.presentation === "discover" ? ["interactive_terminal", "browse_open", ...(config.live ? ["browse_eval", "browse_screenshot"] : [])]
            .map(name => ["graph_worker_tools", { action: "describe", name }]) : []),
          ["interactive_terminal", { action: "run", command: process.execPath, args: ["-e", "console.log(42)"] }],
          ["browse_open", { url: "invalid" }],
          ...(config.live ? [
            ["browse_open", { url: pathToFileURL(join(process.cwd(), "index.html")).href }],
            ["browse_open", { viewport: { width: 320, height: 500 } }],
            ["browse_eval", { expression: "document.title + innerWidth" }],
            ["browse_screenshot", {}],
          ] : []),
        ];
        if (step < steps.length) {
          const [name, args] = steps[step];
          if (!names.has(name)) throw Error("Missing worker utility " + name);
          yield* toolCallEvents(name, args);
        } else if (step === steps.length) {
          const evidence = toolTexts(options.messages).join(" ");
          if (!evidence.includes("theme.css") || !evidence.includes("42") || !evidence.includes("invalid_arguments")
              || (config.live && !evidence.includes("Fixture320"))) throw Error("Incomplete utility results");
          yield* toolCallEvents("graph_submit_outcome", {
            graph_id: text.match(/graph_id:\s+([^\s]+)/)?.[1], node_id: "check", outcome_id: "done",
            credential: text.match(/credential:\s+([^\s]+)/)?.[1], data: {},
          });
        } else yield* textEvents("CHECKED");
        return;
      }
      if (config.mode === "trace-primary") {
        // Real workspace fs tools through the real DSH host: write, read the
        // written version, repeat, edit, changed read, repeat, decoy read, an
        // absent read (which emits an error-joined observation) and a failed
        // edit (tool error without a file event).
        const steps = [
          { name: "write", args: { file_path: "src/impl.ts", content: "export const value = 1;\n" } },
          { name: "read", args: { file_path: "src/impl.ts" } },
          { name: "read", args: { file_path: "src/impl.ts" } },
          { name: "edit", args: { file_path: "src/impl.ts", old_string: "value = 1", new_string: "value = 2" } },
          { name: "read", args: { file_path: "src/impl.ts" } },
          { name: "read", args: { file_path: "src/impl.ts" } },
          { name: "read", args: { file_path: "decoy/secret.txt" } },
          { name: "read", args: { file_path: "missing/absent.txt" } },
          { name: "edit", args: { file_path: "src/impl.ts", old_string: "not present", new_string: "x" } },
        ];
        const index = toolResultCount(options.messages);
        if (index < steps.length) {
          const step = steps[index];
          for (const event of toolCallEvents(step.name, step.args)) yield event;
          return;
        }
        for (const event of textEvents("TRACE_PRIMARY_DONE")) yield event;
        return;
      }
      if (config.mode === "trace-graph") {
        const history = JSON.stringify(options.messages);
        const text = messageText(options.messages);
        const isPrimary = options.sessionId?.startsWith("benchmark-") ?? false;
        const graphId = text.match(/graph_id:\s+([^\s]+)/)?.[1];
        const nodeId = text.match(/node_id:\s+([^\s]+)/)?.[1];
        const credential = text.match(/credential:\s+([^\s]+)/)?.[1];
        if (!isPrimary && graphId && nodeId) {
          const step = toolResultCount(options.messages);
          if (nodeId === "produce") {
            if (step === 0) {
              for (const event of toolCallEvents("write", { file_path: "src/feature.ts", content: "export const feature = true;\n" })) yield event;
              return;
            }
            if (step === 1) {
              for (const event of toolCallEvents("graph_submit_outcome", {
                graph_id: graphId, node_id: nodeId, outcome_id: "done", credential,
                data: { marker: "produced" },
              })) yield event;
              return;
            }
            for (const event of textEvents("WORKER_DONE")) yield event;
            return;
          }
          if (nodeId === "review") {
            if (step === 0 || step === 1) {
              for (const event of toolCallEvents("read", { file_path: "src/feature.ts" })) yield event;
              return;
            }
            if (step === 2) {
              for (const event of toolCallEvents("graph_submit_outcome", {
                graph_id: graphId, node_id: nodeId, outcome_id: "done", credential,
                data: { marker: "reviewed" },
              })) yield event;
              return;
            }
            for (const event of textEvents("REVIEW_DONE")) yield event;
            return;
          }
          for (const event of textEvents("WORKER_IDLE")) yield event;
          return;
        }
        if (!history.includes('"name":"graph_declare"')) {
          for (const event of toolCallEvents("graph_declare", {
            graph_id: "benchmark.trace.graph",
            declaration: {
              version: 3,
              name: "benchmark.trace.graph",
              nodes: [
                { id: "produce", agent: "fixture--worker", prompt: "Write the fixture feature.", outcomes: [{ id: "done" }] },
                {
                  id: "review", agent: "fixture--reviewer", prompt: "Review the fixture feature.",
                  inputs: [{ from: "produce", outcome: "done" }], outcomes: [{ id: "done" }],
                },
              ],
              edges: [{ from: "produce", to: "review", outcome: "done" }],
            },
          })) yield event;
          return;
        }
        if (text.includes("[GRAPH COMPLETE]")) {
          for (const event of textEvents("TRACE_GRAPH_FINAL")) yield event;
          return;
        }
        for (const event of textEvents("Awaiting graph completion")) yield event;
        return;
      }
      if (config.mode === "trace-final") {
        // Bounded two-write flow: worker writes v1, reviewer reads v1, worker
        // writes v2, a second reviewer attempt reads the final version. The
        // first review read is fresh but non-final; only the recheck is final.
        const history = JSON.stringify(options.messages);
        const text = messageText(options.messages);
        const isPrimary = options.sessionId?.startsWith("benchmark-") ?? false;
        const graphId = text.match(/graph_id:\s+([^\s]+)/)?.[1];
        const nodeId = text.match(/node_id:\s+([^\s]+)/)?.[1];
        const credential = text.match(/credential:\s+([^\s]+)/)?.[1];
        if (!isPrimary && graphId && nodeId) {
          const step = toolResultCount(options.messages);
          if (nodeId === "produce") {
            if (step === 0) {
              for (const event of toolCallEvents("write", { file_path: "src/final.ts", content: "export const final = 1;\n" })) yield event;
              return;
            }
            if (step === 1) {
              for (const event of toolCallEvents("graph_submit_outcome", {
                graph_id: graphId, node_id: nodeId, outcome_id: "done", credential,
                data: { marker: "produced" },
              })) yield event;
              return;
            }
            for (const event of textEvents("FINAL_WORKER_DONE")) yield event;
            return;
          }
          if (nodeId === "review") {
            if (step === 0) {
              for (const event of toolCallEvents("read", { file_path: "src/final.ts" })) yield event;
              return;
            }
            if (step === 1) {
              for (const event of toolCallEvents("graph_submit_outcome", {
                graph_id: graphId, node_id: nodeId, outcome_id: "done", credential,
                data: { marker: "reviewed-v1" },
              })) yield event;
              return;
            }
            for (const event of textEvents("FINAL_REVIEW_DONE")) yield event;
            return;
          }
          if (nodeId === "revise") {
            // The real host fs-observation policy requires a prior read in the
            // same session before overwriting an existing file.
            if (step === 0) {
              for (const event of toolCallEvents("read", { file_path: "src/final.ts" })) yield event;
              return;
            }
            if (step === 1) {
              for (const event of toolCallEvents("write", { file_path: "src/final.ts", content: "export const final = 2;\n" })) yield event;
              return;
            }
            if (step === 2) {
              for (const event of toolCallEvents("graph_submit_outcome", {
                graph_id: graphId, node_id: nodeId, outcome_id: "done", credential,
                data: { marker: "revised" },
              })) yield event;
              return;
            }
            for (const event of textEvents("FINAL_REVISE_DONE")) yield event;
            return;
          }
          if (nodeId === "recheck") {
            if (step === 0) {
              for (const event of toolCallEvents("read", { file_path: "src/final.ts" })) yield event;
              return;
            }
            if (step === 1) {
              for (const event of toolCallEvents("graph_submit_outcome", {
                graph_id: graphId, node_id: nodeId, outcome_id: "done", credential,
                data: { marker: "rechecked-v2" },
              })) yield event;
              return;
            }
            for (const event of textEvents("FINAL_RECHECK_DONE")) yield event;
            return;
          }
          for (const event of textEvents("WORKER_IDLE")) yield event;
          return;
        }
        if (!history.includes('"name":"graph_declare"')) {
          for (const event of toolCallEvents("graph_declare", {
            graph_id: "benchmark.trace.final",
            declaration: {
              version: 3,
              name: "benchmark.trace.final",
              nodes: [
                { id: "produce", agent: "fixture--worker", prompt: "Write the fixture file.", outcomes: [{ id: "done" }] },
                {
                  id: "review", agent: "fixture--reviewer", prompt: "Review the first version.",
                  inputs: [{ from: "produce", outcome: "done" }], outcomes: [{ id: "done" }],
                },
                {
                  id: "revise", agent: "fixture--worker", prompt: "Revise the fixture file.",
                  inputs: [{ from: "review", outcome: "done" }], outcomes: [{ id: "done" }],
                },
                {
                  id: "recheck", agent: "fixture--reviewer", prompt: "Recheck the final version.",
                  inputs: [{ from: "revise", outcome: "done" }], outcomes: [{ id: "done" }],
                },
              ],
              edges: [
                { from: "produce", to: "review", outcome: "done" },
                { from: "review", to: "revise", outcome: "done" },
                { from: "revise", to: "recheck", outcome: "done" },
              ],
            },
          })) yield event;
          return;
        }
        if (text.includes("[GRAPH COMPLETE]")) {
          for (const event of textEvents("TRACE_FINAL_GRAPH")) yield event;
          return;
        }
        for (const event of textEvents("Awaiting graph completion")) yield event;
        return;
      }
      if (config.mode === "cancel-inflight") {
        // Deterministic graph-cancel settlement: turn 1 declares a one-node
        // graph whose worker stays live; turn 2 cancels it through the real
        // graph_control tool. The worker waits on its abort signal, so the run
        // can only settle if the confirmed cancellation closes the abandoned
        // attempt's effects.
        const history = JSON.stringify(options.messages);
        const text = messageText(options.messages);
        const isPrimary = options.sessionId?.startsWith("benchmark-") ?? false;
        if (!isPrimary) {
          // The worker's first stream proves the live subagent exists; the
          // primary waits for this flag before requesting the cancel so the
          // dispatch's execution is confirmed rather than still being created.
          config.workerLive = true;
          if (options.signal?.aborted) return;
          await new Promise((resolve) => {
            if (options.signal?.aborted) { resolve(undefined); return; }
            options.signal?.addEventListener("abort", () => resolve(undefined), { once: true });
          });
          return;
        }
        if (!history.includes('"name":"graph_declare"')) {
          yield { type: "block-start", index: 0, blockType: "tool-call" };
          yield { type: "block-end", index: 0, block: { type: "tool-call", id: randomUUID(), name: "graph_declare",
            arguments: JSON.stringify({ graph_id: "benchmark.cancel.inflight", declaration: {
              version: 3, name: "benchmark.cancel.inflight",
              nodes: [{ id: "work", agent: "fixture--worker", prompt: "Wait until cancelled.", outcomes: [{ id: "done" }] }],
              edges: [] } }) } };
          yield { type: "usage", usage: { inputTokens: 7, cacheReadTokens: 3, outputTokens: 5 } };
          yield { type: "finish", reason: { kind: "tool-calls" } };
          return;
        }
        if (text.includes("TURN2_CANCEL") && !history.includes('"name":"graph_control"')) {
          const deadline = Date.now() + 8_000;
          while (config.workerLive !== true && Date.now() < deadline) {
            await new Promise(resolve => setTimeout(resolve, 20));
          }
          if (config.workerLive !== true) {
            for (const event of textEvents("CANCEL_INFLIGHT_NO_WORKER")) yield event;
            return;
          }
          // WAIT FOR THE OBSERVABLE CONFIRMATION, NOT A TIMER: the cancel names
          // a confirmed execution only once the start continuation committed
          // the dispatch execution's `created` row (the live run handle is
          // installed in the same turn). Waiting for that fact is deterministic
          // and cannot race under load.
          if (!(await waitForConfirmedExecution("benchmark.cancel.inflight", deadline - Date.now()))) {
            for (const event of textEvents("CANCEL_INFLIGHT_NO_EXECUTION")) yield event;
            return;
          }
          yield { type: "block-start", index: 0, blockType: "tool-call" };
          yield { type: "block-end", index: 0, block: { type: "tool-call", id: randomUUID(), name: "graph_control",
            arguments: JSON.stringify({ graph_id: "benchmark.cancel.inflight", command: "cancel", reason: "superseded by the new plan" }) } };
          yield { type: "usage", usage: { inputTokens: 7, cacheReadTokens: 3, outputTokens: 5 } };
          yield { type: "finish", reason: { kind: "tool-calls" } };
          return;
        }
        if (text.includes("TURN2_CANCEL")) {
          for (const event of textEvents("CANCEL_INFLIGHT_DONE")) yield event;
          return;
        }
        for (const event of textEvents("Awaiting graph completion")) yield event;
        return;
      }
      if (config.mode === "asset-native-write") {
        // No subagents in the fixture role so the root role's skills stay in
        // the real native skill catalog; load the skill, then write a file.
        const steps = [
          ["skill", { name: "fixture-note" }],
          ["write", { file_path: "src/native-asset.ts", content: "export const nativeAsset = true;\n" }],
        ];
        const stepIndex = toolResultCount(options.messages);
        if (stepIndex < steps.length) {
          const [name, args] = steps[stepIndex];
          for (const event of toolCallEvents(name, args)) yield event;
          return;
        }
        for (const event of textEvents("ASSET_NATIVE_WRITE_DONE")) yield event;
        return;
      }
      if (config.mode.startsWith("trace-asset-")) {
        // Real asset loaders (native skill + rolebox loaders) driven through
        // the real DSH host; every tool call is a real host tool result.
        const emit = (name, args) => [
          { type: "block-start", index: 0, blockType: "tool-call" },
          { type: "block-end", index: 0, block: { type: "tool-call", id: randomUUID(), name, arguments: JSON.stringify(args) } },
          { type: "usage", usage: { inputTokens: 7, cacheReadTokens: 3, outputTokens: 5 } },
          { type: "finish", reason: { kind: "tool-calls" } },
        ];
        const text = reply => [
          { type: "block-start", index: 0, blockType: "text" },
          { type: "block-end", index: 0, block: { type: "text", text: reply } },
          { type: "usage", usage: { inputTokens: 7, cacheReadTokens: 3, outputTokens: 5 } },
          { type: "finish", reason: { kind: "stop" } },
        ];
        const history = JSON.stringify(options.messages);
        const promptText = messageText(options.messages);
        const isPrimary = options.sessionId?.startsWith("benchmark-") ?? false;
        const drivenTurn = Math.max(1, (options.messages ?? []).filter(message => message.role === "user").length - 1);
        const graphId = promptText.match(/graph_id:\s+([^\s]+)/)?.[1];
        const nodeId = promptText.match(/node_id:\s+([^\s]+)/)?.[1];
        const credential = promptText.match(/credential:\s+([^\s]+)/)?.[1];
        const step = toolResultCount(options.messages);
        if (config.mode === "trace-asset-primary") {
          const steps = [
            ["load_role_skill", { name: "fixture-note" }],
            ["load_reference", { name: "guide" }],
            ["load_reference", { name: "missing-ref" }],
            ["write", { file_path: "src/asset.ts", content: "export const asset = 1;\n" }],
          ];
          if (step < steps.length) {
            const [name, args] = steps[step];
            for (const event of emit(name, args)) yield event;
            return;
          }
          for (const event of text("TRACE_ASSET_PRIMARY_DONE")) yield event;
          return;
        }
        if (config.mode === "trace-asset-late") {
          const steps = [
            ["read", { file_path: "src/late.ts" }],
            ["edit", { file_path: "src/late.ts", old_string: "late = 1", new_string: "late = 2" }],
            ["load_reference", { name: "guide" }],
          ];
          if (step < steps.length) {
            const [name, args] = steps[step];
            for (const event of emit(name, args)) yield event;
            return;
          }
          for (const event of text("TRACE_ASSET_LATE_DONE")) yield event;
          return;
        }
        if (config.mode === "trace-asset-multiturn") {
          if (drivenTurn === 1) {
            if (step === 0) {
              for (const event of emit("write", { file_path: "src/multi-one.ts", content: "export const multiOne = true;\n" })) yield event;
              return;
            }
            for (const event of text("TURN_ONE_DONE")) yield event;
            return;
          }
          if (step === 1) {
            for (const event of emit("load_reference", { name: "guide" })) yield event;
            return;
          }
          if (step === 2) {
            for (const event of emit("write", { file_path: "src/multi-two.ts", content: "export const multiTwo = true;\n" })) yield event;
            return;
          }
          for (const event of text("TRACE_ASSET_MULTITURN_DONE")) yield event;
          return;
        }
        if (config.mode === "trace-asset-graph") {
          if (!isPrimary && graphId && nodeId) {
            if (nodeId === "produce") {
              const steps = [
                ["load_role_skill", { name: "fixture-note" }],
                ["load_reference", { name: "guide" }],
                ["write", { file_path: "src/graph-asset.ts", content: "export const graphAsset = true;\n" }],
              ];
              if (step < steps.length) {
                const [name, args] = steps[step];
                for (const event of emit(name, args)) yield event;
                return;
              }
              if (step === steps.length) {
                for (const event of emit("graph_submit_outcome", {
                  graph_id: graphId, node_id: nodeId, outcome_id: "done", credential, data: { marker: "produced" },
                })) yield event;
                return;
              }
              for (const event of text("ASSET_WORKER_DONE")) yield event;
              return;
            }
            for (const event of text("ASSET_WORKER_IDLE")) yield event;
            return;
          }
          if (step === 0) {
            for (const event of emit("load_reference", { name: "guide" })) yield event;
            return;
          }
          if (step === 1) {
            for (const event of emit("graph_declare", {
              graph_id: "benchmark.trace.asset.graph",
              declaration: {
                version: 3,
                name: "benchmark.trace.asset.graph",
                nodes: [{
                  id: "produce", agent: "fixture--worker",
                  prompt: "Load the fixture assets and write the fixture file.", outcomes: [{ id: "done" }],
                }],
                edges: [],
              },
            })) yield event;
            return;
          }
          if (promptText.includes("[GRAPH COMPLETE]")) {
            for (const event of text("TRACE_ASSET_GRAPH_FINAL")) yield event;
            return;
          }
          for (const event of text("Awaiting graph completion")) yield event;
          return;
        }
        if (config.mode === "trace-asset-nested") {
          if (!isPrimary && graphId && nodeId) {
            if (nodeId === "worker") {
              if (step === 0) {
                for (const event of emit("load_role_skill", { name: "fixture-note" })) yield event;
                return;
              }
              if (step === 1) {
                for (const event of emit("graph_declare", {
                  graph_id: "benchmark.trace.asset.nested.inner",
                  declaration: {
                    version: 3,
                    name: "benchmark.trace.asset.nested.inner",
                    nodes: [{
                      id: "deep", agent: "fixture--worker--deep",
                      prompt: "Load the nested reference and write the nested fixture file.", outcomes: [{ id: "done" }],
                    }],
                    edges: [],
                  },
                })) yield event;
                return;
              }
              if (step === 2) {
                for (const event of emit("graph_wait", { graph_id: "benchmark.trace.asset.nested.inner", timeout_ms: 20_000 })) yield event;
                return;
              }
              if (step === 3) {
                for (const event of emit("graph_submit_outcome", {
                  graph_id: graphId, node_id: nodeId, outcome_id: "done", credential, data: { marker: "worker" },
                })) yield event;
                return;
              }
              for (const event of text("ASSET_OUTER_WORKER_DONE")) yield event;
              return;
            }
            if (nodeId === "deep") {
              if (step === 0) {
                for (const event of emit("load_reference", { name: "guide" })) yield event;
                return;
              }
              if (step === 1) {
                for (const event of emit("write", { file_path: "src/nested-asset.ts", content: "export const nestedAsset = true;\n" })) yield event;
                return;
              }
              if (step === 2) {
                for (const event of emit("graph_submit_outcome", {
                  graph_id: graphId, node_id: nodeId, outcome_id: "done", credential, data: { marker: "deep" },
                })) yield event;
                return;
              }
              for (const event of text("ASSET_DEEP_WORKER_DONE")) yield event;
              return;
            }
            for (const event of text("ASSET_WORKER_IDLE")) yield event;
            return;
          }
          if (step === 0) {
            for (const event of emit("graph_declare", {
              graph_id: "benchmark.trace.asset.nested",
              declaration: {
                version: 3,
                name: "benchmark.trace.asset.nested",
                nodes: [{
                  id: "worker", agent: "fixture--worker",
                  prompt: "Load a skill, delegate a nested graph, and wait.", outcomes: [{ id: "done" }],
                }],
                edges: [],
              },
            })) yield event;
            return;
          }
          if (promptText.includes("[GRAPH COMPLETE]")) {
            for (const event of text("TRACE_ASSET_NESTED_FINAL")) yield event;
            return;
          }
          for (const event of text("Awaiting graph completion")) yield event;
          return;
        }
        if (config.mode === "trace-asset-declare") {
          if (!isPrimary && graphId && nodeId) {
            if (step === 0) {
              for (const event of emit("graph_submit_outcome", {
                graph_id: graphId, node_id: nodeId, outcome_id: "done", credential, data: { marker: "produced" },
              })) yield event;
              return;
            }
            for (const event of text("ASSET_DECLARE_WORKER_DONE")) yield event;
            return;
          }
          if (drivenTurn === 1) {
            if (step === 0) {
              for (const event of emit("load_reference", { name: "guide" })) yield event;
              return;
            }
            if (step === 1) {
              for (const event of emit("graph_declare", {
                graph_id: "benchmark.trace.asset.declare",
                declaration: {
                  version: 3,
                  name: "benchmark.trace.asset.declare",
                  nodes: [{
                    id: "produce", agent: "fixture--worker",
                    prompt: "Submit the declared graph outcome.", outcomes: [{ id: "done" }],
                  }],
                  edges: [],
                },
              })) yield event;
              return;
            }
            for (const event of text("AWAITING_DECLARE_GRAPH")) yield event;
            return;
          }
          const loadCalls = (history.match(/"name":"load_reference"/g) ?? []).length;
          if (loadCalls < 2) {
            for (const event of emit("load_reference", { name: "second" })) yield event;
            return;
          }
          for (const event of text("TRACE_ASSET_DECLARE_DONE")) yield event;
          return;
        }
        if (config.mode === "trace-asset-failure") {
          const steps = [
            ["skill", { name: "missing-native-skill" }],
            ["load_role_skill", { name: "missing-role-skill" }],
            ["load_reference", { name: "missing-ref" }],
            ["load_reference", { name: "" }],
          ];
          if (step < steps.length) {
            const [name, args] = steps[step];
            for (const event of emit(name, args)) yield event;
            return;
          }
          for (const event of text("TRACE_ASSET_FAILURE_DONE")) yield event;
          return;
        }
        if (config.mode === "trace-asset-slash") {
          for (const event of text("TRACE_ASSET_SLASH_DONE")) yield event;
          return;
        }
        if (config.mode === "trace-asset-team") {
          const teamId = teamIdFromMessages(options.messages);
          if (!isPrimary) {
            if (!history.includes('"name":"load_reference"')) {
              for (const event of emit("load_reference", { name: "peer-guide" })) yield event;
              return;
            }
            if (!history.includes('"name":"write"')) {
              for (const event of emit("write", { file_path: "src/peer.ts", content: "export const peer = true;\n" })) yield event;
              return;
            }
            if (!history.includes('"name":"team_status"')) {
              for (const event of emit("team_status", {})) yield event;
              return;
            }
            if (!history.includes('"name":"team_send_event"')) {
              for (const event of emit("team_send_event", { team_id: teamId, kind: "message", content: "PEER_OK" })) yield event;
              return;
            }
            for (const event of text("PEER_DONE")) yield event;
            return;
          }
          if (!history.includes('"name":"team_create"')) {
            for (const event of emit("team_create", { name: "Benchmark team", goal: "Collect one peer asset message." })) yield event;
            return;
          }
          if (!history.includes('"name":"team_add"')) {
            for (const event of emit("team_add", { team_id: teamId, role_id: "reviewer" })) yield event;
            return;
          }
          if (!history.includes('"name":"team_send_event"')) {
            for (const event of emit("team_send_event", { team_id: teamId, kind: "message", content: "Please review." })) yield event;
            return;
          }
          if (drivenTurn === 1) {
            if (!history.includes('"name":"write"')) {
              for (const event of emit("write", { file_path: "src/primary.ts", content: "export const primary = true;\n" })) yield event;
              return;
            }
            for (const event of text("TEAM_STARTED")) yield event;
            return;
          }
          if (!history.includes('"name":"load_reference"')) {
            for (const event of emit("load_reference", { name: "guide" })) yield event;
            return;
          }
          const statusCalls = (history.match(/"name":"team_status"/g) ?? []).length;
          if (statusCalls < drivenTurn) {
            for (const event of emit("team_status", { team_id: teamId })) yield event;
            return;
          }
          if (promptText.includes("PEER_OK")) {
            for (const event of text("TEAM_DONE")) yield event;
            return;
          }
          for (const event of text("TEAM_WAITING")) yield event;
          return;
        }
        for (const event of text("UNKNOWN_ASSET_MODE")) yield event;
        return;
      }
      if (config.mode === "trace-hashline") {
        // Real hashline tools through the real DSH host: read, repeat read,
        // anchored edit, native read, repeat read, native edit, changed read,
        // repeat read, missing read, and a stale-version edit that must not
        // write (and must not emit an observation).
        const texts = toolTexts(options.messages);
        const readOutput = [...texts].reverse().find(t => /^version: [a-f0-9]{64}\nhashWidth: /.test(t));
        const version = readOutput?.match(/^version: ([a-f0-9]{64})/)?.[1];
        const anchor = readOutput?.match(/^(\d+#[A-Za-z0-9]+)\|/m)?.[1];
        const step = toolResultCount(options.messages);
        const steps = [
          ["hashline_read", { filePath: "src/impl.ts" }],
          ["hashline_read", { filePath: "src/impl.ts" }],
          ["hashline_edit", version && anchor ? { files: [{ filePath: "src/impl.ts", version,
            edits: [{ op: "replace", pos: anchor, lines: ["export const value = 2;"] }] }] } : undefined],
          ["read", { file_path: "src/impl.ts" }],
          ["hashline_read", { filePath: "src/impl.ts" }],
          ["edit", { file_path: "src/impl.ts", old_string: "value = 2", new_string: "value = 3" }],
          ["hashline_read", { filePath: "src/impl.ts" }],
          ["hashline_read", { filePath: "src/impl.ts" }],
          ["hashline_read", { filePath: "missing/absent.txt" }],
          ["hashline_edit", anchor ? { files: [{ filePath: "src/impl.ts", version: "0".repeat(64),
            edits: [{ op: "replace", pos: anchor, lines: ["export const value = 4;"] }] }] } : undefined],
        ];
        if (step < steps.length) {
          const [name, args] = steps[step];
          if (!args) { for (const event of textEvents("TRACE_HASHLINE_NO_ARGS")) yield event; return; }
          for (const event of toolCallEvents(name, args)) yield event;
          return;
        }
        for (const event of textEvents("TRACE_HASHLINE_DONE")) yield event;
        return;
      }
      if (config.mode === "trace-hashline-graph") {
        // A real produce->review graph whose worker CREATES a file with
        // hashline_edit and whose reviewer reads it with hashline_read, so the
        // observation carries the real graph-worker session attribution and a
        // fresh/independent/final review read.
        const history = JSON.stringify(options.messages);
        const text = messageText(options.messages);
        const isPrimary = options.sessionId?.startsWith("benchmark-") ?? false;
        const graphId = text.match(/graph_id:\s+([^\s]+)/)?.[1];
        const nodeId = text.match(/node_id:\s+([^\s]+)/)?.[1];
        const credential = text.match(/credential:\s+([^\s]+)/)?.[1];
        if (!isPrimary && graphId && nodeId) {
          const step = toolResultCount(options.messages);
          if (nodeId === "produce") {
            if (step === 0) {
              for (const event of toolCallEvents("hashline_edit", { files: [{
                filePath: "feature.ts", version: "", edits: [{ op: "append", lines: ["export const feature = true;"] }],
              }] })) yield event;
              return;
            }
            if (step === 1) {
              for (const event of toolCallEvents("graph_submit_outcome", {
                graph_id: graphId, node_id: nodeId, outcome_id: "done", credential,
                data: { marker: "produced" },
              })) yield event;
              return;
            }
            for (const event of textEvents("HASHLINE_WORKER_DONE")) yield event;
            return;
          }
          if (nodeId === "review") {
            if (step === 0 || step === 1) {
              for (const event of toolCallEvents("hashline_read", { filePath: "feature.ts" })) yield event;
              return;
            }
            if (step === 2) {
              for (const event of toolCallEvents("graph_submit_outcome", {
                graph_id: graphId, node_id: nodeId, outcome_id: "done", credential,
                data: { marker: "reviewed" },
              })) yield event;
              return;
            }
            for (const event of textEvents("HASHLINE_REVIEW_DONE")) yield event;
            return;
          }
          for (const event of textEvents("HASHLINE_WORKER_IDLE")) yield event;
          return;
        }
        if (!history.includes('"name":"graph_declare"')) {
          for (const event of toolCallEvents("graph_declare", {
            graph_id: "benchmark.trace.hashline",
            declaration: {
              version: 3,
              name: "benchmark.trace.hashline",
              nodes: [
                { id: "produce", agent: "fixture--worker", prompt: "Write the fixture feature with hashline.", outcomes: [{ id: "done" }] },
                {
                  id: "review", agent: "fixture--reviewer", prompt: "Review the fixture feature with hashline.",
                  inputs: [{ from: "produce", outcome: "done" }], outcomes: [{ id: "done" }],
                },
              ],
              edges: [{ from: "produce", to: "review", outcome: "done" }],
            },
          })) yield event;
          return;
        }
        if (text.includes("[GRAPH COMPLETE]")) {
          for (const event of textEvents("TRACE_HASHLINE_GRAPH_FINAL")) yield event;
          return;
        }
        for (const event of textEvents("Awaiting graph completion")) yield event;
        return;
      }
      if (config.mode === "trace-nested") {
        const history = JSON.stringify(options.messages);
        const text = messageText(options.messages);
        const isPrimary = options.sessionId?.startsWith("benchmark-") ?? false;
        const graphId = text.match(/graph_id:\s+([^\s]+)/)?.[1];
        const nodeId = text.match(/node_id:\s+([^\s]+)/)?.[1];
        const credential = text.match(/credential:\s+([^\s]+)/)?.[1];
        if (!isPrimary && graphId && nodeId) {
          const step = toolResultCount(options.messages);
          if (nodeId === "worker") {
            if (step === 0) {
              for (const event of toolCallEvents("graph_declare", {
                graph_id: "benchmark.trace.nested.inner",
                declaration: {
                  version: 3,
                  name: "benchmark.trace.nested.inner",
                  nodes: [{
                    id: "deep", agent: "fixture--worker--deep",
                    prompt: "Write and read the nested fixture file.", outcomes: [{ id: "done" }],
                  }],
                  edges: [],
                },
              })) yield event;
              return;
            }
            if (step === 1) {
              for (const event of toolCallEvents("graph_wait", { graph_id: "benchmark.trace.nested.inner", timeout_ms: 20_000 })) yield event;
              return;
            }
            if (step === 2) {
              for (const event of toolCallEvents("graph_submit_outcome", {
                graph_id: graphId, node_id: nodeId, outcome_id: "done", credential,
                data: { marker: "worker" },
              })) yield event;
              return;
            }
            for (const event of textEvents("OUTER_WORKER_DONE")) yield event;
            return;
          }
          if (nodeId === "deep") {
            if (step === 0) {
              for (const event of toolCallEvents("write", { file_path: "src/nested.ts", content: "export const nested = true;\n" })) yield event;
              return;
            }
            if (step === 1) {
              for (const event of toolCallEvents("read", { file_path: "src/nested.ts" })) yield event;
              return;
            }
            if (step === 2) {
              for (const event of toolCallEvents("graph_submit_outcome", {
                graph_id: graphId, node_id: nodeId, outcome_id: "done", credential,
                data: { marker: "deep" },
              })) yield event;
              return;
            }
            for (const event of textEvents("INNER_WORKER_DONE")) yield event;
            return;
          }
          for (const event of textEvents("WORKER_IDLE")) yield event;
          return;
        }
        if (!history.includes('"name":"graph_declare"')) {
          for (const event of toolCallEvents("graph_declare", {
            graph_id: "benchmark.trace.nested",
            declaration: {
              version: 3,
              name: "benchmark.trace.nested",
              nodes: [{
                id: "worker", agent: "fixture--worker",
                prompt: "Delegate a nested graph to your own subagent and wait.",
                outcomes: [{ id: "done" }],
              }],
              edges: [],
            },
          })) yield event;
          return;
        }
        if (text.includes("[GRAPH COMPLETE]")) {
          for (const event of textEvents("TRACE_NESTED_FINAL")) yield event;
          return;
        }
        for (const event of textEvents("Awaiting graph completion")) yield event;
        return;
      }
      if (config.mode === "stray-notice") {
        const notice = config.notice;
        const text = messageText(options.messages);
        if (notice && text.includes(notice.text)) {
          yield { type: "block-start", index: 0, blockType: "text" };
          yield { type: "block-end", index: 0, block: { type: "text", text: notice.reply } };
          yield { type: "usage", usage: { inputTokens: 7, cacheReadTokens: 3, outputTokens: 5 } };
          yield { type: "finish", reason: { kind: "stop" } };
          return;
        }
        if (notice && !config.noticeScheduled) {
          config.noticeScheduled = true;
          const sessionId = options.sessionId;
          setTimeout(() => {
            const agent = ctx.agents.get?.(sessionId);
            if (!agent?.followup) return;
            agent.followup({
              role: "user",
              source: notice.source,
              id: randomUUID(),
              content: [{ type: "text", text: notice.text }],
            });
          }, config.noticeDelayMs ?? 100);
        }
        yield { type: "block-start", index: 0, blockType: "text" };
        yield { type: "block-end", index: 0, block: { type: "text", text: "fixture complete" } };
        yield { type: "usage", usage: { inputTokens: 7, cacheReadTokens: 3, outputTokens: 5 } };
        yield { type: "finish", reason: { kind: "stop" } };
        return;
      }
      if (config.mode === "multi-turn") {
        // DSH forwards one harness context reminder as a second user message;
        // the driven turn number is therefore user messages minus one.
        const drivenTurn = Math.max(1, (options.messages ?? []).filter(message => message.role === "user").length - 1);
        yield { type: "block-start", index: 0, blockType: "text" };
        yield { type: "block-end", index: 0, block: { type: "text", text: `answer ${drivenTurn}` } };
        yield { type: "usage", usage: { inputTokens: 7, cacheReadTokens: 3, outputTokens: 5 } };
        yield { type: "finish", reason: { kind: "stop" } };
        return;
      }
      if (config.mode === "hook-function") {
        const history = JSON.stringify(options.messages);
        if (!history.includes('"name":"read"')) {
          yield { type: "block-start", index: 0, blockType: "tool-call" };
          yield { type: "block-end", index: 0, block: { type: "tool-call", id: randomUUID(), name: "read", arguments: JSON.stringify({ file_path: "note.txt" }) } };
          yield { type: "usage", usage: { inputTokens: 7, cacheReadTokens: 3, outputTokens: 5 } };
          yield { type: "finish", reason: { kind: "tool-calls" } };
          return;
        }
        yield { type: "block-start", index: 0, blockType: "text" };
        yield { type: "block-end", index: 0, block: { type: "text", text: history.includes("benchmark-hook") ? "HOOK_DONE" : "HOOK_MISSING" } };
        yield { type: "usage", usage: { inputTokens: 7, cacheReadTokens: 3, outputTokens: 5 } };
        yield { type: "finish", reason: { kind: "stop" } };
        return;
      }
      if (config.mode === "team-member-error") {
        const history = JSON.stringify(options.messages);
        const teamId = teamIdFromMessages(options.messages);
        const emit = (name, args) => {
          const out = [];
          out.push({ type: "block-start", index: 0, blockType: "tool-call" });
          out.push({ type: "block-end", index: 0, block: { type: "tool-call", id: randomUUID(), name, arguments: JSON.stringify(args) } });
          out.push({ type: "usage", usage: { inputTokens: 7, cacheReadTokens: 3, outputTokens: 5 } });
          out.push({ type: "finish", reason: { kind: "tool-calls" } });
          return out;
        };
        if (!options.sessionId?.startsWith("benchmark-")) {
          // The managed peer fails its first turn; the team runtime pauses the
          // team and records the member error that settlement must classify.
          yield { type: "finish", reason: { kind: "error", failure: { code: "FIXTURE_MEMBER_FAILURE", message: "Scripted peer failure" } } };
          return;
        }
        if (!history.includes('"name":"team_create"')) {
          for (const event of emit("team_create", { name: "Benchmark team", goal: "Collect one peer message." })) yield event;
          return;
        }
        if (!history.includes('"name":"team_add"')) {
          for (const event of emit("team_add", { team_id: teamId, role_id: "reviewer" })) yield event;
          return;
        }
        if (!history.includes('"name":"team_send_event"')) {
          for (const event of emit("team_send_event", { team_id: teamId, kind: "message", content: "Please review." })) yield event;
          return;
        }
        yield { type: "block-start", index: 0, blockType: "text" };
        yield { type: "block-end", index: 0, block: { type: "text", text: "TEAM_STARTED" } };
        yield { type: "usage", usage: { inputTokens: 7, cacheReadTokens: 3, outputTokens: 5 } };
        yield { type: "finish", reason: { kind: "stop" } };
        return;
      }
      if (config.mode === "team" || config.mode === "trace-team") {
        const history = JSON.stringify(options.messages);
        const text = messageText(options.messages);
        const drivenTurn = Math.max(1, (options.messages ?? []).filter(message => message.role === "user").length - 1);
        const teamId = teamIdFromMessages(options.messages);
        const emit = (name, args) => {
          const out = [];
          out.push({ type: "block-start", index: 0, blockType: "tool-call" });
          out.push({ type: "block-end", index: 0, block: { type: "tool-call", id: randomUUID(), name, arguments: JSON.stringify(args) } });
          out.push({ type: "usage", usage: { inputTokens: 7, cacheReadTokens: 3, outputTokens: 5 } });
          out.push({ type: "finish", reason: { kind: "tool-calls" } });
          return out;
        };
        if (!options.sessionId?.startsWith("benchmark-")) {
          // Peer session woken by the creator's message.
          if (config.mode === "trace-team" && !history.includes('"name":"read"')) {
            for (const event of emit("read", { file_path: "src/team-file.ts" })) yield event;
            return;
          }
          if (!history.includes('"name":"team_status"')) {
            for (const event of emit("team_status", {})) yield event;
            return;
          }
          if (!history.includes('"name":"team_send_event"')) {
            for (const event of emit("team_send_event", { team_id: teamId, kind: "message", content: "PEER_OK" })) yield event;
            return;
          }
          yield { type: "block-start", index: 0, blockType: "text" };
          yield { type: "block-end", index: 0, block: { type: "text", text: "PEER_DONE" } };
          yield { type: "finish", reason: { kind: "stop" } };
          return;
        }
        if (!history.includes('"name":"team_create"')) {
          for (const event of emit("team_create", { name: "Benchmark team", goal: "Collect one peer message." })) yield event;
          return;
        }
        if (!history.includes('"name":"team_add"')) {
          for (const event of emit("team_add", { team_id: teamId, role_id: "reviewer" })) yield event;
          return;
        }
        if (!history.includes('"name":"team_send_event"')) {
          for (const event of emit("team_send_event", { team_id: teamId, kind: "message", content: "Please review." })) yield event;
          return;
        }
        if (drivenTurn === 1) {
          yield { type: "block-start", index: 0, blockType: "text" };
          yield { type: "block-end", index: 0, block: { type: "text", text: "TEAM_STARTED" } };
          yield { type: "finish", reason: { kind: "stop" } };
          return;
        }
        const statusCalls = (history.match(/"name":"team_status"/g) ?? []).length;
        if (statusCalls < drivenTurn) {
          for (const event of emit("team_status", { team_id: teamId })) yield event;
          return;
        }
        if (text.includes("PEER_OK")) {
          yield { type: "block-start", index: 0, blockType: "text" };
          yield { type: "block-end", index: 0, block: { type: "text", text: "TEAM_DONE" } };
          yield { type: "finish", reason: { kind: "stop" } };
          return;
        }
        yield { type: "block-start", index: 0, blockType: "text" };
        yield { type: "block-end", index: 0, block: { type: "text", text: "TEAM_WAITING" } };
        yield { type: "finish", reason: { kind: "stop" } };
        return;
      }
      if (config.mode === "preset") {
        // Target-preset seam: a preset is effective only when its own rows
        // reached the real model request (tool evidence) and the rolebox role
        // prompt is still present (stacking evidence).
        const systemParts = [options.system ?? ""];
        for (const message of options.messages ?? []) {
          if (message.role === "system") systemParts.push(messageText([message]));
        }
        const prompt = systemParts.filter(Boolean).join("\n");
        const tools = Array.isArray(options.tools)
          ? options.tools.map(tool => tool?.name ?? tool?.function?.name).filter(Boolean)
          : [];
        const roleOk = !config.roleMarker || prompt.includes(config.roleMarker);
        const presetTools = config.presetTools ?? [];
        const toolsOk = presetTools.every(name => tools.includes(name));
        const text = roleOk && toolsOk
          ? (config.response ?? "PRESET_AND_ROLE_EFFECTIVE")
          : "PRESET_NOT_EFFECTIVE";
        yield { type: "block-start", index: 0, blockType: "text" };
        yield { type: "block-end", index: 0, block: { type: "text", text } };
        yield { type: "usage", usage: { inputTokens: 7, cacheReadTokens: 3, outputTokens: 5 } };
        yield { type: "finish", reason: { kind: "stop" } };
        return;
      }
      if (config.mode === "judge-preset") {
        // Judge-preset seam: the verdict is emitted only when the preset's
        // prompt contribution (and, when configured, the role prompt) is in the
        // real judge system context.
        const systemParts = [options.system ?? ""];
        for (const message of options.messages ?? []) {
          if (message.role === "system") systemParts.push(messageText([message]));
        }
        const prompt = systemParts.filter(Boolean).join("\n");
        const prompted = prompt.includes(config.presetMarker ?? "")
          && (!config.roleMarker || prompt.includes(config.roleMarker));
        const text = prompted
          ? "```json\n" + JSON.stringify({ verdict: "pass", score: 0.9, reason: "Fixture preset judge reason.", evidence: ["preset marker"] }) + "\n```"
          : "PRESET_MARKER_MISSING";
        yield { type: "block-start", index: 0, blockType: "text" };
        yield { type: "block-end", index: 0, block: { type: "text", text } };
        yield { type: "usage", usage: { inputTokens: 9, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 4 } };
        yield { type: "finish", reason: { kind: "stop" } };
        return;
      }
      if (config.mode === "judge-role" || config.mode === "judge-role-timeout") {
        // Only a real role activation puts the resolved role prompt into the
        // system context; the judge instruction is a user message. The verdict
        // is therefore emitted only when the configured role marker is present.
        if (config.mode === "judge-role-timeout") {
          await new Promise((resolve, reject) => {
            if (options.signal?.aborted) return reject(options.signal.reason);
            options.signal?.addEventListener("abort", () => reject(options.signal.reason), { once: true });
          });
        }
        const systemParts = [options.system ?? ""];
        for (const message of options.messages ?? []) {
          if (message.role === "system") systemParts.push(messageText([message]));
        }
        const prompted = systemParts.filter(Boolean).join("\n").includes(config.roleMarker ?? "");
        const text = prompted
          ? "```json\n" + JSON.stringify({ verdict: "pass", score: 0.9, reason: "Fixture role judge reason.", evidence: ["role marker"] }) + "\n```"
          : "ROLE_MARKER_MISSING";
        yield { type: "block-start", index: 0, blockType: "text" };
        yield { type: "block-end", index: 0, block: { type: "text", text } };
        yield { type: "usage", usage: { inputTokens: 9, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 4 } };
        yield { type: "finish", reason: { kind: "stop" } };
        return;
      }
      if (config.mode === "judge" || config.mode === "judge-prose") {
        const text = config.mode === "judge-prose"
          ? "I think this response passes the rubric."
          : "```json\n" + JSON.stringify({ verdict: "pass", score: 0.8, reason: "Fixture judge reason.", evidence: ["fixture evidence"] }) + "\n```";
        yield { type: "block-start", index: 0, blockType: "text" };
        yield { type: "block-end", index: 0, block: { type: "text", text } };
        yield { type: "usage", usage: { inputTokens: 7, cacheReadTokens: 3, outputTokens: 5 } };
        yield { type: "finish", reason: { kind: "stop" } };
        return;
      }
      if (config.mode?.startsWith("child-") && options.sessionId?.startsWith("child-")) {
        await writeFile(join(process.cwd(), "child-started.json"), JSON.stringify({ started: true }));
      }
      if (config.mode?.startsWith("child-") && options.sessionId?.startsWith("benchmark-")) {
        const child = await ctx.agents.create({ sessionId: `child-${randomUUID()}`,
          parentAgent: ctx.agents.get(options.sessionId), meta: { cwd: process.cwd(), parentSession: options.sessionId },
          agentOptions: { provider: "example-provider", model: "scripted" },
          setup: scope => { scope.tools.presentAs?.("native"); },
        });
        child.agent.followup({ role: "user", source: { kind: "user" }, id: randomUUID(), content: [{ type: "text", text: "Complete the child fixture." }] });
        try { await child.agent.whenIdle(); }
        finally {
          await child.dispose();
          await writeFile(join(process.cwd(), "child-stopped.json"), JSON.stringify({ stopped: !ctx.agents.get(child.agent.id) }));
        }
      }
      if (config.mode === "timeout" || config.mode === "child-timeout") {
        await new Promise((resolve, reject) => {
          if (options.signal?.aborted) return reject(options.signal.reason);
          options.signal?.addEventListener("abort", () => reject(options.signal.reason), { once: true });
        });
      }
      if (config.mode === "failure") {
        yield { type: "finish", reason: { kind: "error", failure: { code: "FIXTURE_FAILURE", message: "Scripted request failure" } } };
        return;
      }
      if (config.mode === "slow") {
        await new Promise(resolve => setTimeout(resolve, config.delayMs ?? 1_500));
      }
      yield { type: "block-start", index: 0, blockType: "text" };
      yield { type: "block-end", index: 0, block: { type: "text", text: config.response ?? "fixture complete" } };
      if (config.mode !== "missing-usage") yield { type: "usage", usage: { inputTokens: 7, cacheReadTokens: 3, outputTokens: 5 } };
      yield { type: "finish", reason: { kind: config.mode === "max-tokens" ? "max-tokens" : "stop" } };
    }
  }
  if (config.mode === "loop-failed") restoreFailedLoop();
  if (config.mode === "blocked-ledger") blockGraphLedger();
  if (config.mode === "teardown-failure") {
    // Fault injection for the teardown-confirmation branch: the trial runs
    // normally, but disposing the primary agent handle rejects.
    const create = ctx.agents.create.bind(ctx.agents);
    ctx.agents.create = async (...args) => {
      const handle = await create(...args);
      return { ...handle, dispose: async () => { throw new Error("fixture teardown failure"); } };
    };
  }
  ctx.llm.registerAdapter(["example-provider"], new ScriptedAdapter());
}
