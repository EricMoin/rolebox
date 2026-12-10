/**
 * File-generation and transactional write core for `rolebox init`.
 *
 * The template definitions in `src/cli/templates/` are the single source of
 * generated file content. This module renders a template into an in-memory file
 * map, validates every path, then publishes it atomically: a new target is
 * renamed into place, an existing target is updated file-by-file with backups
 * and rollback.
 *
 * @module
 */

import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, renameSync, rmSync, rmdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { templates } from "../../templates/index.ts";
import type { InitConfig, TemplateFile, TemplateRenderContext, TemplateType } from "../../templates/index.ts";
import { validateInitSubagentName } from "./init-utils.ts";
import { removeTreeBestEffort } from "../../fs-utils.ts";
import { escapeErrorForDisplay, sanitizeErrorForDisplay, sanitizeTextForDisplay } from "../../display-safety.ts";

function templateFile(templateType: TemplateType, relativePath: string): TemplateFile {
  const template = templates[templateType];
  const file = template?.files.find((entry) => entry.relativePath === relativePath);
  if (!file) throw new Error(`Template '${templateType}' has no ${relativePath}`);
  return file;
}

function renderContent(
  file: TemplateFile,
  config: InitConfig,
  context?: TemplateRenderContext,
): string {
  return typeof file.content === "string" ? file.content : file.content(config, context);
}

/**
 * Render a template's role.yaml (compatibility wrapper over the template
 * definition; there is no second generator).
 */
export function generateRoleYaml(config: InitConfig, templateType: TemplateType): string {
  return renderContent(templateFile(templateType, "role.yaml"), config);
}

/** Render a template's PROMPT.md (compatibility wrapper over the template). */
export function generatePromptFile(config: InitConfig, templateType: TemplateType): string {
  return renderContent(templateFile(templateType, "PROMPT.md"), config);
}

interface RenderedFile {
  relativePath: string;
  content: string;
}

interface NamedSubagent {
  normalized: string;
  display: string;
}

function validateSubagentNames(config: InitConfig): NamedSubagent[] {
  const raw = config.subagentNames ?? [];
  if (raw.length > 10) {
    throw new Error("A role may define at most 10 subagents");
  }
  const seen = new Map<string, string>();
  const result: NamedSubagent[] = [];
  for (const name of raw) {
    const validation = validateInitSubagentName(name);
    if (!validation.ok) {
      throw new Error(
        `Invalid subagent name '${sanitizeTextForDisplay(name)}': ${sanitizeTextForDisplay(validation.error)}`,
      );
    }
    const { normalized, display } = validation.value;
    const previous = seen.get(normalized);
    if (previous !== undefined) {
      throw new Error(
        `Duplicate subagent name '${sanitizeTextForDisplay(display)}' (normalizes to '${sanitizeTextForDisplay(normalized)}')`,
      );
    }
    seen.set(normalized, display);
    result.push({ normalized, display });
  }
  return result;
}

function validateRelativePath(relativePath: string, targetDir: string): string[] {
  if (relativePath === "" || relativePath.includes("\\") || relativePath.includes("\0")) {
    throw new Error(`Unsafe template file path '${sanitizeTextForDisplay(relativePath)}'`);
  }
  if (relativePath.startsWith("/") || /^[A-Za-z]:/.test(relativePath)) {
    throw new Error(`Absolute template file path '${sanitizeTextForDisplay(relativePath)}' is not allowed`);
  }
  const segments = relativePath.split("/");
  if (segments.some((segment) => segment === "" || segment === "." || segment === "..")) {
    throw new Error(`Unsafe template file path '${sanitizeTextForDisplay(relativePath)}'`);
  }
  const root = resolve(targetDir);
  const destination = resolve(root, ...segments);
  if (destination !== root && !destination.startsWith(root.endsWith(sep) ? root : root + sep)) {
    throw new Error(`Template file path '${sanitizeTextForDisplay(relativePath)}' escapes the target directory`);
  }
  return segments;
}

function renderTemplateFiles(
  targetDir: string,
  config: InitConfig,
  templateType: TemplateType,
): Map<string, string> {
  const template = templates[templateType];
  if (!template) throw new Error(`Unknown template type: ${templateType}`);
  const subagents = validateSubagentNames(config);
  const files = new Map<string, string>();

  const add = (relativePath: string, content: string): void => {
    validateRelativePath(relativePath, targetDir);
    if (files.has(relativePath)) {
      throw new Error(`Template renders duplicate file path '${sanitizeTextForDisplay(relativePath)}'`);
    }
    files.set(relativePath, content);
  };

  for (const file of template.files) {
    if (file.relativePath.includes("{name}")) {
      for (const subagent of subagents) {
        const relativePath = file.relativePath.replace(/\{name\}/g, subagent.normalized);
        add(
          relativePath,
          renderContent(file, config, {
            subagentName: subagent.display,
            subagentId: subagent.normalized,
          }),
        );
      }
      continue;
    }
    add(file.relativePath, renderContent(file, config));
  }

  return files;
}

function ensureParentDirectory(parent: string): { createdRoot?: string } {
  if (existsSync(parent)) return {};
  let createdRoot = parent;
  for (;;) {
    const next = dirname(createdRoot);
    if (next === createdRoot || existsSync(next)) break;
    createdRoot = next;
  }
  mkdirSync(parent, { recursive: true });
  return { createdRoot };
}

interface BackupMove {
  destination: string;
  backupPath: string;
}

/**
 * Create all template files under `targetDir` transactionally.
 *
 * A missing target is published with one rename; an existing target is
 * updated file by file with a backup and rollback, so a failure never leaves a
 * half-written role.
 */
export async function scaffoldRole(
  targetDir: string,
  config: InitConfig,
  templateType: TemplateType,
): Promise<void> {
  let rendered: Map<string, string>;
  try {
    rendered = renderTemplateFiles(targetDir, config, templateType);
  } catch (error) {
    throw new Error(
      `Cannot scaffold role at ${sanitizeTextForDisplay(targetDir)}: ${escapeErrorForDisplay(error)}`,
      { cause: sanitizeErrorForDisplay(error) },
    );
  }

  const parent = dirname(resolve(targetDir));
  let createdRoot: string | undefined;
  let staging: string | undefined;
  try {
    const creation = ensureParentDirectory(parent);
    createdRoot = creation.createdRoot;
    staging = mkdtempSync(join(parent, ".rolebox-init-"));

    for (const [relativePath, content] of rendered) {
      const destination = join(staging, ...relativePath.split("/"));
      mkdirSync(dirname(destination), { recursive: true });
      writeFileSync(destination, content, "utf-8");
    }

    const targetExists = lstatSync(targetDir, { throwIfNoEntry: false }) !== undefined;
    if (!targetExists) {
      try {
        renameSync(staging, targetDir);
        staging = undefined;
        return;
      } catch (error) {
        if (lstatSync(targetDir, { throwIfNoEntry: false }) !== undefined) {
          throw new Error(`Target directory ${sanitizeTextForDisplay(targetDir)} appeared while scaffolding; refusing to overwrite it`);
        }
        throw error;
      }
    }

    await commitIntoExistingTarget(targetDir, parent, staging, rendered);
    removeTreeBestEffort(staging);
    staging = undefined;
  } catch (error) {
    if (staging !== undefined) removeTreeBestEffort(staging);
    if (createdRoot !== undefined && lstatSync(targetDir, { throwIfNoEntry: false }) === undefined) {
      removeTreeBestEffort(createdRoot);
    }
    if (error instanceof Error && error.message.startsWith("Cannot scaffold role at")) throw error;
    throw new Error(
      `Cannot scaffold role at ${sanitizeTextForDisplay(targetDir)}: ${escapeErrorForDisplay(error)}`,
      { cause: sanitizeErrorForDisplay(error) },
    );
  }
}

async function commitIntoExistingTarget(
  targetDir: string,
  parent: string,
  staging: string,
  rendered: Map<string, string>,
): Promise<void> {
  const targetStat = lstatSync(targetDir);
  if (!targetStat.isDirectory()) {
    throw new Error(`${sanitizeTextForDisplay(targetDir)} exists but is not a directory`);
  }

  const originalModes = new Map<string, number>();
  for (const relativePath of rendered.keys()) {
    const segments = relativePath.split("/");
    let current = targetDir;
    for (let i = 0; i < segments.length - 1; i++) {
      current = join(current, segments[i]!);
      const stat = lstatSync(current, { throwIfNoEntry: false });
      if (stat !== undefined && !stat.isDirectory()) {
        throw new Error(
          `Cannot create '${sanitizeTextForDisplay(relativePath)}': '${sanitizeTextForDisplay(current)}' is not a directory`,
        );
      }
    }
    const destination = join(targetDir, ...segments);
    const stat = lstatSync(destination, { throwIfNoEntry: false });
    if (stat?.isDirectory()) {
      throw new Error(
        `Cannot write file '${sanitizeTextForDisplay(relativePath)}': a directory exists at the destination`,
      );
    }
    if (stat !== undefined) originalModes.set(relativePath, stat.mode);
  }

  let backupDir: string;
  try {
    backupDir = mkdtempSync(join(parent, ".rolebox-init-backup-"));
  } catch (error) {
    throw new Error(
      `Cannot create a backup directory for ${sanitizeTextForDisplay(targetDir)}: ${escapeErrorForDisplay(error)}`,
      { cause: sanitizeErrorForDisplay(error) },
    );
  }

  const createdDirs: string[] = [];
  const placed: string[] = [];
  const backups: BackupMove[] = [];
  let currentRelative = "";
  let preserveBackup = false;

  try {
    for (const relativePath of rendered.keys()) {
      currentRelative = relativePath;
      const segments = relativePath.split("/");
      let current = targetDir;
      for (let i = 0; i < segments.length - 1; i++) {
        current = join(current, segments[i]!);
        const existing = lstatSync(current, { throwIfNoEntry: false });
        if (existing === undefined) {
          mkdirSync(current);
          createdDirs.push(current);
        }
      }

      const destination = join(targetDir, ...segments);
      const stagedFile = join(staging, ...segments);
      const mode = originalModes.get(relativePath);
      if (mode !== undefined) {
        try {
          chmodSync(stagedFile, mode);
        } catch {
          // Mode preservation is best-effort; the write itself still succeeds.
        }
      }

      if (lstatSync(destination, { throwIfNoEntry: false }) !== undefined) {
        const backupPath = join(backupDir, ...segments);
        mkdirSync(dirname(backupPath), { recursive: true });
        renameSync(destination, backupPath);
        backups.push({ destination, backupPath });
      }
      renameSync(stagedFile, destination);
      placed.push(destination);
    }
  } catch (error) {
    for (const destination of placed.reverse()) {
      try {
        rmSync(destination, { force: true });
      } catch {
        // Rollback is best-effort and must not mask the primary error.
      }
    }
    for (const { destination, backupPath } of backups.reverse()) {
      try {
        if (lstatSync(destination, { throwIfNoEntry: false }) !== undefined) {
          rmSync(destination, { force: true, recursive: true });
        }
        renameSync(backupPath, destination);
      } catch {
        // Leave the backup for manual recovery; the primary error still wins.
        preserveBackup = true;
      }
    }
    for (const directory of createdDirs.reverse()) {
      try {
        mkdirSync(directory, { recursive: true });
        rmdirSync(directory);
      } catch {
        // Not empty (or already gone): leave it.
      }
    }
    throw new Error(
      `Cannot write '${sanitizeTextForDisplay(currentRelative)}' under ${sanitizeTextForDisplay(targetDir)}: ${escapeErrorForDisplay(error)}`,
      { cause: sanitizeErrorForDisplay(error) },
    );
  } finally {
    if (!preserveBackup) removeTreeBestEffort(backupDir);
  }
}
