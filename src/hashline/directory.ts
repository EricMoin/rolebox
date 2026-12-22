import { constants } from "node:fs";
import { lstat, open, opendir, realpath } from "node:fs/promises";
import { isAbsolute, join, matchesGlob, relative, resolve, sep } from "node:path";
import ignore from "ignore";

type Rule = { base: string; patterns: ReturnType<typeof ignore> };
const excluded = new Set(["node_modules", ".git", ".hg", ".svn", ".rolebox"]);
const denied = "Error: Directory must be inside the workspace and not ignored or symlinked.";

async function rulesFor(dir: string, inherited: Rule[]): Promise<Rule[]> {
  const file = join(dir, ".gitignore");
  try {
    const stat = await lstat(file);
    if (!stat.isFile()) return inherited;
    const handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    try {
      const opened = await handle.stat();
      if (stat.dev !== opened.dev || stat.ino !== opened.ino || opened.size > 1_048_576) {
        throw new Error("Directory ignore file changed or exceeds 1 MiB.");
      }
      return [...inherited, { base: dir, patterns: ignore().add(await handle.readFile("utf8")) }];
    } finally {
      await handle.close();
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return inherited;
    throw error;
  }
}

function hidden(path: string, name: string, directory: boolean, rules: Rule[]) {
  return name.startsWith(".") || excluded.has(name) || rules.some(({ base, patterns }) =>
    patterns.ignores(relative(base, path).split(sep).join("/") + (directory ? "/" : "")));
}

/** Directory discovery never registers a file-content observation or grants edit access. */
export async function listWorkspaceDirectory(root: string, target: string, input: {
  depth?: number; glob?: string; offset?: number; limit?: number;
}, signal: AbortSignal): Promise<string> {
  if (!root) return denied;
  const rel = relative(resolve(root), resolve(target));
  if (isAbsolute(rel) || rel.split(sep)[0] === "..") return denied;
  let dir = await realpath(root);
  let inherited: Rule[] = [];
  for (const name of rel ? rel.split(sep) : []) {
    inherited = await rulesFor(dir, inherited);
    dir = join(dir, name);
    if (hidden(dir, name, true, inherited) || !(await lstat(dir)).isDirectory()) return denied;
  }

  const start = input.offset ?? 1;
  const limit = Math.min(input.limit ?? 100, 300);
  const rows: string[] = [];
  let seen = 0, scanned = 0, chars = 0;
  const queue = [{ path: dir, rules: inherited, depth: 1 }];
  for (const current of queue) {
    signal.throwIfAborted();
    if (await realpath(current.path) !== current.path) return denied;
    const rules = await rulesFor(current.path, current.rules);
    const entries = [];
    for await (const entry of await opendir(current.path)) {
      if (entries.length + scanned >= 20000) return [...rows, "Scan limit reached. Choose a narrower directory."].join("\n");
      entries.push(entry);
    }
    if (await realpath(current.path) !== current.path) return denied;
    scanned += entries.length;
    entries.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
    for (const entry of entries) {
      const directory = entry.isDirectory();
      const path = join(current.path, entry.name);
      if ((!directory && !entry.isFile()) || hidden(path, entry.name, directory, rules)) continue;
      if (directory && current.depth < (input.depth ?? 2)) queue.push({ path, rules, depth: current.depth + 1 });
      const name = relative(dir, path).split(sep).join("/");
      if (input.glob && !matchesGlob(name, input.glob)) continue;
      if (++seen < start) continue;
      const row = (directory ? "dir " : "file ") + JSON.stringify(name);
      if (rows.length >= limit || chars + row.length > 16000) return [...rows, "Next offset: " + seen].join("\n");
      rows.push(row);
      chars += row.length;
    }
  }
  return rows.join("\n") || "No matching entries.";
}
