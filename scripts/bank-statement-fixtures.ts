import { mkdirSync, readFileSync, writeFileSync } from 'fs';
import { dirname, join } from 'path';
import { extractPdfText } from '../src/common/utils/pdf-text';
import {
  anonymize,
  findLeaks,
  findSecrets,
} from './bank-statement-fixtures/anonymize';
import type { Secrets } from './bank-statement-fixtures/anonymize';
import { periodOf } from './bank-statement-fixtures/extract';
import { compareRoundTrip, renderPdf } from './bank-statement-fixtures/render';
import type { StatementFixture } from './bank-statement-fixtures/types';

const FONTS_DIR = join(__dirname, '../test/fixtures/bank-statements/fonts');
const ROUND_TRIP_TOLERANCE_PT = 0.5;

/**
 * Turns a real bank statement PDF into an anonymized test fixture.
 * Usage: npm run fixtures:bank-statement -- <statement.pdf> <out base path>
 * Writes nothing unless every check passes; raw data never touches the disk.
 */
async function main(): Promise<void> {
  const [pdfPath, outBase] = process.argv.slice(2);
  if (!pdfPath || !outBase) {
    console.error(
      'Usage: npm run fixtures:bank-statement -- <statement.pdf> <out base path>',
    );
    process.exit(2);
  }
  const { fonts, pages } = await extractPdfText(
    new Uint8Array(readFileSync(pdfPath)),
  );
  const items = pages.reduce((n, p) => n + p.items.length, 0);
  const bold = fonts.filter((f) => f.bold).length;
  console.log(
    `pages ${String(pages.length)}, items ${String(items)}, ` +
      `fonts ${String(fonts.length)} (bold ${String(bold)}), period ${periodOf(pages)}`,
  );

  const secrets = findSecrets(pages);
  console.log(describe(secrets));
  if (findLeaks(pages, secrets).length === 0) {
    fail(['leak check found nothing in the original: the detector is broken']);
  }
  const clean = anonymize(pages, secrets);
  const leaks = findLeaks(clean, secrets);
  if (leaks.length > 0) fail(leaks);

  const fixture: StatementFixture = {
    source: { bank: 'maib', format: 'pdf', period: periodOf(clean) },
    fonts,
    pages: clean,
  };
  const pdf = await renderPdf(fixture, FONTS_DIR);
  const reread = await extractPdfText(pdf);
  const drift = compareRoundTrip(clean, reread.pages, ROUND_TRIP_TOLERANCE_PT);
  if (drift.length > 0) fail(drift);

  mkdirSync(dirname(outBase), { recursive: true });
  writeFileSync(`${outBase}.json`, toJson(fixture));
  writeFileSync(`${outBase}.pdf`, pdf);
  console.log(`wrote ${outBase}.json and ${outBase}.pdf`);
}

/** Lengths only: the values themselves are never printed. */
function describe(s: Secrets): string {
  return (
    `secrets: name ${String(s.fullName.length)} chars, ` +
    `short name ${String(s.shortName.length)}, account ${String(s.account.length)}, ` +
    `IBAN ${String(s.iban.length)}, cards ${String(s.cards.length)}`
  );
}

function fail(messages: string[]): never {
  for (const m of messages) console.error(m);
  process.exit(1);
}

/** Stable JSON with one text item per line, so fixture diffs stay readable. */
function toJson(fixture: StatementFixture): string {
  const pages = fixture.pages.map((page) => {
    const items = page.items.map((i) => `      ${JSON.stringify(i)}`);
    return (
      `    {"width": ${String(page.width)}, "height": ${String(page.height)}, "items": [\n` +
      `${items.join(',\n')}\n    ]}`
    );
  });
  return (
    `{\n  "source": ${JSON.stringify(fixture.source)},\n` +
    `  "fonts": ${JSON.stringify(fixture.fonts)},\n` +
    `  "pages": [\n${pages.join(',\n')}\n  ]\n}\n`
  );
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
