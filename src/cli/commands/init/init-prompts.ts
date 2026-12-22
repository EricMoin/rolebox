import { templates } from '../../templates/index.ts';
import type { InitConfig, TemplateType } from '../../templates/index.ts';
import { validateInitRoleId, validateInitSubagentName } from './init-utils.ts';
import { escapeForDisplay } from '../../display-safety.ts';
import { fullPrompts, requireInteractive } from '../../support/prompt.ts';
import { SyncTarget } from '../../../constants.ts';
import { scanModelsForTarget, type ModelOption } from '../../../platform/model-catalog/index.ts';
import { validateModelId } from '../../role-models.ts';

const clack = fullPrompts;
const CUSTOM_MODEL = '__custom__';

function modelLabel(model: ModelOption): string {
  return model.provider.length > 0 ? `${model.name} (${model.provider})` : model.name;
}

/** Interactive wizard options supplied by the command line. */
export interface InteractiveWizardOptions {
  /** Template already selected on the CLI; skips the template prompt. */
  readonly template?: TemplateType;
}

/** Result of the interactive wizard: the InitConfig plus selected template. */
export interface InteractiveWizardResult extends InitConfig {
  readonly template: TemplateType;
}

/**
 * Interactive wizard for `rolebox init` — collects role configuration via
 * a series of @clack/prompts steps.
 *
 * @param defaults - Pre-populated values (e.g. from CLI flags).
 * @param options - Template already chosen on the command line, if any.
 * @returns The selected template and complete InitConfig, or `null` if the
 *   user cancelled.
 */
export async function runInteractiveWizard(
  defaults: Partial<InitConfig>,
  options: InteractiveWizardOptions = {},
): Promise<InteractiveWizardResult | null> {
  requireInteractive('Interactive prompts require a TTY. Use --yes for non-interactive mode.');

  clack.intro('rolebox init');

  let template: TemplateType;
  if (options.template !== undefined) {
    template = options.template;
  } else {
    const templateOrder: TemplateType[] = ['standard', 'minimal', 'subagents'];
    const selected = await clack.select({
      message: 'Select a template:',
      options: templateOrder.map((type) => ({
        value: type,
        label: templates[type].label,
        hint: templates[type].description,
      })),
      initialValue: 'standard',
    });

    if (clack.isCancel(selected)) {
      clack.cancel('Operation cancelled.');
      return null;
    }
    template = selected as TemplateType;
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

  const availableModels = scanModelsForTarget(SyncTarget.Opencode, {
    projectDir: process.cwd(),
  });
  const modelOptions: { value: string; label: string; hint?: string }[] = availableModels.map((entry) => ({
    value: entry.id,
    label: escapeForDisplay(modelLabel(entry)),
  }));
  if (
    defaults.model !== undefined &&
    defaults.model.length > 0 &&
    !modelOptions.some((option) => option.value === defaults.model)
  ) {
    modelOptions.unshift({
      value: defaults.model,
      label: escapeForDisplay(defaults.model),
    });
  }
  modelOptions.push({
    value: CUSTOM_MODEL,
    label: 'Custom...',
    hint: 'Enter any model name',
  });
  const initialModel = defaults.model ?? availableModels[0]?.id ?? CUSTOM_MODEL;

  const modelChoice = await clack.select({
    message: 'Select default model:',
    options: modelOptions,
    initialValue: initialModel,
  });

  if (clack.isCancel(modelChoice)) {
    clack.cancel('Operation cancelled.');
    return null;
  }

  const selectedModel = typeof modelChoice === 'string' ? modelChoice : String(modelChoice);
  let model: string | undefined;

  if (selectedModel === CUSTOM_MODEL) {
    const customModel = await clack.text({
      message: 'Enter custom model name:',
      placeholder: 'e.g. llama-3-70b',
      validate(value = "") {
        const result = validateModelId(value);
        return result.ok ? undefined : result.error;
      },
    });

    if (clack.isCancel(customModel)) {
      clack.cancel('Operation cancelled.');
      return null;
    }
    const rawModel = typeof customModel === 'string' ? customModel : String(customModel);
    const validation = validateModelId(rawModel);
    if (!validation.ok) {
      throw new Error(
        `Invalid model identifier '${escapeForDisplay(rawModel)}': ${escapeForDisplay(validation.error)}`,
      );
    }
    model = validation.value;
  } else {
    const validation = validateModelId(selectedModel);
    if (!validation.ok) {
      throw new Error(
        `Invalid model identifier '${escapeForDisplay(selectedModel)}': ${escapeForDisplay(validation.error)}`,
      );
    }
    model = validation.value;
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

  return { ...config, template };
}
