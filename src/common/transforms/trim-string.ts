import { Transform } from 'class-transformer';

// Trims a string before validation; non-strings pass through for the
// type validators to reject.
export const TrimString = (): PropertyDecorator =>
  Transform(({ value }: { value: unknown }) =>
    typeof value === 'string' ? value.trim() : value,
  );
