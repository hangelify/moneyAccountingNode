import { type ChildProcess, fork } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';

const MEMORY_CHECK_MS = 50;

export interface ProcessLimits {
  timeoutMs: number;
  /** The V8 heap of the process; buffers are not in it. */
  heapMb: number;
  /** All memory of the process; checked only where there is /proc. */
  memoryMb: number;
}

/** The process was stopped: it took too much time or memory. */
export class ProcessLimitError extends Error {
  override readonly name = 'ProcessLimitError';

  constructor(readonly limit: 'time' | 'memory') {
    super(`The process went over its ${limit} limit`);
  }
}

/** The process ended by itself without an answer. */
export class ProcessCrashError extends Error {
  override readonly name = 'ProcessCrashError';

  /** `code`: the signal or the exit code; what it printed is not kept. */
  constructor(readonly code: string) {
    super(`The process ended without an answer: ${code}`);
  }
}

/** V8 aborts when its heap is full, the kernel kills when it has no memory. */
const OUT_OF_MEMORY = new Set<NodeJS.Signals | null>(['SIGABRT', 'SIGKILL']);

/**
 * Sends `input` to a script in a process of its own and returns its first
 * message; the script calls `answerParent`. For untrusted input: a thread
 * would take the whole server down with it when memory runs out. The process
 * gets no environment (it holds our secrets), and what it prints is dropped.
 * Settles once the process has ended.
 */
export function runInProcess<T>(
  script: string,
  input: unknown,
  limits: ProcessLimits,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const child = start(script, limits.heapMb);
    const { pid } = child;

    let settle: (() => void) | undefined;
    /** The first outcome counts; the process is not needed after it. */
    const finish = (outcome: () => void): void => {
      if (settle) return;
      settle = outcome;
      child.kill('SIGKILL');
    };
    const fail = (err: Error): void => {
      finish(() => {
        reject(err);
      });
    };

    const timeout = setTimeout(() => {
      fail(new ProcessLimitError('time'));
    }, limits.timeoutMs);
    const memoryCheck = setInterval(() => {
      if (memoryOf(pid) > limits.memoryMb) {
        fail(new ProcessLimitError('memory'));
      }
    }, MEMORY_CHECK_MS);
    const end = (): void => {
      clearTimeout(timeout);
      clearInterval(memoryCheck);
      settle?.();
    };

    child.on('message', (message) => {
      finish(() => {
        resolve(message as T);
      });
    });
    child.on('error', (err) => {
      fail(err);
      // It never started, so it will not exit either.
      if (pid === undefined) end();
    });
    child.on('exit', (code, signal) => {
      fail(
        OUT_OF_MEMORY.has(signal)
          ? new ProcessLimitError('memory')
          : new ProcessCrashError(signal ?? `exit ${String(code)}`),
      );
      end();
    });

    if (pid === undefined) return;
    sacrifice(pid);
    // A process that has ended meanwhile is reported by its exit.
    child.send(input as object, () => undefined);
  });
}

function start(script: string, heapMb: number): ChildProcess {
  return fork(script, [String(process.pid)], {
    env: {},
    // Not ours, which may hold a debugger. Under jest there is no compiled
    // script.
    execArgv: [
      `--max-old-space-size=${String(heapMb)}`,
      ...(script.endsWith('.ts')
        ? ['-r', 'ts-node/register/transpile-only']
        : []),
    ],
    serialization: 'advanced',
    stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
  });
}

/** Resident memory in MB; 0 when it cannot be told. */
function memoryOf(pid: number | undefined): number {
  try {
    const status = readFileSync(`/proc/${String(pid)}/status`, 'utf8');
    return Number(/^VmRSS:\s*(\d+) kB$/m.exec(status)?.[1] ?? 0) / 1024;
  } catch {
    return 0;
  }
}

/**
 * Lets the kernel, short of memory, kill this process before the server, and
 * leaves what the process holds out of a core dump.
 */
function sacrifice(pid: number): void {
  for (const [file, value] of [
    ['oom_score_adj', '1000'],
    ['coredump_filter', '0'],
  ] as const) {
    try {
      writeFileSync(`/proc/${String(pid)}/${file}`, value);
    } catch {
      // No /proc, or the process has ended.
    }
  }
}
