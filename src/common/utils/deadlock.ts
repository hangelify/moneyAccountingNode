import { DeadlockException } from '@mikro-orm/core';

const MAX_ATTEMPTS = 3;

/**
 * Whether Postgres ended this transaction to break a deadlock. ORM calls throw
 * DeadlockException; raw `execute` throws the pg error.
 */
export function isDeadlock(err: unknown): boolean {
  return (
    err instanceof DeadlockException ||
    (typeof err === 'object' &&
      err !== null &&
      (err as { code?: unknown }).code === '40P01')
  );
}

/**
 * Runs `attempt`, up to 3 times while it ends in a deadlock or another error
 * that `isRetried` names. Each attempt must open its own transaction.
 */
export async function withRetries<T>(
  attempt: () => Promise<T>,
  {
    isRetried = isDeadlock,
    onRetry,
  }: {
    isRetried?: (err: unknown) => boolean;
    /** Before another attempt; `failed` counts from 1. */
    onRetry?: (failed: number, max: number) => void;
  } = {},
): Promise<T> {
  for (let failed = 1; ; failed++) {
    try {
      return await attempt();
    } catch (err) {
      if (failed >= MAX_ATTEMPTS || !isRetried(err)) throw err;
      onRetry?.(failed, MAX_ATTEMPTS);
    }
  }
}
