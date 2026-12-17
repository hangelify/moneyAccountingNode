import { applyTestEnv, testRedisDb } from './setup/test-env';

describe('the Redis database of the test run', () => {
  it('is 15 by default', () => {
    expect(testRedisDb({})).toBe('15');
  });

  it('comes from E2E_REDIS_DB', () => {
    expect(testRedisDb({ E2E_REDIS_DB: '7' })).toBe('7');
  });

  it.each(['0', '00', '-1', 'abc'])('rejects E2E_REDIS_DB=%s', (raw) => {
    expect(() => testRedisDb({ E2E_REDIS_DB: raw })).toThrow(/E2E_REDIS_DB/);
  });

  it('replaces the REDIS_DB of the dev environment', () => {
    const env: NodeJS.ProcessEnv = { REDIS_DB: '0' };
    applyTestEnv(env);
    expect(env['REDIS_DB']).toBe('15');
  });
});
