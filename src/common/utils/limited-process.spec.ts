import { execFile } from 'node:child_process';
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import {
  ProcessCrashError,
  ProcessLimitError,
  type ProcessLimits,
  runInProcess,
} from './limited-process';

const LIMITS: ProcessLimits = {
  timeoutMs: 10_000,
  heapMb: 128,
  memoryMb: 400,
};

const DOUBLE = `process.on('message', (n) => process.send(n * 2));`;
const LOOP = `process.on('message', () => { for (;;); });`;

describe('runInProcess', () => {
  let dir = '';
  let scripts = 0;

  const write = (code: string, extension = 'cjs'): string => {
    const path = join(dir, `script-${String(++scripts)}.${extension}`);
    writeFileSync(path, code);
    return path;
  };

  const run = (
    code: string,
    { input = 21, limits }: { input?: unknown; limits?: object } = {},
  ): Promise<unknown> =>
    runInProcess(write(code), input, { ...LIMITS, ...limits });

  const failureOf = (code: string, limits?: object): Promise<unknown> =>
    run(code, { limits }).then(
      () => {
        throw new Error('the script gave an answer');
      },
      (err: unknown) => err,
    );

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'limited-process-'));
  });

  afterAll(() => {
    rmSync(dir, { recursive: true });
  });

  it('returns the answer', async () => {
    await expect(run(DOUBLE)).resolves.toBe(42);
  });

  it('passes bytes on', async () => {
    const answer = await run(
      `process.on('message', (b) => process.send([b instanceof Uint8Array, b.length, b[1]]));`,
      { input: new Uint8Array([7, 8, 9]) },
    );
    expect(answer).toEqual([true, 3, 8]);
  });

  it('stops a process that keeps running after its answer', async () => {
    const pid = await run(
      `process.on('message', () => process.send(process.pid)); setInterval(() => {}, 1e3);`,
    );
    expect(() => process.kill(Number(pid), 0)).toThrow('ESRCH');
  });

  it('gives it nothing of our environment, flags or output', async () => {
    process.env['LIMITED_PROCESS_SECRET'] = 'secret';
    try {
      const answer = (await run(
        `process.on('message', () => {
          console.log('to nobody');
          process.send({ env: Object.keys(process.env), flags: process.execArgv, tty: [1, 2].map((fd) => require('node:fs').fstatSync(fd).isCharacterDevice()) });
        });`,
      )) as { env: string[]; flags: string[]; tty: boolean[] };
      const env = answer.env.filter((name) => !name.startsWith('NODE_CHANNEL'));
      expect(env).toEqual([]);
      expect(answer.flags).toEqual(['--max-old-space-size=128']);
      expect(answer.tty).toEqual([true, true]);
    } finally {
      delete process.env['LIMITED_PROCESS_SECRET'];
    }
  });

  it('stops an endless loop', async () => {
    const err = await failureOf(LOOP, { timeoutMs: 500 });
    expect(err).toBeInstanceOf(ProcessLimitError);
    expect(err).toMatchObject({ limit: 'time' });
  });

  it.each([
    [
      'a heap full of small objects',
      'const a = []; for (;;) a.push(new Array(1000).fill(Math.random()));',
    ],
    [
      'a heap one large array does not fit in',
      'const a = []; for (;;) a.push(new Array(2e7).fill(1.5));',
    ],
    [
      'growing buffers',
      'const a = []; for (;;) a.push(new Uint8Array(1e6).fill(1));',
    ],
    [
      'the kernel, short of memory',
      `process.kill(process.pid, 'SIGKILL'); for (;;);`,
    ],
  ])('takes for a memory limit: %s', async (_name, code) => {
    const err = await failureOf(`process.on('message', () => { ${code} });`);
    expect(err).toBeInstanceOf(ProcessLimitError);
    expect(err).toMatchObject({ limit: 'memory' });
  });

  it.each([
    [`throw new Error('P2P IVAN');`, 'exit 1'],
    ['process.exit(3);', 'exit 3'],
    [`process.kill(process.pid, 'SIGSEGV');`, 'SIGSEGV'],
  ])('reports a crash without its text: %s', async (code, reported) => {
    const err = await failureOf(code);
    expect(err).toBeInstanceOf(ProcessCrashError);
    expect(err).toMatchObject({ code: reported });
    expect(String(err)).not.toContain('IVAN');
  });

  it('runs again after a stopped process', async () => {
    await failureOf(LOOP, { timeoutMs: 500 });
    await expect(run(DOUBLE)).resolves.toBe(42);
  });

  // The parent cannot stop its child any more, and a busy child cannot see
  // that the channel is closed.
  it.each([
    ['busy', 'for (;;);'],
    ['waiting', 'return new Promise(() => {});'],
  ])(
    'a %s child dies with its parent',
    async (_name, code) => {
      const pidFile = join(dir, `pid-${String(++scripts)}`);
      const child = write(
        `import { writeFileSync } from 'node:fs';
       import { answerParent } from '${join(__dirname, 'limited-process-child')}';
       answerParent((file: string) => { writeFileSync(file, String(process.pid)); ${code} });`,
        'ts',
      );
      const parent = write(
        `require('${join(__dirname, 'limited-process.ts')}')
        .runInProcess('${child}', '${pidFile}', { timeoutMs: 60000, heapMb: 128, memoryMb: 400 });`,
      );
      const running = execFile(process.execPath, [
        '-r',
        'ts-node/register/transpile-only',
        parent,
      ]);
      const until = async (done: () => boolean): Promise<void> => {
        for (let i = 0; i < 150 && !done(); i++) await setTimeout(100);
        expect(done()).toBe(true);
      };
      const pid = (): number =>
        existsSync(pidFile) ? Number(readFileSync(pidFile, 'utf8')) : 0;
      const alive = (): boolean => {
        try {
          return process.kill(pid(), 0);
        } catch {
          return false;
        }
      };
      try {
        await until(() => pid() > 0);
        expect(alive()).toBe(true);
        running.kill('SIGKILL');
        await until(() => !alive());
      } finally {
        running.kill('SIGKILL');
        if (pid() > 0 && alive()) process.kill(pid(), 'SIGKILL');
      }
    },
    40_000,
  );
});
