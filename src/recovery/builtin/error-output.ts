/** Extract a textual error representation from a tool output value. */
export function extractToolErrorText(output: unknown): string | null {
  if (typeof output === "string") return output;
  if (output && typeof output === "object") {
    const obj = output as Record<string, unknown>;
    if (typeof obj.error === "string") return obj.error;
    if (typeof obj.message === "string") return obj.message;
    if (typeof obj.stderr === "string") return obj.stderr;
    try {
      return JSON.stringify(output);
    } catch {
      return null;
    }
  }
  return null;
}
