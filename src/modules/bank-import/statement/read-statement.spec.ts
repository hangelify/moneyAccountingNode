import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { PDFDocument } from 'pdf-lib';
import type { PdfText } from '../../../common/utils/pdf-text';
import { BankImportErrorCode } from '../../../types/bank-import-error.enum';
import { parseMaibStatement } from './maib-statement';
import {
  MAX_STATEMENT_BYTES,
  readStatement,
  StatementReadError,
} from './read-statement';

const FIXTURES = join(
  __dirname,
  '../../../../test/fixtures/bank-statements/maib',
);

/** A one-page PDF with these lines of text. */
async function pdfWith(...lines: string[]): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const page = doc.addPage([595, 842]);
  for (const [i, line] of lines.entries()) {
    page.drawText(line, { x: 40, y: 800 - i * 20, size: 9 });
  }
  return doc.save();
}

async function failureOf(file: Uint8Array): Promise<StatementReadError> {
  try {
    await readStatement(file);
  } catch (err) {
    if (err instanceof StatementReadError) return err;
    throw err;
  }
  throw new Error('the file was read');
}

const bytes = (text: string): Uint8Array => new TextEncoder().encode(text);

describe('readStatement', () => {
  it.each(['2026-06-01_2026-11-30', '2026-12-01_2026-12-13'])(
    'reads the PDF like its JSON: %s',
    async (name) => {
      const file = readFileSync(join(FIXTURES, `${name}.pdf`));
      const text = JSON.parse(
        readFileSync(join(FIXTURES, `${name}.json`), 'utf8'),
      ) as PdfText;

      const statement = await readStatement(file);
      expect(statement).toMatchObject({ bank: 'maib', format: 'pdf' });
      expect(statement).toEqual(parseMaibStatement(text));
    },
  );

  it.each<[string, () => Uint8Array | Promise<Uint8Array>]>([
    ['a file that is not a PDF', () => bytes('hello')],
    ['an empty file', () => new Uint8Array()],
    ['a PDF that is not a statement', () => pdfWith('Invoice 42')],
  ])('does not support %s', async (_name, make) => {
    const { code, bank } = await failureOf(await make());
    expect(code).toBe(BankImportErrorCode.UNSUPPORTED_FILE);
    expect(bank).toBeNull();
  });

  it('refuses a file over the size limit before opening it', async () => {
    const file = new Uint8Array(MAX_STATEMENT_BYTES + 1);
    file.set(bytes('%PDF-1.4'));
    const { code, message } = await failureOf(file);
    expect(code).toBe(BankImportErrorCode.UNSUPPORTED_FILE);
    expect(message).toBe('The file is too large');
  });

  it('fails to parse a maib statement without its table', async () => {
    const { code, bank } = await failureOf(
      await pdfWith('AGRNMD2X', 'EXTRAS DE CONT'),
    );
    expect(code).toBe(BankImportErrorCode.PARSE_FAILED);
    expect(bank).toBe('maib');
  });

  it('says nothing about the content', async () => {
    const foreign = await failureOf(await pdfWith('Invoice 42'));
    const broken = await failureOf(await pdfWith('AGRNMD2X', 'EXTRAS DE CONT'));
    expect(foreign.message).not.toContain('Invoice');
    expect(broken.message).not.toContain('AGRNMD2X');
  });
});
