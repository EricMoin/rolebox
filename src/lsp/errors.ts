/** Structured LSP errors that tool wrappers can classify without string matching. */

export class LspRequestTimeoutError extends Error {
  readonly method: string;
  readonly timeoutMs: number;
  constructor(method: string, timeoutMs: number) {
    super(`Request timed out after ${timeoutMs}ms: ${method}`);
    this.name = "LspRequestTimeoutError";
    this.method = method;
    this.timeoutMs = timeoutMs;
  }
}

/** A JSON-RPC error response that preserves the protocol code and data. */
export class LspResponseError extends Error {
  readonly code?: number | string;
  readonly data?: unknown;

  constructor(message: string, code?: number | string, data?: unknown) {
    const prefix = code !== undefined ? `JSON-RPC error (${code}): ` : "JSON-RPC error: ";
    super(prefix + message);
    this.name = "LspResponseError";
    this.code = code;
    this.data = data;
  }
}

export class LspLanguageNotConfiguredError extends Error {
  constructor(extension: string) {
    super(`No language server configured for file type: ${extension || "(no extension)"}`);
    this.name = "LspLanguageNotConfiguredError";
  }
}

export class LspDocumentTooLargeError extends Error {
  readonly byteSize: number;
  readonly maxBytes: number;
  constructor(filePath: string, byteSize: number, maxBytes: number) {
    super(`Refusing to synchronize ${filePath}: document is ${byteSize} bytes, exceeding the ${maxBytes}-byte limit.`);
    this.name = "LspDocumentTooLargeError";
    this.byteSize = byteSize;
    this.maxBytes = maxBytes;
  }
}

export class LspDocumentSyncCancelledError extends Error {
  constructor(uri: string) {
    super(`Document synchronization cancelled for ${uri}: the document was closed during sync.`);
    this.name = "LspDocumentSyncCancelledError";
  }
}
