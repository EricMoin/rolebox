import { lstatSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { assertPathWithinRoot, assertSafeSessionId } from "./session-id.ts";

/** The child CLI must use the same real session identity recorded by dispatch. */
export async function childSessionFile(directory: string, sessionId: string): Promise<string> {
  const safeId = assertSafeSessionId(sessionId);
  const { SessionManager } = await import("@earendil-works/pi-coding-agent");
  const root = assertPathWithinRoot(
    directory,
    join(directory, ".rolebox", "pi-sessions", "native"),
  );
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const rootInfo = lstatSync(root);
  if (rootInfo.isSymbolicLink() || !rootInfo.isDirectory()) {
    throw new Error(`Pi child session root is not a real directory: ${root}`);
  }
  const path = assertPathWithinRoot(root, join(root, `${safeId}.jsonl`));
  let existing;
  try {
    existing = lstatSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  if (existing !== undefined) {
    if (existing.isSymbolicLink() || !existing.isFile()) {
      throw new Error(`Pi child session path is not a regular file: ${path}`);
    }
    if (SessionManager.open(path).getSessionId() !== sessionId) throw new Error("Pi child session identity mismatch");
    return path;
  }
  const manager = SessionManager.inMemory(directory, { id: sessionId });
  const header = manager.getHeader();
  if (header?.id !== sessionId) throw new Error("Pi did not create the requested child identity");
  writeFileSync(path, JSON.stringify(header) + "\n", { flag: "wx", mode: 0o600 });
  return path;
}
