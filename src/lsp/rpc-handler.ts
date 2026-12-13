import type { LspServerState, Diagnostic, Position, Range } from "./types.ts";
import { LspResponseError } from "./errors.ts";
import { getLanguageIdFromExtension } from "./servers.ts";
import { createSubLogger, formatError } from "../logger.ts";
import { normalizeDocumentUri } from "./uri.ts";

const log = createSubLogger("lsp:client");

/** Bound for the header section before a frame is considered unrecoverable. */
const MAX_HEADER_BYTES = 64 * 1024;
/** Bound for one declared JSON-RPC body, protecting the host from OOM. */
const MAX_MESSAGE_BYTES = 16 * 1024 * 1024;
const HEADER_END = Buffer.from("\r\n\r\n", "latin1");

/** Minimal process shape needed to send a frame. */
export interface LspMessageTarget {
  readonly stdin: {
    write(data: string): unknown;
    readonly destroyed?: boolean;
    readonly writableEnded?: boolean;
  } | null;
}

export function writeMessage(process: LspMessageTarget, message: object): void {
  const stdin = process.stdin;
  if (!stdin) throw new Error("LSP process stdin is unavailable");
  if (stdin.destroyed === true || stdin.writableEnded === true) {
    throw new Error("LSP process stdin is closed");
  }
  const json = JSON.stringify(message);
  const content = `Content-Length: ${Buffer.byteLength(json, "utf-8")}\r\n\r\n${json}`;
  stdin.write(content);
}

function jsonRpcErrorResponse(error: unknown): Error {
  if (isRecord(error)) {
    const code = typeof error.code === "number" || typeof error.code === "string"
      ? error.code
      : undefined;
    const message = typeof error.message === "string" && error.message.length > 0
      ? error.message
      : JSON.stringify(error);
    return new LspResponseError(message, code, error.data);
  }
  return new LspResponseError(JSON.stringify(error));
}

interface ServerBuffer {
  buffer: Buffer;
  state: LspServerState;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Parse Content-Length from a case-insensitive header block. */
function parseContentLength(header: string): number | undefined {
  let length: number | undefined;
  for (const line of header.split("\r\n")) {
    const colon = line.indexOf(":");
    if (colon < 0) continue;
    if (line.slice(0, colon).trim().toLowerCase() !== "content-length") continue;
    const raw = line.slice(colon + 1).trim();
    if (!/^\d+$/.test(raw)) return undefined;
    const parsed = Number(raw);
    if (!Number.isSafeInteger(parsed) || parsed < 0) return undefined;
    if (length !== undefined && length !== parsed) return undefined;
    length = parsed;
  }
  return length;
}

function rejectBuffer(sb: ServerBuffer, languageId: string, reason: string): void {
  log.warn(`[${languageId}] ${reason}; discarding buffered bytes`);
  sb.buffer = Buffer.alloc(0);
}

export function processBuffer(
  buffers: Map<string, ServerBuffer>,
  languageId: string,
  dispatchMessageFn: (languageId: string, state: LspServerState, msg: unknown) => void,
): void {
  const sb = buffers.get(languageId);
  if (!sb) return;

  const state = sb.state;
  while (sb.buffer.length > 0) {
    const buf = sb.buffer;
    const delimiterIndex = buf.indexOf(HEADER_END);
    if (delimiterIndex < 0 || delimiterIndex > MAX_HEADER_BYTES) {
      if (buf.length > MAX_HEADER_BYTES) {
        rejectBuffer(sb, languageId, `Buffer exceeded ${MAX_HEADER_BYTES} bytes without a valid header`);
      }
      return;
    }

    const headerEnd = delimiterIndex + HEADER_END.length;
    const contentLength = parseContentLength(buf.subarray(0, delimiterIndex).toString("latin1"));
    if (contentLength === undefined) {
      rejectBuffer(sb, languageId, "Malformed Content-Length header");
      return;
    }
    if (contentLength > MAX_MESSAGE_BYTES) {
      rejectBuffer(sb, languageId, `Declared Content-Length ${contentLength} exceeds ${MAX_MESSAGE_BYTES}`);
      return;
    }

    const totalMessageLength = headerEnd + contentLength;
    if (buf.length < totalMessageLength) return;

    const bodyBytes = buf.subarray(headerEnd, totalMessageLength);
    sb.buffer = buf.subarray(totalMessageLength);

    let parsed: unknown;
    try {
      parsed = JSON.parse(bodyBytes.toString("utf-8"));
    } catch (err) {
      log.error(`[${languageId}] Failed to parse JSON-RPC: ${formatError(err).message}`);
      continue;
    }
    try {
      dispatchMessageFn(languageId, state, parsed);
    } catch (err) {
      log.error(`[${languageId}] Failed to handle JSON-RPC message: ${formatError(err).message}`);
    }
  }
}

function replyToServer(state: LspServerState, body: object): void {
  if (!state.process || !state.process.stdin) {
    log.warn(`[${state.languageId}] Cannot reply to server request: process is not available`);
    return;
  }
  writeMessage(state.process, body);
}

export function dispatchMessage(
  languageId: string,
  state: LspServerState,
  msg: unknown,
): void {
  if (!isRecord(msg)) {
    log.warn(`[${languageId}] Ignoring non-object JSON-RPC message`);
    return;
  }
  const id = msg.id;
  const hasId = id !== undefined && id !== null;
  const method = typeof msg.method === "string" ? msg.method : undefined;

  if (method && hasId) {
    if (method === "workspace/configuration") {
      const params = isRecord(msg.params) ? msg.params : undefined;
      if (!Array.isArray(params?.items)) {
        replyToServer(state, { jsonrpc: "2.0", id,
          error: { code: -32602, message: "workspace/configuration requires an items array" } });
        return;
      }
      replyToServer(state, { jsonrpc: "2.0", id, result: params.items.map(() => null) });
      return;
    }
    const supported = ["workspace/workspaceFolders", "workspace/applyEdit",
      "window/workDoneProgress/create"].includes(method);
    const result = method === "workspace/applyEdit"
      ? { applied: false, failureReason: "Server-initiated edits are not supported" }
      : null;
    replyToServer(state, {
      jsonrpc: "2.0", id,
      ...(supported ? { result } : { error: { code: -32601, message: `Unsupported client request: ${method}` } }),
    });
    return;
  }
  if (hasId) {
    if (typeof id !== "number") {
      log.warn(`[${languageId}] Ignoring response with non-numeric id`);
      return;
    }
    const pending = state.pendingRequests.get(id);
    if (pending) {
      clearTimeout(pending.timeout);
      state.pendingRequests.delete(id);
      if (msg.error) {
        pending.reject(jsonRpcErrorResponse(msg.error));
      } else {
        pending.resolve(msg.result);
      }
    } else {
      log.warn(`[${languageId}] Response for unknown request id=${id}`);
    }
    return;
  }

  if (!method) return;
  switch (method) {
    case "window/showMessage":
      log.info(`[${languageId}][message] ${String(isRecord(msg.params) ? msg.params.type : "")}: ${String(isRecord(msg.params) ? msg.params.message ?? "" : "")}`);
      break;
    case "window/logMessage":
      log.info(`[${languageId}][log] ${String(isRecord(msg.params) ? msg.params.message ?? "" : "")}`);
      break;
    case "textDocument/publishDiagnostics":
      handlePublishDiagnostics(state, languageId, msg.params);
      break;
    default:
      log.debug(`[${languageId}] Unhandled notification: ${method}`);
      break;
  }
}

function isPosition(value: unknown): value is Position {
  if (!isRecord(value)) return false;
  return typeof value.line === "number" && Number.isInteger(value.line) && value.line >= 0 &&
    typeof value.character === "number" && Number.isInteger(value.character) && value.character >= 0;
}

function isRange(value: unknown): value is Range {
  return isRecord(value) && isPosition(value.start) && isPosition(value.end);
}

function isValidDiagnostic(value: unknown): value is Diagnostic {
  if (!isRecord(value) || typeof value.message !== "string" || !isRange(value.range)) {
    return false;
  }
  if (value.severity !== undefined &&
    (typeof value.severity !== "number" || !Number.isInteger(value.severity) ||
      value.severity < 1 || value.severity > 4)) {
    return false;
  }
  if (value.code !== undefined && typeof value.code !== "string" && typeof value.code !== "number") {
    return false;
  }
  if (value.source !== undefined && typeof value.source !== "string") {
    return false;
  }
  return true;
}

function handlePublishDiagnostics(
  state: LspServerState,
  languageId: string,
  params: unknown,
): void {
  if (!isRecord(params) || typeof params.uri !== "string") return;
  const uri = normalizeDocumentUri(params.uri);
  if (state.closedDocuments?.has(uri)) return;
  const version = typeof params.version === "number" ? params.version : undefined;
  const currentVersion = state.documentVersions?.get(uri);
  if (version !== undefined && currentVersion !== undefined && version < currentVersion) return;

  const diags: Diagnostic[] = Array.isArray(params.diagnostics)
    ? params.diagnostics.filter(isValidDiagnostic)
    : [];
  state.diagnosticCache.set(uri, diags);
  const errors = diags.filter((d: Diagnostic) => d.severity === 1).length;
  const warnings = diags.filter((d: Diagnostic) => d.severity === 2).length;
  log.debug(`[${languageId}] ${uri}: ${errors} errors, ${warnings} warnings`);
}

export function resolveLanguageIdFromParams(params: object): string | undefined {
  if (!isRecord(params)) return undefined;
  const readUri = (value: unknown): string | undefined => {
    if (!isRecord(value)) return undefined;
    return typeof value.uri === "string" ? value.uri : undefined;
  };
  const uri = readUri(params.textDocument) ?? readUri(params.item);
  if (uri === undefined) return undefined;
  try { return getLanguageIdFromExtension(decodeURIComponent(new URL(uri).pathname)); }
  catch { return getLanguageIdFromExtension(uri); }
}
