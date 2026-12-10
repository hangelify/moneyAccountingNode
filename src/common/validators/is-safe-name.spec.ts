import { validateSync, ValidationError } from 'class-validator';
import { IsSafeName } from './is-safe-name';

class Probe {
  @IsSafeName()
  value!: unknown;
}

const errorsFor = (value: unknown): ValidationError[] =>
  validateSync(Object.assign(new Probe(), { value }));

describe('IsSafeName', () => {
  it.each(['Groceries', 'Meat & Fish', 'Продукты', 'Îngrijire ș ț'])(
    'accepts %s',
    (value) => {
      expect(errorsFor(value)).toHaveLength(0);
    },
  );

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
        'value must not contain line breaks, control or invisible characters',
    });
  });

  it('rejects a non-string value', () => {
    expect(errorsFor(12)).toHaveLength(1);
  });
});
