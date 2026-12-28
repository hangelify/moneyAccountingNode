import { Worker } from 'node:worker_threads';

/**
 * Ends the process when its parent is gone. In a thread, as the main one may
 * be busy with the input for good, and only the parent watches the time.
 */
const WATCHDOG = `
  const { workerData: parent } = require('node:worker_threads');
  setInterval(() => {
    if (process.ppid !== parent) process.kill(process.pid, 'SIGKILL');
  }, 1000);
`;

/**
 * The script's side of `runInProcess`: answers its input. A rejection ends
 * the process without an answer.
 */
export function answerParent(
  answer: (input: unknown) => Promise<unknown>,
): void {
  new Worker(WATCHDOG, {
    eval: true,
    workerData: Number(process.argv[2]),
    execArgv: [],
  }).unref();
  process.once('disconnect', () => {
    process.exit();
  });
  process.once('message', (input) => {
    void answer(input).then((reply) => process.send?.(reply));
  });
}
