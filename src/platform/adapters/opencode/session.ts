/**
 * OpenCode session adapter — implements ISessionClient by wrapping
 * the opencode SDK client (PluginInput["client"] or OpencodeClient).
 *
 * This adapter implements the platform-neutral ISessionClient over the
 * opencode SDK client (including prompt/create/abort).
 */

import type { PluginInput } from "@opencode-ai/plugin";
import { createSubLogger, type ILogObj, type Logger } from "../../../logger.ts";
import type { ISessionClient } from "../../ports/session-client.ts";
import { SessionCreateRejectedError } from "../../types.ts";
import type {
  SessionInfo,
  Message,
  FileDiff,
  Todo,
  SessionStatus,
} from "../../types.ts";

type SdkClient = PluginInput["client"];

function errorText(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === "string") return error;
  if (typeof error === "object" && error !== null) {
    const message = (error as { message?: unknown }).message;
    if (typeof message === "string") return message;
    try {
      const serialized = JSON.stringify(error);
      if (serialized && serialized !== "{}") return serialized;
    } catch {
      /* non-serializable — fall back to String */
    }
  }
  return String(error);
}

function extractListResponse<T>(result: unknown, log: Logger<ILogObj>, operation: string): T[] {
  try {
    const r = result as { data?: T[]; error?: unknown };
    if (r.error) {
      log.debug(`opencode session ${operation} failed`, { error: errorText(r.error) });
      return [];
    }
    return r.data ?? [];
  } catch (error) {
    log.debug(`opencode session ${operation} response unreadable`, { error: errorText(error) });
    return [];
  }
}

function extractSingularResponse<T>(result: unknown, log: Logger<ILogObj>, operation: string): T | null {
  try {
    const r = result as { data?: T; error?: unknown };
    if (r.error) {
      log.debug(`opencode session ${operation} failed`, { error: errorText(r.error) });
      return null;
    }
    return r.data ?? null;
  } catch (error) {
    log.debug(`opencode session ${operation} response unreadable`, { error: errorText(error) });
    return null;
  }
}

/**
 * Extract a human-readable rejection reason from the SDK's result-tuple
 * `error` field (the parsed HTTP error body — `ThrowOnError=false` path).
 *
 * For session.create the server error is a `BadRequestError`:
 *   { name: "BadRequest", data: { message: string, kind?: ... } }
 * (see @opencode-ai/sdk dist/gen/types.gen.d.ts — SessionCreateErrors /
 * BadRequestError). But the field is `unknown` and may take other shapes
 * (a plain string, a bare `{ message }`, or an arbitrary object), so extract
 * defensively and never fall through to a bare null that would hide the reason.
 */
function extractCreateErrorReason(error: unknown): { reason: string; code?: string } {
  if (typeof error === "string") return { reason: error };

  if (typeof error === "object" && error !== null) {
    const e = error as { data?: unknown; message?: unknown; name?: unknown };
    // Preferred: structured SDK body — { data: { message } } (BadRequestError).
    if (typeof e.data === "object" && e.data !== null) {
      const d = e.data as { message?: unknown };
      if (typeof d.message === "string") {
        return { reason: d.message, code: typeof e.name === "string" ? e.name : undefined };
      }
    }
    if (typeof e.message === "string") {
      return { reason: e.message, code: typeof e.name === "string" ? e.name : undefined };
    }
  }

  // Fallback: serialize so the reason is never lost and never degrades to
  // "[object Object]".
  try {
    const s = JSON.stringify(error);
    if (s && s !== "{}") return { reason: s };
  } catch {
    /* non-serializable — fall through */
  }
  return { reason: "unknown server rejection" };
}

/**
 * ISessionClient adapter for the opencode platform.
 *
 * Wraps the raw SDK client and provides the canonical ISessionClient
 * interface used by all platform-agnostic services.
 */
export class OpencodeSessionAdapter implements ISessionClient {
  private session: NonNullable<SdkClient["session"]>;
  private readonly _log: Logger<ILogObj>;

  constructor(client: SdkClient, options?: { logger?: Logger<ILogObj> }) {
    this.session = client.session;
    this._log = options?.logger ?? createSubLogger("opencode-session");
  }

  private logFailure(operation: string, error: unknown, extra: Record<string, unknown> = {}): void {
    this._log.debug(`opencode session ${operation} failed`, { ...extra, error: errorText(error) });
  }

  async list(directory?: string): Promise<SessionInfo[]> {
    try {
      const result = await this.session.list({
        query: directory ? { directory } : undefined,
      });
      return extractListResponse<SessionInfo>(result, this._log, "list");
    } catch (error) {
      this.logFailure("list", error);
      return [];
    }
  }

  async get(id: string, directory?: string): Promise<SessionInfo | null> {
    try {
      const result = await this.session.get({
        path: { id },
        query: directory ? { directory } : undefined,
      });
      return extractSingularResponse<SessionInfo>(result, this._log, "get");
    } catch (error) {
      this.logFailure("get", error, { id });
      return null;
    }
  }

  async messages(
    id: string,
    options?: { directory?: string; limit?: number },
  ): Promise<Message[]> {
    try {
      const result = await this.session.messages({
        path: { id },
        query: {
          ...(options?.directory ? { directory: options.directory } : {}),
          ...(options?.limit ? { limit: options.limit } : {}),
        },
      });
      return extractListResponse<Message>(result, this._log, "messages");
    } catch (error) {
      this.logFailure("messages", error, { id });
      return [];
    }
  }

  async children(id: string, directory?: string): Promise<SessionInfo[]> {
    try {
      const result = await this.session.children({
        path: { id },
        query: directory ? { directory } : undefined,
      });
      return extractListResponse<SessionInfo>(result, this._log, "children");
    } catch (error) {
      this.logFailure("children", error, { id });
      return [];
    }
  }

  async todo(id: string, directory?: string): Promise<Todo[]> {
    try {
      const result = await this.session.todo({
        path: { id },
        query: directory ? { directory } : undefined,
      });
      return extractListResponse<Todo>(result, this._log, "todo");
    } catch (error) {
      this.logFailure("todo", error, { id });
      return [];
    }
  }

  async diff(
    id: string,
    options?: { directory?: string; messageID?: string },
  ): Promise<FileDiff[]> {
    try {
      const result = await this.session.diff({
        path: { id },
        query: {
          ...(options?.directory ? { directory: options.directory } : {}),
          ...(options?.messageID ? { messageID: options.messageID } : {}),
        },
      });
      return extractListResponse<FileDiff>(result, this._log, "diff");
    } catch (error) {
      this.logFailure("diff", error, { id });
      return [];
    }
  }

  async fork(
    id: string,
    options?: { directory?: string; messageID?: string },
  ): Promise<SessionInfo | null> {
    try {
      const result = await this.session.fork({
        path: { id },
        body: options?.messageID ? { messageID: options.messageID } : undefined,
        query: options?.directory ? { directory: options.directory } : undefined,
      });
      return extractSingularResponse<SessionInfo>(result, this._log, "fork");
    } catch (error) {
      this.logFailure("fork", error, { id });
      return null;
    }
  }

  async status(id: string, directory?: string): Promise<SessionStatus | null> {
    try {
      const result = await this.session.status({
        query: directory ? { directory } : undefined,
      });
      const r = result as {
        data?: Record<string, SessionStatus>;
        error?: unknown;
      };
      if (r.error) {
        this.logFailure("status", r.error);
        return null;
      }
      const statusMap = r.data;
      if (!statusMap) return null;
      return statusMap[id] ?? null;
    } catch (error) {
      this.logFailure("status", error);
      return null;
    }
  }

  async prompt(
    id: string,
    options: {
      parts: Array<{ type: string; text: string }>;
      noReply?: boolean;
      system?: string;
      agent?: string;
      model?: { providerID: string; modelID: string };
    },
  ): Promise<{ id: string } | null> {
    try {
      const result = await this.session.promptAsync({
        path: { id },
        body: {
          parts: options.parts.map((p) => ({ type: p.type as "text", text: p.text })),
          ...(options.noReply !== undefined ? { noReply: options.noReply } : {}),
          ...(options.system ? { system: options.system } : {}),
          ...(options.agent ? { agent: options.agent } : {}),
          ...(options.model ? { model: options.model } : {}),
        },
      });
      const r = result as { data?: { id: string }; error?: unknown };
      if (r.error) {
        this.logFailure("prompt", r.error, { id });
        return null;
      }
      // opencode's promptAsync returns HTTP 204 (void data) on success — an
      // accepted async prompt has no response body. Treat the ABSENCE of an
      // error as success and return a truthy sentinel carrying the session id.
      // Returning `r.data ?? null` here would collapse every successful async
      // prompt to `null`, which the dispatch launcher interprets as a spawn
      // failure. Only a thrown exception or an explicit `error` field is a
      // real failure.
      return r.data ?? { id };
    } catch (error) {
      this.logFailure("prompt", error, { id });
      return null;
    }
  }

  async promptSync(
    id: string,
    options: {
      parts: Array<{ type: string; text: string }>;
      agent?: string;
      signal?: AbortSignal;
    },
  ): Promise<{ parts: Array<{ type: string; text?: string }> } | null> {
    try {
      const result = await this.session.prompt({
        path: { id },
        body: {
          parts: options.parts.map((p) => ({ type: p.type as "text", text: p.text })),
          ...(options.agent ? { agent: options.agent } : {}),
        },
        ...(options.signal ? { signal: options.signal } : {}),
      });
      const r = result as { data?: { parts: Array<{ type: string; text?: string }> }; error?: unknown };
      if (r.error) {
        this.logFailure("promptSync", r.error, { id });
        return null;
      }
      return r.data ?? null;
    } catch (error) {
      this.logFailure("promptSync", error, { id });
      return null;
    }
  }

  async create(options: {
    directory: string;
    agent?: string;
    parentID?: string;
  }): Promise<SessionInfo | null> {
    try {
      const result = await this.session.create({
        body: {
          ...(options.parentID ? { parentID: options.parentID } : {}),
        },
        query: { directory: options.directory },
      });
      const r = result as { data?: SessionInfo; error?: unknown };
      if (r.error) {
        // Server-side rejection (result-tuple `error` field, e.g. HTTP 400
        // BadRequestError). This is a REAL, non-transient failure — surface the
        // underlying reason via a tagged error (NOT a bare null, which the
        // dispatch launcher would only be able to report as "empty response",
        // hiding the real cause). The `SessionCreateRejectedError` tag is what
        // tells task-launcher's retry loop this is NOT transient, so it is
        // never retried (mirrors the pre-change null-return semantics exactly).
        const { reason, code } = extractCreateErrorReason(r.error);
        throw new SessionCreateRejectedError(reason, code);
      }
      // opencode's session.create may return HTTP 204 (void data) on success —
      // an empty response means the session WAS created. Mirror the promptAsync
      // contract: only an explicit `error` field or a thrown exception is a real
      // failure. Prefer the authoritative Session object when present (it carries
      // the real server id); otherwise synthesize a truthy SessionInfo sentinel so
      // the dispatch launcher does not misread a successful create as an
      // "empty response" spawn failure.
      return r.data ?? {
        id: crypto.randomUUID(),
        projectID: options.directory,
        directory: options.directory,
        parentID: options.parentID,
        summary: { additions: 0, deletions: 0, files: 0 },
        title: `Session ${options.directory}`,
        version: "1.0",
        time: { created: Date.now(), updated: Date.now() },
      };
    } catch (err) {
      // Transport/network failure (e.g. the SDK's client.create threw — a
      // dropped connection, timeout, or 5xx). This is a TRANSIENT failure and
      // MUST remain observable to the caller so the dispatch launcher can
      // retry it with backoff. Deliberately re-throw instead of returning null
      // (as promptAsync/messages do): a null return is reserved for the
      // server-side rejection path above (`r.error`), which is a REAL,
      // non-transient error and must NOT be retried. See task-launcher
      // startBackgroundTask for the retry policy that keys off this distinction.
      this.logFailure("create", err);
      throw err;
    }
  }

  async abort(id: string): Promise<boolean> {
    try {
      await this.session.abort({ path: { id } });
      return true;
    } catch (error) {
      this.logFailure("abort", error, { id });
      return false;
    }
  }

  async compact(id: string): Promise<boolean> {
    // `compact` is an optional capability not present on every generated SDK
    // surface; model it structurally instead of reaching through `any`.
    const sessionWithCompact = this.session as typeof this.session & {
      compact?: (options: { path: { id: string } }) => Promise<unknown>;
    };
    const compact = sessionWithCompact.compact;
    if (typeof compact !== "function") {
      this._log.debug("opencode session compact unsupported — method absent", { id });
      return false;
    }
    try {
      const result = await compact.call(this.session, {
        path: { id },
      });
      const r = result as { error?: unknown };
      if (r.error) {
        this.logFailure("compact", r.error, { id });
        return false;
      }
      return true;
    } catch (error) {
      this.logFailure("compact", error, { id });
      return false;
    }
  }
}
