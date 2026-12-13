import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { discoverRoles, __setLoggerForTest } from "../../src/loader/role-loader.js";
import { createSubLogger } from "../../src/logger.ts";

const logs: unknown[][] = [];
const mockLogger = {
  warn: (...args: unknown[]) => { logs.push(args); },
  debug: () => {},
  error: (...args: unknown[]) => { logs.push(args); },
  info: (...args: unknown[]) => { logs.push(args); },
  silly: () => {},
  trace: () => {},
  fatal: () => {},
  getSubLogger: () => ({}),
  attachTransport: () => {},
} as never;

let dir: string;
const originalHome = process.env.HOME;
beforeEach(() => {
  __setLoggerForTest(mockLogger);
  dir = mkdtempSync(join(tmpdir(), "rolebox-tools-field-"));
  logs.length = 0;
  const home = join(dir, "home");
  mkdirSync(home);
  process.env.HOME = home;
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
  if (originalHome === undefined) delete process.env.HOME;
  else process.env.HOME = originalHome;
  __setLoggerForTest(createSubLogger("role-loader"));
});

async function writeRole(name: string, body: Record<string, unknown>): Promise<void> {
  const root = join(dir, name);
  mkdirSync(root, { recursive: true });
  await writeFile(join(root, "role.yaml"), JSON.stringify(body));
}

describe("tools field normalization", () => {
  it("keeps boolean entries and fails closed on non-boolean values", async () => {
    await writeRole("role", {
      name: "Role",
      prompt: "Run",
      tools: { browse_click: true, "computer_*": "false", memory_read: 1 },
    });
    const role = (await discoverRoles(dir)).get("role")!;
    expect(role.tools).toEqual({ browse_click: true, "computer_*": false, memory_read: false });
    expect(logs.flat().some(line => String(line).includes("non-boolean"))).toBe(true);
  });

  it("normalizes inline and file-based subagent maps the same way", async () => {
    await writeRole("parent", {
      name: "Parent",
      prompt: "Parent",
      subagents: [{ name: "Child", prompt: "Child", tools: { "browse_*": "true" } }],
    });
    const childDir = join(dir, "parent", "subagents", "leaf");
    mkdirSync(childDir, { recursive: true });
    await writeFile(join(childDir, "role.yaml"), JSON.stringify({
      name: "Leaf", prompt: "Leaf", tools: { "*": false, memory_read: "yes" },
    }));
    const role = (await discoverRoles(dir)).get("parent")!;
    expect(role.subagents!.find(s => s.name === "Child")!.tools).toEqual({ "browse_*": false });
    expect(role.subagents!.find(s => s.name === "Leaf")!.tools).toEqual({ "*": false, memory_read: false });
  });

  it("fails closed for non-plain YAML objects such as timestamps and binary values", async () => {
    for (const [name, toolsLine] of [
      ["stamp", "tools: 2025-01-01"],
      ["binary", "tools: !!binary aGk="],
    ] as const) {
      const root = join(dir, name);
      mkdirSync(root, { recursive: true });
      await writeFile(join(root, "role.yaml"), `name: ${name}\nprompt: Run\n${toolsLine}\n`);
      const role = (await discoverRoles(dir)).get(name)!;
      expect(role.tools, name).toEqual({ "*": false });
    }
  });

  it("treats a malformed map as an explicit deny-all rather than unrestricted", async () => {
    await writeRole("broken", { name: "Broken", prompt: "Broken", tools: ["browse_click"] });
    const role = (await discoverRoles(dir)).get("broken")!;
    expect(role.tools).toEqual({ "*": false });
    expect(logs.flat().some(line => String(line).includes("must be a map"))).toBe(true);
  });
});
