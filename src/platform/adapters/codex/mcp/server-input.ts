/**
 * Newline-framed input loop for the Codex stdio MCP server.
 *
 * Owns the byte-bounded line reassembly (`JsonLineBuffer`), input listener
 * attachment/detachment, limit/error handling, and finish semantics so the
 * protocol server sees complete lines only. A trailing line without a newline
 * is intentionally dropped.
 *
 * @module
 */

import { formatError } from "../../../../logger.ts";
import { JsonLineBuffer, JsonLineLimitError } from "../desktop/jsonl-buffer.ts";

export interface CodexMcpInputLoopOptions {
  input: NodeJS.ReadableStream;
  maxMessageBytes: number;
  /** True once the owning server has started closing. */
  isClosed: () => boolean;
  /** Deliver one complete newline-framed line. */
  onLine: (line: string) => void;
  /** Report and reject an overlong line; the loop then stops and resolves. */
  onLineLimit: (limit: number) => void;
  /** Report a broken input stream. */
  onInputError: (message: string) => void;
  /** Called exactly once when the loop settles (input end/close/error/limit/stop). */
  onFinish: () => void;
}

export class CodexMcpInputLoop {
  readonly #options: CodexMcpInputLoopOptions;
  #settled = false;
  #stopped = false;
  #started = false;
  #detach: () => void = () => {};
  #finish: () => void = () => {};
  #resolveRun!: () => void;
  readonly #runDone: Promise<void>;

  constructor(options: CodexMcpInputLoopOptions) {
    this.#options = options;
    this.#runDone = new Promise<void>(resolve => { this.#resolveRun = resolve; });
  }

  /** Mark the loop stopped and settle it if it is already running. */
  stop(): void {
    this.#stopped = true;
    if (this.#started) this.#finish();
  }

  /** Run until the input settles, then resolve. Calling it starts listener attachment synchronously. */
  async run(): Promise<void> {
    this.#started = true;
    const { input, maxMessageBytes } = this.#options;
    const lines = new JsonLineBuffer(maxMessageBytes);
    const onData = (chunk: Buffer | string): void => {
      if (this.#options.isClosed() || this.#stopped || this.#settled) return;
      const bytes = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
      try {
        lines.write(bytes, line => {
          if (this.#options.isClosed() || this.#stopped || this.#settled) return false;
          this.#options.onLine(line.toString("utf8"));
          return true;
        });
      } catch (error) {
        if (error instanceof JsonLineLimitError) {
          this.#stopped = true;
          this.#options.onLineLimit(maxMessageBytes);
          (input as { pause?: () => void }).pause?.();
        } else {
          this.#options.onInputError("input stream error: " + formatError(error).message);
          this.#stopped = true;
        }
        this.#finish();
      }
    };
    const onEnd = (): void => { this.#finish(); };
    const onClose = (): void => { this.#finish(); };
    const onError = (err: unknown): void => {
      this.#options.onInputError("input stream error: " + formatError(err).message);
      this.#finish();
    };
    const stream = input as unknown as {
      removeListener?: (event: string, listener: (...args: any[]) => void) => unknown;
      off?: (event: string, listener: (...args: any[]) => void) => unknown;
    };
    const detach = (): void => {
      const remove = (event: string, listener: (...args: any[]) => void): void => {
        if (typeof stream.removeListener === "function") stream.removeListener(event, listener);
        else stream.off?.(event, listener);
      };
      remove("data", onData);
      remove("end", onEnd);
      remove("close", onClose);
      remove("error", onError);
    };
    this.#detach = detach;
    this.#finish = (): void => {
      if (this.#settled) return;
      this.#settled = true;
      detach();
      this.#options.onFinish();
      this.#resolveRun();
    };

    try {
      input.on("data", onData);
      input.on("end", onEnd);
      input.on("close", onClose);
      input.on("error", onError);

      // An input that already ended or was already destroyed before serve()
      // was called never emits "end"/"close" again — resolve immediately
      // rather than hanging.
      if ((input as { readableEnded?: boolean }).readableEnded === true) this.#finish();
      if ((input as { destroyed?: boolean }).destroyed === true) this.#finish();
      if (this.#options.isClosed() || this.#stopped) this.#finish();
      await this.#runDone;
    } finally {
      // finish() detaches on every settle path; this also covers a caller
      // abandoning run() through an exception.
      detach();
    }
  }

  /** Remove captured listeners; idempotent. */
  detach(): void {
    this.#detach();
  }
}
