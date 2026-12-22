import { Transform } from 'class-transformer';

// HAN-57: NFKC (folds fullwidth forms, ligatures, NBSP and other spaces to
// U+0020), then trim and collapse only the plain space. Line breaks and tabs
// are left for isSafeName to reject.
export function normalizeName(value: string): string {
  return value.normalize('NFKC').replace(/ {2,}/g, ' ').replace(/^ | $/g, '');
}

// Runs before validation; non-strings pass through for the type validators.
export const NormalizeName = (): PropertyDecorator =>
  Transform(({ value }: { value: unknown }) =>
    typeof value === 'string' ? normalizeName(value) : value,
  );
