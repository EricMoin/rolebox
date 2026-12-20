import { describe, expect, it } from "vitest";
import { build } from "esbuild";
import { solidBuildPlugin, transformSolid } from "../../scripts/solid-transform.ts";

describe("TUI Solid build transform", () => {
  it("keeps the bare solid-js specifier for the host runtime to share", async () => {
    const transformed = await transformSolid(
      'import { Show } from "solid-js";\nimport { createSignal } from "solid-js";\nexport const view = () => <Show when={createSignal(true)[0]()}>ok</Show>;\n',
      "probe.tsx",
    );
    expect(transformed).toContain('from "solid-js"');
    expect(transformed).not.toContain("solid-js/dist/solid.js");

    const result = await build({
      absWorkingDir: process.cwd(),
      stdin: {
        contents: 'import { createSignal } from "solid-js";\nexport const probe = createSignal(0);\n',
        resolveDir: process.cwd(),
        loader: "js",
      },
      bundle: true,
      write: false,
      format: "esm",
      platform: "node",
      packages: "external",
      plugins: [solidBuildPlugin()],
    });
    const output = result.outputFiles[0]?.text ?? "";
    expect(output).toContain('from "solid-js"');
    expect(output).not.toContain("solid-js/dist/solid.js");
  });
});
