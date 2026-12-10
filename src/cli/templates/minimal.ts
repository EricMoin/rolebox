/**
 * Minimal scaffold template.
 *
 * A simple role with just a YAML config file and a prompt file.
 * No skills, functions, or subagents.
 *
 * @module
 */

import type { Template, InitConfig } from "./types.ts";
import { dumpRoleYaml } from "./role-yaml.ts";

export const minimalTemplate: Template = {
  type: 'minimal',
  label: 'Minimal Role',
  description:
    'A simple role with just a YAML config file and a prompt file. ' +
    'No skills, functions, or subagents.',
  files: [
    {
      relativePath: 'role.yaml',
      content: (config: InitConfig) => dumpRoleYaml(config, 'minimal'),
    },
    {
      relativePath: 'PROMPT.md',
      content: (config: InitConfig) =>
        [
          `# ${config.name}`,
          '',
          config.description,
          '',
          '## Instructions',
          '',
          'TODO: Write your system prompt here. Define how',
          `**${config.name}** should behave, what output format to use,`,
          'and any constraints it must follow.',
          '',
        ].join('\n'),
    },
  ],
};
