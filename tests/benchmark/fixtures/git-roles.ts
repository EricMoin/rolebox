/**
 * Offline git role-source fixtures.
 *
 * Every helper uses argv-based `git` calls against a repository created under
 * the caller's temporary directory: no network, no real provider, deterministic
 * commit timestamps. Raw tree helpers build entries with `git mktree` so tests
 * can construct git trees that a filesystem or normal `git add` would refuse
 * (symlinks, gitlinks, `..`/colon/`.git` names, case-fold duplicates, caps).
 */
import { execFileSync } from "node:child_process";
import { chmod, lstat, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { devNull, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { dump } from "js-yaml";

const FIXED_DATE = "2020-01-01T00:00:00 +0000";
const GIT_ENV: Record<string, string> = {
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : devNull,
  GIT_TERMINAL_PROMPT: "0",
  GIT_AUTHOR_NAME: "Rolebox Fixture",
  GIT_AUTHOR_EMAIL: "fixture@example.invalid",
  GIT_COMMITTER_NAME: "Rolebox Fixture",
  GIT_COMMITTER_EMAIL: "fixture@example.invalid",
  GIT_AUTHOR_DATE: FIXED_DATE,
  GIT_COMMITTER_DATE: FIXED_DATE,
};

export const gitAvailable: boolean = (() => {
  try {
    execFileSync("git", ["--version"], { stdio: "ignore", env: { ...process.env, ...GIT_ENV } });
    return true;
  } catch {
    return false;
  }
})();

export interface GitCommandOptions {
  input?: string | Buffer;
  env?: Record<string, string>;
  cwd?: string;
}

export function git(cwd: string, args: string[], options: GitCommandOptions = {}): string {
  const output = execFileSync("git", args, {
    cwd: options.cwd ?? cwd,
    env: { ...process.env, ...GIT_ENV, ...(options.env ?? {}) },
    input: options.input,
    encoding: options.input instanceof Buffer ? undefined : "utf8",
    maxBuffer: 64 * 1024 * 1024,
    stdio: ["pipe", "pipe", "pipe"],
  });
  return Buffer.isBuffer(output) ? output.toString("utf8") : String(output);
}

export type FixtureFileSpec = string | Buffer | { content: string | Buffer; executable?: boolean };

export interface GitRoleRepo {
  directory: string;
  /** Replace the given role directories and commit all current files. */
  commitRoles(roles: Record<string, Record<string, FixtureFileSpec>>, message: string): Promise<string>;
  /** Write/replace files inside one role directory without committing. */
  writeRole(roleId: string, files: Record<string, FixtureFileSpec>): Promise<void>;
  /** Add/modify/remove files inside one role directory (no directory wipe). */
  patchRole(roleId: string, files: Record<string, FixtureFileSpec | null>): Promise<void>;
  /** `git add -A && git commit` of the working tree; returns the commit id. */
  commit(message: string): string;
  head(): string;
  createBranch(name: string): void;
  checkout(branch: string): void;
  createTag(name: string): void;
  /** Remove a path from the working tree and commit the deletion. */
  deleteRole(roleId: string, message: string): Promise<string>;
  /**
   * Commit a synthetic tree containing only `roles/<roleId>` from raw entries.
   * Paths are relative to the role directory and may contain nested segments.
   */
  commitRawRole(roleId: string, entries: RawRoleEntry[], message: string): Promise<string>;
  /** Commit a synthetic tree containing only `roles/<roleId>` with no entries. */
  commitEmptyRole(roleId: string, message: string): Promise<string>;
}

export type RawRoleEntry =
  | { path: string; content: string | Buffer; mode?: "100644" | "100755" }
  | { path: string; symlink: string }
  | { path: string; gitlink: string };

interface TreeNode {
  files: Map<string, RawRoleEntry>;
  directories: Map<string, TreeNode>;
}

function emptyNode(): TreeNode {
  return { files: new Map(), directories: new Map() };
}

function insertEntry(root: TreeNode, entry: RawRoleEntry): void {
  const segments = entry.path.split("/");
  let node = root;
  for (const segment of segments.slice(0, -1)) {
    let child = node.directories.get(segment);
    if (!child) {
      child = emptyNode();
      node.directories.set(segment, child);
    }
    node = child;
  }
  node.files.set(segments.at(-1)!, entry);
}

function materializeFile(file: FixtureFileSpec): { content: string | Buffer; executable: boolean } {
  if (typeof file === "string" || Buffer.isBuffer(file)) return { content: file, executable: false };
  return { content: file.content, executable: file.executable === true };
}

export async function createGitRoleRepo(root: string, options: { directory?: string } = {}): Promise<GitRoleRepo> {
  const directory = options.directory ?? join(root, "role-source");
  await mkdir(directory, { recursive: true });
  git(directory, ["init", "-q", "-b", "main"]);
  git(directory, ["config", "user.name", "Rolebox Fixture"]);
  git(directory, ["config", "user.email", "fixture@example.invalid"]);

  const writeRole = async (roleId: string, files: Record<string, FixtureFileSpec>): Promise<void> => {
    const roleRoot = join(directory, "roles", roleId);
    await rm(roleRoot, { recursive: true, force: true });
    for (const [relativePath, spec] of Object.entries(files)) {
      const target = join(roleRoot, ...relativePath.split("/"));
      await mkdir(dirname(target), { recursive: true });
      const materialized = materializeFile(spec);
      await writeFile(target, materialized.content);
      await chmod(target, materialized.executable ? 0o755 : 0o644);
    }
    await mkdir(roleRoot, { recursive: true });
  };

  const patchRole = async (roleId: string, files: Record<string, FixtureFileSpec | null>): Promise<void> => {
    for (const [relativePath, spec] of Object.entries(files)) {
      const target = join(directory, "roles", roleId, ...relativePath.split("/"));
      if (spec === null) {
        await rm(target, { force: true });
        continue;
      }
      await mkdir(dirname(target), { recursive: true });
      const materialized = materializeFile(spec);
      await writeFile(target, materialized.content);
      await chmod(target, materialized.executable ? 0o755 : 0o644);
    }
  };

  const commit = (message: string): string => {
    git(directory, ["add", "-A"]);
    git(directory, ["commit", "-q", "--allow-empty", "-m", message]);
    return git(directory, ["rev-parse", "HEAD"]).trim();
  };

  const head = (): string => git(directory, ["rev-parse", "HEAD"]).trim();

  const blobCache = new Map<string, string>();
  const hashBlob = (content: string | Buffer): string => {
    const key = Buffer.isBuffer(content) ? `b:${content.toString("base64")}` : `s:${content}`;
    const cached = blobCache.get(key);
    if (cached !== undefined) return cached;
    const oid = git(directory, ["hash-object", "-w", "--stdin"], { input: content }).trim();
    blobCache.set(key, oid);
    return oid;
  };

  const makeTree = (entries: Array<{ mode: string; type: string; oid: string; name: string }>): string => {
    if (entries.length === 0) {
      // An empty tree object has a well-known hash; create it with mktree.
      return git(directory, ["mktree"], { input: "" }).trim();
    }
    const input = entries
      .map((entry) => `${entry.mode} ${entry.type} ${entry.oid}\t${entry.name}`)
      .join("\n") + "\n";
    return git(directory, ["mktree"], { input }).trim();
  };

  const buildTree = (node: TreeNode): string => {
    const entries: Array<{ mode: string; type: string; oid: string; name: string }> = [];
    for (const [name, file] of node.files) {
      if ("symlink" in file) {
        entries.push({ mode: "120000", type: "blob", oid: hashBlob(file.symlink), name });
      } else if ("gitlink" in file) {
        entries.push({ mode: "160000", type: "commit", oid: file.gitlink, name });
      } else {
        entries.push({
          mode: file.mode === "100755" ? "100755" : "100644",
          type: "blob",
          oid: hashBlob(file.content),
          name,
        });
      }
    }
    for (const [name, child] of node.directories) {
      entries.push({ mode: "040000", type: "tree", oid: buildTree(child), name });
    }
    return makeTree(entries);
  };

  const commitRawRole = async (roleId: string, entries: RawRoleEntry[], message: string): Promise<string> => {
    const roleNode = emptyNode();
    for (const entry of entries) insertEntry(roleNode, entry);
    const rolesTree = makeTree([{ mode: "040000", type: "tree", oid: buildTree(roleNode), name: roleId }]);
    const rootTree = makeTree([{ mode: "040000", type: "tree", oid: rolesTree, name: "roles" }]);
    const parent = (() => {
      try { return head(); } catch { return null; }
    })();
    const args = ["commit-tree", rootTree, "-m", message];
    if (parent) args.splice(2, 0, "-p", parent);
    const commitId = git(directory, args).trim();
    git(directory, ["update-ref", "refs/heads/main", commitId]);
    return commitId;
  };

  return {
    directory,
    async commitRoles(roles, message) {
      for (const [roleId, files] of Object.entries(roles)) await writeRole(roleId, files);
      return commit(message);
    },
    writeRole,
    patchRole,
    commit,
    head,
    createBranch(name) { git(directory, ["branch", name]); },
    checkout(branch) { git(directory, ["checkout", "-q", branch]); },
    createTag(name) { git(directory, ["tag", name]); },
    async deleteRole(roleId, message) {
      await rm(join(directory, "roles", roleId), { recursive: true, force: true });
      return commit(message);
    },
    commitRawRole,
    async commitEmptyRole(roleId, message) {
      const rolesTree = makeTree([{ mode: "040000", type: "tree", oid: makeTree([]), name: roleId }]);
      const rootTree = makeTree([{ mode: "040000", type: "tree", oid: rolesTree, name: "roles" }]);
      const parent = (() => {
        try { return head(); } catch { return null; }
      })();
      const args = ["commit-tree", rootTree, "-m", message];
      if (parent) args.splice(2, 0, "-p", parent);
      const commitId = git(directory, args).trim();
      git(directory, ["update-ref", "refs/heads/main", commitId]);
      return commitId;
    },
  };
}

export interface TestRoleTreeFile {
  path: string;
  bytes: Buffer;
  executable: boolean;
}

/** Read a role directory into the shared file-tree shape (regular files only). */
export async function readRoleTreeFiles(directory: string): Promise<TestRoleTreeFile[]> {
  const files: TestRoleTreeFile[] = [];
  const walk = async (relative: string): Promise<void> => {
    const entries = await readdir(join(directory, relative), { withFileTypes: true });
    for (const entry of entries.sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0))) {
      const next = relative ? `${relative}/${entry.name}` : entry.name;
      const full = join(directory, ...next.split("/"));
      const info = await lstat(full);
      if (info.isDirectory()) {
        await walk(next);
        continue;
      }
      if (!info.isFile()) throw new Error(`Fixture role tree contains a non-regular entry: ${next}`);
      files.push({ path: next, bytes: await readFile(full), executable: (info.mode & 0o111) !== 0 });
    }
  };
  await walk("");
  files.sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0));
  return files;
}

export const MINIMAL_ROLE_YAML = "name: Example\ndescription: Example role\nprompt: Work carefully.\n";

export interface SuiteFixtureOptions {
  source?: string;
  roleId?: string;
  ref?: string;
  commit?: string;
  route?: { provider: string; model: string };
  extra?: Record<string, unknown>;
}

/** Write a minimal single-target suite referencing one git role. */
export async function writeGitRoleSuite(
  directory: string,
  options: SuiteFixtureOptions = {},
): Promise<{ suiteDirectory: string; suitePath: string }> {
  const provider = options.route?.provider ?? "example-provider";
  const model = options.route?.model ?? "model-name";
  const role: Record<string, unknown> = {
    source: options.source ?? "../role-source",
    roleId: options.roleId ?? "alpha",
  };
  if (options.ref !== undefined) role.ref = options.ref;
  if (options.commit !== undefined) role.commit = options.commit;
  await mkdir(directory, { recursive: true });
  const suite: Record<string, unknown> = {
    schemaVersion: 2,
    id: "git-role-fixture",
    target: {
      host: "dsh",
      role,
      teammates: [],
      provider,
      model,
    },
    host: { plugins: [], env: [] },
    dataset: "cases.jsonl",
    run: { repetitions: 1, concurrency: 1, timeoutMs: 120_000 },
    ...(options.extra ?? {}),
  };
  await writeSuiteFile(directory, suite);
  return { suiteDirectory: directory, suitePath: join(directory, "suite.yaml") };
}

/** Write any suite mapping plus the single standard case. */
export async function writeSuiteFile(directory: string, suite: Record<string, unknown>): Promise<void> {
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, "suite.yaml"), dump(suite));
  await writeFile(join(directory, "cases.jsonl"), JSON.stringify({
    id: "one",
    prompt: "Say hello",
    assertions: [{ kind: "equals", value: "hello" }],
  }) + "\n");
}

export async function temporaryRoot(prefix = "rolebox-git-roles-"): Promise<{ root: string; cleanup: () => Promise<void> }> {
  const root = await mkdtemp(join(tmpdir(), prefix));
  return { root, cleanup: () => rm(root, { recursive: true, force: true }) };
}
