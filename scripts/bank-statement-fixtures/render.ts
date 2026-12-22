import { readFileSync } from 'fs';
import { join } from 'path';
import fontkit from '@pdf-lib/fontkit';
import { PDFDocument } from 'pdf-lib';
import type { PDFFont } from 'pdf-lib';
import type { FixturePage, StatementFixture } from './types';

const PRODUCER = 'bank-statement-fixtures';
/** Fixed dates keep the rendered PDF byte-identical between runs. */
const FIXED_DATE = new Date(0);

function assertGlyphs(
  font: PDFFont,
  text: string,
  where: () => string,
  charset: Set<number>,
): void {
  for (const ch of text) {
    const cp = ch.codePointAt(0) ?? 0;
    if (!charset.has(cp)) {
      const hex = cp.toString(16).toUpperCase().padStart(4, '0');
      throw new Error(`glyph U+${hex} missing at ${where()} (${font.name})`);
    }
  }
}

/**
 * A PDF with every text item drawn at its own coordinates in Liberation Sans
 * (metric-compatible with Arial, which maib statements use).
 */
export async function renderPdf(
  fixture: StatementFixture,
  fontsDir: string,
): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  doc.registerFontkit(fontkit);
  const load = (file: string, customName: string): Promise<PDFFont> =>
    doc.embedFont(readFileSync(join(fontsDir, file)), {
      subset: true,
      customName,
    });
  const regular = await load('LiberationSans-Regular.ttf', 'LiberationSans');
  const bold = await load('LiberationSans-Bold.ttf', 'LiberationSans-Bold');
  const charsets = new Map(
    [regular, bold].map((f) => [f, new Set(f.getCharacterSet())]),
  );

  fixture.pages.forEach((p, pi) => {
    const page = doc.addPage([p.width, p.height]);
    p.items.forEach((item, ii) => {
      const font = fixture.fonts[item.f]?.bold ? bold : regular;
      const where = (): string => `page ${String(pi + 1)} item ${String(ii)}`;
      assertGlyphs(font, item.s, where, charsets.get(font) ?? new Set());
      page.drawText(item.s, { x: item.x, y: item.y, size: item.h, font });
    });
  });

  doc.setTitle('');
  doc.setAuthor('');
  doc.setSubject('');
  doc.setKeywords([]);
  doc.setCreator(PRODUCER);
  doc.setProducer(PRODUCER);
  doc.setCreationDate(FIXED_DATE);
  doc.setModificationDate(FIXED_DATE);
  return doc.save();
}

/** Differences between two page lists, as `page P item I: …` messages. */
export function compareRoundTrip(
  expected: FixturePage[],
  actual: FixturePage[],
  tolerancePt: number,
): string[] {
  if (expected.length !== actual.length) {
    return [
      `pages: expected ${String(expected.length)}, got ${String(actual.length)}`,
    ];
  }
  return expected.flatMap((page, pi) => {
    const got = actual[pi]?.items ?? [];
    const at = `page ${String(pi + 1)}`;
    if (page.items.length !== got.length) {
      return [
        `${at}: expected ${String(page.items.length)} items, got ${String(got.length)}`,
      ];
    }
    return page.items.flatMap((item, ii) => {
      const other = got[ii];
      const diffs = [
        other?.s !== item.s ? 'text' : '',
        Math.abs((other?.x ?? Infinity) - item.x) > tolerancePt ? 'x' : '',
        Math.abs((other?.y ?? Infinity) - item.y) > tolerancePt ? 'y' : '',
      ].filter(Boolean);
      return diffs.length > 0
        ? [`${at} item ${String(ii)}: ${diffs.join('|')} differs`]
        : [];
    });
  });
}
