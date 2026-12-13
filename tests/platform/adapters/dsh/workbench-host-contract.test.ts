import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { expect, it } from "vitest";
import { workbenchPresetPlugin } from "../../../../src/platform/adapters/dsh/workbench-preset.ts";

// The Web preset registry is optional in the locked SDK. Resolve all packages
// from the same built public DSH checkout so the test shares its Cordis instance.
const source = process.env.DSH_SOURCE_DIR;

async function createHost(profile: string) {
  const presetRoot = resolve(source!, "packages/preset/agent-preset");
  const registryRequire = createRequire(resolve(source!, "packages/preset/agent-preset-registry/package.json"));
  const host = (name: string) => import(pathToFileURL(registryRequire.resolve(`@deepseek-ai/${name}`)).href);
  const { Context } = await host("cordis");
  const ctx = new Context();
  const scope = join(profile, "node_modules", "@deepseek-ai");
  mkdirSync(scope, { recursive: true });
  symlinkSync(presetRoot, join(scope, "dsh-agent-preset"), process.platform === "win32" ? "junction" : "dir");
  ctx.baseUrl = pathToFileURL(profile).href + "/";
  await ctx.plugin((await host("cordis-plugin-loader")).default);
  const session = await host("dsh-session");
  if (session.default) {
    await ctx.plugin(session.default);
  } else {
    // Newer DSH checkouts supply the store and its data service separately.
    await ctx.plugin((await host("dsh-session-store")).default);
    await ctx.plugin((await host("dsh-session-data-persisted")).default);
  }
  for (const name of ["dsh-session-projection", "dsh-agent"]) {
    await ctx.plugin((await host(name)).default);
  }
  await ctx.plugin((await host("dsh-agent-preset-registry")).default, { default: "standard" });
  return { ctx, boot: await host("dsh-app-boot") };
}

it.skipIf(!source)("registers, refreshes and removes Workbench through the real DSH Web preset registry", async () => {
  const profile = mkdtempSync(join(tmpdir(), "rolebox-workbench-contract-"));
  const { ctx } = await createHost(profile);
  try {
    writeFileSync(join(profile, "marker.mjs"), "export function apply() {}\n");
    const workbench = ctx.extend({ baseUrl: new URL("absent/", ctx.baseUrl).href }).plugin(workbenchPresetPlugin);
    await workbench;

    const standard = (marker: string) => ({
      id: "standard",
      plugins: [
        { id: "relative", name: "./marker.mjs", config: { marker } },
        { id: "conditional", name: "./absent.mjs", disabled: { __jsExpr: "true" } },
      ],
    });
    const entry = await ctx.loader.create({ name: "@deepseek-ai/dsh-agent-preset", config: standard("first") });
    const inspect = async () => {
      await ctx.loader.await();
      const roster = await ctx.agentPresets.list() as Array<{ id: string; broken?: string }>;
      const installed = roster.find(preset => preset.id === "rolebox-workbench");
      expect(installed).toBeDefined();
      expect(installed?.broken).toBeUndefined();
      return (await ctx.agentPresets.readDocument("rolebox-workbench")).content as string;
    };
    await expect.poll(inspect).toContain("first");
    await ctx.loader.update(entry, { config: standard("second") });
    await expect.poll(inspect).toContain("second");

    await workbench.dispose();
    const remaining = await ctx.agentPresets.list() as Array<{ id: string }>;
    expect(remaining.map(preset => preset.id)).toEqual(["standard"]);
  } finally {
    await ctx.fiber.dispose();
    rmSync(profile, { recursive: true, force: true });
  }
});

it.skipIf(!source).each(["recomposeProfile", "reconcileProfilePatches"])(
  "hands a loading Workbench to the native declaration on its first %s",
  async (operation) => {
    const profile = mkdtempSync(join(tmpdir(), "rolebox-workbench-handoff-"));
    const { ctx, boot } = await createHost(profile);
    const gate = Promise.withResolvers<void>();
    const phases: string[] = [];
    try {
      // Give the rolebox plugin, Standard, and the user's declaration three resolution bases.
      const nested = join(profile, "custom");
      mkdirSync(nested);
      writeFileSync(join(nested, "native.mjs"), "export function apply() {}\n");
      writeFileSync(join(nested, "rows.yml"), "[]\n");
      writeFileSync(join(profile, "profile.yml"), JSON.stringify([
        { id: "standard", name: "@deepseek-ai/dsh-agent-preset", config: { id: "standard", plugins: [] } },
        { id: "custom", name: "cordis:include", config: { path: "./custom/rows.yml" } },
      ]));
      ctx.loader.builtins.slow = async (child: {
        fiber: { entry: { parent: { data: Array<{ id: string; config?: { suffix?: string } }> } } };
      }) => {
        const persona = child.fiber.entry.parent.data.find(row => row.id === "persona");
        if (!persona?.config?.suffix) return;
        phases.push("derived loading");
        await gate.promise;
        return () => { phases.push("derived released"); };
      };
      ctx.on("internal/get", (consumer: { fiber: { entry?: { options: { id: string } } } },
        key: string, _error: Error, next: () => unknown) => {
        if (key === "agentPresets" && consumer.fiber.entry?.options.id === "user-workbench") {
          phases.push("native registration");
        }
        return next();
      });
      const workbench = ctx.extend({ baseUrl: new URL("rolebox/", ctx.baseUrl).href }).plugin(workbenchPresetPlugin);
      await workbench;
      await boot.mountRootInclude(ctx, join(profile, "profile.yml"));
      await ctx.loader.await();
      const patches = [{ id: "standard", config: { id: "standard", plugins: [
        { id: "persona", name: "@deepseek-ai/dsh-persona", disabled: true, config: {} },
        { id: "slow", name: "cordis:slow" },
      ] } }];
      await boot[operation](ctx, patches, "test");
      await expect.poll(() => phases.includes("derived loading")).toBe(true);

      const custom = { id: "user-workbench", name: "@deepseek-ai/dsh-agent-preset", config: {
        id: "rolebox-workbench", name: "Profile Workbench", plugins: [{ id: "relative", name: "./native.mjs" }],
      } };
      const saving = boot[operation](ctx, [...patches, {
        id: "custom", config: { path: "./custom/rows.yml", patches: [{ insert: [custom] }] },
      }], "test").then(() => { phases.push("save complete"); }, (error: unknown) => error);
      await expect.poll(() => phases.includes("native registration")).toBe(true);
      expect(phases).toEqual(["derived loading", "native registration"]);
      gate.resolve();
      await expect(saving).resolves.toBeUndefined();
      expect(phases).toEqual(["derived loading", "native registration", "derived released", "save complete"]);

      await workbench.dispose();
      const roster = await ctx.agentPresets.list() as Array<{ id: string; name?: string; broken?: string }>;
      const claimed = roster.find(preset => preset.id === "rolebox-workbench");
      expect(claimed?.name).toBe("Profile Workbench");
      expect(claimed?.broken).toBeUndefined();
    } finally {
      gate.resolve();
      await ctx.fiber.dispose();
      rmSync(profile, { recursive: true, force: true });
    }
  },
);
