import { plainToInstance } from 'class-transformer';
import { TrimString } from './trim-string';

class Probe {
  @TrimString()
  value!: unknown;
}

describe('TrimString', () => {
  it('trims a string', () => {
    expect(plainToInstance(Probe, { value: '  Food  ' }).value).toBe('Food');
  });

  it('passes a non-string through', () => {
    expect(plainToInstance(Probe, { value: 5 }).value).toBe(5);
  });
});
