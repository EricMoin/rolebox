import { createHash } from "node:crypto";
import type { DshStreamOptions, DshToolExecutionLike, DshToolResultLike } from "./dsh-runtime.ts";
import type { BenchmarkObservations } from "../observations.ts";

type Activity = NonNullable<BenchmarkObservations["sessions"][number]["tools"]["activity"]>;
const reads = new Set(["read", "hashline_read", "browse_read", "browse_snapshot", "browse_status", "graph_status"]);
const terminalActions = new Set(["run", "open", "write", "read", "close", "resize", "list"]);

function digest(value: unknown) {
  // Only used in memory within a single session. No fingerprints of low-entropy secrets on disk.
  return createHash("sha256").update(JSON.stringify(value, (_, item) =>
    item && typeof item === "object" && !Array.isArray(item)
      ? Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]])) : item)).digest("hex");
}

export class DshToolActivity {
  readonly totals: Activity = {
    requests: 0, schemaChars: 0, systemChars: 0, inputChars: 0, outputChars: 0, repeatedReads: 0,
    repeatedChars: 0, repeatedFailures: 0, browserLaunches: 0, browserReuses: 0, samples: [],
    terminal: {}, cacheReadTokens: 0, metered: 0,
  };
  private readonly previous = new Map<string, string>();
  private lastFailure?: string;
  private initial?: Set<string>;
  private current?: Set<string>;
  private request = 0;

  stream(options: DshStreamOptions, request: number) {
    this.request = request;
    this.totals.requests++;
    this.totals.schemaChars += JSON.stringify(options.tools ?? []).length;
    this.totals.systemChars += (options.system?.length ?? 0) + (options.messages ?? [])
      .filter(message => message.role === "system")
      .reduce((sum, message) => sum + JSON.stringify(message.content ?? "").length, 0);
    this.current = options.tools && new Set(options.tools.filter(tool => !tool.deferLoading).map(tool => tool.name));
    this.initial ??= this.current;
  }

  result(exec: DshToolExecutionLike, result: DshToolResultLike, started?: number) {
    const stats = this.totals;
    const name = exec.name.replace(/^rb_/, "");
    const args = exec.arguments ?? {};
    const input = JSON.stringify(args).length;
    const output = JSON.stringify(result.content ?? []).length;
    stats.inputChars += input;
    stats.outputChars += output;
    const action = (args as { action?: unknown }).action;
    if (name === "interactive_terminal" && typeof action === "string" && terminalActions.has(action)) {
      stats.terminal[action] = (stats.terminal[action] ?? 0) + 1;
    }
    const metadata = (result.value as { metadata?: Record<string, unknown> } | undefined)?.metadata;
    if (name === "browse_open" && metadata?.launched === true) stats.browserLaunches++;
    if (name === "browse_open" && metadata?.launched === false && metadata.attached === false) stats.browserReuses++;
    const key = reads.has(name) || result.isError ? digest([name, args]) : "";
    const failure = result.isError ? digest([key, result.content]) : undefined;
    if (failure && failure === this.lastFailure) stats.repeatedFailures++;
    this.lastFailure = failure;
    let repeat = false;
    if (reads.has(name) && !result.isError && result.content) {
      const hash = digest(result.content);
      repeat = this.previous.get(key) === hash;
      if (repeat) {
        stats.repeatedReads++;
        stats.repeatedChars += output;
      }
      this.previous.set(key, hash);
      if (this.previous.size > 256) this.previous.delete(this.previous.keys().next().value!);
    }
    if (stats.samples.length >= 16) return;
    const visible = !this.current ? "unknown" : !this.current.has(exec.name) ? "absent"
      : this.initial?.has(exec.name) ? "initial" : "later";
    const reason = result.isError ? JSON.stringify(result.content ?? []).slice(0, 512) : "";
    const status = !result.isError ? "ok" : /denied|refused|disabled for/i.test(reason) ? "denied"
      : /driver_unavailable|browser_launch_failed/i.test(reason) ? "unavailable"
      : /not found|ENOENT|read_absent/i.test(reason) ? "missing"
      : /timeout|timed out/i.test(reason) ? "timeout" : "error";
    stats.samples.push({
      name: exec.name.slice(0, 200),
      images: result.content?.filter(block => (block as { type?: string } | null)?.type === "image").length ?? 0,
      request: this.request, visible, status, input, output, repeat,
      ...(started === undefined ? {} : { durationMs: Math.max(0, Date.now() - started) }),
    });
  }
}
