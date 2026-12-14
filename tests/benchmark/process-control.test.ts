import { afterEach, describe, expect, it } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createIsolatedEnvironment,
  environmentValueForms,
  isOverriddenEnvironment,
} from "../../src/benchmark/process-control.ts";

const roots: string[] = [];
const saved: Record<string, string | undefined> = {};
afterEach(async () => {
  for (const key of ["HOME", "BENCHMARK_ALLOWED_VALUE"]) {
    if (key in saved) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
      delete saved[key];
    }
  }
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

function setEnvironment(name: string, value: string): void {
  if (!(name in saved)) saved[name] = process.env[name];
  process.env[name] = value;
}

describe("benchmark environment value forms", () => {
  it("returns the raw value once when JSON escaping does not change it", () => {
    expect(environmentValueForms("plain-value")).toEqual(["plain-value"]);
    expect(environmentValueForms("value with spaces")).toEqual(["value with spaces"]);
  });

  it("adds the JSON-escaped form so escaped payloads cannot hide a value", () => {
    const value = 'synthetic-"quoted"\\value\nnext';
    const forms = environmentValueForms(value);
    expect(forms).toEqual([value, JSON.stringify(value).slice(1, -1)]);
    expect(forms[1]).not.toBe(value);
    // A serialized payload escapes the value, so the raw form is absent while
    // the escaped form is the one a scanner must match.
    const serialized = JSON.stringify({ output: value });
    expect(serialized).not.toContain(value);
    expect(serialized).toContain(forms[1]!);
  });
});

describe("benchmark isolated environment", () => {
  it("never inherits an overridden directory even when it is explicitly allowed", async () => {
    const root = await mkdtemp(join(tmpdir(), "benchmark-process-control-"));
    roots.push(root);
    setEnvironment("HOME", "/fixture/host-home");
    setEnvironment("BENCHMARK_ALLOWED_VALUE", "allowed-value");
    expect(isOverriddenEnvironment("HOME")).toBe(true);
    expect(isOverriddenEnvironment("BENCHMARK_ALLOWED_VALUE")).toBe(false);
    const environment = await createIsolatedEnvironment(root, [
      "HOME", "ROLEBOX_DATA_DIR", "BENCHMARK_ALLOWED_VALUE",
    ]);
    expect(environment.BENCHMARK_ALLOWED_VALUE).toBe("allowed-value");
    expect(environment.HOME).toBe(join(root, "home"));
    expect(environment.ROLEBOX_DATA_DIR).toBe(join(root, "rolebox-data"));
    expect(environment.ROLEBOX_ENGINE_RECOVERY).toBe("off");
    expect(environment.ROLEBOX_HOT_RELOAD).toBe("false");
  });
});
