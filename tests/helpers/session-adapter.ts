/**
 * Test-only session adapter for shared loop/integration/degradation coverage.
 *
 * This is the former OpenCode v1 SDK session adapter, retained only as a test
 * double so the platform-neutral loop, dispatch and degradation suites keep a
 * realistic `ISessionClient` implementation. Production code no longer ships
 * an OpenCode 1.x entry or adapter, and this file imports no host SDK.
 */

import { createSubLogger, type ILogObj, type Logger } from "../../src/logger.ts";
import type {
  ISessionClient,
  SessionPromptPart,
  SessionPromptResultPart,
} from "../../src/platform/ports/session-client.ts";
import { SessionCreateRejectedError } from "../../src/platform/types.ts";
import type {
  SessionInfo,
  Message,
  FileDiff,
  Todo,
  SessionStatus,
} from "../../src/platform/types.ts";

/** Local structural session client accepted by `OpencodeSessionAdapter`. */
export interface OpencodeClient {
  session: {
    create(options?: unknown): Promise<unknown>;
    prompt(options?: unknown): Promise<unknown>;
    promptAsync(options?: unknown): Promise<unknown>;
    messages(options?: unknown): Promise<unknown>;
    status(options?: unknown): Promise<unknown>;
    abort(options?: unknown): Promise<unknown>;
    get(options?: unknown): Promise<unknown>;
    list(options?: unknown): Promise<unknown>;
    fork(options?: unknown): Promise<unknown>;
    children(options?: unknown): Promise<unknown>;
    todo(options?: unknown): Promise<unknown>;
    diff(options?: unknown): Promise<unknown>;
    delete?(options?: unknown): Promise<unknown>;
    compact?(options?: unknown): Promise<unknown>;
    [method: string]: unknown;
  };
}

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

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function toTextParts(
  parts: ReadonlyArray<SessionPromptPart>,
  log: Logger<ILogObj>,
  operation: string,
): Array<{ type: "text"; text: string }> {
  return parts.map((part) => {
    if (part.type !== "text") {
      log.debug(`opencode session ${operation} coerced a non-text part to a text part`, {
        type: part.type,
      });
    }
    return { type: "text", text: part.text };
  });
}

function extractListResponse<T>(result: unknown, log: Logger<ILogObj>, operation: string): T[] {
  const r: unknown = result;
  if (!isPlainRecord(r)) {
    log.debug(`opencode session ${operation} response unreadable`, {
      error: "the SDK result was not a response object",
    });
    return [];
  }
  if (r.error) {
    log.debug(`opencode session ${operation} failed`, { error: errorText(r.error) });
    return [];
  }
  if (r.data === undefined || r.data === null) return [];
  if (!Array.isArray(r.data)) {
    log.debug(`opencode session ${operation} response had non-array data`, {
      error: "the SDK response data was not an array",
    });
    return [];
  }
  return r.data as T[];
}

function extractSingularResponse<T>(result: unknown, log: Logger<ILogObj>, operation: string): T | null {
  const r: unknown = result;
  if (!isPlainRecord(r)) {
    log.debug(`opencode session ${operation} response unreadable`, {
      error: "the SDK result was not a response object",
    });
    return null;
  }
  if (r.error) {
    log.debug(`opencode session ${operation} failed`, { error: errorText(r.error) });
    return null;
  }
  if (r.data === undefined || r.data === null) return null;
  if (!isPlainRecord(r.data)) {
    log.debug(`opencode session ${operation} response had a non-object payload`, {
      error: "the SDK response data was not an object",
    });
    return null;
  }
  return r.data as T;
}

/**
 * Extract a human-readable rejection reason from the client's result-tuple
 * `error` field (the parsed HTTP error body — `ThrowOnError=false` path).
 *
 * The field is `unknown` and may take other shapes (a plain string, a bare
 * `{ message }`, or an arbitrary object), so extract defensively and never
 * fall through to a bare null that would hide the reason.
 */
function extractCreateErrorReason(error: unknown): { reason: string; code?: string } {
  if (typeof error === "string") return { reason: error };

  if (typeof error === "object" && error !== null) {
    const e = error as { data?: unknown; message?: unknown; name?: unknown };
    // Preferred: structured error body — { data: { message } }.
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
 * ISessionClient adapter used by shared tests.
 *
 * Wraps the raw session client and provides the canonical ISessionClient
 * interface used by all platform-agnostic services.
 */
export class OpencodeSessionAdapter implements ISessionClient {
  private session: OpencodeClient["session"];
  private readonly _log: Logger<ILogObj>;

  constructor(client: OpencodeClient, options?: { logger?: Logger<ILogObj> }) {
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
      const result: unknown = await this.session.status({
        query: directory ? { directory } : undefined,
      });
      if (!isPlainRecord(result)) {
        this.logFailure("status", "the SDK result was not a response object");
        return null;
      }
      if (result.error) {
        this.logFailure("status", result.error);
        return null;
      }
      if (!isPlainRecord(result.data)) return null;
      const statusMap = result.data as Record<string, SessionStatus>;
      return statusMap[id] ?? null;
    } catch (error) {
      this.logFailure("status", error);
      return null;
    }
  }

  async prompt(
    id: string,
    options: {
      parts: Array<SessionPromptPart>;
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
          parts: toTextParts(options.parts, this._log, "prompt"),
          ...(options.noReply !== undefined ? { noReply: options.noReply } : {}),
          ...(options.system ? { system: options.system } : {}),
          ...(options.agent ? { agent: options.agent } : {}),
          ...(options.model ? { model: options.model } : {}),
        },
      });
      if (!isPlainRecord(result)) {
        this.logFailure("prompt", "the SDK result was not a response object", { id });
        return null;
      }
      const r = result as { data?: { id: string }; error?: unknown };
      if (r.error) {
        this.logFailure("prompt", r.error, { id });
        return null;
      }
      // promptAsync returns HTTP 204 (void data) on success — an accepted async
      // prompt has no response body. Treat the ABSENCE of an error as success
      // and return a truthy sentinel carrying the session id.
      return r.data ?? { id };
    } catch (error) {
      this.logFailure("prompt", error, { id });
      return null;
    }
  }

  async promptSync(
    id: string,
    options: {
      parts: Array<SessionPromptPart>;
      agent?: string;
      signal?: AbortSignal;
    },
  ): Promise<{ parts: Array<SessionPromptResultPart> } | null> {
    try {
      const result = await this.session.prompt({
        path: { id },
        body: {
          parts: toTextParts(options.parts, this._log, "promptSync"),
          ...(options.agent ? { agent: options.agent } : {}),
        },
        ...(options.signal ? { signal: options.signal } : {}),
      });
      if (!isPlainRecord(result)) {
        this.logFailure("promptSync", "the SDK result was not a response object", { id });
        return null;
      }
      const r = result as { data?: { parts: Array<SessionPromptResultPart> }; error?: unknown };
      if (r.error) {
        this.logFailure("promptSync", r.error, { id });
        return null;
      }
      if (!isPlainRecord(r.data) || !Array.isArray(r.data.parts)) return null;
      return r.data as { parts: Array<SessionPromptResultPart> };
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
      const r: unknown = result;
      if (!isPlainRecord(r)) {
        throw new SessionCreateRejectedError(
          "opencode session create returned an unreadable response",
          "InvalidResponse",
        );
      }
      if (r.error) {
        // Server-side rejection (result-tuple `error` field). This is a REAL,
        // non-transient failure — surface the underlying reason via a tagged
        // error rather than returning null.
        const { reason, code } = extractCreateErrorReason(r.error);
        throw new SessionCreateRejectedError(reason, code);
      }
      // A usable Session object names the real server id. An empty/malformed
      // success body carries no addressable session.
      if (!isPlainRecord(r.data) || typeof r.data.id !== "string" || r.data.id.length === 0) {
        throw new SessionCreateRejectedError(
          "opencode session create returned success without a session id — the created session cannot be addressed",
          "MissingSessionId",
        );
      }
      return r.data as unknown as SessionInfo;
    } catch (err) {
      if (err instanceof SessionCreateRejectedError) throw err;
      this.logFailure("create", err);
      throw err;
    }
  }

  async abort(id: string): Promise<boolean> {
    try {
      const result: unknown = await this.session.abort({ path: { id } });
      if (isPlainRecord(result)) {
        if (result.error) {
          this.logFailure("abort", result.error, { id });
          return false;
        }
        if (result.data === false) {
          this._log.debug("opencode session abort reported the session was not stopped", { id });
          return false;
        }
      } else if (result === false) {
        return false;
      }
      return true;
    } catch (error) {
      this.logFailure("abort", error, { id });
      return false;
    }
  }

  async compact(id: string): Promise<boolean> {
    // `compact` is an optional capability not present on every client surface;
    // model it structurally instead of reaching through `any`.
    const compact = this.session.compact;
    if (typeof compact !== "function") {
      this._log.debug("opencode session compact unsupported — method absent", { id });
      return false;
    }
    try {
      const result: unknown = await compact.call(this.session, {
        path: { id },
      });
      const r = isPlainRecord(result) ? result : {};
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
