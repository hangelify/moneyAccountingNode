import { ValidateBy, ValidationOptions, buildMessage } from 'class-validator';

const LENGTH_IN_CODE_POINTS = 'lengthInCodePoints';

/**
 * String length in Unicode code points, as Postgres `char_length` counts it.
 * MinLength/MaxLength (validator.js isLength) skip variation selectors, so a
 * name they accept could still break a `char_length` check in the database.
 */
export function LengthInCodePoints(
  min: number,
  max: number,
  validationOptions?: ValidationOptions,
): PropertyDecorator {
  return ValidateBy(
    {
      name: LENGTH_IN_CODE_POINTS,
      constraints: [min, max],
      validator: {
        validate: (value: unknown): boolean => {
          if (typeof value !== 'string') return false;
          // Code points, not grapheme clusters: what char_length counts.
          const length = Array.from(value).length;
          return length >= min && length <= max;
        },
        defaultMessage: buildMessage(
          (eachPrefix) =>
            `${eachPrefix}$property must be $constraint1 to $constraint2 characters long`,
          validationOptions,
        ),
      },
    },
    validationOptions,
  );
}
