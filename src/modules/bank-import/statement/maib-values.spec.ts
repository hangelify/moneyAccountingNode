import { fromCents } from './maib-values';

describe('fromCents', () => {
  it.each([
    [0n, '0.00'],
    [5n, '0.05'],
    [-5n, '-0.05'],
    [-123456n, '-1234.56'],
  ])('writes %s as %s', (cents, text) => {
    expect(fromCents(cents)).toBe(text);
  });
});
