import * as clack from '@clack/prompts';
import { templates } from '../../templates/index.ts';
import type { InitConfig, TemplateType } from '../../templates/index.ts';
import { validateInitRoleId, validateInitSubagentName } from './init-utils.ts';
import { escapeForDisplay } from '../../display-safety.ts';

/**
 * Interactive wizard for `rolebox init` — collects role configuration via
 * a series of @clack/prompts steps.
 *
 * @param defaults - Pre-populated values (e.g. from CLI flags).
 * @returns A complete InitConfig, or `null` if the user cancelled.
 */
export async function runInteractiveWizard(
  defaults: Partial<InitConfig>,
): Promise<InitConfig | null> {
  if (!process.stdin.isTTY) {
    throw new Error(
      'Interactive prompts require a TTY. Use --yes for non-interactive mode.',
    );
  }

  clack.intro('rolebox init');

  const templateOrder: TemplateType[] = ['standard', 'minimal', 'subagents'];
  const template = await clack.select({
    message: 'Select a template:',
    options: templateOrder.map((type) => ({
      value: type,
      label: templates[type].label,
      hint: templates[type].description,
    })),
    initialValue: 'standard',
  });

  if (clack.isCancel(template)) {
    clack.cancel('Operation cancelled.');
    return null;
  }

  const name = await clack.text({
    message: 'Role name (e.g. "Code Reviewer"):',
    placeholder: 'My Role',
    defaultValue: defaults.name,
    validate(value = "") {
      if (value.trim().length === 0) {
        return 'Role name must not be empty.';
      }
      const result = validateInitRoleId(value);
      if (!result.ok) return result.error;
    },
  });

  if (clack.isCancel(name)) {
    clack.cancel('Operation cancelled.');
    return null;
  }

  // A failed validation carries no payload: keep the raw input, as before.
  const nameValidation = validateInitRoleId(name);
  const roleId = defaults.roleId ?? (nameValidation.ok ? nameValidation.value.normalized : name);

  const description = await clack.text({
    message: 'Short description:',
    placeholder: 'What does this role do?',
    defaultValue: defaults.description,
  });

  if (clack.isCancel(description)) {
    clack.cancel('Operation cancelled.');
    return null;
  }

  const MODEL_OPTIONS: { value: string; label: string; hint?: string }[] = [
    { value: 'gpt-4o', label: 'GPT-4o' },
    { value: 'gpt-4', label: 'GPT-4' },
    { value: 'claude-3.5-sonnet', label: 'Claude 3.5 Sonnet' },
    { value: 'claude-3-sonnet', label: 'Claude 3 Sonnet' },
    { value: 'claude-opus', label: 'Claude Opus' },
    { value: 'gemini-pro', label: 'Gemini Pro' },
    { value: 'deepseek', label: 'DeepSeek' },
    { value: '__custom__', label: 'Custom...', hint: 'Enter any model name' },
  ];

  const modelChoice = await clack.select({
    message: 'Select default model:',
    options: MODEL_OPTIONS,
    initialValue: defaults.model ?? 'gpt-4o',
  });

  if (clack.isCancel(modelChoice)) {
    clack.cancel('Operation cancelled.');
    return null;
  }

  let model: string | undefined;

  if (modelChoice === '__custom__') {
    const customModel = await clack.text({
      message: 'Enter custom model name:',
      placeholder: 'e.g. llama-3-70b',
    });

    if (clack.isCancel(customModel)) {
      clack.cancel('Operation cancelled.');
      return null;
    }
    model = customModel.trim() || undefined;
  } else {
    model = modelChoice;
  }

  let subagentNames: string[] | undefined;

  if (template === 'subagents') {
    const countStr = await clack.text({
      message: 'Number of subagents:',
      placeholder: '2',
      defaultValue: String(defaults.subagentNames?.length ?? 2),
      validate(value = "") {
        const n = Number(value);
        if (!Number.isInteger(n) || n < 1) {
          return 'Must be a positive integer (e.g. 2).';
        }
        if (n > 10) return 'Maximum 10 subagents.';
      },
    });

    if (clack.isCancel(countStr)) {
      clack.cancel('Operation cancelled.');
      return null;
    }

    const count = Number(countStr);
    subagentNames = [];

    for (let i = 0; i < count; i++) {
      const subName = await clack.text({
        message: `Subagent ${i + 1} name (e.g. "Researcher"):`,
        placeholder: `Subagent ${i + 1}`,
        defaultValue: defaults.subagentNames?.[i],
        validate(value = "") {
          const result = validateInitSubagentName(value);
          if (!result.ok) return result.error;
          for (const existing of subagentNames ?? []) {
            const previous = validateInitSubagentName(existing);
            if (previous.ok && previous.value.normalized === result.value.normalized) {
              return `Duplicate subagent name (normalizes to '${result.value.normalized}').`;
            }
          }
        },
      });

      if (clack.isCancel(subName)) {
        clack.cancel('Operation cancelled.');
        return null;
      }
      const validated = validateInitSubagentName(subName);
      if (!validated.ok) {
        throw new Error(`Invalid subagent name '${escapeForDisplay(subName)}': ${escapeForDisplay(validated.error)}`);
      }
      if (
        subagentNames.some((existing) => {
          const previous = validateInitSubagentName(existing);
          return previous.ok && previous.value.normalized === validated.value.normalized;
        })
      ) {
        throw new Error(
          `Duplicate subagent name '${escapeForDisplay(validated.value.display)}' (normalizes to '${validated.value.normalized}')`,
        );
      }
      subagentNames.push(validated.value.display);
    }
  }

  const previewLines = [
    `Template:     ${template}`,
    `Name:         ${escapeForDisplay(name)}`,
    `Role ID:      ${escapeForDisplay(roleId)}`,
    `Description:  ${escapeForDisplay(description)}`,
    model ? `Model:        ${escapeForDisplay(model)}` : null,
    subagentNames?.length
      ? `Subagents:    ${subagentNames.map(escapeForDisplay).join(', ')}`
      : null,
  ].filter(Boolean) as string[];

  clack.note(previewLines.join('\n'), 'Configuration Preview');

  const confirmed = await clack.confirm({
    message: 'Create this role?',
  });

  if (clack.isCancel(confirmed) || !confirmed) {
    clack.cancel('Operation cancelled.');
    return null;
  }

  clack.outro('Scaffolding role...');

  const config: InitConfig = {
    name,
    roleId,
    description,
  };

  if (model) config.model = model;
  if (subagentNames?.length) config.subagentNames = subagentNames;

  return config;
}
