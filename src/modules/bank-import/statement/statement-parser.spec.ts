import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { PDFDocument, PDFName } from 'pdf-lib';
import * as limitedProcess from '../../../common/utils/limited-process';
import { BankImportErrorCode } from '../../../types/bank-import-error.enum';
import { readStatement, StatementReadError } from './read-statement';
import { StatementParser } from './statement-parser';

jest.mock('../../../common/utils/limited-process', () => {
  const actual = jest.requireActual<typeof limitedProcess>(
    '../../../common/utils/limited-process',
  );
  return { ...actual, runInProcess: jest.fn(actual.runInProcess) };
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

// Starting a process takes seconds on a busy machine; ours allows 10.
jest.setTimeout(20_000);

// The processes are real, except where a test rejects one.
describe('StatementParser', () => {
  it.each([
    ['2026-06-01_2026-11-30', 420],
    ['2026-12-01_2026-12-13', 33],
  ])('reads %s in a process of its own', async (name, count) => {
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
        .mocked(limitedProcess.runInProcess)
        .mockRejectedValueOnce(new limitedProcess.ProcessLimitError(limit));
      const err = await failureOf(new Uint8Array());
      expect(err).toBeInstanceOf(StatementReadError);
      expect(err).toMatchObject({
        code: BankImportErrorCode.UNSUPPORTED_FILE,
        bank: null,
      });
    },
  );

  // V8 aborts the process in which one large string does not fit in the heap.
  it('survives a file that unpacks into one huge string', async () => {
    const err = await failureOf(await pdfWithLongName(14_000_000));
    expect(err).toMatchObject({ code: BankImportErrorCode.UNSUPPORTED_FILE });
  });

  it('does not blame the file for a process that died', async () => {
    const died = new Error('x');
    jest.mocked(limitedProcess.runInProcess).mockRejectedValueOnce(died);
    expect(await failureOf(new Uint8Array())).toBe(died);
  });
});
