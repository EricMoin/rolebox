import { afterEach, describe, expect, it } from "vitest";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deriveBenchmarkRunContract } from "../../src/benchmark/run-contract.ts";
import { scaffoldBenchmark } from "../../src/benchmark/scaffold.ts";
import { loadBenchmarkSuite } from "../../src/benchmark/spec.ts";
import type { LoadedBenchmarkSuite } from "../../src/benchmark/types.ts";

const roots: string[] = [];
afterEach(async () => { for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true }); });

const key = "BENCHMARK_RUN_CONTRACT_ESCAPED_SECRET";
const secret = 'fixture-"quoted"\\secret';
const escaped = JSON.stringify(secret).slice(1, -1);

async function loadCodeFix(edit?: (directory: string) => Promise<void>): Promise<LoadedBenchmarkSuite> {
  const root = await mkdtemp(join(tmpdir(), "benchmark-run-contract-"));
  roots.push(root);
  const directory = await scaffoldBenchmark(join(root, "suite"), "code-fix");
  if (edit) await edit(directory);
  const loaded = await loadBenchmarkSuite(directory);
  loaded.suite.host.env = [key];
  return loaded;
}

describe("benchmark run contract secret scanning", () => {
  it("rejects fixture and check inputs carrying a raw or JSON-escaped allowed environment value", async () => {
    const previous = process.env[key];
    process.env[key] = secret;
    try {
      expect(escaped).not.toBe(secret);
      const clean = await loadCodeFix();
      const contract = await deriveBenchmarkRunContract(clean);
      expect(contract.secretValues).toEqual([secret]);

      const rawFixture = await loadCodeFix(async (directory) => {
        await writeFile(join(directory, "fixtures", "sum", "src", "sum.mjs"), `export const leaked = "token=${secret}";\n`);
      });
      await expect(deriveBenchmarkRunContract(rawFixture))
        .rejects.toThrow("Workspace inputs contain an explicitly allowed environment value");

      const escapedFixture = await loadCodeFix(async (directory) => {
        await writeFile(join(directory, "fixtures", "sum", "src", "sum.mjs"), `export const leaked = "${escaped}";\n`);
      });
      await expect(deriveBenchmarkRunContract(escapedFixture))
        .rejects.toThrow("Workspace inputs contain an explicitly allowed environment value");

      const escapedCheck = await loadCodeFix(async (directory) => {
        await writeFile(join(directory, "checks", "sum", "check.mjs"), `// {"token":"${escaped}"}\n`);
      });
      await expect(deriveBenchmarkRunContract(escapedCheck))
        .rejects.toThrow("Workspace inputs contain an explicitly allowed environment value");

      // An unrelated environment value is not an allowed secret and must not reject the suite.
      process.env.BENCHMARK_UNRELATED_ENV_VALUE = "unrelated-value-not-allowed";
      try {
        const cleanAgain = await loadCodeFix();
        await expect(deriveBenchmarkRunContract(cleanAgain)).resolves.toBeDefined();
      } finally {
        delete process.env.BENCHMARK_UNRELATED_ENV_VALUE;
      }
    } finally {
      if (previous === undefined) delete process.env[key]; else process.env[key] = previous;
    }
  });
});
