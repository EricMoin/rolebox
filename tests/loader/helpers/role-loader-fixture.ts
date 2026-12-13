/**
 * Shared fixture for the role-loader suites.
 *
 * Installs the role-loader logger capture, isolates each test in its own temp
 * workspace with a fixed HOME, and restores the production logger on file
 * teardown. `tmpDir` is a live module binding updated per test.
 */
import { afterAll, afterEach, beforeEach } from "vitest";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { __setLoggerForTest } from "../../../src/loader/role-loader.js";
import { createSubLogger } from "../../../src/logger.ts";

export const capturedLogs: unknown[][] = [];
export let tmpDir = "";
export const FIXED_HOME = "/home/test";

export function registerRoleLoaderFixture(): void {
  const originalHome = process.env.HOME;

  // Inject a mock logger — tslog "hidden" mode doesn't use console.warn,
  // so we replace the module-level logger via the test hook.
  __setLoggerForTest({
    warn: (...args: unknown[]) => { capturedLogs.push(args); },
    debug: () => {},
    error: (...args: unknown[]) => { capturedLogs.push(args); },
    info: (...args: unknown[]) => { capturedLogs.push(args); },
    silly: () => {},
    trace: () => {},
    fatal: () => {},
    getSubLogger: () => ({}),
    attachTransport: () => {},
  } as any);

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "rolebox-test-"));
    capturedLogs.length = 0;
    process.env.HOME = FIXED_HOME;
  });

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
    if (originalHome === undefined) delete process.env.HOME;
    else process.env.HOME = originalHome;
  });

  afterAll(() => {
    __setLoggerForTest(createSubLogger("role-loader"));
  });
}

export async function writeRoleYaml(
  roleName: string,
  content: string,
): Promise<string> {
  const roleDir = join(tmpDir, roleName);
  mkdirSync(roleDir, { recursive: true });
  const yamlPath = join(roleDir, "role.yaml");
  await writeFile(yamlPath, content, "utf-8");
  return yamlPath;
}

export async function writeSubagentYaml(
  roleName: string,
  subagentName: string,
  content: string,
): Promise<string> {
  const subDir = join(tmpDir, roleName, "subagents", subagentName);
  mkdirSync(subDir, { recursive: true });
  const yamlPath = join(subDir, "role.yaml");
  await writeFile(yamlPath, content, "utf-8");
  return yamlPath;
}
