import { transformAsync } from "@babel/core";
import { createRequire } from "node:module";
import { readFile } from "node:fs/promises";
import type { Plugin } from "esbuild";

const require = createRequire(import.meta.url);

export async function transformSolid(code: string, filename: string): Promise<string> {
  const result = await transformAsync(code, {
    filename, configFile: false, babelrc: false,
    presets: [
      [require("babel-preset-solid"), { moduleName: "@opentui/solid", generate: "universal" }],
      [require("@babel/preset-typescript")],
    ],
  });
  if (!result?.code) throw new Error(`Solid transform produced no code: ${filename}`);
  return result.code;
}

export function solidBuildPlugin(): Plugin {
  return {
    name: "rolebox-solid",
    setup(build) {
      // Keep the bare "solid-js" specifier in the emitted bundle. OpenCode v2
      // runs plugins under OpenTUI's runtime plugin support, which
      // rewrites that specifier to the host's Solid module so the plugin's
      // signals and the JSX runtime share one reactive graph. Rewriting it to
      // "solid-js/dist/solid.js" bypasses that mapping and loads a second Solid
      // copy alongside the host runtime, which leaves signal updates unseen by
      // the rendered sidebar (e.g. the Logs view toggle).
      build.onResolve({ filter: /^solid-js(?:\/store)?$/ }, ({ path }) => ({ path, external: true }));
      build.onLoad({ filter: /\.[jt]sx$/ }, async ({ path }) => ({
        contents: await transformSolid(await readFile(path, "utf8"), path), loader: "js",
      }));
    },
  };
}
