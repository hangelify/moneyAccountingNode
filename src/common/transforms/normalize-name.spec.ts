import { plainToInstance } from 'class-transformer';
import { NormalizeName, normalizeName } from './normalize-name';

class Probe {
  @NormalizeName()
  value!: unknown;
}

describe('normalizeName', () => {
  it.each([
    ['  Мо  локо  ', 'Мо локо'],
    ['a\u00A0\u00A0b', 'a b'],
    ['a\nb', 'a\nb'],
    [' Milk\n', 'Milk\n'],
    ['\uFB01', 'fi'],
    ['Ｍｉｌｋ', 'Milk'],
    ['   ', ''],
  ])('normalizes %j to %j', (input, expected) => {
    expect(normalizeName(input)).toBe(expected);
  });

  it('applies as a transform and leaves non-strings alone', () => {
    expect(plainToInstance(Probe, { value: '  a  b ' }).value).toBe('a b');
    expect(plainToInstance(Probe, { value: 42 }).value).toBe(42);
  });
});
