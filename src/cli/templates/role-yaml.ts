import { dump } from "js-yaml";
import type { InitConfig, TemplateType } from "./types.ts";
import { DEFAULT_FUNCTIONS } from "../../constants.ts";

/** Stable js-yaml options so generated YAML is readable and never wrapped. */
export const ROLE_YAML_DUMP_OPTIONS = {
  lineWidth: -1,
  noRefs: true,
  sortKeys: false,
} as const;

/**
 * Build the role.yaml document for a template. This is the single source of
 * generated role structure; templates serialise it and tests/scaffold compare
 * against it.
 */
export function buildRoleDocument(
  config: InitConfig,
  templateType: TemplateType,
): Record<string, unknown> {
  const base: Record<string, unknown> = {
    name: config.name,
    description: config.description,
    prompt_file: "PROMPT.md",
  };
  if (config.model) base.model = config.model;
  if (config.temperature !== undefined) base.temperature = config.temperature;

  switch (templateType) {
    case "minimal":
      return base;
    case "standard":
      return {
        ...base,
        skills: [],
        functions: [...DEFAULT_FUNCTIONS],
      };
    case "subagents":
      return {
        ...base,
        skills: [],
        functions: [...DEFAULT_FUNCTIONS],
        subagents: (config.subagentNames ?? []).map((name) => ({
          name,
          description: `Sub-agent: ${name}`,
          prompt_file: "PROMPT.md",
        })),
      };
    default: {
      const exhaustive: never = templateType;
      throw new Error(`Unknown template type: ${exhaustive}`);
    }
  }
}

/** Serialise the main role.yaml document. */
export function dumpRoleYaml(config: InitConfig, templateType: TemplateType): string {
  return dump(buildRoleDocument(config, templateType), ROLE_YAML_DUMP_OPTIONS);
}

/** Build/document one file-based subagent's role.yaml. */
export function dumpSubagentRoleYaml(config: InitConfig, displayName: string): string {
  const doc: Record<string, unknown> = {
    name: displayName,
    description: `Sub-agent of ${config.name}`,
    prompt_file: "PROMPT.md",
  };
  if (config.model) doc.model = config.model;
  if (config.temperature !== undefined) doc.temperature = config.temperature;
  return dump(doc, ROLE_YAML_DUMP_OPTIONS);
}
