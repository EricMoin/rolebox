import { defineTool } from "../../platform/ports/tool-factory.ts";
import { z } from "zod";
import type { DispatchManager } from "../core/manager.ts";
import type { ISessionClient } from "../../platform/ports/session-client.ts";
import type { ResolvedRole } from "../../types.ts";
import { MemoryStore } from "../../memory/store.ts";
import { createSubLogger } from "../../logger.ts";
import { isAbsolute } from "node:path";
import { withTimeout } from "../core/with-timeout.ts";

const log = createSubLogger("context-assemble");

/** Per-call deadline for session listing/message reads during assembly. */
export const SESSION_SEARCH_TIMEOUT_MS = 5_000;

interface ContextAssembleDeps {
  dispatchManager: DispatchManager;
  sessionClient: ISessionClient;
  resolvedRoles: ResolvedRole[];
  directory: string;
}

function partText(part: { type: string; text?: unknown }): string | undefined {
  return part.type === "text" && typeof part.text === "string" ? part.text : undefined;
}

export function createContextAssembleTool(deps: ContextAssembleDeps) {
  return defineTool({
    description:
      "Orchestrates cross-domain search across task/memory/asset/session and assembles a token-bounded context block. Searches memory, dispatch tasks, role assets (skills/functions/references), and recent session messages, then combines results into a single markdown context block truncated to fit a token budget.",
    args: {
      topic: z
        .string()
        .min(1)
        .describe("The topic/query to search across all domains"),
      max_tokens: z
        .number()
        .int()
        .min(100)
        .max(20000)
        .optional()
        .default(4000)
        .describe("Approximate token budget for assembled context"),
      sources: z
        .array(z.enum(["task", "memory", "asset", "session"]))
        .optional()
        .default(["memory", "asset", "task", "session"])
        .describe("Which domains to search"),
    },
    async execute(input, context) {
      const activeSources = input.sources ?? ["memory", "asset", "task", "session"];
      const maxTokens = input.max_tokens ?? 4000;
      const budgetPerSource = Math.floor(maxTokens / activeSources.length);
      const charsPerSource = budgetPerSource * 4;

      const topic = input.topic;
      const topicLower = topic.toLowerCase();
      const failures: Array<{ source: string; message: string }> = [];
      const recordFailure = (source: string, err: unknown): void => {
        failures.push({
          source,
          message: err instanceof Error ? err.message : String(err),
        });
      };

      // ── Source 1: Memory ──────────────────────────────────────────────────
      let memorySection = "";
      if (activeSources.includes("memory")) {
        try {
          if (!context.directory || !isAbsolute(context.directory)) {
            throw new Error("Memory search requires the current session's absolute workspace directory");
          }
          const store = await MemoryStore.create(context.directory);
          try {
            const results = store.search({ query: topic, limit: 5, roleId: context.agent ?? "" });
            if (results.length > 0) {
              memorySection = "### Memory Matches\n" +
                results
                  .map((r) => `- **${r.title}** [${r.category}]: ${r.content.slice(0, 200)}`)
                  .join("\n");
            }
          } finally {
            store.close();
          }
        } catch (err) {
          log.warn("memory search failed", { topic, error: String(err) });
          recordFailure("memory", err);
          memorySection = "### Memory Matches\n- _(search failed)_";
        }
      }

      // ── Source 2: Task ────────────────────────────────────────────────────
      let taskSection = "";
      if (activeSources.includes("task")) {
        try {
          const allTasks = typeof deps.dispatchManager.getAllTasks === "function"
            ? deps.dispatchManager.getAllTasks()
            : [];
          const matchingTasks = allTasks
            .filter((t) => {
              const searchText = [
                t.prompt ?? "",
                t.description ?? "",
                t.agent ?? "",
              ].join(" ").toLowerCase();
              return searchText.includes(topicLower);
            })
            .sort((a, b) => b.startedAt.getTime() - a.startedAt.getTime())
            .slice(0, 5);

          if (matchingTasks.length > 0) {
            taskSection = "### Task Matches\n" +
              matchingTasks
                .map((t) =>
                  `- **${t.id}** (${t.agent}, ${t.status}): ${(t.description || t.prompt || "").slice(0, 150)}`,
                )
                .join("\n");
          }
        } catch (err) {
          log.warn("task search failed", { topic, error: String(err) });
          recordFailure("task", err);
          taskSection = "### Task Matches\n- _(search failed)_";
        }
      }

      // ── Source 3: Asset ───────────────────────────────────────────────────
      let assetSection = "";
      if (activeSources.includes("asset")) {
        try {
          const matches: string[] = [];
          for (const role of deps.resolvedRoles) {
            for (const skill of role.skills) {
              if (
                skill.name.toLowerCase().includes(topicLower) ||
                skill.description.toLowerCase().includes(topicLower)
              ) {
                matches.push(
                  `- Skill: ${skill.name} (role: ${role.id}) — ${skill.description}`,
                );
              }
            }
            for (const fn of role.functions) {
              if (
                fn.name.toLowerCase().includes(topicLower) ||
                fn.description.toLowerCase().includes(topicLower)
              ) {
                matches.push(
                  `- Function: ${fn.name} (role: ${role.id}) — ${fn.description}`,
                );
              }
            }
            for (const ref of role.references) {
              if (
                ref.name.toLowerCase().includes(topicLower) ||
                ref.description.toLowerCase().includes(topicLower)
              ) {
                matches.push(
                  `- Reference: ${ref.name} (role: ${role.id}) — ${ref.description}`,
                );
              }
            }
          }

          if (matches.length > 0) {
            assetSection = "### Asset Matches\n" + matches.slice(0, 10).join("\n");
          }
        } catch (err) {
          log.warn("asset search failed", { topic, error: String(err) });
          recordFailure("asset", err);
          assetSection = "### Asset Matches\n- _(search failed)_";
        }
      }

      // ── Source 4: Session ─────────────────────────────────────────────────
      let sessionSection = "";
      if (activeSources.includes("session")) {
        try {
          const sessions = await withTimeout(
            deps.sessionClient.list(deps.directory),
            SESSION_SEARCH_TIMEOUT_MS,
            "context-assemble:session.list",
          );
          const recentSessions = sessions.slice(0, 5);
          const sessionMatches: string[] = [];
          let sessionFailures = 0;
          let firstSessionError: unknown;

          for (const sess of recentSessions) {
            try {
              if (sess.title && sess.title.toLowerCase().includes(topicLower)) {
                sessionMatches.push(`- Session: ${sess.title} (${sess.id})`);
                if (sessionMatches.length >= 5) break;
                continue;
              }

              // Search message content — record at most one summary match per session.
              const msgs = await withTimeout(
                deps.sessionClient.messages(sess.id, {
                  directory: deps.directory,
                  limit: 20,
                }),
                SESSION_SEARCH_TIMEOUT_MS,
                `context-assemble:session.messages:${sess.id}`,
              );
              let matchedText: string | undefined;
              for (const msg of msgs) {
                for (const part of msg.parts) {
                  const text = partText(part);
                  if (text !== undefined && text.toLowerCase().includes(topicLower)) {
                    matchedText = text;
                    break;
                  }
                }
                if (matchedText !== undefined) break;
              }
              if (matchedText !== undefined) {
                const snippet = matchedText.slice(0, 150);
                sessionMatches.push(
                  `- Session: ${sess.title || sess.id} — "${snippet}..."`,
                );
                if (sessionMatches.length >= 5) break;
              }
            } catch (err) {
              // One unreadable/timed-out session must not discard matches
              // already collected from other sessions.
              sessionFailures++;
              firstSessionError ??= err;
              log.warn("session search failed for session", {
                sessionId: sess.id,
                topic,
                error: String(err),
              });
            }
          }

          if (sessionMatches.length > 0) {
            sessionSection = "### Session Matches\n" + sessionMatches.join("\n");
            if (sessionFailures > 0) {
              sessionSection += `\n- _(${sessionFailures} session(s) skipped due to read errors)_`;
            }
          } else if (sessionFailures > 0) {
            throw firstSessionError;
          }
        } catch (err) {
          log.warn("session search failed", { topic, error: String(err) });
          recordFailure("session", err);
          sessionSection = "### Session Matches\n- _(search failed)_";
        }
      }

      // ── Truncate each section to budget ───────────────────────────────────
      const truncateMarker = "\n\n_(truncated to fit token budget)_";
      const truncate = (text: string, maxChars: number): string => {
        if (text.length <= maxChars) return text;
        if (maxChars <= 0) return "";
        const marker = truncateMarker.length <= maxChars
          ? truncateMarker
          : truncateMarker.slice(0, maxChars);
        const bodyBudget = Math.max(0, maxChars - marker.length);
        return text.slice(0, bodyBudget) + marker;
      };

      memorySection = truncate(memorySection, charsPerSource);
      taskSection = truncate(taskSection, charsPerSource);
      assetSection = truncate(assetSection, charsPerSource);
      sessionSection = truncate(sessionSection, charsPerSource);

      // ── Check if anything was found ───────────────────────────────────────
      const allEmpty = [memorySection, taskSection, assetSection, sessionSection]
        .every((s) => s.length === 0 || s.includes("_(search failed)_"));

      if (failures.length === activeSources.length) {
        const details = failures.map((f) => `${f.source}: ${f.message}`).join("; ");
        return `Context assembly failed for '${topic}' — all ${activeSources.length} source(s) failed: ${details}`;
      }

      if (allEmpty) {
        if (failures.length > 0) {
          const details = failures.map((f) => `${f.source}: ${f.message}`).join("; ");
          return `No matches found for '${topic}' in the successful sources; failed sources: ${details}`;
        }
        return `No matches found for '${topic}' across any source.`;
      }

      // ── Assemble final block ──────────────────────────────────────────────
      const parts: string[] = [
        "## Assembled Context",
        "",
        `**Topic:** ${topic}`,
        `**Budget:** ${maxTokens} tokens (${activeSources.length} sources, ~${budgetPerSource} tokens each)`,
        `**Sources:** ${activeSources.join(", ")}`,
        ...(failures.length > 0
          ? [`**Failed sources:** ${failures.map((f) => `${f.source} (${f.message})`).join("; ")}`]
          : []),
        "",
        "---",
        "",
      ];

      if (activeSources.includes("memory") && memorySection) {
        parts.push(memorySection);
        parts.push("");
        parts.push("---");
        parts.push("");
      }

      if (activeSources.includes("task") && taskSection) {
        parts.push(taskSection);
        parts.push("");
        parts.push("---");
        parts.push("");
      }

      if (activeSources.includes("asset") && assetSection) {
        parts.push(assetSection);
        parts.push("");
        parts.push("---");
        parts.push("");
      }

      if (activeSources.includes("session") && sessionSection) {
        parts.push(sessionSection);
        parts.push("");
        parts.push("---");
        parts.push("");
      }

      return parts.join("\n");
    },
  });
}
