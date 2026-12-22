import { describe, it, expect } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { dump } from "js-yaml";
import { isolatedCliEnv, runRoleboxCli } from "../../helpers/cli-process.ts";

interface DoctorRoleJson {
  role: string;
  source?: "local";
  registry?: string;
  version?: string;
  sourcePath?: string;
  path: string;
  ok: boolean;
  loaded: boolean;
  resolved: boolean;
  errors: number;
  warnings: number;
  issues: Array<{
    severity: "error" | "warning";
    code: string;
    message: string;
    asset?: string;
  }>;
}

interface DoctorJson {
  ok: boolean;
  target: string;
  roles: DoctorRoleJson[];
  summary: { roles: number; errors: number; warnings: number };
}

function setupRoot() {
  const root = mkdtempSync(join(tmpdir(), "rolebox-doctor-"));
  const env = isolatedCliEnv(root);
  const configDir = join(root, "config");
  mkdirSync(configDir, { recursive: true });
  const rolesDir = join(root, "data", "roles");

  return {
    root,
    env,
    rolesDir,
    installedRole(registry: string, roleId: string, version: string, roleYaml: unknown): string {
      const dir = join(rolesDir, registry, `${roleId}@${version}`);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "role.yaml"), dump(roleYaml), "utf-8");
      return dir;
    },
    installedRoleRaw(registry: string, roleId: string, version: string, raw: string): string {
      const dir = join(rolesDir, registry, `${roleId}@${version}`);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "role.yaml"), raw, "utf-8");
      return dir;
    },
    localRole(name: string, roleYaml: unknown): string {
      const dir = join(root, "roles", name);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "role.yaml"), dump(roleYaml), "utf-8");
      return dir;
    },
    writeLock(entries: Array<{
      role: string;
      registry: string;
      version: string;
      installedAt?: string;
      integrity?: string;
    }>): void {
      writeFileSync(
        join(configDir, "rolebox.lock"),
        dump({
          version: 1,
          roles: entries.map((entry) => ({
            ...entry,
            installedAt: entry.installedAt ?? "2024-01-01T00:00:00Z",
            integrity: entry.integrity ?? "sha256-test",
          })),
        }),
        "utf-8",
      );
    },
  };
}

function parseDoctor(stdout: string): DoctorJson {
  return JSON.parse(stdout) as DoctorJson;
}

function roleNamed(report: DoctorJson, role: string): DoctorRoleJson {
  const found = report.roles.find((entry) => entry.role === role);
  if (!found) throw new Error(`missing doctor report entry for ${role}`);
  return found;
}

describe("doctor local role directory", () => {
  it("passes a valid role with exit 0 in human and JSON output", () => {
    const fixture = setupRoot();
    try {
      const roleDir = fixture.localRole("good-role", {
        name: "Good Role",
        prompt: "You are a good role.",
      });

      const json = runRoleboxCli(["doctor", "--path", "roles/good-role", "--json"], {
        cwd: fixture.root,
        env: fixture.env,
      });
      expect(json.exitCode, json.stderr).toBe(0);
      expect(json.stderr).toBe("");
      const parsed = parseDoctor(json.stdout);
      expect(parsed).toEqual({
        ok: true,
        target: "opencode",
        roles: [{
          role: "good-role",
          path: roleDir,
          ok: true,
          loaded: true,
          resolved: true,
          errors: 0,
          warnings: 0,
          issues: [],
        }],
        summary: { roles: 1, errors: 0, warnings: 0 },
      });

      const human = runRoleboxCli(["doctor", "--path", "roles/good-role"], {
        cwd: fixture.root,
        env: fixture.env,
      });
      expect(human.exitCode, human.stderr).toBe(0);
      expect(human.stderr).toBe("");
      expect(human.stdout).toContain("Role diagnostics");
      expect(human.stdout).toContain("good-role");
      expect(human.stdout).toContain("1 role(s): 0 error(s), 0 warning(s)");
    } finally {
      rmSync(fixture.root, { recursive: true, force: true });
    }
  });

  it("reports unresolved models as warnings and still exits 0", () => {
    const fixture = setupRoot();
    try {
      fixture.localRole("warning-role", {
        name: "Warning Role",
        prompt: "You are a warning-only role.",
        model: "unknown-provider/unknown-model",
      });

      const json = runRoleboxCli(["doctor", "--path", "roles/warning-role", "--json"], {
        cwd: fixture.root,
        env: fixture.env,
      });
      expect(json.exitCode, json.stderr).toBe(0);
      expect(json.stderr).toBe("");
      const parsed = parseDoctor(json.stdout);
      expect(parsed.ok).toBe(true);
      expect(parsed.summary).toEqual({ roles: 1, errors: 0, warnings: 1 });
      const result = roleNamed(parsed, "warning-role");
      expect(result.ok).toBe(true);
      expect(result.loaded).toBe(true);
      expect(result.resolved).toBe(true);
      expect(result.errors).toBe(0);
      expect(result.warnings).toBe(1);
      expect(result.issues).toEqual([
        expect.objectContaining({
          severity: "warning",
          code: "model-unresolved",
          message: expect.stringContaining("unknown-provider/unknown-model"),
        }),
      ]);
      expect(result.issues[0]!.message).toContain("opencode");
    } finally {
      rmSync(fixture.root, { recursive: true, force: true });
    }
  });

  it("fails a missing local directory with role-directory-missing", () => {
    const fixture = setupRoot();
    try {
      const json = runRoleboxCli(["doctor", "--path", "does-not-exist", "--json"], {
        cwd: fixture.root,
        env: fixture.env,
      });
      expect(json.exitCode).toBe(1);
      expect(json.stderr).toBe("");
      const parsed = parseDoctor(json.stdout);
      expect(parsed.ok).toBe(false);
      expect(parsed.roles).toHaveLength(1);
      const result = parsed.roles[0]!;
      expect(result.role).toBe("does-not-exist");
      expect(result.ok).toBe(false);
      expect(result.loaded).toBe(false);
      expect(result.resolved).toBe(false);
      expect(result.errors).toBe(1);
      expect(result.issues).toEqual([
        expect.objectContaining({
          severity: "error",
          code: "role-directory-missing",
          message: expect.stringContaining("Role directory not found"),
        }),
      ]);
      expect(parsed.summary).toEqual({ roles: 1, errors: 1, warnings: 0 });
    } finally {
      rmSync(fixture.root, { recursive: true, force: true });
    }
  });

  it("reports an unknown transition condition as a warning and exits 0", () => {
    const fixture = setupRoot();
    try {
      const roleDir = fixture.localRole("transition-role", {
        name: "Transition Role",
        prompt: "You are a transition role.",
        functions: ["conditional-fn"],
      });
      mkdirSync(join(roleDir, "functions"), { recursive: true });
      writeFileSync(
        join(roleDir, "functions", "conditional-fn.md"),
        [
          "---",
          "name: conditional-fn",
          "description: Conditional function",
          "transitions:",
          "  - when: \"bogus_condition_xyz()\"",
          "    activate: []",
          "    deactivate: []",
          "---",
          "Run the conditional function.",
          "",
        ].join("\n"),
        "utf-8",
      );

      const json = runRoleboxCli(["doctor", "--path", "roles/transition-role", "--json"], {
        cwd: fixture.root,
        env: fixture.env,
      });
      expect(json.exitCode, json.stderr).toBe(0);
      expect(json.stderr).toBe("");
      const parsed = parseDoctor(json.stdout);
      expect(parsed.ok).toBe(true);
      expect(parsed.summary).toEqual({ roles: 1, errors: 0, warnings: 1 });
      const result = roleNamed(parsed, "transition-role");
      expect(result).toMatchObject({
        ok: true,
        loaded: true,
        resolved: true,
        errors: 0,
        warnings: 1,
      });
      expect(result.issues).toEqual([
        expect.objectContaining({
          severity: "warning",
          code: "condition-unknown",
          message: expect.stringContaining("bogus_condition_xyz"),
          asset: "transition-role/conditional-fn",
        }),
      ]);

      const human = runRoleboxCli(["doctor", "--path", "roles/transition-role"], {
        cwd: fixture.root,
        env: fixture.env,
      });
      expect(human.exitCode, human.stderr).toBe(0);
      expect(human.stdout).toContain("[condition-unknown]");
      expect(human.stdout).toContain("bogus_condition_xyz");
      expect(human.stdout).toContain("0 error(s), 1 warning(s)");
    } finally {
      rmSync(fixture.root, { recursive: true, force: true });
    }
  });

  it("reports a function with a missing required dependency and exits 1", () => {
    const fixture = setupRoot();
    try {
      const roleDir = fixture.localRole("dependency-role", {
        name: "Dependency Role",
        prompt: "You are a dependency role.",
        functions: ["dependent-fn"],
      });
      mkdirSync(join(roleDir, "functions"), { recursive: true });
      writeFileSync(
        join(roleDir, "functions", "dependent-fn.md"),
        [
          "---",
          "name: dependent-fn",
          "description: Depends on another function",
          "requires:",
          "  - missing-dep",
          "---",
          "Run the dependent function.",
          "",
        ].join("\n"),
        "utf-8",
      );

      const json = runRoleboxCli(["doctor", "--path", "roles/dependency-role", "--json"], {
        cwd: fixture.root,
        env: fixture.env,
      });
      expect(json.exitCode).toBe(1);
      expect(json.stderr).toBe("");
      const parsed = parseDoctor(json.stdout);
      expect(parsed.ok).toBe(false);
      expect(parsed.summary).toEqual({ roles: 1, errors: 1, warnings: 0 });
      const result = roleNamed(parsed, "dependency-role");
      expect(result).toMatchObject({
        ok: false,
        loaded: true,
        resolved: true,
        errors: 1,
        warnings: 0,
      });
      expect(result.issues).toEqual([
        expect.objectContaining({
          severity: "error",
          code: "function-requires-missing",
          message: expect.stringContaining("missing-dep"),
          asset: "dependency-role/dependent-fn",
        }),
      ]);

      const human = runRoleboxCli(["doctor", "--path", "roles/dependency-role"], {
        cwd: fixture.root,
        env: fixture.env,
      });
      expect(human.exitCode).toBe(1);
      expect(human.stderr).toBe("");
      expect(human.stdout).toContain("[function-requires-missing]");
      expect(human.stdout).toContain("missing-dep");
    } finally {
      rmSync(fixture.root, { recursive: true, force: true });
    }
  });

  it("reports an unresolved function as function-not-found and exits 1 in human and JSON output", () => {
    const fixture = setupRoot();
    try {
      fixture.localRole("missing-function", {
        name: "Missing Function",
        prompt: "You declare a function that does not exist.",
        functions: ["ghost-fn"],
      });

      const json = runRoleboxCli(["doctor", "--path", "roles/missing-function", "--json"], {
        cwd: fixture.root,
        env: fixture.env,
      });
      expect(json.exitCode).toBe(1);
      expect(json.stderr).toBe("");
      const parsed = parseDoctor(json.stdout);
      expect(parsed.ok).toBe(false);
      expect(parsed.summary).toEqual({ roles: 1, errors: 1, warnings: 0 });
      const result = roleNamed(parsed, "missing-function");
      expect(result).toMatchObject({
        ok: false,
        loaded: true,
        resolved: true,
        errors: 1,
        warnings: 0,
      });
      expect(result.issues).toEqual(expect.arrayContaining([
        expect.objectContaining({
          severity: "error",
          code: "function-not-found",
          message: expect.stringContaining("ghost-fn"),
        }),
      ]));

      const human = runRoleboxCli(["doctor", "--path", "roles/missing-function"], {
        cwd: fixture.root,
        env: fixture.env,
      });
      expect(human.exitCode).toBe(1);
      expect(human.stderr).toBe("");
      expect(human.stdout).toContain("[function-not-found]");
      expect(human.stdout).toContain("ghost-fn");
    } finally {
      rmSync(fixture.root, { recursive: true, force: true });
    }
  });

  it("reports invalid function frontmatter as function-frontmatter and exits 1", () => {
    const fixture = setupRoot();
    try {
      const roleDir = fixture.localRole("invalid-function", {
        name: "Invalid Function",
        prompt: "You declare a function with invalid frontmatter.",
        functions: ["broken-fn"],
      });
      mkdirSync(join(roleDir, "functions"), { recursive: true });
      writeFileSync(
        join(roleDir, "functions", "broken-fn.md"),
        [
          "---",
          "name: broken-fn",
          "description: 123",
          "---",
          "Broken function body.",
          "",
        ].join("\n"),
        "utf-8",
      );

      const json = runRoleboxCli(["doctor", "--path", "roles/invalid-function", "--json"], {
        cwd: fixture.root,
        env: fixture.env,
      });
      expect(json.exitCode).toBe(1);
      expect(json.stderr).toBe("");
      const parsed = parseDoctor(json.stdout);
      expect(parsed.ok).toBe(false);
      const result = roleNamed(parsed, "invalid-function");
      expect(result.ok).toBe(false);
      expect(result.errors).toBeGreaterThanOrEqual(1);
      expect(result.issues).toEqual(expect.arrayContaining([
        expect.objectContaining({
          severity: "error",
          code: "function-frontmatter",
          message: expect.stringContaining("broken-fn"),
        }),
      ]));
      expect(result.issues).toEqual(expect.arrayContaining([
        expect.objectContaining({
          severity: "error",
          code: "function-not-found",
          message: expect.stringContaining("broken-fn"),
        }),
      ]));

      const human = runRoleboxCli(["doctor", "--path", "roles/invalid-function"], {
        cwd: fixture.root,
        env: fixture.env,
      });
      expect(human.exitCode).toBe(1);
      expect(human.stderr).toBe("");
      expect(human.stdout).toContain("[function-frontmatter]");
      expect(human.stdout).toContain("broken-fn");
    } finally {
      rmSync(fixture.root, { recursive: true, force: true });
    }
  });

  it("resolves target-specific global assets for --target pi", () => {
    const fixture = setupRoot();
    try {
      const piDir = join(fixture.root, "home", ".pi", "agent");
      const piSkillDir = join(piDir, "skills", "pi-only-skill");
      mkdirSync(piSkillDir, { recursive: true });
      writeFileSync(
        join(piSkillDir, "SKILL.md"),
        "---\ndescription: Pi-only global skill\n---\nPi skill body\n",
        "utf-8",
      );
      fixture.localRole("target-role", {
        name: "Target Role",
        prompt: "You are a target-aware role.",
        skills: ["pi-only-skill"],
      });
      const env = { ...fixture.env, PI_CODING_AGENT_DIR: piDir };

      const pi = runRoleboxCli(
        ["doctor", "--path", "roles/target-role", "--target", "pi", "--json"],
        { cwd: fixture.root, env },
      );
      expect(pi.exitCode, pi.stderr).toBe(0);
      expect(pi.stderr).toBe("");
      const piReport = parseDoctor(pi.stdout);
      expect(piReport.ok).toBe(true);
      expect(piReport.target).toBe("pi");
      expect(piReport.summary).toEqual({ roles: 1, errors: 0, warnings: 0 });
      expect(roleNamed(piReport, "target-role")).toMatchObject({
        ok: true,
        loaded: true,
        resolved: true,
        errors: 0,
        warnings: 0,
        issues: [],
      });

      const opencode = runRoleboxCli(["doctor", "--path", "roles/target-role", "--json"], {
        cwd: fixture.root,
        env,
      });
      expect(opencode.exitCode).toBe(1);
      expect(opencode.stderr).toBe("");
      const opencodeReport = parseDoctor(opencode.stdout);
      expect(opencodeReport.ok).toBe(false);
      expect(opencodeReport.target).toBe("opencode");
      const opencodeResult = roleNamed(opencodeReport, "target-role");
      expect(opencodeResult).toMatchObject({
        ok: false,
        loaded: true,
        resolved: true,
      });
      expect(opencodeResult.issues).toEqual([
        expect.objectContaining({
          severity: "error",
          code: "skill-not-found",
          message: expect.stringContaining("pi-only-skill"),
        }),
      ]);
    } finally {
      rmSync(fixture.root, { recursive: true, force: true });
    }
  });

  it("rejects conflicting --path/role arguments and unknown targets cleanly", () => {
    const fixture = setupRoot();
    try {
      fixture.localRole("both-role", { name: "Both", prompt: "Both." });
      const both = runRoleboxCli(["doctor", "some-role", "--path", "roles/both-role"], {
        cwd: fixture.root,
        env: fixture.env,
      });
      expect(both.exitCode).toBe(1);
      expect(both.stdout).toBe("");
      expect(both.stderr.trim()).toBe(
        "Error: Pass either a role specifier or --path <role-dir>, not both.",
      );

      const target = runRoleboxCli(
        ["doctor", "--path", "roles/both-role", "--target", "nope", "--json"],
        { cwd: fixture.root, env: fixture.env },
      );
      expect(target.exitCode).toBe(1);
      expect(target.stdout).toBe("");
      expect(target.stderr.trim()).toBe(
        'Error: Unknown target: "nope". Supported targets: opencode, pi, dsh, codex, antigravity',
      );
    } finally {
      rmSync(fixture.root, { recursive: true, force: true });
    }
  });
});

describe("doctor installed roles", () => {
  it("reports YAML, schema, reference, skill, subagent and permission findings with exit 1", () => {
    const fixture = setupRoot();
    try {
      fixture.installedRole("hub", "good-role", "1.0.0", {
        name: "Good Role",
        prompt: "Good.",
      });
      fixture.installedRoleRaw("hub", "bad-yaml", "1.0.0", "name: [unclosed\n");
      fixture.installedRole("hub", "no-prompt", "1.0.0", { name: "No Prompt" });
      fixture.installedRole("hub", "bad-model", "1.0.0", {
        name: "Bad Model",
        prompt: "Bad model.",
        model: 123,
      });
      fixture.installedRole("hub", "bad-permission", "1.0.0", {
        name: "Bad Permission",
        prompt: "Bad permission.",
        permission: "allow-all",
      });
      fixture.installedRole("hub", "bad-tools", "1.0.0", {
        name: "Bad Tools",
        prompt: "Bad tools.",
        tools: { bash: "yes" },
      });
      fixture.installedRole("hub", "missing-reference", "1.0.0", {
        name: "Missing Reference",
        prompt: "Missing reference.",
        references: { guide: "references/nope.md" },
      });
      fixture.installedRole("hub", "missing-skill", "1.0.0", {
        name: "Missing Skill",
        prompt: "Missing skill.",
        skills: ["ghost-skill"],
      });
      fixture.installedRole("hub", "bad-subagent", "1.0.0", {
        name: "Bad Subagent",
        prompt: "Bad subagent.",
        subagents: [{ name: "Child" }],
      });
      fixture.writeLock([
        { role: "good-role", registry: "hub", version: "1.0.0" },
        { role: "bad-yaml", registry: "hub", version: "1.0.0" },
        { role: "no-prompt", registry: "hub", version: "1.0.0" },
        { role: "bad-model", registry: "hub", version: "1.0.0" },
        { role: "bad-permission", registry: "hub", version: "1.0.0" },
        { role: "bad-tools", registry: "hub", version: "1.0.0" },
        { role: "missing-reference", registry: "hub", version: "1.0.0" },
        { role: "missing-skill", registry: "hub", version: "1.0.0" },
        { role: "bad-subagent", registry: "hub", version: "1.0.0" },
      ]);

      const result = runRoleboxCli(["doctor", "--json"], { cwd: fixture.root, env: fixture.env });
      expect(result.exitCode).toBe(1);
      expect(result.stderr).toBe("");
      const report = parseDoctor(result.stdout);
      expect(report.ok).toBe(false);
      expect(report.target).toBe("opencode");
      expect(report.roles).toHaveLength(9);

      const good = roleNamed(report, "good-role");
      expect(good).toMatchObject({
        registry: "hub",
        version: "1.0.0",
        ok: true,
        loaded: true,
        resolved: true,
        errors: 0,
        warnings: 0,
        issues: [],
      });

      const hasIssue = (
        role: string,
        severity: "error" | "warning",
        code: string,
        messagePart: string | RegExp,
      ) => {
        const entry = roleNamed(report, role);
        expect(entry.ok, role).toBe(false);
        expect(entry.errors, role).toBeGreaterThan(0);
        expect(entry.issues, role).toEqual(expect.arrayContaining([
          expect.objectContaining({
            severity,
            code,
            message: typeof messagePart === "string"
              ? expect.stringContaining(messagePart)
              : expect.stringMatching(messagePart),
          }),
        ]));
      };

      hasIssue("bad-yaml", "error", "yaml", /invalid YAML|YAML does not contain an object/);
      hasIssue("no-prompt", "error", "prompt", '"prompt" or "prompt_file"');
      hasIssue("bad-model", "error", "schema", '"model" must be a string');
      hasIssue("bad-permission", "error", "schema", '"permission" must be an object');
      hasIssue("bad-tools", "error", "schema", /invalid non-boolean "tools" entries.*bash/);
      hasIssue("missing-reference", "error", "reference-missing", "references/nope.md");
      hasIssue("missing-skill", "error", "skill-not-found", "ghost-skill");
      hasIssue("bad-subagent", "error", "prompt", /subagent.*Child.*prompt/);

      const expectedErrors = report.roles.reduce((sum, entry) => sum + entry.errors, 0);
      const expectedWarnings = report.roles.reduce((sum, entry) => sum + entry.warnings, 0);
      expect(report.summary).toEqual({
        roles: 9,
        errors: expectedErrors,
        warnings: expectedWarnings,
      });
      expect(report.summary.errors).toBeGreaterThanOrEqual(8);
    } finally {
      rmSync(fixture.root, { recursive: true, force: true });
    }
  });

  it("prints an actionable human finding and exits 1", () => {
    const fixture = setupRoot();
    try {
      fixture.installedRole("hub", "bad-permission", "1.0.0", {
        name: "Bad Permission",
        prompt: "Bad permission.",
        permission: "allow-all",
      });
      fixture.writeLock([{ role: "bad-permission", registry: "hub", version: "1.0.0" }]);

      const result = runRoleboxCli(["doctor", "bad-permission"], {
        cwd: fixture.root,
        env: fixture.env,
      });
      expect(result.exitCode).toBe(1);
      expect(result.stderr).toBe("");
      expect(result.stdout).toContain("bad-permission (hub@1.0.0)");
      expect(result.stdout).toContain("[schema]");
      expect(result.stdout).toContain('"permission" must be an object');
      expect(result.stdout).toContain("1 role(s): 1 error(s), 0 warning(s)");
    } finally {
      rmSync(fixture.root, { recursive: true, force: true });
    }
  });

  it("honors source:role@version selection and reports ambiguity/version mismatches", () => {
    const fixture = setupRoot();
    try {
      fixture.installedRole("hub-a", "shared-role", "1.0.0", {
        name: "Shared A",
        prompt: "Shared A.",
      });
      fixture.installedRole("hub-b", "shared-role", "2.0.0", {
        name: "Shared B",
        prompt: "Shared B.",
      });
      fixture.writeLock([
        { role: "shared-role", registry: "hub-a", version: "1.0.0" },
        { role: "shared-role", registry: "hub-b", version: "2.0.0" },
      ]);

      const ambiguous = runRoleboxCli(["doctor", "shared-role"], {
        cwd: fixture.root,
        env: fixture.env,
      });
      expect(ambiguous.exitCode).toBe(1);
      expect(ambiguous.stdout).toBe("");
      expect(ambiguous.stderr.trim()).toContain(
        "Error: Role 'shared-role' is installed from more than one source: hub-a, hub-b — specify one, e.g. 'rolebox doctor hub-a:shared-role'",
      );

      const mismatch = runRoleboxCli(["doctor", "shared-role@9.9.9"], {
        cwd: fixture.root,
        env: fixture.env,
      });
      expect(mismatch.exitCode).toBe(1);
      expect(mismatch.stdout).toBe("");
      expect(mismatch.stderr.trim()).toContain(
        "Role 'shared-role' is installed at version(s) 1.0.0, 2.0.0, not requested version '9.9.9'.",
      );

      const selected = runRoleboxCli(["doctor", "hub-b:shared-role@2.0.0", "--json"], {
        cwd: fixture.root,
        env: fixture.env,
      });
      expect(selected.exitCode, selected.stderr).toBe(0);
      expect(selected.stderr).toBe("");
      const report = parseDoctor(selected.stdout);
      expect(report.ok).toBe(true);
      expect(report.roles).toHaveLength(1);
      expect(report.roles[0]).toMatchObject({
        role: "shared-role",
        registry: "hub-b",
        version: "2.0.0",
        ok: true,
        loaded: true,
        resolved: true,
        errors: 0,
        warnings: 0,
      });
    } finally {
      rmSync(fixture.root, { recursive: true, force: true });
    }
  });
});

describe("doctor registered local roles", () => {
  it("diagnoses a registered local role from its authored sourcePath", () => {
    const fixture = setupRoot();
    try {
      const roleDir = fixture.localRole("registered-local", {
        name: "Registered Local",
        prompt: "You are the registered local role.",
      });
      writeFileSync(
        join(fixture.root, "config", "rolebox.lock"),
        dump({
          version: 1,
          roles: [{
            role: "registered-local",
            source: "local",
            sourcePath: roleDir,
            installedAt: "2024-01-01T00:00:00Z",
          }],
        }),
        "utf-8",
      );

      const json = runRoleboxCli(["doctor", "registered-local", "--json"], {
        cwd: fixture.root,
        env: fixture.env,
      });
      expect(json.exitCode, json.stderr).toBe(0);
      expect(json.stderr).toBe("");
      const parsed = parseDoctor(json.stdout);
      expect(parsed.ok).toBe(true);
      expect(parsed.summary).toEqual({ roles: 1, errors: 0, warnings: 0 });
      expect(parsed.roles[0]).toMatchObject({
        role: "registered-local",
        source: "local",
        sourcePath: roleDir,
        path: roleDir,
        ok: true,
        loaded: true,
        resolved: true,
        errors: 0,
        warnings: 0,
      });
      expect(parsed.roles[0]).not.toHaveProperty("registry");
      expect(parsed.roles[0]).not.toHaveProperty("version");

      const human = runRoleboxCli(["doctor", "local:registered-local"], {
        cwd: fixture.root,
        env: fixture.env,
      });
      expect(human.exitCode, human.stderr).toBe(0);
      expect(human.stderr).toBe("");
      expect(human.stdout).toContain("registered-local (local)");
      expect(human.stdout).toContain(roleDir);
    } finally {
      rmSync(fixture.root, { recursive: true, force: true });
    }
  });
});

describe("doctor selector compatibility", () => {
  it("handles a registry literally named local when no local registration exists", () => {
    const fixture = setupRoot();
    try {
      const roleDir = fixture.installedRole("local", "x", "1.0.0", {
        name: "Registry Local X",
        prompt: "You are registry x.",
      });
      fixture.writeLock([{ role: "x", registry: "local", version: "1.0.0" }]);

      const json = runRoleboxCli(["doctor", "local:x", "--json"], {
        cwd: fixture.root,
        env: fixture.env,
      });
      expect(json.exitCode, json.stderr).toBe(0);
      expect(json.stderr).toBe("");
      const parsed = parseDoctor(json.stdout);
      expect(parsed.ok).toBe(true);
      expect(parsed.roles).toHaveLength(1);
      expect(parsed.roles[0]).toMatchObject({
        role: "x",
        registry: "local",
        version: "1.0.0",
        path: roleDir,
        ok: true,
        loaded: true,
        resolved: true,
      });
      expect(parsed.roles[0]).not.toHaveProperty("source");
      expect(parsed.roles[0]).not.toHaveProperty("sourcePath");

      const human = runRoleboxCli(["doctor", "local:x"], {
        cwd: fixture.root,
        env: fixture.env,
      });
      expect(human.exitCode, human.stderr).toBe(0);
      expect(human.stderr).toBe("");
      expect(human.stdout).toContain("x (local@1.0.0)");
      expect(human.stdout).toContain(roleDir);
    } finally {
      rmSync(fixture.root, { recursive: true, force: true });
    }
  });

  it("selects the matching registry copy by @version in a mixed local+registry lock", () => {
    const fixture = setupRoot();
    try {
      const localDir = fixture.localRole("shared-role", {
        name: "Local Shared",
        prompt: "You are the local copy.",
      });
      const registryDir = fixture.installedRole("hub", "shared-role", "1.0.0", {
        name: "Registry Shared",
        prompt: "You are the registry copy.",
      });
      writeFileSync(
        join(fixture.root, "config", "rolebox.lock"),
        dump({
          version: 1,
          roles: [
            {
              role: "shared-role",
              registry: "hub",
              version: "1.0.0",
              installedAt: "2024-01-01T00:00:00Z",
              integrity: "sha256-shared",
            },
            {
              role: "shared-role",
              source: "local",
              sourcePath: localDir,
              installedAt: "2025-01-01T00:00:00Z",
            },
          ],
        }),
        "utf-8",
      );

      const result = runRoleboxCli(["doctor", "shared-role@1.0.0", "--json"], {
        cwd: fixture.root,
        env: fixture.env,
      });
      expect(result.exitCode, result.stderr).toBe(0);
      expect(result.stderr).toBe("");
      const parsed = parseDoctor(result.stdout);
      expect(parsed.ok).toBe(true);
      expect(parsed.roles).toHaveLength(1);
      expect(parsed.roles[0]).toMatchObject({
        role: "shared-role",
        registry: "hub",
        version: "1.0.0",
        path: registryDir,
        ok: true,
        loaded: true,
        resolved: true,
      });
      expect(parsed.roles[0]).not.toHaveProperty("source");
      expect(parsed.roles[0]).not.toHaveProperty("sourcePath");
    } finally {
      rmSync(fixture.root, { recursive: true, force: true });
    }
  });
});
