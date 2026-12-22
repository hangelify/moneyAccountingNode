import { ValidateBy, ValidationOptions, buildMessage } from 'class-validator';

const IS_SAFE_NAME = 'isSafeName';

const ALLOWED_PLAIN = /[\p{L}\p{M}\p{N} &\-,.()'/]/u;
const EMOJI =
  /[\p{Extended_Pictographic}\p{Emoji_Modifier}\u{1F1E6}-\u{1F1FF}]/u;
const ZWJ = 0x200d;
const VS16 = 0xfe0f;

// Variation selectors U+FE00-FE0F are \p{M}; they are not plain marks.
const isVariationSelector = (cp: number): boolean =>
  cp >= 0xfe00 && cp <= 0xfe0f;

/**
 * Whitelist for a user-given name (category, sub-category, group; HAN-57):
 * letters, marks, digits, space, `& - , . ( ) ' /` and emoji. ZWJ and VS16
 * are allowed only inside an emoji sequence (right after an emoji code
 * point, or VS16). Line breaks, tabs, invisible and other symbols are
 * rejected. Length is checked separately. Keycap emoji (1 + VS16 + U+20E3)
 * are rejected: VS16 does not follow an emoji code point there.
 */
export function isSafeName(value: string): boolean {
  let prev: string | null = null;
  for (const ch of value) {
    const cp = ch.codePointAt(0) ?? 0;
    const isEmoji = EMOJI.test(ch);
    if (cp === ZWJ || cp === VS16) {
      if (prev === null) return false;
      const prevCp = prev.codePointAt(0) ?? 0;
      if (!EMOJI.test(prev) && prevCp !== VS16) return false;
    } else if (
      !isEmoji &&
      (isVariationSelector(cp) || !ALLOWED_PLAIN.test(ch))
    ) {
      return false;
    }
    prev = ch;
  }
  return true;
}

export function IsSafeName(
  validationOptions?: ValidationOptions,
): PropertyDecorator {
  return ValidateBy(
    {
      name: IS_SAFE_NAME,
      validator: {
        validate: (value: unknown): boolean =>
          typeof value === 'string' && isSafeName(value),
        defaultMessage: buildMessage(
          (eachPrefix) =>
            `${eachPrefix}$property may contain only letters, digits, spaces, emoji and & - , . ( ) ' /`,
          validationOptions,
        ),
      },
    },
    validationOptions,
  );
}
