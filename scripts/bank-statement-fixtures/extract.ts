import type { PDFPageProxy } from 'pdfjs-dist/legacy/build/pdf.mjs';
import type { FixtureFont, FixtureItem, FixturePage } from './types';

const round = (n: number): number => Math.round(n * 100) / 100;

/** Font table shared by all pages: pdfjs font id → index in `fonts`. */
class FontTable {
  readonly fonts: FixtureFont[] = [];
  private readonly index = new Map<string, number>();

  indexOf(page: PDFPageProxy, fontName: string): number {
    const known = this.index.get(fontName);
    if (known !== undefined) return known;
    const font = page.commonObjs.get(fontName) as { name?: string } | null;
    this.fonts.push({ bold: /bold/i.test(font?.name ?? '') });
    this.index.set(fontName, this.fonts.length - 1);
    return this.fonts.length - 1;
  }
}

async function extractPage(
  page: PDFPageProxy,
  fonts: FontTable,
): Promise<FixturePage> {
  // Loads the page's fonts into commonObjs, where their names live.
  await page.getOperatorList();
  const content = await page.getTextContent();
  const items: FixtureItem[] = [];
  for (const item of content.items) {
    if (!('str' in item) || !item.str.trim()) continue;
    const [, , , , x = 0, y = 0] = item.transform as number[];
    items.push({
      s: item.str,
      x: round(x),
      y: round(y),
      w: round(item.width),
      h: round(item.height),
      f: fonts.indexOf(page, item.fontName),
    });
  }
  const [, , width = 0, height = 0] = page.view;
  page.cleanup();
  return { width: round(width), height: round(height), items };
}

/**
 * The text runs of every page, with coordinates and a per-document font
 * table. Whitespace-only runs are dropped; text is kept as the PDF holds it.
 */
export async function extractPdf(
  data: Uint8Array,
): Promise<{ fonts: FixtureFont[]; pages: FixturePage[] }> {
  // pdfjs-dist ships ESM only; a real import() works from CommonJS.
  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const task = pdfjs.getDocument({
    // pdfjs takes ownership of the buffer it is given.
    data: data.slice(),
    verbosity: 0,
    fontExtraProperties: true,
  });
  try {
    const doc = await task.promise;
    const fonts = new FontTable();
    const pages: FixturePage[] = [];
    for (let p = 1; p <= doc.numPages; p++) {
      pages.push(await extractPage(await doc.getPage(p), fonts));
    }
    return { fonts: fonts.fonts, pages };
  } finally {
    await task.destroy();
  }
}

const PERIOD = /^(\d{2}\.\d{2}\.\d{4})\s*-\s*(\d{2}\.\d{2}\.\d{4})$/;

/** `DD.MM.YYYY` → `YYYY-MM-DD`. */
const isoDate = (dmy: string): string => dmy.split('.').reverse().join('-');

/** `YYYY-MM-DD..YYYY-MM-DD` from the `DD.MM.YYYY - DD.MM.YYYY` header line. */
export function periodOf(pages: FixturePage[]): string {
  for (const item of pages[0]?.items ?? []) {
    const [, from, to] = PERIOD.exec(item.s.trim()) ?? [];
    if (from && to) return `${isoDate(from)}..${isoDate(to)}`;
  }
  throw new Error('statement period not found');
}
