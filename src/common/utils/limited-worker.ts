import { Worker } from 'node:worker_threads';

const MEMORY_CHECK_MS = 50;
const MB = 1024 * 1024;

export interface WorkerLimits {
  timeoutMs: number;
  /**
   * The V8 heap of the thread, a last resort well above `growthMb`: V8 stops
   * the thread when small objects fill it, but aborts the whole process when
   * one large string or array does not fit.
   */
  heapMb: number;
  /** How much the whole process may grow while the thread runs. */
  growthMb: number;
}

/** The thread was stopped: it took too much time or memory. */
export class WorkerLimitError extends Error {
  override readonly name = 'WorkerLimitError';

  constructor(readonly limit: 'time' | 'memory') {
    super(`The worker went over its ${limit} limit`);
  }
}

/**
 * Runs a script in a thread of its own and returns its first message. Settles
 * once the thread has stopped, so what it took is free again. Run one at a
 * time: `growthMb` cannot tell whose memory it is.
 */
export function runInWorker<T>(
  script: string | URL,
  workerData: unknown,
  limits: WorkerLimits,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const before = process.memoryUsage.rss();
    const worker = new Worker(script, {
      workerData,
      resourceLimits: { maxOldGenerationSizeMb: limits.heapMb },
      // Under jest there is no compiled script.
      execArgv: String(script).endsWith('.ts')
        ? ['-r', 'ts-node/register/transpile-only']
        : [],
    });

    let settle: (() => void) | undefined;
    /** The first outcome counts; the thread is not needed after it. */
    const finish = (outcome: () => void): void => {
      if (settle) return;
      settle = outcome;
      void worker.terminate();
    };
    const fail = (err: Error): void => {
      finish(() => {
        reject(err);
      });
    };

    const timeout = setTimeout(() => {
      fail(new WorkerLimitError('time'));
    }, limits.timeoutMs);
    // The heap limit does not count buffers, which can take gigabytes.
    const memoryCheck = setInterval(() => {
      if (process.memoryUsage.rss() - before > limits.growthMb * MB) {
        fail(new WorkerLimitError('memory'));
      }
    }, MEMORY_CHECK_MS);

    worker.on('message', (message: T) => {
      finish(() => {
        resolve(message);
      });
    });
    worker.on('error', (err: Error & { code?: string }) => {
      const outOfMemory = err.code === 'ERR_WORKER_OUT_OF_MEMORY';
      fail(outOfMemory ? new WorkerLimitError('memory') : err);
    });
    worker.on('exit', (code) => {
      clearTimeout(timeout);
      clearInterval(memoryCheck);
      fail(
        new Error(
          `The worker stopped with code ${String(code)} and no message`,
        ),
      );
      settle?.();
    });
  });
}
