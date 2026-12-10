import type { ErrorPattern, RecoveryError, RecoveryErrorCategory } from "./types.ts";

export interface ExtractedMessageRule {
  readonly name: string;
  readonly category: RecoveryErrorCategory;
  readonly errorType: string;
  readonly match: (message: string) => boolean;
}

const timeoutKeywords = ["timeout", "timed out", "deadline exceeded", "ETIMEDOUT"] as const;
const toolUnavailablePatterns = [/tool.*not found/i, /unknown tool/i, /unavailable tool/i] as const;
const tokenLimitKeywords = [
  "context_length_exceeded",
  "maximum context length",
  "reduce the length",
  "too many tokens",
  "token limit",
  "context window",
  "context_length",
  "maximum_tokens",
] as const;
const jsonParsePatterns = [
  /unexpected token/i,
  /unexpected end of json/i,
  /json parse error/i,
  /invalid json/i,
  /expected property name/i,
  /unterminated string/i,
  /trailing comma/i,
  /unescaped.*quote/i,
] as const;

export function extractErrorMessage(error: unknown): string {
  if (typeof error === "string") return error;
  if (error instanceof Error) return error.message;
  if (typeof error === "object" && error !== null) {
    const obj = error as Record<string, unknown>;
    if (typeof obj.message === "string") return obj.message;
    if (typeof obj.error === "string") return obj.error;
    if (typeof obj.error === "object" && obj.error !== null) {
      const inner = obj.error as Record<string, unknown>;
      if (typeof inner.message === "string") return inner.message;
      if (typeof inner.type === "string") return inner.type;
    }
    if (typeof obj.output === "string") return obj.output;
    if (typeof obj.title === "string") return obj.title;
  }
  return String(error ?? "");
}

export function containsAnyInsensitive(text: string, patterns: readonly string[]): boolean {
  const lower = text.toLowerCase();
  return patterns.some((p) => lower.includes(p.toLowerCase()));
}

export function matchesAnyRegex(text: string, patterns: readonly RegExp[]): boolean {
  return patterns.some((p) => p.test(text));
}

function matchedError(
  category: RecoveryErrorCategory,
  errorType: string,
  message: string,
  raw: unknown,
): RecoveryError {
  return {
    category,
    errorType,
    message,
    raw,
    timestamp: Date.now(),
  };
}

function createApiErrorPattern(): ErrorPattern {
  return {
    name: "api-error",
    category: "session_error",
    match: (error): RecoveryError | null => {
      const msg = extractErrorMessage(error);
      if (!msg) return null;
      // Check for common API error indicators
      if (typeof error === "object" && error !== null) {
        const obj = error as Record<string, unknown>;
        const errVal = obj.error;
        const hasType = typeof errVal === "object" && errVal !== null && "type" in errVal;
        if (hasType || obj.code || obj.status) {
          return matchedError("session_error", "api_error", msg, error);
        }
      }
      return null;
    },
  };
}

function createExtractedMessagePattern(rule: ExtractedMessageRule): ErrorPattern {
  return {
    name: rule.name,
    category: rule.category,
    match: (error): RecoveryError | null => {
      const msg = extractErrorMessage(error);
      if (!msg) return null;
      if (!rule.match(msg)) return null;
      return matchedError(rule.category, rule.errorType, msg, error);
    },
  };
}

function createEmptyResponsePattern(): ErrorPattern {
  return {
    name: "empty-response",
    category: "empty_response",
    match: (error): RecoveryError | null => {
      if (typeof error === "object" && error !== null) {
        const obj = error as Record<string, unknown>;
        const output = typeof obj.output === "string" ? obj.output : "";
        if (output.trim().length < 5) {
          return matchedError("empty_response", "empty_output", "Tool output was empty or too short", error);
        }
      }
      if (typeof error === "string" && error.trim().length < 5) {
        return matchedError("empty_response", "empty_output", "Response was empty or too short", error);
      }
      return null;
    },
  };
}

const BUILTIN_EXTRACTED_RULES: readonly ExtractedMessageRule[] = [
  {
    name: "timeout",
    category: "session_error",
    errorType: "timeout",
    match: (message) => containsAnyInsensitive(message, timeoutKeywords),
  },
  {
    name: "tool-unavailable",
    category: "session_error",
    errorType: "unavailable_tool",
    match: (message) => matchesAnyRegex(message, toolUnavailablePatterns),
  },
  {
    name: "token-limit",
    category: "context_window",
    errorType: "token_limit",
    match: (message) => containsAnyInsensitive(message, tokenLimitKeywords),
  },
  {
    name: "edit-not-found",
    category: "edit_error",
    errorType: "oldstring_not_found",
    match: (message) =>
      message.includes("oldString not found") || message.includes("oldString not found in content"),
  },
  {
    name: "edit-multiple-matches",
    category: "edit_error",
    errorType: "multiple_matches",
    match: (message) =>
      message.includes("oldString found multiple times") || message.includes("multiple matches"),
  },
  {
    name: "edit-same-content",
    category: "edit_error",
    errorType: "same_content",
    match: (message) => message.includes("oldString and newString must be different"),
  },
  {
    name: "json-parse-error",
    category: "json_error",
    errorType: "json_parse",
    match: (message) => matchesAnyRegex(message, jsonParsePatterns),
  },
];

export function createBuiltinErrorPatterns(): ErrorPattern[] {
  return [
    createApiErrorPattern(),
    ...BUILTIN_EXTRACTED_RULES.map(createExtractedMessagePattern),
    createEmptyResponsePattern(),
  ];
}
