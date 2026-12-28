import { cutText } from './cut-text';

describe('cutText', () => {
  it.each([
    ['short', 5, 'short'],
    ['longer', 4, 'long'],
    ['a\u{1F600}', 2, 'a'],
    ['a\u{1F600}b', 3, 'a\u{1F600}'],
  ])('%j to %i is %j', (text, max, cut) => {
    expect(cutText(text, max)).toBe(cut);
  });
});
