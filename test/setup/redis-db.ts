import Redis, { ReplyError } from 'ioredis';
import { redisConnectionOptions } from '../../src/config/redis';

/**
 * Stops the run when the server has no database REDIS_DB. ioredis only emits
 * an error then and stays on database 0, so the suite would share the dev
 * server's photo queue and wipe it (HAN-236). An unreachable Redis is not an
 * error here: the specs that need it fail on their own.
 */
export async function assertRedisDbExists(): Promise<void> {
  const { db = 0, ...server } = redisConnectionOptions();
  const redis = new Redis({
    ...server,
    lazyConnect: true,
    maxRetriesPerRequest: 0,
    retryStrategy: () => null,
  });
  // Connection errors also reject the call below.
  redis.on('error', () => undefined);
  try {
    await redis.select(db);
  } catch (err) {
    if (err instanceof ReplyError) {
      throw new Error(
        `Cannot use E2E_REDIS_DB ${String(db)} on this Redis: ${(err as Error).message}. Pick a database the server has (1-15 by default)`,
        { cause: err },
      );
    }
  } finally {
    redis.disconnect();
  }
}
