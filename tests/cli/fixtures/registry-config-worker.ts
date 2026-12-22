import { writeFileSync } from "node:fs";
import {
  registryAddFn,
  registryDefaultFn,
  registryRemoveFn,
} from "../../../src/cli/commands/registry.ts";
import { updateConfig } from "../../../src/cli/config.ts";

const [mode, ...rest] = process.argv.slice(2);

async function main(): Promise<void> {
  if (mode === "add") {
    for (let index = 0; index + 1 < rest.length; index += 2) {
      await registryAddFn(rest[index + 1]!, { name: rest[index]! });
    }
    return;
  }
  if (mode === "remove") {
    for (const name of rest) registryRemoveFn(name);
    return;
  }
  if (mode === "default") {
    registryDefaultFn(rest[0]!);
    return;
  }
  if (mode === "slow-add") {
    const [markerPath, holdMsRaw, name, url] = rest;
    const holdMs = Number(holdMsRaw);
    updateConfig((config) => {
      writeFileSync(markerPath!, "locked\n", "utf-8");
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, holdMs);
      config.registries.push({ name: name!, url: url! });
    });
    return;
  }
  if (mode === "slow-set-ref") {
    const [markerPath, holdMsRaw, name, ref] = rest;
    const holdMs = Number(holdMsRaw);
    updateConfig((config) => {
      writeFileSync(markerPath!, "locked\n", "utf-8");
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, holdMs);
      const entry = config.registries.find((registry) => registry.name === name);
      if (!entry) throw new Error(`unknown registry ${String(name)}`);
      entry.ref = ref!;
    });
    return;
  }
  throw new Error(`unknown registry-config worker mode: ${String(mode)}`);
}

await main();
