import { validateSync, ValidationError } from 'class-validator';
import { IsSafeName, isSafeName } from './is-safe-name';

class Probe {
  @IsSafeName()
  value!: unknown;
}

const errorsFor = (value: unknown): ValidationError[] =>
  validateSync(Object.assign(new Probe(), { value }));

describe('IsSafeName', () => {
  it.each([
    'Groceries',
    'Meat & Fish',
    'Продукты',
    'Îngrijire ș ț',
    'Кофе ☕',
    '👨‍👩‍👧',
    '👍🏽',
    '🇲🇩',
    '❤️',
    '❤️‍🔥',
    '☕',
    '2026',
    'Fees & Services',
    "Kid's / School (2026), misc.",
    'ă î ș ț',
  ])('accepts %s', (value) => {
    expect(errorsFor(value)).toHaveLength(0);
    expect(isSafeName(value)).toBe(true);
  });

  it.each([
    'a+b',
    '50%',
    '№1',
    'a:b',
    'a;b',
    'a!',
    'a?',
    'a"b',
    '#tag',
    '@x',
    '<b>',
    'a\u200Db',
    '\uFE0Fa',
    '1️⃣',
    'a\uFE0Eb',
    'a\uFE0F',
    '☕\u200D',
    '☕\u200D\u200D☕',
    '\u3164',
    'a\u3164b',
    'a\uFFA0b',
    'a\u034Fb',
    'a\u180Bb',
    'a\u{E0100}b',
    'a\u17B4b',
    'a\u200Cb',
  ])('rejects %j outside the whitelist', (value) => {
    expect(errorsFor(value)).toHaveLength(1);
    expect(isSafeName(value)).toBe(false);
  });

  it.each([
    ['a line feed', 'a\nb'],
    ['a carriage return', 'a\rb'],
    ['a tab', 'a\tb'],
    ['a zero-width space', 'a\u200Bb'],
    ['a bidi override', 'a\u202Eb'],
    ['a line separator', 'a\u2028b'],
  ])('rejects a name with %s', (_label, value) => {
    const [error] = errorsFor(value);
    expect(error?.constraints).toEqual({
      isSafeName:
        "value may contain only letters, digits, spaces, emoji and & - , . ( ) ' /",
    });
  });

  it('rejects a non-string value', () => {
    expect(errorsFor(12)).toHaveLength(1);
  });
});
