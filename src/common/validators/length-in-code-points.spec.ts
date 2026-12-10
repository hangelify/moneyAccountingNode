import { validateSync, ValidationError } from 'class-validator';
import { LengthInCodePoints } from './length-in-code-points';

class Probe {
  @LengthInCodePoints(1, 3)
  value!: unknown;
}

const errorsFor = (value: unknown): ValidationError[] =>
  validateSync(Object.assign(new Probe(), { value }));

describe('LengthInCodePoints', () => {
  it('accepts a string within the limits', () => {
    expect(errorsFor('a')).toHaveLength(0);
    expect(errorsFor('abc')).toHaveLength(0);
  });

  it('counts a variation selector, as Postgres char_length does', () => {
    // U+2764 U+FE0F: two code points, which isLength counts as one.
    expect(errorsFor('ab❤️')).toHaveLength(1);
    expect(errorsFor('a❤️')).toHaveLength(0);
  });

  it('counts an astral character once', () => {
    expect(errorsFor('ab\u{1F34E}')).toHaveLength(0);
  });

  it('rejects an empty string with a message naming the limits', () => {
    const [error] = errorsFor('');
    expect(error?.constraints).toEqual({
      lengthInCodePoints: 'value must be 1 to 3 characters long',
    });
  });

  it('rejects a non-string value', () => {
    expect(errorsFor(12)).toHaveLength(1);
  });
});
