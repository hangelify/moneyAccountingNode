import 'reflect-metadata';
import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import { NameRules } from './name-rules';

class Probe {
  @NameRules()
  name!: string;
}

function check(name: unknown): { probe: Probe; constraints: string[] } {
  const probe = plainToInstance(Probe, { name });
  const errors = validateSync(probe);
  return { probe, constraints: Object.keys(errors[0]?.constraints ?? {}) };
}

describe('NameRules', () => {
  it('normalizes spaces and accepts the name', () => {
    const { probe, constraints } = check('  Мо  локо ');
    expect(constraints).toEqual([]);
    expect(probe.name).toBe('Мо локо');
  });

  it('rejects a whitespace-only name on length', () => {
    expect(check('   ').constraints).toContain('lengthInCodePoints');
  });

  it('accepts 40 characters and rejects 41', () => {
    expect(check('а'.repeat(40)).constraints).toEqual([]);
    expect(check('а'.repeat(41)).constraints).toContain('lengthInCodePoints');
  });

  it.each(['a\nb', 'Milk\n', 'a\u200Bb'])('rejects %j as unsafe', (value) => {
    expect(check(value).constraints).toContain('isSafeName');
  });

  it('folds typographic punctuation and accepts the name', () => {
    const { probe, constraints } = check('Kid\u2019s');
    expect(constraints).toEqual([]);
    expect(probe.name).toBe("Kid's");
  });

  it('rejects a non-string', () => {
    expect(check(5).constraints).toContain('isString');
  });
});
