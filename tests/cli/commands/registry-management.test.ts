import { describe, it, expect } from "vitest";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { dump, load } from "js-yaml";
import { isolatedCliEnv, runRoleboxCliAsync } from "../../helpers/cli-process.ts";
import { serve } from "../../helpers/http-server.ts";

interface ManifestFixture {
  name: string;
  description: string;
  roles: Record<string, { version: string; description: string; tags: string[] }>;
}

const MANIFESTS: Record<string, ManifestFixture> = {
  "/one/registry.yaml": {
    name: "one",
    description: "One registry",
    roles: {
      "one-role": { version: "1.0.0", description: "One role", tags: ["one"] },
    },
  },
  "/two/registry.yaml": {
    name: "two",
    description: "Two registry",
    roles: {
      "two-role": { version: "2.0.0", description: "Two role", tags: ["two"] },
    },
  },
  "/moved/registry.yaml": {
    name: "renamed",
    description: "Moved registry",
    roles: {
      "moved-role": { version: "3.0.0", description: "Moved role", tags: ["moved"] },
    },
  },
};

async function startRegistryServer() {
  const requests: string[] = [];
  const server = await serve((request) => {
    const url = new URL(request.url);
    requests.push(url.pathname);
    const manifest = MANIFESTS[url.pathname];
    if (!manifest) return new Response("Not Found", { status: 404 });
    return new Response(
      dump({ ...manifest, url: `http://127.0.0.1${url.pathname}` }),
      { status: 200, headers: { "content-type": "text/yaml" } },
    );
  });
  return { server, requests };
}

function setupRoot() {
  const root = mkdtempSync(join(tmpdir(), "rolebox-registry-mgmt-"));
  const configDir = join(root, "config");
  mkdirSync(configDir, { recursive: true });
  return {
    root,
    configDir,
    env: isolatedCliEnv(root),
    configPath: join(configDir, "config.yaml"),
    lockPath: join(configDir, "rolebox.lock"),
    cacheRoot: join(root, "data", "cache"),
  };
}

function writeConfig(
  configPath: string,
  registries: unknown[],
  extra: Record<string, unknown> = {},
): void {
  writeFileSync(configPath, dump({ ...extra, registries }), "utf-8");
}

function readConfig(configPath: string): Record<string, unknown> {
  return load(readFileSync(configPath, "utf-8")) as Record<string, unknown>;
}

function writeLock(lockPath: string, roles: Array<{ role: string; registry: string; version: string }>): void {
  writeFileSync(
    lockPath,
    dump({
      version: 1,
      roles: roles.map((entry) => ({
        ...entry,
        installedAt: "2024-01-01T00:00:00Z",
        integrity: "sha256-test",
      })),
    }),
    "utf-8",
  );
}

describe("registry management JSON through the real CLI", () => {
  it("shows, refreshes, lists and clears a source's cached manifest", async () => {
    const fixture = setupRoot();
    const { server, requests } = await startRegistryServer();
    try {
      const url = `http://127.0.0.1:${server.port}/one/registry.yaml`;
      writeConfig(fixture.configPath, [{ name: "one", url }]);

      const before = await runRoleboxCliAsync(["registry", "show", "one", "--json"], {
        cwd: fixture.root,
        env: fixture.env,
      });
      expect(before.exitCode, before.stderr).toBe(0);
      expect(before.stderr).toBe("");
      expect(JSON.parse(before.stdout)).toEqual({
        name: "one",
        url,
        default: false,
        builtin: false,
        kind: "http",
        cache: null,
        installedRoles: [],
      });

      const refresh = await runRoleboxCliAsync(["registry", "refresh", "one", "--json"], {
        cwd: fixture.root,
        env: fixture.env,
      });
      expect(refresh.exitCode, refresh.stderr).toBe(0);
      expect(refresh.stderr).toBe("");
      expect(JSON.parse(refresh.stdout)).toEqual({
        status: "refreshed",
        registry: { name: "one", url },
        manifest: { name: "one", description: "One registry", roleCount: 1 },
      });
      expect(requests).toContain("/one/registry.yaml");

      const after = await runRoleboxCliAsync(["registry", "show", "one", "--json"], {
        cwd: fixture.root,
        env: fixture.env,
      });
      expect(after.exitCode, after.stderr).toBe(0);
      const shown = JSON.parse(after.stdout);
      expect(shown.cache).toMatchObject({
        registry: "one",
        branch: "main",
        roles: 1,
        manifestPresent: true,
        configured: true,
      });
      expect(shown.cache.cachedAt).toEqual(expect.any(String));
      expect(shown.cache.bytes).toBeGreaterThan(0);
      expect(existsSync(shown.cache.path)).toBe(true);

      const list = await runRoleboxCliAsync(["registry", "cache", "list", "--json"], {
        cwd: fixture.root,
        env: fixture.env,
      });
      expect(list.exitCode, list.stderr).toBe(0);
      expect(list.stderr).toBe("");
      const listed = JSON.parse(list.stdout);
      expect(listed.cacheRoot).toBe(fixture.cacheRoot);
      expect(listed.entries).toHaveLength(1);
      expect(listed.entries[0]).toMatchObject({
        path: shown.cache.path,
        registry: "one",
        branch: "main",
        roles: 1,
        manifestPresent: true,
        configured: true,
      });

      const dryRun = await runRoleboxCliAsync(
        ["registry", "cache", "clear", "one", "--dry-run", "--json"],
        { cwd: fixture.root, env: fixture.env },
      );
      expect(dryRun.exitCode, dryRun.stderr).toBe(0);
      expect(dryRun.stderr).toBe("");
      expect(JSON.parse(dryRun.stdout)).toEqual({
        status: "dry-run",
        dryRun: true,
        removed: [{
          path: shown.cache.path,
          registry: "one",
          branch: "main",
          bytes: shown.cache.bytes,
        }],
        freedBytes: shown.cache.bytes,
      });
      expect(existsSync(shown.cache.path)).toBe(true);

      const noYes = await runRoleboxCliAsync(["registry", "cache", "clear", "one", "--json"], {
        cwd: fixture.root,
        env: fixture.env,
      });
      expect(noYes.exitCode).toBe(1);
      expect(noYes.stdout).toBe("");
      expect(noYes.stderr.trim()).toBe(
        "Error: `registry cache clear --json` is non-interactive; re-run with --yes to clear cache files or --dry-run to preview.",
      );
      expect(existsSync(shown.cache.path)).toBe(true);

      const cleared = await runRoleboxCliAsync(
        ["registry", "cache", "clear", "one", "--yes", "--json"],
        { cwd: fixture.root, env: fixture.env },
      );
      expect(cleared.exitCode, cleared.stderr).toBe(0);
      expect(cleared.stderr).toBe("");
      expect(JSON.parse(cleared.stdout)).toEqual({
        status: "cleared",
        dryRun: false,
        removed: [{
          path: shown.cache.path,
          registry: "one",
          branch: "main",
          bytes: shown.cache.bytes,
        }],
        freedBytes: shown.cache.bytes,
      });
      expect(existsSync(shown.cache.path)).toBe(false);

      const empty = await runRoleboxCliAsync(["registry", "cache", "list", "--json"], {
        cwd: fixture.root,
        env: fixture.env,
      });
      expect(empty.exitCode, empty.stderr).toBe(0);
      expect(JSON.parse(empty.stdout)).toEqual({
        cacheRoot: fixture.cacheRoot,
        entries: [],
      });
    } finally {
      await server.stop(true);
      rmSync(fixture.root, { recursive: true, force: true });
    }
  });

  it("maps and clears a legacy cache directory that has no .meta.json", async () => {
    const fixture = setupRoot();
    try {
      const url = "https://roles.example.com/legacy/registry.yaml";
      writeConfig(fixture.configPath, [{ name: "legacy", url }]);
      const digest = createHash("sha256").update(`${url}\nmain`).digest("hex").slice(0, 8);
      const dirName = `legacy-${digest}`;
      const legacyDir = join(fixture.cacheRoot, dirName);
      mkdirSync(legacyDir, { recursive: true });
      const manifestYaml = dump({
        name: "legacy",
        description: "Legacy registry",
        url,
        roles: {
          "legacy-role": { version: "1.0.0", description: "Legacy role", tags: ["legacy"] },
        },
      });
      const timestamp = "2025-01-02T03:04:05.000Z\n";
      const extra = "legacy-data";
      writeFileSync(join(legacyDir, "registry.yaml"), manifestYaml, "utf-8");
      writeFileSync(join(legacyDir, ".timestamp"), timestamp, "utf-8");
      writeFileSync(join(legacyDir, "extra.bin"), extra, "utf-8");
      const expectedBytes =
        Buffer.byteLength(manifestYaml) +
        Buffer.byteLength(timestamp) +
        Buffer.byteLength(extra);

      const otherDir = join(fixture.cacheRoot, "other-deadbeef");
      mkdirSync(otherDir, { recursive: true });
      writeFileSync(
        join(otherDir, "registry.yaml"),
        dump({ name: "other", description: "Other", roles: {} }),
        "utf-8",
      );
      const keepFile = join(fixture.cacheRoot, "keep.txt");
      writeFileSync(keepFile, "keep\n", "utf-8");

      const list = await runRoleboxCliAsync(["registry", "cache", "list", "--json"], {
        cwd: fixture.root,
        env: fixture.env,
      });
      expect(list.exitCode, list.stderr).toBe(0);
      expect(list.stderr).toBe("");
      const listed = JSON.parse(list.stdout);
      expect(listed.cacheRoot).toBe(fixture.cacheRoot);
      const legacyEntry = listed.entries.find(
        (entry: { path: string }) => entry.path === legacyDir,
      );
      expect(legacyEntry).toMatchObject({
        path: legacyDir,
        manifestPath: join(legacyDir, "registry.yaml"),
        dirName,
        registry: "legacy",
        branch: "main",
        cachedAt: "2025-01-02T03:04:05.000Z",
        ageMs: expect.any(Number),
        roles: 1,
        bytes: expectedBytes,
        manifestPresent: true,
        configured: true,
      });
      expect(legacyEntry.ageMs).toBeGreaterThanOrEqual(0);

      const dryRun = await runRoleboxCliAsync(
        ["registry", "cache", "clear", "legacy", "--dry-run", "--json"],
        { cwd: fixture.root, env: fixture.env },
      );
      expect(dryRun.exitCode, dryRun.stderr).toBe(0);
      expect(dryRun.stderr).toBe("");
      expect(JSON.parse(dryRun.stdout)).toEqual({
        status: "dry-run",
        dryRun: true,
        removed: [{
          path: legacyDir,
          registry: "legacy",
          branch: "main",
          bytes: expectedBytes,
        }],
        freedBytes: expectedBytes,
      });
      expect(existsSync(legacyDir)).toBe(true);

      const cleared = await runRoleboxCliAsync(
        ["registry", "cache", "clear", "legacy", "--yes", "--json"],
        { cwd: fixture.root, env: fixture.env },
      );
      expect(cleared.exitCode, cleared.stderr).toBe(0);
      expect(cleared.stderr).toBe("");
      expect(JSON.parse(cleared.stdout)).toEqual({
        status: "cleared",
        dryRun: false,
        removed: [{
          path: legacyDir,
          registry: "legacy",
          branch: "main",
          bytes: expectedBytes,
        }],
        freedBytes: expectedBytes,
      });
      expect(existsSync(legacyDir)).toBe(false);
      expect(existsSync(otherDir)).toBe(true);
      expect(existsSync(keepFile)).toBe(true);
    } finally {
      rmSync(fixture.root, { recursive: true, force: true });
    }
  });

  it("updates url/ref/name, sets and clears refs, preserves other config keys and warns about locked roles", async () => {
    const fixture = setupRoot();
    const { server } = await startRegistryServer();
    try {
      const oneUrl = `http://127.0.0.1:${server.port}/one/registry.yaml`;
      const movedUrl = `http://127.0.0.1:${server.port}/moved/registry.yaml`;
      const extra = { copilot: { draft: { enabled: true, provider: "example-provider" } } };
      writeConfig(fixture.configPath, [{ name: "one", url: oneUrl }], extra);
      writeLock(fixture.lockPath, [{ role: "one-role", registry: "one", version: "1.0.0" }]);

      const updateRef = await runRoleboxCliAsync(
        ["registry", "update", "one", "--ref", "v2", "--json"],
        { cwd: fixture.root, env: fixture.env },
      );
      expect(updateRef.exitCode, updateRef.stderr).toBe(0);
      expect(updateRef.stderr).toBe("");
      expect(JSON.parse(updateRef.stdout)).toEqual({
        status: "updated",
        previous: { name: "one", url: oneUrl },
        registry: { name: "one", url: oneUrl, ref: "v2" },
        warnings: [],
      });

      const rename = await runRoleboxCliAsync(
        ["registry", "update", "one", "--name", "renamed", "--json"],
        { cwd: fixture.root, env: fixture.env },
      );
      expect(rename.exitCode, rename.stderr).toBe(0);
      expect(rename.stderr).toBe("");
      const renamed = JSON.parse(rename.stdout);
      expect(renamed).toEqual({
        status: "updated",
        previous: { name: "one", url: oneUrl, ref: "v2" },
        registry: { name: "renamed", url: oneUrl, ref: "v2" },
        renamedFrom: "one",
        warnings: [
          "Warning: 1 role(s) from 'one' are still installed under the old source name. Reinstall them from 'renamed' or uninstall them explicitly.",
        ],
        installedRolesFromOldName: [{ role: "one-role", version: "1.0.0" }],
      });

      const updateUrl = await runRoleboxCliAsync(
        ["registry", "update", "renamed", "--url", movedUrl, "--json"],
        { cwd: fixture.root, env: fixture.env },
      );
      expect(updateUrl.exitCode, updateUrl.stderr).toBe(0);
      expect(updateUrl.stderr).toBe("");
      expect(JSON.parse(updateUrl.stdout)).toEqual({
        status: "updated",
        previous: { name: "renamed", url: oneUrl, ref: "v2" },
        registry: { name: "renamed", url: movedUrl, ref: "v2" },
        warnings: [],
      });

      const setRef = await runRoleboxCliAsync(
        ["registry", "ref", "renamed", "v3", "--json"],
        { cwd: fixture.root, env: fixture.env },
      );
      expect(setRef.exitCode, setRef.stderr).toBe(0);
      expect(setRef.stderr).toBe("");
      expect(JSON.parse(setRef.stdout)).toEqual({
        status: "ref-set",
        registry: { name: "renamed", url: movedUrl, ref: "v3" },
        previousRef: "v2",
        ref: "v3",
        warnings: [],
      });

      const clearViaUpdate = await runRoleboxCliAsync(
        ["registry", "update", "renamed", "--clear-ref", "--json"],
        { cwd: fixture.root, env: fixture.env },
      );
      expect(clearViaUpdate.exitCode, clearViaUpdate.stderr).toBe(0);
      expect(clearViaUpdate.stderr).toBe("");
      expect(JSON.parse(clearViaUpdate.stdout)).toEqual({
        status: "updated",
        previous: { name: "renamed", url: movedUrl, ref: "v3" },
        registry: { name: "renamed", url: movedUrl },
        warnings: [],
      });

      const setRefAgain = await runRoleboxCliAsync(
        ["registry", "ref", "renamed", "v3", "--json"],
        { cwd: fixture.root, env: fixture.env },
      );
      expect(setRefAgain.exitCode, setRefAgain.stderr).toBe(0);
      expect(JSON.parse(setRefAgain.stdout)).toEqual({
        status: "ref-set",
        registry: { name: "renamed", url: movedUrl, ref: "v3" },
        previousRef: null,
        ref: "v3",
        warnings: [],
      });

      const clearRef = await runRoleboxCliAsync(
        ["registry", "ref", "renamed", "--clear", "--json"],
        { cwd: fixture.root, env: fixture.env },
      );
      expect(clearRef.exitCode, clearRef.stderr).toBe(0);
      expect(clearRef.stderr).toBe("");
      expect(JSON.parse(clearRef.stdout)).toEqual({
        status: "ref-cleared",
        registry: { name: "renamed", url: movedUrl },
        previousRef: "v3",
        ref: null,
        warnings: [],
      });

      const parsed = readConfig(fixture.configPath);
      expect(parsed.copilot).toEqual(extra.copilot);
      expect(parsed.registries).toEqual([{ name: "renamed", url: movedUrl }]);
    } finally {
      await server.stop(true);
      rmSync(fixture.root, { recursive: true, force: true });
    }
  });

  it("clears every cache entry with --all while leaving non-directory root files untouched", async () => {
    const fixture = setupRoot();
    const { server } = await startRegistryServer();
    try {
      const oneUrl = `http://127.0.0.1:${server.port}/one/registry.yaml`;
      writeConfig(fixture.configPath, [{ name: "one", url: oneUrl }]);
      const refresh = await runRoleboxCliAsync(["registry", "refresh", "one", "--json"], {
        cwd: fixture.root,
        env: fixture.env,
      });
      expect(refresh.exitCode, refresh.stderr).toBe(0);

      const staleDir = join(fixture.cacheRoot, "stale-unknown");
      mkdirSync(staleDir, { recursive: true });
      writeFileSync(join(staleDir, "registry.yaml"), "name: stale\nroles: {}\n", "utf-8");
      const keepFile = join(fixture.cacheRoot, "keep.txt");
      writeFileSync(keepFile, "keep\n", "utf-8");

      const list = await runRoleboxCliAsync(["registry", "cache", "list", "--json"], {
        cwd: fixture.root,
        env: fixture.env,
      });
      expect(list.exitCode, list.stderr).toBe(0);
      const listed = JSON.parse(list.stdout);
      expect(listed.entries).toHaveLength(2);
      expect(listed.entries.find((entry: { registry?: string }) => entry.registry === "one"))
        .toMatchObject({ configured: true, branch: "main", roles: 1 });
      expect(listed.entries.find((entry: { dirName: string }) => entry.dirName === "stale-unknown"))
        .toMatchObject({ configured: false, branch: "unknown" });

      const dryRun = await runRoleboxCliAsync(
        ["registry", "cache", "clear", "--all", "--dry-run", "--json"],
        { cwd: fixture.root, env: fixture.env },
      );
      expect(dryRun.exitCode, dryRun.stderr).toBe(0);
      const preview = JSON.parse(dryRun.stdout);
      expect(preview.status).toBe("dry-run");
      expect(preview.dryRun).toBe(true);
      expect(preview.removed).toHaveLength(2);
      expect(preview.removed.map((entry: { path: string }) => entry.path).sort()).toEqual(
        [staleDir, listed.entries.find((entry: { registry?: string }) => entry.registry === "one").path].sort(),
      );
      expect(existsSync(staleDir)).toBe(true);

      const cleared = await runRoleboxCliAsync(
        ["registry", "cache", "clear", "--all", "--yes", "--json"],
        { cwd: fixture.root, env: fixture.env },
      );
      expect(cleared.exitCode, cleared.stderr).toBe(0);
      const clearedResult = JSON.parse(cleared.stdout);
      expect(clearedResult.status).toBe("cleared");
      expect(clearedResult.dryRun).toBe(false);
      expect(clearedResult.removed).toHaveLength(2);
      expect(existsSync(staleDir)).toBe(false);
      expect(existsSync(keepFile)).toBe(true);
    } finally {
      await server.stop(true);
      rmSync(fixture.root, { recursive: true, force: true });
    }
  });

  it("adds, defaults and removes a source as JSON while keeping warnings in the document", async () => {
    const fixture = setupRoot();
    const { server } = await startRegistryServer();
    try {
      const twoUrl = `http://127.0.0.1:${server.port}/two/registry.yaml`;

      const added = await runRoleboxCliAsync(["registry", "add", twoUrl, "--json"], {
        cwd: fixture.root,
        env: fixture.env,
      });
      expect(added.exitCode, added.stderr).toBe(0);
      expect(added.stderr).toBe("");
      expect(JSON.parse(added.stdout)).toEqual({
        status: "added",
        registry: { name: "two", url: twoUrl },
        warnings: [],
      });

      const madeDefault = await runRoleboxCliAsync(["registry", "default", "two", "--json"], {
        cwd: fixture.root,
        env: fixture.env,
      });
      expect(madeDefault.exitCode, madeDefault.stderr).toBe(0);
      expect(madeDefault.stderr).toBe("");
      expect(JSON.parse(madeDefault.stdout)).toEqual({ status: "default", registry: "two" });
      expect((readConfig(fixture.configPath).registries as any[]).find((r) => r.name === "two").default)
        .toBe(true);

      writeLock(fixture.lockPath, [{ role: "two-role", registry: "two", version: "2.0.0" }]);
      const removed = await runRoleboxCliAsync(
        ["registry", "remove", "two", "--yes", "--json"],
        { cwd: fixture.root, env: fixture.env },
      );
      expect(removed.exitCode, removed.stderr).toBe(0);
      expect(removed.stderr).toBe("");
      expect(JSON.parse(removed.stdout)).toEqual({
        status: "removed",
        registry: "two",
        installedRoles: [{ role: "two-role", version: "2.0.0" }],
        warnings: [
          "Warning: 1 role(s) from 'two' are still installed. Use 'rolebox uninstall two:<role>' to remove them.",
        ],
      });
      expect((readConfig(fixture.configPath).registries as any[]).some((r) => r.name === "two"))
        .toBe(false);
    } finally {
      await server.stop(true);
      rmSync(fixture.root, { recursive: true, force: true });
    }
  });

  it("redacts stored credentials in show/update JSON while keeping the stored URL", async () => {
    const fixture = setupRoot();
    try {
      const secretUrl = "https://user:s3cret@github.com/owner/repo";
      writeConfig(fixture.configPath, [{ name: "secret", url: secretUrl }]);
      writeLock(fixture.lockPath, [{ role: "private-role", registry: "secret", version: "1.0.0" }]);
      const before = readFileSync(fixture.configPath, "utf-8");

      const shown = await runRoleboxCliAsync(["registry", "show", "secret", "--json"], {
        cwd: fixture.root,
        env: fixture.env,
      });
      expect(shown.exitCode, shown.stderr).toBe(0);
      expect(shown.stderr).toBe("");
      expect(shown.stdout).not.toContain("s3cret");
      expect(JSON.parse(shown.stdout)).toEqual({
        name: "secret",
        url: "https://***@github.com/owner/repo",
        default: false,
        builtin: false,
        kind: "github",
        cache: null,
        installedRoles: [{ role: "private-role", version: "1.0.0" }],
      });
      expect(readFileSync(fixture.configPath, "utf-8")).toBe(before);

      const renamed = await runRoleboxCliAsync(
        ["registry", "update", "secret", "--name", "secret-renamed", "--json"],
        { cwd: fixture.root, env: fixture.env },
      );
      expect(renamed.exitCode, renamed.stderr).toBe(0);
      expect(renamed.stderr).toBe("");
      expect(renamed.stdout).not.toContain("s3cret");
      expect(JSON.parse(renamed.stdout)).toMatchObject({
        status: "updated",
        previous: { name: "secret", url: "https://***@github.com/owner/repo" },
        registry: { name: "secret-renamed", url: "https://***@github.com/owner/repo" },
        renamedFrom: "secret",
      });
      const saved = readConfig(fixture.configPath).registries as any[];
      expect(saved).toEqual([{ name: "secret-renamed", url: secretUrl }]);
    } finally {
      rmSync(fixture.root, { recursive: true, force: true });
    }
  });

  it("preserves human output for update/ref/show/refresh and cache clear", async () => {
    const fixture = setupRoot();
    const { server } = await startRegistryServer();
    try {
      const oneUrl = `http://127.0.0.1:${server.port}/one/registry.yaml`;
      writeConfig(fixture.configPath, [{ name: "one", url: oneUrl }]);

      const update = await runRoleboxCliAsync(["registry", "update", "one", "--ref", "v2"], {
        cwd: fixture.root,
        env: fixture.env,
      });
      expect(update.exitCode, update.stderr).toBe(0);
      expect(update.stdout).toContain("Updated registry 'one'");
      expect(update.stdout).toContain("ref: v2");

      const ref = await runRoleboxCliAsync(["registry", "ref", "one", "v3"], {
        cwd: fixture.root,
        env: fixture.env,
      });
      expect(ref.exitCode, ref.stderr).toBe(0);
      expect(ref.stdout).toContain("Registry 'one' now uses ref 'v3'");

      const clear = await runRoleboxCliAsync(["registry", "ref", "one", "--clear"], {
        cwd: fixture.root,
        env: fixture.env,
      });
      expect(clear.exitCode, clear.stderr).toBe(0);
      expect(clear.stdout).toContain("Cleared pinned ref for registry 'one'");
      expect(clear.stdout).toContain("main");

      const refresh = await runRoleboxCliAsync(["registry", "refresh", "one"], {
        cwd: fixture.root,
        env: fixture.env,
      });
      expect(refresh.exitCode, refresh.stderr).toBe(0);
      expect(refresh.stdout).toContain("Refreshed registry 'one'");
      expect(refresh.stdout).toContain("1 role(s)");

      const show = await runRoleboxCliAsync(["registry", "show", "one"], {
        cwd: fixture.root,
        env: fixture.env,
      });
      expect(show.exitCode, show.stderr).toBe(0);
      expect(show.stdout).toContain("Registry: one");
      expect(show.stdout).toContain("Kind");
      expect(show.stdout).toContain("http");
      expect(show.stdout).toContain("Cache");

      const dryRun = await runRoleboxCliAsync(["registry", "cache", "clear", "one", "--dry-run"], {
        cwd: fixture.root,
        env: fixture.env,
      });
      expect(dryRun.exitCode, dryRun.stderr).toBe(0);
      expect(dryRun.stdout).toContain("Dry run: would remove 3 registry cache entries");

      const cleared = await runRoleboxCliAsync(["registry", "cache", "clear", "one", "--yes"], {
        cwd: fixture.root,
        env: fixture.env,
      });
      expect(cleared.exitCode, cleared.stderr).toBe(0);
      expect(cleared.stdout).toContain("Cleared 3 registry cache entries");
    } finally {
      await server.stop(true);
      rmSync(fixture.root, { recursive: true, force: true });
    }
  });

  it("rejects invalid mutations with clean errors and exit 1", async () => {
    const fixture = setupRoot();
    const { server } = await startRegistryServer();
    try {
      const oneUrl = `http://127.0.0.1:${server.port}/one/registry.yaml`;
      writeConfig(fixture.configPath, [{ name: "one", url: oneUrl }]);
      const before = readFileSync(fixture.configPath, "utf-8");
      const cases: Array<{ args: string[]; error: string }> = [
        {
          args: ["registry", "update", "one", "--json"],
          error: "Error: Provide at least one of --url, --ref, --clear-ref or --name.",
        },
        {
          args: ["registry", "update", "oh-my-role", "--name", "other", "--json"],
          error: "Error: Cannot rename the built-in registry 'oh-my-role'",
        },
        {
          args: ["registry", "update", "one", "--ref", "v2", "--clear-ref", "--json"],
          error: "Error: `--ref` and `--clear-ref` cannot be used together.",
        },
        {
          args: ["registry", "ref", "one", "v2", "--clear", "--json"],
          error: "Error: Pass either a ref or --clear, not both.",
        },
        {
          args: ["registry", "ref", "one", "--json"],
          error: "Error: A ref is required (or pass --clear to remove the pinned ref).",
        },
        {
          args: ["registry", "cache", "clear", "--dry-run", "--json"],
          error: "Error: Specify a registry name or pass --all to clear the registry cache.",
        },
        {
          args: ["registry", "cache", "clear", "one", "--all", "--dry-run", "--json"],
          error: "Error: Pass either a registry name or --all, not both.",
        },
        {
          args: ["registry", "cache", "clear", "missing", "--dry-run", "--json"],
          error: "Error: Registry 'missing' not found",
        },
        {
          args: ["registry", "show", "missing", "--json"],
          error: "Error: Registry 'missing' not found",
        },
      ];
      for (const item of cases) {
        const result = await runRoleboxCliAsync(item.args, {
          cwd: fixture.root,
          env: fixture.env,
        });
        expect(result.exitCode, item.args.join(" ")).toBe(1);
        expect(result.stdout, item.args.join(" ")).toBe("");
        expect(result.stderr.trim(), item.args.join(" ")).toBe(item.error);
      }
      expect(readFileSync(fixture.configPath, "utf-8")).toBe(before);
    } finally {
      await server.stop(true);
      rmSync(fixture.root, { recursive: true, force: true });
    }
  });
});
