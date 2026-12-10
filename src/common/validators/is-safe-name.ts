import { ValidateBy, ValidationOptions, buildMessage } from 'class-validator';

const IS_SAFE_NAME = 'isSafeName';

// Control (Cc: line breaks, tabs), format (Cf: zero-width, bidi) and the
// line/paragraph separators. Length is left to MinLength/MaxLength.
const UNSAFE_CHARS = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;

/**
 * A user-given name (category group; HAN-57 extends it to categories): one
 * line of visible text.
 */
export function IsSafeName(
  validationOptions?: ValidationOptions,
): PropertyDecorator {
  return ValidateBy(
    {
      name: IS_SAFE_NAME,
      validator: {
        validate: (value: unknown): boolean =>
          typeof value === 'string' && !UNSAFE_CHARS.test(value),
        defaultMessage: buildMessage(
          (eachPrefix) =>
            `${eachPrefix}$property must not contain line breaks, control or invisible characters`,
          validationOptions,
        ),
      },
    },
    validationOptions,
  );
}
