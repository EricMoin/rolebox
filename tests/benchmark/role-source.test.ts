import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { BenchmarkRoleSourceInfraError, BenchmarkSpecError } from "../../src/benchmark/errors.ts";
import {
  ROLE_TREE_MAX_FILES,
  RoleSourceResolver,
  SUITE_LOCK_FILE,
  fileTreeDigest,
  gitRoleReferenceDisplay,
  isFullGitCommit,
  isGitRoleRefValue,
  lockGitRoleReference,
  normalizeRoleSource,
  readSuiteLock,
  roleSourceFetchTarget,
  serializeSuiteLock,
  writeSuiteLock,
  type SuiteRoleLockEntry,
} from "../../src/benchmark/role-source.ts";
import { snapshotBenchmarkRole } from "../../src/benchmark/snapshot.ts";
import { collectGitRoleReferences, loadBenchmarkSuite } from "../../src/benchmark/spec.ts";
import type { BenchmarkGitRoleRef } from "../../src/benchmark/types.ts";
import {
  MINIMAL_ROLE_YAML,
  createGitRoleRepo,
  gitAvailable,
  readRoleTreeFiles,
  writeGitRoleSuite,
  writeSuiteFile,
  type GitRoleRepo,
  type RawRoleEntry,
} from "./fixtures/git-roles.ts";

const roots: string[] = [];
let root: string;
let cacheRoot: string;
let repo: GitRoleRepo;
const savedEnvironment = new Map<string, string | undefined>();

beforeEach(async () => {
  for (const name of ["ROLEBOX_OFFLINE", "ROLEBOX_BENCH_GIT_CACHE", "ROLEBOX_BENCH_GIT"]) {
    if (!savedEnvironment.has(name)) savedEnvironment.set(name, process.env[name]);
    delete process.env[name];
  }
  root = await mkdtemp(join(tmpdir(), "rolebox-git-source-"));
  roots.push(root);
  cacheRoot = join(root, "cache");
  repo = await createGitRoleRepo(root);
});

afterEach(async () => {
  for (const [name, value] of savedEnvironment) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  for (const directory of roots.splice(0)) await rm(directory, { recursive: true, force: true });
});

function alphaFiles(overrides: Record<string, string | Buffer | { content: string | Buffer; executable?: boolean }> = {}) {
  return {
    "role.yaml": "name: Alpha\ndescription: Fixture role.\nmodel: source-provider/source-model\nprompt: Work carefully.\n",
    "subagents/helper/role.yaml": "name: Helper\ndescription: Nested helper.\nmodel: source-provider/source-tier-2\nprompt: Help carefully.\n",
    "PROMPT.md": "Alpha prompt file.\n",
    "scripts/run.sh": { content: "#!/bin/sh\necho hi\n", executable: true },
    ".gitkeep": "",
    "notes/data.txt": "payload\n",
    ...overrides,
  };
}

function makeResolver(suiteDirectory: string, options: Partial<ConstructorParameters<typeof RoleSourceResolver>[0]> = {}): RoleSourceResolver {
  return new RoleSourceResolver({
    suiteDirectory,
    cacheRoot,
    gitBinary: "git",
    offline: false,
    ...options,
  });
}

async function loadSuite(suiteDirectory: string, options: { resolver?: RoleSourceResolver } = {}) {
  const resolver = options.resolver ?? makeResolver(suiteDirectory);
  try {
    return await loadBenchmarkSuite(join(suiteDirectory, "suite.yaml"), { roleSourceResolver: resolver });
  } finally {
    if (options.resolver === undefined) await resolver.dispose();
  }
}

async function lockSuite(suiteDirectory: string, reference: BenchmarkGitRoleRef, options: { offline?: boolean; cacheRoot?: string; gitBinary?: string } = {}) {
  const entry = await lockGitRoleReference({
    suiteDirectory,
    reference,
    cacheRoot: options.cacheRoot ?? cacheRoot,
    gitBinary: options.gitBinary ?? "git",
    ...(options.offline !== undefined ? { offline: options.offline } : {}),
  });
  await writeSuiteLock(suiteDirectory, { schemaVersion: 1, roles: [entry] });
  return entry;
}

let counter = 0;
function nextDirectory(label: string): string {
  counter += 1;
  return join(root, `${label}-${counter}`);
}

function baseSuite(target: Record<string, unknown>, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schemaVersion: 2,
    id: "git-role-fixture",
    target: {
      host: "dsh",
      role: target,
      teammates: [],
      provider: "example-provider",
      model: "model-name",
    },
    host: { plugins: [], env: [] },
    dataset: "cases.jsonl",
    run: { repetitions: 1, concurrency: 1, timeoutMs: 120_000 },
    ...extra,
  };
}

describe("git role source normalization", () => {
  it("canonicalizes https, ssh, scp, file and local sources without rewriting local spellings", () => {
    const cases: Array<[string, string, string, string]> = [
      ["https://GitHub.COM/EricMoin/oh-my-role.git/", "https://github.com/EricMoin/oh-my-role", "https", "https:ssh"],
      ["https://github.com:443/EricMoin/oh-my-role", "https://github.com/EricMoin/oh-my-role", "https", "https:ssh"],
      ["https://github.com:8443/org/repo", "https://github.com:8443/org/repo", "https", "https:ssh"],
      ["ssh://git@Host.Example:22/org/repo.git", "ssh://git@host.example/org/repo", "ssh", "https:ssh"],
      ["git@Host.Example:org/repo.git", "git@host.example:org/repo", "scp", "https:ssh"],
      ["file:///srv/role-repos/source.git/", "file:///srv/role-repos/source.git", "file", "file"],
      ["/opt/role-repos/source", "/opt/role-repos/source", "local", "file"],
      ["../role-source", "../role-source", "local", "file"],
    ];
    for (const [raw, canonical, kind, allowProtocol] of cases) {
      const normalized = normalizeRoleSource(raw);
      expect(normalized.raw, raw).toBe(raw);
      expect(normalized.canonical, raw).toBe(canonical);
      expect(normalized.kind, raw).toBe(kind);
      expect(normalized.allowProtocol, raw).toBe(allowProtocol);
    }
  });

  it("keeps .git in file:// and local source spellings while https/ssh/scp strip it", () => {
    const file = normalizeRoleSource("file:///srv/role-repos/source.git/");
    expect(file.canonical).toBe("file:///srv/role-repos/source.git");
    expect(file.canonical.endsWith(".git")).toBe(true);
    expect(file.kind).toBe("file");
    expect(roleSourceFetchTarget(file, join(root, "suite")).filesystemPath).toBe("/srv/role-repos/source.git");
    expect(normalizeRoleSource("file://localhost/srv/role-repos/source.git").canonical).toBe("file:///srv/role-repos/source.git");
    expect(normalizeRoleSource("/srv/role-repos/source.git").canonical).toBe("/srv/role-repos/source.git");
    expect(normalizeRoleSource("../role-repos/source.git").canonical).toBe("../role-repos/source.git");
    expect(normalizeRoleSource("https://example.invalid/org/source.git/").canonical).toBe("https://example.invalid/org/source");
    expect(normalizeRoleSource("git@example.invalid:org/source.git").canonical).toBe("git@example.invalid:org/source");
  });

  it("rejects credentials, transport helpers, plain http, option injection and malformed sources without echoing them", () => {
    const secret = "super-secret-value";
    const rejected = [
      "", "-u", "--upload-pack=evil", "ext::sh -c x", "git::https://example.invalid/a",
      "fd::3", "http://example.invalid/a", `https://alice:${secret}@example.invalid/org/repo`,
      `https://example.invalid/org/repo?token=${secret}`, `https://example.invalid/org/repo?api_key=${secret}`,
      `ssh://example.invalid/org/repo?password=${secret}`, `https://example.invalid/org/repo#frag`,
      "file://remotehost/srv/repo", "file:///srv/repo#frag", "https://example.invalid/", "https://",
      "mailto:someone@example.invalid", "relative:colon", "relative\\backslash",
      "https://example.invalid/org/repo\n", "https://example.invalid/\u0000repo",
      "https://example.invalid/\ud800repo", "x".repeat(4_097),
    ];
    for (const raw of rejected) {
      let message = "";
      try { normalizeRoleSource(raw); } catch (error) {
        expect(error, JSON.stringify(raw)).toBeInstanceOf(BenchmarkSpecError);
        message = (error as Error).message;
      }
      expect(message, JSON.stringify(raw)).toBe("Role reference source is not a supported git source");
      expect(message, JSON.stringify(raw)).not.toContain(secret);
      expect(message, JSON.stringify(raw)).not.toContain("alice");
      expect(message, JSON.stringify(raw)).not.toContain("example.invalid");
    }
  });

  it("accepts canonical sources at 4096 characters and rejects raw sources whose normalized form grows past the limit", () => {
    const prefix = "https://example.invalid/";
    const boundaryRaw = `${prefix}${"a".repeat(4_072 - 9)}中`;
    const boundaryCanonical = `${prefix}${"a".repeat(4_072 - 9)}%E4%B8%AD`;
    expect(boundaryRaw.length).toBe(4_088);
    expect(boundaryCanonical.length).toBe(4_096);
    const accepted = normalizeRoleSource(boundaryRaw);
    expect(accepted.raw).toBe(boundaryRaw);
    expect(accepted.canonical).toBe(boundaryCanonical);
    expect(accepted.canonical.length).toBe(4_096);

    const overLongRaw = `${boundaryRaw}a`;
    expect(overLongRaw.length).toBe(4_089);
    const rejected = (() => {
      try { normalizeRoleSource(overLongRaw); return null; }
      catch (error) { return error; }
    })();
    expect(rejected).toBeInstanceOf(BenchmarkSpecError);
    expect((rejected as BenchmarkSpecError).exitCode).toBe(2);
    expect((rejected as Error).message).toBe("Role reference source exceeds 4096 characters after normalization");
    expect((rejected as Error).message).not.toContain("example.invalid");
    expect((rejected as Error).message).not.toContain("中");
    expect((rejected as Error).message).not.toContain("%E4%B8%AD");
    expect((rejected as Error).message).not.toContain(overLongRaw);

    const unicodeRaw = `${prefix}${"中".repeat(1_000)}`;
    expect(unicodeRaw.length).toBe(1_024);
    expect(new URL(unicodeRaw).href.length).toBe(9_024);
    let unicodeError: unknown;
    try { normalizeRoleSource(unicodeRaw); } catch (error) { unicodeError = error; }
    expect(unicodeError).toBeInstanceOf(BenchmarkSpecError);
    expect((unicodeError as BenchmarkSpecError).exitCode).toBe(2);
    expect((unicodeError as Error).message).toBe("Role reference source exceeds 4096 characters after normalization");
    expect((unicodeError as Error).message).not.toContain("example.invalid");
    expect((unicodeError as Error).message).not.toContain("中");

    const fileRaw = `file:///${"中".repeat(500)}`;
    expect(fileRaw.length).toBe(508);
    expect(new URL(fileRaw).href.length).toBe(4_508);
    let fileError: unknown;
    try { normalizeRoleSource(fileRaw); } catch (error) { fileError = error; }
    expect(fileError).toBeInstanceOf(BenchmarkSpecError);
    expect((fileError as BenchmarkSpecError).exitCode).toBe(2);
    expect((fileError as Error).message).toBe("Role reference source exceeds 4096 characters after normalization");
    expect((fileError as Error).message).not.toContain("中");
  });

  it("rejects suite references whose canonical source exceeds 4096 characters while accepting the boundary", async () => {
    const prefix = "https://example.invalid/";
    const boundaryRaw = `${prefix}${"a".repeat(4_072 - 9)}中`;
    const boundaryCanonical = `${prefix}${"a".repeat(4_072 - 9)}%E4%B8%AD`;
    const boundarySuite = nextDirectory("suite-source-boundary");
    await writeGitRoleSuite(boundarySuite, { source: boundaryRaw, commit: "a".repeat(40) });
    const collected = await collectGitRoleReferences(boundarySuite);
    expect(collected.references).toHaveLength(1);
    expect(collected.references[0]!.source).toBe(boundaryCanonical);
    expect(collected.references[0]!.source.length).toBe(4_096);
    await expect(stat(join(boundarySuite, SUITE_LOCK_FILE))).rejects.toThrow();

    const unicodeSource = `${prefix}${"中".repeat(1_000)}`;
    const suiteDirectory = nextDirectory("suite-source-unicode");
    await writeGitRoleSuite(suiteDirectory, { source: unicodeSource, ref: "main" });
    const loadError = await loadSuite(suiteDirectory).then(() => null, (error: unknown) => error);
    expect(loadError).toBeInstanceOf(BenchmarkSpecError);
    expect((loadError as BenchmarkSpecError).exitCode).toBe(2);
    expect((loadError as Error).message).toBe("Role reference source exceeds 4096 characters after normalization");
    expect((loadError as Error).message).not.toContain("example.invalid");
    expect((loadError as Error).message).not.toContain("中");
    await expect(stat(join(suiteDirectory, SUITE_LOCK_FILE))).rejects.toThrow();

    const collectError = await collectGitRoleReferences(suiteDirectory).then(() => null, (error: unknown) => error);
    expect(collectError).toBeInstanceOf(BenchmarkSpecError);
    expect((collectError as BenchmarkSpecError).exitCode).toBe(2);
    expect((collectError as Error).message).toBe("Role reference source exceeds 4096 characters after normalization");
  });

  it("resolves local relative sources against the suite directory only at fetch time", () => {
    const suiteDirectory = join(root, "suite");
    const local = normalizeRoleSource("../role-source");
    expect(local.canonical).toBe("../role-source");
    const target = roleSourceFetchTarget(local, suiteDirectory);
    expect(target.fetch).toBe(resolve(suiteDirectory, "../role-source"));
    expect(target.filesystemPath).toBe(resolve(suiteDirectory, "../role-source"));

    const absolute = normalizeRoleSource("/opt/role-repos/source");
    expect(roleSourceFetchTarget(absolute, suiteDirectory)).toEqual({
      fetch: "/opt/role-repos/source", filesystemPath: "/opt/role-repos/source",
    });

    const file = normalizeRoleSource("file:///srv/role-repos/source");
    expect(roleSourceFetchTarget(file, suiteDirectory)).toEqual({
      fetch: "file:///srv/role-repos/source", filesystemPath: "/srv/role-repos/source",
    });

    const https = normalizeRoleSource("https://example.invalid/org/repo");
    expect(roleSourceFetchTarget(https, suiteDirectory)).toEqual({
      fetch: "https://example.invalid/org/repo", filesystemPath: null,
    });
  });

  it("accepts only safe git ref names and full lowercase commits", () => {
    for (const ref of ["main", "HEAD", "v1.2.3", "origin/feature-x", "release/2026.01", "a".repeat(40), "b".repeat(64)]) {
      expect(isGitRoleRefValue(ref), ref).toBe(true);
    }
    for (const ref of [
      "", "-main", ".hidden", "main..next", "a//b", "refs@{0}", "main/", "main.lock",
      "main.", "bad ref", "a~b", "a^b", "a:b", "a?b", "a*b", "a[b", "a\\b", "x".repeat(201), "mäin",
    ]) {
      expect(isGitRoleRefValue(ref), JSON.stringify(ref)).toBe(false);
    }
    for (const commit of ["a".repeat(40), "0123456789abcdef".repeat(4)]) expect(isFullGitCommit(commit)).toBe(true);
    for (const commit of ["", "a".repeat(39), "a".repeat(41), "A".repeat(40), `${"a".repeat(40)}\n`]) {
      expect(isFullGitCommit(commit), JSON.stringify(commit)).toBe(false);
    }
  });

  it("formats canonical display references and hashes role file trees deterministically", () => {
    const commit = "0123456789abcdef0123456789abcdef01234567";
    expect(gitRoleReferenceDisplay({ source: "x", roleId: "alpha" }, "https://example.invalid/r")).toBe("git:https://example.invalid/r#alpha");
    expect(gitRoleReferenceDisplay({ source: "x", roleId: "alpha", ref: "main" }, "s")).toBe("git:s#alpha@main");
    expect(gitRoleReferenceDisplay({ source: "x", roleId: "alpha", commit }, "s")).toBe(`git:s#alpha@${commit}`);
    expect(fileTreeDigest([])).toBe("e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
    expect(fileTreeDigest([{ path: "role.yaml", bytes: Buffer.from("a"), executable: false }]))
      .toBe("a1ddcbfa87f7829ca995060af2a92bd45d5bfb9fc31c660ac50fe0996b184677");
    const files = [
      { path: "b.sh", bytes: Buffer.from("#!/bin/sh\n"), executable: true },
      { path: "role.yaml", bytes: Buffer.from("model: x/y\n"), executable: false },
    ];
    expect(fileTreeDigest(files)).toBe("d0774789a54cbe8329f7c487134f08017d8ee169cc7378e7ce06a3730be78b7d");
    expect(fileTreeDigest([...files].reverse())).toBe(fileTreeDigest(files));
  });
});

describe("suite roles.lock.json", () => {
  it("reads a missing lock as absent and writes sorted deterministic bytes atomically", async () => {
    const suiteDirectory = nextDirectory("lock");
    await mkdir(suiteDirectory, { recursive: true });
    expect(await readSuiteLock(suiteDirectory)).toBeNull();
    const entry = (roleId: string): SuiteRoleLockEntry => ({
      roleId,
      source: "https://example.invalid/org/repo",
      ref: "main",
      commit: "a".repeat(40),
      sourceDigest: "b".repeat(64),
      files: 1,
      bytes: 2,
    });
    const lock = { schemaVersion: 1 as const, roles: [entry("zulu"), entry("alpha")] };
    const first = serializeSuiteLock(lock);
    expect(first).toBe(serializeSuiteLock({ schemaVersion: 1, roles: [...lock.roles].reverse() }));
    expect(first.indexOf('"roleId": "alpha"')).toBeLessThan(first.indexOf('"roleId": "zulu"'));
    expect(first.endsWith("\n")).toBe(true);
    await writeSuiteLock(suiteDirectory, lock);
    const bytes = await readFile(join(suiteDirectory, SUITE_LOCK_FILE), "utf8");
    expect(bytes).toBe(first);
    await new Promise<void>((resolveWrite, rejectWrite) => {
      writeSuiteLock(suiteDirectory, lock).then(() => resolveWrite(), rejectWrite);
    });
    expect(await readFile(join(suiteDirectory, SUITE_LOCK_FILE), "utf8")).toBe(first);
    expect((await readdir(suiteDirectory)).some((name) => name.startsWith(".roles.lock."))).toBe(false);
    const parsed = await readSuiteLock(suiteDirectory);
    expect(parsed?.roles.map((item) => item.roleId)).toEqual(["alpha", "zulu"]);
  });

  it("rejects malformed, non-canonical and duplicate lock entries", async () => {
    const valid: Record<string, unknown> = {
      roleId: "alpha",
      source: "https://example.invalid/org/repo",
      ref: "main",
      commit: "a".repeat(40),
      sourceDigest: "b".repeat(64),
      files: 1,
      bytes: 2,
    };
    const invalidDocuments: Array<[string, string]> = [
      ["not json", "{"],
      ["unknown top-level field", JSON.stringify({ schemaVersion: 1, roles: [], extra: true })],
      ["wrong schema version", JSON.stringify({ schemaVersion: 2, roles: [valid] })],
      ["invalid roleId", JSON.stringify({ schemaVersion: 1, roles: [{ ...valid, roleId: "../alpha" }] })],
      ["duplicate roleId", JSON.stringify({ schemaVersion: 1, roles: [valid, valid] })],
      ["invalid commit", JSON.stringify({ schemaVersion: 1, roles: [{ ...valid, commit: "abc" }] })],
      ["uppercase commit", JSON.stringify({ schemaVersion: 1, roles: [{ ...valid, commit: "A".repeat(40) }] })],
      ["invalid sourceDigest", JSON.stringify({ schemaVersion: 1, roles: [{ ...valid, sourceDigest: "b".repeat(63) }] })],
      ["negative files", JSON.stringify({ schemaVersion: 1, roles: [{ ...valid, files: -1 }] })],
      ["fractional bytes", JSON.stringify({ schemaVersion: 1, roles: [{ ...valid, bytes: 1.5 }] })],
      ["invalid ref", JSON.stringify({ schemaVersion: 1, roles: [{ ...valid, ref: "bad ref" }] })],
      ["non-canonical source", JSON.stringify({ schemaVersion: 1, roles: [{ ...valid, source: "https://example.invalid/org/repo/" }] })],
      ["credential source", JSON.stringify({ schemaVersion: 1, roles: [{ ...valid, source: "https://user:pass@example.invalid/org/repo" }] })],
      ["unknown entry field", JSON.stringify({ schemaVersion: 1, roles: [{ ...valid, extra: 1 }] })],
      ["missing entry field", JSON.stringify({ schemaVersion: 1, roles: [{ roleId: "alpha" }] })],
    ];
    for (const [label, raw] of invalidDocuments) {
      const suiteDirectory = nextDirectory("invalid-lock");
      await mkdir(suiteDirectory, { recursive: true });
      await writeFile(join(suiteDirectory, SUITE_LOCK_FILE), raw);
      let message = "";
      try { await readSuiteLock(suiteDirectory); } catch (error) {
        expect(error, label).toBeInstanceOf(BenchmarkSpecError);
        message = (error as Error).message;
      }
      expect(message, label).toMatch(/^roles\.lock\.json is invalid: /);
    }
    // A lock without the roles array is structurally valid only as an empty set.
    const emptyDirectory = nextDirectory("empty-lock");
    await mkdir(emptyDirectory, { recursive: true });
    await writeFile(join(emptyDirectory, SUITE_LOCK_FILE), JSON.stringify({ schemaVersion: 1, roles: [] }));
    expect(await readSuiteLock(emptyDirectory)).toEqual({ schemaVersion: 1, roles: [] });
  });

  it("accepts lock sources at the 4096-character canonical boundary and rejects longer canonical forms", async () => {
    const prefix = "https://example.invalid/";
    const boundaryCanonical = `${prefix}${"a".repeat(4_072 - 9)}%E4%B8%AD`;
    expect(boundaryCanonical.length).toBe(4_096);
    const directory = nextDirectory("lock-source-boundary");
    await mkdir(directory, { recursive: true });
    const entry = {
      roleId: "alpha",
      source: boundaryCanonical,
      ref: "main",
      commit: "a".repeat(40),
      sourceDigest: "b".repeat(64),
      files: 1,
      bytes: 2,
    };
    await writeFile(join(directory, SUITE_LOCK_FILE), JSON.stringify({ schemaVersion: 1, roles: [entry] }));
    const boundary = await readSuiteLock(directory);
    expect(boundary?.roles[0]!.source).toBe(boundaryCanonical);
    expect(boundary?.roles[0]!.source.length).toBe(4_096);

    const unicodeSource = `${prefix}${"中".repeat(1_000)}`;
    const rejectedSources = [
      ["canonical over limit", `${boundaryCanonical}a`],
      ["raw within limit but canonical over limit", unicodeSource],
    ] as const;
    for (const [label, source] of rejectedSources) {
      await writeFile(join(directory, SUITE_LOCK_FILE), JSON.stringify({ schemaVersion: 1, roles: [{ ...entry, source }] }));
      const error = await readSuiteLock(directory).then(() => null, (value: unknown) => value);
      expect(error, label).toBeInstanceOf(BenchmarkSpecError);
      expect((error as BenchmarkSpecError).exitCode, label).toBe(2);
      expect((error as Error).message, label).toBe("roles.lock.json is invalid: source is not a supported git source");
      expect((error as Error).message, label).not.toContain("example.invalid");
      expect((error as Error).message, label).not.toContain("中");
    }
  });

  it("reports stale lock entries even when the suite no longer contains any git role", async () => {
    const suiteDirectory = nextDirectory("suite-local-stale-lock");
    await mkdir(join(suiteDirectory, "roles", "local"), { recursive: true });
    await writeFile(join(suiteDirectory, "roles", "local", "role.yaml"), "name: Local\nprompt: Work.\n");
    await writeSuiteFile(suiteDirectory, {
      schemaVersion: 2,
      id: "local-only",
      target: { host: "dsh", role: "./roles/local", teammates: [], provider: "example-provider", model: "model-name" },
      host: { plugins: [], env: [] },
      dataset: "cases.jsonl",
      run: { repetitions: 1, concurrency: 1, timeoutMs: 120_000 },
    });
    await writeSuiteLock(suiteDirectory, {
      schemaVersion: 1,
      roles: [{
        roleId: "alpha",
        source: "https://example.invalid/org/repo",
        ref: null,
        commit: "a".repeat(40),
        sourceDigest: "b".repeat(64),
        files: 1,
        bytes: 2,
      }],
    });
    const error = await loadBenchmarkSuite(suiteDirectory).then(() => null, (value: unknown) => value);
    expect(error).toBeInstanceOf(BenchmarkSpecError);
    expect((error as Error).message).toContain("roles.lock.json is stale (unexpected entries for alpha)");
  });
});

describe.skipIf(!gitAvailable)("git role resolution", () => {
  it("locks a minimal source+roleId reference, records provenance and rewrites root and nested role.yaml", async () => {
    const commit = await repo.commitRoles({ alpha: alphaFiles() }, "alpha v1");
    const suiteDirectory = nextDirectory("suite");
    await writeGitRoleSuite(suiteDirectory, { source: "../role-source", roleId: "alpha" });
    const reference = { source: "../role-source", roleId: "alpha" } as const;

    const unlocked = await loadSuite(suiteDirectory).then(() => null, (error: unknown) => error);
    expect(unlocked).toBeInstanceOf(BenchmarkSpecError);
    expect((unlocked as Error).message).toBe('Git role "alpha" is not locked; run rolebox bench roles lock <suite>');

    const entry = await lockSuite(suiteDirectory, reference);
    expect(entry).toMatchObject({
      roleId: "alpha",
      source: "../role-source",
      ref: null,
      commit,
      files: 6,
      bytes: expect.any(Number),
    });
    expect(entry.sourceDigest).toMatch(/^[a-f0-9]{64}$/);
    const rawFiles = await readRoleTreeFiles(join(repo.directory, "roles", "alpha"));
    expect(entry.sourceDigest).toBe(fileTreeDigest(rawFiles.map((file) => ({
      path: file.path, bytes: file.bytes, executable: file.executable,
    }))));
    expect(entry.files).toBe(rawFiles.length);
    expect(entry.bytes).toBe(rawFiles.reduce((total, file) => total + file.bytes.length, 0));

    const loaded = await loadSuite(suiteDirectory);
    expect(loaded.roleOrigins).toBeDefined();
    const origin = loaded.roleOrigins!.alpha!;
    expect(origin).toMatchObject({
      kind: "git",
      source: "../role-source",
      roleId: "alpha",
      ref: null,
      commit,
      sourceDigest: entry.sourceDigest,
      modelRewrites: { route: "example-provider/model-name", files: 2, lines: 2 },
    });
    expect(loaded.roleDirectory).not.toBe(join(suiteDirectory, "roles/alpha"));
    const snapshot = await snapshotBenchmarkRole(loaded.roleDirectory);
    const rootYaml = snapshot.files.get("role.yaml")!.toString("utf8");
    expect(rootYaml).toContain("model: example-provider/model-name");
    expect(rootYaml).not.toContain("source-provider/source-model");
    expect(rootYaml).not.toContain("subagents/helper");
    expect(snapshot.files.get("subagents/helper/role.yaml")!.toString("utf8")).toContain("model: example-provider/model-name");
    expect(snapshot.files.get("subagents/helper/role.yaml")!.toString("utf8")).not.toContain("source-provider/source-tier-2");
    expect(snapshot.files.get("PROMPT.md")!.toString("utf8")).toBe("Alpha prompt file.\n");
    expect(snapshot.files.get("notes/data.txt")!.toString("utf8")).toBe("payload\n");
    expect(snapshot.files.has(".gitkeep")).toBe(true);
    expect(snapshot.executableFiles.has("scripts/run.sh")).toBe(process.platform !== "win32");

    const again = await loadSuite(suiteDirectory);
    expect(again.digest).toBe(loaded.digest);
    expect(again.roleOrigins).toEqual(loaded.roleOrigins);
    expect(await readFile(join(suiteDirectory, SUITE_LOCK_FILE), "utf8")).toBe(serializeSuiteLock({
      schemaVersion: 1, roles: [entry],
    }));
  });

  it("loads and locks a file:// source whose filesystem directory ends in .git", async () => {
    const bareLike = await createGitRoleRepo(root, { directory: join(root, "role-repo.git") });
    const commit = await bareLike.commitRoles({ alpha: alphaFiles() }, "alpha at .git directory");
    const source = pathToFileURL(join(root, "role-repo.git")).href;
    const suiteDirectory = nextDirectory("suite-file-git-suffix");
    await writeGitRoleSuite(suiteDirectory, { source, roleId: "alpha", commit });
    const entry = await lockSuite(suiteDirectory, { source, roleId: "alpha", commit });
    expect(entry.source).toBe(source);
    expect(entry.source.endsWith(".git")).toBe(true);
    const loaded = await loadSuite(suiteDirectory);
    expect(loaded.roleOrigins!.alpha!.source).toBe(source);
    expect(loaded.roleOrigins!.alpha!.modelRewrites.route).toBe("example-provider/model-name");
  });

  it("pins a branch at the locked commit across branch advances and only moves on explicit re-lock", async () => {
    const firstCommit = await repo.commitRoles({ alpha: alphaFiles() }, "alpha v1");
    repo.createBranch("develop");
    const suiteDirectory = nextDirectory("suite-branch");
    await writeGitRoleSuite(suiteDirectory, { ref: "main" });
    const entry = await lockSuite(suiteDirectory, { source: "../role-source", roleId: "alpha", ref: "main" });
    expect(entry.commit).toBe(firstCommit);
    expect(entry.ref).toBe("main");
    const before = await loadSuite(suiteDirectory, { resolver: makeResolver(suiteDirectory, { offline: true }) });
    const beforeDigest = before.digest;

    await repo.patchRole("alpha", { "role.yaml": "name: Alpha\ndescription: Fixture role.\nmodel: source-provider/source-model\nprompt: Updated prompt.\n" });
    const secondCommit = repo.commit("alpha v2");
    expect(secondCommit).not.toBe(firstCommit);

    // Offline, with no git executable at all, the locked commit still loads from cache.
    const pinned = await loadSuite(suiteDirectory, {
      resolver: makeResolver(suiteDirectory, { offline: true, gitBinary: join(root, "missing-git") }),
    });
    expect(pinned.digest).toBe(beforeDigest);
    expect(pinned.roleOrigins!.alpha!.commit).toBe(firstCommit);
    const pinnedSnapshot = await snapshotBenchmarkRole(pinned.roleDirectory);
    expect(pinnedSnapshot.files.get("role.yaml")!.toString("utf8")).toContain("Work carefully.");

    // An explicit lock of the same movable ref resolves the new commit.
    const moved = await lockSuite(suiteDirectory, { source: "../role-source", roleId: "alpha", ref: "main" });
    expect(moved.commit).toBe(secondCommit);
    expect(moved.sourceDigest).not.toBe(entry.sourceDigest);
    const after = await loadSuite(suiteDirectory);
    expect(after.roleOrigins!.alpha!.commit).toBe(secondCommit);
    expect(after.digest).not.toBe(beforeDigest);
    expect((await snapshotBenchmarkRole(after.roleDirectory)).files.get("role.yaml")!.toString("utf8"))
      .toContain("Updated prompt.");

    // Moving back to the previously locked branch state also works from the cache.
    await writeGitRoleSuite(suiteDirectory, { ref: "develop" });
    await lockSuite(suiteDirectory, { source: "../role-source", roleId: "alpha", ref: "develop" });
    const develop = await loadSuite(suiteDirectory);
    expect(develop.roleOrigins!.alpha!.ref).toBe("develop");
    expect(develop.roleOrigins!.alpha!.commit).toBe(firstCommit);
  });

  it("resolves tags and the default branch to exact commits", async () => {
    const firstCommit = await repo.commitRoles({ alpha: alphaFiles() }, "alpha v1");
    repo.createTag("v1");
    const tagged = nextDirectory("suite-tag");
    await writeGitRoleSuite(tagged, { ref: "v1" });
    const tagEntry = await lockSuite(tagged, { source: "../role-source", roleId: "alpha", ref: "v1" });
    expect(tagEntry).toMatchObject({ ref: "v1", commit: firstCommit });
    const loaded = await loadSuite(tagged);
    expect(loaded.roleOrigins!.alpha!.ref).toBe("v1");
    expect(loaded.roleOrigins!.alpha!.commit).toBe(firstCommit);
  });

  it("accepts an exact commit field or full-hex ref without a lock", async () => {
    const commit = await repo.commitRoles({ alpha: alphaFiles() }, "alpha v1");
    const commitSuite = nextDirectory("suite-commit");
    await writeGitRoleSuite(commitSuite, { commit });
    const byCommit = await loadSuite(commitSuite);
    expect(byCommit.roleOrigins!.alpha).toMatchObject({ ref: null, commit });
    expect(byCommit.roleOrigins!.alpha!.sourceDigest).toBe((await lockGitRoleReference({
      suiteDirectory: commitSuite, reference: { source: "../role-source", roleId: "alpha", commit }, cacheRoot,
    })).sourceDigest);

    const refSuite = nextDirectory("suite-hexref");
    await writeGitRoleSuite(refSuite, { ref: commit });
    const byRef = await loadSuite(refSuite);
    expect(byRef.roleOrigins!.alpha).toMatchObject({ ref: commit, commit });
    expect(byRef.digest).not.toBe(byCommit.digest);

    const missingSuite = nextDirectory("suite-missing-commit");
    const missingCommit = "0".repeat(40);
    await writeGitRoleSuite(missingSuite, { commit: missingCommit });
    const missing = await loadSuite(missingSuite).then(() => null, (error: unknown) => error);
    expect(missing).toBeInstanceOf(BenchmarkSpecError);
    expect((missing as Error).message).toBe(`Role "alpha" was not found in ../role-source at ${missingCommit}`);
  });

  it("rejects stale, extra and missing lock entries with actionable messages", async () => {
    const commit = await repo.commitRoles({ alpha: alphaFiles() }, "alpha v1");
    repo.createBranch("other");
    const suiteDirectory = nextDirectory("suite-stale");
    await writeGitRoleSuite(suiteDirectory, { ref: "main" });
    const entry = await lockSuite(suiteDirectory, { source: "../role-source", roleId: "alpha", ref: "main" });

    const staleRefSuite = nextDirectory("suite-stale-ref");
    await writeGitRoleSuite(staleRefSuite, { ref: "other" });
    await writeSuiteLock(staleRefSuite, { schemaVersion: 1, roles: [entry] });
    const staleRef = await loadSuite(staleRefSuite, { resolver: makeResolver(staleRefSuite, { offline: true }) })
      .then(() => null, (error: unknown) => error);
    expect(staleRef).toBeInstanceOf(BenchmarkSpecError);
    expect((staleRef as Error).message).toBe('roles.lock.json is stale (role "alpha" ref differs); run rolebox bench roles lock <suite>');

    const staleSourceSuite = nextDirectory("suite-stale-source");
    await writeGitRoleSuite(staleSourceSuite, { source: "../other-source", roleId: "alpha", ref: "main" });
    await writeSuiteLock(staleSourceSuite, { schemaVersion: 1, roles: [entry] });
    const staleSource = await loadSuite(staleSourceSuite, { resolver: makeResolver(staleSourceSuite, { offline: true }) })
      .then(() => null, (error: unknown) => error);
    expect(staleSource).toBeInstanceOf(BenchmarkSpecError);
    expect((staleSource as Error).message).toBe('roles.lock.json is stale (role "alpha" source differs); run rolebox bench roles lock <suite>');

    const extraSuite = nextDirectory("suite-extra");
    await writeGitRoleSuite(extraSuite, { ref: "main" });
    await writeSuiteLock(extraSuite, {
      schemaVersion: 1,
      roles: [
        entry,
        { ...entry, roleId: "beta", sourceDigest: "c".repeat(64) },
      ],
    });
    const extra = await loadSuite(extraSuite, { resolver: makeResolver(extraSuite, { offline: true }) })
      .then(() => null, (error: unknown) => error);
    expect(extra).toBeInstanceOf(BenchmarkSpecError);
    expect((extra as Error).message).toContain("roles.lock.json is stale");
    expect((extra as Error).message).toContain("unexpected entries for beta");
    expect((extra as Error).message).toContain("run rolebox bench roles lock <suite>");

    // A lock file that exists but lacks the only movable entry fails as unlocked.
    const missingLockSuite = nextDirectory("suite-missing-lock-entry");
    await writeGitRoleSuite(missingLockSuite, { ref: "main" });
    await writeSuiteLock(missingLockSuite, {
      schemaVersion: 1,
      roles: [{ ...entry, roleId: "gamma", sourceDigest: "d".repeat(64) }],
    });
    const missingEntry = await loadSuite(missingLockSuite, { resolver: makeResolver(missingLockSuite, { offline: true }) })
      .then(() => null, (error: unknown) => error);
    expect(missingEntry).toBeInstanceOf(BenchmarkSpecError);
    expect((missingEntry as Error).message).toBe('Git role "alpha" is not locked; run rolebox bench roles lock <suite>');

    // An exact-commit reference with a lock that lacks its entry is a stale set.
    const exactSuite = nextDirectory("suite-exact-stale-set");
    await writeGitRoleSuite(exactSuite, { commit });
    await writeSuiteLock(exactSuite, {
      schemaVersion: 1,
      roles: [{ ...entry, roleId: "beta", ref: null, sourceDigest: "e".repeat(64) }],
    });
    const exactStale = await loadSuite(exactSuite)
      .then(() => null, (error: unknown) => error);
    expect(exactStale).toBeInstanceOf(BenchmarkSpecError);
    expect((exactStale as Error).message).toContain("missing entries for alpha");
    expect((exactStale as Error).message).toContain("unexpected entries for beta");

    // A lock commit that disagrees with an inline exact commit is stale.
    const commitStaleSuite = nextDirectory("suite-commit-stale");
    const otherCommit = await repo.commitRoles({ beta: { "role.yaml": MINIMAL_ROLE_YAML } }, "beta v1");
    await writeGitRoleSuite(commitStaleSuite, { commit: otherCommit });
    await writeSuiteLock(commitStaleSuite, { schemaVersion: 1, roles: [{ ...entry, ref: null }] });
    const commitStale = await loadSuite(commitStaleSuite, { resolver: makeResolver(commitStaleSuite, { offline: true }) })
      .then(() => null, (error: unknown) => error);
    expect(commitStale).toBeInstanceOf(BenchmarkSpecError);
    expect((commitStale as Error).message).toBe('roles.lock.json is stale (role "alpha" commit differs); run rolebox bench roles lock <suite>');
  });

  it("reports invalid lock JSON before resolving a locked role", async () => {
    const suiteDirectory = nextDirectory("suite-invalid-lock");
    await repo.commitRoles({ alpha: alphaFiles() }, "alpha v1");
    await writeGitRoleSuite(suiteDirectory, { ref: "main" });
    await writeFile(join(suiteDirectory, SUITE_LOCK_FILE), "{");
    const error = await loadSuite(suiteDirectory).then(() => null, (value: unknown) => value);
    expect(error).toBeInstanceOf(BenchmarkSpecError);
    expect((error as Error).message).toBe("roles.lock.json is invalid: not valid JSON");
  });

  it("marks configuration errors with the default exit 2 and verification failures with exit 1", async () => {
    const commit = await repo.commitRoles({ alpha: alphaFiles() }, "alpha exit codes");

    const invalidSuite = nextDirectory("suite-exit-invalid-lock");
    await writeGitRoleSuite(invalidSuite, { ref: "main" });
    await writeFile(join(invalidSuite, SUITE_LOCK_FILE), "{");
    const invalidLock = await loadSuite(invalidSuite, { resolver: makeResolver(invalidSuite, { offline: true }) })
      .then(() => null, (error: unknown) => error);
    expect(invalidLock).toBeInstanceOf(BenchmarkSpecError);
    expect((invalidLock as BenchmarkSpecError).exitCode).toBe(2);

    const staleSuite = nextDirectory("suite-exit-stale-lock");
    await writeGitRoleSuite(staleSuite, { ref: "main" });
    await writeSuiteLock(staleSuite, { schemaVersion: 1, roles: [] });
    const staleLock = await loadSuite(staleSuite, { resolver: makeResolver(staleSuite, { offline: true }) })
      .then(() => null, (error: unknown) => error);
    expect(staleLock).toBeInstanceOf(BenchmarkSpecError);
    expect((staleLock as BenchmarkSpecError).exitCode).toBe(1);

    const digestSuite = nextDirectory("suite-exit-digest");
    await writeGitRoleSuite(digestSuite, { commit });
    const digestEntry = await lockGitRoleReference({
      suiteDirectory: digestSuite,
      reference: { source: "../role-source", roleId: "alpha", commit },
      cacheRoot,
    });
    await writeSuiteLock(digestSuite, {
      schemaVersion: 1,
      roles: [{ ...digestEntry, sourceDigest: "0".repeat(64) }],
    });
    const digestError = await loadSuite(digestSuite, { resolver: makeResolver(digestSuite, { offline: true }) })
      .then(() => null, (error: unknown) => error);
    expect(digestError).toBeInstanceOf(BenchmarkSpecError);
    expect((digestError as BenchmarkSpecError).exitCode).toBe(1);
    expect(new BenchmarkSpecError("configuration failure").exitCode).toBe(2);
  });
});

describe.skipIf(!gitAvailable)("git role cache and offline behavior", () => {
  async function prewarm(commit: string): Promise<{ suiteDirectory: string; digest: string }> {
    const suiteDirectory = nextDirectory("suite-cache");
    await writeGitRoleSuite(suiteDirectory, { commit });
    const loaded = await loadSuite(suiteDirectory);
    return { suiteDirectory, digest: loaded.digest };
  }

  it("serves a cached commit offline with no git binary after the source disappears", async () => {
    const commit = await repo.commitRoles({ alpha: alphaFiles() }, "alpha v1");
    const { digest } = await prewarm(commit);
    expect((await readdir(join(cacheRoot, "tmp"))).filter((name) => name.startsWith("repo-"))).toEqual([]);
    expect((await readdir(join(cacheRoot, "resolved"))).length).toBe(1);
    expect((await readdir(join(cacheRoot, "effective"))).length).toBe(1);
    await rm(repo.directory, { recursive: true, force: true });
    const suiteDirectory = nextDirectory("suite-cache-offline");
    await writeGitRoleSuite(suiteDirectory, { commit });
    const resolver = makeResolver(suiteDirectory, { offline: true, gitBinary: join(root, "missing-git") });
    const loaded = await loadBenchmarkSuite(join(suiteDirectory, "suite.yaml"), { roleSourceResolver: resolver });
    expect(loaded.digest).toBe(digest);
    expect(loaded.roleOrigins!.alpha!.commit).toBe(commit);
    const snapshot = await snapshotBenchmarkRole(loaded.roleDirectory);
    expect(snapshot.files.get("role.yaml")!.toString("utf8")).toContain("model: example-provider/model-name");
    await resolver.dispose();
  });

  it("distinguishes offline cache misses, corrupted raw trees and repairable cache state", async () => {
    const commit = await repo.commitRoles({ alpha: alphaFiles() }, "alpha v1");
    const suiteDirectory = nextDirectory("suite-cache-miss");
    await writeGitRoleSuite(suiteDirectory, { commit });

    const emptyCache = join(root, "empty-cache");
    const missResolver = makeResolver(suiteDirectory, { offline: true, cacheRoot: emptyCache });
    const miss = await loadBenchmarkSuite(join(suiteDirectory, "suite.yaml"), { roleSourceResolver: missResolver })
      .then(() => null, (error: unknown) => error);
    expect(miss).toBeInstanceOf(BenchmarkRoleSourceInfraError);
    expect((miss as Error).message).toBe('Role "alpha" is not cached and ROLEBOX_OFFLINE is set');
    await expect(stat(emptyCache)).rejects.toThrow();

    const { digest } = await prewarm(commit);
    const rawTrees = await readdir(join(cacheRoot, "trees"));
    expect(rawTrees).toHaveLength(1);
    const treeDirectory = join(cacheRoot, "trees", rawTrees[0]!);
    await writeFile(join(treeDirectory, "role.yaml"), "corrupted\n");
    const corruptOffline = await loadSuite(suiteDirectory, { resolver: makeResolver(suiteDirectory, { offline: true }) })
      .then(() => null, (error: unknown) => error);
    expect(corruptOffline).toBeInstanceOf(BenchmarkRoleSourceInfraError);
    expect((corruptOffline as Error).message).toBe('Cached role tree for "alpha" is corrupt and cannot be repaired offline');

    // Online, the corrupted raw tree is detected and republished from git.
    const repaired = await loadSuite(suiteDirectory);
    expect(repaired.digest).toBe(digest);
    const repairedSnapshot = await snapshotBenchmarkRole(repaired.roleDirectory);
    expect(repairedSnapshot.files.get("role.yaml")!.toString("utf8")).toContain("model: example-provider/model-name");
    const offlineAgain = await loadSuite(suiteDirectory, { resolver: makeResolver(suiteDirectory, { offline: true }) });
    expect(offlineAgain.digest).toBe(digest);
  });

  it("rebuilds a corrupted effective tree from the intact raw cache offline", async () => {
    const commit = await repo.commitRoles({ alpha: alphaFiles() }, "alpha v1");
    const { digest } = await prewarm(commit);
    const effectiveRoots = await readdir(join(cacheRoot, "effective"));
    expect(effectiveRoots).toHaveLength(1);
    const effectiveRole = join(cacheRoot, "effective", effectiveRoots[0]!, "alpha");
    await writeFile(join(effectiveRole, "role.yaml"), "name: Tampered\n");
    await rm(join(effectiveRole, "PROMPT.md"));
    const suiteDirectory = nextDirectory("suite-effective");
    await writeGitRoleSuite(suiteDirectory, { commit });
    const resolver = makeResolver(suiteDirectory, { offline: true });
    const loaded = await loadBenchmarkSuite(join(suiteDirectory, "suite.yaml"), { roleSourceResolver: resolver });
    expect(loaded.digest).toBe(digest);
    const snapshot = await snapshotBenchmarkRole(loaded.roleDirectory);
    expect(snapshot.files.get("role.yaml")!.toString("utf8")).toContain("model: example-provider/model-name");
    expect(snapshot.files.get("PROMPT.md")!.toString("utf8")).toBe("Alpha prompt file.\n");
    await resolver.dispose();
  });

  it("supports a read-only cache mode that materializes effective trees only in a disposable directory", async () => {
    const commit = await repo.commitRoles({ alpha: alphaFiles() }, "alpha v1");
    const { digest } = await prewarm(commit);
    const effectiveRoots = await readdir(join(cacheRoot, "effective"));
    await rm(join(cacheRoot, "effective", effectiveRoots[0]!), { recursive: true, force: true });
    const suiteDirectory = nextDirectory("suite-readonly");
    await writeGitRoleSuite(suiteDirectory, { commit });
    const materializeRoot = join(root, "materialized");
    const resolver = makeResolver(suiteDirectory, { offline: true, readOnlyCache: true, materializeRoot });
    const loaded = await loadBenchmarkSuite(join(suiteDirectory, "suite.yaml"), { roleSourceResolver: resolver });
    expect(loaded.digest).toBe(digest);
    expect(loaded.roleDirectory.startsWith(materializeRoot)).toBe(true);
    expect((await readdir(join(cacheRoot, "effective"))).length).toBe(0);
    expect(await stat(loaded.roleDirectory).then((info) => info.isDirectory())).toBe(true);
    await resolver.dispose();
    expect(await stat(loaded.roleDirectory).then(() => true, () => false)).toBe(false);
    expect(await stat(join(materializeRoot, "rolebox-roles-never")).then(() => true, () => false)).toBe(false);
  });

  it("reports unavailable cache roots and missing or non-git sources as infrastructure failures", async () => {
    const commit = await repo.commitRoles({ alpha: alphaFiles() }, "alpha v1");
    const suiteDirectory = nextDirectory("suite-cache-broken");
    await writeGitRoleSuite(suiteDirectory, { commit });
    const blocker = join(root, "not-a-directory");
    await writeFile(blocker, "file");
    const brokenResolver = makeResolver(suiteDirectory, { cacheRoot: join(blocker, "cache") });
    const broken = await loadBenchmarkSuite(join(suiteDirectory, "suite.yaml"), { roleSourceResolver: brokenResolver })
      .then(() => null, (error: unknown) => error);
    expect(broken).toBeInstanceOf(BenchmarkRoleSourceInfraError);
    expect((broken as Error).message).toBe("Git role cache is unavailable");

    const missingGitResolver = makeResolver(suiteDirectory, { cacheRoot: join(root, "fresh-cache"), gitBinary: join(root, "missing-git") });
    const missingGit = await loadBenchmarkSuite(join(suiteDirectory, "suite.yaml"), { roleSourceResolver: missingGitResolver })
      .then(() => null, (error: unknown) => error);
    expect(missingGit).toBeInstanceOf(BenchmarkRoleSourceInfraError);
    expect((missingGit as Error).message).toBe("Git is required to resolve git role sources but could not be started");

    const missingSourceSuite = nextDirectory("suite-missing-source");
    await writeGitRoleSuite(missingSourceSuite, { source: "../missing-repo", commit });
    const missingSource = await loadSuite(missingSourceSuite)
      .then(() => null, (error: unknown) => error);
    expect(missingSource).toBeInstanceOf(BenchmarkRoleSourceInfraError);
    expect((missingSource as Error).message).toBe('Git role source "../missing-repo" is not an accessible repository');

    const plainDirectory = join(root, "plain-directory");
    await mkdir(plainDirectory);
    const plainSuite = nextDirectory("suite-plain-directory");
    await writeGitRoleSuite(plainSuite, { source: "../plain-directory", commit });
    const plain = await loadSuite(plainSuite).then(() => null, (error: unknown) => error);
    expect(plain).toBeInstanceOf(BenchmarkRoleSourceInfraError);
    expect((plain as Error).message).toBe('Git role source "../plain-directory" is not an accessible repository');

    const missingFileUrl = pathToFileURL(join(root, "missing-file-repo")).href;
    const fileUrlSuite = nextDirectory("suite-file-url");
    await writeGitRoleSuite(fileUrlSuite, { source: missingFileUrl, commit });
    const fileUrl = await loadSuite(fileUrlSuite).then(() => null, (error: unknown) => error);
    expect(fileUrl).toBeInstanceOf(BenchmarkRoleSourceInfraError);
    expect((fileUrl as Error).message).toBe(`Git role source "${missingFileUrl}" is not an accessible repository`);

    const notRepositorySuite = nextDirectory("suite-not-repo");
    await writeGitRoleSuite(notRepositorySuite, { source: "../plain-directory", commit });
    const lockFailure = await lockGitRoleReference({
      suiteDirectory: notRepositorySuite,
      reference: { source: "../plain-directory", roleId: "alpha", ref: "main" },
      cacheRoot,
    }).then(() => null, (error: unknown) => error);
    expect(lockFailure).toBeInstanceOf(BenchmarkRoleSourceInfraError);
  });

  it("validates the locked source digest and treats mismatches as invalid content", async () => {
    const commit = await repo.commitRoles({ alpha: alphaFiles() }, "alpha v1");
    const suiteDirectory = nextDirectory("suite-digest-mismatch");
    await writeGitRoleSuite(suiteDirectory, { commit });
    const base = await lockGitRoleReference({
      suiteDirectory, reference: { source: "../role-source", roleId: "alpha", commit }, cacheRoot,
    });
    await writeSuiteLock(suiteDirectory, {
      schemaVersion: 1,
      roles: [{ ...base, sourceDigest: "0".repeat(64) }],
    });
    // Cached source tree disagrees with the lock.
    const cachedMismatch = await loadSuite(suiteDirectory, { resolver: makeResolver(suiteDirectory, { offline: true }) })
      .then(() => null, (error: unknown) => error);
    expect(cachedMismatch).toBeInstanceOf(BenchmarkSpecError);
    expect((cachedMismatch as Error).message)
      .toBe('Role "alpha" content digest does not match roles.lock.json; run rolebox bench roles lock <suite>');

    // A fresh fetch of the exact commit also disagrees with the lock.
    const freshCache = join(root, "fresh-digest-cache");
    const fetchedMismatch = await loadSuite(suiteDirectory, { resolver: makeResolver(suiteDirectory, { cacheRoot: freshCache }) })
      .then(() => null, (error: unknown) => error);
    expect(fetchedMismatch).toBeInstanceOf(BenchmarkSpecError);
    expect((fetchedMismatch as Error).message)
      .toBe('Role "alpha" content digest does not match roles.lock.json; run rolebox bench roles lock <suite>');
  });

  it("rejects a cache tree whose resolved metadata does not match its content", async () => {
    const commit = await repo.commitRoles({ alpha: alphaFiles() }, "alpha v1");
    const suiteDirectory = nextDirectory("suite-meta");
    await writeGitRoleSuite(suiteDirectory, { commit });
    await loadSuite(suiteDirectory);
    const resolvedFiles = await readdir(join(cacheRoot, "resolved"));
    expect(resolvedFiles).toHaveLength(1);
    const metaPath = join(cacheRoot, "resolved", resolvedFiles[0]!);
    const meta = JSON.parse(await readFile(metaPath, "utf8")) as Record<string, unknown>;
    await writeFile(metaPath, JSON.stringify({ ...meta, bytes: Number(meta.bytes) + 1 }));
    const offline = await loadSuite(suiteDirectory, { resolver: makeResolver(suiteDirectory, { offline: true }) })
      .then(() => null, (error: unknown) => error);
    expect(offline).toBeInstanceOf(BenchmarkRoleSourceInfraError);
    expect((offline as Error).message).toBe('Cached role tree for "alpha" is corrupt and cannot be repaired offline');
    const repaired = await loadSuite(suiteDirectory);
    expect(repaired.roleOrigins!.alpha!.commit).toBe(commit);
  });
});

describe.skipIf(!gitAvailable)("git role source safety", () => {
  let suiteCounter = 0;
  async function rawSuite(entries: RawRoleEntry[], roleId = "alpha"): Promise<string> {
    const commit = await repo.commitRawRole(roleId, entries, `raw ${++suiteCounter}`);
    const suiteDirectory = nextDirectory("raw-suite");
    await writeGitRoleSuite(suiteDirectory, { roleId, commit });
    return suiteDirectory;
  }
  async function rawFailure(entries: RawRoleEntry[], pattern: RegExp | string): Promise<string> {
    const suiteDirectory = await rawSuite(entries);
    const error = await loadSuite(suiteDirectory).then(() => null, (value: unknown) => value);
    expect(error).toBeInstanceOf(BenchmarkSpecError);
    const message = (error as Error).message;
    if (typeof pattern === "string") expect(message).toContain(pattern);
    else expect(message).toMatch(pattern);
    return message;
  }
  const roleYaml: RawRoleEntry = {
    path: "role.yaml",
    content: "name: Alpha\ndescription: Raw role.\nmodel: source-provider/source-model\nprompt: Work carefully.\n",
  };

  it("rejects symlinks, submodules and empty or incomplete role trees", async () => {
    await rawFailure([roleYaml, { path: "link", symlink: "../outside" }], 'Role "alpha" contains an unsupported entry (symlink)');
    const head = repo.head();
    await rawFailure([roleYaml, { path: "sub", gitlink: head }], 'Role "alpha" contains an unsupported entry (submodule)');
    await rawFailure([{ path: "PROMPT.md", content: "prompt" }], 'Role "alpha" was not found in ../role-source at ');
    const emptyCommit = await repo.commitEmptyRole("alpha", "empty role");
    const emptySuite = nextDirectory("suite-empty-role");
    await writeGitRoleSuite(emptySuite, { commit: emptyCommit });
    const empty = await loadSuite(emptySuite).then(() => null, (error: unknown) => error);
    expect(empty).toBeInstanceOf(BenchmarkSpecError);
    expect((empty as Error).message).toBe(`Role "alpha" was not found in ../role-source at ${emptyCommit}`);

    const missingSuite = nextDirectory("suite-missing-role");
    await writeGitRoleSuite(missingSuite, { roleId: "missing", commit: repo.head() });
    const missing = await loadSuite(missingSuite).then(() => null, (error: unknown) => error);
    expect(missing).toBeInstanceOf(BenchmarkSpecError);
    expect((missing as Error).message).toBe(`Role "missing" was not found in ../role-source at ${repo.head()}`);
  });

  it("rejects forbidden directory names, traversal segments, colon paths and case-fold duplicates", async () => {
    await rawFailure([roleYaml, { path: ".git", content: "x" }], 'Role "alpha" contains an unsupported entry (path)');
    await rawFailure([roleYaml, { path: "node_modules/pkg/index.js", content: "x" }], 'Role "alpha" contains an unsupported entry (path)');
    await rawFailure([roleYaml, { path: ".rolebox/config.json", content: "x" }], 'Role "alpha" contains an unsupported entry (path)');
    await rawFailure([roleYaml, { path: "..", content: "x" }], 'Role "alpha" contains an unsupported entry (path)');
    await rawFailure([roleYaml, { path: "../escape.txt", content: "x" }], 'Role "alpha" contains an unsupported entry (path)');
    await rawFailure([roleYaml, { path: "a:b", content: "x" }], 'Role "alpha" contains an unsupported entry (path)');
    await rawFailure([roleYaml, { path: "A.txt", content: "x" }, { path: "a.txt", content: "y" }], 'Role "alpha" contains an unsupported entry (path)');
    await rawFailure([roleYaml, { path: "nested/.git/config", content: "x" }], 'Role "alpha" contains an unsupported entry (path)');
  });

  it("enforces file count and total size caps before reading blobs", async () => {
    const files: RawRoleEntry[] = [roleYaml];
    for (let index = 0; index < ROLE_TREE_MAX_FILES; index += 1) {
      files.push({ path: `f${String(index).padStart(4, "0")}.txt`, content: "x" });
    }
    const countMessage = await rawFailure(files, 'Role "alpha" contains an unsupported entry (file count)');
    expect(countMessage).not.toContain("x");

    const large = Buffer.alloc(16 * 1024 * 1024 + 1, 0x61);
    const sizeMessage = await rawFailure([roleYaml, { path: "big.bin", content: large }], 'Role "alpha" contains an unsupported entry (size)');
    expect(sizeMessage).not.toContain("aaaa");
  });

  it("never checks out the repository or runs source hooks", async () => {
    const commit = await repo.commitRoles({ alpha: alphaFiles() }, "alpha v1");
    const marker = join(root, "hook-marker");
    const hook = join(repo.directory, ".git", "hooks", "post-checkout");
    await writeFile(hook, `#!/bin/sh\necho invoked > ${JSON.stringify(marker)}\n`);
    await chmod(hook, 0o755);
    const suiteDirectory = nextDirectory("suite-hooks");
    await writeGitRoleSuite(suiteDirectory, { commit });
    const loaded = await loadSuite(suiteDirectory);
    expect(await stat(marker).then(() => true, () => false)).toBe(false);
    const cacheEntries = await readdir(join(cacheRoot, "trees"));
    expect(cacheEntries).toHaveLength(1);
    const treeFiles = await readRoleTreeFiles(join(cacheRoot, "trees", cacheEntries[0]!));
    expect(treeFiles.map((file) => file.path).sort()).toEqual([
      ".gitkeep", "PROMPT.md", "notes/data.txt", "role.yaml", "scripts/run.sh", "subagents/helper/role.yaml",
    ]);
    expect(loaded.roleOrigins!.alpha!.commit).toBe(commit);
  });

  it("does not select a similarly-named role directory", async () => {
    const commit = await repo.commitRoles({ alpha2: alphaFiles() }, "alpha2 only");
    const suiteDirectory = nextDirectory("suite-alpha2");
    await writeGitRoleSuite(suiteDirectory, { roleId: "alpha", commit });
    const error = await loadSuite(suiteDirectory).then(() => null, (value: unknown) => value);
    expect(error).toBeInstanceOf(BenchmarkSpecError);
    expect((error as Error).message).toBe(`Role "alpha" was not found in ../role-source at ${commit}`);
  });
});

describe.skipIf(!gitAvailable)("git role reference schema validation", () => {
  it("rejects invalid roleId, ref/commit combinations and unknown reference fields as invalid suites", async () => {
    const invalidRoles: Array<Record<string, unknown>> = [
      { source: "../role-source", roleId: "../alpha" },
      { source: "../role-source", roleId: "a/b" },
      { source: "../role-source", roleId: "--bad" },
      { source: "../role-source", roleId: ".hidden" },
      { source: "../role-source", roleId: "alpha--child" },
      { source: "../role-source", roleId: "" },
      { source: "../role-source", roleId: "alpha", ref: "main", commit: "a".repeat(40) },
      { source: "../role-source", roleId: "alpha", ref: "main..next" },
      { source: "../role-source", roleId: "alpha", commit: "abc" },
      { source: "../role-source", roleId: "alpha", unknown: true },
      { source: "-u", roleId: "alpha" },
      { source: "../role-source\n", roleId: "alpha" },
      { source: "../role-source", roleId: "alpha", ref: "x".repeat(201) },
    ];
    for (const role of invalidRoles) {
      const suiteDirectory = nextDirectory("suite-schema");
      await writeSuiteFile(suiteDirectory, baseSuite(role));
      const error = await loadBenchmarkSuite(suiteDirectory).then(() => null, (value: unknown) => value);
      expect(error, JSON.stringify(role)).toBeInstanceOf(BenchmarkSpecError);
      expect((error as Error).message, JSON.stringify(role)).toMatch(/invalid or unsupported fields/);
    }
  });

  it("rejects dangerous source spellings without echoing credentials", async () => {
    const secretSource = "https://alice:supersecret@example.invalid/org/role-repo";
    const cases = [
      ["ext::sh -c id", "Role reference source is not a supported git source"],
      ["git::https://example.invalid/org/role-repo", "Role reference source is not a supported git source"],
      ["http://example.invalid/org/role-repo", "Role reference source is not a supported git source"],
      [secretSource, "Role reference source is not a supported git source"],
      ["file://remotehost/srv/role-repo", "Role reference source is not a supported git source"],
    ] as const;
    for (const [source, message] of cases) {
      const suiteDirectory = nextDirectory("suite-source");
      await writeSuiteFile(suiteDirectory, baseSuite({ source, roleId: "alpha", commit: "a".repeat(40) }));
      const error = await loadBenchmarkSuite(suiteDirectory).then(() => null, (value: unknown) => value);
      expect(error, source).toBeInstanceOf(BenchmarkSpecError);
      expect((error as Error).message, source).toBe(message);
      expect((error as Error).message, source).not.toContain("supersecret");
      expect((error as Error).message, source).not.toContain("alice");
    }
  });
});

describe.skipIf(!gitAvailable)("lock resolution offline rules", () => {
  it("refuses to resolve movable refs offline but reuses cached or locked exact commits", async () => {
    const commit = await repo.commitRoles({ alpha: alphaFiles() }, "alpha v1");
    const suiteDirectory = nextDirectory("suite-lock-offline");
    await writeGitRoleSuite(suiteDirectory, { ref: "main" });
    const movable = await lockGitRoleReference({
      suiteDirectory,
      reference: { source: "../role-source", roleId: "alpha", ref: "main" },
      cacheRoot,
      offline: true,
    }).then(() => null, (error: unknown) => error);
    expect(movable).toBeInstanceOf(BenchmarkRoleSourceInfraError);
    expect((movable as Error).message).toBe('Offline: cannot resolve ref "main" for role "alpha"');

    const missing = await lockGitRoleReference({
      suiteDirectory,
      reference: { source: "../role-source", roleId: "alpha", commit },
      cacheRoot: join(root, "empty-offline-cache"),
      offline: true,
    }).then(() => null, (error: unknown) => error);
    expect(missing).toBeInstanceOf(BenchmarkRoleSourceInfraError);
    expect((missing as Error).message).toBe(`Offline: role "alpha" is not cached at commit ${commit}`);

    const online = await lockGitRoleReference({
      suiteDirectory,
      reference: { source: "../role-source", roleId: "alpha", commit },
      cacheRoot,
    });
    expect(online.commit).toBe(commit);
    const offlineCached = await lockGitRoleReference({
      suiteDirectory,
      reference: { source: "../role-source", roleId: "alpha", commit },
      cacheRoot,
      offline: true,
      gitBinary: join(root, "missing-git"),
    });
    expect(offlineCached).toEqual(online);
    const fromExisting = await lockGitRoleReference({
      suiteDirectory,
      reference: { source: "../role-source", roleId: "alpha", commit },
      cacheRoot: join(root, "another-empty-cache"),
      offline: true,
      existingEntry: online,
    });
    expect(fromExisting).toEqual(online);
  });

  it("does not resolve a nonexistent branch or tag as an exact commit", async () => {
    await repo.commitRoles({ alpha: alphaFiles() }, "alpha v1");
    const suiteDirectory = nextDirectory("suite-lock-missing-ref");
    const failure = await lockGitRoleReference({
      suiteDirectory,
      reference: { source: "../role-source", roleId: "alpha", ref: "does-not-exist" },
      cacheRoot,
    }).then(() => null, (error: unknown) => error);
    expect(failure).toBeInstanceOf(BenchmarkRoleSourceInfraError);
    expect((failure as Error).message).toMatch(/could not be fetched|not an accessible repository/);
  });
});
