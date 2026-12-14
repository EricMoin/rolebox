import { afterEach, describe, expect, it, vi } from "vitest";
import {
  capturedLogs,
  registerRoleLoaderFixture,
  tmpDir,
  writeRoleYaml,
} from "./helpers/role-loader-fixture.ts";

const fglobControl = vi.hoisted(() => ({
  fail: "none" as "none" | "all" | "subagents",
}));

vi.mock("fast-glob", async (importOriginal) => {
  const actual = await importOriginal<{
    default: (patterns: string | string[], options?: unknown) => Promise<string[]>;
  }>();
  const wrapped = async (patterns: string | string[], options?: unknown) => {
    const text = Array.isArray(patterns) ? patterns.join(" ") : String(patterns);
    if (
      fglobControl.fail === "all"
      || (fglobControl.fail === "subagents" && text.includes("subagents/"))
    ) {
      throw new Error("EACCES: simulated scan failure");
    }
    return actual.default(patterns, options);
  };
  return { ...actual, default: wrapped };
});

import { discoverRoles } from "../../src/loader/role-loader.js";

registerRoleLoaderFixture();

afterEach(() => {
  fglobControl.fail = "none";
});

function logText(): string {
  // Keep string fields verbatim: JSON.stringify escapes Windows backslashes,
  // which hides the directory string the warning carries.
  const strings: string[] = [];
  const collect = (value: unknown): void => {
    if (typeof value === "string") strings.push(value);
    else if (Array.isArray(value)) value.forEach(collect);
    else if (value !== null && typeof value === "object") {
      Object.values(value).forEach(collect);
    }
  };
  collect(capturedLogs);
  return strings.join("\n");
}

describe("loader scan failure diagnostics", () => {
  it("warns with the directory and error when role discovery fails", async () => {
    fglobControl.fail = "all";

    const roles = await discoverRoles(tmpDir);

    expect(roles.size).toBe(0);
    const logs = logText();
    expect(logs).toContain("Role discovery scan failed");
    expect(logs).toContain(tmpDir);
    expect(logs).toContain("EACCES: simulated scan failure");
  });

  it("warns when file-based subagent discovery fails and keeps the role", async () => {
    await writeRoleYaml("parent", "name: Parent\nprompt: Parent prompt\n");
    fglobControl.fail = "subagents";

    const roles = await discoverRoles(tmpDir);

    expect(roles.has("parent")).toBe(true);
    expect(roles.get("parent")!.subagents).toBeUndefined();
    const logs = logText();
    expect(logs).toContain("File-based subagent discovery scan failed");
    expect(logs).toContain("parent");
    expect(logs).toContain("EACCES: simulated scan failure");
  });
});
