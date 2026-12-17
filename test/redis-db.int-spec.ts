import { assertRedisDbExists } from './setup/redis-db';

describe('assertRedisDbExists', () => {
  const saved = { ...process.env };

  afterEach(() => {
    process.env['REDIS_DB'] = saved['REDIS_DB'];
    if (saved['REDIS_PORT'] === undefined) delete process.env['REDIS_PORT'];
    else process.env['REDIS_PORT'] = saved['REDIS_PORT'];
  });

  it('accepts the database of this run', async () => {
    await expect(assertRedisDbExists()).resolves.toBeUndefined();
  });

  it('refuses a number the server does not have', async () => {
    process.env['REDIS_DB'] = '1000000';

    await expect(assertRedisDbExists()).rejects.toThrow(
      /E2E_REDIS_DB.*1000000.*out of range/,
    );
  });

  // Specs that need no Redis still run without one.
  it('lets the run go on when Redis is down', async () => {
    process.env['REDIS_PORT'] = '1';

    await expect(assertRedisDbExists()).resolves.toBeUndefined();
  });
});
