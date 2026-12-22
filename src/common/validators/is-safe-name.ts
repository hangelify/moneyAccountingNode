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

const INVISIBLE = /\p{Default_Ignorable_Code_Point}/u;

/**
 * Whitelist for a user-given name (category, sub-category, group; HAN-57):
 * letters, marks, digits, space, `& - , . ( ) ' /` and emoji. VS16 is
 * allowed only right after an emoji code point; ZWJ only between an emoji
 * (or VS16) and a following emoji code point. Line breaks, tabs, invisible
 * characters (any Default_Ignorable_Code_Point such as Hangul fillers, CGJ,
 * Mongolian free variation selectors, variation selectors supplement) and
 * other symbols are rejected. Length is checked separately. Keycap emoji
 * (1 + VS16 + U+20E3) are rejected: VS16 does not follow an emoji code
 * point there. Known limitation: ZWNJ (U+200C) is rejected, so Persian or
 * Indic names that need it cannot be stored.
 */
export function isSafeName(value: string): boolean {
  const chars = Array.from(value);
  for (let i = 0; i < chars.length; i++) {
    const ch = chars[i] ?? '';
    const cp = ch.codePointAt(0) ?? 0;
    const prev = i > 0 ? (chars[i - 1] ?? null) : null;
    const afterEmoji =
      prev !== null && (EMOJI.test(prev) || prev.codePointAt(0) === VS16);
    if (cp === VS16) {
      if (!afterEmoji) return false;
    } else if (cp === ZWJ) {
      const next = chars[i + 1] ?? null;
      if (!afterEmoji || next === null || !EMOJI.test(next)) return false;
    } else if (EMOJI.test(ch)) {
      continue;
    } else if (
      INVISIBLE.test(ch) ||
      isVariationSelector(cp) ||
      !ALLOWED_PLAIN.test(ch)
    ) {
      return false;
    }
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
