import { afterEach, describe, expect, it } from "vitest";
import { chmod, mkdtemp, mkdir, readFile, rm, stat, symlink, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  materializeBenchmarkRole,
  materializeBenchmarkRoles,
  readBenchmarkRoleConfig,
  snapshotBenchmarkRole,
  snapshotBenchmarkRoles,
  snapshotBenchmarkTargetRoles,
  snapshotBenchmarkJudgeRoles,
  materializeBenchmarkRoleSnapshots,
} from "../../src/benchmark/snapshot.ts";
import { compositeRoleDigest } from "../../src/benchmark/digest.ts";

const roots: string[] = [];
afterEach(async () => { for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true }); });
async function fixture(yaml = "name: Reviewer\nprompt: Review carefully.\n"): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "bench-snapshot-test-")); roots.push(root);
  const role = join(root, "reviewer"); await mkdir(role); await writeFile(join(role, "role.yaml"), yaml); return role;
}

describe("benchmark role snapshot", () => {
  it("derives a sanitized bounded display name from role.yaml metadata", async () => {
    const plain = await snapshotBenchmarkRole(await fixture("name: Reviewer\nprompt: Review your prompt text.\n"));
    expect(plain.displayName).toBe("Reviewer");
    expect(JSON.stringify(plain.displayName)).not.toContain("Review your prompt text");

    const formatted = await snapshotBenchmarkRole(await fixture("name: \"  Review\u200ber\t Name  \"\nprompt: Review.\n"));
    expect(formatted.displayName).toBe("Reviewer Name");

    const long = await snapshotBenchmarkRole(await fixture(`name: "${"N".repeat(260)}"\nprompt: Review.\n`));
    expect(long.displayName).toBe("N".repeat(200));

    // A name that sanitizes to nothing is omitted instead of persisting a
    // control-only label.
    const invisible = await snapshotBenchmarkRole(await fixture("name: \"\u200b\"\nprompt: Review.\n"));
    expect(invisible.displayName).toBeUndefined();
    expect("displayName" in invisible).toBe(false);
  });

  it("keeps the display name deterministic and tied to the role.yaml digest", async () => {
    const first = await snapshotBenchmarkRole(await fixture("name: Reviewer\nprompt: Review.\n"));
    const second = await snapshotBenchmarkRole(await fixture("name: Reviewer\nprompt: Review.\n"));
    expect(second.displayName).toBe(first.displayName);
    expect(second.digest).toBe(first.digest);
    const renamed = await snapshotBenchmarkRole(await fixture("name: Senior Reviewer\nprompt: Review.\n"));
    expect(renamed.displayName).toBe("Senior Reviewer");
    expect(renamed.digest).not.toBe(first.digest);
  });
  it("freezes file contents and hashes assets as well as role.yaml", async () => {
    const role = await fixture();
    await writeFile(join(role, "guide.md"), "first");
    const snapshot = await snapshotBenchmarkRole(role);
    await writeFile(join(role, "guide.md"), "second");
    const destination = join(roots[0], "frozen");
    await materializeBenchmarkRole(snapshot, destination);
    expect(await readFile(join(destination, "reviewer", "guide.md"), "utf8")).toBe("first");
    expect((await snapshotBenchmarkRole(role)).digest).not.toBe(snapshot.digest);
  });
  it("rejects missing skills instead of silently degrading", async () => {
    const role = await fixture("name: Reviewer\nprompt: Review.\nskills: [missing]\n");
    await expect(snapshotBenchmarkRole(role)).rejects.toThrow("Missing local skill");
  });
  it("rejects dependencies outside the role", async () => {
    const role = await fixture("name: Reviewer\nprompt_file: ../outside.md\n");
    await expect(snapshotBenchmarkRole(role)).rejects.toThrow("inside their role");
  });
  it("rejects symlinks without reading their targets", async () => {
    const role = await fixture(); await symlink("/not-a-fixture", join(role, "linked"));
    await expect(snapshotBenchmarkRole(role)).rejects.toThrow("symlinks");
  });
  it("validates explicit reference paths and skill frontmatter references", async () => {
    const role = await fixture("name: Reviewer\nprompt: Review.\nreferences:\n  guide: guide.md\n");
    await writeFile(join(role, "guide.md"), "Reference.");
    expect((await snapshotBenchmarkRole(role)).files.has("guide.md")).toBe(true);
    await writeFile(join(role, "guide.md"), "---\nreferences:\n  outside: ../outside.md\n---\nBody.");
    await expect(snapshotBenchmarkRole(role)).rejects.toThrow("inside their role");
  });
  it("has a path-independent digest", async () => {
    expect((await snapshotBenchmarkRole(await fixture())).digest).toBe((await snapshotBenchmarkRole(await fixture())).digest);
  });
  it("freezes default functions and preserves supported executable bits", async () => {
    const role = await fixture();
    const script = join(role, "check.sh");
    await writeFile(script, "#!/bin/sh\nexit 0\n", { mode: 0o700 });
    const snapshot = await snapshotBenchmarkRole(role);
    expect(snapshot.files.has("functions/plan.md")).toBe(true);
    expect(snapshot.executableFiles.has("check.sh")).toBe(process.platform !== "win32");
    const destination = join(roots[0], "frozen");
    await materializeBenchmarkRole(snapshot, destination);
    expect((await stat(join(destination, "reviewer", "check.sh"))).mode & 0o700).toBe(process.platform === "win32" ? 0o400 : 0o500);
    await chmod(script, 0o600);
    const withoutExecute = await snapshotBenchmarkRole(role);
    expect(withoutExecute.executableFiles.has("check.sh")).toBe(false);
    if (process.platform === "win32") expect(withoutExecute.digest).toBe(snapshot.digest);
    else expect(withoutExecute.digest).not.toBe(snapshot.digest);
  });
  it("rejects prompt-file environment substitutions", async () => {
    const role = await fixture("name: Reviewer\nprompt_file: prompt.md\n");
    await writeFile(join(role, "prompt.md"), "Value: {env:BENCHMARK_KEY}");
    await expect(snapshotBenchmarkRole(role)).rejects.toThrow("environment substitutions");
  });
  it("does not expose malformed YAML contents in diagnostics", async () => {
    const role = await fixture("name: [private-value\n");
    try { await snapshotBenchmarkRole(role); throw new Error("Expected snapshot failure"); }
    catch (error) {
      expect(String(error)).toContain("not valid YAML");
      expect(String(error)).not.toContain("private-value");
    }
  });
  it("rejects non-map references instead of skipping them", async () => {
    const role = await fixture("name: Reviewer\nprompt: Review.\nreferences: [../../outside.md]\n");
    await expect(snapshotBenchmarkRole(role)).rejects.toThrow("mapping");
  });
  it("rejects oversized assets before materializing a role", async () => {
    const role = await fixture();
    await writeFile(join(role, "large.bin"), "");
    await truncate(join(role, "large.bin"), 17 * 1024 * 1024);
    await expect(snapshotBenchmarkRole(role)).rejects.toThrow("size limit");
  });
  it("rejects child identifiers the real role loader would skip", async () => {
    const role = await fixture("name: Reviewer\nprompt: Review.\nsubagents:\n  - name: bad--child\n    prompt: Work.\n");
    await expect(snapshotBenchmarkRole(role)).rejects.toThrow("reserved separator");
  });

  it("rejects non-array role lists, self-contained violations and missing functions", async () => {
    await expect(snapshotBenchmarkRole(await fixture("name: Reviewer\nprompt: Review.\nskills: nope\n"))).rejects.toThrow("must be arrays");
    await expect(snapshotBenchmarkRole(await fixture("name: Reviewer\nprompt: Review.\nopen_roles: [other]\n"))).rejects.toThrow("without open_roles");
    await expect(snapshotBenchmarkRole(await fixture("name: Reviewer\nprompt: Review.\nopencode_skills: [global]\n"))).rejects.toThrow("Copy global skills");
    await expect(snapshotBenchmarkRole(await fixture("name: Reviewer\nprompt: Review.\nfunctions: [missing-function]\n"))).rejects.toThrow("Missing local or built-in function");
  });

  it("rejects missing prompt files and string subagent declarations", async () => {
    await expect(snapshotBenchmarkRole(await fixture("name: Reviewer\nprompt_file: missing.md\n"))).rejects.toThrow("prompt_file is missing");
    await expect(snapshotBenchmarkRole(await fixture("name: Reviewer\nprompt: Review.\nsubagents:\n  - Worker\n"))).rejects.toThrow("file-based subagents");
  });
});

describe("multi-role benchmark snapshots", () => {
  it("freezes the primary and teammates into one deterministic composite digest", async () => {
    const primary = await fixture();
    const root = roots[0]!;
    const author = join(root, "author");
    await mkdir(author);
    await writeFile(join(author, "role.yaml"), "name: Author\nprompt: Write.\nmodel: example-provider/model-name\n");
    const set = await snapshotBenchmarkRoles(primary, [author]);
    expect(set.primary).toBe("reviewer");
    expect(set.roles.map(role => role.roleId)).toEqual(["author", "reviewer"]);
    expect(set.digest).toBe(compositeRoleDigest(set.roles.map(role => ({ id: role.roleId, digest: role.digest }))));
    expect((await snapshotBenchmarkRoles(primary, [author])).digest).toBe(set.digest);

    const destination = join(root, "frozen-roles");
    await materializeBenchmarkRoles(set, destination);
    expect(await readFile(join(destination, "author", "role.yaml"), "utf8")).toContain("Author");
    expect(await readFile(join(destination, "reviewer", "role.yaml"), "utf8")).toContain("Reviewer");

    await writeFile(join(author, "guide.md"), "author guidance");
    expect((await snapshotBenchmarkRoles(primary, [author])).digest).not.toBe(set.digest);
  });

  it("rejects duplicate role ids and a teammate snapshot failure", async () => {
    const primary = await fixture();
    const root = roots[0]!;
    const nested = join(root, "nested", "reviewer");
    await mkdir(nested, { recursive: true });
    await writeFile(join(nested, "role.yaml"), "name: Nested\nprompt: Review.\n");
    await expect(snapshotBenchmarkRoles(primary, [nested])).rejects.toThrow("unique across the primary and teammates");
    const broken = join(root, "broken");
    await mkdir(broken);
    await expect(snapshotBenchmarkRoles(primary, [broken])).rejects.toThrow("missing role.yaml");
  });

  it("validates custom hook modules and known events inside the role snapshot", async () => {
    const role = await fixture([
      "name: Reviewer",
      "prompt: Review.",
      "hooks:",
      "  custom:",
      "    - name: record-tool",
      "      events: [tool.execute.after]",
      "      module: hooks/record.mjs",
    ].join("\n"));
    await mkdir(join(role, "hooks"));
    await writeFile(join(role, "hooks", "record.mjs"), "export function onToolAfter(){}\n");
    expect((await snapshotBenchmarkRole(role)).files.has("hooks/record.mjs")).toBe(true);

    await writeFile(join(role, "hooks", "record.mjs"), "");
    await rm(join(role, "hooks", "record.mjs"));
    await expect(snapshotBenchmarkRole(role)).rejects.toThrow("custom hook module is missing");

    await writeFile(join(role, "hooks", "record.mjs"), "export function onToolAfter(){}\n");
    await writeFile(join(role, "role.yaml"), [
      "name: Reviewer", "prompt: Review.", "hooks:", "  custom:",
      "    - name: record-tool", "      events: [not.a.real.event]", "      module: hooks/record.mjs",
    ].join("\n"));
    await expect(snapshotBenchmarkRole(role)).rejects.toThrow("must declare known events");

    await writeFile(join(role, "role.yaml"), [
      "name: Reviewer", "prompt: Review.", "hooks:", "  custom:",
      "    - name: record-tool", "      events: [event]", "      module: /absolute/record.mjs",
    ].join("\n"));
    await expect(snapshotBenchmarkRole(role)).rejects.toThrow("must use a relative module path");

    await writeFile(join(role, "role.yaml"), [
      "name: Reviewer", "prompt: Review.", "hooks:", "  custom:",
      "    - name: record-tool", "      events: [event]", "      module: ../outside.mjs",
    ].join("\n"));
    await expect(snapshotBenchmarkRole(role)).rejects.toThrow("inside their role directory");
  });

  it("reads a role configuration through the shared snapshot helper", async () => {
    const role = await fixture("name: Reviewer\nprompt: Review.\nmodel: example-provider/model-name\n");
    expect(await readBenchmarkRoleConfig(role)).toMatchObject({ name: "Reviewer", model: "example-provider/model-name" });
    await writeFile(join(role, "role.yaml"), "- not\n- a\n- mapping\n");
    await expect(readBenchmarkRoleConfig(role)).rejects.toThrow("must be a mapping");
  });
});

describe("benchmark judge role snapshots", () => {
  it("reuses a known snapshot and rejects digest drift or identity mismatch", async () => {
    const role = await fixture("name: Reviewer\nprompt: Review.\nmodel: example-provider/model-name\n");
    const snapshot = await snapshotBenchmarkRole(role);
    const known = new Map([[resolve(role), snapshot]]);
    const roles = [{ id: "reviewer", directory: role, digest: snapshot.digest }];
    expect(await snapshotBenchmarkJudgeRoles(roles, known)).toEqual([snapshot]);

    // A known snapshot is reused without reading the source again.
    await rm(join(role, "role.yaml"));
    expect(await snapshotBenchmarkJudgeRoles(roles, known)).toEqual([snapshot]);
    await expect(snapshotBenchmarkJudgeRoles([{ ...roles[0]!, digest: "0".repeat(64) }], known))
      .rejects.toThrow('Judge role "reviewer" changed after the suite was loaded');
    await expect(snapshotBenchmarkJudgeRoles([{ ...roles[0]!, id: "other" }], known))
      .rejects.toThrow('Judge role "other" does not match its snapshot');
    // Without a known snapshot a missing directory is a snapshot failure.
    await expect(snapshotBenchmarkJudgeRoles(roles)).rejects.toThrow("role.yaml");
  });

  it("snapshots a judge-only directory and detects edits after the load digest", async () => {
    const role = await fixture("name: Reviewer\nprompt: Review.\nmodel: example-provider/model-name\n");
    const snapshot = await snapshotBenchmarkRole(role);
    const roles = [{ id: "reviewer", directory: role, digest: snapshot.digest }];
    expect((await snapshotBenchmarkJudgeRoles(roles))[0]!.digest).toBe(snapshot.digest);
    await writeFile(join(role, "guide.md"), "edited after load");
    await expect(snapshotBenchmarkJudgeRoles(roles))
      .rejects.toThrow('Judge role "reviewer" changed after the suite was loaded');
  });

  it("materializes judge roles under one shared directory without overwriting", async () => {
    const reviewer = await fixture("name: Reviewer\nprompt: Review.\nmodel: example-provider/model-name\n");
    const judgeRoot = join(roots[0]!, "judge");
    await mkdir(judgeRoot);
    await writeFile(join(judgeRoot, "role.yaml"), "name: Judge\nprompt: Judge the answer.\nmodel: example-provider/model-name\n");
    const snapshots = [await snapshotBenchmarkRole(reviewer), await snapshotBenchmarkRole(judgeRoot)];
    const destination = join(roots[0]!, "judge-roles");
    await materializeBenchmarkRoleSnapshots(snapshots, destination);
    expect(await readFile(join(destination, "reviewer", "role.yaml"), "utf8")).toContain("Reviewer");
    expect(await readFile(join(destination, "judge", "role.yaml"), "utf8")).toContain("Judge the answer");
    if (process.platform !== "win32") {
      expect((await stat(join(destination, "judge", "role.yaml"))).mode & 0o777).toBe(0o400);
    }
    // `wx` keeps a second materialization from silently replacing evidence.
    await expect(materializeBenchmarkRoleSnapshots(snapshots, destination)).rejects.toThrow();
  });
});


describe("benchmark matrix role snapshots", () => {
  async function roleDirectory(name: string, prompt: string): Promise<string> {
    const root = await mkdtemp(join(tmpdir(), `bench-snapshot-${name}-`));
    roots.push(root);
    const directory = join(root, name);
    await mkdir(directory);
    await writeFile(join(directory, "role.yaml"), `name: ${name}\nprompt: ${prompt}\n`);
    return directory;
  }

  it("snapshots a single target identically to snapshotBenchmarkRoles", async () => {
    const role = await fixture();
    const direct = await snapshotBenchmarkRoles(role, []);
    const matrix = await snapshotBenchmarkTargetRoles([{ primaryDirectory: role, teammateDirectories: [] }]);
    expect(matrix.targets).toEqual([direct]);
    expect(matrix.union).toEqual(direct);
    expect(matrix.targets[0]!.digest).toBe(compositeRoleDigest(matrix.targets[0]!.roles.map((entry) => ({ id: entry.roleId, digest: entry.digest }))));
  });

  it("deduplicates shared roles across candidates and builds a sorted union set", async () => {
    const alpha = await roleDirectory("alpha", "Alpha prompt.");
    const beta = await roleDirectory("beta", "Beta prompt.");
    const reviewer = await roleDirectory("reviewer", "Review prompt.");
    const result = await snapshotBenchmarkTargetRoles([
      { primaryDirectory: alpha, teammateDirectories: [reviewer] },
      { primaryDirectory: beta, teammateDirectories: [reviewer] },
    ]);
    expect(result.targets).toHaveLength(2);
    expect(result.targets[0]!.primary).toBe("alpha");
    // Temp role directory basenames are the role ids for this fixture.
    expect(result.targets[0]!.roles.map((entry) => entry.roleId).sort()).toEqual(["alpha", "reviewer"]);
    expect(result.targets[1]!.roles.map((entry) => entry.roleId).sort()).toEqual(["beta", "reviewer"]);
    expect(result.targets[0]!.digest).toBe(compositeRoleDigest(result.targets[0]!.roles.map((entry) => ({ id: entry.roleId, digest: entry.digest }))));
    expect(result.targets[1]!.digest).toBe(compositeRoleDigest(result.targets[1]!.roles.map((entry) => ({ id: entry.roleId, digest: entry.digest }))));
    // The union contains each distinct role once, sorted by id, with the shared directory snapshotted once.
    expect(result.union.roles.map((entry) => entry.roleId)).toEqual(["alpha", "beta", "reviewer"]);
    expect(result.union.primary).toBe("alpha");
    expect(result.union.digest).toBe(compositeRoleDigest(result.union.roles.map((entry) => ({ id: entry.roleId, digest: entry.digest }))));
    const reviewerSnapshots = [result.targets[0]!.roles, result.targets[1]!.roles, result.union.roles]
      .flatMap((roles) => roles.filter((entry) => entry.roleId === "reviewer"));
    expect(reviewerSnapshots.every((entry) => entry.digest === reviewerSnapshots[0]!.digest)).toBe(true);
  });

  it("rejects one role id mapped to two different directories and duplicate ids within a target", async () => {
    const first = await mkdtemp(join(tmpdir(), "bench-snapshot-first-"));
    const second = await mkdtemp(join(tmpdir(), "bench-snapshot-second-"));
    roots.push(first, second);
    // Both directories share the basename "shared" so they claim the same role id.
    const sharedA = join(first, "shared");
    const sharedB = join(second, "shared");
    await mkdir(sharedA);
    await mkdir(sharedB);
    await writeFile(join(sharedA, "role.yaml"), "name: A\nprompt: A.\n");
    await writeFile(join(sharedB, "role.yaml"), "name: B\nprompt: B.\n");
    await expect(snapshotBenchmarkTargetRoles([
      { primaryDirectory: sharedA, teammateDirectories: [] },
      { primaryDirectory: sharedB, teammateDirectories: [] },
    ])).rejects.toThrow('Benchmark role id "shared" maps to two different directories');
    await expect(snapshotBenchmarkTargetRoles([
      { primaryDirectory: sharedA, teammateDirectories: [sharedA] },
    ])).rejects.toThrow("Benchmark role ids must be unique across the primary and teammates");
  });
});
