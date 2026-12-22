import { redisConnectionOptions } from './redis';

describe('redisConnectionOptions', () => {
  const saved = process.env['REDIS_DB'];

  afterEach(() => {
    if (saved === undefined) delete process.env['REDIS_DB'];
    else process.env['REDIS_DB'] = saved;
  });

  it.each([
    [undefined, 0],
    ['', 0],
    ['0', 0],
    ['15', 15],
  ])('REDIS_DB=%s selects database %i', (raw, expected) => {
    if (raw === undefined) delete process.env['REDIS_DB'];
    else process.env['REDIS_DB'] = raw;

    expect(redisConnectionOptions().db).toBe(expected);
  });

  it.each(['-1', '1.5', '1abc', 'abc'])('rejects REDIS_DB=%s', (raw) => {
    process.env['REDIS_DB'] = raw;

    expect(() => redisConnectionOptions()).toThrow(`Invalid REDIS_DB='${raw}'`);
  });
});
