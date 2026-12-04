/**
 * X11 KeySym mapping for RFB / VNC KeyEvent messages (RFC 6143 §7.5.4).
 */

const MODIFIER_KEYSYMS: Record<string, number> = {
  shift: 0xffe1,
  ctrl: 0xffe3,
  control: 0xffe3,
  alt: 0xffe9,
  option: 0xffe9,
  meta: 0xffeb,
  super: 0xffeb,
  cmd: 0xffeb,
  command: 0xffeb,
  win: 0xffeb,
};

const NAMED_KEYSYMS: Record<string, number> = {
  return: 0xff0d,
  enter: 0xff0d,
  tab: 0xff09,
  space: 0x0020,
  escape: 0xff1b,
  esc: 0xff1b,
  backspace: 0xff08,
  delete: 0xffff,
  forwarddelete: 0xffff,
  insert: 0xff63,
  up: 0xff52,
  down: 0xff54,
  left: 0xff51,
  right: 0xff53,
  home: 0xff50,
  end: 0xff57,
  pageup: 0xff55,
  pagedown: 0xff56,
  print: 0xff61,
  capslock: 0xffe5,
  f1: 0xffbe,
  f2: 0xffbf,
  f3: 0xffc0,
  f4: 0xffc1,
  f5: 0xffc2,
  f6: 0xffc3,
  f7: 0xffc4,
  f8: 0xffc5,
  f9: 0xffc6,
  f10: 0xffc7,
  f11: 0xffc8,
  f12: 0xffc9,
};

/** Map a single Unicode character to its X11 KeySym (returns null for ignored CR). */
export function charToKeysym(character: string): number | null {
  if (character === "\r") return null;
  if (character === "\n") return 0xff0d;
  if (character === "\t") return 0xff09;
  const codePoint = character.codePointAt(0);
  if (codePoint === undefined) return null;
  if ((codePoint >= 0x20 && codePoint <= 0x7e) || (codePoint >= 0xa0 && codePoint <= 0xff)) {
    return codePoint;
  }
  if (codePoint >= 0x100 && codePoint <= 0x10ffff) {
    return 0x01000000 | codePoint;
  }
  return null;
}

export type RfbKeyCombo =
  | { readonly modifiers: readonly number[]; readonly key: number }
  | { readonly refusal: string };

/** Parse a `computer_key` list (modifiers first, one final key) into RFB KeySyms. */
export function resolveRfbKeyCombo(keys: readonly string[]): RfbKeyCombo {
  const parts = keys.map(key => key.trim()).filter(key => key.length > 0);
  if (parts.length === 0) return { refusal: 'computer_key needs at least one key name, such as ["ctrl", "shift", "t"].' };
  const modifiers: number[] = [];
  for (const name of parts.slice(0, -1)) {
    const sym = MODIFIER_KEYSYMS[name.toLowerCase()];
    if (sym === undefined) {
      return {
        refusal: `"${name}" is not a modifier, and only the last key of a press may be a normal key (modifiers: ctrl, shift, alt, super/cmd).`,
      };
    }
    modifiers.push(sym);
  }
  const final = parts[parts.length - 1]!;
  const lower = final.toLowerCase();
  if (MODIFIER_KEYSYMS[lower] !== undefined) {
    return { refusal: `"${final}" is a modifier and cannot be the key of a press; put modifiers first and end with a normal key.` };
  }
  const named = NAMED_KEYSYMS[lower];
  if (named !== undefined) return { modifiers, key: named };
  if ([...final].length === 1) {
    const sym = charToKeysym(final);
    if (sym !== null) return { modifiers, key: sym };
  }
  return {
    refusal: `VNC/RFB has no key named "${final}"; pass a single character or one of ${Object.keys(NAMED_KEYSYMS).join(", ")}.`,
  };
}
