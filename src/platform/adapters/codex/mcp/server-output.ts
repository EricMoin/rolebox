/**
 * Output channel for the Codex stdio MCP server.
 *
 * Owns newline framing serialization, the backpressure queue, output failure
 * accounting (synchronous write errors plus asynchronous stream "error"
 * events), and the idle wait that lets serve() resolve only after the final
 * response is accepted. Protocol dispatch never touches the writable stream
 * directly.
 *
 * @module
 */

import { formatError } from "../../../../logger.ts";
import { JSONRPC_VERSION, serializeMessage } from "./mcp-protocol.ts";
import type { JsonRpcId, JsonRpcMessage } from "./mcp-protocol.ts";

export class CodexMcpOutputChannel {
  readonly #output: NodeJS.WritableStream;
  readonly #maxMessageBytes: number;
  readonly #report: (message: string) => void;
  /** Set once the output stream has failed; later writes are skipped. */
  #outputBroken = false;
  #outputQueue: string[] = [];
  #outputQueuedBytes = 0;
  #outputWaitingDrain = false;
  #outputWaiters: Array<() => void> = [];
  #outputErrorListener?: (err: unknown) => void;

  constructor(
    output: NodeJS.WritableStream,
    maxMessageBytes: number,
    report: (message: string) => void,
  ) {
    this.#output = output;
    this.#maxMessageBytes = maxMessageBytes;
    this.#report = report;

    // An EPIPE arrives asynchronously: without this listener it would become an
    // uncaught exception, and every later write would throw again.
    const outputEvents = this.#output as {
      on?: (event: "error", listener: (err: unknown) => void) => unknown;
    };
    this.#outputErrorListener = (err: unknown) => {
      this.#markOutputBroken("output stream error: " + formatError(err).message);
    };
    if (typeof outputEvents.on === "function") {
      outputEvents.on("error", this.#outputErrorListener);
    }
  }

  writeResult(id: JsonRpcId, result: unknown): void {
    this.#write({ jsonrpc: JSONRPC_VERSION, id, result });
  }

  writeError(id: JsonRpcId | null, code: number, message: string): void {
    this.#write({ jsonrpc: JSONRPC_VERSION, id, error: { code, message } });
  }

  /** Detach the asynchronous error listener; safe to call more than once. */
  detach(): void {
    const outputEvents = this.#output as {
      removeListener?: (event: "error", listener: (err: unknown) => void) => unknown;
      off?: (event: "error", listener: (err: unknown) => void) => unknown;
    };
    if (this.#outputErrorListener) {
      if (typeof outputEvents.removeListener === "function") outputEvents.removeListener("error", this.#outputErrorListener);
      else if (typeof outputEvents.off === "function") outputEvents.off("error", this.#outputErrorListener);
      this.#outputErrorListener = undefined;
    }
  }

  waitIdle(): Promise<void> {
    if (this.#outputBroken || (this.#outputQueue.length === 0 && !this.#outputWaitingDrain)) {
      return Promise.resolve();
    }
    return new Promise(resolve => { this.#outputWaiters.push(resolve); });
  }

  #write(message: JsonRpcMessage): void {
    // Once the output has failed — synchronously below, or asynchronously via
    // the error listener — later writes are skipped instead of throwing once
    // per message.
    if (this.#outputBroken) return;
    let text: string;
    try {
      text = serializeMessage(message);
    } catch (err) {
      this.#report("failed to serialize response: " + formatError(err).message);
      return;
    }
    const queueLimit = this.#maxMessageBytes * 2;
    if (this.#outputQueuedBytes + Buffer.byteLength(text) > queueLimit) {
      this.#markOutputBroken("failed to write response: output backpressure queue exceeded its limit");
      return;
    }
    this.#outputQueue.push(text);
    this.#outputQueuedBytes += Buffer.byteLength(text);
    this.#flushOutput();
  }

  #flushOutput(): void {
    if (this.#outputWaitingDrain) return;
    while (this.#outputQueue.length > 0 && !this.#outputBroken) {
      const text = this.#outputQueue[0]!;
      let accepted: boolean;
      try {
        accepted = this.#output.write(text);
      } catch (err) {
        this.#markOutputBroken("failed to write response: " + formatError(err).message);
        return;
      }
      this.#outputQueue.shift();
      this.#outputQueuedBytes -= Buffer.byteLength(text);
      if (!accepted) {
        const output = this.#output as { once?: (event: string, listener: () => void) => unknown };
        if (typeof output.once === "function") {
          this.#outputWaitingDrain = true;
          output.once("drain", () => {
            this.#outputWaitingDrain = false;
            this.#flushOutput();
          });
          return;
        }
      }
    }
    this.#notifyOutputIdle();
  }

  #markOutputBroken(message: string): void {
    this.#outputBroken = true;
    this.#outputQueue = [];
    this.#outputQueuedBytes = 0;
    this.#outputWaitingDrain = false;
    this.#report(message);
    this.#notifyOutputIdle();
  }

  #notifyOutputIdle(): void {
    if (this.#outputWaitingDrain) return;
    if (this.#outputQueue.length !== 0 && !this.#outputBroken) return;
    for (const waiter of this.#outputWaiters.splice(0)) waiter();
  }
}
