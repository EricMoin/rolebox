import { afterEach, describe, expect, it, vi } from "vitest";
import { createRequire } from "node:module";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  BenchmarkHostError,
  bounded,
  corePackages,
  doctorDshRuntime,
  doctorInteractionRuntime,
  doctorPresetRuntime,
  loadConfiguredPlugins,
  resolveDshRuntime,
  resolveInteractionRuntime,
  resolvePluginConfig,
  resolvePluginModulePath,
  verifyPluginSource,
} from "../../../src/benchmark/hosts/dsh-runtime.ts";

const roots: string[] = [];
afterEach(async () => {
  delete process.env.BENCH_RUNTIME_KEY;
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

async function tempDir(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "bench-dsh-runtime-"));
  roots.push(root);
  return root;
}

function hostRequire() {
  return createRequire(import.meta.url);
}

describe("dsh runtime plugin config", () => {
  it("resolves only declared environment references recursively", () => {
    process.env.BENCH_RUNTIME_KEY = "fixture-value";
    expect(resolvePluginConfig({ apiKey: { $env: "BENCH_RUNTIME_KEY" } }, new Set(["BENCH_RUNTIME_KEY"])))
      .toEqual({ apiKey: "fixture-value" });
    expect(resolvePluginConfig([{ nested: { key: { $env: "BENCH_RUNTIME_KEY" } } }, 1, "x"], new Set(["BENCH_RUNTIME_KEY"])))
      .toEqual([{ nested: { key: "fixture-value" } }, 1, "x"]);
    expect(resolvePluginConfig(5, new Set())).toBe(5);
  });

  it("rejects undeclared, malformed and unavailable environment references", () => {
    process.env.BENCH_RUNTIME_KEY = "fixture-value";
    for (const value of [
      { $env: "UNDECLARED" },
      { $env: "BENCH_RUNTIME_KEY", extra: 1 },
      { $env: 1 },
      { nested: { $env: "UNDECLARED" } },
    ]) {
      expect(() => resolvePluginConfig(value, new Set(["BENCH_RUNTIME_KEY"]))).toThrow(BenchmarkHostError);
    }
    delete process.env.BENCH_RUNTIME_KEY;
    expect(() => resolvePluginConfig({ $env: "BENCH_RUNTIME_KEY" }, new Set(["BENCH_RUNTIME_KEY"])))
      .toThrow("unavailable");
  });

  it("verifies a local plugin source digest before and after import", async () => {
    const root = await tempDir();
    const path = join(root, "plugin.mjs");
    await writeFile(path, "export default { name: 'fixture' };\n");
    const source = "export default { name: 'fixture' };\n";
    const digest = createHash("sha256").update(source).digest("hex");
    expect(() => verifyPluginSource(path, undefined)).not.toThrow();
    expect(() => verifyPluginSource(path, digest)).not.toThrow();
    expect(() => verifyPluginSource(path, "0".repeat(64))).toThrow("changed after its source snapshot");
    expect(() => verifyPluginSource(join(root, "missing.mjs"), digest)).toThrow("could not be checked");
  });

  it("resolves package and local plugin modules and reports bounded failures", async () => {
    const root = await tempDir();
    const path = join(root, "plugin.mjs");
    await writeFile(path, "export const inject = ['llm'];\n");
    expect(resolvePluginModulePath(hostRequire(), path)).toBe(path);
    expect(() => resolvePluginModulePath(hostRequire(), "a-package-that-does-not-exist")).toThrow("could not be resolved");
  });

  it("loads configured plugins with resolved configs and refuses changed or missing modules", async () => {
    const root = await tempDir();
    const path = join(root, "plugin.mjs");
    const source = "export const inject = ['llm'];\nexport const marker = 'fixture';\n";
    await writeFile(path, source);
    const digest = createHash("sha256").update(source).digest("hex");
    process.env.BENCH_RUNTIME_KEY = "fixture-value";
    const mounted: Array<{ plugin: unknown; config: unknown }> = [];
    await loadConfiguredPlugins([
      { module: path, sourceDigest: digest, config: { apiKey: { $env: "BENCH_RUNTIME_KEY" } } },
    ], ["BENCH_RUNTIME_KEY"], hostRequire(), (plugin, config) => mounted.push({ plugin, config }));
    expect(mounted).toHaveLength(1);
    expect(mounted[0]!.config).toEqual({ apiKey: "fixture-value" });
    expect(mounted[0]!.plugin).toMatchObject({ inject: ["llm"], marker: "fixture" });

    await writeFile(path, `${source}// edited\n`);
    await expect(loadConfiguredPlugins([
      { module: path, sourceDigest: digest, config: {} },
    ], [], hostRequire(), () => {})).rejects.toThrow("changed after its source snapshot");

    await expect(loadConfiguredPlugins([
      { module: join(root, "missing.mjs"), config: {} },
    ], [], hostRequire(), () => {})).rejects.toMatchObject({ status: "infra_error" });

    const broken = join(root, "broken.mjs");
    await writeFile(broken, "throw new Error('boom');\n");
    await expect(loadConfiguredPlugins([
      { module: broken, config: {} },
    ], [], hostRequire(), () => {})).rejects.toMatchObject({ status: "infra_error" });
  });

  it("bounds host promises without leaking their timer", async () => {
    await expect(bounded(Promise.resolve("ok"), 1_000)).resolves.toBe("ok");
    await expect(bounded(new Promise(() => {}), 5)).rejects.toThrow("DSH_TIMEOUT");
  });

  it("does not mount subsequent plugins after a failure", async () => {
    const mount = vi.fn();
    await expect(loadConfiguredPlugins([
      { module: "a-package-that-does-not-exist", config: {} },
      { module: "another-package", config: {} },
    ], [], hostRequire(), mount)).rejects.toBeInstanceOf(BenchmarkHostError);
    expect(mount).not.toHaveBeenCalled();
  });
});

/** Build a statically resolvable dsh runtime tree; no package code is imported. */
async function fakeRuntimeTree(
  runtimeDeclaration?: string,
  options: { version?: string; interactionVersion?: string | null } = {},
): Promise<string> {
  const root = await tempDir();
  const version = options.version ?? "9.9.9";
  await writeFile(join(root, "package.json"), "{}");
  const names = [
    ...corePackages.map(name => name === "cordis" ? "@deepseek-ai/cordis" : `@deepseek-ai/${name}`),
    "@deepseek-ai/dsh-subagent-spawn-in-process",
  ];
  for (const name of names) {
    const directory = join(root, "node_modules", name);
    await mkdir(join(directory, "lib"), { recursive: true });
    await writeFile(join(directory, "package.json"), JSON.stringify({ name, version, main: "lib/index.js" }));
    await writeFile(join(directory, "lib", "index.js"), "export default {};\n");
  }
  const subagentTypes = join(root, "node_modules/@deepseek-ai/dsh-subagent/lib/types");
  await mkdir(subagentTypes, { recursive: true });
  await writeFile(join(subagentTypes, "index.d.ts"), "declare class SubagentService { startActivation(): void }");
  if (runtimeDeclaration !== undefined) {
    const agentTypes = join(root, "node_modules/@deepseek-ai/dsh-agent/lib/types");
    await mkdir(agentTypes, { recursive: true });
    await writeFile(join(agentTypes, "runtime-types.d.ts"), runtimeDeclaration);
  }
  if (options.interactionVersion !== undefined && options.interactionVersion !== null) {
    for (const name of ["@deepseek-ai/dsh-user-questions", "@deepseek-ai/dsh-tool-ask-user"]) {
      const directory = join(root, "node_modules", name);
      await mkdir(join(directory, "lib"), { recursive: true });
      await writeFile(join(directory, "package.json"),
        JSON.stringify({ name, version: options.interactionVersion, main: "lib/index.js" }));
      await writeFile(join(directory, "lib", "index.js"), "export default {};\n");
    }
  }
  return root;
}

describe("dsh runtime capability detection", () => {
  it("reads the inbox-claim event from the resolved runtime declaration", async () => {
    const claimed = await fakeRuntimeTree("export interface Events { 'agent/inbox/claimed': unknown }");
    expect(resolveDshRuntime(claimed).capabilities).toEqual({ inboxClaimed: true });
  });

  it("keeps the weaker turn fallback on a runtime that does not declare the claim event", async () => {
    const older = await fakeRuntimeTree("export interface Events { 'agent/pre-step': unknown }");
    expect(resolveDshRuntime(older).capabilities).toEqual({ inboxClaimed: false });
  });

  it("keeps the weaker fallback when the runtime ships no event declaration", async () => {
    const incomplete = await fakeRuntimeTree();
    expect(resolveDshRuntime(incomplete).capabilities).toEqual({ inboxClaimed: false });
  });
});

describe("preset runtime capability reporting", () => {
  it("reports every preset package as unavailable for an empty installation root", async () => {
    const root = await mkdtemp(join(tmpdir(), "rolebox-preset-runtime-empty-"));
    roots.push(root);
    expect(doctorPresetRuntime(root)).toEqual({
      loaderResolvable: false,
      registryResolvable: false,
      declarationResolvable: false,
      groupResolvable: false,
      includeResolvable: false,
    });
  });

  it.skipIf(!doctorDshRuntime().available)("resolves the preset packages from the installed dsh runtime", () => {
    expect(doctorPresetRuntime()).toEqual({
      loaderResolvable: true,
      registryResolvable: true,
      declarationResolvable: true,
      groupResolvable: true,
      includeResolvable: true,
    });
  });
});

describe("dsh interaction runtime resolution", () => {
  it("resolves both interaction packages only at the runtime release", async () => {
    // Each transition uses its own temp root: Node caches a failed package
    // resolution in-process, so rewriting a package into the same root would
    // keep reporting the earlier negative result.
    const version = "0.2.2-rc.5";

    // A runtime without the two packages is unavailable, not a silent fallback.
    const absent = await fakeRuntimeTree(undefined, { version, interactionVersion: null });
    expect(doctorInteractionRuntime(absent)).toMatchObject({
      available: false,
      diagnostic: expect.stringContaining("does not provide the benchmark interaction packages"),
    });
    expect(() => resolveInteractionRuntime(absent)).toThrow("does not provide");

    // A mismatched release is refused: both packages must be the runtime's own.
    const mismatched = await fakeRuntimeTree(undefined, { version, interactionVersion: "0.0.0" });
    expect(doctorInteractionRuntime(mismatched)).toMatchObject({
      available: false,
      diagnostic: expect.stringContaining("do not match the dsh runtime version"),
    });
    expect(() => resolveInteractionRuntime(mismatched)).toThrow("do not match");

    const matching = await fakeRuntimeTree(undefined, { version, interactionVersion: version });
    expect(doctorInteractionRuntime(matching)).toEqual({ available: true, version });
    const resolved = resolveInteractionRuntime(matching);
    expect(resolved.version).toBe(version);
    expect(resolved.modules.userQuestions).toContain("dsh-user-questions");
    expect(resolved.modules.askUser).toContain("dsh-tool-ask-user");
  }, 30_000);
});
