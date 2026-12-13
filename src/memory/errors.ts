/** Structured failures raised by the memory store. */
export type MemoryStoreErrorCode =
  | "closed"
  | "readonly"
  | "invalid-argument"
  | "attach-failed"
  | "schema-failed"
  | "query-failed"
  | "write-failed";

export interface MemoryStoreErrorOptions {
  code: MemoryStoreErrorCode;
  operation: string;
  cause?: unknown;
}

/**
 * Error raised across the memory store boundary.
 *
 * The code distinguishes "database unavailable" from "nothing found" so tools
 * and callers never report an infrastructure failure as an empty result.
 */
export class MemoryStoreError extends Error {
  readonly code: MemoryStoreErrorCode;
  readonly operation: string;

  constructor(message: string, options: MemoryStoreErrorOptions) {
    super(message, options.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = "MemoryStoreError";
    this.code = options.code;
    this.operation = options.operation;
  }
}

/** Numeric SQLite error code carried by a driver failure, when present. */
export function sqliteErrno(error: unknown): number | undefined {
  const errcode = (error as { errcode?: unknown } | null | undefined)?.errcode;
  return typeof errcode === "number" ? errcode : undefined;
}

/** True when SQLite refused a write with SQLITE_READONLY (primary result code 8). */
export function isSqliteReadonlyError(error: unknown): boolean {
  const errcode = sqliteErrno(error);
  return errcode !== undefined && (errcode & 0xff) === 8;
}

/** Wrap a storage failure unless it is already a structured memory error. */
export function wrapMemoryFailure(
  operation: string,
  code: MemoryStoreErrorCode,
  message: string,
  error: unknown,
): MemoryStoreError {
  if (error instanceof MemoryStoreError) return error;
  return new MemoryStoreError(message, { code, operation, cause: error });
}
