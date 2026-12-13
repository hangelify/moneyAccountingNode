import { readFileSync } from 'fs';
import { extractPdf, periodOf } from './bank-statement-fixtures/extract';

/**
 * Turns a real bank statement PDF into an anonymized test fixture.
 * Usage: npm run fixtures:bank-statement -- <statement.pdf> <out base path>
 */
async function main(): Promise<void> {
  const [pdfPath, outBase] = process.argv.slice(2);
  if (!pdfPath || !outBase) {
    console.error(
      'Usage: npm run fixtures:bank-statement -- <statement.pdf> <out base path>',
    );
    process.exit(2);
  }
  const { fonts, pages } = await extractPdf(
    new Uint8Array(readFileSync(pdfPath)),
  );
  const items = pages.reduce((n, p) => n + p.items.length, 0);
  const bold = fonts.filter((f) => f.bold).length;
  console.log(
    `pages ${String(pages.length)}, items ${String(items)}, ` +
      `fonts ${String(fonts.length)} (bold ${String(bold)}), period ${periodOf(pages)}`,
  );
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
