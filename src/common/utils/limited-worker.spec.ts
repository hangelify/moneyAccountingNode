import {
  runInWorker,
  WorkerLimitError,
  type WorkerLimits,
} from './limited-worker';

const LIMITS: WorkerLimits = { timeoutMs: 5_000, heapMb: 64, growthMb: 200 };

const DOUBLE = `
  import { parentPort, workerData } from 'node:worker_threads';
  parentPort.postMessage(workerData * 2);
`;
const LOOP = 'for (;;);';

function run(
  code: string,
  { data, limits }: { data?: unknown; limits?: Partial<WorkerLimits> } = {},
): Promise<unknown> {
  const script = new URL(`data:text/javascript,${encodeURIComponent(code)}`);
  return runInWorker(script, data, { ...LIMITS, ...limits });
}

const failureOf = (
  code: string,
  limits?: Partial<WorkerLimits>,
): Promise<unknown> =>
  run(code, { limits }).then(
    () => {
      throw new Error('the script gave a result');
    },
    (err: unknown) => err,
  );

describe('runInWorker', () => {
  it('returns the first message', async () => {
    await expect(run(DOUBLE, { data: 21 })).resolves.toBe(42);
  });

  it('stops a thread that keeps running after its message', async () => {
    const started = Date.now();
    await run(`${DOUBLE} setInterval(() => {}, 1e3);`, { data: 1 });
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  it('stops an endless loop', async () => {
    const err = await failureOf(LOOP, { timeoutMs: 300 });
    expect(err).toBeInstanceOf(WorkerLimitError);
    expect(err).toMatchObject({ limit: 'time' });
  });

  it.each([
    [
      'a full heap',
      'const a = []; for (;;) a.push(new Array(1000).fill(Math.random()));',
    ],
    [
      'growing buffers',
      'const a = []; for (;;) a.push(new Uint8Array(1e6).fill(1));',
    ],
  ])('stops %s', async (_name, code) => {
    const err = await failureOf(code);
    expect(err).toBeInstanceOf(WorkerLimitError);
    expect(err).toMatchObject({ limit: 'memory' });
  });

  it('passes on an error', async () => {
    const err = await failureOf(`throw new Error('boom');`);
    expect(err).toMatchObject({ message: 'boom' });
    expect(err).not.toBeInstanceOf(WorkerLimitError);
  });

  it('rejects an exit without a message', async () => {
    const err = await failureOf('process.exit(3);');
    expect(err).toBeInstanceOf(Error);
    expect(err).not.toBeInstanceOf(WorkerLimitError);
  });

  it('runs again after a stopped thread', async () => {
    await failureOf(LOOP, { timeoutMs: 300 });
    await expect(run(DOUBLE, { data: 21 })).resolves.toBe(42);
  });
});
