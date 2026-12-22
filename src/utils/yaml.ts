/**
 * Safe YAML loading for runtime role files.
 *
 * js-yaml's exception message embeds a windowed copy of the offending source
 * line, which can expose URL credentials or raw control characters. Loader
 * diagnostics keep the parser's reason and position but drop the source
 * snippet and parser buffers.
 *
 * @module
 */

import { load, YAMLException } from "js-yaml";

const CONTROL_CHARACTERS_RE = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g;

function escapeControls(text: string): string {
  return text.replace(CONTROL_CHARACTERS_RE, (ch) => {
    const code = ch.codePointAt(0)!.toString(16).padStart(2, "0").toUpperCase();
    return `\\x${code}`;
  });
}

export function parseYamlSafe(yaml: string): unknown {
  try {
    return load(yaml);
  } catch (error) {
    if (error instanceof YAMLException) {
      const reason = escapeControls(error.reason ?? "invalid YAML");
      const mark = error.mark;
      const where =
        mark && typeof mark.line === "number" && typeof mark.column === "number"
          ? ` (line ${mark.line + 1}, column ${mark.column + 1})`
          : "";
      const safe = new Error(`invalid YAML: ${reason}${where}`);
      safe.name = "YAMLException";
      throw safe;
    }
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(`invalid YAML: ${escapeControls(reason)}`);
  }
}
