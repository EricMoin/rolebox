/**
 * Skill names are single path components: they are joined into role/global
 * skill directories and into generated symlink entry names. Restrict names to
 * ASCII letters/digits/`.`/`_`/`-`, starting with a letter or digit, so path
 * separators, leading dots and `~` (the separator used by generated subagent
 * entry names) cannot appear in a skill name. Platform-specific reserved names
 * and trailing dots are not rejected here.
 */
const SKILL_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const MAX_SKILL_NAME_LENGTH = 200;

export function isValidSkillName(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= MAX_SKILL_NAME_LENGTH &&
    SKILL_NAME_RE.test(value)
  );
}

/** Split a raw `skills`/`opencode_skills` value into valid and rejected names. */
export function splitSkillNames(value: unknown): {
  names: string[];
  rejected: unknown[];
  malformed: boolean;
} {
  if (!Array.isArray(value)) {
    return { names: [], rejected: [], malformed: value !== undefined };
  }
  const names: string[] = [];
  const rejected: unknown[] = [];
  for (const entry of value) {
    if (isValidSkillName(entry)) names.push(entry);
    else rejected.push(entry);
  }
  return { names, rejected, malformed: false };
}
