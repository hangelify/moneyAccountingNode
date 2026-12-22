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
    ['Kid\u2019s', "Kid's"],
    ['Kid\u2018s', "Kid's"],
    ['Kid\u02BCs', "Kid's"],
    ['Kid\u2032s', "Kid's"],
    ['a\u2013b', 'a-b'],
    ['a\u2014b', 'a-b'],
    ['a\u2010b', 'a-b'],
    ['a\u2011b', 'a-b'],
    ['a\u2012b', 'a-b'],
    ['a\u2015b', 'a-b'],
    ['a\u2212b', 'a-b'],
  ])('normalizes %j to %j', (input, expected) => {
    expect(normalizeName(input)).toBe(expected);
  });

  it('applies as a transform and leaves non-strings alone', () => {
    expect(plainToInstance(Probe, { value: '  a  b ' }).value).toBe('a b');
    expect(plainToInstance(Probe, { value: 42 }).value).toBe(42);
  });
});
