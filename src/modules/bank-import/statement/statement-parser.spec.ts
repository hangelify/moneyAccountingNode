import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { PDFDocument, PDFName } from 'pdf-lib';
import * as limitedWorker from '../../../common/utils/limited-worker';
import { BankImportErrorCode } from '../../../types/bank-import-error.enum';
import { readStatement, StatementReadError } from './read-statement';
import { StatementParser } from './statement-parser';

jest.mock('../../../common/utils/limited-worker', () => {
  const actual = jest.requireActual<typeof limitedWorker>(
    '../../../common/utils/limited-worker',
  );
  return { ...actual, runInWorker: jest.fn(actual.runInWorker) };
});

const FIXTURES = join(
  __dirname,
  '../../../../test/fixtures/bank-statements/maib',
);

/** A few KB that unpack into one name of `length` characters. */
async function pdfWithLongName(length: number): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const content = doc.context.flateStream(`/${'ab'.repeat(length / 2)} gs`);
  doc.addPage().node.set(PDFName.of('Contents'), doc.context.register(content));
  return doc.save();
}

const failureOf = (file: Uint8Array): Promise<unknown> =>
  new StatementParser().parse(file).then(
    () => {
      throw new Error('the file was read');
    },
    (err: unknown) => err,
  );

// The threads are real, except where a test rejects one.
describe('StatementParser', () => {
  it.each([
    ['2026-06-01_2026-11-30', 420],
    ['2026-12-01_2026-12-13', 33],
  ])('reads %s in a worker', async (name, count) => {
    const file = readFileSync(join(FIXTURES, `${name}.pdf`));
    const statement = await new StatementParser().parse(file);
    expect(statement.operations).toHaveLength(count);
    expect(statement).toEqual(await readStatement(file));
  });

  it('blames a file that is not a statement', async () => {
    const err = await failureOf(new Uint8Array([1, 2, 3]));
    expect(err).toBeInstanceOf(StatementReadError);
    expect(err).toMatchObject({
      code: BankImportErrorCode.UNSUPPORTED_FILE,
      bank: null,
    });
  });

  it.each(['time', 'memory'] as const)(
    'blames a file that takes too much %s',
    async (limit) => {
      jest
        .mocked(limitedWorker.runInWorker)
        .mockRejectedValueOnce(new limitedWorker.WorkerLimitError(limit));
      const err = await failureOf(new Uint8Array());
      expect(err).toBeInstanceOf(StatementReadError);
      expect(err).toMatchObject({
        code: BankImportErrorCode.UNSUPPORTED_FILE,
        bank: null,
      });
    },
  );

  // One large piece of a full V8 heap aborts the process, not the thread.
  it('survives a file that unpacks into one huge string', async () => {
    const err = await failureOf(await pdfWithLongName(14_000_000));
    expect(err).toMatchObject({ code: BankImportErrorCode.UNSUPPORTED_FILE });
  }, 20_000);

  it('does not blame the file for a worker that died', async () => {
    const died = new Error('x');
    jest.mocked(limitedWorker.runInWorker).mockRejectedValueOnce(died);
    expect(await failureOf(new Uint8Array())).toBe(died);
  });
});
