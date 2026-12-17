import type { RedisOptions } from 'ioredis';

/** REDIS_DB: the numbered Redis database, 0 when unset or empty. */
function redisDb(): number {
  const raw = process.env['REDIS_DB'] ?? '';
  const value = raw.trim();
  if (value === '') return 0;
  if (!/^\d+$/.test(value)) {
    throw new Error(`Invalid REDIS_DB='${raw}': expected an integer ≥ 0`);
  }
  return Number(value);
}

/**
 * Connection to the Redis that holds rate-limit and login-failure counters,
 * the batch photo queue and its events.
 */
export function redisConnectionOptions(): RedisOptions {
  return {
    host: process.env['REDIS_HOST'] ?? 'localhost',
    port: parseInt(process.env['REDIS_PORT'] ?? '6379', 10),
    db: redisDb(),
    ...(process.env['REDIS_PASSWORD']
      ? { password: process.env['REDIS_PASSWORD'] }
      : {}),
  };
}
