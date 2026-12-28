import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { extractPdfText, PdfReadError } from './pdf-text';
import type { PdfText } from './pdf-text';

const FIXTURES = join(__dirname, '../../../test/fixtures/bank-statements/maib');
const JUNE = '2026-06-01_2026-11-30';
const DECEMBER = '2026-12-01_2026-12-13';

const pdf = (name: string): Uint8Array =>
  new Uint8Array(readFileSync(join(FIXTURES, `${name}.pdf`)));
const json = (name: string): PdfText =>
  JSON.parse(readFileSync(join(FIXTURES, `${name}.json`), 'utf8')) as PdfText;
const bytes = (text: string): Uint8Array => new TextEncoder().encode(text);

const KEY = `<${'41'.repeat(32)}>`;
const LOCKED_PDF = `%PDF-1.4
1 0 obj <</Type/Catalog/Pages 2 0 R>> endobj
2 0 obj <</Type/Pages/Kids[]/Count 0>> endobj
3 0 obj <</Filter/Standard/V 1/R 2/P -4/O ${KEY}/U ${KEY}>> endobj
trailer <</Root 1 0 R/Encrypt 3 0 R/ID[<00><00>]>>
%%EOF`;

describe('extractPdfText', () => {
  it.each([JUNE, DECEMBER])(
    'reads the text the fixture holds: %s',
    async (name) => {
      const expected = json(name);
      const actual = await extractPdfText(pdf(name));

      expect(actual.pages.map((page) => page.items.map(({ s }) => s))).toEqual(
        expected.pages.map((page) => page.items.map(({ s }) => s)),
      );
      const bold = (text: PdfText): (boolean | undefined)[] =>
        text.pages.flatMap((page) =>
          page.items.map(({ f }) => text.fonts[f]?.bold),
        );
      expect(bold(actual)).toEqual(bold(expected));
      const drift = actual.pages.flatMap((page, p) =>
        page.items.map((item, i) => {
          const other = expected.pages[p]?.items[i];
          return Math.max(
            Math.abs(item.x - (other?.x ?? Infinity)),
            Math.abs(item.y - (other?.y ?? Infinity)),
          );
        }),
      );
      expect(Math.max(...drift)).toBeLessThanOrEqual(0.5);
    },
  );

  it("leaves the caller's buffer intact", async () => {
    const data = pdf(DECEMBER);
    const size = data.length;
    await extractPdfText(data);
    expect(data).toHaveLength(size);
  });

  it.each([
    ['not a PDF', bytes('hello')],
    ['a damaged PDF', pdf(DECEMBER).slice(0, 9000)],
    ['an empty file', new Uint8Array()],
    ['a PDF with a password', bytes(LOCKED_PDF)],
  ])('refuses %s', async (_name, data) => {
    await expect(extractPdfText(data)).rejects.toBeInstanceOf(PdfReadError);
  });

  const LIMITS = { pages: 12, items: 100_000, characters: 100_000 };

  it('refuses more pages than allowed', async () => {
    const data = pdf(JUNE);
    await expect(
      extractPdfText(data, { ...LIMITS, pages: 11 }),
    ).rejects.toBeInstanceOf(PdfReadError);
    const { pages } = await extractPdfText(data, LIMITS);
    expect(pages).toHaveLength(12);
  });

  it('refuses more items than allowed', async () => {
    await expect(
      extractPdfText(pdf(DECEMBER), { ...LIMITS, items: 100 }),
    ).rejects.toBeInstanceOf(PdfReadError);
  });

  it('refuses more characters than allowed', async () => {
    await expect(
      extractPdfText(pdf(DECEMBER), { ...LIMITS, characters: 3_000 }),
    ).rejects.toBeInstanceOf(PdfReadError);
  });
});
