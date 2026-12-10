/** Structured LSP errors that tool wrappers can classify without string matching. */

export class LspRequestTimeoutError extends Error {
  readonly method: string;
  constructor(method: string, timeoutMs: number) {
    super(`Request timed out after ${timeoutMs}ms: ${method}`);
    this.name = "LspRequestTimeoutError";
    this.method = method;
  }
}

export class LspLanguageNotConfiguredError extends Error {
  constructor(extension: string) {
    super(`No language server configured for file type: ${extension || "(no extension)"}`);
    this.name = "LspLanguageNotConfiguredError";
  }
}
