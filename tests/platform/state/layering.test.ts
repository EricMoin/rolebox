import { describe, expect, it } from "vitest";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, resolve } from "node:path";

const SRC = resolve(import.meta.dirname, "../../../src");
const SHARED_CONSUMERS = ["tui", "computer", "browse", "entries", "platform"];

function sourceFiles(directory: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(directory)) {
    const path = join(directory, entry);
    if (statSync(path).isDirectory()) files.push(...sourceFiles(path));
    else if (entry.endsWith(".ts") || entry.endsWith(".tsx")) files.push(path);
  }
  return files;
}

describe("state/platform layering", () => {
  it("keeps shared/UI/plugin layers independent from the CLI command layer", () => {
    const offenders: string[] = [];
    const importPattern = /from\s+["']([^"']+)["']/g;
    for (const layer of SHARED_CONSUMERS) {
      for (const file of sourceFiles(join(SRC, layer))) {
        const source = readFileSync(file, "utf-8");
        for (const match of source.matchAll(importPattern)) {
          const specifier = match[1]!;
          if (/(?:^|\/)cli(?:\/|$)/.test(specifier)) {
            offenders.push(`${file.slice(SRC.length + 1)} -> ${specifier}`);
          }
        }
      }
    }
    expect(offenders).toEqual([]);
  });

  it("exposes shared state reader and type modules outside the CLI namespace", () => {
    const reader = readFileSync(join(SRC, "platform/state/reader.ts"), "utf-8");
    const validation = readFileSync(join(SRC, "platform/state/validation.ts"), "utf-8");
    expect(reader).toContain("parseDispatchFile");
    expect(reader).toContain("parseFunctionStateFile");
    expect(validation).toContain("export function parseDispatchFile");
    expect(validation).toContain("export function parseFunctionStateFile");
  });

  it("keeps the computer config read on the shared path module", () => {
    const delivery = readFileSync(join(SRC, "computer/delivery.ts"), "utf-8");
    expect(delivery).toContain('from "../platform/paths.ts"');
    expect(delivery).not.toContain("/cli/");
  });
});
