/**
 * Serialize an error-like object without throwing on cycles or BigInt values.
 *
 * Returns undefined when there is no richer JSON shape than the object itself
 * (for example `{}`), and a readable fallback when serialization itself fails
 * (throwing getters or `toJSON`).
 */
function safeSerializeErrorObject(error: object): string | undefined {
  const ancestors: object[] = [];
  try {
    const json = JSON.stringify(error, function (this: unknown, _key: string, value: unknown): unknown {
      if (typeof value === "bigint") return value.toString();
      if (typeof value !== "object" || value === null) return value;
      while (ancestors.length > 0 && ancestors[ancestors.length - 1] !== this) {
        ancestors.pop();
      }
      if (ancestors.includes(value)) return "[Circular]";
      ancestors.push(value);
      return value;
    });
    if (json && json !== "{}") return json;
    return undefined;
  } catch {
    return "Unknown session error";
  }
}

function safeStringOf(value: unknown): string {
  try {
    return String(value);
  } catch {
    return "Unknown session error";
  }
}

/**
 * Extract a human-readable error message from various session.error shapes.
 *
 * Opencode session.error payloads vary (Error | string | { name, data: { message } }).
 * String(obj) would yield "[object Object]" and hide the real cause, so dig out a message.
 */
export function extractSessionErrorMessage(error: unknown): string {
  if (error instanceof Error) return error.message || error.name || "Error";
  if (typeof error === "string") return error.trim() || "Unknown session error";
  if (error && typeof error === "object") {
    const o = error as Record<string, unknown>;
    const data = (o.data && typeof o.data === "object" ? o.data : {}) as Record<string, unknown>;
    const msg = data.message ?? o.message;
    const name = typeof o.name === "string" ? o.name : undefined;
    if (typeof msg === "string" && msg.trim()) {
      return name && name !== msg ? `${name}: ${msg}` : msg;
    }
    if (name && name.trim()) return name;
    const serialized = safeSerializeErrorObject(error);
    if (serialized !== undefined) return serialized;
    // Opaque object with no readable fields: never surface "[object Object]".
    return "Unknown session error";
  }
  if (error === null || error === undefined) return "Unknown session error";
  return safeStringOf(error);
}
