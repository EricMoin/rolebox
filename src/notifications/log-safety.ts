/** Privacy-safe log projections for notification channel failures. */

/** Render a URL for logs without userinfo, query, or fragment credentials. */
export function urlForLog(raw: string): string {
  try {
    const url = new URL(raw);
    url.username = "";
    url.password = "";
    url.search = "";
    url.hash = "";
    return url.toString();
  } catch {
    return "<invalid url>";
  }
}

/**
 * Keep only structural process-error facts. `Error.message` for a failed
 * execFile embeds the full command line (and therefore command arguments), so
 * it is deliberately never logged.
 */
export function processFailureFields(error: unknown): Record<string, string | number | boolean> {
  if (error === null || typeof error !== "object") {
    return { errorType: typeof error };
  }
  const record = error as Record<string, unknown>;
  const fields: Record<string, string | number | boolean> = {};
  const code = record.code;
  if (typeof code === "string" || typeof code === "number") fields.code = code;
  const signal = record.signal;
  if (typeof signal === "string") fields.signal = signal;
  const errorName = record.name;
  if (typeof errorName === "string" && fields.code === undefined) fields.errorName = errorName;
  const killed = record.killed;
  if (typeof killed === "boolean" && killed) fields.killed = true;
  if (Object.keys(fields).length === 0) fields.errorType = "process-error";
  return fields;
}

/** Executable-only command label: arguments may carry credentials. */
export function commandLabel(command: string): string {
  const token = (command.trim().split(/\s+/u)[0] ?? "").slice(0, 120);
  if (!token) return "<empty>";
  const assignment = /^([A-Za-z_][A-Za-z0-9_]*)=/.exec(token);
  if (assignment) return `${assignment[1]}=***`;
  if (/^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(token)) return urlForLog(token);
  return token;
}
