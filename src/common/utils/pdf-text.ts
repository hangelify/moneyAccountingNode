import type {
  PDFDocumentProxy,
  PDFPageProxy,
} from 'pdfjs-dist/legacy/build/pdf.mjs';

/** One text run of a page, in PDF points (origin bottom-left). */
export interface PdfTextItem {
  /** Text as the PDF holds it. */
  s: string;
  x: number;
  y: number;
  w: number;
  h: number;
  /** Index into `PdfText.fonts`. */
  f: number;
}

export interface PdfTextPage {
  width: number;
  height: number;
  items: PdfTextItem[];
}

export interface PdfText {
  /** Shared by all pages. */
  fonts: { bold: boolean }[];
  pages: PdfTextPage[];
}

/** The most a document may hold. */
export interface PdfTextLimits {
  pages: number;
  items: number;
  /** In all items together. */
  characters: number;
}

/** Not a PDF, damaged, password-protected or over a limit. */
export class PdfReadError extends Error {
  override readonly name = 'PdfReadError';
}

const NO_LIMITS: PdfTextLimits = {
  pages: Infinity,
  items: Infinity,
  characters: Infinity,
};

const round = (n: number): number => Math.round(n * 100) / 100;

/** pdfjs font id → index in `fonts`. */
class FontTable {
  readonly fonts: PdfText['fonts'] = [];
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

/**
 * The text runs of every page, with coordinates and a per-document font
 * table. Whitespace-only runs are dropped; text is kept as the PDF holds it.
 */
export async function extractPdfText(
  data: Uint8Array,
  limits: PdfTextLimits = NO_LIMITS,
): Promise<PdfText> {
  // pdfjs-dist ships ESM only; a real import() works from CommonJS. Outside
  // the try: a broken install is not a bad file.
  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const task = pdfjs.getDocument({
    // pdfjs takes ownership of the buffer it is given.
    data: new Uint8Array(data),
    verbosity: 0,
    fontExtraProperties: true,
  });
  try {
    return await readPages(await task.promise, limits);
  } catch (cause) {
    if (cause instanceof PdfReadError) throw cause;
    throw new PdfReadError('The PDF could not be read', { cause });
  } finally {
    await task.destroy();
  }
}

async function readPages(
  doc: PDFDocumentProxy,
  limits: PdfTextLimits,
): Promise<PdfText> {
  if (doc.numPages > limits.pages) {
    throw new PdfReadError('The PDF has too many pages');
  }
  const fonts = new FontTable();
  const pages: PdfTextPage[] = [];
  let items = 0;
  let characters = 0;
  for (let p = 1; p <= doc.numPages; p++) {
    const page = await readPage(await doc.getPage(p), fonts);
    items += page.items.length;
    for (const { s } of page.items) characters += s.length;
    if (items > limits.items || characters > limits.characters) {
      throw new PdfReadError('The PDF has too much text');
    }
    pages.push(page);
  }
  return { fonts: fonts.fonts, pages };
}

async function readPage(
  page: PDFPageProxy,
  fonts: FontTable,
): Promise<PdfTextPage> {
  // Loads the page's fonts into commonObjs, where their names live.
  await page.getOperatorList();
  const content = await page.getTextContent();
  const items: PdfTextItem[] = [];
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
