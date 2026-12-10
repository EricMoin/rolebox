/**
 * Defensive reads of the dialog snapshot surfaced to the model.
 *
 * Playwright rejects dialog accessors after the dialog vanished, so each field
 * is read independently with a generic fallback instead of one shared catch
 * that loses the fields already read.
 */

export interface DialogInfo {
  type: string;
  message: string;
  defaultValue: string;
}

export interface DialogLikeForInfo {
  type(): string;
  message(): string;
  defaultValue?(): string;
}

function readField(read: () => string, fallback: string): string {
  try {
    return read();
  } catch {
    return fallback;
  }
}

export function readDialogInfo(dialog: DialogLikeForInfo): DialogInfo {
  return {
    type: readField(() => dialog.type(), "dialog"),
    message: readField(() => dialog.message(), ""),
    defaultValue: readField(() => dialog.defaultValue?.() ?? "", ""),
  };
}
