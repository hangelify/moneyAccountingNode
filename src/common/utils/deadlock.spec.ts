import { DeadlockException } from '@mikro-orm/core';
import { isDeadlock, withRetries } from './deadlock';

const deadlock = Object.assign(new Error('deadlock detected'), {
  code: '40P01',
});

describe('isDeadlock', () => {
  it.each<[string, unknown, boolean]>([
    ['the error of the driver', deadlock, true],
    ['the error of the ORM', new DeadlockException(new Error('x')), true],
    ['another code', Object.assign(new Error('x'), { code: '23505' }), false],
    ['no error', undefined, false],
  ])('knows %s', (_name, err, expected) => {
    expect(isDeadlock(err)).toBe(expected);
  });
});

describe('withRetries', () => {
  it('gives the third attempt its answer', async () => {
    const attempt = jest
      .fn<Promise<string>, []>()
      .mockRejectedValueOnce(deadlock)
      .mockRejectedValueOnce(deadlock)
      .mockResolvedValueOnce('done');
    const onRetry = jest.fn();
    await expect(withRetries(attempt, { onRetry })).resolves.toBe('done');
    expect(onRetry.mock.calls).toEqual([
      [1, 3],
      [2, 3],
    ]);
  });

  it('throws the third deadlock', async () => {
    const attempt = jest.fn().mockRejectedValue(deadlock);
    await expect(withRetries(attempt)).rejects.toBe(deadlock);
    expect(attempt).toHaveBeenCalledTimes(3);
  });

  it('throws another error at once', async () => {
    const other = new Error('other');
    const attempt = jest.fn().mockRejectedValue(other);
    await expect(withRetries(attempt)).rejects.toBe(other);
    expect(attempt).toHaveBeenCalledTimes(1);
  });

  it('tries again after what the caller names', async () => {
    const lost = new Error('lost');
    const attempt = jest
      .fn()
      .mockRejectedValueOnce(lost)
      .mockResolvedValueOnce('done');
    await expect(
      withRetries(attempt, { isRetried: (err) => err === lost }),
    ).resolves.toBe('done');
  });
});
